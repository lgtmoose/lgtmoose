import { randomUUID } from "node:crypto";
import { PGlite, types } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import { SecretsManagerClient } from "@aws-sdk/client-secrets-manager";
import { S3Client } from "@aws-sdk/client-s3";
import { budgetsSchema, tierPrices } from "@lgtmoose/config";
import { APP_ROLE, ensureAppRole, postgresSettings, postgresSpend, tenants } from "@lgtmoose/db";
import { MIGRATIONS_FOLDER } from "@lgtmoose/db/migrate";
import { runKeys } from "@lgtmoose/pipeline";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { awsControlDeps } from "./aws.js";
import { commercialPoolLeaseKey, commercialPoolSpendKey } from "./commercial-pool.js";
import { BYO_CREDENTIAL_PAUSED } from "./credentials.js";
import type * as Database from "./database.js";
import { fail } from "./fail.js";
import { settleSpend } from "./post.js";
import { checkOutcome } from "./presign.js";
import type * as ReconcileAws from "./reconcile-aws.js";
import { RUNTIME_READS, readRuntimeFile } from "./runtime-settings.js";
import type * as S3Store from "./s3-store.js";
import { alertCaps, capReason, capsFor, reserveSpend, spendAlerts } from "./spend.js";

/**
 * A tenant's `budgets.monthlyUsd` and `budgets.prices` overrides next to the deploy file's (NIC-2435), through the
 * control task's and the reconciler's own setup, and what its own key ran (NIC-2447): stored overrides read from the database as the
 * app's login, with row-level security on. Only AWS and GitHub are stand-ins.
 */

const databasePool = vi.hoisted(() => vi.fn());
/** The artifact bucket's objects, by key. */
const outputs = vi.hoisted(() => new Map<string, string>());
/** While the reconciler runs, whose role reads only batches' outputs and attempt records. */
const asReconciler = vi.hoisted(() => ({ on: false }));
vi.mock("./database.js", async (actual) => ({
  ...(await actual<typeof Database>()),
  databasePool,
}));
vi.mock("./s3-store.js", async (actual) => ({
  ...(await actual<typeof S3Store>()),
  s3ArtifactStore: () => ({
    getText: async (key: string) => {
      if (asReconciler.on && !/\/batches\/\d+\/(output\.json|attempts\/)/.test(key)) {
        throw new Error("AccessDenied");
      }
      return outputs.get(key);
    },
    putText: async (key: string, body: string) => void outputs.set(key, body),
    getTagged: async (key: string) => {
      const text = outputs.get(key);
      return text === undefined ? undefined : { text, etag: "e", modifiedAt: Date.now() };
    },
    deleteIfMatch: async (key: string) => void outputs.delete(key),
    createText: async (key: string, text: string) => {
      outputs.set(key, text);
      return "e";
    },
    replaceText: async (key: string, text: string) => {
      outputs.set(key, text);
      return "e";
    },
  }),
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
  vi.spyOn(S3Client.prototype, "send").mockImplementation((async () => ({})) as never);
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

async function override(value: number | undefined, key = "budgets.monthlyUsd") {
  await postgresSettings(db as never, ACME).change(key, value, who, () => undefined);
}

/** ACME's control task, as prepare, verify, bootstrap and post get it. */
async function acmeDeps() {
  const deps = await awsControlDeps(
    {
      artifactBucket: "artifacts",
      databaseSecretArn: "arn:db",
      databaseName: "lgtmoose",
      githubAppSecretArn: "arn:app",
    },
    { runtimeFile: readRuntimeFile(process.env, RUNTIME_READS.control), tenantId: ACME },
  );
  const { spend } = deps;
  if (spend === undefined) throw new Error("no spend");
  return { ...deps, spend };
}
const acmeSpend = async () => (await acmeDeps()).spend;

/** Runs the reconciler's handler, and returns its counts and what it logged. */
async function reconcile() {
  vi.stubEnv("JOB_QUEUE_URL", "https://sqs/jobs.fifo");
  vi.stubEnv("DATABASE_SECRET_ARN", "arn:db");
  vi.stubEnv("DATABASE_NAME", "lgtmoose");
  vi.stubEnv("GITHUB_APP_SECRET_ARN", "arn:app");
  vi.stubEnv("ARTIFACT_BUCKET", "artifacts");
  const lines: string[] = [];
  const stdout = vi.spyOn(process.stdout, "write").mockImplementation((line) => {
    lines.push(String(line));
    return true;
  });
  const { handler } = await import("./reconcile-lambda.js");
  asReconciler.on = true;
  const counts = await handler().finally(() => (asReconciler.on = false));
  stdout.mockRestore();
  const logged = lines.map((line) => JSON.parse(line) as Record<string, unknown>);
  return { counts, lines, logged };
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
    const { counts, lines, logged } = await reconcile();
    expect(counts.errors, lines.join("")).toBe(0);
    expect(logged).toContainEqual(expect.objectContaining({ BudgetUsed: 85 }));
    expect(logged.filter((line) => line.message === "spend cap alert")).toEqual([
      expect.objectContaining({ scope: "deployment", percent: 80, spentUsd: 85, capUsd: 100 }),
    ]);
  }, 60_000);
});

