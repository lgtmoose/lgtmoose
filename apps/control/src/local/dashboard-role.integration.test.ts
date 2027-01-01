import { randomBytes } from "node:crypto";
import { FEEDBACK_REPORT_KEY } from "@lgtmoose/config";
import {
  DEFAULT_TENANT_ID,
  TENANT_SETTING,
  ensureDashboardRole,
  findings,
  postgresArtifactStore,
  postgresSettings,
  providerCooldowns,
  providerUsage,
  pullRequestDispatches,
  pullRequests,
  reviewRuns,
  tenants,
  withTenant,
} from "@lgtmoose/db";
import { MIGRATIONS_FOLDER, runMigrations } from "@lgtmoose/db/migrate";
import { drizzleLearningStore } from "@lgtmoose/learnings";
import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { handleDashboardRequest, type DashboardDeps } from "../dashboard.js";
import {
  SESSION_COOKIE,
  TENANT_COOKIE,
  sha256Hex,
  sign,
  type DashboardRequest,
} from "../dashboard-http.js";
import { drizzleBootstrapStore } from "../bootstrap-store.js";
import { drizzleDashboardStore } from "../dashboard-store.js";
import { composeStores, viewFeedbackReport, viewVerifyPlan } from "./dashboard-setup.js";

/**
 * The compose dashboard's database login (NIC-1056) on real Postgres: every request the
 * dashboard makes works as that login, and what it mustn't do is refused. Set
 * LGTMOOSE_TEST_DATABASE_URL as for packages/db's integration tests (which fail in CI without
 * it); unset, as in CI's compose job, this is skipped.
 */
const adminUrl = process.env.LGTMOOSE_TEST_DATABASE_URL;

/** The teardown's forced drop terminates open connections (57P01): expected, ignored. */
function onError(error: Error & { code?: string }): void {
  if (error.code === "57P01") return;
  throw error;
}

const ORIGIN = "https://dashboard.test";
/** A head's verification plan (NIC-1284), as `headKeys` names it. */
const PLAN_KEY = `runs/heads/acme/shop/7/${"a".repeat(40)}/verify-plan.json`;

