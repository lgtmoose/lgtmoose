import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { S3Client } from "@aws-sdk/client-s3";
import { FEEDBACK_REPORT_KEY, chainConfigEnv, parseDeployConfig } from "@lgtmoose/config";
import type { PersonCredentialStore } from "@lgtmoose/person-credentials";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DashboardDeps } from "./dashboard.js";
import { REQUEST_MARGIN_MS } from "./dashboard-contributors.js";
import { SESSION_COOKIE, sha256Hex } from "./dashboard-http.js";
import {
  PERSON_SECRETS_CALL_MS,
  PERSON_SECRETS_CONNECT_MS,
  dashboardArtifactReaders,
  lambdaHandler,
  personSecretsClient,
  readDashboardEnv,
} from "./dashboard-lambda.js";
import type { DashboardSession } from "./dashboard-store.js";

/** The dashboard Lambda's client for people's tokens, and its handler's deadline (NIC-1231). */

const ORIGIN = "https://d123.cloudfront.net";
const TOKEN = `sk-ant-oat01-${"A".repeat(60)}`;

describe("the dashboard's environment", () => {
  const env = {
    DATABASE_SECRET_ARN: "arn:db",
    DATABASE_NAME: "lgtmoose",
    OAUTH_SECRET_ID: "oauth",
    SIGNING_KEY_SECRET_ARN: "arn:key",
    ORIGIN_PARAMETER_NAME: "/origin",
    ARTIFACT_BUCKET: "bucket",
    ALLOWED_ORGS: "acme",
  };

  it("reads the personal providers the page shows, when there are any", () => {
    expect(readDashboardEnv(env)).not.toHaveProperty("personalProviders");
    const config = parseDeployConfig({
      allowedOrgs: ["acme"],
      providers: [
        { id: "bedrock", harness: "claude-code", auth: "bedrock" },
        {
          id: "codex",
          harness: "codex",
          credentials: "personal",
          auth: ["chatgpt-login", "api-key"],
        },
      ],
    });
    expect(
      readDashboardEnv({
        ...env,
        LGTMOOSE_PERSONAL_CREDENTIALS: "true",
        LGTMOOSE_PERSONAL_PROVIDERS: chainConfigEnv(config),
      }),
    ).toMatchObject({
      personalCredentials: true,
      personalProviders: [
        { providerId: "codex", harness: "codex", authMethods: ["chatgpt-login", "api-key"] },
      ],
    });
  });

  it("allows empty or omitted ALLOWED_ORGS when MULTI_TENANT is true, and requires it otherwise", () => {
    const withoutAllowed = { ...env, ALLOWED_ORGS: undefined };
    expect(readDashboardEnv(withoutAllowed)).toEqual({ missing: ["ALLOWED_ORGS"] });
    expect(readDashboardEnv({ ...env, ALLOWED_ORGS: " , " })).toEqual({
      missing: ["ALLOWED_ORGS"],
    });
    expect(readDashboardEnv({ ...withoutAllowed, MULTI_TENANT: "true" })).toMatchObject({
      allowedOrgs: [],
      multiTenant: true,
    });
    expect(readDashboardEnv({ ...env, ALLOWED_ORGS: "", MULTI_TENANT: "true" })).toMatchObject({
      allowedOrgs: [],
      multiTenant: true,
    });
    for (const cloudSignal of [
      { MULTI_TENANT: "true" },
      { CLOUD_INSTALLATIONS: "true" },
      { LGTMOOSE_PROFILE: "cloud" },
    ] as const) {
      expect(() =>
        readDashboardEnv({
          ...withoutAllowed,
          ...cloudSignal,
          LGTMOOSE_PERSONAL_CREDENTIALS: "true",
        }),
      ).toThrow(/Cloud mode/);
      expect(() =>
        readDashboardEnv({
          ...withoutAllowed,
          ...cloudSignal,
          LGTMOOSE_PERSONAL_PROVIDERS: chainConfigEnv(
            parseDeployConfig({
              allowedOrgs: ["acme"],
              providers: [
                { id: "codex", harness: "codex", credentials: "personal", auth: "chatgpt-login" },
              ],
            }),
          ),
        }),
      ).toThrow(/Cloud mode/);
    }
  });
});

describe("the person-token client", () => {
  it("sets only the connection timeout the SDK enforces, and no request timeout it would only warn about", async () => {
    const client = personSecretsClient();
    const handler = client.config.requestHandler as unknown as {
      configProvider: Promise<{
        connectionTimeout?: number;
        requestTimeout?: number;
        throwOnRequestTimeout?: boolean;
      }>;
    };
    const config = await handler.configProvider;
    expect(config.connectionTimeout).toBe(PERSON_SECRETS_CONNECT_MS);
    // A requestTimeout here would only log a WARN line on a slow call: the store's own bound
    // (`PERSON_SECRETS_CALL_MS`) is what cuts a slow call off.
    expect(config.requestTimeout).toBeUndefined();
    expect(PERSON_SECRETS_CONNECT_MS).toBeLessThan(PERSON_SECRETS_CALL_MS);
    client.destroy();
  });
});