describe("a tenant's own prices", () => {
  beforeEach(clearAcme);
  const RUN = "11111111-2222-4333-8444-555555555555";
  const dispatched = [{ index: 0, tier: "standard" }];
  const manifest = { review: { jobs: [{ index: 0, prompt: "p" }], config: {} } };

  // $3 at the file's price, on a deployment at $60 of $100. As stored it would be $300 or $0.
  it.each([30, 0])("don't price its spend, at %d for cache reads", async (price) => {
    await override(price, "budgets.prices.standard.cacheRead");
    await override(price, "budgets.prices.fast.input");
    outputs.set(
      runKeys(RUN).batchOutput(0),
      JSON.stringify({
        version: 1,
        index: 0,
        findings: [],
        transcriptKeys: [],
        usage: { cacheReadTokens: 10_000_000 },
      }),
    );
    const reserve = { costUsd: 1, batches: 1, dispatched };
    const spent = async () =>
      (await postgresSpend(db, ACME).monthTotals([target.repo], NOW)).monthUsd;

    const control = await acmeDeps();
    expect(tierPrices(control.spend)).toEqual(tierPrices({ budgets: budgetsSchema.parse({}) }));
    await control.spend.store.reserve(RUN, target, NOW, () => reserve);
    await settleSpend(control, RUN, manifest as never, target.repo);
    expect(await spent()).toBe(3);

    await clearAcme();
    await postgresSpend(db, ACME).reserve(RUN, target, NOW, () => reserve);
    await asOwner("update spend_ledger set created_at = '2026-11-14' where tenant_id = $1");
    const { counts, lines, logged } = await reconcile();
    expect(counts.errors, lines.join("")).toBe(0);
    expect(await spent()).toBe(3);
    expect(logged).toContainEqual(expect.objectContaining({ BudgetUsed: 63 }));
  });
});

