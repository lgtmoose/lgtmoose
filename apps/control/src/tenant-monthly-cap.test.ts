import { randomUUID } from "node:crypto";
import { PGlite, types } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import { SecretsManagerClient } from "@aws-sdk/client-secrets-manager";
import { APP_ROLE, ensureAppRole, postgresSettings, postgresSpend, tenants } from "@lgtmoose/db";
import { MIGRATIONS_FOLDER } from "@lgtmoose/db/migrate";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { awsControlDeps } from "./aws.js";
import type * as Database from "./database.js";
import type * as ReconcileAws from "./reconcile-aws.js";
import { RUNTIME_READS, readRuntimeFile } from "./runtime-settings.js";
import { alertCaps, capReason, capsFor, reserveSpend, spendAlerts } from "./spend.js";

/**
 * A tenant's `budgets.monthlyUsd` override next to the deploy file's (NIC-2435), through the
 * control task's and the reconciler's own setup: stored overrides read from the database as the
 * app's login, with row-level security on. Only AWS and GitHub are stand-ins.
 */

const databasePool = vi.hoisted(() => vi.fn());
vi.mock("./database.js", async (actual) => ({
  ...(await actual<typeof Database>()),
  databasePool,
}));
vi.mock("./reconcile-aws.js", async (actual) => ({
  ...(await actual<typeof ReconcileAws>()),
  githubReconcile: () => ({
    installations: async () => [{ id: 1, account: "acme" }],
    forInstallation: async () => ({ repositories: async () => [] }),
  }),
}));

const NOW = new Date("2026-11-15T13:00:00Z");
const ACME = randomUUID();
const OTHER = randomUUID();
const who = { login: "olga", source: "session" as const };
const target = { repo: "acme/web", prNumber: 1 };
const client = new PGlite({ extensions: { vector } });
const db = drizzle(client);

/** The database as `pg` serves it: dates stay text, for Drizzle to parse. */
const pool = {
  async query(config: { text: string; rowMode?: "array" }, values?: unknown[]) {
    const text = (value: string) => value;
    const result = await client.query(config.text, values, {
      ...(config.rowMode === undefined ? {} : { rowMode: config.rowMode }),
      parsers: { [types.TIMESTAMPTZ]: text, [types.TIMESTAMP]: text, [types.DATE]: text },
    });
    return { ...result, rowCount: result.affectedRows ?? result.rows.length };
  },
  on: () => undefined,
  end: async () => undefined,
};

beforeAll(async () => {
  await migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });
  const query = async (text: string, values?: unknown[]) => {
    const result = await client.query(text, values);
    return { ...result, rowCount: result.rows.length };
  };
  await ensureAppRole({ query } as never, "a-password-for-this-test");
  await client.exec(`set role ${APP_ROLE}`);
  const organization = { accountType: "Organization" as const, status: "active" as const };
  await db.insert(tenants).values([
    // No monthly budget of its own: an override is its only one.
    { ...organization, id: ACME, login: "acme", plan: "enterprise", githubInstallationId: 1 },
    { ...organization, id: OTHER, login: "other", plan: "pro", githubInstallationId: 2 },
  ]);
  await spend(OTHER, 60);
}, 60_000);
afterAll(() => client.close());

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: NOW });
  vi.stubEnv("MULTI_TENANT", "true");
  vi.stubEnv("LGTMOOSE_BUDGETS", '{"monthlyUsd":100}');
  vi.spyOn(SecretsManagerClient.prototype, "send").mockImplementation((async () => ({
    SecretString: JSON.stringify({
      // The GitHub App's secret and the database's, in one.
      appId: 1,
      privateKey: "key",
      host: "db",
      port: 5432,
      username: "app",
      password: "unused",
    }),
  })) as never);
  vi.spyOn(pg, "Pool").mockImplementation(function () {
    return pool as never;
  });
  databasePool.mockResolvedValue(pool);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

/** Records a run's spend in a tenant's ledger, not yet settled. */
async function spend(tenantId: string, costUsd: number) {
  const row = { costUsd, batches: 1 };
  await postgresSpend(db, tenantId).reserve(randomUUID(), target, NOW, () => row);
}

async function override(value: number | undefined) {
  await postgresSettings(db as never, ACME).change(
    "budgets.monthlyUsd",
    value,
    who,
    () => undefined,
  );
}

/** ACME's control task, as prepare, verify, bootstrap and post get it. */
async function acmeSpend() {
  const deps = await awsControlDeps(
    {
      artifactBucket: "artifacts",
      databaseSecretArn: "arn:db",
      databaseName: "lgtmoose",
      githubAppSecretArn: "arn:app",
    },
    { runtimeFile: readRuntimeFile(process.env, RUNTIME_READS.control), tenantId: ACME },
  );
  if (deps.spend === undefined) throw new Error("no spend");
  return deps.spend;
}

