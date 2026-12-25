import type { VerifyPlan } from "@lgtmoose/core";
import type { Repo } from "@lgtmoose/git";
import {
  DescribeSecretCommand,
  GetSecretValueCommand,
  ListSecretsCommand,
  type DescribeSecretCommandOutput,
} from "@aws-sdk/client-secrets-manager";
import { headKeys, runKeys, type PreparedReview } from "@lgtmoose/pipeline";
import type { VerifySecretsSender } from "@lgtmoose/verify-environments";
import { describe, expect, it } from "vitest";
import type { ArtifactStore } from "./ports.js";
import { buildVerifyPlanPrompt } from "@lgtmoose/roles";
import { renderVerifyPlan } from "@lgtmoose/summary";
import {
  VERIFY_PLAN_OFF,
  parseStoredPlan,
  prepareVerifyPlan,
  secretsManagerLoginNames,
  verifyPlanFor,
  verifyPlanNotMade,
  verifyPlanReply,
} from "./verify-plan.js";

const HEAD = "b".repeat(40);
const BASE = "a".repeat(40);
const RUN_ID = "11111111-2222-4333-8444-555555555555";
const KEY = headKeys("acme/shop", 7, HEAD).verifyPlan;

function store() {
  const objects = new Map<string, string>();
  return {
    objects,
    async getText(key: string) {
      return objects.get(key);
    },
    async putText(key: string, body: string) {
      objects.set(key, body);
    },
    async createText(key: string, body: string) {
      if (objects.has(key)) return undefined;
      objects.set(key, body);
      return "etag";
    },
    /** An object's ETag is its text. */
    async getTagged(key: string) {
      const text = objects.get(key);
      return text === undefined ? undefined : { text, etag: text };
    },
    async replaceText(key: string, body: string, etag: string) {
      if (objects.get(key) !== etag) return undefined;
      objects.set(key, body);
      return body;
    },
  } as unknown as ArtifactStore & { objects: Map<string, string> };
}

/**
 * A review prepared for the PR. `verify`: the base has a `verify:` block (NIC-1322), or with
 * `"apps"` one that uses `verify.apps` (NIC-1873).
 */
function prepared(enabled: boolean, verify: boolean | "apps" = false): PreparedReview {
  return {
    target: { owner: "acme", repo: "shop", number: 7 },
    pr: { title: "Fix totals", body: "Rounds totals.", headSha: HEAD, baseSha: BASE },
    config: {
      conventions: ["AGENTS.md"],
      verify_plan: { enabled },
      ...(verify === true ? { verify: { start: "pnpm start", environment: "staging" } } : {}),
      ...(verify === "apps"
        ? {
            verify: {
              apps: [
                { name: "web", paths: ["apps/web/**", "packages/ui/**"], environment: "staging" },
                { name: "api", paths: ["apps/api/**"], environment: "qa" },
              ],
            },
          }
        : {}),
    },
    mergeBase: BASE,
    files: [{ path: "src/total.ts", status: "modified" }],
  } as unknown as PreparedReview;
}

// The base has one convention file, AGENTS.md.
const repo = {
  async git(args: readonly string[]) {
    expect(args).toEqual(["ls-tree", "-r", "-z", "--full-tree", BASE]);
    return `100644 blob ${"c".repeat(40)}\tAGENTS.md\0`;
  },
  async readBlobs(blobs: readonly string[]) {
    return new Map(blobs.map((blob) => [blob, Buffer.from("Run pnpm test.")]));
  },
} as unknown as Repo;

const plan: VerifyPlan = {
  scenarios: [{ goal: "Totals round", steps: ["Open the cart"], expected: "$1.01" }],
};
const deps = (s: ArtifactStore) => ({ store: s, log: () => undefined });

