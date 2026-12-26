import { generateKeyPairSync } from "node:crypto";
import { BedrockNotFound, CDK_CONTEXT, SECRET_NAMES, STACK_NAMES } from "@lgtmoose/config";
import { describe, expect, it, vi } from "vitest";
import { PLACEHOLDER_WEBHOOK_URL } from "../setup/manifest.js";
import type { Prompter } from "../setup/prompter.js";
import {
  SecretScheduledForDeletion,
  webhookFingerprint,
  type SetupSecretStore,
} from "../setup/secret-store.js";
import type { ResourceChange } from "./aws-cloudformation.js";
import type { Cdk, DeployOptions, StackOutputs } from "./cdk.js";
import { runDeploy, runDestroy, type DeployDeps } from "./deploy.js";
import { restoredDatabaseId } from "./restored-database.js";
import type { GitHubAppApi, WebhookConfig } from "./github-app.js";

const CONFIG_PATH = "/repo/lgtmoose.config.ts";
const WEBHOOK_URL = "https://abc.execute-api.eu-west-2.amazonaws.com/webhooks/github";
const PRIVATE_KEY = generateKeyPairSync("rsa", { modulusLength: 2048 })
  .privateKey.export({ type: "pkcs1", format: "pem" })
  .toString();

const goodSecrets = {
  [SECRET_NAMES.githubApp]: JSON.stringify({
    appId: 42,
    slug: "lgtmoose-acme",
    privateKey: PRIVATE_KEY,
    clientId: "Iv1.x",
    clientSecret: "CLIENT-SECRET",
    webhookSecretSha256: webhookFingerprint("WEBHOOK-SECRET"),
    webhookCreatedActive: true,
  }),
  [SECRET_NAMES.githubWebhook]: "WEBHOOK-SECRET",
};

const bedrockConfig = {
  region: "eu-west-2",
  allowedOrgs: ["acme"],
  providers: [{ id: "claude", harness: "claude-code", auth: "bedrock" }],
};

const coworkerModel = {
  provider: "bedrock",
  id: "anthropic.claude-sonnet-4-5",
  maxTokens: 16_000,
  pricing: {
    inputPerMTok: 3,
    outputPerMTok: 15,
    cacheWritePerMTok: 3.75,
    cacheReadPerMTok: 0.3,
  },
};

function harness(
  options: {
    config?: unknown;
    secrets?: Record<string, string>;
    /** Secrets that read as scheduled for deletion. */
    scheduled?: string[];
    /** Data stack status; "" for no stack. */
    dataStatus?: string;
    /** The Data stack has no outputs, as after a create that couldn't roll back. */
    noDataOutputs?: boolean;
    outputs?: StackOutputs;
    prompter?: Partial<Prompter>;
    failWebhook?: boolean;
    /** What RDS says about the database: "done" (it exists) or "missing"; or which ids are missing. */
    database?: "done" | "missing" | { missing: string[] };
    failDestroy?: boolean;
    failDataDeploy?: boolean;
    failProtect?: boolean;
    /** The databases are gone or have deletion protection off. */
    unprotected?: boolean;
    failUnprotect?: boolean;
    /** Coworker stack status; unset for no stack. */
    coworkerStatus?: string;
    /** The coworker stack's database ids; one by default. */
    coworkerDatabases?: string[];
    /** Logical ids of the coworker's databases; by default, the one the config builds. */
    coworkerLogicalIds?: string[];
    /** Coworker databases the stack lists as already deleted (DELETE_COMPLETE). */
    coworkerDeletedDatabases?: string[];
    /** The coworker stack update fails. */
    failCoworkerDeploy?: boolean;
    /** `cdk destroy` deleted the Data stack before it failed. */
    dataGoneAfterDestroy?: boolean;
    /** The Data stack's status once `cdk destroy` has run. */
    dataStatusAfterDestroy?: string;
    /** Reading a stack fails once `cdk destroy` has run. */
    describeFailsAfterDestroy?: boolean;
    /** What the change set deploy prepares lists; unset, the CDK created none. */
    changeSetChanges?: ResourceChange[] | undefined;
    /** Preparing the change set fails. */
    failPrepare?: boolean;
    /** Deleting the change set fails. */
    failDeleteChangeSet?: boolean;
  } = {},
) {
  const secrets = new Map(Object.entries(options.secrets ?? goodSecrets));
  const written: string[] = [];
  const store: SetupSecretStore = {
    read: (name) =>
      options.scheduled?.includes(name)
        ? Promise.reject(new SecretScheduledForDeletion(name, "eu-west-2"))
        : Promise.resolve(secrets.get(name)),
    // Deploy writes only the dashboard's copy of the OAuth client.
    write: (name, value) => {
      if (name !== SECRET_NAMES.githubAppOAuth) {
        return Promise.reject(new Error(`deploy never writes ${name}`));
      }
      const existed = secrets.has(name);
      secrets.set(name, value);
      written.push(name);
      return Promise.resolve(existed ? "updated" : "created");
    },
  };
  const calls: string[] = [];
  let dataGone = false;
  let destroyRan = false;
  const deployed: DeployOptions[] = [];
  const changeSets: string[] = [];
  const destroyed: (Readonly<Record<string, string>> | undefined)[] = [];
  const cdk: Cdk = {
    bootstrap: (account) => {
      calls.push(`bootstrap:${account}`);
      return Promise.resolve();
    },
    deploy: (deployOptions) => {
      calls.push("deploy");
      deployed.push(deployOptions);
      if (options.failCoworkerDeploy && deployOptions.stacks.includes(STACK_NAMES.coworker)) {
        return Promise.reject(new Error("Coworker stack update failed"));
      }
      if (options.failDataDeploy && deployOptions.stacks !== "all") {
        return Promise.reject(new Error("Data stack update failed"));
      }
      return Promise.resolve(
        options.outputs ?? {
          [STACK_NAMES.api]: { GithubWebhookUrl: WEBHOOK_URL },
          [STACK_NAMES.data]: {
            DatabaseIdentifier: "lgtmoose-db-1",
            DatabaseSecretArn: "arn:aws:secretsmanager:eu-west-2:1:secret:db",
            ArtifactBucketName: "lgtmoose-artifacts-1",
          },
        },
      );
    },
    prepareChangeSet: ({ stack, changeSetName }) => {
      calls.push(`prepare:${stack}`);
      changeSets.push(changeSetName);
      return options.failPrepare
        ? Promise.reject(new Error("cdk deploy failed (exit code 1)."))
        : Promise.resolve();
    },
    destroyAll: (context) => {
      calls.push("destroy");
      destroyRan = true;
      if (options.dataGoneAfterDestroy) dataGone = true;
      destroyed.push(context);
      return options.failDestroy
        ? Promise.reject(new Error("cdk destroy failed"))
        : Promise.resolve();
    },
  };
  const webhooks: WebhookConfig[] = [];
  const github: GitHubAppApi = {
    getApp: () =>
      Promise.resolve({
        id: 42,
        slug: "lgtmoose-acme",
        owner: { login: "acme", type: "Organization" },
      }),
    setWebhook: (_jwt, config) => {
      if (options.failWebhook) return Promise.reject(new Error("GitHub is down"));
      calls.push("webhook");
      webhooks.push(config);
      return Promise.resolve();
    },
  };
  const unexpected = (message: string) =>
    Promise.reject(new Error(`unexpected prompt: ${message}`));
  const chunks: string[] = [];
  const regions: string[] = [];
  const dataOutputs = {
    DatabaseIdentifier: "lgtmoose-db-1",
    DatabaseSecretArn: "arn:aws:secretsmanager:eu-west-2:1:secret:db",
    ArtifactBucketName: "lgtmoose-artifacts-1",
  };
  const dataStatus = options.dataStatus ?? "UPDATE_COMPLETE";
  const protection: string[] = [];
  const deps: DeployDeps = {
    configPath: CONFIG_PATH,
    files: {
      exists: () => Promise.resolve(options.config !== null),
      loadConfig: () => Promise.resolve(options.config ?? bedrockConfig),
    },
    secrets: (region) => {
      regions.push(region);
      return store;
    },
    stacks: () => ({
      describe: (name) => {
        if (destroyRan && options.describeFailsAfterDestroy) {
          return Promise.reject(new Error("ExpiredToken"));
        }
        if (name === STACK_NAMES.coworker) {
          return Promise.resolve(
            options.coworkerStatus === undefined
              ? undefined
              : { status: options.coworkerStatus, outputs: {} },
          );
        }
        return Promise.resolve(
          name === STACK_NAMES.data && dataStatus !== "" && !dataGone
            ? {
                status: (destroyRan && options.dataStatusAfterDestroy) || dataStatus,
                outputs: options.noDataOutputs ? {} : dataOutputs,
              }
            : undefined,
        );
      },
      logicalIds: (name, type) => {
        if (name !== STACK_NAMES.coworker || type !== "AWS::RDS::DBInstance") {
          return Promise.resolve([]);
        }
        const config = options.config as
          { coworker?: { restoreFromSnapshot?: string } } | undefined;
        const snapshot = config?.coworker?.restoreFromSnapshot;
        return Promise.resolve(
          options.coworkerLogicalIds ?? [
            snapshot === undefined ? "DatabaseB269D8BB" : `${restoredDatabaseId(snapshot)}0A1B2C3D`,
          ],
        );
      },
      changeSetChanges: (name, changeSetName) => {
        calls.push("describeChangeSet");
        expect(name).toBe(STACK_NAMES.coworker);
        expect(changeSetName).toBe(changeSets.at(-1));
        return Promise.resolve(options.changeSetChanges);
      },
      deleteChangeSet: (name, changeSetName) => {
        calls.push("deleteChangeSet");
        expect(name).toBe(STACK_NAMES.coworker);
        expect(changeSetName).toBe(changeSets.at(-1));
        return options.failDeleteChangeSet
          ? Promise.reject(new Error("AccessDenied"))
          : Promise.resolve();
      },
      physicalIds: (name, type, lookupOptions) => {
        if (type !== "AWS::RDS::DBInstance") return Promise.resolve([]);
        if (name === STACK_NAMES.data) return Promise.resolve(["lgtmoose-db-1"]);
        if (name === STACK_NAMES.coworker) {
          return Promise.resolve([
            ...(options.coworkerDatabases ?? ["coworker-db-1"]),
            ...(lookupOptions?.includeDeleted === true
              ? (options.coworkerDeletedDatabases ?? [])
              : []),
          ]);
        }
        return Promise.resolve([]);
      },
    }),
    database: () => ({
      isProtected: () => Promise.resolve(options.unprotected !== true),
      setDeletionProtection: (id, enabled) => {
        calls.push(enabled ? "protect" : "unprotect");
        protection.push(`${id}:${enabled}`);
        if (enabled && options.failProtect) return Promise.reject(new Error("AccessDenied"));
        if (!enabled && options.failUnprotect) {
          return Promise.reject(new Error("still modifying after 30 minutes"));
        }
        const db = options.database ?? "done";
        if (typeof db === "string") return Promise.resolve(db);
        return Promise.resolve(db.missing.includes(id) ? "missing" : "done");
      },
    }),
    account: () => Promise.resolve("123456789012"),
    cdk: () => cdk,
    github,
    prompter: {
      input: (o) => unexpected(o.message),
      select: (o) => unexpected(o.message),
      confirm: (o) => unexpected(o.message),
      ...options.prompter,
    },
    out: (text) => chunks.push(text),
    now: () => new Date("2026-11-12T12:00:00Z"),
  };
  return {
    deps,
    calls,
    deployed,
    changeSets,
    destroyed,
    webhooks,
    regions,
    protection,
    secrets,
    written,
    output: () => chunks.join(""),
  };
}