describe("the person-token store's comments", () => {
  it("name only constants that exist, and the dashboard's call bound by its name", async () => {
    const root = fileURLToPath(new URL("../../../", import.meta.url));
    const store = await readFile(join(root, "packages/person-credentials/src/store.ts"), "utf8");
    const configDir = join(root, "packages/config/src");
    const sources = [
      store,
      await readFile(join(root, "apps/control/src/dashboard-lambda.ts"), "utf8"),
      ...(await Promise.all(
        (await readdir(configDir))
          .filter((file) => file.endsWith(".ts") && !file.endsWith(".test.ts"))
          .map((file) => readFile(join(configDir, file), "utf8")),
      )),
    ].join("\n");
    const named = [...store.matchAll(/`([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)`/g)].map((m) => m[1]);
    expect(named.length).toBeGreaterThan(0);
    for (const name of new Set(named)) {
      expect(sources, `${name} is named in store.ts but defined nowhere`).toMatch(
        new RegExp(`\\bconst ${name}\\b`),
      );
    }
    // `callTimeoutMs` is the dashboard's PERSON_SECRETS_CALL_MS.
    const option = store.slice(store.indexOf("The longest one Secrets Manager call may take"));
    expect(option.slice(0, option.indexOf("callTimeoutMs?:"))).toContain(
      "`PERSON_SECRETS_CALL_MS`",
    );
  });
});

describe("the handler's deadline", () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: new Date("2026-12-02T10:00:00Z") });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("takes the invocation's remaining time before a slow cold setup, not after it", async () => {
    const seen: (number | undefined)[] = [];
    const credentials: PersonCredentialStore = {
      async store(_userId, _login, _credential, _token, options) {
        seen.push(options?.deadline);
        return { outcome: "created" };
      },
      remove: async () => ({ status: "removed" }),
      describe: async () => undefined,
    };
    const session: DashboardSession = {
      login: "bob",
      userId: 202,
      orgs: ["acme"],
      repos: ["acme/api"],
      writeRepos: [],
      ownerOrgs: [],
      expiresAt: new Date(Date.now() + 3_600_000),
    };
    const deps = {
      store: {
        session: async (hash: string) => (hash === sha256Hex("tok") ? session : undefined),
      },
      contributors: { store: {}, credentials, enabled: true },
      origin: async () => ORIGIN,
      now: () => new Date(),
      log: () => undefined,
    } as unknown as DashboardDeps;
    // The cold start's setup takes 3 s.
    const handler = lambdaHandler(
      () => new Promise((resolve) => setTimeout(() => resolve(deps), 3000)),
    );
    const started = Date.now();
    const reply = handler(
      {
        rawPath: "/api/me/claude-token",
        requestContext: { http: { method: "POST" } },
        headers: { origin: ORIGIN, "sec-fetch-site": "same-origin" },
        cookies: [`${SESSION_COOKIE}=tok`],
        body: JSON.stringify({ token: TOKEN, confirm: true }),
      },
      { getRemainingTimeInMillis: () => 15_000 },
    );
    await vi.advanceTimersByTimeAsync(10_000);
    expect((await reply).statusCode).toBe(200);
    // The invocation's own deadline, less the margin: not 3 s later.
    expect(seen).toEqual([started + 15_000 - REQUEST_MARGIN_MS]);
  });
});

describe("dashboardArtifactReaders (NIC-1549)", () => {
  const TENANT_A = "11111111-1111-4111-8111-111111111111";
  const TENANT_B = "22222222-2222-4222-8222-222222222222";

  it("scopes feedbackReport and verifyPlan reads per tenant and rejects cross-tenant keys", async () => {
    const seenKeys: string[] = [];
    const s3 = {
      send: vi.fn(async (cmd: { input: { Key: string } }) => {
        seenKeys.push(cmd.input.Key);
        return { Body: { transformToString: async () => '{"ok":true}' } };
      }),
    } as unknown as Pick<S3Client, "send">;

    const defaultReaders = dashboardArtifactReaders(s3, "bucket");
    await defaultReaders.feedbackReport();
    await defaultReaders.verifyPlan("runs/heads/acme/shop/1/aaaa/verify-plan.json");

    const tenantAReaders = dashboardArtifactReaders(s3, "bucket", TENANT_A);
    await tenantAReaders.feedbackReport();
    await tenantAReaders.verifyPlan("runs/heads/acme/shop/1/aaaa/verify-plan.json");

    expect(seenKeys).toEqual([
      FEEDBACK_REPORT_KEY,
      "runs/heads/acme/shop/1/aaaa/verify-plan.json",
      `tenants/${TENANT_A}/${FEEDBACK_REPORT_KEY}`,
      `tenants/${TENANT_A}/runs/heads/acme/shop/1/aaaa/verify-plan.json`,
    ]);

    await expect(
      tenantAReaders.verifyPlan(`tenants/${TENANT_B}/runs/heads/acme/shop/1/aaaa/verify-plan.json`),
    ).rejects.toThrow(/another tenant/);
  });
});
