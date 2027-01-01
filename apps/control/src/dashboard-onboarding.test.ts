import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import type { SendMessageCommand } from "@aws-sdk/client-sqs";
import {
  listTenantRepositories,
  postgresSettings,
  pullRequestDispatches,
  pullRequests,
  tenants,
  upsertTenantFromInstallation,
} from "@lgtmoose/db";
import { MIGRATIONS_FOLDER } from "@lgtmoose/db/migrate";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { drizzleBootstrapStore } from "./bootstrap-store.js";
import { handleDashboardRequest, type DashboardDeps } from "./dashboard.js";
import {
  SESSION_COOKIE,
  SIGN_IN_COOKIE,
  TENANT_COOKIE,
  sha256Hex,
  sign,
} from "./dashboard-http.js";
import { drizzleOnboardingService, sqsOnboardingReviewQueue } from "./dashboard-onboarding.js";
import { drizzleDashboardStore } from "./dashboard-store.js";
import type { Db } from "./database.js";

const ORIGIN = "https://app.lgtmoose.dev";
const SIGNING_KEY = Buffer.from("0123456789abcdef0123456789abcdef", "utf8");
const TENANT_A = "11111111-1111-4111-8111-111111111111";
const TENANT_B = "22222222-2222-4222-8222-222222222222";