describe("prepareVerifyPlan", () => {
  it("does nothing on a repository that didn't opt in", async () => {
    const s = store();
    s.objects.set(KEY, JSON.stringify({ version: 1, plan }));
    expect(
      await prepareVerifyPlan(deps(s), repo, prepared(false), { index: 4, answersOnly: false }),
    ).toEqual({});
  });

  it("adds a planner batch with the PR, the conventions and the tickets", async () => {
    const result = await prepareVerifyPlan(deps(store()), repo, prepared(true), {
      index: 4,
      answersOnly: false,
      tickets: [{ key: "ENG-1", title: "Round", description: "Round to cents." }],
    });
    expect(result.job).toEqual({ index: 4 });
    expect(result.batch?.index).toBe(4);
    expect(result.batch?.prompt).toContain('<untrusted source="pr_title">');
    expect(result.batch?.prompt).toContain("Run pnpm test.");
    expect(result.batch?.prompt).toContain('<untrusted source="ticket" key="ENG-1">');
    expect(result.batch?.prompt).toContain('- modified "src/total.ts"');
    expect(result.batch?.prompt).not.toContain("# Scenarios for verify runs");
  });

  it("asks for scenarios for verify runs when the base has a verify block (NIC-1322) and the deployment lists the repository (NIC-1356)", async () => {
    const result = await prepareVerifyPlan(deps(store()), repo, prepared(true, true), {
      index: 4,
      answersOnly: false,
      verifyRuns: { repos: ["acme/shop"], hosts: [], images: [] },
    });
    expect(result.batch?.prompt).toContain("# Scenarios for verify runs");
    expect(result.batch?.prompt).toContain("run_scenarios");
  });

  it("asks for none with verify runs off or the repository not listed (NIC-1356)", async () => {
    for (const verifyRuns of [undefined, { repos: ["acme/web"], hosts: [], images: [] }]) {
      const result = await prepareVerifyPlan(deps(store()), repo, prepared(true, true), {
        index: 4,
        answersOnly: false,
        ...(verifyRuns === undefined ? {} : { verifyRuns }),
      });
      expect(result.batch?.prompt).toContain('- modified "src/total.ts"');
      expect(result.batch?.prompt).not.toContain("# Scenarios for verify runs");
      expect(result.batch?.prompt).not.toContain("run_scenarios");
    }
  });

  it("asks for each app's scenarios, listing the apps and their globs, when the base's block uses verify.apps (NIC-1873)", async () => {
    const result = await prepareVerifyPlan(deps(store()), repo, prepared(true, "apps"), {
      index: 4,
      answersOnly: false,
      verifyRuns: { repos: ["acme/shop"], hosts: [], images: [] },
    });
    const prompt = result.batch?.prompt ?? "";
    expect(prompt).toContain("# Scenarios for verify runs");
    expect(prompt).toContain('- `web`: "apps/web/**", "packages/ui/**"\n- `api`: "apps/api/**"');
    expect(prompt).toContain('"run_scenarios_by_app"');
    expect(prompt).not.toContain("`run_scenarios`");
    // Not when the deployment doesn't list the repository.
    const unlisted = await prepareVerifyPlan(deps(store()), repo, prepared(true, "apps"), {
      index: 4,
      answersOnly: false,
    });
    expect(unlisted.batch?.prompt).not.toContain("run_scenarios");
  });

  it("asks a single-app block for scenarios with the same prompt as before verify.apps (NIC-1873)", async () => {
    const result = await prepareVerifyPlan(deps(store()), repo, prepared(true, true), {
      index: 4,
      answersOnly: false,
      verifyRuns: { repos: ["acme/shop"], hosts: [], images: [] },
    });
    expect(result.batch?.prompt).toBe(
      buildVerifyPlanPrompt({
        prTitle: "Fix totals",
        prBody: "Rounds totals.",
        mergeBase: BASE,
        headSha: HEAD,
        files: [{ path: "src/total.ts", status: "modified" }],
        conventions: [{ path: "AGENTS.md", text: "Run pnpm test.", truncated: false }],
        scenarios: true,
      }),
    );
  });

  describe("sign-in names (NIC-1874)", () => {
    const listed = { verifyRuns: { repos: ["acme/shop"], hosts: [], images: [] } };

    /** A Secrets Manager client that answers DescribeSecret with these tags, and records all. */
    function secrets(
      tags: { Key: string; Value: string }[],
      variables: { Name: string; Tags: { Key: string; Value: string }[] }[] = [],
    ) {
      const sent: string[] = [];
      const client: VerifySecretsSender = {
        async send(command) {
          sent.push(command.constructor.name);
          if (command instanceof DescribeSecretCommand) {
            return { Tags: tags } satisfies Partial<DescribeSecretCommandOutput>;
          }
          // The environment's secret variables (NIC-1910), by name and tags.
          if (command instanceof ListSecretsCommand) return { SecretList: variables };
          throw new Error(`unexpected ${command.constructor.name}`);
        },
      };
      return { client, sent };
    }

    it("reads them with DescribeSecret only, never GetSecretValue, and gives them to the planner and its screening", async () => {
      const { client, sent } = secrets([
        { Key: "lgtmoose:keys", Value: "DATABASE_URL VERIFY_LOGIN_EMAIL VERIFY_LOGIN_PASSWORD" },
        { Key: "lgtmoose:login-keys", Value: "VERIFY_LOGIN_EMAIL VERIFY_LOGIN_PASSWORD" },
      ]);
      const result = await prepareVerifyPlan(
        {
          ...deps(store()),
          verifyLoginNames: secretsManagerLoginNames(client, "us-east-1"),
        },
        repo,
        prepared(true, true),
        { index: 4, answersOnly: false, ...listed },
      );
      expect(sent).toEqual([DescribeSecretCommand.name, ListSecretsCommand.name]);
      expect(sent).not.toContain(GetSecretValueCommand.name);
      expect(result.batch?.loginNames).toEqual(["VERIFY_LOGIN_EMAIL", "VERIFY_LOGIN_PASSWORD"]);
      expect(result.batch?.prompt).toContain("# Signing in");
      expect(result.batch?.prompt).toContain("- `VERIFY_LOGIN_EMAIL`\n- `VERIFY_LOGIN_PASSWORD`");
      expect(result.batch?.prompt).not.toContain("DATABASE_URL");
    });

    it("keeps the environment's own secret's names when its secret variables can't be listed", async () => {
      const logged: { message: string; fields?: Record<string, unknown> }[] = [];
      const client: VerifySecretsSender = {
        async send(command) {
          if (command instanceof DescribeSecretCommand) {
            return {
              Tags: [{ Key: "lgtmoose:login-keys", Value: "VERIFY_LOGIN_EMAIL" }],
            } satisfies Partial<DescribeSecretCommandOutput>;
          }
          if (command instanceof ListSecretsCommand) {
            throw Object.assign(new Error("Rate exceeded for lgtmoose/verify/acme/shop"), {
              name: "ThrottlingException",
            });
          }
          throw new Error(`unexpected ${command.constructor.name}`);
        },
      };
      const result = await prepareVerifyPlan(
        {
          ...deps(store()),
          verifyLoginNames: secretsManagerLoginNames(client, "us-east-1", (message, fields) =>
            logged.push({ message, ...(fields === undefined ? {} : { fields }) }),
          ),
        },
        repo,
        prepared(true, true),
        { index: 4, answersOnly: false, ...listed },
      );
      expect(result.batch?.loginNames).toEqual(["VERIFY_LOGIN_EMAIL"]);
      expect(logged).toEqual([
        {
          message: "verification plan: the environment's secret variables couldn't be listed",
          fields: { error: "ThrottlingException" },
        },
      ]);
    });

    it("adds the environment's VERIFY_LOGIN_ secret variables (NIC-1910), from their names only", async () => {
      const variable = (name: string) => ({
        Name: `lgtmoose/verify/acme/shop/staging/${name}`,
        Tags: [
          { Key: "lgtmoose:kind", Value: "verify-environment" },
          { Key: "lgtmoose:variable", Value: name },
        ],
      });
      const { client, sent } = secrets(
        [{ Key: "lgtmoose:login-keys", Value: "VERIFY_LOGIN_EMAIL" }],
        [variable("VERIFY_LOGIN_PASSWORD"), variable("DATABASE_URL")],
      );
      const result = await prepareVerifyPlan(
        { ...deps(store()), verifyLoginNames: secretsManagerLoginNames(client, "us-east-1") },
        repo,
        prepared(true, true),
        { index: 4, answersOnly: false, ...listed },
      );
      expect(sent).not.toContain(GetSecretValueCommand.name);
      expect(result.batch?.loginNames).toEqual(["VERIFY_LOGIN_EMAIL", "VERIFY_LOGIN_PASSWORD"]);
      expect(result.batch?.prompt).not.toContain("DATABASE_URL");
    });

    it("asks for the block's environment, and keeps only names a fill may type", async () => {
      const asked: string[] = [];
      const result = await prepareVerifyPlan(
        {
          ...deps(store()),
          verifyLoginNames: async (repoName, environment) => {
            asked.push(`${repoName} ${environment}`);
            return ["VERIFY_LOGIN_EMAIL", "VERIFY_LOGIN_lower", "VERIFY_LOGIN_EMAIL", "OTHER"];
          },
        },
        repo,
        prepared(true, true),
        { index: 4, answersOnly: false, ...listed },
      );
      expect(asked).toEqual(["acme/shop staging"]);
      expect(result.batch?.loginNames).toEqual(["VERIFY_LOGIN_EMAIL"]);
    });

    it("gives none, and the prompt as before, when there are none or they can't be read", async () => {
      const plain = await prepareVerifyPlan(deps(store()), repo, prepared(true, true), {
        index: 4,
        answersOnly: false,
        ...listed,
      });
      const logged: string[] = [];
      for (const verifyLoginNames of [
        async () => [],
        async () => {
          throw new Error("AccessDeniedException");
        },
      ]) {
        const result = await prepareVerifyPlan(
          { store: store(), log: (message) => logged.push(message), verifyLoginNames },
          repo,
          prepared(true, true),
          { index: 4, answersOnly: false, ...listed },
        );
        expect(result).toEqual(plain);
        expect(result.batch?.loginNames).toBeUndefined();
        expect(result.batch?.prompt).not.toContain("fromEnv");
      }
      expect(logged).toEqual([
        "verification plan: the environment's sign-in names couldn't be read",
      ]);
    });

    it("never reads them without scenarios: verify runs off, the repository not listed, or no block", async () => {
      let reads = 0;
      const counting = {
        ...deps(store()),
        verifyLoginNames: async () => {
          reads += 1;
          return ["VERIFY_LOGIN_EMAIL"];
        },
      };
      await prepareVerifyPlan(counting, repo, prepared(true, true), {
        index: 4,
        answersOnly: false,
      });
      await prepareVerifyPlan(counting, repo, prepared(true, true), {
        index: 4,
        answersOnly: false,
        verifyRuns: { repos: ["acme/web"], hosts: [], images: [] },
      });
      await prepareVerifyPlan(counting, repo, prepared(true, "apps"), {
        index: 4,
        answersOnly: false,
      });
      const result = await prepareVerifyPlan(counting, repo, prepared(true), {
        index: 4,
        answersOnly: false,
        ...listed,
      });
      expect(reads).toBe(0);
      expect(result.batch?.loginNames).toBeUndefined();
    });
  });

  describe("each app's sign-in names with verify.apps (NIC-1885)", () => {
    const listed = { verifyRuns: { repos: ["acme/shop"], hosts: [], images: [] } };
    /** A block of three apps: web and admin share staging, api has qa. */
    function threeApps(): PreparedReview {
      const base = prepared(true, "apps");
      return {
        ...base,
        config: {
          ...base.config,
          verify: {
            apps: [
              { name: "web", paths: ["apps/web/**"], environment: "staging" },
              { name: "api", paths: ["apps/api/**"], environment: "qa" },
              { name: "admin", paths: ["apps/admin/**"], environment: "staging" },
            ],
          },
        },
      } as unknown as PreparedReview;
    }

    it("reads each environment once, with DescribeSecret only, and gives each app its own names", async () => {
      const sent: string[] = [];
      // By the environment, the last part of the secret's name.
      const tags: Record<string, string> = {
        staging: "VERIFY_LOGIN_EMAIL VERIFY_LOGIN_PASSWORD",
        qa: "VERIFY_LOGIN_TOKEN",
      };
      const client: VerifySecretsSender = {
        async send(command) {
          sent.push(command.constructor.name);
          if (command instanceof DescribeSecretCommand) {
            const id = String(command.input.SecretId).split("/").at(-1) ?? "";
            const value = Object.hasOwn(tags, id) ? tags[id] : undefined;
            if (value === undefined) throw new Error(`unexpected secret ${id}`);
            return {
              Tags: [{ Key: "lgtmoose:login-keys", Value: value }],
            } satisfies Partial<DescribeSecretCommandOutput>;
          }
          // The qa environment also has a secret variable to sign in with (NIC-1910).
          if (command instanceof ListSecretsCommand) {
            const prefix = String(command.input.Filters?.[0]?.Values?.[0]);
            return {
              SecretList: prefix.endsWith("/qa/")
                ? [
                    {
                      Name: `${prefix}VERIFY_LOGIN_PIN`,
                      Tags: [
                        { Key: "lgtmoose:kind", Value: "verify-environment" },
                        { Key: "lgtmoose:variable", Value: "VERIFY_LOGIN_PIN" },
                      ],
                    },
                  ]
                : [],
            };
          }
          throw new Error(`unexpected ${command.constructor.name}`);
        },
      };
      const result = await prepareVerifyPlan(
        { ...deps(store()), verifyLoginNames: secretsManagerLoginNames(client, "us-east-1") },
        repo,
        threeApps(),
        { index: 4, answersOnly: false, ...listed },
      );
      expect(sent.filter((name) => name === DescribeSecretCommand.name)).toHaveLength(2);
      expect(sent.filter((name) => name === ListSecretsCommand.name)).toHaveLength(2);
      expect(sent).not.toContain(GetSecretValueCommand.name);
      expect(result.batch?.appLoginNames).toEqual({
        web: ["VERIFY_LOGIN_EMAIL", "VERIFY_LOGIN_PASSWORD"],
        api: ["VERIFY_LOGIN_TOKEN", "VERIFY_LOGIN_PIN"],
        admin: ["VERIFY_LOGIN_EMAIL", "VERIFY_LOGIN_PASSWORD"],
      });
      expect(result.batch?.loginNames).toBeUndefined();
      const prompt = result.batch?.prompt ?? "";
      expect(prompt).toContain(
        '- `web`: "apps/web/**"; sign-in variables: `VERIFY_LOGIN_EMAIL`, `VERIFY_LOGIN_PASSWORD`\n- `api`: "apps/api/**"; sign-in variables: `VERIFY_LOGIN_TOKEN`, `VERIFY_LOGIN_PIN`\n',
      );
      expect(prompt).toContain("# Signing in");
      expect(prompt).toContain('"fromEnv"');
    });

    it("asks for each app's environment, keeps only names a fill may type, and leaves out an app with none", async () => {
      const asked: string[] = [];
      const result = await prepareVerifyPlan(
        {
          ...deps(store()),
          verifyLoginNames: async (repoName, environment) => {
            asked.push(`${repoName} ${environment}`);
            return environment === "staging"
              ? ["VERIFY_LOGIN_EMAIL", "VERIFY_LOGIN_lower", "VERIFY_LOGIN_EMAIL", "OTHER"]
              : ["DATABASE_URL"];
          },
        },
        repo,
        threeApps(),
        { index: 4, answersOnly: false, ...listed },
      );
      expect(asked.toSorted()).toEqual(["acme/shop qa", "acme/shop staging"]);
      expect(result.batch?.appLoginNames).toEqual({
        web: ["VERIFY_LOGIN_EMAIL"],
        admin: ["VERIFY_LOGIN_EMAIL"],
      });
      expect(result.batch?.prompt).toContain('- `api`: "apps/api/**"\n');
    });

    it("gives no names to an app whose environment can't be read, and the others theirs", async () => {
      const logged: string[] = [];
      const result = await prepareVerifyPlan(
        {
          store: store(),
          log: (message) => logged.push(message),
          verifyLoginNames: async (_repoName, environment) => {
            if (environment === "qa") throw new Error("AccessDeniedException");
            return ["VERIFY_LOGIN_EMAIL"];
          },
        },
        repo,
        threeApps(),
        { index: 4, answersOnly: false, ...listed },
      );
      expect(logged).toEqual([
        "verification plan: the environment's sign-in names couldn't be read",
      ]);
      expect(result.batch?.appLoginNames).toEqual({
        web: ["VERIFY_LOGIN_EMAIL"],
        admin: ["VERIFY_LOGIN_EMAIL"],
      });
    });

    it("gives none, and the apps prompt as before, when no app has names or none can be read", async () => {
      const plain = await prepareVerifyPlan(deps(store()), repo, prepared(true, "apps"), {
        index: 4,
        answersOnly: false,
        ...listed,
      });
      expect(plain.batch?.prompt).toBe(
        buildVerifyPlanPrompt({
          prTitle: "Fix totals",
          prBody: "Rounds totals.",
          mergeBase: BASE,
          headSha: HEAD,
          files: [{ path: "src/total.ts", status: "modified" }],
          conventions: [{ path: "AGENTS.md", text: "Run pnpm test.", truncated: false }],
          scenarios: true,
          apps: [
            { name: "web", paths: ["apps/web/**", "packages/ui/**"] },
            { name: "api", paths: ["apps/api/**"] },
          ],
        }),
      );
      for (const verifyLoginNames of [
        async () => [],
        async () => {
          throw new Error("AccessDeniedException");
        },
      ]) {
        const result = await prepareVerifyPlan(
          { ...deps(store()), verifyLoginNames },
          repo,
          prepared(true, "apps"),
          { index: 4, answersOnly: false, ...listed },
        );
        expect(result).toEqual(plain);
        expect(result.batch?.appLoginNames).toBeUndefined();
        expect(result.batch?.prompt).not.toContain("fromEnv");
      }
    });
  });

  it("reuses the head's plan, and a run that only answers replies never makes one", async () => {
    const s = store();
    expect(
      await prepareVerifyPlan(deps(s), repo, prepared(true), { index: 4, answersOnly: true }),
    ).toEqual({});
    s.objects.set(KEY, JSON.stringify({ version: 1, plan }));
    for (const answersOnly of [true, false]) {
      expect(
        await prepareVerifyPlan(deps(s), repo, prepared(true), { index: 4, answersOnly }),
      ).toEqual({ job: { plan } });
    }
    // A kept plan that doesn't validate is none.
    s.objects.set(KEY, JSON.stringify({ version: 1, plan: { scenarios: [] } }));
    expect(
      (await prepareVerifyPlan(deps(s), repo, prepared(true), { index: 4, answersOnly: false }))
        .batch?.index,
    ).toBe(4);
  });
});

