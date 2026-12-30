import { randomUUID } from "node:crypto";
import { PGlite, types } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import { SecretsManagerClient } from "@aws-sdk/client-secrets-manager";
import { ListObjectsV2Command, S3Client } from "@aws-sdk/client-s3";
import { budgetsSchema, tierPrices } from "@lgtmoose/config";
import {
  APP_ROLE,
  ensureAppRole,
  postgresSettings,
  postgresSpend,
  tenantMonthsUsd,
  tenants,
} from "@lgtmoose/db";
import { MIGRATIONS_FOLDER } from "@lgtmoose/db/migrate";
import { RECONCILER_OBJECTS, runKeys } from "@lgtmoose/pipeline";
import { drizzle as drizzlePool } from "drizzle-orm/node-postgres";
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
import {
  alertCaps,
  capReason,
  capsFor,
  reserveSpend,
  settleFactsOf,
  settleStaleSpend,
  spendAlerts,
  sweepStores,
} from "./spend.js";

/**
 * A tenant's `budgets.monthlyUsd` and `budgets.prices` overrides next to the deploy file's (NIC-2435), through the
 * control task's and the reconciler's own setup, and what its own key ran (NIC-2447): stored overrides read from the database as the
 * app's login, with row-level security on. Only AWS and GitHub are stand-ins.
 */