describe("a tenant's own models (NIC-2449)", () => {
  beforeEach(clearAcme);
  const RUN = "11111111-2222-4333-8444-555555555555";
  const manifest = { review: { jobs: [{ index: 0, prompt: "p" }], config: {} } };
  const PRICED = '{"monthlyUsd":100,"prices":{"standard":{"input":2}}}';

  it.each([
    ["sonnet", "sonnet", undefined, 3, 3],
    ["claude-opus-5-5", "claude-opus-5-5", undefined, 5, 5],
    ["claude-fable-5-2", "claude-fable-5-2", undefined, 3, 3],
    // Never below the tier's price, nor when it's switched before the run settles.
    ["claude-haiku-5-5", "claude-haiku-5-5", undefined, 3, 3],
    ["claude-opus-5-5", "claude-haiku-5-5", undefined, 5, 3],
    // The deploy file's price, whatever the tenant sets.
    ["claude-opus-5-5", "claude-opus-5-5", PRICED, 2, 2],
    ["claude-haiku-5-5", "claude-haiku-5-5", PRICED, 2, 2],
  ])("reserve on %s and settle on %s, budgets %s", async (model, then, file, reserved, settled) => {
    if (file !== undefined) vi.stubEnv("LGTMOOSE_BUDGETS", file);
    vi.stubEnv(
      "LGTMOOSE_RUNTIME_PROVIDERS",
      '{"claude":{"harness":"claude-code","auth":"api-key","credentials":"shared"}}',
    );
    const key = "providers.claude.models.standard";
    const run = (name: string) =>
      postgresSettings(db as never, ACME).change(key, name, who, () => undefined);
    await run(model);
    outputs.set(
      runKeys(RUN).batchOutput(0),
      JSON.stringify({
        version: 1,
        index: 0,
        findings: [],
        transcriptKeys: [],
        usage: { inputTokens: 1_000_000 },
      }),
    );
    outputs.set(
      runKeys(RUN).batchAttempt(0, 1),
      JSON.stringify({
        position: 1,
        credential: { kind: "provider", providerId: "claude" },
        outcome: "reviewed",
        reason: "reviewed",
        at: NOW.toISOString(),
      }),
    );
    const spent = async () =>
      (await postgresSpend(db, ACME).monthTotals([target.repo], NOW)).monthUsd;
    const control = await acmeDeps();
    const reserve = () =>
      reserveSpend(
        control.spend,
        { runId: RUN, ...target },
        {
          caps: {},
          override: false,
          wanted: [{ index: 0, kind: "review", tier: "standard" }],
          now: NOW,
        },
        () => undefined,
      );

    // Reserved at the same price: 60,000 input and 6,000 output tokens.
    const { input, output } = tierPrices(control.spend, "claude").standard;
    expect(input).toBe(reserved);
    await reserve();
    expect(await spent()).toBeCloseTo((60_000 * input + 6_000 * output) / 1e6, 4);
    await run(then);
    await settleSpend(await acmeDeps(), RUN, manifest as never, target.repo);
    expect(await spent()).toBe(settled);

    await clearAcme();
    await reserve();
    await asOwner("update spend_ledger set created_at = '2026-11-14' where tenant_id = $1");
    const { counts, lines } = await reconcile();
    expect(counts.errors, lines.join("")).toBe(0);
    expect(await spent()).toBe(settled);
  });
});