async function run(command: typeof runDeploy, argv: string[], h: ReturnType<typeof harness>) {
  const result = await command(argv, () => Promise.resolve(h.deps));
  return { ...result, all: h.output() + result.stdout + result.stderr };
}

describe("lgtmoose deploy", () => {
  it("deploys every stack, then points the webhook at the gateway with the stored secret", async () => {
    const h = harness();
    const result = await run(runDeploy, [], h);
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    // Bootstrap names the environment, so the CDK doesn't synthesize the app twice; the
    // database's protection is put back in case an interrupted destroy left it off.
    expect(h.calls).toEqual(["bootstrap:123456789012", "deploy", "webhook", "protect"]);
    expect(h.protection).toEqual(["lgtmoose-db-1:true"]);
    expect(h.deployed).toEqual([{ stacks: "all", askToApprove: true }]);
    expect(h.regions).toEqual(["eu-west-2"]);
    expect(h.webhooks).toEqual([
      { url: WEBHOOK_URL, secret: "WEBHOOK-SECRET", contentType: "json" },
    ]);
    expect(result.all).toContain("https://github.com/apps/lgtmoose-acme/installations/new");
    expect(result.all).toContain("git pull && pnpm lgtmoose deploy");
    for (const secret of ["WEBHOOK-SECRET", "CLIENT-SECRET", "PRIVATE KEY"]) {
      expect(result.all).not.toContain(secret);
    }
  });

  it("copies the App's OAuth client for the dashboard, once, and prints where to sign in", async () => {
    const h = harness({
      outputs: {
        [STACK_NAMES.api]: { GithubWebhookUrl: WEBHOOK_URL },
        [STACK_NAMES.dashboard]: {
          DashboardUrl: "https://d1.cloudfront.net",
          OAuthCallbackUrl: "https://d1.cloudfront.net/api/auth/callback",
        },
      },
    });
    const result = await run(runDeploy, [], h);
    expect(result.exitCode).toBe(0);
    expect(h.written).toEqual([SECRET_NAMES.githubAppOAuth]);
    expect(JSON.parse(h.secrets.get(SECRET_NAMES.githubAppOAuth) ?? "")).toEqual({
      clientId: "Iv1.x",
      clientSecret: "CLIENT-SECRET",
    });
    expect(result.all).toContain("The dashboard is at https://d1.cloudfront.net");
    expect(result.all).toContain("https://d1.cloudfront.net/api/auth/callback");
    expect(result.all).not.toContain("CLIENT-SECRET");
    // A second deploy finds it current and writes nothing.
    const again = harness({ secrets: Object.fromEntries(h.secrets) });
    await run(runDeploy, [], again);
    expect(again.written).toEqual([]);
  });

  it("writes no OAuth copy with dashboard: false", async () => {
    const h = harness({ config: { ...bedrockConfig, dashboard: false } });
    const result = await run(runDeploy, [], h);
    expect(result.exitCode).toBe(0);
    expect(h.written).toEqual([]);
    expect(result.all).not.toContain("dashboard is at");
  });

  it("prints the release check's notice before deploying, and still deploys", async () => {
    const h = harness();
    h.deps.releaseCheck = () =>
      Promise.resolve("Warning: this checkout is LGTMoose 0.1.0, and v0.2.0 is out.\n");
    const result = await run(runDeploy, [], h);
    expect(result.exitCode).toBe(0);
    expect(result.all).toContain("v0.2.0 is out");
    expect(result.all.indexOf("v0.2.0 is out")).toBeLessThan(result.all.indexOf("Bootstrapping"));
    expect(h.calls).toEqual(["bootstrap:123456789012", "deploy", "webhook", "protect"]);
  });

  it("warns about a model that can't be called, names the fix, and still deploys", async () => {
    const h = harness({
      config: {
        ...bedrockConfig,
        region: "us-east-2",
        providers: [
          {
            id: "claude",
            harness: "claude-code",
            auth: "bedrock",
            models: {
              fast: "us.anthropic.claude-haiku-4-5-20251001-v1:0",
              standard: "us.anthropic.claude-sonnet-4-6",
              deep: "us.anthropic.claude-sonnet-4-6",
            },
          },
          {
            id: "anthropic",
            harness: "agent-sdk",
            auth: "api-key",
            models: { standard: "claude-sonnet-9" },
          },
        ],
      },
      secrets: { ...goodSecrets, [SECRET_NAMES.provider("anthropic")]: "sk-ant-STORED-KEY" },
    });
    const asked: string[] = [];
    const regions: string[] = [];
    h.deps.models = (region) => {
      regions.push(region);
      return {
        bedrock: {
          inferenceProfile: (id) => {
            asked.push(id);
            if (id === "us.anthropic.claude-sonnet-4-6") {
              return Promise.reject(
                new BedrockNotFound("The specified resource ARN was not found."),
              );
            }
            return Promise.resolve({ status: "ACTIVE" });
          },
          foundationModel: () => Promise.resolve({ inferenceTypes: ["ON_DEMAND"] }),
          availability: () =>
            Promise.resolve({
              region: "AVAILABLE",
              entitlement: "AVAILABLE",
              agreement: "AVAILABLE",
            }),
        },
        get: (url) => Promise.resolve({ status: url.endsWith("/claude-sonnet-9") ? 404 : 200 }),
      };
    };
    const result = await run(runDeploy, [], h);
    expect(result.exitCode).toBe(0);
    expect(regions).toEqual(["us-east-2"]);
    expect(asked).toEqual([
      "us.anthropic.claude-haiku-4-5-20251001-v1:0",
      "us.anthropic.claude-sonnet-4-6",
    ]);
    expect(result.all).toContain("Warning: reviews on these models will fail until they're fixed:");
    expect(result.all).toContain(
      "claude (standard, deep): us.anthropic.claude-sonnet-4-6: Bedrock has no inference profile us.anthropic.claude-sonnet-4-6 in us-east-2.",
    );
    expect(result.all).toContain(
      "anthropic (standard): claude-sonnet-9: the Anthropic API has no model claude-sonnet-9 for this key.",
    );
    expect(result.all).not.toContain("claude (fast)");
    expect(result.all).not.toContain("sk-ant-STORED-KEY");
    // Before anything is deployed, and the deploy still runs.
    expect(result.all.indexOf("Warning: reviews")).toBeLessThan(
      result.all.indexOf("Bootstrapping"),
    );
    expect(h.calls).toEqual(["bootstrap:123456789012", "deploy", "webhook", "protect"]);
  });

  it("refuses when a failed coworker stack still holds its database (NIC-2350)", async () => {
    const config = { ...bedrockConfig, coworker: { enabled: true, model: coworkerModel } };
    for (const coworkerStatus of ["ROLLBACK_FAILED", "DELETE_FAILED"]) {
      const h = harness({ config, coworkerStatus });
      const result = await run(runDeploy, [], h);
      expect(result.exitCode).toBe(1);
      expect(result.all).toContain(
        `${STACK_NAMES.coworker} is ${coworkerStatus}, so CloudFormation can't update it, and it still holds the coworker's database coworker-db-1`,
      );
      expect(result.all).toContain(
        "Deleting a leftover coworker stack by hand, from its first step",
      );
      expect(h.calls).toEqual([]);
    }
    // The CDK can replace one with no protected database, and one CloudFormation can update deploys.
    for (const options of [
      { coworkerStatus: "ROLLBACK_FAILED", coworkerDatabases: [] },
      { coworkerStatus: "ROLLBACK_FAILED", unprotected: true },
      { coworkerStatus: "UPDATE_ROLLBACK_COMPLETE" },
    ]) {
      const h = harness({ config, ...options });
      expect((await run(runDeploy, [], h)).exitCode).toBe(0);
    }
    // With the coworker off, its stack isn't deployed.
    const off = harness({ coworkerStatus: "ROLLBACK_FAILED" });
    expect((await run(runDeploy, [], off)).exitCode).toBe(0);
  });

  it("checks the coworker's Bedrock quotas before deploying, and deploys when that fails", async () => {
    const coworker = {
      enabled: true,
      model: {
        provider: "bedrock",
        id: "anthropic.claude-sonnet-4-5",
        maxTokens: 16_000,
        pricing: {
          inputPerMTok: 3,
          outputPerMTok: 15,
          cacheWritePerMTok: 3.75,
          cacheReadPerMTok: 0.3,
        },
      },
    };
    const h = harness({ config: { ...bedrockConfig, coworker } });
    const regions: string[] = [];
    h.deps.quotas = (region) => {
      regions.push(region);
      return () =>
        Promise.resolve([
          { name: "Bedrock Mantle input tokens per minute for Claude Sonnet 4.5", value: 1000 },
        ]);
    };
    const result = await run(runDeploy, [], h);
    expect(result.exitCode).toBe(0);
    expect(regions).toEqual(["eu-west-2"]);
    expect(result.all.indexOf("Warning: the coworker's Bedrock Mantle quotas")).toBeLessThan(
      result.all.indexOf("Bootstrapping"),
    );

    const failing = harness({ config: { ...bedrockConfig, coworker } });
    failing.deps.quotas = () => () => Promise.reject(new Error("AccessDenied"));
    const failed = await run(runDeploy, [], failing);
    expect(failed.exitCode).toBe(0);
    expect(failed.all).toContain(
      "Warning: couldn't check the coworker's Bedrock quotas (AccessDenied). Deploying anyway.",
    );

    const off = harness();
    off.deps.quotas = () => () => Promise.reject(new Error("never asked"));
    const quiet = await run(runDeploy, [], off);
    expect(quiet.all).not.toContain("Bedrock quotas");
  });

  it("lists models that can't be called apart from ones that couldn't be checked", async () => {
    const h = harness({
      config: {
        ...bedrockConfig,
        providers: [
          {
            id: "claude",
            harness: "claude-code",
            auth: "bedrock",
            models: {
              fast: "us.anthropic.claude-haiku-4-5-20251001-v1:0",
              standard: "us.anthropic.claude-sonnet-4-6",
              deep: "us.anthropic.claude-sonnet-4-6",
            },
          },
        ],
      },
    });
    h.deps.models = () => ({
      bedrock: {
        inferenceProfile: (id) =>
          id === "us.anthropic.claude-sonnet-4-6"
            ? Promise.reject(new BedrockNotFound())
            : Promise.reject(
                Object.assign(new Error("Rate exceeded"), { name: "ThrottlingException" }),
              ),
        foundationModel: () => Promise.resolve({ inferenceTypes: ["ON_DEMAND"] }),
        availability: () =>
          Promise.resolve({
            region: "AVAILABLE",
            entitlement: "AVAILABLE",
            agreement: "AVAILABLE",
          }),
      },
      get: () => Promise.reject(new Error("no API-key provider")),
    });
    const result = await run(runDeploy, [], h);
    expect(result.exitCode).toBe(0);
    const failing = result.all.indexOf("Warning: reviews on these models will fail");
    const unchecked = result.all.indexOf("Warning: these models couldn't be checked:");
    expect(failing).toBeGreaterThanOrEqual(0);
    expect(unchecked).toBeGreaterThan(failing);
    const between = result.all.slice(failing, unchecked);
    expect(between).toContain("us.anthropic.claude-sonnet-4-6");
    expect(between).not.toContain("claude-haiku");
    expect(result.all.slice(unchecked)).toContain(
      "claude (fast): us.anthropic.claude-haiku-4-5-20251001-v1:0: couldn't check: ThrottlingException: Rate exceeded.",
    );
  });

  it("says nothing more when every model can be called", async () => {
    const h = harness({
      config: {
        ...bedrockConfig,
        providers: [
          {
            id: "claude",
            harness: "claude-code",
            auth: "bedrock",
            models: {
              fast: "us.anthropic.claude-haiku-4-5-20251001-v1:0",
              standard: "us.anthropic.claude-sonnet-4-6",
              deep: "us.anthropic.claude-sonnet-4-6",
            },
          },
        ],
      },
    });
    h.deps.models = () => ({
      bedrock: {
        inferenceProfile: () => Promise.resolve({ status: "ACTIVE" }),
        foundationModel: () => Promise.resolve({ inferenceTypes: ["ON_DEMAND"] }),
        availability: () =>
          Promise.resolve({
            region: "AVAILABLE",
            entitlement: "AVAILABLE",
            agreement: "AVAILABLE",
          }),
      },
      get: () => Promise.reject(new Error("no API-key provider")),
    });
    const result = await run(runDeploy, [], h);
    expect(result.exitCode).toBe(0);
    expect(result.all).toContain("Checking that the configured models can be called");
    expect(result.all).not.toContain("Warning:");
    expect(result.all).not.toContain("Note:");
    expect(result.all).not.toContain("Not checked:");
    expect(result.all).not.toContain("Deploying anyway.");
  });

  it("says when the deploy config sets no monthly cap for a billed provider (NIC-2606)", async () => {
    const out = async (config: Record<string, unknown>) =>
      (await run(runDeploy, [], harness({ config: { ...bedrockConfig, ...config } }))).all;
    const none = "Monthly spend cap: There's none in the deploy config";
    expect(await out({})).toContain(none);
    expect(await out({ budgets: { monthlyUsd: 100 } })).not.toContain("Check what can run up");
    // A tenant's runtime cap isn't the deployment's.
    const perTenant = "with several tenants caps only that organization's spend";
    expect(await out({ profile: "cloud" })).toContain(perTenant);
    expect(await out({})).not.toContain(perTenant);
    // The deprecated switch sends bots and people without a token to the shared provider.
    const legacy = await out({ personalCredentials: { claude: true } });
    expect(legacy).toContain('access.bots is "shared"');
    expect(legacy).toContain("(billed to AWS)");
  });

  it("notes active profiles it couldn't verify, and names each model it didn't check", async () => {
    const h = harness({
      config: {
        ...bedrockConfig,
        region: "eu-north-1",
        providers: [
          {
            id: "claude",
            harness: "claude-code",
            auth: "bedrock",
            models: {
              fast: "sonnet",
              standard: "eu.anthropic.claude-sonnet-4-6",
              deep: "arn:aws:bedrock:eu-north-1:123456789012:application-inference-profile/x",
            },
          },
        ],
      },
    });
    h.deps.models = () => ({
      bedrock: {
        inferenceProfile: () => Promise.resolve({ status: "ACTIVE" }),
        foundationModel: () => Promise.resolve({ inferenceTypes: ["ON_DEMAND"] }),
        availability: () =>
          Promise.resolve({
            region: "NOT_AVAILABLE",
            entitlement: "NOT_AVAILABLE",
            agreement: "AVAILABLE",
          }),
      },
      get: () => Promise.reject(new Error("no API-key provider")),
    });
    const result = await run(runDeploy, [], h);
    expect(result.exitCode).toBe(0);
    // A soft note, not a warning: the profile is active and nothing says it can't be called.
    expect(result.all).not.toContain("Warning:");
    expect(result.all).not.toContain("Deploying anyway.");
    expect(result.all).toContain(
      "Note: these inference profiles are active, but model access couldn't be verified from this region:\n" +
        "  - claude (standard): eu.anthropic.claude-sonnet-4-6: model access to anthropic.claude-sonnet-4-6 couldn't be read in eu-north-1, which doesn't offer it itself.",
    );
    expect(result.all).toContain(
      "Not checked:\n" +
        "  - claude (fast): sonnet: an alias, which Claude Code resolves to a model ID when it runs.\n" +
        "  - claude (deep): arn:aws:bedrock:eu-north-1:123456789012:application-inference-profile/x: an ARN is used as given.",
    );
  });

  it("only warns when it can't check deletion protection, since everything is live", async () => {
    const h = harness({ failProtect: true });
    const result = await run(runDeploy, [], h);
    expect(result.exitCode).toBe(0);
    expect(result.all).toContain("Warning: couldn't check deletion protection on lgtmoose-db-1");
    expect(result.all).toContain("installations/new");
  });

  it("turns deletion protection on for the coworker's database too (NIC-2237)", async () => {
    const on = { ...bedrockConfig, coworker: { enabled: true, model: coworkerModel } };
    const h = harness({ config: on });
    expect((await run(runDeploy, [], h)).exitCode).toBe(0);
    expect(h.protection).toEqual(["lgtmoose-db-1:true", "coworker-db-1:true"]);

    const off = harness({ config: bedrockConfig });
    expect((await run(runDeploy, [], off)).exitCode).toBe(0);
    expect(off.protection).toEqual(["lgtmoose-db-1:true"]);
  });

  it("only warns when it can't protect or find the coworker's database", async () => {
    const on = { ...bedrockConfig, coworker: { enabled: true, model: coworkerModel } };
    const failing = await run(runDeploy, [], harness({ config: on, failProtect: true }));
    expect(failing.exitCode).toBe(0);
    expect(failing.all).toContain("couldn't check deletion protection on coworker-db-1");

    const h = harness({ config: on });
    const { stacks } = h.deps;
    h.deps.stacks = (region) => ({
      ...stacks(region),
      physicalIds: () => Promise.reject(new Error("AccessDenied")),
    });
    const lost = await run(runDeploy, [], h);
    expect(lost.exitCode).toBe(0);
    expect(lost.all).toContain("Warning: couldn't find the coworker's database");
    expect(h.protection).toEqual(["lgtmoose-db-1:true"]);
  });

  it("tells owners of Apps from an earlier setup to switch the webhook on", async () => {
    const old = JSON.parse(goodSecrets[SECRET_NAMES.githubApp] ?? "") as Record<string, unknown>;
    delete old.webhookCreatedActive;
    const h = harness({
      secrets: { ...goodSecrets, [SECRET_NAMES.githubApp]: JSON.stringify(old) },
    });
    const result = await run(runDeploy, [], h);
    expect(result.exitCode).toBe(0);
    expect(result.all).toContain('Tick "Active"');
    expect(result.all).toContain(
      "https://github.com/organizations/acme/settings/apps/lgtmoose-acme",
    );
    expect((await run(runDeploy, [], harness())).all).not.toContain('Tick "Active"');
  });

  it("skips the approval prompt with --yes", async () => {
    const h = harness();
    await run(runDeploy, ["--yes"], h);
    expect(h.deployed[0]?.askToApprove).toBe(false);
  });

  it("refuses a replaceRestoredDatabase left the same as restoreFromSnapshot (NIC-1779)", async () => {
    const coworker = {
      enabled: true,
      model: {
        provider: "bedrock",
        id: "anthropic.claude-sonnet-4-5",
        maxTokens: 16_000,
        pricing: {
          inputPerMTok: 3,
          outputPerMTok: 15,
          cacheWritePerMTok: 3.75,
          cacheReadPerMTok: 0.3,
        },
      },
    };
    const leftover = harness({
      config: {
        ...bedrockConfig,
        coworker: { ...coworker, restoreFromSnapshot: "snap-a", replaceRestoredDatabase: "snap-a" },
      },
    });
    const refused = await run(runDeploy, ["--yes"], leftover);
    expect(refused.exitCode).toBe(1);
    expect(refused.stderr).toContain(
      'coworker.replaceRestoredDatabase is the same as coworker.restoreFromSnapshot ("snap-a"), so this deploy replaces nothing. Remove replaceRestoredDatabase and deploy again',
    );
    expect(leftover.calls).toEqual([]);
    // Restoring another snapshot, or starting over empty, is what the key confirms.
    for (const restoreFromSnapshot of ["snap-b", "SNAP-A", undefined]) {
      const h = harness({
        config: {
          ...bedrockConfig,
          coworker: { ...coworker, restoreFromSnapshot, replaceRestoredDatabase: "snap-a" },
        },
      });
      expect((await run(runDeploy, ["--yes"], h)).exitCode).toBe(0);
    }
    // With the coworker off, neither key is used.
    const off = harness({
      config: {
        ...bedrockConfig,
        coworker: {
          enabled: false,
          restoreFromSnapshot: "snap-a",
          replaceRestoredDatabase: "snap-a",
        },
      },
    });
    expect((await run(runDeploy, ["--yes"], off)).exitCode).toBe(0);
  });

  describe("with a restored coworker database (NIC-1772)", () => {
    const restored = {
      ...bedrockConfig,
      coworker: {
        enabled: true,
        model: coworkerModel,
        restoreFromSnapshot: "coworker-restore-2026-12-01-0930",
      },
    };
    const restoredId = `${restoredDatabaseId("coworker-restore-2026-12-01-0930")}0A1B2C3D`;
    const replacement = (value: string): ResourceChange => ({
      logicalId: restoredId,
      resourceType: "AWS::RDS::DBInstance",
      action: "Modify",
      replacement: value,
      replacedBy: ["StorageEncrypted"],
    });

    it("refuses a deploy that replaces the restored database, and deletes the change set", async () => {
      for (const value of ["True", "Conditional"]) {
        const h = harness({
          config: restored,
          coworkerStatus: "UPDATE_COMPLETE",
          changeSetChanges: [replacement(value)],
        });
        const result = await run(runDeploy, ["--yes"], h);
        expect(result.exitCode).toBe(1);
        expect(h.calls).toEqual([
          "bootstrap:123456789012",
          `prepare:${STACK_NAMES.coworker}`,
          "describeChangeSet",
          "deleteChangeSet",
        ]);
        expect(h.changeSets).toHaveLength(1);
        expect(h.changeSets[0]).toMatch(/^lgtmoose-restore-check-[0-9a-f-]{36}$/);
        expect(result.stderr).toContain(
          `This deploy ${value === "True" ? "replaces" : "may replace"} ${restoredId} (a change to StorageEncrypted), the coworker's restored database`,
        );
        expect(result.stderr).toContain(
          "rebuild it from snapshot coworker-restore-2026-12-01-0930, which coworker.restoreFromSnapshot names",
        );
        expect(result.stderr).toContain("every row written since the restore would be lost");
        expect(result.stderr).toContain("docs/coworker-restore.md from step 1");
        expect(result.stderr).toContain("No LGTMoose stack was changed.");
      }
    });

    it("refuses while the coworker's stack is still changing", async () => {
      const h = harness({
        config: restored,
        coworkerStatus: "UPDATE_COMPLETE_CLEANUP_IN_PROGRESS",
        changeSetChanges: [replacement("True")],
      });
      const result = await run(runDeploy, ["--yes"], h);
      expect(result.exitCode).toBe(1);
      expect(h.calls).toEqual(["bootstrap:123456789012"]);
      expect(result.stderr).toContain(
        `${STACK_NAMES.coworker} is UPDATE_COMPLETE_CLEANUP_IN_PROGRESS, so this deploy can't check`,
      );
      expect(result.stderr).toContain("No LGTMoose stack was changed.");
    });

    it("deploys when the change set keeps the restored database", async () => {
      for (const changeSetChanges of [
        undefined,
        [],
        [replacement("False")],
        // Another resource's replacement isn't the restored database's.
        [
          {
            ...replacement("True"),
            logicalId: "ToolGatewayFunction1234",
            resourceType: "AWS::Lambda::Function",
          },
        ],
      ]) {
        const h = harness({
          config: restored,
          coworkerStatus: "UPDATE_COMPLETE",
          changeSetChanges,
        });
        const result = await run(runDeploy, ["--yes"], h);
        expect(result.stderr).toBe("");
        expect(h.calls).toEqual([
          "bootstrap:123456789012",
          `prepare:${STACK_NAMES.coworker}`,
          "describeChangeSet",
          "deleteChangeSet",
          "deploy",
          "webhook",
          "protect",
          "protect",
        ]);
        expect(result.all).toContain(
          "Checking that this deploy keeps the coworker's restored database",
        );
      }
    });

    it("leaves a move to a fresh snapshot to the restore guard (NIC-1730)", async () => {
      // A new snapshot renames the database: the old one is removed, not replaced in place.
      const h = harness({
        config: {
          ...bedrockConfig,
          coworker: {
            enabled: true,
            model: coworkerModel,
            restoreFromSnapshot: "coworker-restore-2026-12-15-1200",
            replaceRestoredDatabase: "coworker-restore-2026-12-01-0930",
          },
        },
        coworkerStatus: "UPDATE_COMPLETE",
        coworkerLogicalIds: [restoredId],
        changeSetChanges: [
          { ...replacement("False"), action: "Remove", replacement: undefined, replacedBy: [] },
          {
            ...replacement("False"),
            logicalId: `${restoredDatabaseId("coworker-restore-2026-12-15-1200")}0A1B2C3D`,
            action: "Add",
            replacement: undefined,
            replacedBy: [],
          },
        ],
      });
      const result = await run(runDeploy, ["--yes"], h);
      expect(result.stderr).toBe("");
      expect(h.calls).toContain("deploy");
    });

    it("doesn't check a database that wasn't restored, a missing stack or the coworker off", async () => {
      const cases = [
        harness({
          config: { ...bedrockConfig, coworker: { enabled: true, model: coworkerModel } },
          coworkerStatus: "UPDATE_COMPLETE",
          changeSetChanges: [replacement("True")],
        }),
        harness({ config: restored, changeSetChanges: [replacement("True")] }),
        harness({
          config: { ...bedrockConfig, coworker: { ...restored.coworker, enabled: false } },
          coworkerStatus: "UPDATE_COMPLETE",
          changeSetChanges: [replacement("True")],
        }),
      ];
      for (const h of cases) {
        const result = await run(runDeploy, ["--yes"], h);
        expect(result.stderr).toBe("");
        const calls = h.calls.filter((call) => call !== "protect");
        expect(calls).toEqual(["bootstrap:123456789012", "deploy", "webhook"]);
      }
    });

    it("deploys nothing when the change set can't be created, and still deletes it", async () => {
      const h = harness({ config: restored, coworkerStatus: "UPDATE_COMPLETE", failPrepare: true });
      const result = await run(runDeploy, ["--yes"], h);
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain(
        "Couldn't check whether this deploy replaces the coworker's restored database: cdk deploy failed (exit code 1). No LGTMoose stack was changed.",
      );
      expect(h.calls).toEqual([
        "bootstrap:123456789012",
        `prepare:${STACK_NAMES.coworker}`,
        "deleteChangeSet",
      ]);
    });

    it("only warns when the change set can't be deleted", async () => {
      const h = harness({
        config: restored,
        coworkerStatus: "UPDATE_COMPLETE",
        changeSetChanges: [],
        failDeleteChangeSet: true,
      });
      const result = await run(runDeploy, ["--yes"], h);
      expect(result.exitCode).toBe(0);
      expect(result.all).toContain(`Warning: couldn't delete change set ${h.changeSets[0]}`);
      expect(h.calls).toContain("deploy");
    });
  });

  it("stops before CloudFormation when setup hasn't run", async () => {
    const noConfig = harness({ config: null });
    const result = await run(runDeploy, [], noConfig);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("Run pnpm lgtmoose setup first");
    expect(noConfig.calls).toEqual([]);

    const noApp = harness({ secrets: {} });
    expect((await run(runDeploy, [], noApp)).stderr).toContain(
      `${SECRET_NAMES.githubApp} doesn't exist`,
    );
    expect(noApp.calls).toEqual([]);
  });

  it("refuses a webhook secret that doesn't belong to the App", async () => {
    const h = harness({ secrets: { ...goodSecrets, [SECRET_NAMES.githubWebhook]: "OTHER" } });
    const result = await run(runDeploy, [], h);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("doesn't belong to this App");
    expect(h.calls).toEqual([]);
  });

  it("says to run auth again for a provider credential scheduled for deletion", async () => {
    const config = {
      ...bedrockConfig,
      providers: [{ id: "codex", harness: "codex", auth: "chatgpt-login" }],
    };
    const h = harness({ config, scheduled: [SECRET_NAMES.provider("codex")] });
    const result = await run(runDeploy, [], h);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("is scheduled for deletion in eu-west-2");
    expect(result.stderr).toContain("pnpm lgtmoose auth for it again");
    expect(h.calls).toEqual([]);
  });

  it("needs a stored credential for every provider that isn't Bedrock", async () => {
    const config = {
      ...bedrockConfig,
      providers: [{ id: "codex", harness: "codex", auth: "chatgpt-login" }],
    };
    const missing = harness({ config });
    const result = await run(runDeploy, [], missing);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain(`${SECRET_NAMES.provider("codex")}, which doesn't exist`);

    const present = harness({
      config,
      secrets: { ...goodSecrets, [SECRET_NAMES.provider("codex")]: "token" },
    });
    expect((await run(runDeploy, [], present)).exitCode).toBe(0);
  });

  it("needs no deployment secret for a personal provider: each person stores their own", async () => {
    const h = harness({
      config: {
        ...bedrockConfig,
        providers: [
          ...bedrockConfig.providers,
          { id: "codex", harness: "codex", credentials: "personal", auth: "api-key" },
        ],
      },
    });
    const result = await run(runDeploy, [], h);
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    expect(result.all).not.toContain(SECRET_NAMES.provider("codex"));
  });

  it("reports an invalid config by key", async () => {
    const h = harness({ config: { ...bedrockConfig, profile: "huge" } });
    const result = await run(runDeploy, [], h);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("profile");
  });

  it("rejects unknown flags with help", async () => {
    const result = await run(runDeploy, ["--purge"], harness());
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("Usage: lgtmoose deploy");
  });
});