const databasePool = vi.hoisted(() => vi.fn());
/** The artifact bucket's objects, by key. */
const outputs = vi.hoisted(() => new Map<string, string>());
/** The App's installations, as the reconciler lists them. */
const installations = vi.hoisted(() => [{ id: 1, account: "acme" }]);
/** While the reconciler runs: each call it makes on the artifact bucket (`callAsReconciler`). */
const asReconciler = vi.hoisted(() => ({ on: false, refused: [] as string[] }));
/** Refuses a call that `RECONCILER_OBJECTS` doesn't list, as the reconciler's role would. */
function callAsReconciler(action: string, scoped: string) {
  if (!asReconciler.on) return;
  const key = scoped.replace(/^tenants\/[0-9a-f-]{36}\//, "");
  const listed = RECONCILER_OBJECTS.some(
    (call) =>
      call.action === action &&
      new RegExp(`^${call.key.replaceAll(".", "\\.").replaceAll("*", ".*")}$`).test(key),
  );
  if (listed) return;
  asReconciler.refused.push(`${action} ${key}`);
  throw new Error("AccessDenied");
}
vi.mock("./database.js", async (actual) => ({
  ...(await actual<typeof Database>()),
  databasePool,
}));
vi.mock("./s3-store.js", async (actual) => ({
  ...(await actual<typeof S3Store>()),
  s3ArtifactStore: () => ({
    getText: async (key: string) => {
      callAsReconciler("s3:GetObject", key);
      return outputs.get(key);
    },
    putText: async (key: string, body: string) => {
      callAsReconciler("s3:PutObject", key);
      outputs.set(key, body);
    },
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
    installations: async () => installations,
    forInstallation: async () => ({ repositories: async () => [] }),
  }),
}));

/** What a listing of the bucket finds, and the calls on single objects that got through. */
const listed = new Set<string>();
const sent = new Set<string>();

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
  vi.spyOn(S3Client.prototype, "send").mockImplementation((async (command: {
    input: { Key?: string; Prefix?: string; Delete?: { Objects: { Key: string }[] } };
  }) => {
    const { Key, Prefix = "", Delete } = command.input;
    const name = command.constructor.name.replace(/(V2)?Command$/, "");
    if (command instanceof ListObjectsV2Command) {
      callAsReconciler("s3:ListBucket", Prefix);
      const old = { LastModified: new Date(0) };
      return {
        Contents: [...listed].filter((k) => k.startsWith(Prefix)).map((k) => ({ Key: k, ...old })),
      };
    }
    for (const key of Delete?.Objects.map((object) => object.Key) ?? [Key ?? ""]) {
      callAsReconciler(Delete === undefined ? `s3:${name}` : "s3:DeleteObject", key);
      sent.add(`${name} ${key}`);
    }
    return {};
  }) as never);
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

/** Reserves a run's batches as a prepare step that finished: they may have started. */
async function reservePrepared(
  tenantId: string,
  runId: string,
  row: { costUsd: number; batches: number; dispatched: { index: number; tier: string }[] },
) {
  const ledger = postgresSpend(db, tenantId);
  await ledger.reserve(runId, target, NOW, () => row);
  await ledger.recordFacts(runId, row.dispatched, undefined);
}

/** Records a run's spend in a tenant's ledger, not yet settled. */
async function spend(tenantId: string, costUsd: number) {
  await reservePrepared(tenantId, randomUUID(), { costUsd, batches: 1, dispatched: [] });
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
  asReconciler.refused = [];
  const counts = await handler().finally(() => (asReconciler.on = false));
  stdout.mockRestore();
  // Its role allows only what `RECONCILER_OBJECTS` lists (infra/cdk's security.test).
  expect(asReconciler.refused).toEqual([]);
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
    reason: cap === undefined ? "" : capReason(cap, 2, deps.multiTenant === true),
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
        reason: expect.stringMatching(/^the deployment reached its monthly spend cap, so/),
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
    await reservePrepared(ACME, RUN, reserve);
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

    // Reserved at the same price: 100,000 input and 20,000 output tokens, with no history.
    const { input, output } = tierPrices(control.spend, "claude").standard;
    expect(input).toBe(reserved);
    await reserve();
    expect(await spent()).toBeCloseTo((100_000 * input + 20_000 * output) / 1e6, 4);
    await run(then);
    await settleSpend(await acmeDeps(), RUN, manifest as never, target.repo);
    expect(await spent()).toBe(settled);

    await clearAcme();
    await reserve();
    await control.spend.store.recordFacts(RUN, [{ index: 0, tier: "standard" }], undefined);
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
    reservePrepared(ACME, RUN, {
      costUsd: 30,
      batches: 2,
      dispatched: [0, 1].map((index) => ({ index, tier: "standard" })),
    });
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

  it.each([true, false])(
    "makes only the calls its role allows on the artifact bucket, several tenants: %s (NIC-2472)",
    async (several) => {
      vi.stubEnv("STATE_MACHINE_ARN", "arn:states");
      if (!several) {
        vi.stubEnv("MULTI_TENANT", "");
        vi.stubEnv("ALLOWED_ORGS", "acme");
      }
      vi.resetModules();
      const prefix = several ? `tenants/${ACME}/` : "";
      listed.add(`${prefix}requests/learnings-bootstrap/r.json`);
      if (several) listed.add(`${prefix}runs/${RUN}/prepared.json`);
      sent.clear();
      const { counts, lines } = await reconcile();
      listed.clear();
      vi.resetModules();
      expect(counts.errors, lines.join("")).toBe(0);
      expect([...sent].filter((call) => !call.includes(OTHER)).toSorted()).toEqual([
        `DeleteObject ${prefix}requests/learnings-bootstrap/r.json`,
        ...(several ? [`DeleteObjects ${prefix}runs/${RUN}/prepared.json`] : []),
        `GetObject ${prefix}requests/learnings-bootstrap/r.json`,
        `PutObject ${prefix}reports/feedback/latest.json`,
      ]);
    },
    60_000,
  );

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

describe("what the reconciler settles a run by (NIC-2472)", () => {
  beforeEach(async () => {
    await clearAcme();
    outputs.clear();
    await override(undefined);
  });
  const RUN = "33333333-2222-4333-8444-555555555555";
  const STANDARD = "standard";
  // Reserved at $5 a batch; one that ran reports 1M input tokens, $3 on the standard tier.
  const batches = [0, 1, 2].map((index) => ({ index, tier: STANDARD }));
  const jobs = (indices: number[]) => indices.map((index) => ({ index, prompt: "p" }));
  const base = {
    firstShared: 1,
    review: { jobs: jobs([0, 1, 2]), config: { budgets: { per_pull_request: {} } } },
  };
  const person = { author: "dana", person: {} };
  const reported = (index: number) => {
    const usage = { inputTokens: 1_000_000 };
    const output = { version: 1, index, transcriptKeys: [], findings: [], usage };
    outputs.set(runKeys(RUN).batchOutput(index), JSON.stringify(output));
  };
  const attempt = (index: number, position: number, credential: object, outcome: string) =>
    outputs.set(
      runKeys(RUN).batchAttempt(index, position),
      JSON.stringify({
        position,
        credential,
        outcome,
        reason: outcome === "reviewed" ? "reviewed" : "plan_limit",
        at: NOW.toISOString(),
      }),
    );
  const authors = { kind: "person", userId: 42 };
  const row = async () => {
    await client.exec("reset role");
    const { rows } = await client.query<Record<string, unknown>>(
      `select cost_usd::float, review_cost_usd::float, review_batches from spend_ledger
        where run_id = '${RUN}'`,
    );
    await client.exec(`set role ${APP_ROLE}`);
    return rows[0];
  };
  const ledger = () => postgresSpend(db, ACME);
  const reserve = () =>
    reservePrepared(ACME, RUN, { costUsd: 15, batches: 3, dispatched: batches });
  const byReconciler = async () => {
    await asOwner("update spend_ledger set created_at = '2026-11-14' where tenant_id = $1");
    const { counts, lines, logged } = await reconcile();
    expect(counts.errors, lines.join("")).toBe(0);
    return logged;
  };

  /** Settled by post, by the reconciler, and by the reconciler with no facts on the row. */
  async function settled(manifest: object, verifier: number[] = []) {
    const full = manifest as Parameters<typeof settleFactsOf>[0];
    const store = async (facts: boolean) => {
      await clearAcme();
      await reserve();
      if (facts) await ledger().recordFacts(RUN, batches, settleFactsOf(full));
      if (verifier.length === 0) return;
      await ledger().extend(RUN, target, NOW, () => ({
        costUsd: 5 * verifier.length,
        batches: verifier.length,
        dispatched: verifier.map((index) => ({ index, tier: "deep" })),
        settleFacts: settleFactsOf(full, verifier),
      }));
    };
    await store(true);
    const verification = { runs: verifier.map((index) => ({ index, ids: [] })) };
    const written = { ...full, ...(verifier.length === 0 ? {} : { verification }) };
    await settleSpend(await acmeDeps(), RUN, written as never, target.repo);
    const post = await row();
    await store(true);
    const logged = await byReconciler();
    const reconciler = await row();
    expect(logged.some((line) => line.message === "stale spend records not read")).toBe(false);
    await store(false);
    await byReconciler();
    return { post, reconciler, without: await row() };
  }
  const costs = (
    cost_usd: number,
    review_cost_usd: number | null,
    review_batches: number | null,
  ) => ({
    cost_usd,
    review_cost_usd,
    review_batches,
  });

  it("leaves out the batches prepare left out for the author's budget", async () => {
    reported(0);
    reported(1);
    const manifest = {
      ...base,
      review: { ...base.review, jobs: jobs([0, 1]) },
      authorBudgetLeftOut: [2],
    };
    expect(await settled(manifest)).toEqual({
      post: costs(6, 6, 2),
      reconciler: costs(6, 6, 2),
      without: costs(11, null, null),
    });
  }, 60_000);

  it("leaves out the author's batches, the verifier's too", async () => {
    // Batch 0 reviewed on a shared provider; 1 ended limited on the author's; 2 and 3 never ran.
    reported(0);
    attempt(1, 0, authors, "fell_back");
    const manifest = { ...base, authorOnly: { ...person, batches: [1, 2] } };
    expect(await settled(manifest, [3])).toEqual({
      post: costs(3, 3, 1),
      reconciler: costs(3, 3, 1),
      without: costs(18, null, null),
    });
  }, 60_000);

  it("reads attempts where the run recorded them, whatever the config says now", async () => {
    for (const { index } of batches) reported(index);
    // Three personal providers then, so the shared ones start at 3. The config now has none. The
    // author's first was limited, and their second reviewed.
    attempt(0, 2, authors, "reviewed");
    expect(await settled({ ...base, firstShared: 3 })).toEqual({
      post: costs(6, 6, 2),
      reconciler: costs(6, 6, 2),
      without: costs(9, null, null),
    });
  }, 60_000);

  it("averages the review batches alone", async () => {
    for (const { index } of batches) reported(index);
    const manifest = {
      ...base,
      review: { ...base.review, jobs: jobs([0]) },
      judgements: [{ index: 1 }, { index: 2 }],
    };
    // Post prices a judge at the fast tier; here the ledger says so too.
    batches[1]!.tier = batches[2]!.tier = "fast";
    const got = await settled(manifest).finally(
      () => (batches[1]!.tier = batches[2]!.tier = STANDARD),
    );
    expect(got.post).toEqual(got.reconciler);
    expect(got.reconciler).toMatchObject({ review_cost_usd: 3, review_batches: 1 });
    expect(got.without).toMatchObject({ review_cost_usd: null });
  }, 60_000);

  it("alerts at the repository's own cap", async () => {
    for (const { index } of batches) reported(index);
    const alerts = async (facts: boolean) => {
      await clearAcme();
      await reserve();
      const config = { budgets: { per_pull_request: {}, monthly_usd: 10 } };
      const manifest = { ...base, review: { ...base.review, config } } as never;
      if (facts) await ledger().recordFacts(RUN, batches, settleFactsOf(manifest));
      const logged = await byReconciler();
      return logged
        .filter((line) => line.message === "spend cap alert")
        .map((line) => `${String(line.scope)} ${String(line.percent)}`);
    };
    expect(await alerts(true)).toEqual(["repo acme/web 50", "repo acme/web 80"]);
    expect(await alerts(false)).toEqual([]);
  }, 60_000);

  it.each([
    ["no version", { firstShared: 1, review: [], authorOnly: [], leftOut: [0, 1, 2] }],
    [
      "an index that isn't one",
      { version: 1, firstShared: 1, review: [], authorOnly: ["0"], leftOut: [0] },
    ],
    ["text", "secret-looking text"],
  ])(
    "counts every reserved batch when the facts are damaged: %s",
    async (_, facts) => {
      await reserve();
      await asOwner(
        `update spend_ledger set settle_facts = '${JSON.stringify(facts)}' where tenant_id = $1`,
      );
      const logged = await byReconciler();
      expect(await row()).toEqual(costs(15, null, null));
      const about = logged.filter((line) => line.message === "stale spend records not read");
      expect(about).toEqual([expect.objectContaining({ runId: RUN, records: ["settle_facts"] })]);
      expect(JSON.stringify(logged)).not.toContain("secret-looking");
    },
    60_000,
  );

  it("counts every reserved batch when a retried prepare planned others", async () => {
    await reserve();
    const leftOut = { ...base, authorBudgetLeftOut: [2] } as never;
    await ledger().recordFacts(RUN, batches, settleFactsOf(leftOut));
    // Batch 2 is a review batch now, and there's one more: the first try's facts would drop it.
    const now = [...batches, { index: 3, tier: "fast" }];
    await ledger().recordFacts(RUN, now, settleFactsOf(base as never));
    const logged = await byReconciler();
    expect(await row()).toEqual(costs(15, null, null));
    expect(logged).toContainEqual(expect.objectContaining({ runId: RUN, noFacts: true }));
  }, 60_000);

  describe("when post can't read what a batch cost (NIC-2479)", () => {
    const facts = settleFactsOf(base as never);
    /** Reserves the run; batch 0 ran on the author's plan, 1 on the tenant's key, 2 on a shared one. */
    const ran = async () => {
      await reserve();
      await ledger().recordFacts(RUN, batches, facts);
      for (const { index } of batches) reported(index);
      attempt(0, 0, authors, "reviewed");
      attempt(1, 1, { kind: "provider", providerId: "claude", isByo: true }, "reviewed");
      attempt(2, 1, { kind: "provider", providerId: "claude" }, "reviewed");
    };
    /** Post's settling, with the reads of `name` failing, and what it logged. */
    const byPost = async (name?: string) => {
      const get = outputs.get.bind(outputs);
      const slow = vi.spyOn(outputs, "get").mockImplementation((key) => {
        if (name !== undefined && key.endsWith(name)) throw new Error("SlowDown");
        return get(key);
      });
      const log = vi.fn();
      const deps = await acmeDeps();
      await settleSpend({ ...deps, log }, RUN, base as never, target.repo);
      slow.mockRestore();
      return log.mock.calls.map(([message, fields]) => ({
        ...(fields as Record<string, unknown> | undefined),
        message: String(message),
      })) as Record<string, unknown>[];
    };
    const alerting = (logged: Record<string, unknown>[]) =>
      logged.filter(({ message }) => message === "spend" || message === "spend cap alert");
    // $3 on the tenant's key and $3 on the shared one: $63 of the deployment's $100.
    const settledRow = costs(6, 6, 2);
    const metric = [expect.objectContaining({ BudgetUsed: 63 })];

    it.each([
      ["batches/2/output.json", "spend not settled", "Batch 2's output couldn't be read: SlowDown"],
      ["batches/2/attempts/1.json", "batch attempts not read", "SlowDown"],
    ])(
      "leaves it to the reconciler, which alerts once: %s",
      async (name, message, error) => {
        await ran();
        const logged = await byPost(name);
        expect(alerting(logged)).toEqual([]);
        expect(logged).toContainEqual({ message, runId: RUN, error });
        expect(await row()).toEqual(costs(15, null, null));
        expect(alerting(await byReconciler())).toEqual(metric);
        expect(await row()).toEqual(settledRow);
        expect((await ledger().monthTotals([], NOW)).ownKeyUsd).toBe(3);
        expect(alerting(await byReconciler())).toEqual([]);
      },
      60_000,
    );

    it("lets a retry of the step settle it, alerting once", async () => {
      await ran();
      await byPost("batches/2/output.json");
      expect(alerting(await byPost())).toEqual(metric);
      expect(await row()).toEqual(settledRow);
      // A later try that can't read it leaves the settled cost.
      expect(alerting(await byPost("batches/2/output.json"))).toEqual([]);
      expect(await row()).toEqual(settledRow);
      expect(alerting(await byReconciler())).toEqual([]);
    }, 60_000);

    it.each([
      ["missing", undefined],
      ["damaged", "{"],
    ])("settles at once when the output is %s", async (_, text) => {
      await ran();
      const key = runKeys(RUN).batchOutput(2);
      if (text === undefined) outputs.delete(key);
      else outputs.set(key, text);
      await byPost();
      // The default tokens, 60,000 input and 6,000 output, which the average leaves out.
      expect(await row()).toEqual(costs(3.27, 3, 1));
    });
  });

  it("waits for outputs a brief error kept from it, then settles at their cost (NIC-2474)", async () => {
    await reserve();
    await ledger().recordFacts(RUN, batches, settleFactsOf(base as never));
    for (const { index } of batches) reported(index);
    const young =
      "update spend_ledger set created_at = '2026-11-15T06:00:00Z' where tenant_id = $1";
    const get = outputs.get.bind(outputs);
    const slow = vi.spyOn(outputs, "get").mockImplementation((key) => {
      if (key.endsWith("1/output.json")) throw new Error("SlowDown: secret-looking text");
      return get(key);
    });
    await asOwner(young);
    const { counts, logged } = await reconcile();
    expect(counts.errors).toBe(0);
    // Still at its reservation, which the caps count.
    expect(await row()).toEqual(costs(15, null, null));
    expect((await ledger().monthTotals([], NOW)).monthUsd).toBe(15);
    expect(logged.filter((line) => line.runId === RUN)).toEqual([
      {
        message: "stale spend waits for records it couldn't read",
        runId: RUN,
        records: ["batches/1/output.json"],
      },
    ]);
    slow.mockRestore();
    await reconcile();
    expect(await row()).toEqual(costs(9, 9, 3));
  }, 60_000);

  it("says once which outputs it was refused, and counts them at the estimate", async () => {
    await reserve();
    await ledger().recordFacts(RUN, batches, settleFactsOf(base as never));
    const get = outputs.get.bind(outputs);
    vi.spyOn(outputs, "get").mockImplementation((key) => {
      if (key.endsWith("output.json")) throw new Error("AccessDenied");
      return get(key);
    });
    const logged = await byReconciler();
    expect(await row()).toEqual(costs(15, 0, 0));
    expect(logged.filter((line) => line.message === "stale spend records not read")).toEqual([
      expect.objectContaining({ records: [0, 1, 2].map((n) => `batches/${n}/output.json`) }),
    ]);
  }, 60_000);
});

describe("the reconciler's sweep over several tenants, $60 of the file's $100 spent (NIC-2445)", () => {
  const RUNS = 4;
  const MORE = Array.from({ length: 3 }, (_, index) => ({ id: randomUUID(), install: 11 + index }));
  const SWEPT = [ACME, ...MORE.map(({ id }) => id)];

  beforeAll(async () => {
    await db.insert(tenants).values(
      MORE.map(({ id, install }) => ({
        id,
        login: `org-${install}`,
        accountType: "Organization" as const,
        status: "active" as const,
        plan: "enterprise" as const,
        githubInstallationId: install,
      })),
    );
    installations.push(...MORE.map(({ install }) => ({ id: install, account: `org-${install}` })));
  });
  afterAll(() => void installations.splice(1));

  /**
   * Each swept tenant has $4 reserved over 4 stale runs, which settle at $3 each. One of each
   * tenant's ran on its own key. The deployment goes from $76 to $96, over both marks at 80%.
   */
  async function staleRuns() {
    await client.exec("reset role");
    await client.query("delete from spend_ledger where tenant_id = any($1)", [SWEPT]);
    await client.exec(`set role ${APP_ROLE}`);
    outputs.clear();
    for (const [t, tenant] of SWEPT.entries()) {
      for (let n = 0; n < RUNS; n += 1) {
        const run = `00000000-0000-4000-8000-0000000${t}000${n}`;
        const usage = { inputTokens: 1_000_000 };
        const output = { version: 1, index: 0, findings: [], transcriptKeys: [], usage };
        outputs.set(runKeys(run).batchOutput(0), JSON.stringify(output));
        const attempt = {
          position: 1,
          credential: { kind: "provider", providerId: "claude", isByo: n === 1 },
          outcome: "reviewed",
          reason: "reviewed",
          at: NOW.toISOString(),
        };
        outputs.set(runKeys(run).batchAttempt(0, 1), JSON.stringify(attempt));
        await reservePrepared(tenant, run, {
          costUsd: 1,
          batches: 1,
          dispatched: [{ index: 0, tier: "standard" }],
        });
      }
    }
    await client.exec("reset role");
    await client.query(
      `update spend_ledger set created_at = '2026-11-14'::timestamptz + right(run_id::text, 1)::int * interval '1 minute' where tenant_id = any($1)`,
      [SWEPT],
    );
    await client.exec(`set role ${APP_ROLE}`);
  }

  const alertsIn = (logged: readonly Record<string, unknown>[]) =>
    logged
      .filter(({ message }) => message === "spend cap alert" || message === "spend")
      .map(({ scope, percent, spentUsd, BudgetUsed }) => ({
        scope,
        percent,
        spentUsd,
        BudgetUsed,
      }));

  /** Settles every tenant's stale runs, and counts the statements sent to the database. */
  async function sweep(once: boolean) {
    await staleRuns();
    const pooled = drizzlePool({ client: pool as never });
    const logged: Record<string, unknown>[] = [];
    const query = vi.spyOn(pool, "query");
    const storeOf = sweepStores((now) => tenantMonthsUsd(pooled, now));
    for (const tenant of SWEPT) {
      const store = postgresSpend(pooled, tenant);
      const settled = await settleStaleSpend(
        {
          store: once ? storeOf(tenant, store) : store,
          budgets: budgetsSchema.parse({ monthlyUsd: 100 }),
          multiTenant: true,
        },
        { getText: async (key) => outputs.get(key) },
        NOW,
        (message, fields) => logged.push({ message, ...fields }),
        0,
      );
      expect(settled).toBe(RUNS);
    }
    const statements = query.mock.calls.length;
    query.mockRestore();
    return { statements, alerts: alertsIn(logged) };
  }

  it("raises the same alerts with one reading of the other tenants, and fewer statements", async () => {
    const [before, after] = [await sweep(false), await sweep(true)];
    expect(after.alerts).toEqual(before.alerts);
    // As they settle, a run at a time: $2 more each, or $1 less for one on a tenant's own key.
    expect(after.alerts.filter(({ scope }) => scope !== undefined)).toEqual(
      expect.arrayContaining([
        { scope: "deployment", percent: 80, spentUsd: 81, BudgetUsed: undefined },
      ]),
    );
    expect(after.alerts.at(-1)?.BudgetUsed).toBe(96);

    // A reading is the list of tenants, then 4 statements (a transaction) for each one read.
    const all = (await db.select({ id: tenants.id }).from(tenants)).length;
    const settledRuns = SWEPT.length * RUNS;
    const perRun = settledRuns * (1 + 4 * (all - 1));
    const perSweep = 1 + 4 * all;
    expect(before.statements - after.statements).toBe(perRun - perSweep);
    expect([perRun, perSweep]).toEqual([336, 25]);
  }, 60_000);

  it("is what the reconciler's handler runs, a new one each time", async () => {
    const { alerts } = await sweep(false);
    for (let pass = 0; pass < 2; pass += 1) {
      await staleRuns();
      const query = vi.spyOn(pool, "query");
      const { counts, lines, logged } = await reconcile();
      const readings = query.mock.calls.filter(([{ text }]) =>
        /^select "id" from "tenants"( where "tenants"."id" <> \$1)?$/.test(text),
      );
      query.mockRestore();
      expect(counts.errors, lines.join("")).toBe(0);
      // One for the alerts, and one for the day's spend (`paidByDayUsd`, NIC-2606).
      expect(readings).toHaveLength(2);
      expect(alertsIn(logged)).toEqual(alerts);
    }
  }, 60_000);
});