describe("a shared pool key's spend, for a batch that reported only tokens (NIC-2455)", () => {
  beforeEach(clearAcme);
  const RUN = "22222222-2222-4333-8444-555555555555";
  const TOKENS = { inputTokens: 1_000_000 };
  const OPUS = { "providers.codex.models.standard": "claude-opus-5-5" };

  /** Releases a pool key's lease through the broker's handler, and returns what the key spent. */
  async function keySpend(options: {
    /** The batch's tier in the ledger; left out, the run has no row. */
    tier?: string;
    usage?: Record<string, number>;
    overrides?: Record<string, unknown>;
    /** When the lease was taken, from the output's write time: before it, or after for a stale one. */
    takenMs?: number;
  }) {
    vi.stubEnv("DATABASE_SECRET_ARN", "arn:db");
    vi.stubEnv("DATABASE_NAME", "lgtmoose");
    vi.stubEnv("ARTIFACT_BUCKET", "artifacts");
    vi.stubEnv("LGTMOOSE_LEASE_TTL_SECONDS", "600");
    vi.stubEnv("LGTMOOSE_CREDENTIALS", "{}");
    vi.stubEnv(
      "LGTMOOSE_COMMERCIAL_POOL",
      '[{"id":"openai-1","vendor":"openai","secretId":"s","spendCapUsd":100}]',
    );
    vi.stubEnv(
      "LGTMOOSE_RUNTIME_PROVIDERS",
      '{"codex":{"harness":"codex","auth":"api-key","credentials":"shared"}}',
    );
    const settings = postgresSettings(db as never, ACME);
    for (const [key, value] of Object.entries(options.overrides ?? {})) {
      await settings.change(key, value, who, () => undefined);
    }
    const { tier } = options;
    if (tier !== undefined) {
      await postgresSpend(db, ACME).reserve(RUN, target, NOW, () => ({
        costUsd: 1,
        batches: 2,
        dispatched: [
          { index: 0, tier: tier === "fast" ? "deep" : "fast" },
          { index: 1, tier },
        ],
      }));
    }
    outputs.set(
      runKeys(RUN, ACME).batchOutput(1),
      JSON.stringify({ version: 1, index: 1, transcriptKeys: [], usage: options.usage ?? TOKENS }),
    );
    const spendKey = commercialPoolSpendKey("openai-1", NOW.getTime());
    outputs.delete(spendKey);
    const holder = "a-holder-of-the-lease";
    const takenAt = Date.now() + (options.takenMs ?? -60_000);
    outputs.set(
      commercialPoolLeaseKey("openai-1", 0),
      JSON.stringify({
        holder,
        runId: RUN,
        index: 1,
        executionArn: "e",
        versionId: "v",
        takenAt,
        expiresAt: takenAt + 600_000,
        poolKeyId: "openai-1",
      }),
    );
    const lines: string[] = [];
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation((line) => {
      lines.push(String(line));
      return true;
    });
    const { handler } = await import("./credentials-lambda.js");
    await handler({
      action: "release",
      tenantId: ACME,
      providerId: "codex",
      runId: RUN,
      index: 1,
      lease: { slot: 0, holder, poolKeyId: "openai-1" },
    });
    stdout.mockRestore();
    expect(outputs.has(commercialPoolLeaseKey("openai-1", 0))).toBe(false);
    for (const key of Object.keys(options.overrides ?? {})) {
      await settings.change(key, undefined, who, () => undefined);
    }
    const { spentUsd } = JSON.parse(outputs.get(spendKey) ?? "{}") as { spentUsd?: number };
    return { spentUsd, log: lines.join("") };
  }

  it.each([
    ["fast", {}, 1],
    ["standard", {}, 3],
    ["deep", {}, 5],
    // The tenant's own model for the provider that ran it.
    ["standard", OPUS, 5],
  ])("prices a %s batch with overrides %j at $%d", async (tier, overrides, usd) => {
    expect((await keySpend({ tier, overrides })).spentUsd).toBe(usd);
  });

  it("uses the deploy file's prices, never the tenant's", async () => {
    vi.stubEnv("LGTMOOSE_BUDGETS", '{"prices":{"deep":{"input":7}}}');
    expect((await keySpend({ tier: "deep" })).spentUsd).toBe(7);
    const overrides = { "budgets.prices.deep.input": 0.01 };
    expect((await keySpend({ tier: "deep", overrides })).spentUsd).toBe(7);
  });

  it("keeps the dollar figure the CLI reported", async () => {
    const usage = { ...TOKENS, costUsd: 0.25 };
    expect((await keySpend({ tier: "deep", usage })).spentUsd).toBe(0.25);
  });

  it("leaves out an output from before the lease, and gives the lease back (NIC-2468)", async () => {
    expect((await keySpend({ tier: "deep", takenMs: 1 })).spentUsd).toBeUndefined();
  });

  it("counts a batch the ledger doesn't have as standard", async () => {
    expect((await keySpend({})).spentUsd).toBe(3);
  });

  it("still counts the tokens, and says so, when the settings can't be read", async () => {
    vi.stubEnv("LGTMOOSE_BUDGETS", "{broken");
    const { spentUsd, log } = await keySpend({ tier: "deep" });
    expect(spentUsd).toBe(3);
    expect(log).toContain("commercial pool batch priced at the standard tier's default");
  });
});