describe("lgtmoose destroy", () => {
  it("turns off deletion protection through RDS, deletes the stacks and says what it kept", async () => {
    const confirm = vi.fn(() => Promise.resolve(true));
    const h = harness({ prompter: { confirm } });
    const result = await run(runDestroy, [], h);
    expect(result.stderr).toBe("");
    expect(confirm).toHaveBeenCalledOnce();
    expect(h.calls).toEqual(["unprotect", "destroy", "webhook"]);
    expect(h.protection).toEqual(["lgtmoose-db-1:false"]);
    expect(h.deployed).toEqual([]);
    expect(h.destroyed).toEqual([{ [CDK_CONTEXT.allowDatabaseDeletion]: "true" }]);
    expect(h.webhooks).toEqual([{ url: PLACEHOLDER_WEBHOOK_URL }]);
    expect(result.all).toContain("final snapshot of database lgtmoose-db-1");
    expect(result.all).toContain("artifact bucket: lgtmoose-artifacts-1");
    expect(result.all).toContain("arn:aws:secretsmanager:eu-west-2:1:secret:db");
  });

  it("turns protection back on when the stacks can't be deleted", async () => {
    const h = harness({ failDestroy: true });
    const result = await run(runDestroy, ["--yes"], h);
    expect(result.exitCode).toBe(1);
    expect(h.calls).toEqual(["unprotect", "destroy", "protect"]);
  });

  it("turns protection back on when the --purge stack update fails", async () => {
    const h = harness({ failDataDeploy: true });
    const result = await run(runDestroy, ["--purge", "--yes"], h);
    expect(result.exitCode).toBe(1);
    // The failed update may still have finished in CloudFormation, so it's switched back too.
    expect(h.calls).toEqual(["unprotect", "deploy", "deploy", "protect"]);
    expect(result.stderr).toContain(`${STACK_NAMES.data} may still be set to delete its data`);
    expect(result.stderr).toContain(
      "Turned deletion protection back on for database lgtmoose-db-1",
    );
  });

  it("switches the Data stack back to keeping its data when destroy --purge fails later", async () => {
    const h = harness({ failDestroy: true });
    const result = await run(runDestroy, ["--purge", "--yes"], h);
    expect(result.exitCode).toBe(1);
    expect(h.calls).toEqual(["unprotect", "deploy", "destroy", "deploy", "protect"]);
    expect(h.deployed[1]).toEqual({
      stacks: [STACK_NAMES.data],
      exclusively: true,
      askToApprove: false,
    });
    expect(result.stderr).toContain("Switched the Data stack back to keeping its data");
  });

  it("restores protection when turning it off fails partway", async () => {
    const h = harness({ failUnprotect: true });
    const result = await run(runDestroy, ["--yes"], h);
    expect(result.exitCode).toBe(1);
    expect(h.calls).toEqual(["unprotect", "protect"]);
    expect(result.stderr).toContain(
      "Turned deletion protection back on for database lgtmoose-db-1",
    );
  });

  it("doesn't claim protection is back on for a database that's gone", async () => {
    const h = harness({ failDestroy: true, database: "missing" });
    const result = await run(runDestroy, ["--yes"], h);
    expect(result.stderr).toContain("Database lgtmoose-db-1 is already gone or being deleted");
    expect(result.stderr).not.toContain("back on");
  });

  it("says so when protection can't be turned back on", async () => {
    const h = harness({ failDestroy: true, failProtect: true });
    const result = await run(runDestroy, ["--yes"], h);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("cdk destroy failed");
    expect(result.stderr).toContain(
      "Deletion protection is still off on lgtmoose-db-1 (AccessDenied)",
    );
  });

  it("doesn't claim a snapshot of a database that was already gone", async () => {
    const h = harness({ dataStatus: "DELETE_FAILED", database: "missing" });
    const result = await run(runDestroy, ["--yes"], h);
    expect(result.exitCode).toBe(0);
    expect(result.all).not.toContain("final snapshot of database");
    expect(result.all).toContain("artifact bucket: lgtmoose-artifacts-1");
  });

  it("says the App's webhook now points at the placeholder", async () => {
    const result = await run(runDestroy, ["--yes"], harness());
    expect(result.all).toContain("webhook now points at a placeholder");
    expect(result.all).not.toContain("untouched");
  });

  it("recovers from an earlier destroy that left the Data stack in DELETE_FAILED", async () => {
    const h = harness({ dataStatus: "DELETE_FAILED" });
    const result = await run(runDestroy, ["--yes"], h);
    expect(result.exitCode).toBe(0);
    expect(h.calls).toEqual(["unprotect", "destroy", "webhook"]);
  });

  it("finds the database from the stack's resources after a create that couldn't roll back", async () => {
    const h = harness({ dataStatus: "ROLLBACK_FAILED", noDataOutputs: true });
    const result = await run(runDestroy, ["--purge", "--yes"], h);
    expect(result.exitCode).toBe(0);
    expect(h.calls).toEqual(["unprotect", "destroy", "webhook"]);
    expect(h.protection).toEqual(["lgtmoose-db-1:false"]);
  });

  it("switches the Data stack to delete its data with --purge", async () => {
    const h = harness();
    const result = await run(runDestroy, ["--purge", "--yes"], h);
    expect(result.exitCode).toBe(0);
    expect(h.calls).toEqual(["unprotect", "deploy", "destroy", "webhook"]);
    const context = { [CDK_CONTEXT.allowDatabaseDeletion]: "true", [CDK_CONTEXT.purge]: "true" };
    expect(h.deployed).toEqual([
      { stacks: [STACK_NAMES.data], exclusively: true, askToApprove: false, context },
    ]);
    expect(h.destroyed).toEqual([context]);
    expect(result.all).toContain("redeployed from this checkout");
    expect(result.all).toContain("expire on their own");
    expect(result.all).not.toContain("Kept:");
  });

  it("says what --purge couldn't delete when the Data stack can't be updated", async () => {
    const h = harness({ dataStatus: "DELETE_FAILED" });
    const result = await run(runDestroy, ["--purge", "--yes"], h);
    expect(h.calls).toEqual(["unprotect", "destroy", "webhook"]);
    expect(result.all).toContain("couldn't be switched to delete its data");
    expect(result.all).toContain("May be kept:");
  });

  it("deletes nothing unless the person confirms", async () => {
    let asked = "";
    const h = harness({
      prompter: {
        confirm: (o) => {
          asked = o.message;
          return Promise.resolve(false);
        },
      },
    });
    const result = await run(runDestroy, [], h);
    expect(asked).toBe("Delete the stacks?");
    expect(result.exitCode).toBe(0);
    expect(result.all).toContain("Nothing was deleted");
    expect(h.calls).toEqual([]);
  });

  it("hedges what a Data stack it couldn't update at the start keeps (NIC-1793)", async () => {
    const h = harness({ dataStatus: "DELETE_FAILED" });
    const result = await run(runDestroy, ["--yes"], h);
    expect(result.exitCode).toBe(0);
    expect(result.all).toContain(
      `${STACK_NAMES.data} is DELETE_FAILED: if an earlier pnpm lgtmoose destroy --purge set it to delete its data, its database, secret and artifact bucket may not be kept.`,
    );
    expect(result.all).toContain(
      `May be kept: ${STACK_NAMES.data} was DELETE_FAILED when destroy started, so an earlier pnpm lgtmoose destroy --purge may have set it to delete these with no snapshot.`,
    );
    expect(result.all).toContain("  final snapshot of database lgtmoose-db-1");
    expect(result.all).not.toContain("Kept:");
    // A stack CloudFormation can update was switched back by the run that failed, or never switched.
    const plain = await run(runDestroy, ["--yes"], harness());
    expect(plain.all).toContain("Kept:\n  final snapshot of database lgtmoose-db-1");
    expect(plain.all).not.toContain("May be kept");
    expect(plain.all).not.toContain("may not be kept");
  });

  it("doesn't hedge a Data stack whose first create failed (NIC-1793)", async () => {
    for (const dataStatus of ["ROLLBACK_FAILED", "CREATE_FAILED"]) {
      const result = await run(runDestroy, ["--yes"], harness({ dataStatus }));
      expect(result.exitCode).toBe(0);
      expect(result.all).toContain("Kept:\n  final snapshot of database lgtmoose-db-1");
      expect(result.all).not.toContain("May be kept");
      expect(result.all).not.toContain("may not be kept");
    }
  });

  it("names nothing before the prompt when the Data stack is already gone (NIC-1793)", async () => {
    for (const args of [["--yes"], ["--purge", "--yes"]]) {
      const h = harness({ dataStatus: "" });
      const result = await run(runDestroy, args, h);
      expect(result.exitCode).toBe(0);
      expect(h.output().split("\n")[0]).toBe(
        args.includes("--purge")
          ? "This deletes the LGTMoose stacks in eu-west-2. Postgres logs in CloudWatch expire on their own retention schedule."
          : "This deletes the LGTMoose stacks in eu-west-2.",
      );
    }
  });

  it("never creates the Data stack just to delete it", async () => {
    const h = harness({ dataStatus: "" });
    await run(runDestroy, ["--purge", "--yes"], h);
    expect(h.calls).toEqual(["destroy", "webhook"]);
  });

  describe("with the coworker deployed", () => {
    const coworker = { enabled: true, model: coworkerModel };
    const withCoworker = { ...bedrockConfig, coworker };

    it("turns off protection on the coworker's database too and says what it kept", async () => {
      const h = harness({ config: withCoworker, coworkerStatus: "UPDATE_COMPLETE" });
      const result = await run(runDestroy, ["--yes"], h);
      expect(result.exitCode).toBe(0);
      expect(h.calls).toEqual(["unprotect", "unprotect", "destroy", "webhook"]);
      expect(h.protection).toEqual(["lgtmoose-db-1:false", "coworker-db-1:false"]);
      expect(result.all).toContain("the coworker's) are kept as final snapshots");
      expect(result.all).toContain("the coworker's database may be kept as a final snapshot");
      expect(result.all).toContain(
        "Copies a restore made of the coworker's database, if any, are kept",
      );
    });

    it("says before and after that the coworker's credentials are deleted (NIC-2351)", async () => {
      const note = "The coworker's chat secret (its Slack and API credentials)";
      for (const flags of [["--yes"], ["--purge", "--yes"]]) {
        const h = harness({ config: withCoworker, coworkerStatus: "UPDATE_COMPLETE" });
        const result = await run(runDestroy, flags, h);
        expect(result.exitCode).toBe(0);
        expect(result.all.split(note)).toHaveLength(3);
      }
      const none = await run(runDestroy, ["--yes"], harness());
      expect(none.all).not.toContain(note);
    });

    it("names only the coworker's database when the Data stack is already gone (NIC-1793)", async () => {
      const plain = harness({
        config: withCoworker,
        coworkerStatus: "UPDATE_COMPLETE",
        dataStatus: "",
      });
      const kept = await run(runDestroy, ["--yes"], plain);
      expect(kept.exitCode).toBe(0);
      expect(plain.output().split("\n")[0]).toBe(
        "This deletes the LGTMoose stacks in eu-west-2. The coworker's database is kept as a final snapshot.",
      );
      expect(plain.protection).toEqual(["coworker-db-1:false"]);
      const purge = harness({
        config: withCoworker,
        coworkerStatus: "UPDATE_COMPLETE",
        dataStatus: "",
      });
      const purged = await run(runDestroy, ["--purge", "--yes"], purge);
      expect(purged.exitCode).toBe(0);
      expect(purge.output()).toContain(
        `This deletes the LGTMoose stacks in eu-west-2. The coworker's database and its secret will be deleted for good. First ${STACK_NAMES.coworker} is redeployed from this checkout`,
      );
      expect(purge.output()).not.toContain("reviewer's");
      expect(purge.output()).not.toContain("artifact bucket");
    });

    it("says the next deploy restores the coworker while restoreFromSnapshot is set (NIC-1790)", async () => {
      const restoring = {
        ...bedrockConfig,
        coworker: { ...coworker, restoreFromSnapshot: "coworker-before-incident" },
      };
      for (const args of [["--yes"], ["--purge", "--yes"]]) {
        const h = harness({ config: restoring, coworkerStatus: "UPDATE_COMPLETE" });
        const result = await run(runDestroy, args, h);
        expect(result.exitCode).toBe(0);
        expect(result.all).toContain(
          "coworker.restoreFromSnapshot is still set, so the next deploy with the coworker on rebuilds the coworker's database from snapshot coworker-before-incident, back to the time the snapshot's data is from: rows written after that time aren't in it, and the rows of people forgotten since then are back, as are people removed from the people list since then.",
        );
        expect(result.all).toContain(
          "The coworker's function logs are deleted whenever its stack is, so the log lines needed to redo the changes made since that time, such as forgets and people list changes, are gone unless someone saved them.",
        );
        expect(result.all).toContain(
          "It pauses the coworker until an admin runs /coworker resume.",
        );
        expect(result.all).toContain(
          "Unless you mean to restore, remove restoreFromSnapshot and replaceRestoredDatabase before that deploy for an empty database. To restore, read After the restore in docs/coworker-restore.md for what the rebuild changes before anyone runs /coworker resume, and keep the snapshot while the key names it.",
        );
        expect(result.all).toContain(
          "deploy starts the reviewer again with a new, empty database.",
        );
        expect(result.all).not.toContain("deploy starts again with a new, empty database.");
      }
    });

    it("prints the restore line for a snapshot ARN, and when --purge can't switch the coworker", async () => {
      const arn = "arn:aws:rds:us-east-1:123456789012:snapshot:coworker-before-incident";
      const restoring = { ...bedrockConfig, coworker: { ...coworker, restoreFromSnapshot: arn } };
      const h = harness({ config: restoring, coworkerStatus: "DELETE_FAILED" });
      const result = await run(runDestroy, ["--purge", "--yes"], h);
      expect(result.exitCode).toBe(0);
      expect(result.all).toContain(`${STACK_NAMES.coworker} is DELETE_FAILED`);
      expect(result.all).toContain(
        `the next deploy with the coworker on rebuilds the coworker's database from snapshot ${arn}, back to the time the snapshot's data is from`,
      );
    });

    it("gives the same restore note while the coworker is off with restoreFromSnapshot set (NIC-1807)", async () => {
      const off = {
        ...bedrockConfig,
        coworker: { ...coworker, enabled: false, restoreFromSnapshot: "coworker-before-incident" },
      };
      const on = {
        ...bedrockConfig,
        coworker: { ...coworker, restoreFromSnapshot: "coworker-before-incident" },
      };
      const offResult = await run(runDestroy, ["--yes"], harness({ config: off }));
      const onResult = await run(
        runDestroy,
        ["--yes"],
        harness({ config: on, coworkerStatus: "UPDATE_COMPLETE" }),
      );
      const note = (text: string) =>
        text
          .split("\n")
          .find((line) => line.startsWith("coworker.restoreFromSnapshot is still set"));
      expect(note(offResult.all)).toBeDefined();
      expect(note(offResult.all)).toBe(note(onResult.all));
      expect(offResult.all).toContain(
        "deploy starts the reviewer again with a new, empty database.",
      );
    });

    it("says a restore's copies are kept while restoreFromSnapshot is set and no coworker stack is left (NIC-1811)", async () => {
      for (const enabled of [false, true]) {
        for (const args of [["--yes"], ["--purge", "--yes"]]) {
          const config = {
            ...bedrockConfig,
            coworker: { ...coworker, enabled, restoreFromSnapshot: "coworker-before-incident" },
          };
          const result = await run(runDestroy, args, harness({ config }));
          expect(result.exitCode).toBe(0);
          // --purge also prints the line before its prompt; check the summary at the end.
          const summary = result.all.slice(result.all.indexOf("Deleted the LGTMoose stacks"));
          expect(summary).toContain(
            "Copies a restore made of the coworker's database, if any, are kept",
          );
        }
      }
    });

    it("doesn't mention a restore's copies while the coworker is off and restoreFromSnapshot is unset", async () => {
      const off = { ...bedrockConfig, coworker: { ...coworker, enabled: false } };
      const result = await run(runDestroy, ["--yes"], harness({ config: off }));
      expect(result.exitCode).toBe(0);
      expect(result.all).not.toContain("Copies a restore made");
    });

    it("says before the --purge prompt that a restore's copies stay (NIC-1825)", async () => {
      const prompted = (text: string) => text.split("\n").find((l) => l.startsWith("This deletes"));
      const off = {
        ...bedrockConfig,
        coworker: { ...coworker, enabled: false, restoreFromSnapshot: "coworker-before-incident" },
      };
      for (const h of [
        harness({ config: withCoworker, coworkerStatus: "UPDATE_COMPLETE" }),
        harness({ config: off }),
      ]) {
        const result = await run(runDestroy, ["--purge", "--yes"], h);
        expect(prompted(result.all)).toContain(
          "Copies a restore made of the coworker's database, if any, are kept",
        );
      }
      const plain = await run(runDestroy, ["--purge", "--yes"], harness({ config: bedrockConfig }));
      expect(prompted(plain.all)).not.toContain("Copies a restore made");
    });

    it('prints a restore\'s copies before asking, and asks "Delete the stacks and their data?" (NIC-1825, NIC-1827)', async () => {
      const withKey = (enabled: boolean) => ({
        ...bedrockConfig,
        coworker: { ...coworker, enabled, restoreFromSnapshot: "coworker-before-incident" },
      });
      const cases = [
        { config: withCoworker, coworkerStatus: "UPDATE_COMPLETE" },
        { config: withKey(false) },
        { config: withKey(true) },
      ];
      for (const options of cases) {
        let shownBeforeAsking = "";
        let asked = "";
        const h = harness({
          ...options,
          prompter: {
            confirm: (o) => {
              shownBeforeAsking = h.output();
              asked = o.message;
              return Promise.resolve(false);
            },
          },
        });
        const result = await run(runDestroy, ["--purge"], h);
        expect(result.all).toContain("Nothing was deleted.");
        expect(shownBeforeAsking).toContain(
          "Copies a restore made of the coworker's database, if any, are kept",
        );
        expect(asked).toBe("Delete the stacks and their data?");
      }
      let askedPlain = "";
      const plain = harness({
        config: bedrockConfig,
        prompter: {
          confirm: (o) => {
            askedPlain = o.message;
            return Promise.resolve(false);
          },
        },
      });
      await run(runDestroy, ["--purge"], plain);
      expect(askedPlain).toBe("Delete the stacks and their data?");
    });

    it("asks before the prompt for restore step 1 while a restore is set up (NIC-1810, NIC-1838)", async () => {
      const restoring = {
        ...bedrockConfig,
        coworker: { ...coworker, restoreFromSnapshot: "coworker-before-incident" },
      };
      const before = (text: string) => text.split("\n").find((l) => l.startsWith("This deletes"));
      for (const args of [[], ["--purge"]]) {
        let shown = "";
        const h = harness({
          config: restoring,
          coworkerStatus: "UPDATE_COMPLETE",
          prompter: {
            confirm: () => {
              shown = h.output();
              return Promise.resolve(false);
            },
          },
        });
        await run(runDestroy, args, h);
        expect(before(shown)).toContain(
          "Deleting the coworker's stack deletes its function logs and its commands: if the next deploy will restore from coworker.restoreFromSnapshot, first do step 1 of docs/coworker-restore.md, which includes: pause the coworker, save the log lines it lists from the function logs, and keep the replies of /coworker people list and /coworker spend.",
        );
      }
      // With --yes there is no pause to save them in, so it says they are gone unless saved.
      for (const args of [["--yes"], ["--purge", "--yes"]]) {
        const h = harness({ config: restoring, coworkerStatus: "UPDATE_COMPLETE" });
        const result = await run(runDestroy, args, h);
        expect(before(result.all)).toContain("are gone unless someone saved them before.");
        expect(before(result.all)).not.toContain("first do step 1");
      }
      const plain = harness({ config: withCoworker, coworkerStatus: "UPDATE_COMPLETE" });
      const result = await run(runDestroy, ["--yes"], plain);
      expect(before(result.all)).not.toContain("function logs are deleted with its stack");
      // A coworker stack with no database (a first create that rolled back) has no functions or
      // commands, so there is no step 1 to do.
      for (const args of [["--yes"], []]) {
        const empty = harness({
          config: restoring,
          coworkerStatus: "ROLLBACK_COMPLETE",
          coworkerDatabases: [],
          prompter: { confirm: () => Promise.resolve(false) },
        });
        const shown = await run(runDestroy, args, empty);
        expect(before(shown.all)).not.toContain("function logs");
        expect(before(shown.all)).not.toContain("first do step 1");
      }
    });

    it("refuses --purge when its redeploy would restore or replace the coworker's database (NIC-1860)", async () => {
      const restoring = (snapshot: string) => ({
        ...bedrockConfig,
        coworker: { ...coworker, restoreFromSnapshot: snapshot },
      });
      const restoredA = `${restoredDatabaseId("snap-a")}0A1B2C3D`;
      for (const [config, held, reason] of [
        [restoring("snap-b"), [restoredA], "restored from a snapshot other than"],
        [withCoworker, [restoredA], "but coworker.restoreFromSnapshot is unset"],
        [restoring("snap-a"), ["DatabaseB269D8BB"], "wasn't restored from it"],
      ] as const) {
        const h = harness({
          config,
          coworkerStatus: "UPDATE_COMPLETE",
          coworkerLogicalIds: [...held],
        });
        const result = await run(runDestroy, ["--purge", "--yes"], h);
        expect(result.exitCode).toBe(1);
        expect(result.stderr).toContain(reason);
        expect(result.stderr).toContain(
          "so that deploy would restore or replace the coworker's database partway through destroy.",
        );
        expect(result.stderr).toContain("Nothing was deleted.");
        expect(h.calls).toEqual([]);
        // Without --purge nothing is redeployed, so nothing is refused.
        const plain = harness({
          config,
          coworkerStatus: "UPDATE_COMPLETE",
          coworkerLogicalIds: [...held],
        });
        expect((await run(runDestroy, ["--yes"], plain)).exitCode).toBe(0);
      }
      // The config builds the database the stack holds, so --purge goes ahead.
      const same = harness({
        config: restoring("snap-a"),
        coworkerStatus: "UPDATE_COMPLETE",
        coworkerLogicalIds: [restoredA],
      });
      expect((await run(runDestroy, ["--purge", "--yes"], same)).exitCode).toBe(0);
      // A stack CloudFormation can't update isn't redeployed, so it isn't checked.
      const stuck = harness({
        config: restoring("snap-b"),
        coworkerStatus: "UPDATE_ROLLBACK_FAILED",
        coworkerLogicalIds: [restoredA],
      });
      expect((await run(runDestroy, ["--purge", "--yes"], stuck)).exitCode).toBe(0);
    });

    it("names a coworker database an earlier destroy already deleted as a restore point (NIC-1863)", async () => {
      const restoring = {
        ...bedrockConfig,
        coworker: { ...coworker, restoreFromSnapshot: "coworker-before-incident" },
      };
      const h = harness({
        config: restoring,
        coworkerStatus: "DELETE_FAILED",
        coworkerDatabases: [],
        coworkerDeletedDatabases: ["coworker-db-1"],
      });
      const result = await run(runDestroy, ["--yes"], h);
      expect(result.exitCode).toBe(0);
      expect(result.all).toContain(
        "If a final snapshot of the coworker's database coworker-db-1 was kept when it was deleted",
      );
      expect(result.all).toContain("the coworker's database may be kept as a final snapshot");
      // It is gone, so nothing touches it, and the prompt doesn't name it.
      expect(h.protection).toEqual(["lgtmoose-db-1:false"]);
      expect(h.output().split("\n")[0]).toContain("The database is kept as a final snapshot");
    });

    it("names the coworker database's final snapshot, if one was kept, as a newer restore point, unless --purge switched its stack (NIC-1813, NIC-1837)", async () => {
      const restoring = {
        ...bedrockConfig,
        coworker: { ...coworker, restoreFromSnapshot: "coworker-before-incident" },
      };
      const hint =
        "If a final snapshot of the coworker's database coworker-db-1 was kept when it was deleted (the newest manual snapshot of that instance in the RDS console), naming it in restoreFromSnapshot, unless the key already names it, restores the data as of that deletion.";
      const kept = await run(
        runDestroy,
        ["--yes"],
        harness({ config: restoring, coworkerStatus: "UPDATE_COMPLETE" }),
      );
      expect(kept.all).toContain(hint);
      const purged = await run(
        runDestroy,
        ["--purge", "--yes"],
        harness({ config: restoring, coworkerStatus: "UPDATE_COMPLETE" }),
      );
      expect(purged.all).not.toContain(hint);
      // A coworker stack --purge couldn't switch still keeps its final snapshot.
      const notSwitched = await run(
        runDestroy,
        ["--purge", "--yes"],
        harness({ config: restoring, coworkerStatus: "UPDATE_ROLLBACK_FAILED" }),
      );
      expect(notSwitched.all).toContain(hint);
      // The stack can still list a database this run didn't find, as while RDS is deleting it. It is
      // named too, without claiming this run kept its snapshot (NIC-1837).
      const gone = await run(
        runDestroy,
        ["--yes"],
        harness({
          config: restoring,
          coworkerStatus: "DELETE_FAILED",
          database: { missing: ["coworker-db-1"] },
        }),
      );
      expect(gone.all).toContain(hint);
    });

    it("doesn't mention a restore while restoreFromSnapshot is unset", async () => {
      const h = harness({ config: withCoworker, coworkerStatus: "UPDATE_COMPLETE" });
      const result = await run(runDestroy, ["--yes"], h);
      expect(result.all).not.toContain("restoreFromSnapshot is still set");
      expect(result.all).toContain("deploy starts again with a new, empty database.");
    });

    it("switches both stacks to delete their data with --purge", async () => {
      const h = harness({ config: withCoworker, coworkerStatus: "UPDATE_COMPLETE" });
      const result = await run(runDestroy, ["--purge", "--yes"], h);
      expect(result.exitCode).toBe(0);
      expect(h.calls).toEqual(["unprotect", "unprotect", "deploy", "deploy", "destroy", "webhook"]);
      const context = { [CDK_CONTEXT.allowDatabaseDeletion]: "true", [CDK_CONTEXT.purge]: "true" };
      expect(h.deployed).toEqual([
        { stacks: [STACK_NAMES.data], exclusively: true, askToApprove: false, context },
        { stacks: [STACK_NAMES.coworker], exclusively: true, askToApprove: false, context },
      ]);
      expect(result.all).toContain(`the Data and ${STACK_NAMES.coworker} stacks are redeployed`);
      expect(result.all).not.toContain("Kept:");
      expect(result.all).toContain(
        "Copies a restore made of the coworker's database, if any, are kept",
      );
    });

    it("switches the Data stack back and protects both databases when the coworker's update fails", async () => {
      const h = harness({
        config: withCoworker,
        coworkerStatus: "UPDATE_COMPLETE",
        failCoworkerDeploy: true,
      });
      const result = await run(runDestroy, ["--purge", "--yes"], h);
      expect(result.exitCode).toBe(1);
      expect(h.calls).toEqual([
        "unprotect",
        "unprotect",
        "deploy",
        "deploy",
        "deploy",
        "deploy",
        "protect",
        "protect",
      ]);
      expect(h.deployed[2]).toEqual({
        stacks: [STACK_NAMES.data],
        exclusively: true,
        askToApprove: false,
      });
      expect(h.protection.slice(2)).toEqual(["lgtmoose-db-1:true", "coworker-db-1:true"]);
      expect(result.stderr).toContain("Switched the Data stack back to keeping its data");
      expect(result.stderr).toContain(
        `${STACK_NAMES.coworker} may still be set to delete its data`,
      );
    });

    it("has nothing to switch or list for a coworker stack with no database", async () => {
      const h = harness({
        config: withCoworker,
        coworkerStatus: "ROLLBACK_COMPLETE",
        coworkerDatabases: [],
        // The rollback deleted the database it created, which never held the coworker's data.
        coworkerDeletedDatabases: ["coworker-db-rolled-back"],
      });
      const result = await run(runDestroy, ["--purge", "--yes"], h);
      expect(result.exitCode).toBe(0);
      expect(h.calls).toEqual(["unprotect", "deploy", "destroy", "webhook"]);
      expect(result.all).not.toContain("couldn't be switched");
      expect(result.all).not.toContain("the coworker's database may be kept");
      expect(result.all).not.toContain("coworker-db-rolled-back");
      expect(result.all).toContain("First the Data stack is redeployed");
      expect(result.all).not.toContain("Copies a restore made");
    });

    it("says what --purge couldn't switch when the coworker's stack can't be updated", async () => {
      const h = harness({ config: withCoworker, coworkerStatus: "DELETE_FAILED" });
      const result = await run(runDestroy, ["--purge", "--yes"], h);
      expect(result.exitCode).toBe(0);
      expect(h.calls).toEqual(["unprotect", "unprotect", "deploy", "destroy", "webhook"]);
      expect(result.all).toContain(`${STACK_NAMES.coworker} is DELETE_FAILED`);
      expect(result.all).toContain("the coworker's database may be kept as a final snapshot");
      expect(result.all).not.toContain("final snapshot of database lgtmoose-db-1");
    });

    it("refuses before deleting anything when the coworker is off but its stack is left", async () => {
      const confirm = vi.fn(() => Promise.resolve(true));
      const h = harness({ coworkerStatus: "UPDATE_COMPLETE", prompter: { confirm } });
      const result = await run(runDestroy, [], h);
      expect(result.exitCode).toBe(1);
      expect(confirm).not.toHaveBeenCalled();
      expect(h.calls).toEqual([]);
      expect(result.stderr).toContain("coworker.enabled is off");
      expect(result.stderr).toContain("after turning off its database's deletion protection");
      // Deleting it by hand keeps the database's final snapshot, which destroy can't name later.
      expect(result.stderr).toContain(
        "Once deleted, the stack keeps its database, if it has one, as a final snapshot",
      ); // NIC-1824
      // Unless a failed --purge left the stack set to delete its data (NIC-1851).
      expect(result.stderr).toContain(
        "Secrets Manager, unless an earlier pnpm lgtmoose destroy --purge that failed left the stack set to delete its data: then it keeps neither. Nothing was deleted.",
      );
      expect(result.stderr).toContain("Nothing was deleted");
      expect(result.stderr).not.toContain("function logs");
      expect(result.stderr).not.toContain("rebuilds the coworker's database");
    });

    it("asks for restore step 1 before both ways out of the coworker-off refusal (NIC-1834, NIC-1838)", async () => {
      const config = {
        ...bedrockConfig,
        coworker: { enabled: false, restoreFromSnapshot: "coworker-before-incident" },
      };
      const h = harness({ config, coworkerStatus: "UPDATE_COMPLETE" });
      const result = await run(runDestroy, ["--yes"], h);
      expect(result.exitCode).toBe(1);
      expect(h.calls).toEqual([]);
      expect(result.stderr).toContain(
        "Deleting the coworker's stack deletes its function logs and its commands: if the next deploy with the coworker on will restore from coworker.restoreFromSnapshot, first do step 1 of docs/coworker-restore.md, which includes: pause the coworker, save the log lines it lists from the function logs, and keep the replies of /coworker people list and /coworker spend. Turn coworker.enabled back on and run pnpm lgtmoose destroy again. Or, instead of turning it back on, delete ",
      );
      // What that deploy does, for a stack deleted by hand, which never reaches destroy's end (NIC-1848).
      expect(result.stderr).toContain(
        `then it keeps neither. coworker.restoreFromSnapshot is set, so once ${STACK_NAMES.coworker} is deleted, either way, the next deploy with the coworker on rebuilds the coworker's database from snapshot coworker-before-incident, back to the time the snapshot's data is from: rows written after that time aren't in it, and the rows of people forgotten since then are back, as are people removed from the people list since then. It pauses the coworker until an admin runs /coworker resume.`,
      );
      expect(result.stderr).toContain(
        "Unless you mean to restore, remove restoreFromSnapshot and replaceRestoredDatabase before that deploy for an empty database.",
      );
      expect(result.stderr).toContain(
        "keep the snapshot while the key names it. Nothing was deleted.",
      );
    });
  });

  it("doesn't recreate a stack destroy already deleted when it switches stacks back", async () => {
    const h = harness({ failDestroy: true, dataGoneAfterDestroy: true });
    const result = await run(runDestroy, ["--purge", "--yes"], h);
    expect(result.exitCode).toBe(1);
    expect(h.calls).toEqual(["unprotect", "deploy", "destroy", "protect"]);
    expect(result.stderr).toContain(
      `${STACK_NAMES.data} was already deleted, and its database may have gone`,
    );
    expect(result.stderr).not.toContain("Switched");
  });

  it("doesn't redeploy a stack it can't read after a failure, and says it may delete its data", async () => {
    const h = harness({ failDestroy: true, describeFailsAfterDestroy: true });
    const result = await run(runDestroy, ["--purge", "--yes"], h);
    expect(result.exitCode).toBe(1);
    expect(h.calls).toEqual(["unprotect", "deploy", "destroy", "protect"]);
    expect(result.stderr).toContain(`Couldn't read ${STACK_NAMES.data} to switch it back`);
  });

  it("says a stack being deleted after a failure may take its data with it", async () => {
    const h = harness({ failDestroy: true, dataStatusAfterDestroy: "DELETE_IN_PROGRESS" });
    const result = await run(runDestroy, ["--purge", "--yes"], h);
    expect(result.exitCode).toBe(1);
    expect(h.calls).toEqual(["unprotect", "deploy", "destroy", "protect"]);
    expect(result.stderr).toContain(`${STACK_NAMES.data} is being deleted`);
    expect(result.stderr).not.toContain("wait for it");
  });

  it("says to wait for a stack still updating after a failure", async () => {
    const h = harness({ failDestroy: true, dataStatusAfterDestroy: "UPDATE_IN_PROGRESS" });
    const result = await run(runDestroy, ["--purge", "--yes"], h);
    expect(result.exitCode).toBe(1);
    expect(h.calls).toEqual(["unprotect", "deploy", "destroy", "protect"]);
    expect(result.stderr).toContain(`${STACK_NAMES.data} is UPDATE_IN_PROGRESS: wait for it`);
    expect(result.stderr).toContain("deletion protection may go off again");
  });

  it("says a stack it can't update after a failure may still delete its data", async () => {
    const h = harness({ failDestroy: true, dataStatusAfterDestroy: "DELETE_FAILED" });
    const result = await run(runDestroy, ["--purge", "--yes"], h);
    expect(result.exitCode).toBe(1);
    expect(h.calls).toEqual(["unprotect", "deploy", "destroy", "protect"]);
    expect(result.stderr).toContain(
      `${STACK_NAMES.data} is DELETE_FAILED, so it couldn't be switched back`,
    );
  });

  it("still succeeds when the webhook can't be reset", async () => {
    const h = harness({ failWebhook: true });
    const result = await run(runDestroy, ["--yes"], h);
    expect(result.exitCode).toBe(0);
    expect(result.all).toContain("Couldn't reset the App's webhook URL (GitHub is down)");
  });
});
