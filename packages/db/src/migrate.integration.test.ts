import { randomBytes } from "node:crypto";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MIGRATIONS_FOLDER, runMigrations } from "./migrate.js";
import { DEFAULT_TENANT_ID } from "./schema.js";

/**
 * Runs the real migration runner (node-postgres, as the migration Lambda does) against a real
 * Postgres with pgvector. Set LGTMOOSE_TEST_DATABASE_URL to an admin connection, for example
 * postgres://postgres:postgres@localhost:5432/postgres. Runs as `test:integration`, not with the
 * unit tests. CI's integration job always sets it, and fails if it's missing rather than skipping.
 */
const adminUrl = process.env.LGTMOOSE_TEST_DATABASE_URL;
if (adminUrl === undefined && process.env.CI === "true") {
  throw new Error("LGTMOOSE_TEST_DATABASE_URL must be set in CI");
}

describe.skipIf(adminUrl === undefined)("runMigrations on Postgres", () => {
  const database = `lgtmoose_test_${randomBytes(4).toString("hex")}`;
  const upgradeDatabase = `lgtmoose_upgrade_${randomBytes(4).toString("hex")}`;
  let url = "";
  let upgradeUrl = "";

  async function query<T extends pg.QueryResultRow>(
    sql: string,
    connectionString = url,
  ): Promise<T[]> {
    const client = new pg.Client({ connectionString });
    await client.connect();
    try {
      return (await client.query<T>(sql)).rows;
    } finally {
      await client.end();
    }
  }

  beforeAll(async () => {
    const admin = new pg.Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(`create database ${database}`);
    await admin.query(`create database ${upgradeDatabase}`);
    await admin.end();
    const parsed = new URL(adminUrl ?? "");
    parsed.pathname = `/${database}`;
    url = parsed.toString();
    parsed.pathname = `/${upgradeDatabase}`;
    upgradeUrl = parsed.toString();
  });

  afterAll(async () => {
    const admin = new pg.Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(`drop database if exists ${database} with (force)`);
    await admin.query(`drop database if exists ${upgradeDatabase} with (force)`);
    await admin.end();
  });

  it("enables pgvector and creates every table", async () => {
    await runMigrations({ connectionString: url, migrationsFolder: MIGRATIONS_FOLDER });
    const extensions = await query<{ extname: string }>("select extname from pg_extension");
    expect(extensions.map((row) => row.extname)).toContain("vector");
    const tables = await query<{ tablename: string }>(
      "select tablename from pg_tables where schemaname = 'public' order by tablename",
    );
    expect(tables.map((row) => row.tablename)).toEqual([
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
    const indexes = await query<{ indexdef: string }>(
      "select indexdef from pg_indexes where indexname = 'learnings_embedding_idx'",
    );
    expect(indexes[0]?.indexdef).toContain("USING hnsw");
    const reviewUnitsCols = await query<{
      column_name: string;
      data_type: string;
      numeric_precision: number;
      numeric_scale: number;
      is_nullable: string;
      column_default: string;
    }>(
      `select column_name, data_type, numeric_precision, numeric_scale, is_nullable, column_default
       from information_schema.columns
       where table_schema = 'public' and table_name = 'provider_usage' and column_name = 'review_units'`,
    );
    expect(reviewUnitsCols).toEqual([
      {
        column_name: "review_units",
        data_type: "numeric",
        numeric_precision: 12,
        numeric_scale: 4,
        is_nullable: "NO",
        column_default: "0",
      },
    ]);
  });

  it("is safe to run again", async () => {
    await expect(
      runMigrations({ connectionString: url, migrationsFolder: MIGRATIONS_FOLDER }),
    ).resolves.toBeUndefined();
    const applied = await query<{ count: string }>(
      "select count(*) from drizzle.__drizzle_migrations",
    );
    expect(Number(applied[0]?.count)).toBeGreaterThan(0);
  });

  it("upgrades a populated pre-0049 database and backfills every tenant_id to DEFAULT_TENANT_ID", async () => {
    const pre0049Dir = mkdtempSync(join(tmpdir(), "lgtmoose-pre0049-"));
    try {
      cpSync(MIGRATIONS_FOLDER, pre0049Dir, { recursive: true });
      const journalPath = join(pre0049Dir, "meta", "_journal.json");
      const journal = JSON.parse(readFileSync(journalPath, "utf8")) as {
        entries: {
          idx: number;
          version: string;
          when: number;
          tag: string;
          breakpoints: boolean;
        }[];
      };
      journal.entries = journal.entries.filter((entry) => Number(entry.tag.slice(0, 4)) <= 48);
      writeFileSync(journalPath, JSON.stringify(journal, null, 2));

      await runMigrations({ connectionString: upgradeUrl, migrationsFolder: pre0049Dir });

      // Seed pre-0049 rows across PK-altered, FK-referenced, and host-level tables.
      const client = new pg.Client({ connectionString: upgradeUrl });
      await client.connect();
      let prId = "";
      let runId = "";
      let findingId = "";
      try {
        const pr = await client.query<{ id: string }>(
          `insert into pull_requests (installation_id, repo, number, author, head_sha, base_sha)
           values (101, 'acme/app', 12, 'dana', 'aaa', 'bbb') returning id`,
        );
        prId = pr.rows[0]?.id ?? "";

        const run = await client.query<{ id: string }>(
          `insert into review_runs (pull_request_id, head_sha, kind, status)
           values ($1, 'aaa', 'first', 'succeeded') returning id`,
          [prId],
        );
        runId = run.rows[0]?.id ?? "";

        const finding = await client.query<{ id: string }>(
          `insert into findings (pull_request_id, run_id, fingerprint, rule_category, severity, title, body, raised_at_sha)
           values ($1, $2, 'fp-upgrade', 'correctness', 'blocking', 'Bug', 'Fix it', 'aaa') returning id`,
          [prId, runId],
        );
        findingId = finding.rows[0]?.id ?? "";

        await client.query(
          `insert into finding_events (finding_id, type, actor, sha)
           values ($1, 'raised', 'self', 'aaa')`,
          [findingId],
        );
        await client.query(
          `insert into settings (key, value, updated_by)
           values ('shadow', 'false'::jsonb, 'dana')`,
        );
        await client.query(
          `insert into setting_events (key, old_value, new_value, changed_by, source)
           values ('shadow', null, 'false'::jsonb, 'dana', 'session')`,
        );
        await client.query(
          `insert into spend_ledger (run_id, repo, pr_number, month, day, cost_usd, batches)
           values ($1, 'acme/app', 12, '2026-12', '2026-12-11', 1.5000, 2)`,
          [runId],
        );
        await client.query(
          `insert into artifacts (key, body, etag)
           values ('runs/1/summary.json', E'\\\\x7b7d', '"etag-1"')`,
        );
        await client.query(
          `insert into provider_cooldowns (provider_id, until, reason)
           values ('claude', '2030-01-01T00:00:00Z', 'rate_limit')`,
        );
        await client.query(
          `insert into pull_request_dispatches (repo, number, last_event_at)
           values ('acme/app', 12, '2026-12-11T00:00:00Z')`,
        );
        await client.query(
          `insert into learning_sync_checks (repo, checked_at, sync_enabled)
           values ('acme/app', '2026-12-11T00:00:00Z', true)`,
        );
        await client.query(
          `insert into job_queue (queue, group_id, dedupe_id, body)
           values ('jobs', 'acme/app#12', 'deliv-1', '{}')`,
        );
        await client.query(`insert into local_runners (id, host) values ('runner-1', 'host-1')`);
        await client.query(
          `insert into local_schedules (name, last_run_at) values ('reconcile', '2026-12-11T00:00:00Z')`,
        );
      } finally {
        await client.end();
      }

      // Now apply 0049 against the populated pre-0049 database.
      await runMigrations({ connectionString: upgradeUrl, migrationsFolder: MIGRATIONS_FOLDER });

      const [defaultTenant] = await query<{
        id: string;
        login: string;
        account_type: string;
        plan: string;
        status: string;
      }>(
        `select id, login, account_type, plan, status from tenants where id = '${DEFAULT_TENANT_ID}'`,
        upgradeUrl,
      );
      expect(defaultTenant).toEqual({
        id: DEFAULT_TENANT_ID,
        login: "default",
        account_type: "SelfHosted",
        plan: "self_hosted",
        status: "active",
      });

      for (const table of [
        "pull_requests",
        "review_runs",
        "findings",
        "finding_events",
        "settings",
        "setting_events",
        "spend_ledger",
        "artifacts",
        "provider_cooldowns",
        "pull_request_dispatches",
        "learning_sync_checks",
        "job_queue",
      ]) {
        const rows = await query<{ tenant_id: string }>(
          `select tenant_id from ${table}`,
          upgradeUrl,
        );
        expect(rows, table).toEqual([{ tenant_id: DEFAULT_TENANT_ID }]);
      }

      // Host-level tables keep their rows without a tenant_id column.
      const runnerCols = await query<{ column_name: string }>(
        `select column_name from information_schema.columns
         where table_schema = 'public' and table_name in ('local_runners', 'local_schedules') and column_name = 'tenant_id'`,
        upgradeUrl,
      );
      expect(runnerCols).toEqual([]);
      expect(await query(`select id from local_runners`, upgradeUrl)).toEqual([{ id: "runner-1" }]);
      expect(await query(`select name from local_schedules`, upgradeUrl)).toEqual([
        { name: "reconcile" },
      ]);

      // Verify a second tenant can insert rows with identical natural keys after upgrade.
      const secondTenant = await query<{ id: string }>(
        `insert into tenants (github_installation_id, login, account_type, plan, status)
         values (999, 'other-org', 'Organization', 'pro', 'active') returning id`,
        upgradeUrl,
      );
      const otherId = secondTenant[0]?.id;
      expect(otherId).toBeDefined();
      await query(
        `insert into settings (tenant_id, key, value, updated_by)
         values ('${otherId}', 'shadow', 'true'::jsonb, 'other')`,
        upgradeUrl,
      );
      await query(
        `insert into artifacts (tenant_id, key, body, etag)
         values ('${otherId}', 'runs/1/summary.json', E'\\\\x7b7d', '"etag-2"')`,
        upgradeUrl,
      );
      await query(
        `insert into provider_cooldowns (tenant_id, provider_id, until, reason)
         values ('${otherId}', 'claude', '2030-01-01T00:00:00Z', 'auth')`,
        upgradeUrl,
      );
      await query(
        `insert into pull_request_dispatches (tenant_id, repo, number, last_event_at)
         values ('${otherId}', 'acme/app', 12, '2026-12-11T00:00:00Z')`,
        upgradeUrl,
      );
      await query(
        `insert into learning_sync_checks (tenant_id, repo, checked_at, sync_enabled)
         values ('${otherId}', 'acme/app', '2026-12-11T00:00:00Z', false)`,
        upgradeUrl,
      );
      await query(
        `insert into pull_requests (tenant_id, installation_id, repo, number, author, head_sha, base_sha)
         values ('${otherId}', 999, 'acme/app', 12, 'dana', 'aaa', 'bbb')`,
        upgradeUrl,
      );
      expect(await query(`select tenant_id from settings`, upgradeUrl)).toHaveLength(2);
    } finally {
      rmSync(pre0049Dir, { recursive: true, force: true });
    }
  });

  it("gives verify runs recorded before 0065 the single app, and keys a request by app (NIC-1873)", async () => {
    const database065 = `lgtmoose_pre0065_${randomBytes(4).toString("hex")}`;
    const admin = new pg.Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(`create database ${database065}`);
    await admin.end();
    const parsed = new URL(adminUrl ?? "");
    parsed.pathname = `/${database065}`;
    const pre0065Url = parsed.toString();
    const pre0065Dir = mkdtempSync(join(tmpdir(), "lgtmoose-pre0065-"));
    try {
      cpSync(MIGRATIONS_FOLDER, pre0065Dir, { recursive: true });
      const journalPath = join(pre0065Dir, "meta", "_journal.json");
      const journal = JSON.parse(readFileSync(journalPath, "utf8")) as {
        entries: { tag: string }[];
      };
      journal.entries = journal.entries.filter((entry) => Number(entry.tag.slice(0, 4)) < 65);
      writeFileSync(journalPath, JSON.stringify(journal, null, 2));
      await runMigrations({ connectionString: pre0065Url, migrationsFolder: pre0065Dir });

      const insert = (app?: string) =>
        query(
          `insert into verify_runs (repo, pr_number, head_sha, base_ref, config_sha, requested_by,
             request_key, environment, setup, blocking, status${app === undefined ? "" : ", app"})
           values ('acme/app', 12, 'aaa', 'main', 'bbb', 'dana', 'req-1', 'staging', '{}'::jsonb,
             false, 'queued'${app === undefined ? "" : `, '${app}'`})`,
          pre0065Url,
        );
      await insert();
      await runMigrations({ connectionString: pre0065Url, migrationsFolder: MIGRATIONS_FOLDER });

      expect(await query(`select app from verify_runs`, pre0065Url)).toEqual([{ app: "" }]);
      const [index] = await query<{ indexdef: string }>(
        "select indexdef from pg_indexes where indexname = 'verify_runs_request_idx'",
        pre0065Url,
      );
      expect(index?.indexdef).toContain("(tenant_id, repo, pr_number, request_key, app)");
      // The same request again is refused for the same app, and recorded for another.
      await expect(insert()).rejects.toThrow(/verify_runs_request_idx/);
      await insert("web");
      await expect(insert("web")).rejects.toThrow(/verify_runs_request_idx/);
      expect(await query(`select app from verify_runs order by app`, pre0065Url)).toEqual([
        { app: "" },
        { app: "web" },
      ]);
    } finally {
      rmSync(pre0065Dir, { recursive: true, force: true });
      const cleanup = new pg.Client({ connectionString: adminUrl });
      await cleanup.connect();
      await cleanup.query(`drop database if exists ${database065} with (force)`);
      await cleanup.end();
    }
  });
});