describe("Cloud onboarding wizard API & OAuth continuity (NIC-1557)", () => {
  let client: PGlite;
  let db: Db;

  beforeAll(async () => {
    client = new PGlite({ extensions: { vector } });
    db = drizzle({ client }) as unknown as Db;
    await migrate(db as unknown as Parameters<typeof migrate>[0], {
      migrationsFolder: MIGRATIONS_FOLDER,
    });
    await (db as unknown as ReturnType<typeof drizzle>)
      .insert(tenants)
      .values([
        {
          id: TENANT_A,
          githubInstallationId: 1001,
          login: "acme",
          accountType: "Organization",
          plan: "trial",
          status: "trial",
        },
        {
          id: TENANT_B,
          githubInstallationId: 1002,
          login: "other",
          accountType: "Organization",
          plan: "trial",
          status: "trial",
        },
      ])
      .onConflictDoNothing();

    await upsertTenantFromInstallation(
      db as unknown as Parameters<typeof upsertTenantFromInstallation>[0],
      {
        githubInstallationId: 1001,
        login: "acme",
        accountType: "Organization",
        repositories: [
          { id: 11, fullName: "acme/api", private: true },
          { id: 12, fullName: "acme/web", private: false },
        ],
      },
    );
    await upsertTenantFromInstallation(
      db as unknown as Parameters<typeof upsertTenantFromInstallation>[0],
      {
        githubInstallationId: 1002,
        login: "other",
        accountType: "Organization",
        repositories: [{ id: 21, fullName: "other/secret", private: true }],
      },
    );

    await (db as unknown as ReturnType<typeof drizzle>).insert(pullRequests).values([
      {
        tenantId: TENANT_A,
        installationId: 1001,
        repo: "acme/api",
        number: 42,
        author: "alice",
        headSha: "a".repeat(40),
        baseSha: "0".repeat(40),
      },
      {
        tenantId: TENANT_A,
        installationId: 1001,
        repo: "acme/web",
        number: 99,
        author: "bob",
        headSha: "b".repeat(40),
        baseSha: "0".repeat(40),
      },
      {
        tenantId: TENANT_B,
        installationId: 1002,
        repo: "other/secret",
        number: 7,
        author: "eve",
        headSha: "c".repeat(40),
        baseSha: "0".repeat(40),
      },
    ]);
    await (db as unknown as ReturnType<typeof drizzle>).insert(pullRequestDispatches).values({
      tenantId: TENANT_A,
      repo: "acme/web",
      number: 99,
      lastEventAt: new Date("2026-12-12T00:00:00Z"),
      closedAt: new Date("2026-12-12T01:00:00Z"),
    });
  }, 60_000);

  afterAll(async () => {
    await client?.close();
  });

  async function makeSessionDeps(options: {
    role: "owner" | "member";
    writeRepos?: string[];
    sqSend?: ReturnType<typeof vi.fn>;
    bootstrapsRefusal?: string;
  }) {
    const now = () => new Date("2026-12-12T12:00:00Z");
    const store = drizzleDashboardStore(db, { tenantId: TENANT_A });
    const sessionToken = `sess-${options.role}-${Math.random().toString(36).slice(2)}`;
    const sessionHash = sha256Hex(sessionToken);
    await store.createSession(sessionHash, {
      login: options.role === "owner" ? "alice" : "bob",
      userId: options.role === "owner" ? 1 : 2,
      orgs: ["acme"],
      repos: ["acme/api", "acme/web"],
      writeRepos: options.writeRepos ?? (options.role === "owner" ? ["acme/api", "acme/web"] : []),
      ownerOrgs: options.role === "owner" ? ["acme"] : [],
      expiresAt: new Date("2026-12-13T12:00:00Z"),
    });
    const tenantCookie = sign(SIGNING_KEY, {
      s: sessionHash.slice(0, 16),
      a: TENANT_A,
      t: [{ id: TENANT_A, l: "acme", r: options.role }],
    });
    const sqsSend = options.sqSend ?? vi.fn(async () => ({}));
    const enqueueSampleReview = sqsOnboardingReviewQueue(
      { send: sqsSend } as unknown as Parameters<typeof sqsOnboardingReviewQueue>[0],
      "https://sqs.us-east-1.amazonaws.com/123/jobs.fifo",
    );
    const deps: DashboardDeps = {
      multiTenant: true,
      store,
      learnings: {} as DashboardDeps["learnings"],
      feedbackReport: async () => undefined,
      github: {} as DashboardDeps["github"],
      oauthClient: async () => ({ clientId: "Iv1.test", clientSecret: "secret" }),
      signingKey: async () => SIGNING_KEY,
      origin: async () => ORIGIN,
      allowedOrgs: [],
      runtimeFile: { shadow: false },
      tenantDeps: (tenantId) => ({
        store: drizzleDashboardStore(db, { tenantId }),
        settings: postgresSettings(
          db as unknown as Parameters<typeof postgresSettings>[0],
          tenantId,
        ),
        bootstraps: {
          store: drizzleBootstrapStore(db, now, tenantId),
          maxPrs: 200,
          ...(options.bootstrapsRefusal === undefined
            ? {}
            : { refusal: options.bootstrapsRefusal }),
        },
        onboarding: drizzleOnboardingService({
          db,
          tenantId,
          multiTenant: true,
          settings: postgresSettings(
            db as unknown as Parameters<typeof postgresSettings>[0],
            tenantId,
          ),
          bootstraps: {
            store: drizzleBootstrapStore(db, now, tenantId),
            maxPrs: 200,
            ...(options.bootstrapsRefusal === undefined
              ? {}
              : { refusal: options.bootstrapsRefusal }),
          },
          enqueueSampleReview,
          now,
          log: () => undefined,
        }),
      }),
      multiTenantAuth: {
        listActiveTenants: async () => [
          {
            tenantId: TENANT_A,
            githubInstallationId: 1001,
            githubAccountId: 5001,
            login: "acme",
            status: "trial",
          },
        ],
        isTenantActive: async (id) => id === TENANT_A,
      },
      now,
      log: () => undefined,
    };
    const cookies = { [SESSION_COOKIE]: sessionToken, [TENANT_COOKIE]: tenantCookie };
    const call = (
      method: "GET" | "POST",
      path: string,
      body?: unknown,
      headers: Record<string, string> = {},
    ) =>
      handleDashboardRequest(deps, {
        method,
        path,
        query: {},
        headers: { ...(method === "GET" ? {} : { origin: ORIGIN }), ...headers },
        cookies,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    return { deps, call, sqsSend };
  }

  it("reads onboarding state, persists repo toggles/rulepacks, starts idempotent bootstrap, and queues sample PR review", async () => {
    const owner = await makeSessionDeps({ role: "owner" });
    const member = await makeSessionDeps({ role: "member", writeRepos: [] });

    // 1. GET /api/onboarding returns Cloud defaults (shadow: false), repos, packs, and open PR #42 (skipping closed #99 and tenant B #7).
    const initial = await owner.call("GET", "/api/onboarding");
    expect(initial.status).toBe(200);
    const initBody = JSON.parse(initial.body) as Record<string, unknown>;
    expect(initBody).toMatchObject({
      organization: { tenantId: TENANT_A, login: "acme", status: "trial", activeRole: "owner" },
      defaults: {
        shadow: false,
        incrementalReviews: true,
        statusLabels: true,
        commercialPool: true,
        rulepacks: ["generic", "security"],
      },
      repositories: [
        { repo: "acme/api", private: true, enabled: true },
        { repo: "acme/web", private: false, enabled: true },
      ],
      selectedRulePacks: ["generic", "security"],
      candidateOpenPulls: [
        {
          repo: "acme/api",
          prNumber: 42,
          headSha: "a".repeat(40),
          author: "alice",
          prUrl: "https://github.com/acme/api/pull/42",
        },
      ],
    });

    // 2. Non-owner cannot mutate org repositories or default rule packs; cross-origin POST refused.
    expect(
      (
        await member.call("POST", "/api/onboarding/repositories", {
          repositories: [{ repo: "acme/api", enabled: false }],
        })
      ).status,
    ).toBe(403);
    expect(
      (await member.call("POST", "/api/onboarding/rule-packs", { rulepacks: ["typescript"] }))
        .status,
    ).toBe(403);
    expect(
      (
        await owner.call(
          "POST",
          "/api/onboarding/rule-packs",
          { rulepacks: ["typescript"] },
          { origin: "https://evil.example" },
        )
      ).status,
    ).toBe(403);

    // Foreign / cross-tenant repository refused with 404.
    expect(
      (
        await owner.call("POST", "/api/onboarding/repositories", {
          repositories: [{ repo: "other/secret", enabled: false }],
        })
      ).status,
    ).toBe(404);

    // Owner disables acme/web cleanly.
    const savedRepos = await owner.call("POST", "/api/onboarding/repositories", {
      repositories: [
        { repo: "acme/api", enabled: true },
        { repo: "acme/web", enabled: false },
      ],
    });
    expect(savedRepos.status).toBe(200);
    expect(
      (
        await listTenantRepositories(
          db as unknown as Parameters<typeof listTenantRepositories>[0],
          TENANT_A,
        )
      ).map((r) => ({ repo: r.repo, enabled: r.enabled })),
    ).toEqual([
      { repo: "acme/api", enabled: true },
      { repo: "acme/web", enabled: false },
    ]);

    // 3. Owner saves rule packs; mandatory generic & security always remain first.
    expect(
      (await owner.call("POST", "/api/onboarding/rule-packs", { rulepacks: ["bad-pack"] })).status,
    ).toBe(400);
    const savedPacks = await owner.call("POST", "/api/onboarding/rule-packs", {
      rulepacks: ["typescript", "react"],
    });
    expect(savedPacks.status).toBe(200);
    expect(JSON.parse(savedPacks.body)).toMatchObject({
      rulepacks: ["generic", "security", "typescript", "react"],
    });

    // From a list that isn't the stored one: refused, with the stored one, and nothing is saved.
    const stored = ["generic", "security", "typescript", "react"];
    const stale = await owner.call("POST", "/api/onboarding/rule-packs", {
      rulepacks: ["typescript"],
      was: ["generic", "security"],
    });
    expect(stale.status).toBe(409);
    expect(JSON.parse(stale.body)).toMatchObject({ rulepacks: stored });

    // Repositories to change: none only confirms the step.
    const confirmed = await owner.call("POST", "/api/onboarding/repositories", {
      repositories: [],
    });
    expect(confirmed.status).toBe(200);
    expect(JSON.parse(confirmed.body)).toMatchObject({
      selectedRulePacks: stored,
      repositories: [
        { repo: "acme/api", enabled: true },
        { repo: "acme/web", enabled: false },
      ],
    });

    // 4. Trigger bootstrap across enabled repos (idempotent on repeat!).
    const boot1 = await owner.call("POST", "/api/onboarding/bootstrap", {});
    expect(boot1.status).toBe(202);
    expect(JSON.parse(boot1.body)).toMatchObject({
      started: [{ repo: "acme/api", status: "requested" }],
      alreadyRunning: [],
    });
    const boot2 = await owner.call("POST", "/api/onboarding/bootstrap", {
      repositories: ["acme/api"],
    });
    expect(boot2.status).toBe(202);
    expect(JSON.parse(boot2.body)).toMatchObject({
      started: [],
      alreadyRunning: [{ repo: "acme/api", status: "requested" }],
    });
    // Disabled repo rejected on bootstrap.
    expect(
      (await owner.call("POST", "/api/onboarding/bootstrap", { repositories: ["acme/web"] }))
        .status,
    ).toBe(404);

    // 5. Member without write access cannot trigger sample review; closed/unknown PR & foreign repo rejected.
    expect(
      (
        await member.call("POST", "/api/onboarding/sample-review", {
          repo: "acme/api",
          prNumber: 42,
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await owner.call("POST", "/api/onboarding/sample-review", {
          repo: "acme/web",
          prNumber: 99,
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await owner.call("POST", "/api/onboarding/sample-review", {
          repo: "other/secret",
          prNumber: 7,
        })
      ).status,
    ).toBe(404);

    // Owner triggers one-click sample review on acme/api#42 -> enqueues ReviewJob on SQS FIFO queue!
    const sample = await owner.call("POST", "/api/onboarding/sample-review", {
      repo: "acme/api",
      prNumber: 42,
    });
    expect(sample.status).toBe(202);
    const sampleBody = JSON.parse(sample.body) as Record<string, unknown>;
    expect(sampleBody).toMatchObject({
      queued: true,
      repo: "acme/api",
      prNumber: 42,
      headSha: "a".repeat(40),
      prUrl: "https://github.com/acme/api/pull/42",
    });
    expect(owner.sqsSend).toHaveBeenCalledTimes(1);
    const sent = owner.sqsSend.mock.calls[0]?.[0] as SendMessageCommand;
    expect(JSON.parse(sent.input.MessageBody ?? "{}")).toMatchObject({
      installationId: 1001,
      tenantId: TENANT_A,
      repo: "acme/api",
      prNumber: 42,
      headSha: "a".repeat(40),
      kind: "pr_updated",
      requested: "full_review",
      actor: "alice",
      // Older than any push, so it stops none (NIC-2150).
      eventAt: "1970-01-01T00:00:00.000Z",
    });
  });

  it("preserves safe same-origin /welcome and legacy #/welcome across GitHub OAuth sign-in and rejects unsafe next URLs", async () => {
    const deps: DashboardDeps = {
      store: drizzleDashboardStore(db, { tenantId: TENANT_A }),
      learnings: {} as DashboardDeps["learnings"],
      feedbackReport: async () => undefined,
      github: {
        exchangeCode: async () => ({ token: "gho_test", expiresInSeconds: 3600 }),
        identity: async () => ({ login: "alice", id: 1 }),
        orgRole: async () => "admin",
        visibleRepos: async () => ({ repos: ["acme/api"], writeRepos: ["acme/api"] }),
        login: async () => "alice",
        repoAccess: async () => "write",
        accountRole: async () => {
          throw new Error("only a deployment with several tenants asks this");
        },
        tokenAccount: async () => {
          throw new Error("only a deployment with several tenants asks this");
        },
        membership: async () => "member",
      },
      oauthClient: async () => ({ clientId: "Iv1.test", clientSecret: "secret" }),
      signingKey: async () => SIGNING_KEY,
      origin: async () => ORIGIN,
      allowedOrgs: ["acme"],
      now: () => new Date("2026-12-12T12:00:00Z"),
      log: () => undefined,
    };

    for (const next of ["/welcome", "#/welcome"]) {
      const loginRes = await handleDashboardRequest(deps, {
        method: "GET",
        path: "/api/auth/login",
        query: { next },
        headers: {},
        cookies: {},
      });
      expect(loginRes.status).toBe(302);
      const signInCookiePair = loginRes.cookies.find((c) => c.startsWith(`${SIGN_IN_COOKIE}=`));
      expect(signInCookiePair).toBeDefined();
      const rawCookie = decodeURIComponent(
        (signInCookiePair ?? "").split(";")[0]?.slice(`${SIGN_IN_COOKIE}=`.length) ?? "",
      );
      const state = new URL(loginRes.headers.location ?? "").searchParams.get("state") ?? "";

      const cbRes = await handleDashboardRequest(deps, {
        method: "GET",
        path: "/api/auth/callback",
        query: { code: "oauth-code", state },
        headers: {},
        cookies: { [SIGN_IN_COOKIE]: rawCookie },
      });
      expect(cbRes.status).toBe(302);
      expect(cbRes.headers.location).toBe("/welcome");
    }

    // Open redirect / protocol-relative URLs fall back cleanly to /.
    const evilLogin = await handleDashboardRequest(deps, {
      method: "GET",
      path: "/api/auth/login",
      query: { next: "//evil.com" },
      headers: {},
      cookies: {},
    });
    const evilCookiePair = evilLogin.cookies.find((c) => c.startsWith(`${SIGN_IN_COOKIE}=`));
    const evilRawCookie = decodeURIComponent(
      (evilCookiePair ?? "").split(";")[0]?.slice(`${SIGN_IN_COOKIE}=`.length) ?? "",
    );
    const evilState = new URL(evilLogin.headers.location ?? "").searchParams.get("state") ?? "";
    const evilCb = await handleDashboardRequest(deps, {
      method: "GET",
      path: "/api/auth/callback",
      query: { code: "oauth-code", state: evilState },
      headers: {},
      cookies: { [SIGN_IN_COOKIE]: evilRawCookie },
    });
    expect(evilCb.headers.location).toBe("/");
  });

  it.each([
    ["tenant_repositories", "getState", undefined],
    [
      "tenant_repositories",
      "saveRepositories",
      { repositories: [{ repo: "acme/api", enabled: true }] },
    ],
    ["tenant_repositories", "triggerSampleReview", { repo: "acme/api", prNumber: 42 }],
    ["pull_request_dispatches", "getState", undefined],
    ["pull_request_dispatches", "triggerSampleReview", { repo: "acme/api", prNumber: 42 }],
  ] as const)(
    "fails instead of saying there are none when %s can't be read by %s",
    async (table, action, body) => {
      const service = drizzleOnboardingService({
        db,
        tenantId: TENANT_A,
        multiTenant: true,
        log: () => undefined,
      });
      await client.exec(`alter table ${table} rename to unreadable`);
      try {
        await expect(
          service[action]({
            session: {
              login: "dev",
              orgs: ["acme"],
              repos: ["acme/api"],
              writeRepos: ["acme/api"],
              ownerOrgs: ["acme"],
              expiresAt: new Date("2026-12-31T00:00:00Z"),
            },
            activeRole: "owner",
            shadow: false,
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          }),
        ).rejects.toThrow("Failed query");
      } finally {
        await client.exec(`alter table unreadable rename to ${table}`);
      }
    },
  );
});