describe.skipIf(adminUrl === undefined)("the dashboard's database login", () => {
  const database = `lgtmoose_dashboard_${randomBytes(4).toString("hex")}`;
  const role = `lgtmoose_dashboard_test_${randomBytes(4).toString("hex")}`;
  const password = randomBytes(18).toString("hex");
  let owner: pg.Pool;
  let dashboard: pg.Pool;
  let deps: DashboardDeps;
  let learningId: string;
  const token = randomBytes(32).toString("base64url");

  const url = (user?: { name: string; password: string }) => {
    const parsed = new URL(adminUrl ?? "");
    parsed.pathname = `/${database}`;
    if (user !== undefined) {
      parsed.username = user.name;
      parsed.password = user.password;
    }
    return parsed.toString();
  };

  const request = (method: string, path: string, query: Record<string, string> = {}) =>
    ({
      method,
      path,
      query,
      headers: method === "GET" ? {} : { origin: ORIGIN, "sec-fetch-site": "same-origin" },
      cookies: { [SESSION_COOKIE]: token },
    }) satisfies DashboardRequest;

  beforeAll(async () => {
    const admin = new pg.Client({ connectionString: adminUrl });
    admin.on("error", onError);
    await admin.connect();
    try {
      await admin.query(`create database ${database}`);
    } finally {
      await admin.end();
    }
    await runMigrations({ connectionString: url(), migrationsFolder: MIGRATIONS_FOLDER });
    owner = new pg.Pool({ connectionString: url(), max: 4 });
    owner.on("error", onError);
    const client = await owner.connect();
    try {
      await ensureDashboardRole(client, password, { reportKey: FEEDBACK_REPORT_KEY, role });
      // Again, as every runner start does.
      await ensureDashboardRole(client, password, { reportKey: FEEDBACK_REPORT_KEY, role });
    } finally {
      client.release();
    }

    // What the runner has written, as the owner.
    const db = drizzle({ client: owner });
    await withTenant(db, DEFAULT_TENANT_ID, async (tx) => {
      const [pr] = await tx
        .insert(pullRequests)
        .values({
          installationId: 1,
          repo: "acme/shop",
          number: 7,
          author: "dev",
          headSha: "a".repeat(40),
          baseSha: "b".repeat(40),
        })
        .returning({ id: pullRequests.id });
      if (pr === undefined) throw new Error("no pull request");
      await tx.insert(findings).values({
        pullRequestId: pr.id,
        fingerprint: "f1",
        ruleCategory: "correctness",
        severity: "blocking",
        path: "src/a.ts",
        side: "RIGHT",
        line: 3,
        title: "Off by one",
        body: "The loop skips the last item.",
        raisedAtSha: "a".repeat(40),
        status: "open",
      });
      const [run] = await tx
        .insert(reviewRuns)
        .values({
          pullRequestId: pr.id,
          headSha: "a".repeat(40),
          kind: "first",
          status: "succeeded",
        })
        .returning({ id: reviewRuns.id });
      if (run === undefined) throw new Error("no run");
      await tx
        .insert(providerUsage)
        .values({ runId: run.id, providerId: "claude", role: "reviewer" });
      await tx.insert(providerCooldowns).values({
        providerId: "codex",
        until: new Date(Date.now() + 3_600_000),
        reason: "limit",
      });
    });
    const { learning } = await drizzleLearningStore(db).insert(
      {
        org: "acme",
        repo: "acme/shop",
        pathGlob: undefined,
        kind: "convention",
        category: undefined,
        text: "Amounts are in cents.",
        status: "pending",
        sourceRepo: "acme/shop",
        sourcePr: 7,
        sourceCommentId: 1,
        author: "dana",
        authorPermission: "read",
      },
      [{ type: "proposed", actor: "dana", actorPermission: "read", githubCommentId: 1 }],
    );
    learningId = learning.id;
    const artifacts = postgresArtifactStore(db);
    await artifacts.putText(
      FEEDBACK_REPORT_KEY,
      JSON.stringify({
        version: 1,
        generatedAt: new Date().toISOString(),
        windowDays: 30,
        threshold: 0.5,
        minSamples: 5,
        categories: [],
        declined: [],
      }),
    );
    await artifacts.putText("runs/r1/transcripts/claude.jsonl", "a transcript");
    await artifacts.putText(PLAN_KEY, '{"version":1}');

    dashboard = new pg.Pool({ connectionString: url({ name: role, password }), max: 4 });
    dashboard.on("error", onError);
    const dashboardDb = drizzle({ client: dashboard });
    deps = {
      store: drizzleDashboardStore(dashboardDb),
      learnings: drizzleLearningStore(dashboardDb),
      bootstraps: { store: drizzleBootstrapStore(dashboardDb), maxPrs: 200 },
      feedbackReport: viewFeedbackReport(dashboardDb),
      github: {} as DashboardDeps["github"],
      oauthClient: async () => undefined,
      signingKey: async () => Buffer.alloc(32, 1),
      origin: async () => ORIGIN,
      allowedOrgs: ["acme"],
      settings: postgresSettings(dashboardDb),
      now: () => new Date(),
      log: () => undefined,
    };
  }, 60_000);

  afterAll(async () => {
    await dashboard?.end();
    if (owner !== undefined) {
      await owner.query(`drop owned by ${role}`).catch(() => undefined);
      await owner.query(`drop role if exists ${role}`).catch(() => undefined);
      await owner.end();
    }
    const admin = new pg.Client({ connectionString: adminUrl });
    admin.on("error", onError);
    await admin.connect();
    try {
      await admin.query(`drop database if exists ${database} with (force)`);
      // Roles are cluster-wide: drop it here too, in case the owner pool couldn't.
      await admin.query(`drop role if exists ${role}`).catch(() => undefined);
    } finally {
      await admin.end();
    }
  });

  it("does all the dashboard does", async () => {
    // Signing in stores the session.
    await deps.store.createSession(sha256Hex(token), {
      login: "dev",
      orgs: ["acme"],
      repos: ["acme/shop"],
      writeRepos: ["acme/shop"],
      ownerOrgs: [],
      expiresAt: new Date(Date.now() + 3_600_000),
    });
    await deps.store.deleteExpired(new Date());

    const get = async (path: string, query?: Record<string, string>) => {
      const response = await handleDashboardRequest(deps, request("GET", path, query));
      expect(response.status, path).toBe(200);
      return JSON.parse(response.body) as Record<string, unknown>;
    };
    expect(await get("/api/me")).toMatchObject({ login: "dev" });
    expect(await get("/api/repos")).toMatchObject({
      repos: [{ repo: "acme/shop", openFindings: 1, blocking: 1 }],
    });
    const listed = await get("/api/findings", { repo: "acme/shop" });
    expect(listed).toMatchObject({
      findings: [{ title: "Off by one" }],
      pullRequests: [{ repo: "acme/shop", number: 7 }],
    });
    // Answering a finding (NIC-1140), through its function.
    const findingId = (listed.findings as { id: string }[])[0]?.id ?? "";
    const answered = await handleDashboardRequest(deps, {
      ...request("POST", `/api/findings/${findingId}/ack`),
      body: JSON.stringify({ outcome: "fixed" }),
    });
    expect(answered.status).toBe(200);
    const claims = await owner.query<{ fix_claimed_by: string; type: string }>(
      `select f.fix_claimed_by, e.type from findings f
         join finding_events e on e.finding_id = f.id where f.id = $1`,
      [findingId],
    );
    expect(claims.rows).toEqual([{ fix_claimed_by: "dev", type: "fix_claimed" }]);
    // Live (shadow off), the counts leave out unposted shadow findings (NIC-1141): that reads
    // review runs and finding events, as the dashboard's login.
    const live = drizzleDashboardStore(drizzle({ client: dashboard }), { live: true });
    expect(await live.repoSummaries(["acme/shop"])).toMatchObject([
      { repo: "acme/shop", openFindings: 1, blocking: 1 },
    ]);
    expect(await live.openFindings(["acme/shop"], 10)).toMatchObject([{ title: "Off by one" }]);
    expect(await get("/api/runs")).toMatchObject({ runs: [{ status: "succeeded" }] });
    expect(await get("/api/usage")).toMatchObject({
      providers: [{ providerId: "claude" }],
      cooldowns: [{ providerId: "codex" }],
      // The spend ledger (NIC-1079), read as the dashboard's login.
      spend: { repos: [] },
    });
    // Runtime settings (NIC-1408): read, set and removed as the dashboard's login, under the
    // advisory lock.
    const runtime = postgresSettings(drizzle({ client: dashboard }));
    expect(
      await runtime.change(
        "budgets.monthlyUsd",
        250,
        { login: "dev", source: "session" },
        () => undefined,
      ),
    ).toEqual({
      before: undefined,
    });
    expect(await get("/api/settings")).toMatchObject({
      settings: expect.arrayContaining([
        expect.objectContaining({ key: "budgets.monthlyUsd", value: 250, source: "database" }),
      ]) as unknown,
    });
    await runtime.change(
      "budgets.monthlyUsd",
      undefined,
      { login: "dev", source: "session" },
      () => undefined,
    );
    expect(await runtime.list()).toEqual([]);
    const recorded = await owner.query<{ changed_by: string; new_value: unknown }>(
      "select changed_by, new_value from setting_events order by created_at",
    );
    expect(recorded.rows).toEqual([
      { changed_by: "dev", new_value: 250 },
      { changed_by: "dev", new_value: null },
    ]);
    expect(await get("/api/learnings")).toMatchObject({ learnings: [{ id: learningId }] });
    // What was learned lately, and what wasn't followed (NIC-1081): `learning_events` read
    // through its column grant.
    expect(await get("/api/learnings/activity")).toMatchObject({
      days: 7,
      learned: [{ id: learningId }],
      notFollowed: [],
    });
    // The report, through its view.
    expect(await get("/api/acceptance")).toMatchObject({ report: { version: 1 } });
    // Asking for a bootstrap from review history (NIC-1080), and seeing it.
    const asked = await handleDashboardRequest(
      deps,
      request("POST", "/api/bootstraps", { repo: "acme/shop" }),
    );
    expect(asked.status).toBe(202);
    expect(await get("/api/bootstraps")).toMatchObject({
      bootstraps: [{ repo: "acme/shop", status: "requested", requestedBy: "dev" }],
      items: [],
    });

    // Approving goes through the policy, as the signed-in person.
    const approved = await handleDashboardRequest(
      deps,
      request("POST", `/api/learnings/${learningId}/approve`),
    );
    expect(approved.status).toBe(200);
    expect(JSON.parse(approved.body)).toMatchObject({
      outcome: "done",
      learning: { status: "active" },
    });
    const events = await owner.query<{ type: string; actor: string }>(
      "select type, actor from learning_events where learning_id = $1 order by seq",
      [learningId],
    );
    expect(events.rows).toEqual([
      { type: "proposed", actor: "dana" },
      { type: "approved", actor: "dev" },
    ]);
    const rejected = await handleDashboardRequest(
      deps,
      request("POST", `/api/learnings/${learningId}/reject`),
    );
    expect(JSON.parse(rejected.body)).toMatchObject({ learning: { status: "retired" } });

    // Signing out deletes the session.
    const out = await handleDashboardRequest(deps, request("POST", "/api/auth/logout"));
    expect(out.status).toBe(204);
    expect(await deps.store.session(sha256Hex(token), new Date())).toBeUndefined();
  }, 30_000);

  it("has the grants for every query the compose dashboard makes (NIC-2558)", async () => {
    // A pull request waiting for its author's credentials, and a closed one that isn't any more.
    const ownerDb = drizzle({ client: owner });
    await withTenant(ownerDb, DEFAULT_TENANT_ID, async (tx) => {
      for (const number of [8, 9]) {
        const [pr] = await tx
          .insert(pullRequests)
          .values({
            installationId: 1,
            repo: "acme/shop",
            number,
            author: "erin",
            authorId: 43,
            headSha: "e".repeat(40),
            baseSha: "b".repeat(40),
          })
          .returning({ id: pullRequests.id });
        if (pr === undefined) throw new Error("no pull request");
        await tx.insert(reviewRuns).values({
          pullRequestId: pr.id,
          headSha: "e".repeat(40),
          kind: "first",
          status: "turned_away",
          turnedAway: "credentials_required",
        });
        await tx.insert(pullRequestDispatches).values({
          repo: "acme/shop",
          number,
          lastEventAt: new Date(),
          ...(number === 9 ? { closedAt: new Date() } : {}),
        });
      }
    });

    // The stores the compose dashboard runs on, each call noted as `store.method`, and those
    // that failed, also when the caller carries on without the answer.
    const stores = composeStores(drizzle({ client: dashboard }));
    const called = new Set<string>();
    const failed: string[] = [];
    const noting = <T extends object>(name: string, store: T): T =>
      Object.fromEntries(
        Object.entries(store).map(([method, run]) => [
          method,
          async (...args: unknown[]) => {
            called.add(`${name}.${method}`);
            try {
              return await (run as (...args: unknown[]) => Promise<unknown>)(...args);
            } catch (error) {
              failed.push(`${name}.${method}: ${String((error as Error).cause ?? error)}`);
              throw error;
            }
          },
        ]),
      ) as T;
    const { feedbackReport, verifyPlan, storeFor, ...objects } = stores;
    const views = noting("views", { feedbackReport, verifyPlan });
    const noted: DashboardDeps = {
      ...deps,
      ...views,
      store: noting("store", stores.store),
      storeFor: (options) => noting("store", storeFor(options)),
      learnings: noting("learnings", stores.learnings),
      bootstraps: { store: noting("bootstraps", stores.bootstraps), maxPrs: 200 },
      waiting: noting("waiting", stores.waiting),
      contributors: {
        store: noting("contributors", stores.contributors),
        credentials: undefined,
        enabled: true,
      },
      settings: noting("settings", stores.settings),
    };

    await noted.store.createSession(sha256Hex(token), {
      login: "dev",
      userId: 42,
      orgs: ["acme"],
      repos: ["acme/shop"],
      writeRepos: ["acme/shop"],
      ownerOrgs: ["acme"],
      expiresAt: new Date(Date.now() + 3_600_000),
    });
    await noted.store.deleteExpired(new Date());
    const call = async (
      method: "GET" | "POST" | "PUT" | "DELETE",
      path: string,
      query?: Record<string, string>,
      body?: unknown,
    ) => {
      const response = await handleDashboardRequest(noted, {
        ...request(method, path, query),
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }).catch((error: unknown) => ({ status: 500, body: String(error) }));
      return { path, status: response.status, body: response.body };
    };

    const waiting = await call("GET", "/api/contributors/waiting");
    expect(failed).toEqual([]);
    expect(JSON.parse(waiting.body)).toMatchObject({
      available: true,
      pulls: [{ repo: "acme/shop", number: 8, author: "erin" }],
    });

    // What needs an id of its own to answer: two findings, and a bootstrap with a learning.
    const [fixedId, declinedId] = await withTenant(ownerDb, DEFAULT_TENANT_ID, async (tx) => {
      const [pr] = await tx.select({ id: pullRequests.id }).from(pullRequests).limit(1);
      const rows = await tx
        .insert(findings)
        .values(
          ["g1", "g2"].map((fingerprint) => ({
            pullRequestId: pr?.id ?? "",
            fingerprint,
            ruleCategory: "correctness",
            severity: "should_fix" as const,
            path: "src/g.ts",
            side: "RIGHT" as const,
            line: 3,
            title: fingerprint,
            body: "b",
            raisedAtSha: "a".repeat(40),
            status: "open" as const,
          })),
        )
        .returning({ id: findings.id });
      return rows.map((row) => row.id);
    });
    const bootstraps = drizzleBootstrapStore(ownerDb);
    const [asked] = await bootstraps.recent(["acme/shop"], 1);
    const proposed = await drizzleLearningStore(ownerDb).insert(
      {
        org: "acme",
        repo: "acme/shop",
        pathGlob: undefined,
        kind: "convention",
        category: undefined,
        text: "Dates are in UTC.",
        status: "pending",
        sourceRepo: "acme/shop",
        sourcePr: 7,
        sourceCommentId: 2,
        author: "dana",
        authorPermission: "write",
      },
      [{ type: "proposed", actor: "dana", actorPermission: "write", githubCommentId: 2 }],
    );
    await bootstraps.addItem(asked?.id ?? "", proposed.learning.id, []);
    // Over, so that another can be asked for.
    await bootstraps.fail(asked?.id ?? "", "stopped");

    // Every route that reads or writes the database, one that fails to be answered among them.
    const answers = [
      await call("GET", "/api/me"),
      await call("GET", "/api/repos"),
      await call("GET", "/api/findings"),
      await call("GET", "/api/findings", { repo: "acme/shop", pr: "7" }),
      await call("POST", `/api/findings/${fixedId}/ack`, {}, { outcome: "fixed" }),
      await call(
        "POST",
        `/api/findings/${declinedId}/ack`,
        {},
        { outcome: "declined", reason: "Meant." },
      ),
      await call("GET", "/api/runs"),
      await call("GET", "/api/usage"),
      await call("GET", "/api/usage/budget"),
      await call("GET", "/api/learnings"),
      await call("GET", "/api/learnings/activity"),
      await call("GET", "/api/acceptance"),
      await call("GET", "/api/bootstraps"),
      await call("POST", "/api/bootstraps", { repo: "acme/shop" }),
      await call("POST", `/api/bootstraps/${asked?.id}/approve`),
      await call("GET", "/api/contributors"),
      await call("GET", "/api/contributors/active"),
      await call("GET", "/api/settings"),
      await call("PUT", "/api/settings/budgets.monthlyUsd", {}, { value: 250 }),
      await call("DELETE", "/api/settings/budgets.monthlyUsd"),
    ];
    expect(answers.filter(({ status }) => status >= 400)).toEqual([]);
    // For `lgtmoose plan`, whose GitHub token this test has none of.
    expect(await views.verifyPlan(PLAN_KEY)).toBe('{"version":1}');
    await call("POST", "/api/auth/logout");
    expect(failed).toEqual([]);

    // Every method of the stores was called, but for the runner's own and those only a deployment
    // that stores people's credentials (`personProviders`) or has tenants (`usageHeadroom`) calls.
    // A new method fails here: add its route above, or list it if the compose dashboard has none.
    const all = Object.entries({ ...objects, views }).flatMap(([name, store]) =>
      Object.keys(store).map((method) => `${name}.${method}`),
    );
    expect(all.filter((method) => !called.has(method)).sort()).toEqual([
      "bootstraps.addItem",
      "bootstraps.fail",
      "bootstraps.failByExecution",
      "bootstraps.failStale",
      "bootstraps.finish",
      "bootstraps.progress",
      "bootstraps.requested",
      "bootstraps.start",
      "contributors.personProviders",
      "learnings.countPending",
      "learnings.events",
      "learnings.insert",
      "learnings.missingEmbeddings",
      "learnings.nearest",
      "learnings.patterned",
      "learnings.recordOutcome",
      "learnings.recordUse",
      "learnings.setEmbedding",
      "learnings.unusedSince",
      "store.usageHeadroom",
    ]);
  }, 30_000);

  it("answers findings only through the functions, and only allowed transitions (NIC-1140)", async () => {
    const queryWithTenant = async <T extends pg.QueryResultRow>(
      targetPool: pg.Pool,
      text: string,
      values: unknown[],
    ) => {
      const client = await targetPool.connect();
      try {
        await client.query("begin");
        await client.query("select set_config($1, $2, true)", [TENANT_SETTING, DEFAULT_TENANT_ID]);
        const result = await client.query<T>(text, values);
        await client.query("commit");
        return result;
      } catch (error) {
        await client.query("rollback").catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
    };
    const pull = await queryWithTenant<{ id: string }>(
      owner,
      "select id from pull_requests where repo = 'acme/shop' and number = 7",
      [],
    );
    const pullId = pull.rows[0]?.id ?? "";
    const seed = async (values: Record<string, string>) => {
      const row = await queryWithTenant<{ id: string }>(
        owner,
        `insert into findings (pull_request_id, fingerprint, rule_category, severity, path, line,
           side, title, body, raised_at_sha, source)
         values ($1, $2, $3, $4, $5, $6, $7, 't', 'b', $8, $9) returning id`,
        [
          pullId,
          `fp-${Math.random()}`,
          values.category ?? "style",
          values.severity ?? "nit",
          values.path ?? "src/b.ts",
          values.line ?? "4",
          values.side ?? "RIGHT",
          "a".repeat(40),
          values.source ?? "self",
        ],
      );
      return row.rows[0]?.id ?? "";
    };
    const claim = (id: string, login: string) =>
      queryWithTenant<{ at: Date | null }>(dashboard, "select lgtmoose_claim_fix($1, $2) as at", [
        id,
        login,
      ]);
    const decline = (id: string, login: string, reason: string, authorAllowed = false) =>
      queryWithTenant<{ done: boolean }>(
        dashboard,
        "select lgtmoose_decline_finding($1, $2, $3, $4) as done",
        [id, login, reason, authorAllowed],
      );

    const nit = await seed({});
    expect((await claim(nit, "erin")).rows[0]?.at).toBeInstanceOf(Date);
    // An old-side finding can take a claim too (NIC-1201); another reviewer's, or one on no line of
    // a file, can't.
    expect((await claim(await seed({ side: "LEFT" }), "erin")).rows[0]?.at).toBeInstanceOf(Date);
    expect((await claim(await seed({ source: "human" }), "erin")).rows[0]?.at).toBeNull();
    const wide = await seed({});
    await queryWithTenant(
      owner,
      "update findings set path = null, line = null, side = null where id = $1",
      [wide],
    );
    expect((await claim(wide, "erin")).rows[0]?.at).toBeNull();
    expect((await decline(nit, "erin", "intended")).rows[0]?.done).toBe(true);
    // The three-argument version stays callable for one release (NIC-1203), for old code.
    const old = await queryWithTenant<{ done: boolean }>(
      dashboard,
      "select lgtmoose_decline_finding($1, $2, $3) as done",
      [await seed({}), "erin", "intended"],
    );
    expect(old.rows[0]?.done).toBe(true);
    // Closed now: no more answers.
    expect((await decline(nit, "erin", "again")).rows[0]?.done).toBe(false);
    expect((await claim(nit, "erin")).rows[0]?.at).toBeNull();
    const events = await queryWithTenant<{
      type: string;
      actor_login: string;
      learn_pending: boolean;
    }>(
      owner,
      "select type, actor_login, learn_pending from finding_events where finding_id = $1 order by created_at",
      [nit],
    );
    expect(events.rows).toEqual([
      { type: "fix_claimed", actor_login: "erin", learn_pending: null },
      { type: "declined", actor_login: "erin", learn_pending: true },
    ]);
    // The PR's author (dev) can't decline a blocking or protected one, nor anyone without a reason.
    const blocking = await seed({ severity: "blocking" });
    await expect(decline(blocking, "dev", "fine")).rejects.toThrow(/author/);
    await expect(decline(await seed({ category: "money" }), "DEV", "fine")).rejects.toThrow(
      /author/,
    );
    await expect(decline(blocking, "erin", " ")).rejects.toThrow(/reason/);
    await expect(claim(blocking, "")).rejects.toThrow(/login/);
  });

  it("reads a head's verification plan through its view, and no other artifact (NIC-1284)", async () => {
    const read = viewVerifyPlan(drizzle({ client: dashboard }));
    expect(await read(PLAN_KEY)).toBe('{"version":1}');
    expect(await read("runs/r1/transcripts/claude.jsonl")).toBeUndefined();
    expect(await read(FEEDBACK_REPORT_KEY)).toBeUndefined();
  });

  it("is refused everything else", async () => {
    for (const statement of [
      // Other artifacts: transcripts, run data, credential leases.
      "select * from artifacts",
      "select key from artifacts",
      "insert into artifacts (key, body, etag) values ('k', 'x', 'e')",
      // The runner's tables.
      "select * from job_queue",
      "insert into job_queue (queue, group_id, dedupe_id, body) values ('jobs', 'g', 'd', '{}')",
      // Of the dispatcher's record, only whether a pull request is closed (NIC-2558).
      "select * from pull_request_dispatches",
      "select paused_by from pull_request_dispatches",
      "update pull_request_dispatches set closed_at = null",
      "select * from local_executions",
      "select * from local_runners",
      "select * from dispatched_executions",
      "select * from feedback",
      // Writes it doesn't make.
      "update learnings set text = 'something else'",
      "update learnings set status = 'active', author = 'mallory'",
      `insert into learnings (org, kind, text, status, author, author_permission) values ('acme', 'convention', 'x', 'active', 'm', 'write')`,
      "delete from learnings",
      // Only which learning, what happened and when: not who.
      "select actor from learning_events",
      // Finding events: whether a person answered, never who or what they wrote.
      "select actor_login from finding_events",
      "select actor, github_comment_id from finding_events",
      "update learning_events set actor = 'mallory'",
      "delete from learning_events",
      // An answer to a finding (NIC-1140) goes through its two functions only.
      "update findings set status = 'outdated'",
      "update findings set status = 'declined'",
      "update findings set fix_claimed_at = now()",
      "update findings set title = 'something else'",
      "delete from findings",
      "select * from finding_events",
      `insert into finding_events (finding_id, type, actor) values (gen_random_uuid(), 'fixed', 'self')`,
      "update finding_events set actor_login = 'mallory'",
      "delete from finding_events",
      "update review_runs set status = 'failed'",
      "update spend_ledger set settled = true",
      "delete from spend_ledger",
      "update review_runs set spend_cap = null",
      // A setting change's record (NIC-1408) is written, never read, changed or removed.
      "select * from setting_events",
      "update setting_events set changed_by = 'mallory'",
      "delete from setting_events",
      "update dashboard_sessions set login = 'mallory'",
      "update dashboard_sessions set repos = '[\"other/repo\"]'",
      // A bootstrap, once asked for, is the runner's.
      "update learning_bootstraps set status = 'done'",
      "delete from learning_bootstraps",
      "insert into learning_bootstrap_items (learning_id, bootstrap_id, sources) values (gen_random_uuid(), gen_random_uuid(), '[]')",
      "delete from learning_bootstrap_items",
      "create table mine (id int)",
      "create or replace view dashboard_feedback_report as select key as body from artifacts",
    ]) {
      await expect(dashboard.query(statement), statement).rejects.toThrow(
        /permission denied|must be owner/,
      );
    }
  }, 30_000);

  it("enforces per-request Postgres RLS cross-tenant isolation across tenant switching (NIC-1556)", async () => {
    const ownerDb = drizzle({ client: owner });
    const dashboardDb = drizzle({ client: dashboard });
    const TENANT_A = "aaaa1111-1111-4111-8111-111111111111";
    const TENANT_B = "bbbb2222-2222-4222-8222-222222222222";
    const TENANT_C = "cccc3333-3333-4333-8333-333333333333";

    await ownerDb.insert(tenants).values([
      {
        id: TENANT_A,
        githubInstallationId: 8101,
        login: "acme-a",
        accountType: "Organization",
        plan: "pro",
        status: "active",
      },
      {
        id: TENANT_B,
        githubInstallationId: 8102,
        login: "beta-b",
        accountType: "Organization",
        plan: "trial",
        status: "trial",
      },
    ]);

    for (const entry of [
      { tenantId: TENANT_A, install: 8101, repo: "acme-a/app", title: "Tenant A finding" },
      { tenantId: TENANT_B, install: 8102, repo: "beta-b/api", title: "Tenant B finding" },
    ]) {
      await withTenant(ownerDb, entry.tenantId, async (tx) => {
        const [pr] = await tx
          .insert(pullRequests)
          .values({
            tenantId: entry.tenantId,
            installationId: entry.install,
            repo: entry.repo,
            number: 1,
            author: "dev",
            headSha: "c".repeat(40),
            baseSha: "d".repeat(40),
          })
          .returning({ id: pullRequests.id });
        if (pr === undefined) throw new Error("missing PR");
        await tx.insert(findings).values({
          tenantId: entry.tenantId,
          pullRequestId: pr.id,
          fingerprint: `fp-${entry.tenantId}`,
          ruleCategory: "correctness",
          severity: "should_fix",
          path: "src/index.ts",
          side: "RIGHT",
          line: 1,
          title: entry.title,
          body: "Scoped by RLS.",
          raisedAtSha: "c".repeat(40),
        });
      });
    }

    const multiToken = "mt-session-token-1234567890";
    const sessionHash = sha256Hex(multiToken);
    const signingKey = Buffer.alloc(32, 1);
    const multiDeps: DashboardDeps = {
      ...deps,
      multiTenant: true,
      allowedOrgs: [],
      storeFor: ({ live, tenantId }) =>
        drizzleDashboardStore(dashboardDb, {
          live,
          ...(tenantId === undefined ? {} : { tenantId }),
        }),
      tenantDeps: (tenantId) => ({
        store: drizzleDashboardStore(dashboardDb, { tenantId }),
        learnings: drizzleLearningStore(dashboardDb, undefined, tenantId),
        bootstraps: { store: drizzleBootstrapStore(dashboardDb, undefined, tenantId), maxPrs: 200 },
        settings: postgresSettings(dashboardDb, tenantId),
      }),
    };

    await multiDeps.store.createSession(sessionHash, {
      login: "dev",
      orgs: ["acme-a", "beta-b"],
      repos: ["acme-a/app", "beta-b/api"],
      writeRepos: ["acme-a/app"],
      ownerOrgs: ["acme-a"],
      expiresAt: new Date(Date.now() + 3_600_000),
    });

    const tenantCookie = sign(signingKey, {
      s: sessionHash.slice(0, 16),
      a: TENANT_A,
      t: [
        { id: TENANT_A, l: "acme-a", r: "owner" },
        { id: TENANT_B, l: "beta-b", r: "member" },
      ],
    });

    // Request on TENANT_A sees strictly Tenant A findings via RLS.
    const resA = await handleDashboardRequest(multiDeps, {
      method: "GET",
      path: "/api/findings",
      query: {},
      headers: {},
      cookies: { [SESSION_COOKIE]: multiToken, [TENANT_COOKIE]: tenantCookie },
    });
    expect(resA.status).toBe(200);
    expect(
      (JSON.parse(resA.body) as { findings: { title: string }[] }).findings.map((f) => f.title),
    ).toEqual(["Tenant A finding"]);

    // Unauthorized switch to TENANT_C returns 403.
    const forbidden = await handleDashboardRequest(multiDeps, {
      method: "POST",
      path: "/api/tenant",
      query: {},
      headers: { origin: ORIGIN, "sec-fetch-site": "same-origin" },
      cookies: { [SESSION_COOKIE]: multiToken, [TENANT_COOKIE]: tenantCookie },
      body: JSON.stringify({ tenantId: TENANT_C }),
    });
    expect(forbidden.status).toBe(403);

    // Switch to TENANT_B and query findings: sees strictly Tenant B findings via RLS.
    const switched = await handleDashboardRequest(multiDeps, {
      method: "POST",
      path: "/api/tenant",
      query: {},
      headers: { origin: ORIGIN, "sec-fetch-site": "same-origin" },
      cookies: { [SESSION_COOKIE]: multiToken, [TENANT_COOKIE]: tenantCookie },
      body: JSON.stringify({ tenantId: TENANT_B }),
    });
    expect(switched.status).toBe(200);
    const nextCookieHeader = switched.cookies.find((c) => c.startsWith(`${TENANT_COOKIE}=`));
    const nextTenantCookie =
      nextCookieHeader?.slice(`${TENANT_COOKIE}=`.length).split(";")[0] ?? "";

    const resB = await handleDashboardRequest(multiDeps, {
      method: "GET",
      path: "/api/findings",
      query: {},
      headers: {},
      cookies: { [SESSION_COOKIE]: multiToken, [TENANT_COOKIE]: nextTenantCookie },
    });
    expect(resB.status).toBe(200);
    expect(
      (JSON.parse(resB.body) as { findings: { title: string }[] }).findings.map((f) => f.title),
    ).toEqual(["Tenant B finding"]);

    // Restricted dashboard role has direct tenant_byo_credentials grants on DEFAULT_TENANT_ID
    // (where readTenantPlan falls back to "self_hosted" without SELECT on tenants), and Cloud's
    // ownerDb role isolates BYO credentials per tenant under RLS (NIC-1564).
    const { drizzleByoDashboardService } = await import("../dashboard-byo.js");
    const secretMap = new Map<string, string>();
    const byoSecrets = {
      async store({ secretName, payload }: { secretName: string; payload: unknown }) {
        secretMap.set(secretName, JSON.stringify(payload));
        return { versionId: "v1" };
      },
      async read({ secretName }: { secretName: string }) {
        return { payload: JSON.parse(secretMap.get(secretName)!), versionId: "v1" };
      },
      async remove(secretName: string) {
        secretMap.delete(secretName);
      },
    };
    const defaultRoleSvc = drizzleByoDashboardService({
      db: dashboardDb as unknown as Parameters<typeof drizzleByoDashboardService>[0]["db"],
      tenantId: DEFAULT_TENANT_ID,
      secretStore: byoSecrets,
    });
    const roleCred = await defaultRoleSvc.upsert({
      kind: "anthropic_api_key",
      apiKey: "sk-ant-api03-rolegrant1234",
    });
    expect(roleCred.credential.fingerprint).toBe("sk-ant-...1234");
    expect((await defaultRoleSvc.setFallback(roleCred.credential.id, true))?.fallbackToPool).toBe(
      true,
    );
    expect(await defaultRoleSvc.remove(roleCred.credential.id)).toBe(true);

    // Non-default tenants fail closed to "trial" without SELECT on tenants, so Cloud API uses ownerDb.
    const rlsDeps: DashboardDeps = {
      ...multiDeps,
      tenantDeps: (tenantId) => ({
        store: drizzleDashboardStore(dashboardDb, { tenantId }),
        learnings: drizzleLearningStore(dashboardDb, undefined, tenantId),
        bootstraps: { store: drizzleBootstrapStore(dashboardDb, undefined, tenantId), maxPrs: 200 },
        settings: postgresSettings(dashboardDb, tenantId),
        byoCredentials: drizzleByoDashboardService({
          db: ownerDb as unknown as Parameters<typeof drizzleByoDashboardService>[0]["db"],
          tenantId,
          secretStore: byoSecrets,
        }),
      }),
    };
    const createdByo = await handleDashboardRequest(rlsDeps, {
      method: "POST",
      path: "/api/byo-credentials",
      query: {},
      headers: { origin: ORIGIN, "sec-fetch-site": "same-origin" },
      cookies: { [SESSION_COOKIE]: multiToken, [TENANT_COOKIE]: tenantCookie },
      body: JSON.stringify({
        kind: "anthropic_api_key",
        apiKey: "sk-ant-api03-rlsrole9876",
      }),
    });
    expect(createdByo.status).toBe(201);
    const credId = (JSON.parse(createdByo.body) as { credential: { id: string } }).credential.id;
    // Member on Tenant B gets 403 on BYO endpoints.
    const memberByo = await handleDashboardRequest(rlsDeps, {
      method: "GET",
      path: "/api/byo-credentials",
      query: {},
      headers: {},
      cookies: { [SESSION_COOKIE]: multiToken, [TENANT_COOKIE]: nextTenantCookie },
    });
    expect(memberByo.status).toBe(403);
    const deletedByo = await handleDashboardRequest(rlsDeps, {
      method: "DELETE",
      path: `/api/byo-credentials/${credId}`,
      query: {},
      headers: { origin: ORIGIN, "sec-fetch-site": "same-origin" },
      cookies: { [SESSION_COOKIE]: multiToken, [TENANT_COOKIE]: tenantCookie },
    });
    expect(deletedByo.status).toBe(200);
  });
});