/** What ACME's next run comes to, and what settling $1 of it logs. */
async function acmeRun() {
  const deps = await acmeSpend();
  const decision = await reserveSpend(
    deps,
    { runId: randomUUID(), ...target },
    {
      caps: capsFor(deps.budgets, await deps.tenantBudgets?.()),
      override: false,
      // $0.09 each, so 1,200 of them are $108.
      wanted: Array.from({ length: 1200 }, (_, index) => ({
        index,
        kind: "judge" as const,
        tier: "fast" as const,
      })),
      now: NOW,
    },
    () => undefined,
  );
  const { cap } = decision;
  const log = vi.fn();
  await spendAlerts(
    deps.store,
    { repo: target.repo, addedUsd: 1 },
    await alertCaps(deps, log),
    NOW,
    log,
  );
  const metric = log.mock.calls.find(([message]) => message === "spend")?.[1] as
    { BudgetUsed: number } | undefined;
  return {
    cap: cap?.kind,
    limitUsd: cap?.limitUsd,
    reason: cap === undefined ? "" : capReason(cap, 2),
    budgetUsed: metric === undefined ? undefined : Math.round(metric.BudgetUsed),
  };
}

/** Runs a statement on ACME's ledger that the app's login may not. */
async function asOwner(statement: string) {
  await client.exec("reset role");
  await client.query(statement, [ACME]);
  await client.exec(`set role ${APP_ROLE}`);
}

/** Each case starts with nothing in ACME's ledger. */
const clearAcme = () => asOwner("delete from spend_ledger where tenant_id = $1");

describe("a tenant's own monthly cap, with $60 of the file's $100 spent by another", () => {
  beforeEach(clearAcme);

  it("stops the tenant at its own spend when it's lower than what's left", async () => {
    await override(30);
    // Nothing the other spent counts: the whole $30 is there, and the deployment is at 90%.
    expect(await acmeRun()).toEqual({
      cap: "tenant_monthly",
      limitUsd: 30,
      reason: expect.stringMatching(
        /^this workspace reached its monthly review budget \(\$30.00\)/,
      ),
      budgetUsed: 90,
    });
  });

  it("can't pass the deployment's cap, or change it, when it's higher", async () => {
    for (const usd of [50, 1000, undefined]) {
      await clearAcme();
      await override(usd);
      expect(await acmeRun()).toEqual({
        cap: "monthly",
        limitUsd: 100,
        reason: expect.stringMatching(/^the deployment reached its monthly spend cap of \$100.00/),
        budgetUsed: 100,
      });
    }
  });

  it("sets no cap for the deployment when the file has none", async () => {
    vi.stubEnv("LGTMOOSE_BUDGETS", "{}");
    await override(30);
    const deps = await acmeSpend();
    const others = vi.spyOn(deps.store, "otherTenantsMonthUsd");
    const caps = await alertCaps(deps, () => undefined);
    expect(caps).toEqual({ tenantMonthlyUsd: 30 });
    const log = vi.fn();
    await spendAlerts(deps.store, { repo: target.repo, addedUsd: 1 }, caps, NOW, log);
    expect(others).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
    expect(await acmeRun()).toMatchObject({ cap: "tenant_monthly", budgetUsed: undefined });
  });

  it("isn't what the reconciler's alerts compare with", async () => {
    await override(30);
    await spend(ACME, 25);
    // The database's clock isn't the test's: old enough for the reconciler to settle.
    await asOwner("update spend_ledger set created_at = '2026-11-14' where tenant_id = $1");
    vi.stubEnv("JOB_QUEUE_URL", "https://sqs/jobs.fifo");
    vi.stubEnv("DATABASE_SECRET_ARN", "arn:db");
    vi.stubEnv("DATABASE_NAME", "lgtmoose");
    vi.stubEnv("GITHUB_APP_SECRET_ARN", "arn:app");
    const lines: string[] = [];
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation((line) => {
      lines.push(String(line));
      return true;
    });
    const { handler } = await import("./reconcile-lambda.js");
    const counts = await handler();
    stdout.mockRestore();
    const logged = lines.map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(counts.errors, lines.join("")).toBe(0);
    expect(logged).toContainEqual(expect.objectContaining({ BudgetUsed: 85 }));
    expect(logged.filter((line) => line.message === "spend cap alert")).toEqual([
      expect.objectContaining({ scope: "deployment", percent: 80, spentUsd: 85, capUsd: 100 }),
    ]);
  }, 60_000);
});