describe("verifyPlanFor", () => {
  const output = (body: unknown) =>
    JSON.stringify({ version: 1, index: 4, transcriptKeys: [], ...(body as object) });

  it("reads this run's plan and keeps it for the head", async () => {
    const s = store();
    s.objects.set(runKeys(RUN_ID).batchOutput(4), output({ plan }));
    expect(await verifyPlanFor(s, RUN_ID, prepared(true), { index: 4 })).toEqual(plan);
    expect(JSON.parse(s.objects.get(KEY) ?? "")).toEqual({ version: 1, mergeBase: BASE, plan });
  });

  it("keeps the scenarios with the plan, checked again, where the base has a verify block (NIC-1322)", async () => {
    const scenarios = {
      document: {
        version: 1,
        scenarios: [{ id: "cart", title: "Cart total", steps: [{ action: "navigate", url: "/" }] }],
      },
      reasons: { cart: "The PR rounds totals." },
      notes: ["Dropped scenario 2: it has more than 20 steps."],
    };
    const s = store();
    s.objects.set(runKeys(RUN_ID).batchOutput(4), output({ plan, scenarios }));
    expect(await verifyPlanFor(s, RUN_ID, prepared(true, true), { index: 4 })).toEqual(plan);
    expect(JSON.parse(s.objects.get(KEY) ?? "")).toEqual({
      version: 1,
      mergeBase: BASE,
      plan,
      scenarios,
    });
    expect(parseStoredPlan(s.objects.get(KEY))).toEqual(plan);
    // Without a verify block at the base, none are kept, even if the planner wrote some.
    const t = store();
    t.objects.set(runKeys(RUN_ID).batchOutput(4), output({ plan, scenarios }));
    expect(await verifyPlanFor(t, RUN_ID, prepared(true), { index: 4 })).toEqual(plan);
    expect(JSON.parse(t.objects.get(KEY) ?? "")).toEqual({ version: 1, mergeBase: BASE, plan });
    // Nor single-app scenarios with a verify.apps block at the base (NIC-1873).
    const a = store();
    a.objects.set(runKeys(RUN_ID).batchOutput(4), output({ plan, scenarios }));
    expect(await verifyPlanFor(a, RUN_ID, prepared(true, "apps"), { index: 4 })).toEqual(plan);
    expect(JSON.parse(a.objects.get(KEY) ?? "")).toEqual({ version: 1, mergeBase: BASE, plan });
    // Scenarios that slipped past the sandbox's screening fail the output: nothing is kept.
    const u = store();
    const hostile = {
      ...scenarios,
      document: {
        version: 1,
        scenarios: [{ id: "x", title: "x", steps: [{ action: "navigate", url: "javascript:1" }] }],
      },
    };
    u.objects.set(runKeys(RUN_ID).batchOutput(4), output({ plan, scenarios: hostile }));
    expect(await verifyPlanFor(u, RUN_ID, prepared(true, true), { index: 4 })).toBeUndefined();
    expect(u.objects.has(KEY)).toBe(false);
  });

  it("keeps each app's scenarios beside the plan for a verify.apps block, only for the base's apps (NIC-1873)", async () => {
    const screened = (id: string) => ({
      document: {
        version: 1,
        scenarios: [{ id, title: "Opens", steps: [{ action: "navigate", url: "/" }] }],
      },
      reasons: { [id]: "The PR changes it." },
      notes: [],
    });
    const scenariosByApp = { web: screened("web-home"), admin: screened("admin-home") };
    const s = store();
    s.objects.set(runKeys(RUN_ID).batchOutput(4), output({ plan, scenariosByApp }));
    expect(await verifyPlanFor(s, RUN_ID, prepared(true, "apps"), { index: 4 })).toEqual(plan);
    // admin isn't one of the base's apps, and the planner wrote none for api.
    expect(JSON.parse(s.objects.get(KEY) ?? "")).toEqual({
      version: 1,
      mergeBase: BASE,
      plan,
      scenariosByApp: { web: screened("web-home") },
    });
    expect(parseStoredPlan(s.objects.get(KEY))).toEqual(plan);
    // None for any of the base's apps: nothing beside the plan.
    const t = store();
    t.objects.set(
      runKeys(RUN_ID).batchOutput(4),
      output({ plan, scenariosByApp: { admin: screened("admin-home") } }),
    );
    await verifyPlanFor(t, RUN_ID, prepared(true, "apps"), { index: 4 });
    expect(JSON.parse(t.objects.get(KEY) ?? "")).toEqual({ version: 1, mergeBase: BASE, plan });
    // A single-app block keeps none of them.
    const u = store();
    u.objects.set(runKeys(RUN_ID).batchOutput(4), output({ plan, scenariosByApp }));
    await verifyPlanFor(u, RUN_ID, prepared(true, true), { index: 4 });
    expect(JSON.parse(u.objects.get(KEY) ?? "")).toEqual({ version: 1, mergeBase: BASE, plan });
  });

  it("keeps an app's scenarios that sign in, in format 2, beside the other app's in format 1 (NIC-1885)", async () => {
    const scenariosByApp = {
      web: {
        document: {
          version: 2,
          scenarios: [
            {
              id: "sign-in",
              title: "Signs in",
              steps: [
                { action: "navigate", url: "/login" },
                { action: "fill", target: { label: "Email" }, fromEnv: "VERIFY_LOGIN_EMAIL" },
              ],
            },
          ],
        },
        reasons: { "sign-in": "The PR changes signing in." },
        notes: [],
      },
      api: {
        document: {
          version: 1,
          scenarios: [{ id: "home", title: "Opens", steps: [{ action: "navigate", url: "/" }] }],
        },
        reasons: { home: "The PR changes it." },
        notes: [],
      },
    };
    const s = store();
    s.objects.set(runKeys(RUN_ID).batchOutput(4), output({ plan, scenariosByApp }));
    expect(await verifyPlanFor(s, RUN_ID, prepared(true, "apps"), { index: 4 })).toEqual(plan);
    expect(JSON.parse(s.objects.get(KEY) ?? "")).toEqual({
      version: 1,
      mergeBase: BASE,
      plan,
      scenariosByApp,
    });
  });

  it("shows the plan another run kept first, so the head's plan stays the same", async () => {
    const s = store();
    const first: VerifyPlan = { scenarios: [{ ...plan.scenarios[0]!, goal: "First" }] };
    s.objects.set(KEY, JSON.stringify({ version: 1, mergeBase: BASE, plan: first }));
    s.objects.set(runKeys(RUN_ID).batchOutput(4), output({ plan }));
    expect(await verifyPlanFor(s, RUN_ID, prepared(true), { index: 4 })).toEqual(first);
    expect(await verifyPlanFor(s, RUN_ID, prepared(true), { plan: first })).toEqual(first);
  });

  it("shows the head's plan when keeping its own fails, as when another run's write races it", async () => {
    const s = store();
    const first: VerifyPlan = { scenarios: [{ ...plan.scenarios[0]!, goal: "First" }] };
    s.objects.set(runKeys(RUN_ID).batchOutput(4), output({ plan }));
    s.createText = async (key: string) => {
      s.objects.set(key, JSON.stringify({ version: 1, mergeBase: BASE, plan: first }));
      throw new Error("409 Conflict");
    };
    expect(await verifyPlanFor(s, RUN_ID, prepared(true), { index: 4 })).toEqual(first);
    // Nothing kept at all: this run's plan is shown.
    const t = store();
    t.objects.set(runKeys(RUN_ID).batchOutput(4), output({ plan }));
    t.createText = async () => {
      throw new Error("S3 is down");
    };
    expect(await verifyPlanFor(t, RUN_ID, prepared(true), { index: 4 })).toEqual(plan);
    // Nor can the head's be read again: still this run's plan, never a failed post.
    const u = store();
    u.objects.set(runKeys(RUN_ID).batchOutput(4), output({ plan }));
    const read = u.getText.bind(u);
    let failing = false;
    u.getText = async (key: string) => {
      if (failing && key.endsWith("verify-plan.json")) throw new Error("S3 is down");
      return read(key);
    };
    u.createText = async () => {
      failing = true;
      throw new Error("S3 is down");
    };
    expect(await verifyPlanFor(u, RUN_ID, prepared(true), { index: 4 })).toEqual(plan);
  });

  it("replaces a plan for another diff, unless another run replaced it first (NIC-2369)", async () => {
    const old = JSON.stringify({ version: 1, mergeBase: "d".repeat(40), plan });
    const mine: VerifyPlan = { scenarios: [{ ...plan.scenarios[0]!, goal: "Mine" }] };
    const theirs: VerifyPlan = { scenarios: [{ ...plan.scenarios[0]!, goal: "Theirs" }] };
    const s = store();
    s.objects.set(KEY, old);
    s.objects.set(runKeys(RUN_ID).batchOutput(4), output({ plan: mine }));
    expect(await verifyPlanFor(s, RUN_ID, prepared(true), { index: 4 })).toEqual(mine);
    expect(parseStoredPlan(s.objects.get(KEY))).toEqual(mine);

    s.objects.set(KEY, old);
    const replace = s.replaceText.bind(s);
    s.replaceText = async (key, body, etag) => {
      s.objects.set(key, JSON.stringify({ version: 1, mergeBase: BASE, plan: theirs }));
      return replace(key, body, etag);
    };
    expect(await verifyPlanFor(s, RUN_ID, prepared(true), { index: 4 })).toEqual(theirs);
    expect(parseStoredPlan(s.objects.get(KEY))).toEqual(theirs);
  });

  it("has no plan when the batch failed or its output doesn't validate", async () => {
    const s = store();
    expect(await verifyPlanFor(s, RUN_ID, prepared(true), { index: 4 })).toBeUndefined();
    s.objects.set(runKeys(RUN_ID).batchOutput(4), output({ error: "timed out" }));
    expect(await verifyPlanFor(s, RUN_ID, prepared(true), { index: 4 })).toBeUndefined();
    const tooMany = { scenarios: Array.from({ length: 9 }, () => plan.scenarios[0]) };
    s.objects.set(runKeys(RUN_ID).batchOutput(4), output({ plan: tooMany }));
    expect(await verifyPlanFor(s, RUN_ID, prepared(true), { index: 4 })).toBeUndefined();
    expect(s.objects.has(KEY)).toBe(false);
    expect(await verifyPlanFor(s, RUN_ID, prepared(true), {})).toBeUndefined();
  });
});

