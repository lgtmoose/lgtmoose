import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import {
  enqueuePriorityReview,
  listTenantMembers,
  listTenantRepositories,
  postgresSettings,
  tenants,
  upsertTenantFromInstallation,
  upsertTenantMemberOnLogin,
} from "@lgtmoose/db";
import { MIGRATIONS_FOLDER } from "@lgtmoose/db/migrate";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { handleDashboardRequest, type DashboardDeps } from "./dashboard.js";
import {
  SESSION_COOKIE,
  SIGN_IN_COOKIE,
  TENANT_COOKIE,
  sha256Hex,
  sign,
} from "./dashboard-http.js";
import { drizzleOrgSettingsService, resolveBillingPortalUrl } from "./dashboard-org-settings.js";
import { drizzleDashboardStore } from "./dashboard-store.js";
import type { Db } from "./database.js";
import { resolveRunTicketSettings, type TicketSecretStore } from "./ticket-credentials.js";

const ORIGIN = "https://app.lgtmoose.dev";
const SIGNING_KEY = Buffer.from("0123456789abcdef0123456789abcdef", "utf8");
const TENANT_A = "11111111-1111-4111-8111-111111111111";
const TENANT_B = "22222222-2222-4222-8222-222222222222";

describe("Cloud org settings, Linear ticket creds, member roles, and usage headroom (NIC-1566, NIC-1067)", () => {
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
          githubInstallationId: 8101,
          login: "acme",
          accountType: "Organization",
          plan: "pro",
          status: "active",
        },
        {
          id: TENANT_B,
          githubInstallationId: 8102,
          login: "beta",
          accountType: "Organization",
          plan: "trial",
          status: "trial",
        },
      ])
      .onConflictDoNothing();

    await upsertTenantFromInstallation(
      db as unknown as Parameters<typeof upsertTenantFromInstallation>[0],
      {
        githubInstallationId: 8101,
        login: "acme",
        accountType: "Organization",
        repositories: [
          { id: 101, fullName: "acme/api", private: true },
          { id: 102, fullName: "acme/web", private: false },
        ],
      },
    );
    await upsertTenantFromInstallation(
      db as unknown as Parameters<typeof upsertTenantFromInstallation>[0],
      {
        githubInstallationId: 8102,
        login: "beta",
        accountType: "Organization",
        repositories: [{ id: 201, fullName: "beta/secret", private: true }],
      },
    );
  }, 60_000);

  afterAll(async () => {
    await client?.close();
  }, 30_000);

  function makeSecretStore(): TicketSecretStore & { map: Map<string, string> } {
    const map = new Map<string, string>();
    return {
      map,
      async store({ secretName, apiKey }) {
        map.set(secretName, apiKey);
        return { secretArn: `arn:aws:secretsmanager:us-east-1:123:secret:${secretName}` };
      },
      async read({ secretArn }) {
        const key = secretArn.split(":secret:")[1] ?? secretArn;
        const val = map.get(key);
        if (val === undefined) throw new Error("missing secret");
        return val;
      },
      async remove(secretName) {
        const key = secretName.split(":secret:")[1] ?? secretName;
        map.delete(key);
      },
    };
  }

  async function buildDeps(ticketSecrets: TicketSecretStore) {
    const now = () => new Date("2026-12-14T15:00:00Z"); // Monday (working day)
    const store = drizzleDashboardStore(db, { tenantId: TENANT_A });
    const deps: DashboardDeps = {
      multiTenant: true,
      store,
      learnings: {} as DashboardDeps["learnings"],
      feedbackReport: async () => undefined,
      github: {
        exchangeCode: async () => ({ token: "gho_test", expiresInSeconds: 3600 }),
        identity: async () => ({ login: "alice", id: 501 }),
        orgRole: async (_t, org) => (org === "acme" ? "admin" : "none"),
        accountRole: async (_t, org) =>
          org === "acme" ? { role: "admin", accountId: 5001 } : { role: "none" },
        tokenAccount: async () => ({ login: "alice", accountId: 501 }),
        userInstallations: async () => [
          {
            installationId: 8101,
            login: "acme",
            repos: ["acme/api", "acme/web"],
            writeRepos: ["acme/api", "acme/web"],
          },
        ],
        visibleRepos: async () => ({ repos: ["acme/api", "acme/web"], writeRepos: ["acme/api"] }),
        login: async () => "alice",
        repoAccess: async () => "write",
        membership: async () => "member",
      },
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
        orgSettings: drizzleOrgSettingsService({
          db: db as unknown as Parameters<typeof drizzleOrgSettingsService>[0]["db"],
          tenantId,
          multiTenant: true,
          settings: postgresSettings(
            db as unknown as Parameters<typeof postgresSettings>[0],
            tenantId,
          ),
          ticketSecrets,
          billingUrl: "https://lgtmoose.dev/billing",
          now,
          log: () => undefined,
        }),
        activeTickets: async () => {
          const { getActiveTenantTicketCredential } = await import("@lgtmoose/db");
          const active = await getActiveTenantTicketCredential(
            db as unknown as Parameters<typeof getActiveTenantTicketCredential>[0],
            tenantId,
            "linear",
          );
          return active === undefined ? undefined : { teamKeys: active.teamKeys };
        },
      }),
      multiTenantAuth: {
        listActiveTenants: async () => [
          {
            tenantId: TENANT_A,
            githubInstallationId: 8101,
            githubAccountId: 5001,
            login: "acme",
            status: "active",
          },
          {
            tenantId: TENANT_B,
            githubInstallationId: 8102,
            githubAccountId: 5002,
            login: "beta",
            status: "trial",
          },
        ],
        isTenantActive: async () => true,
        syncMemberLogin: async (member) => {
          const row = await upsertTenantMemberOnLogin(
            db as unknown as Parameters<typeof upsertTenantMemberOnLogin>[0],
            member.tenantId,
            member,
          );
          return row.dashboardRole;
        },
        effectiveMemberRole: async (tenantId, userId) => {
          const { getTenantMemberDashboardRole } = await import("@lgtmoose/db");
          return getTenantMemberDashboardRole(
            db as unknown as Parameters<typeof getTenantMemberDashboardRole>[0],
            tenantId,
            userId,
          );
        },
      },
      now,
      log: () => undefined,
    };
    return { deps, now };
  }

  async function sessionCookies(
    deps: DashboardDeps,
    role: "owner" | "member",
    login: string,
    userId: number,
  ) {
    const token = `tok-${login}-${Math.random().toString(36).slice(2)}`;
    const hash = sha256Hex(token);
    await deps.store.createSession(hash, {
      login,
      userId,
      orgs: ["acme"],
      repos: ["acme/api", "acme/web"],
      writeRepos: role === "owner" ? ["acme/api", "acme/web"] : [],
      ownerOrgs: role === "owner" ? ["acme"] : [],
      expiresAt: new Date("2026-12-15T15:00:00Z"),
    });
    const tenantCookie = sign(SIGNING_KEY, {
      s: hash.slice(0, 16),
      a: TENANT_A,
      t: [{ id: TENANT_A, l: "acme", r: role }],
    });
    return { [SESSION_COOKIE]: token, [TENANT_COOKIE]: tenantCookie };
  }

  it("enforces owner auth, stores/isolates Linear keys, updates spend caps, syncs members, and blocks sole-owner demotion", async () => {
    const ticketSecrets = makeSecretStore();
    const { deps } = await buildDeps(ticketSecrets);

    expect(resolveBillingPortalUrl("https://lgtmoose.dev/billing")).toBe(
      "https://lgtmoose.dev/billing",
    );
    expect(resolveBillingPortalUrl("javascript:alert(1)")).toBeUndefined();
    expect(resolveBillingPortalUrl("http://insecure.local")).toBeUndefined();

    // OAuth callback syncs Alice into tenant_members on Tenant A (and never touches Tenant B).
    const loginRes = await handleDashboardRequest(deps, {
      method: "GET",
      path: "/api/auth/login",
      query: {},
      headers: {},
      cookies: {},
    });
    const signInPair = loginRes.cookies.find((c) => c.startsWith(`${SIGN_IN_COOKIE}=`)) ?? "";
    const signInVal = decodeURIComponent(
      signInPair.split(";")[0]?.slice(`${SIGN_IN_COOKIE}=`.length) ?? "",
    );
    const state = new URL(loginRes.headers.location ?? "").searchParams.get("state") ?? "";
    const cbRes = await handleDashboardRequest(deps, {
      method: "GET",
      path: "/api/auth/callback",
      query: { code: "ok", state },
      headers: {},
      cookies: { [SIGN_IN_COOKIE]: signInVal },
    });
    expect(cbRes.status).toBe(302);
    expect(
      (
        await listTenantMembers(db as unknown as Parameters<typeof listTenantMembers>[0], TENANT_A)
      ).map((m) => ({ login: m.login, githubRole: m.githubRole, dashboardRole: m.dashboardRole })),
    ).toEqual([{ login: "alice", githubRole: "owner", dashboardRole: "owner" }]);

    // Seed Bob as verified member.
    await upsertTenantMemberOnLogin(
      db as unknown as Parameters<typeof upsertTenantMemberOnLogin>[0],
      TENANT_A,
      { githubUserId: 502, login: "bob", githubRole: "member" },
    );

    const ownerCookies = await sessionCookies(deps, "owner", "alice", 501);
    const memberCookies = await sessionCookies(deps, "member", "bob", 502);

    const call = (
      cookies: Record<string, string>,
      method: "GET" | "POST" | "PUT",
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

    // Non-owner blocked with 403 on all org settings endpoints.
    expect((await call(memberCookies, "GET", "/api/org/settings")).status).toBe(403);
    expect(
      (await call(memberCookies, "POST", "/api/org/settings/spend", { monthlyUsd: 50 })).status,
    ).toBe(403);

    // Owner reads org settings.
    const initial = await call(ownerCookies, "GET", "/api/org/settings");
    expect(initial.status).toBe(200);
    expect(JSON.parse(initial.body)).toMatchObject({
      organization: {
        tenantId: TENANT_A,
        login: "acme",
        plan: "pro",
        billingUrl: "https://lgtmoose.dev/billing",
      },
      tickets: { linear: { configured: false, status: "none", teamKeys: [] } },
    });

    // Save repositories & rule packs.
    const repoSave = await call(ownerCookies, "POST", "/api/org/settings/repositories", {
      repositories: [
        { repo: "acme/api", enabled: true },
        { repo: "acme/web", enabled: false },
      ],
    });
    expect(repoSave.status).toBe(200);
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

    const packSave = await call(ownerCookies, "POST", "/api/org/settings/rule-packs", {
      rulepacks: ["typescript"],
    });
    expect(packSave.status).toBe(200);
    expect(JSON.parse(packSave.body)).toMatchObject({
      rulepacks: ["generic", "security", "typescript"],
    });

    // From a page that loaded the list before that: nothing is saved, and it gets the stored one.
    const savePacks = (rulepacks: string[], was: string[]) =>
      call(ownerCookies, "POST", "/api/org/settings/rule-packs", { rulepacks, was });
    const stale = await savePacks(["react"], ["generic", "security"]);
    expect(stale.status).toBe(409);
    expect(JSON.parse(stale.body)).toEqual({
      error: "The rule packs were changed since this page loaded.",
      rulepacks: ["generic", "security", "typescript"],
    });
    const packs = async () =>
      (
        JSON.parse((await call(ownerCookies, "GET", "/api/org/settings")).body) as {
          selectedRulePacks: string[];
        }
      ).selectedRulePacks;
    expect(await packs()).toEqual(["generic", "security", "typescript"]);
    // The stored list, in any order. Of two saves from it at once, one is told.
    const loaded = ["typescript", "security", "generic"];
    const both = await Promise.all([
      savePacks(["react"], loaded),
      savePacks(["typescript", "react"], loaded),
    ]);
    expect(both.map(({ status }) => status).sort((a, b) => a - b)).toEqual([200, 409]);

    // Save Linear API key -> rejects malformed key with 400; stores masked keyLast4 on valid key, never echoes secret.
    expect(
      (
        await call(ownerCookies, "POST", "/api/org/settings/tickets/linear", {
          apiKey: "not-a-linear-key-1234",
          teamKeys: ["ENG"],
        })
      ).status,
    ).toBe(400);

    const linearSecret = "lin_api_secret_value_for_tenant_a_9876";
    const linearSave = await call(ownerCookies, "POST", "/api/org/settings/tickets/linear", {
      apiKey: linearSecret,
      teamKeys: ["eng", "OPS"],
    });
    expect(linearSave.status).toBe(200);
    expect(linearSave.body).not.toContain(linearSecret);
    expect(JSON.parse(linearSave.body)).toMatchObject({
      tickets: {
        linear: {
          configured: true,
          status: "active",
          keyLast4: "9876",
          teamKeys: ["ENG", "OPS"],
        },
      },
    });
    expect(ticketSecrets.map.get(`lgtmoose/cloud/tenants/${TENANT_A}/tickets/linear`)).toBe(
      linearSecret,
    );

    // Owner configures tickets.maxPerPullRequest while Linear is active, and GET /api/settings exposes it.
    const setTicketsMax = await call(
      ownerCookies,
      "PUT",
      "/api/settings/tickets.maxPerPullRequest",
      { value: 5 },
    );
    expect(setTicketsMax.status).toBe(200);
    const settingsWhileActive = await call(ownerCookies, "GET", "/api/settings");
    expect(settingsWhileActive.status).toBe(200);
    expect(
      (JSON.parse(settingsWhileActive.body) as { settings: { key: string; value: unknown }[] })
        .settings,
    ).toContainEqual(expect.objectContaining({ key: "tickets.maxPerPullRequest", value: 5 }));

    // Control task ticket resolution finds Tenant A's Linear config and isolates Tenant B (none).
    const resolvedA = await resolveRunTicketSettings({
      db: db as unknown as Parameters<typeof resolveRunTicketSettings>[0]["db"],
      tenantId: TENANT_A,
      cloud: true,
      runtimeFile: { shadow: false },
      overrides: {},
    });
    expect(resolvedA.tenantSecretUsed).toBe(true);
    expect(resolvedA.ticketSettings).toMatchObject({
      provider: "linear",
      teamKeys: ["ENG", "OPS"],
    });
    const resolvedB = await resolveRunTicketSettings({
      db: db as unknown as Parameters<typeof resolveRunTicketSettings>[0]["db"],
      tenantId: TENANT_B,
      cloud: true,
      runtimeFile: { shadow: false },
      overrides: {},
    });
    expect(resolvedB.tenantSecretUsed).toBe(false);
    expect(resolvedB.ticketSettings).toEqual({ provider: "none" });

    // Remove Linear credential cleanly: clears tickets.* overrides and keeps GET /api/settings 200 OK (no 409 Conflict).
    const linearRemoved = await call(
      ownerCookies,
      "POST",
      "/api/org/settings/tickets/linear/remove",
      {},
    );
    expect(linearRemoved.status).toBe(200);
    expect(JSON.parse(linearRemoved.body)).toMatchObject({
      tickets: { linear: { configured: false, status: "removed" } },
    });
    expect(ticketSecrets.map.has(`lgtmoose/cloud/tenants/${TENANT_A}/tickets/linear`)).toBe(false);
    const settingsAfterRemove = await call(ownerCookies, "GET", "/api/settings");
    expect(settingsAfterRemove.status).toBe(200);
    const afterRemove = await resolveRunTicketSettings({
      db: db as unknown as Parameters<typeof resolveRunTicketSettings>[0]["db"],
      tenantId: TENANT_A,
      cloud: true,
      runtimeFile: { shadow: false },
      overrides: { "tickets.maxPerPullRequest": 5 },
    });
    expect(afterRemove.ticketSettings).toEqual({ provider: "none" });

    // Spend & overage caps save and propagate cleanly into GET /api/usage spend.caps.
    // Enabling pay-as-you-go overage without a positive overageCapUsd is refused (400).
    expect(
      (
        await call(ownerCookies, "POST", "/api/org/settings/spend", {
          overageEnabled: true,
        })
      ).status,
    ).toBe(400);

    const spendSave = await call(ownerCookies, "POST", "/api/org/settings/spend", {
      monthlyUsd: 300,
      perRepoMonthlyUsd: 75,
      overageCapUsd: 120,
      overageEnabled: true,
    });
    expect(spendSave.status).toBe(200);
    expect(JSON.parse(spendSave.body)).toMatchObject({
      spend: {
        monthlyUsd: 300,
        perRepoMonthlyUsd: 75,
        overageCapUsd: 120,
        overageEnabled: true,
        overageUnitPriceUsd: 0.25,
      },
    });
    // Partial clear/zero while overage remains enabled is rejected (400).
    expect(
      (
        await call(ownerCookies, "POST", "/api/org/settings/spend", {
          overageCapUsd: null,
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await call(ownerCookies, "POST", "/api/org/settings/spend", {
          overageCapUsd: 0,
        })
      ).status,
    ).toBe(400);
    // Turning overage off while clearing the cap succeeds, and re-enabling restores state for usage check.
    expect(
      (
        await call(ownerCookies, "POST", "/api/org/settings/spend", {
          overageEnabled: false,
          overageCapUsd: null,
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await call(ownerCookies, "POST", "/api/org/settings/spend", {
          overageEnabled: true,
          overageCapUsd: 120,
        })
      ).status,
    ).toBe(200);

    // Member role updates block demoting the sole owner (409), and live role changes apply immediately to active cookies.
    expect(
      (
        await call(ownerCookies, "POST", "/api/org/settings/members", {
          githubUserId: 501,
          role: "member",
        })
      ).status,
    ).toBe(409);
    const promoteBob = await call(ownerCookies, "POST", "/api/org/settings/members", {
      githubUserId: 502,
      role: "owner",
    });
    expect(promoteBob.status).toBe(200);
    // Bob's already-issued member cookie immediately acts as owner.
    expect((await call(memberCookies, "GET", "/api/org/settings")).status).toBe(200);
    expect(JSON.parse((await call(memberCookies, "GET", "/api/me")).body)).toMatchObject({
      activeRole: "owner",
      ownerOrgs: ["acme"],
    });

    const demoteAlice = await call(memberCookies, "POST", "/api/org/settings/members", {
      githubUserId: 501,
      role: "member",
    });
    expect(demoteAlice.status).toBe(200);
    // Alice's already-issued owner cookie is immediately revoked from owner routes and GET /api/me.
    expect((await call(ownerCookies, "GET", "/api/org/settings")).status).toBe(403);
    expect(
      (
        await call(ownerCookies, "POST", "/api/org/settings/members", {
          githubUserId: 501,
          role: "owner",
        })
      ).status,
    ).toBe(403);
    expect(JSON.parse((await call(ownerCookies, "GET", "/api/me")).body)).toMatchObject({
      activeRole: "member",
      ownerOrgs: [],
    });

    expect(
      (
        await call(memberCookies, "POST", "/api/org/settings/members", {
          githubUserId: 502,
          role: "member",
        })
      ).status,
    ).toBe(409);

    // Enqueue a priority review and verify GET /api/usage returns live Cloud allowance, burst, overage, queue, and updated spend caps.
    await enqueuePriorityReview(db as unknown as Parameters<typeof enqueuePriorityReview>[0], {
      tenantId: TENANT_A,
      lane: 1,
      installationId: 8101,
      repo: "acme/api",
      prNumber: 77,
      headSha: "d".repeat(40),
      actor: "alice",
      deliveryId: "del-usage-1",
      estimatedUnits: 1,
      jobPayload: { kind: "comment" },
      now: new Date("2026-12-14T15:00:00Z"),
    });
    const usageRes = await call(memberCookies, "GET", "/api/usage");
    expect(usageRes.status).toBe(200);
    expect(JSON.parse(usageRes.body)).toMatchObject({
      spend: {
        caps: {
          monthlyUsd: 300,
          perRepoMonthlyUsd: 75,
          overageCapUsd: 120,
        },
      },
      cloud: {
        plan: "pro",
        allowance: { monthlyUnitsLimit: 500 },
        burst: { capacity: 100, isWorkingDay: true },
        overage: {
          enabled: true,
          unitPriceUsd: 0.25,
          capUsd: 120,
          unitsCap: 480,
          unitsUsed: 0,
          usdUsed: 0,
        },
        concurrency: { active: 0, limit: 4 },
        queue: [
          {
            repo: "acme/api",
            prNumber: 77,
            lane: 1,
            laneLabel: "Human command",
            position: 1,
            actor: "alice",
          },
        ],
      },
    });

    // Tenant B has completely empty queue in its own scope.
    const snapB = await drizzleDashboardStore(db, { tenantId: TENANT_B }).usageHeadroom?.(
      new Date("2026-12-14T15:00:00Z"),
    );
    expect(snapB?.queue).toEqual([]);
  });

  it.each([
    ["getState", undefined],
    ["saveRepositories", { repositories: [{ repo: "acme/api", enabled: true }] }],
  ] as const)(
    "fails instead of saying there are no repositories when %s can't read them",
    async (action, body) => {
      const service = drizzleOrgSettingsService({
        db,
        tenantId: TENANT_A,
        multiTenant: true,
        log: () => undefined,
      });
      await client.exec("alter table tenant_repositories rename to unreadable");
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
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          }),
        ).rejects.toThrow("Failed query");
      } finally {
        await client.exec("alter table unreadable rename to tenant_repositories");
      }
    },
  );
});
