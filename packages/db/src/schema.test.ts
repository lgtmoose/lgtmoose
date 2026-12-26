import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import { and, cosineDistance, eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { APP_ROLE, ensureAppRole } from "./app-role.js";
import { ensureDashboardRole } from "./dashboard-role.js";
import { ensureGatewayRole } from "./gateway-role.js";
import { MIGRATIONS_FOLDER } from "./migrate.js";
import * as schema from "./schema.js";
import { withTenant } from "./tenant.js";

const {
  DEFAULT_TENANT_ID,
  artifacts,
  findings,
  jobQueue,
  learningBootstraps,
  learningSyncChecks,
  learnings,
  localExecutions,
  namedCheckDecisions,
  namedCheckOverrides,
  providerCooldowns,
  pullRequestDispatches,
  pullRequests,
  reviewRuns,
  settings,
  spendLedger,
  tenants,
  verifyRuns,
  EMBEDDING_DIMENSIONS,
} = schema;

const client = new PGlite({ extensions: { vector } });
const db = drizzle(client, { schema });

/** Drizzle wraps database errors; the Postgres message is on `cause`. */
async function expectDbError(query: PromiseLike<unknown>, pattern: RegExp) {
  const error = await Promise.resolve(query).then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(Error);
  expect(String((error as Error).cause ?? error)).toMatch(pattern);
}

/** A unit vector along one axis, so similarity ordering is easy to reason about. */
function axis(index: number): number[] {
  return Array.from({ length: EMBEDDING_DIMENSIONS }, (_, i) => (i === index ? 1 : 0));
}

// Starting PGlite (Postgres compiled to WebAssembly) and migrating takes a few seconds alone,
// and much longer while turbo runs every other package's tests and typechecks alongside it.
beforeAll(async () => {
  await migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });
}, 60_000);

afterAll(async () => {
  await client.close();
});

describe("migrations", () => {
  it("enable pgvector and create every table", async () => {
    const extensions = await client.query<{ extname: string }>("select extname from pg_extension");
    expect(extensions.rows.map((row) => row.extname)).toContain("vector");

    const tables = await client.query<{ tablename: string }>(
      "select tablename from pg_tables where schemaname = 'public' order by tablename",
    );
    expect(tables.rows.map((row) => row.tablename)).toEqual([
      "active_contributors",
      "artifacts",
      "dashboard_sessions",
      "dispatched_executions",
      "feedback",
      "files_reviewed",
      "finding_events",
      "findings",

      "job_queue",
      "learning_bootstrap_items",
      "learning_bootstraps",
      "learning_events",
      "learning_sync_checks",
      "learning_syncs",
      "learnings",

      "local_executions",
      "local_runners",
      "local_schedules",
      "named_check_decisions",
      "named_check_overrides",
      "pending_replies",
      "priority_review_queue",
      "provider_cooldowns",
      "provider_usage",
      "pull_request_dispatches",
      "pull_requests",
      "review_runs",
      "setting_events",
      "settings",
      "spend_ledger",
      "tenant_byo_credentials",
      "tenant_deletions",
      "tenant_exports",
      "tenant_members",
      "tenant_pool_allowances",
      "tenant_pool_sub_usage",
      "tenant_repositories",
      "tenant_ticket_credentials",
      "tenants",
      "verify_environment_events",
      "verify_runs",
    ]);
  });

  it("are safe to run again", async () => {
    await expect(migrate(db, { migrationsFolder: MIGRATIONS_FOLDER })).resolves.toBeUndefined();
  });
});