describe("verifyPlanReply (NIC-1284)", () => {
  const plan: VerifyPlan = {
    scenarios: [{ goal: "Totals round to cents", steps: ["Add 0.1 and 0.2"], expected: "0.30" }],
  };

  it("is the summary's section for the head, under a line naming the commit", () => {
    expect(verifyPlanReply(HEAD, plan, true)).toBe(
      `Verification plan for bbbbbbb.\n\n${renderVerifyPlan(plan)}`,
    );
  });

  it("says why there's none: not opted in, or none could be made", () => {
    expect(verifyPlanReply(HEAD, plan, false)).toBe(VERIFY_PLAN_OFF);
    expect(verifyPlanReply(HEAD, undefined, true)).toBe(
      "No verification plan was made for bbbbbbb: the planner didn't return one this time. Asking again tries once more.",
    );
    expect(verifyPlanReply(HEAD, undefined, true, "a spend cap was reached")).toBe(
      verifyPlanNotMade(HEAD, "a spend cap was reached"),
    );
    expect(verifyPlanNotMade(HEAD, "a spend cap was reached")).toBe(
      "No verification plan was made for bbbbbbb: a spend cap was reached.",
    );
  });

  it("reads a stored plan only when it validates", () => {
    expect(parseStoredPlan(JSON.stringify({ version: 1, plan }))).toEqual(plan);
    for (const text of [undefined, "{", JSON.stringify({ version: 2, plan }), "{}"]) {
      expect(parseStoredPlan(text)).toBeUndefined();
    }
  });
});