describe("a tenant's own key (NIC-2447), with $60 of the file's $100 spent by another", () => {
  beforeEach(async () => {
    await clearAcme();
    outputs.clear();
    await override(undefined);
  });
  const RUN = "11111111-2222-4333-8444-555555555555";
  const manifest = {
    review: { jobs: [0, 1].map((index) => ({ index, prompt: "p" })), config: {} },
  };
  const own = { isByo: true, billingSource: "byo" };
  const pool = { isByo: false, billingSource: "pool" };

  /** Each batch reports 5M input tokens, $15; its attempts are on `credentials`, in order. */
  const ran = (index: number, ...credentials: object[]) => {
    const usage = { inputTokens: 5_000_000 };
    const base = { version: 1, index, transcriptKeys: [], usage };
    outputs.set(runKeys(RUN).batchOutput(index), JSON.stringify({ ...base, findings: [] }));
    credentials.forEach((credential, i) => {
      const last = i === credentials.length - 1;
      const attempt = {
        position: i + 1,
        credential: { kind: "provider", providerId: "claude", ...credential },
        outcome: last ? "reviewed" : "fell_back",
        reason: last ? "reviewed" : "shallow",
        usage,
        at: NOW.toISOString(),
      };
      outputs.set(runKeys(RUN).batchAttempt(index, i + 1), JSON.stringify(attempt));
    });
  };
  const reserveRun = () =>
    postgresSpend(db, ACME).reserve(RUN, target, NOW, () => ({
      costUsd: 30,
      batches: 2,
      dispatched: [0, 1].map((index) => ({ index, tier: "standard" })),
    }));
  const totals = async () => {
    const { monthUsd, ownKeyUsd } = await postgresSpend(db, ACME).monthTotals([], NOW);
    // What another tenant's run would count of it.
    const others = await postgresSpend(db, OTHER).otherTenantsMonthUsd(NOW);
    return { monthUsd, ownKeyUsd, others };
  };

  it.each([
    ["its own key", () => (ran(0, own), ran(1, own)), 30, 30],
    ["its own key and a pool key", () => (ran(0, own), ran(1, pool)), 30, 15],
    ["shared providers", () => (ran(0, {}), ran(1, pool)), 30, 0],
    ["its own key, then a pool key", () => (ran(0, own, pool), ran(1, own)), 45, 30],
    ["records that don't say", () => (ran(0), ran(1)), 30, 0],
  ])(
    "settles a run on %s the same by post, again, and by the reconciler",
    async (_on, setUp, monthUsd, ownKeyUsd) => {
      setUp();
      await reserveRun();
      // Before it settles, all of it counts.
      expect(await totals()).toEqual({ monthUsd: 30, ownKeyUsd: 0, others: 30 });
      const settled = { monthUsd, ownKeyUsd, others: monthUsd - ownKeyUsd };
      const control = await acmeDeps();
      await settleSpend(control, RUN, manifest as never, target.repo);
      expect(await totals()).toEqual(settled);
      await settleSpend(control, RUN, manifest as never, target.repo);
      expect(await totals()).toEqual(settled);

      await clearAcme();
      await reserveRun();
      outputs.set(runKeys(RUN).prepared, JSON.stringify(manifest));
      await asOwner("update spend_ledger set created_at = '2026-11-14' where tenant_id = $1");
      const { counts, lines, logged } = await reconcile();
      expect(counts.errors, lines.join("")).toBe(0);
      expect(await totals()).toEqual(settled);
      expect(logged).toContainEqual(expect.objectContaining({ BudgetUsed: 60 + settled.others }));
    },
    60_000,
  );

  /** The reconciler settles the run, a day after it was reserved. */
  const settledLater = async () => {
    await asOwner("update spend_ledger set created_at = '2026-11-14' where tenant_id = $1");
    const { counts, lines, logged } = await reconcile();
    expect(counts.errors, lines.join("")).toBe(0);
    return { ...(await totals()), logged };
  };
  /** The workflow presigned a task for the batch: its sandbox may have run. */
  const started = (index: number) => outputs.set(runKeys(RUN).batchUrls(index), "{}");
  /** The control task's fail step, once the workflow stopped with `error`. */
  const stopped = async (error: string, bootstrap = false) => {
    const deps = await acmeDeps();
    await fail(
      {
        ...deps,
        runs: { ...deps.runs, failRun: async () => (bootstrap ? undefined : RUN) },
        bootstrap: {
          store: { failByExecution: async () => (bootstrap ? RUN : undefined) },
        } as never,
      },
      "arn:exec",
      error,
    );
  };
  const paused = () => stopped(BYO_CREDENTIAL_PAUSED);

  it.each([
    // Reserved at $30, $15 a batch: [the tenant's month, the part on its own key].
    ["before any batch started", paused, 0, 0],
    ["twice, the fail step retried", async () => (await paused(), await paused()), 0, 0],
    [
      "after a batch reviewed",
      async () => (started(0), ran(0, own), outputs.delete(runKeys(RUN).batchOutput(1)), paused()),
      15,
      15,
    ],
    ["beside a batch that was cut off", async () => (started(0), paused()), 15, 0],
    ["on every batch's second try", async () => (started(0), started(1), paused()), 30, 0],
    ["and nothing recorded it", async () => undefined, 30, 0],
    ["and the workflow failed for something else", () => stopped("States.TaskFailed"), 30, 0],
    [
      "and the record can't be written",
      async () => {
        vi.spyOn(outputs, "set").mockImplementationOnce(() => {
          throw new Error("S3 is down");
        });
        await paused();
      },
      30,
      0,
    ],
    [
      "and one record is damaged",
      async () => (await paused(), outputs.set(runKeys(RUN).batchNeverStarted(1), "{}")),
      15,
      0,
    ],
  ])(
    "counts nothing for batches that never started when its key is paused, %s (NIC-2469)",
    async (_when, setUp, monthUsd, ownKeyUsd) => {
      await reserveRun();
      outputs.set(runKeys(RUN).prepared, JSON.stringify({ version: 1, ...manifest }));
      await setUp();
      const { logged, ...settled } = await settledLater();
      expect(settled).toEqual({ monthUsd, ownKeyUsd, others: monthUsd - ownKeyUsd });
      expect(logged).toContainEqual(
        expect.objectContaining({ BudgetUsed: 60 + monthUsd - ownKeyUsd }),
      );
    },
    60_000,
  );

  it("counts nothing for a bootstrap's batches that never started (NIC-2469)", async () => {
    await reserveRun();
    const batches = [{ index: 0 }, { index: 1 }];
    outputs.set(runKeys(RUN).prepared, JSON.stringify({ kind: "bootstrap", batches }));
    await stopped(BYO_CREDENTIAL_PAUSED, true);
    expect(await settledLater()).toMatchObject({ monthUsd: 0, ownKeyUsd: 0, others: 0 });
  }, 60_000);

  it("counts an attempt that failed outright on its own key as its own (NIC-2467)", async () => {
    const failed = (index: number, payer: object) =>
      checkOutcome(
        {
          getText: async (key) => outputs.get(key),
          putText: async (key, body) => void outputs.set(key, body),
          log: () => undefined,
        },
        {
          action: "outcome",
          runId: RUN,
          index,
          providerId: "claude",
          position: 1,
          last: true,
          failed: true,
          ...payer,
        },
      );
    await failed(0, own);
    await failed(1, {});
    await reserveRun();
    await settleSpend(await acmeDeps(), RUN, manifest as never, target.repo);
    // Post counts each at the default tokens, 60,000 in and 6,000 out.
    expect(await totals()).toEqual({ monthUsd: 0.54, ownKeyUsd: 0.27, others: 0.27 });

    await clearAcme();
    await reserveRun();
    outputs.set(runKeys(RUN).prepared, JSON.stringify(manifest));
    expect(await settledLater()).toMatchObject({ monthUsd: 30, ownKeyUsd: 15, others: 15 });
  }, 60_000);

  it("uses up the tenant's own cap, and none of the deployment's", async () => {
    ran(0, own);
    ran(1, own);
    await reserveRun();
    await settleSpend(await acmeDeps(), RUN, manifest as never, target.repo);
    // $40 of the deployment's $100 is still there: the next run takes that, not $10.
    expect(await acmeRun()).toMatchObject({ cap: "monthly", budgetUsed: 100 });
    expect((await totals()).monthUsd).toBeCloseTo(70, 0);

    await asOwner(`delete from spend_ledger where tenant_id = $1 and run_id <> '${RUN}'`);
    await override(35);
    expect(await acmeRun()).toMatchObject({ cap: "tenant_monthly", limitUsd: 35, budgetUsed: 65 });
  }, 60_000);
});
