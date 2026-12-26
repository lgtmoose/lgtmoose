import type { STSClient } from "@aws-sdk/client-sts";
import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import { tenants } from "@lgtmoose/db";
import { MIGRATIONS_FOLDER } from "@lgtmoose/db/migrate";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { describe, expect, it, vi } from "vitest";
import type { ByoSecretStore } from "./byo-credentials.js";
import { handleDashboardRequest, type DashboardDeps } from "./dashboard.js";
import { deriveByoExternalId, drizzleByoDashboardService } from "./dashboard-byo.js";
import {
  SESSION_COOKIE,
  TENANT_COOKIE,
  sha256Hex,
  sign,
  type DashboardRequest,
} from "./dashboard-http.js";
import type { DashboardGitHub } from "./dashboard-github.js";
import type { DashboardSession, DashboardStore } from "./dashboard-store.js";

const ORIGIN = "https://dashboard.example.com";
const KEY = Buffer.from("k".repeat(64));
const TENANT_PRO = "11111111-1111-4111-8111-111111111111";
const TENANT_BIZ = "22222222-2222-4222-8222-222222222222";
const NOW = new Date("2026-12-12T12:00:00Z");

async function setupEnv() {
  const client = new PGlite({ extensions: { vector } });
  const db = drizzle(client);
  await migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });
  await db.insert(tenants).values([
    {
      id: TENANT_PRO,
      githubInstallationId: 101,
      login: "acme-pro",
      accountType: "Organization",
      plan: "pro",
      status: "active",
    },
    {
      id: TENANT_BIZ,
      githubInstallationId: 102,
      login: "acme-biz",
      accountType: "Organization",
      plan: "business",
      status: "active",
    },
  ]);

  const storedSecrets = new Map<string, string>();
  const removedSecrets: string[] = [];
  const secretStore: ByoSecretStore = {
    async store({ secretName, payload }) {
      storedSecrets.set(secretName, JSON.stringify(payload));
      return { versionId: "v-1" };
    },
    async read({ secretName }) {
      const raw = storedSecrets.get(secretName);
      if (raw === undefined) throw new Error(`Missing secret ${secretName}`);
      return { payload: JSON.parse(raw), versionId: "v-1" };
    },
    async remove(secretName) {
      removedSecrets.push(secretName);
      storedSecrets.delete(secretName);
    },
  };

  let fetchReply: { status: number } = { status: 200 };
  const fakeFetch = vi.fn(
    async () => new Response("{}", { status: fetchReply.status }),
  ) as unknown as typeof fetch;

  const stsCalls: { RoleArn?: string | undefined; ExternalId?: string | undefined }[] = [];
  let failSts = false;
  const fakeSts = {
    send: vi.fn(async (cmd: { input: { RoleArn?: string; ExternalId?: string } }) => {
      stsCalls.push({ RoleArn: cmd.input.RoleArn, ExternalId: cmd.input.ExternalId });
      if (failSts) throw new Error("AccessDenied for AssumeRole");
      return {
        Credentials: {
          AccessKeyId: "ASIABYOTEST1234",
          SecretAccessKey: "sts-secret-never-exposed",
          SessionToken: "sts-session-never-exposed",
          Expiration: new Date("2026-12-12T13:00:00Z"),
        },
      };
    }),
  } as unknown as Pick<STSClient, "send">;

  const bedrockChecks: string[] = [];
  const sessions = new Map<string, DashboardSession>();
  const store = {
    async createSession(hash: string, session: DashboardSession) {
      sessions.set(hash, session);
    },
    async session(hash: string) {
      return sessions.get(hash);
    },
    async deleteSession(hash: string) {
      sessions.delete(hash);
    },
    async deleteExpired() {
      return 0;
    },
  } as unknown as DashboardStore;

  const logs: { message: string; fields?: Record<string, unknown> }[] = [];
  const deps: DashboardDeps = {
    store,
    learnings: {} as DashboardDeps["learnings"],
    feedbackReport: async () => undefined,
    github: {} as DashboardGitHub,
    oauthClient: async () => undefined,
    signingKey: async () => KEY,
    origin: async () => ORIGIN,
    allowedOrgs: [],
    multiTenant: true,
    multiTenantAuth: {
      listActiveTenants: async () => [
        {
          tenantId: TENANT_PRO,
          githubInstallationId: 101,
          githubAccountId: 5001,
          login: "acme-pro",
          status: "active",
        },
        {
          tenantId: TENANT_BIZ,
          githubInstallationId: 102,
          githubAccountId: 5002,
          login: "acme-biz",
          status: "active",
        },
      ],
      isTenantActive: async () => true,
    },
    tenantDeps: (tenantId) => ({
      byoCredentials: drizzleByoDashboardService({
        db: db as unknown as Parameters<typeof drizzleByoDashboardService>[0]["db"],
        tenantId,
        secretStore,
        sts: fakeSts,
        fetch: fakeFetch,
        checkBedrock: async (creds) => {
          bedrockChecks.push(creds.region);
        },
        deriveExternalId: () => deriveByoExternalId(KEY, tenantId),
        awsAccountId: "123456789012",
        now: () => NOW,
        log: (message, fields) =>
          logs.push(fields === undefined ? { message } : { message, fields }),
      }),
    }),
    now: () => NOW,
    log: (message, fields) => logs.push(fields === undefined ? { message } : { message, fields }),
  };

  const makeCookies = async (
    rawToken: string,
    activeTenantId: string,
    tenantsList: { id: string; l: string; r: "owner" | "member" }[],
  ) => {
    const hash = sha256Hex(rawToken);
    await store.createSession(hash, {
      login: "alice",
      userId: 1,
      orgs: tenantsList.map((t) => t.l),
      repos: [],
      writeRepos: [],
      ownerOrgs: tenantsList.filter((t) => t.r === "owner").map((t) => t.l),
      expiresAt: new Date(NOW.getTime() + 3_600_000),
    });
    const tenantCookie = sign(KEY, {
      s: hash.slice(0, 16),
      a: activeTenantId,
      t: tenantsList,
    });
    return { [SESSION_COOKIE]: rawToken, [TENANT_COOKIE]: tenantCookie };
  };

  const req = (
    cookies: Record<string, string>,
    method: string,
    path: string,
    body?: Record<string, unknown>,
    headers: Record<string, string> = {},
  ): DashboardRequest => ({
    method,
    path,
    query: {},
    headers: {
      ...(method === "GET" ? {} : { origin: ORIGIN, "sec-fetch-site": "same-origin" }),
      ...headers,
    },
    cookies,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

  return {
    client,
    deps,
    storedSecrets,
    removedSecrets,
    stsCalls,
    bedrockChecks,
    logs,
    setFetchStatus: (status: number) => {
      fetchReply = { status };
    },
    setFailSts: (fail: boolean) => {
      failSts = fail;
    },
    makeCookies,
    req,
  };
}

describe("dashboard BYO credentials API (NIC-1564)", () => {
  it("enforces owner-only auth, CSRF Origin checks, plan gates, live verification, redacted alerts, and clean removal", async () => {
    const env = await setupEnv();
    try {
      const memberCookies = await env.makeCookies("member-tok-1234567890", TENANT_PRO, [
        { id: TENANT_PRO, l: "acme-pro", r: "member" },
      ]);
      const ownerProCookies = await env.makeCookies("owner-pro-tok-12345678", TENANT_PRO, [
        { id: TENANT_PRO, l: "acme-pro", r: "owner" },
        { id: TENANT_BIZ, l: "acme-biz", r: "owner" },
      ]);
      const ownerBizCookies = await env.makeCookies("owner-biz-tok-12345678", TENANT_BIZ, [
        { id: TENANT_BIZ, l: "acme-biz", r: "owner" },
      ]);

      // Non-owner members are forbidden on all BYO endpoints.
      for (const [method, path, body] of [
        ["GET", "/api/byo-credentials"],
        [
          "POST",
          "/api/byo-credentials",
          { kind: "anthropic_api_key", apiKey: "sk-ant-api03-abcd1234" },
        ],
        ["POST", `/api/byo-credentials/${TENANT_PRO}/verify`],
        ["POST", `/api/byo-credentials/${TENANT_PRO}/fallback`, { fallbackToPool: true }],
        ["DELETE", `/api/byo-credentials/${TENANT_PRO}`],
      ] as const) {
        const res = await handleDashboardRequest(
          env.deps,
          env.req(memberCookies, method, path, body ? { ...body } : undefined),
        );
        expect(res.status, `${method} ${path}`).toBe(403);
      }

      // Cross-origin POST is rejected before reaching route handler.
      const crossOrigin = await handleDashboardRequest(
        env.deps,
        env.req(
          ownerProCookies,
          "POST",
          "/api/byo-credentials",
          { kind: "anthropic_api_key", apiKey: "sk-ant-api03-abcd1234" },
          { origin: "https://evil.example", "sec-fetch-site": "cross-site" },
        ),
      );
      expect(crossOrigin.status).toBe(403);

      // Pro tenant sees API keys eligible, Bedrock gated, and receives a suggested ExternalId.
      const listPro = await handleDashboardRequest(
        env.deps,
        env.req(ownerProCookies, "GET", "/api/byo-credentials"),
      );
      expect(listPro.status).toBe(200);
      expect(JSON.parse(listPro.body)).toMatchObject({
        plan: "pro",
        eligibility: {
          anthropic_api_key: true,
          openai_api_key: true,
          bedrock_assume_role: false,
        },
        awsAccountId: "123456789012",
        credentials: [],
        alerts: [],
      });

      // Bedrock role rejected on Pro plan (403).
      const proBedrock = await handleDashboardRequest(
        env.deps,
        env.req(ownerProCookies, "POST", "/api/byo-credentials", {
          kind: "bedrock_assume_role",
          roleArn: "arn:aws:iam::999988887777:role/CustomerBedrock",
        }),
      );
      expect(proBedrock.status).toBe(403);

      // Save Anthropic API key: returns masked fingerprint only, never plaintext or secretName.
      const secretApiKey = "sk-ant-api03-supersecret9988wxyz";
      const saved = await handleDashboardRequest(
        env.deps,
        env.req(ownerProCookies, "POST", "/api/byo-credentials", {
          kind: "anthropic_api_key",
          apiKey: secretApiKey,
        }),
      );
      expect(saved.status).toBe(201);
      expect(saved.body).not.toContain(secretApiKey);
      expect(saved.body).not.toContain("secretName");
      const savedCred = (
        JSON.parse(saved.body) as {
          credential: { id: string; fingerprint: string; fallbackToPool: boolean };
        }
      ).credential;
      expect(savedCred.fingerprint).toBe("sk-ant-...wxyz");
      expect(savedCred.fallbackToPool).toBe(false);

      // Verification failure (HTTP 401) sets status="error" and surfaces redacted alert on GET /api/me.
      env.setFetchStatus(401);
      const failVerify = await handleDashboardRequest(
        env.deps,
        env.req(ownerProCookies, "POST", `/api/byo-credentials/${savedCred.id}/verify`),
      );
      expect(failVerify.status).toBe(200);
      expect(JSON.parse(failVerify.body)).toMatchObject({
        ok: false,
        credential: { status: "error" },
      });
      const meWithAlert = await handleDashboardRequest(
        env.deps,
        env.req(ownerProCookies, "GET", "/api/me"),
      );
      expect(meWithAlert.status).toBe(200);
      expect(JSON.parse(meWithAlert.body)).toMatchObject({
        byoAlerts: [
          {
            credentialId: savedCred.id,
            kind: "anthropic_api_key",
            paused: true,
            fallbackToPool: false,
          },
        ],
      });

      // Live verification succeeds -> clears error status & removes alert from GET /api/me.
      env.setFetchStatus(200);
      const okVerify = await handleDashboardRequest(
        env.deps,
        env.req(ownerProCookies, "POST", `/api/byo-credentials/${savedCred.id}/verify`),
      );
      expect(okVerify.status).toBe(200);
      expect(JSON.parse(okVerify.body)).toMatchObject({
        ok: true,
        credential: { status: "active", lastError: null },
      });
      const meClean = await handleDashboardRequest(
        env.deps,
        env.req(ownerProCookies, "GET", "/api/me"),
      );
      expect(JSON.parse(meClean.body)).not.toHaveProperty("byoAlerts");

      // Toggle fallbackToPool cleanly via POST /api/byo-credentials/:id/fallback (zero PATCH).
      const toggled = await handleDashboardRequest(
        env.deps,
        env.req(ownerProCookies, "POST", `/api/byo-credentials/${savedCred.id}/fallback`, {
          fallbackToPool: true,
        }),
      );
      expect(toggled.status).toBe(200);
      expect(JSON.parse(toggled.body)).toMatchObject({
        credential: { id: savedCred.id, fallbackToPool: true },
      });

      // Cross-tenant access to Pro credential ID from Business tenant returns 404 via RLS.
      const crossTenantVerify = await handleDashboardRequest(
        env.deps,
        env.req(ownerBizCookies, "POST", `/api/byo-credentials/${savedCred.id}/verify`),
      );
      expect(crossTenantVerify.status).toBe(404);

      // Business tenant saves Bedrock AssumeRole using displayed ExternalId (stable across reloads),
      // rotates ARN while preserving ExternalId, and verifies STS + Bedrock.
      const bizList = await handleDashboardRequest(
        env.deps,
        env.req(ownerBizCookies, "GET", "/api/byo-credentials"),
      );
      const bizListReload = await handleDashboardRequest(
        env.deps,
        env.req(ownerBizCookies, "GET", "/api/byo-credentials"),
      );
      const { bedrockExternalId, eligibility } = JSON.parse(bizList.body) as {
        bedrockExternalId: string;
        eligibility: Record<string, boolean>;
      };
      const proExternalId = (JSON.parse(listPro.body) as { bedrockExternalId: string })
        .bedrockExternalId;
      expect(eligibility.bedrock_assume_role).toBe(true);
      expect(bedrockExternalId).toMatch(/^lgtmoose-22222222-/);
      expect(
        (JSON.parse(bizListReload.body) as { bedrockExternalId: string }).bedrockExternalId,
      ).toBe(bedrockExternalId);
      expect(bedrockExternalId).not.toBe(proExternalId);

      // Unsupported AWS region is rejected clearly.
      const badRegion = await handleDashboardRequest(
        env.deps,
        env.req(ownerBizCookies, "POST", "/api/byo-credentials", {
          kind: "bedrock_assume_role",
          roleArn: "arn:aws:iam::999988887777:role/CustomerBedrock",
          externalId: bedrockExternalId,
          region: "cn-north-1",
        }),
      );
      expect(badRegion.status).toBe(400);

      // Cross-tenant ExternalId rejected.
      const wrongExtId = await handleDashboardRequest(
        env.deps,
        env.req(ownerBizCookies, "POST", "/api/byo-credentials", {
          kind: "bedrock_assume_role",
          roleArn: "arn:aws:iam::999988887777:role/CustomerBedrock",
          externalId: `lgtmoose-11111111-${"a".repeat(32)}`,
          region: "us-west-2",
        }),
      );
      expect(wrongExtId.status).toBe(400);

      const savedBedrock = await handleDashboardRequest(
        env.deps,
        env.req(ownerBizCookies, "POST", "/api/byo-credentials", {
          kind: "bedrock_assume_role",
          roleArn: "arn:aws:iam::999988887777:role/CustomerBedrock",
          externalId: bedrockExternalId,
          region: "us-west-2",
        }),
      );
      expect(savedBedrock.status).toBe(201);
      const bedrockCred = (
        JSON.parse(savedBedrock.body) as {
          credential: { id: string; externalId: string; fingerprint: string };
        }
      ).credential;
      expect(bedrockCred.externalId).toBe(bedrockExternalId);
      expect(bedrockCred.fingerprint).toBe("role/CustomerBedrock");

      // Rotate role ARN: preserves existing ExternalId.
      const rotated = await handleDashboardRequest(
        env.deps,
        env.req(ownerBizCookies, "POST", "/api/byo-credentials", {
          kind: "bedrock_assume_role",
          roleArn: "arn:aws:iam::999988887777:role/CustomerBedrockV2",
          region: "eu-west-1",
        }),
      );
      expect(rotated.status).toBe(200);
      expect(JSON.parse(rotated.body)).toMatchObject({
        credential: {
          id: bedrockCred.id,
          externalId: bedrockExternalId,
          fingerprint: "role/CustomerBedrockV2",
          region: "eu-west-1",
        },
      });

      // Verify Bedrock STS AssumeRole + Bedrock check.
      const verifyBedrock = await handleDashboardRequest(
        env.deps,
        env.req(ownerBizCookies, "POST", `/api/byo-credentials/${bedrockCred.id}/verify`),
      );
      expect(verifyBedrock.status).toBe(200);
      expect(JSON.parse(verifyBedrock.body)).toMatchObject({
        ok: true,
        credential: { status: "active" },
      });
      expect(env.stsCalls).toEqual([
        {
          RoleArn: "arn:aws:iam::999988887777:role/CustomerBedrockV2",
          ExternalId: bedrockExternalId,
        },
      ]);
      expect(env.bedrockChecks).toEqual(["eu-west-1"]);

      // Delete Anthropic API key removes DB row and Secrets Manager secret.
      const removed = await handleDashboardRequest(
        env.deps,
        env.req(ownerProCookies, "DELETE", `/api/byo-credentials/${savedCred.id}`),
      );
      expect(removed.status).toBe(200);
      expect(env.removedSecrets).toHaveLength(1);
      expect(env.storedSecrets.size).toBe(1);
      expect(JSON.stringify(env.logs)).not.toContain(secretApiKey);
      expect(JSON.stringify(env.logs)).not.toContain("sts-secret-never-exposed");
    } finally {
      await env.client.close();
    }
  }, 60_000);

  it("returns 404 for /api/byo-credentials when disabled (self-hosted)", async () => {
    const env = await setupEnv();
    try {
      const selfHostedDeps: DashboardDeps = {
        ...env.deps,
        multiTenant: false,
        allowedOrgs: ["acme"],
      };
      delete selfHostedDeps.tenantDeps;
      delete selfHostedDeps.multiTenantAuth;
      const hash = sha256Hex("self-hosted-tok-12345");
      await selfHostedDeps.store.createSession(hash, {
        login: "alice",
        userId: 1,
        orgs: ["acme"],
        repos: [],
        writeRepos: [],
        ownerOrgs: ["acme"],
        expiresAt: new Date(NOW.getTime() + 3_600_000),
      });
      const res = await handleDashboardRequest(selfHostedDeps, {
        method: "GET",
        path: "/api/byo-credentials",
        query: {},
        headers: {},
        cookies: { [SESSION_COOKIE]: "self-hosted-tok-12345" },
      });
      expect(res.status).toBe(404);
    } finally {
      await env.client.close();
    }
  }, 60_000);
});