describe("schema", () => {
  it("seeds the default self-hosted tenant and defaults tenant_id across tenant-owned tables", async () => {
    const [defaultTenant] = await db
      .select()
      .from(tenants)
      .where(eq(tenants.id, DEFAULT_TENANT_ID));
    expect(defaultTenant).toMatchObject({
      id: DEFAULT_TENANT_ID,
      login: "default",
      accountType: "SelfHosted",
      plan: "self_hosted",
      status: "active",
      githubInstallationId: null,
      githubAccountId: null,
    });

    const columns = await client.query<{ table_name: string }>(
      `select table_name from information_schema.columns
       where table_schema = 'public' and column_name = 'tenant_id'
       order by table_name`,
    );
    expect(columns.rows.map((row) => row.table_name)).toEqual([
      "active_contributors",
      "artifacts",
      "dashboard_sessions",
      "dispatched_executions",
      "feedback",
      "files_reviewed",
      "finding_events",
      "findings",
      "job_queue",
      "learning_bootstrap_items",
      "learning_bootstraps",
      "learning_events",
      "learning_sync_checks",
      "learning_syncs",
      "learnings",
      "local_executions",
      "named_check_decisions",
      "named_check_overrides",
      "pending_replies",
      "priority_review_queue",
      "provider_cooldowns",
      "provider_usage",
      "pull_request_dispatches",
      "pull_requests",
      "review_runs",
      "setting_events",
      "settings",
      "spend_ledger",
      "tenant_byo_credentials",
      "tenant_deletions",
      "tenant_exports",
      "tenant_members",
      "tenant_pool_allowances",
      "tenant_pool_sub_usage",
      "tenant_repositories",
      "tenant_ticket_credentials",
      "verify_environment_events",
      "verify_runs",
    ]);

    const [setting] = await db
      .insert(settings)
      .values({ key: "shadow", value: false, updatedBy: "admin" })
      .returning();
    expect(setting?.tenantId).toBe(DEFAULT_TENANT_ID);

    const [artifact] = await db
      .insert(artifacts)
      .values({ key: "default/key", body: Buffer.from("ok"), etag: '"e1"' })
      .returning();
    expect(artifact?.tenantId).toBe(DEFAULT_TENANT_ID);

    const [cooldown] = await db
      .insert(providerCooldowns)
      .values({
        providerId: "claude",
        until: new Date("2030-01-01T00:00:00Z"),
        reason: "rate_limit",
      })
      .returning();
    expect(cooldown?.tenantId).toBe(DEFAULT_TENANT_ID);

    const [ledger] = await db
      .insert(spendLedger)
      .values({
        runId: "10000000-0000-4000-8000-000000000001",
        repo: "acme/default",
        prNumber: 1,
        month: "2026-12",
        day: "2026-12-11",
        costUsd: "1.2500",
        batches: 1,
      })
      .returning();
    expect(ledger?.tenantId).toBe(DEFAULT_TENANT_ID);
  });

  it("allows two tenants to coexist with identical natural keys and enforces tenant constraints", async () => {
    const [tenantA] = await db
      .insert(tenants)
      .values({
        githubInstallationId: 1001,
        githubAccountId: 2001,
        login: "acme",
        accountType: "Organization",
        plan: "pro",
        status: "active",
      })
      .returning();
    const [tenantB] = await db
      .insert(tenants)
      .values({
        githubInstallationId: 1002,
        githubAccountId: 2002,
        login: "beta",
        accountType: "Organization",
        plan: "trial",
        status: "trial",
      })
      .returning();
    // Multiple tenants without a GitHub installation ID are allowed; duplicate non-null IDs fail.
    await db.insert(tenants).values([
      { login: "no-inst-1", accountType: "Organization" },
      { login: "no-inst-2", accountType: "User" },
    ]);
    await expectDbError(
      db.insert(tenants).values({
        githubInstallationId: 1001,
        login: "dup-inst",
        accountType: "Organization",
      }),
      /tenants_github_installation_id_key/,
    );
    if (!tenantA || !tenantB) throw new Error("tenant insert failed");

    await db.insert(settings).values([
      { tenantId: tenantA.id, key: "budgets.monthlyUsd", value: 100, updatedBy: "alice" },
      { tenantId: tenantB.id, key: "budgets.monthlyUsd", value: 200, updatedBy: "bob" },
    ]);
    await db.insert(artifacts).values([
      { tenantId: tenantA.id, key: "shared/key", body: Buffer.from("a"), etag: '"a"' },
      { tenantId: tenantB.id, key: "shared/key", body: Buffer.from("b"), etag: '"b"' },
    ]);
    await db.insert(providerCooldowns).values([
      {
        tenantId: tenantA.id,
        providerId: "codex",
        until: new Date("2030-01-01T00:00:00Z"),
        reason: "rate_limit",
      },
      {
        tenantId: tenantB.id,
        providerId: "codex",
        until: new Date("2030-01-01T00:00:00Z"),
        reason: "auth",
      },
    ]);
    await db.insert(learningSyncChecks).values([
      {
        tenantId: tenantA.id,
        repo: "shared/repo",
        checkedAt: new Date("2026-12-11T00:00:00Z"),
        syncEnabled: true,
      },
      {
        tenantId: tenantB.id,
        repo: "shared/repo",
        checkedAt: new Date("2026-12-11T00:00:00Z"),
        syncEnabled: false,
      },
    ]);
    await db.insert(pullRequestDispatches).values([
      { tenantId: tenantA.id, repo: "shared/repo", number: 42, lastEventAt: new Date() },
      { tenantId: tenantB.id, repo: "shared/repo", number: 42, lastEventAt: new Date() },
    ]);
    await db.insert(pullRequests).values([
      {
        tenantId: tenantA.id,
        installationId: 1001,
        repo: "shared/repo",
        number: 42,
        author: "alice",
        headSha: "aaa",
        baseSha: "bbb",
      },
      {
        tenantId: tenantB.id,
        installationId: 1002,
        repo: "shared/repo",
        number: 42,
        author: "bob",
        headSha: "ccc",
        baseSha: "ddd",
      },
    ]);
    await db.insert(namedCheckOverrides).values([
      {
        tenantId: tenantA.id,
        repo: "shared/repo",
        prNumber: 42,
        name: "migrations",
        instruction: "check",
        mode: "error",
        login: "alice",
      },
      {
        tenantId: tenantB.id,
        repo: "shared/repo",
        prNumber: 42,
        name: "migrations",
        instruction: "check",
        mode: "warning",
        login: "bob",
      },
    ]);
    await db.insert(namedCheckDecisions).values([
      {
        tenantId: tenantA.id,
        repo: "shared/repo",
        prNumber: 42,
        headSha: "aaa",
        base: "main",
        name: "migrations",
        instruction: "check",
        mode: "error",
        result: "pass",
        overridden: false,
      },
      {
        tenantId: tenantB.id,
        repo: "shared/repo",
        prNumber: 42,
        headSha: "ccc",
        base: "main",
        name: "migrations",
        instruction: "check",
        mode: "warning",
        result: "fail",
        overridden: true,
      },
    ]);
    await db.insert(jobQueue).values([
      { tenantId: tenantA.id, queue: "jobs", groupId: "g", dedupeId: "d1", body: "{}" },
      { tenantId: tenantB.id, queue: "jobs", groupId: "g", dedupeId: "d1", body: "{}" },
    ]);
    await db.insert(localExecutions).values([
      {
        arn: "local:execution:a:run1",
        tenantId: tenantA.id,
        name: "run1",
        input: {},
        status: "RUNNING",
      },
      {
        arn: "local:execution:b:run1",
        tenantId: tenantB.id,
        name: "run1",
        input: {},
        status: "RUNNING",
      },
    ]);
    await db.insert(learningBootstraps).values([
      {
        tenantId: tenantA.id,
        repo: "shared/repo",
        requestedBy: "alice",
        maxPrs: 10,
        maxCostUsd: "5.0000",
      },
      {
        tenantId: tenantB.id,
        repo: "shared/repo",
        requestedBy: "bob",
        maxPrs: 10,
        maxCostUsd: "5.0000",
      },
    ]);
    await db.insert(verifyRuns).values([
      {
        tenantId: tenantA.id,
        repo: "shared/repo",
        prNumber: 42,
        headSha: "aaa",
        baseRef: "main",
        configSha: "bbb",
        requestedBy: "alice",
        requestKey: "req-1",
        environment: "staging",
        setup: {},
        blocking: true,
        status: "queued",
      },
      {
        tenantId: tenantB.id,
        repo: "shared/repo",
        prNumber: 42,
        headSha: "ccc",
        baseRef: "main",
        configSha: "ddd",
        requestedBy: "bob",
        requestKey: "req-1",
        environment: "staging",
        setup: {},
        blocking: false,
        status: "queued",
      },
    ]);

    expect(
      await db.select().from(settings).where(eq(settings.key, "budgets.monthlyUsd")),
    ).toHaveLength(2);
    expect(
      await db.select().from(pullRequests).where(eq(pullRequests.repo, "shared/repo")),
    ).toHaveLength(2);
  });

  it("keeps one row per pull request and one finding per fingerprint", async () => {
    const [pr] = await db
      .insert(pullRequests)
      .values({
        installationId: 1,
        repo: "lgtmoose/lgtmoose",
        number: 7,
        author: "someone",
        headSha: "abc",
        baseSha: "def",
      })
      .returning();
    if (!pr) throw new Error("insert failed");

    await expectDbError(
      db.insert(pullRequests).values({ ...pr, id: undefined }),
      /pull_requests_repo_number_key/,
    );

    const [run] = await db
      .insert(reviewRuns)
      .values({ pullRequestId: pr.id, headSha: "abc", kind: "first" })
      .returning();
    const finding = {
      pullRequestId: pr.id,
      runId: run?.id,
      fingerprint: "fp-1",
      ruleCategory: "authz",
      severity: "blocking" as const,
      path: "src/routes.ts",
      line: 12,
      side: "RIGHT" as const,
      title: "Route has no auth check",
      body: "…",
      raisedAtSha: "abc",
    };
    await db.insert(findings).values(finding);
    await expectDbError(
      db.insert(findings).values(finding),
      /findings_pull_request_fingerprint_key/,
    );

    const open = await db
      .select()
      .from(findings)
      .where(and(eq(findings.pullRequestId, pr.id), eq(findings.status, "open")));
    expect(open).toHaveLength(1);
    expect(open[0]?.source).toBe("self");
  });

  it("keeps one verify run per request and app, and defaults the app to the single one (NIC-1873)", async () => {
    const run = {
      repo: "lgtmoose/apps",
      prNumber: 9,
      headSha: "abc",
      baseRef: "main",
      configSha: "def",
      requestedBy: "someone",
      requestKey: "req-apps",
      environment: "staging",
      setup: {},
      blocking: false,
      status: "queued" as const,
    };
    const [single] = await db.insert(verifyRuns).values(run).returning();
    expect(single?.app).toBe("");
    await expectDbError(db.insert(verifyRuns).values(run), /verify_runs_request_idx/);
    await db.insert(verifyRuns).values([
      { ...run, app: "web" },
      { ...run, app: "api" },
    ]);
    await expectDbError(
      db.insert(verifyRuns).values({ ...run, app: "web" }),
      /verify_runs_request_idx/,
    );
    const apps = await db
      .select({ app: verifyRuns.app })
      .from(verifyRuns)
      .where(eq(verifyRuns.requestKey, "req-apps"));
    expect(apps.map((row) => row.app).sort()).toEqual(["", "api", "web"]);
  });

  it("stores GitHub comment IDs above 2^31", async () => {
    const [pr] = await db
      .insert(pullRequests)
      .values({
        installationId: 1,
        repo: "lgtmoose/big-ids",
        number: 1,
        author: "someone",
        headSha: "abc",
        baseSha: "def",
        summaryCommentId: 2_512_345_678,
      })
      .returning();
    expect(pr?.summaryCommentId).toBe(2_512_345_678);

    const [finding] = await db
      .insert(findings)
      .values({
        pullRequestId: pr?.id as string,
        fingerprint: "fp-big",
        ruleCategory: "correctness",
        severity: "nit",
        title: "t",
        body: "b",
        raisedAtSha: "abc",
        githubCommentId: 3_000_000_001,
      })
      .returning();
    expect(finding?.githubCommentId).toBe(3_000_000_001);
  });

  it("ranks learnings by embedding similarity", async () => {
    const base = {
      org: "lgtmoose",
      repo: "lgtmoose/lgtmoose",
      kind: "convention" as const,
      status: "active" as const,
      author: "someone",
      authorPermission: "write",
    };
    await db.insert(learnings).values([
      { ...base, text: "about auth", embedding: axis(0) },
      { ...base, text: "about payments", embedding: axis(1) },
    ]);

    const query = axis(1);
    const ranked = await db
      .select({ text: learnings.text, distance: cosineDistance(learnings.embedding, query) })
      .from(learnings)
      .orderBy(cosineDistance(learnings.embedding, query))
      .limit(2);
    expect(ranked.map((row) => row.text)).toEqual(["about payments", "about auth"]);
  });

  it("has no vector index on learnings: the lookup ranks its rows exactly (NIC-2409)", async () => {
    const { rows } = await client.query<{ indexname: string }>(
      "select indexname from pg_indexes where tablename = 'learnings' order by indexname",
    );
    expect(rows.map((row) => row.indexname)).toEqual([
      "learnings_pkey",
      "learnings_scope_idx",
      "learnings_source_comment_key",
    ]);
  });

  it("rejects embeddings of the wrong size", async () => {
    await expectDbError(
      db.execute(
        sql`insert into learnings (org, kind, text, author, author_permission, embedding)
            values ('o', 'convention', 't', 'a', 'write', '[1,2,3]')`,
      ),
      /expected 1024 dimensions/,
    );
  });

  it("enables and forces tenant_isolation RLS across all 38 tenant-owned tables only", async () => {
    const rlsTables = await client.query<{
      relname: string;
      relrowsecurity: boolean;
      relforcerowsecurity: boolean;
    }>(
      `select c.relname, c.relrowsecurity, c.relforcerowsecurity
       from pg_class c
       join pg_namespace n on n.oid = c.relnamespace
       where n.nspname = 'public' and c.relkind = 'r'
       order by c.relname`,
    );
    const enabled = rlsTables.rows
      .filter((row) => row.relrowsecurity && row.relforcerowsecurity)
      .map((row) => row.relname);
    expect(enabled).toEqual([
      "active_contributors",
      "artifacts",
      "dashboard_sessions",
      "dispatched_executions",
      "feedback",
      "files_reviewed",
      "finding_events",
      "findings",
      "job_queue",
      "learning_bootstrap_items",
      "learning_bootstraps",
      "learning_events",
      "learning_sync_checks",
      "learning_syncs",
      "learnings",
      "local_executions",
      "named_check_decisions",
      "named_check_overrides",
      "pending_replies",
      "priority_review_queue",
      "provider_cooldowns",
      "provider_usage",
      "pull_request_dispatches",
      "pull_requests",
      "review_runs",
      "setting_events",
      "settings",
      "spend_ledger",
      "tenant_byo_credentials",
      "tenant_deletions",
      "tenant_exports",
      "tenant_members",
      "tenant_pool_allowances",
      "tenant_pool_sub_usage",
      "tenant_repositories",
      "tenant_ticket_credentials",
      "verify_environment_events",
      "verify_runs",
    ]);

    const disabled = rlsTables.rows
      .filter((row) => !row.relrowsecurity && !row.relforcerowsecurity)
      .map((row) => row.relname);
    expect(disabled).toEqual(["local_runners", "local_schedules", "tenants"]);

    const policies = await client.query<{ tablename: string; policyname: string }>(
      `select tablename, policyname from pg_policies where schemaname = 'public' order by tablename`,
    );
    expect(policies.rows).toHaveLength(38);
    expect(policies.rows.every((row) => row.policyname === "tenant_isolation")).toBe(true);

    const unset = await client.query<{ id: string | null }>(
      `select lgtmoose_current_tenant_id() as id`,
    );
    expect(unset.rows[0]?.id).toBeNull();

    const active = await withTenant(db, DEFAULT_TENANT_ID, async (tx) => {
      const res = (await tx.execute(sql`select lgtmoose_current_tenant_id() as id`)) as unknown as {
        rows: { id: string | null }[];
      };
      return res.rows[0]?.id ?? null;
    });
    expect(active).toBe(DEFAULT_TENANT_ID);
  });

  it("finds a commit's executions, stopped ones too, by index under RLS (NIC-2097)", async () => {
    await client.transaction(async (tx) => {
      // The test's own login is a superuser, which RLS doesn't apply to.
      await tx.exec(`create role head_reader nosuperuser nobypassrls;
        grant select on dispatched_executions to head_reader;
        select set_config('app.tenant_id', '${DEFAULT_TENANT_ID}', true);
        set local enable_seqscan = off;
        set local role head_reader;`);
      const plan = await tx.query<{ "QUERY PLAN": string }>(
        `explain select execution_arn from dispatched_executions
         where tenant_id = '${DEFAULT_TENANT_ID}' and repo = 'acme/app' and head_sha = 'aaa' limit 1`,
      );
      const lines = plan.rows.map((row) => row["QUERY PLAN"]).join("\n");
      expect(lines).toContain("dispatched_executions_head_idx");
      expect(lines).toMatch(/Index Cond: .*tenant_id = .*repo = .*head_sha = /);
      await tx.rollback();
    });
  });

  it("finds an execution's run by index under RLS (NIC-2100)", async () => {
    await client.transaction(async (tx) => {
      // The test's own login is a superuser, which RLS doesn't apply to.
      await tx.exec(`create role run_reader nosuperuser nobypassrls;
        grant select on review_runs to run_reader;
        select set_config('app.tenant_id', '${DEFAULT_TENANT_ID}', true);
        set local enable_seqscan = off;
        set local role run_reader;`);
      const plan = await tx.query<{ "QUERY PLAN": string }>(
        `explain select id from review_runs
         where tenant_id = '${DEFAULT_TENANT_ID}' and execution_arn = 'arn:a' limit 1`,
      );
      const lines = plan.rows.map((row) => row["QUERY PLAN"]).join("\n");
      expect(lines).toContain("review_runs_execution_idx");
      expect(lines).toMatch(/Index Cond: .*tenant_id = .*execution_arn = /);
      await tx.rollback();
    });
  });

  it("enforces NOSUPERUSER and NOBYPASSRLS across role helpers", async () => {
    const queries: string[] = [];
    let rowCount = 0;
    const fakeClient = {
      async query(text: string) {
        queries.push(text);
        return { rowCount, rows: [] };
      },
    } as unknown as Parameters<typeof ensureAppRole>[0];
    await expect(ensureAppRole(fakeClient, "short")).rejects.toThrow(/16\+ characters/);
    await ensureAppRole(fakeClient, "very-strong-app-password-123");
    await ensureDashboardRole(fakeClient, "very-strong-dash-password-123", {
      reportKey: "feedback/report.json",
    });
    await ensureGatewayRole(fakeClient, "very-strong-gw-password-123");

    rowCount = 1;
    await ensureAppRole(fakeClient, "very-strong-app-password-123");
    await ensureDashboardRole(fakeClient, "very-strong-dash-password-123", {
      reportKey: "feedback/report.json",
    });
    await ensureGatewayRole(fakeClient, "very-strong-gw-password-123");

    const roleStatements = queries.filter(
      (q) => q.startsWith("create role ") || q.startsWith("alter role "),
    );
    expect(roleStatements).toHaveLength(6);
    for (const stmt of roleStatements) {
      expect(stmt).toContain("nosuperuser");
      expect(stmt).toContain("nocreatedb");
      expect(stmt).toContain("nocreaterole");
      expect(stmt).toContain("nobypassrls");
    }
    expect(queries.some((q) => q.includes(`create role "${APP_ROLE}"`))).toBe(true);

    const sql0050 = readFileSync(
      join(MIGRATIONS_FOLDER, "0050_rls-and-security-definer.sql"),
      "utf8",
    );
    expect(sql0050).not.toMatch(/\bbypassrls\b/i);
    expect(sql0050).toContain("FORCE ROW LEVEL SECURITY");
  });
});
