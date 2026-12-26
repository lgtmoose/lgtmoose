/** The reservation of a run that never got past prepare (NIC-2478), on a real spend ledger. */
import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import { budgetsSchema } from "@lgtmoose/config";
import { postgresSpend, spendLedger, tenants, type Database } from "@lgtmoose/db";
import { MIGRATIONS_FOLDER } from "@lgtmoose/db/migrate";
import { runKeys } from "@lgtmoose/pipeline";
import { eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { BootstrapGitHub, HistoryComment } from "./bootstrap.js";
import type { Bootstrap, BootstrapStore } from "./bootstrap-store.js";
import { runExecution } from "./local/workflow.js";
import type { ControlDeps } from "./ports.js";
import { PREPARE_FAILED, runCommand } from "./run.js";
import { settleStaleSpend } from "./spend.js";
import {
  EXECUTION,
  finding,
  harness,
  JOB,
  output,
  RUN_ID,
  SETTINGS,
  useRepository,
} from "./testing/workflow-harness.js";

useRepository();

const client = new PGlite({ extensions: { vector } });
const db = drizzle(client) as unknown as Database;
const ledger = postgresSpend(db);
const BOOTSTRAP_ID = "4b0d8a5e-3f6c-4d2b-9a1e-7c5f2d8b6a90";
const OTHER_TENANT = "11111111-1111-4111-8111-111111111111";
const HOUR = 3_600_000;
const HEARTBEAT = "States.HeartbeatTimeout";

beforeAll(async () => {
  await migrate(drizzle(client), { migrationsFolder: MIGRATIONS_FOLDER });
}, 60_000);
afterAll(() => client.close());
beforeEach(async () => {
  await db.delete(spendLedger);
});

const dead = () => Object.assign(new Error("Task Timed Out"), { name: "TaskTimedOut" });

/** A bootstrap of two comments, enough for one batch. */
function bootstrapDeps(): NonNullable<ControlDeps["bootstrap"]> {
  const row = {
    id: BOOTSTRAP_ID,
    repo: "acme/shop",
    status: "running",
    maxPrs: 10,
    maxCostUsd: 5,
  } as Bootstrap;
  const comment = (id: number): HistoryComment => ({
    id,
    pr: 12,
    author: "dana-dev",
    authorIsBot: false,
    body: "Use the query builder here, never raw SQL.",
    url: `https://github.com/acme/shop/pull/12#discussion_r${id}`,
  });
  const github: Partial<BootstrapGitHub> = {
    mergedPulls: async () => [12],
    comments: async () => [comment(1), comment(2)],
    permission: async () => "write",
    file: async () => undefined,
    files: async () => [],
  };
  const store: Partial<BootstrapStore> = {
    get: async () => row,
    progress: async () => undefined,
    failByExecution: async () => (row.status === "running" ? BOOTSTRAP_ID : undefined),
  };
  return { store, github: async () => github, maxCostUsd: 5 } as unknown as NonNullable<
    ControlDeps["bootstrap"]
  >;
}

const KINDS = [
  ["a review", RUN_ID, JOB],
  [
    "a bootstrap",
    BOOTSTRAP_ID,
    { bootstrapId: BOOTSTRAP_ID, installationId: 1, repo: "acme/shop" },
  ],
] as const;

function setup(runId: string = RUN_ID, job: unknown = JOB) {
  const h = harness();
  const runs = { lastCapped: async () => undefined, markCapped: async () => undefined };
  h.deps.spend = { store: { ...ledger, ...runs }, budgets: budgetsSchema.parse({}) };
  if (runId === BOOTSTRAP_ID) h.deps.bootstrap = bootstrapDeps();
  const settings = { ...SETTINGS, shadow: true };
  const keys = runKeys(runId);
  const run = {
    ...h,
    keys,
    prepare: () =>
      runCommand(
        h.deps,
        {
          command: "prepare",
          executionArn: EXECUTION,
          job: JSON.stringify(job),
          taskToken: "t",
        },
        settings,
      ),
    /** The workflow's fail step, after a step failed with `error`. */
    fail: (error: string) =>
      runCommand(h.deps, { command: "fail", executionArn: EXECUTION, error }, settings),
    /** Each try fails after it reserved, as the checkout's upload does. */
    breakUpload() {
      h.deps.store.putFile = async () => {
        throw new Error("the upload failed");
      };
    },
    /** A newer push stopped the execution: its task tokens are dead. */
    stop() {
      h.deps.executionStatus = async () => "ABORTED";
      const refuse = async () => {
        throw dead();
      };
      Object.assign(h.deps.tokens, { succeed: refuse, fail: refuse });
    },
    /** The row as a version before NIC-2475 left it: nothing says prepare finished. */
    unmarked: () =>
      db
        .update(spendLedger)
        .set({ settleFacts: sql`null` })
        .where(eq(spendLedger.runId, runId)),
    async row() {
      const [row] = await db.select().from(spendLedger).where(eq(spendLedger.runId, runId));
      return row;
    },
    /** What the run costs once the reconciler has settled it: undefined when nothing is reserved. */
    async settledLater() {
      const row = await run.row();
      if (row === undefined) return undefined;
      const now = new Date(row.createdAt.getTime() + 7 * HOUR);
      const spend = { store: ledger, budgets: budgetsSchema.parse({}) };
      await settleStaleSpend(spend, h.deps.store, now, () => undefined, 6 * HOUR);
      const settled = await run.row();
      if (settled === undefined) return undefined;
      expect(settled.settled).toBe(true);
      return Number(settled.costUsd);
    },
  };
  return run;
}

describe.each(KINDS)("%s that never got past prepare (NIC-2478)", (_, runId, job) => {
  it.each([PREPARE_FAILED, HEARTBEAT])("keeps nothing reserved once it failed: %s", async (e) => {
    const t = setup(runId, job);
    t.breakUpload();
    await t.prepare();
    expect(await t.row()).toMatchObject({ settled: false, batches: 1 });
    await t.fail(e);
    expect(await t.row()).toBeUndefined();
  });

  it("keeps nothing reserved when it was stopped and its try failed", async () => {
    const t = setup(runId, job);
    t.breakUpload();
    t.stop();
    await t.prepare();
    expect(await t.row()).toBeUndefined();
  });

  it("costs nothing when it was stopped and its try finished", async () => {
    const t = setup(runId, job);
    t.stop();
    await t.prepare();
    expect(await t.row()).toMatchObject({ settled: false, batches: 1 });
    expect(await t.settledLater()).toBe(0);
  });

  it("costs nothing when prepare finished but couldn't report it, then failed", async () => {
    const t = setup(runId, job);
    await t.prepare();
    await t.fail(PREPARE_FAILED);
    expect(await t.row()).toMatchObject({ settled: false, batches: 1 });
    expect(await t.settledLater()).toBe(0);
  });

  it("costs nothing when prepare finished but never reported, and timed out", async () => {
    const t = setup(runId, job);
    await t.prepare();
    await t.fail(HEARTBEAT);
    expect(await t.row()).toMatchObject({ settled: false, batches: 1 });
    expect(await t.settledLater()).toBe(0);
  });

  it("logs a release that failed, and still fails the run", async () => {
    const t = setup(runId, job);
    t.breakUpload();
    await t.prepare();
    (t.deps.spend as NonNullable<ControlDeps["spend"]>).store.release = async () => {
      throw new Error("the database is down");
    };
    await t.fail(PREPARE_FAILED);
    expect(t.logs).toEqual(expect.arrayContaining(["reservation not released", "failed"]));
    expect(await t.settledLater()).toBeUndefined();
  });

  it("keeps nothing reserved when it was stopped between two tries (NIC-2486)", async () => {
    const t = setup(runId, job);
    t.breakUpload();
    await t.prepare();
    // No try, and no fail step, runs after this.
    t.stop();
    expect(await t.row()).toMatchObject({ settled: false, batches: 1 });
    expect(await t.settledLater()).toBeUndefined();
  });

  it("counts a row that an older version reserved (NIC-2486)", async () => {
    const t = setup(runId, job);
    t.breakUpload();
    await t.prepare();
    await t.unmarked();
    // A retry on this version, with the same plan, doesn't make it one of its own.
    await t.prepare();
    t.stop();
    expect(await t.settledLater()).toBeGreaterThan(0);
  });

  it("starts no batch when a try finishes after the reconciler dropped it (NIC-2486)", async () => {
    const t = setup(runId, job);
    const { store } = t.deps;
    const putText = store.putText.bind(store);
    let dropped = false;
    store.putText = async (key, ...rest) => {
      if (key === t.keys.prepared) {
        expect(await t.settledLater()).toBeUndefined();
        dropped = true;
      }
      return putText(key, ...rest);
    };
    await t.prepare();
    expect(dropped).toBe(true);
    expect(t.tokens.succeeded).toEqual([]);
    expect(t.tokens.failed).toHaveLength(1);
    expect(await t.row()).toBeUndefined();
  });

  it.each([
    ["now", async () => undefined],
    ["prepared by the old version", (t: ReturnType<typeof setup>) => t.unmarked()],
  ])("keeps its reservation once a batch started: %s", async (_when, age) => {
    for (const end of ["failed", "stopped"]) {
      await db.delete(spendLedger);
      const t = setup(runId, job);
      await t.prepare();
      await age(t);
      await t.deps.store.putText(t.keys.batchUrls(0), "{}");
      if (end === "failed") {
        await t.fail(HEARTBEAT);
      } else {
        // A duplicate try that fails once the execution was stopped.
        t.breakUpload();
        t.stop();
        await t.prepare();
      }
      expect(await t.row(), end).toMatchObject({ settled: false, batches: 1 });
      expect(await t.settledLater(), end).toBeGreaterThan(0);
    }
  });
});

describe("a prepare try still running after its run failed (NIC-2478)", () => {
  it("fails at its last write", async () => {
    const t = setup();
    const putFile = t.deps.store.putFile.bind(t.deps.store);
    t.deps.store.putFile = async (...args) => {
      // It has reserved; its run fails meanwhile.
      await t.fail(HEARTBEAT);
      expect(await t.row()).toBeUndefined();
      return putFile(...args);
    };
    await t.prepare();
    expect(t.tokens.succeeded).toEqual([]);
    expect(t.tokens.failed).toHaveLength(1);
    expect(await t.row()).toBeUndefined();
  });
});

it("leaves another run's row, and another tenant's, as they are (NIC-2478)", async () => {
  const t = setup();
  t.breakUpload();
  await t.prepare();
  const own = await t.row();
  if (own === undefined) throw new Error("nothing reserved");
  const other = "7d1f0c3e-1a2b-4c5d-8e9f-0a1b2c3d4e5f";
  await db.insert(spendLedger).values({ ...own, runId: other });
  await t.fail(PREPARE_FAILED);
  expect((await db.select().from(spendLedger)).map((row) => row.runId)).toEqual([other]);

  await db
    .insert(tenants)
    .values({ id: OTHER_TENANT, login: "other", accountType: "Organization" });
  await db.insert(spendLedger).values({ ...own, tenantId: OTHER_TENANT });
  await t.fail(PREPARE_FAILED);
  expect(await t.row()).toMatchObject({ tenantId: OTHER_TENANT, settled: false });
});

describe("a run stopped on docker compose (NIC-2480)", () => {
  /** A batch whose sandbox started; it leaves an output unless it was cut off. */
  type Batch = (t: ReturnType<typeof setup>, index: number, stop: () => void) => Promise<void>;
  const started: Batch = (t, index) => t.deps.store.putText(t.keys.batchUrls(index), "{}");

  /** Runs the compose workflow; `during` may stop it. */
  async function compose(options: { stopInPrepare?: boolean; batch?: Batch; broken?: string }) {
    const t = setup();
    let status = "RUNNING";
    const stop = () => {
      status = "ABORTED";
    };
    const clone = t.deps.clone.bind(t.deps);
    if (options.stopInPrepare === true) {
      t.deps.clone = async (...args) => {
        // A second push.
        stop();
        return clone(...args);
      };
    }
    const getText = t.deps.store.getText.bind(t.deps.store);
    t.deps.store.getText = async (key) => {
      if (options.broken !== undefined && key.endsWith(options.broken)) throw new Error("S3");
      return getText(key);
    };
    const batches: number[] = [];
    await runExecution(
      {
        control: t.deps,
        executions: { status: async () => status, finish: async () => undefined },
        runBatch: async ({ index }: { index: number }) => {
          batches.push(index);
          await options.batch?.(t, index, stop);
        },
        settings: SETTINGS,
        maxConcurrency: 1,
        attempts: 1,
        owner: "runner",
        runnerAlive: async () => false,
        sleep: async () => undefined,
      } as unknown as Parameters<typeof runExecution>[0],
      { arn: EXECUTION, input: JOB },
    );
    return { t, batches };
  }

  it("costs nothing, and adds no batch to the average, when no batch started", async () => {
    const { t, batches } = await compose({ stopInPrepare: true });
    expect(batches).toEqual([]);
    expect(await t.row()).toMatchObject({ settled: true, costUsd: "0.0000", reviewBatches: 0 });
    expect(t.logs).toContain("not posted");
  });

  it("costs nothing for a batch that still waited for its credential", async () => {
    const { t, batches } = await compose({ batch: async (_t, _index, stop) => stop() });
    expect(batches).toEqual([0]);
    expect(await t.row()).toMatchObject({ settled: true, costUsd: "0.0000", reviewBatches: 0 });
  });

  it("counts a batch that was cut off, but not in the average", async () => {
    const { t } = await compose({
      batch: async (h, index, stop) => {
        await started(h, index, stop);
        stop();
      },
    });
    expect(await t.row()).toMatchObject({ settled: true, costUsd: "0.2700", reviewBatches: 0 });
  });

  it("leaves out the verifier's batch when only that one never started", async () => {
    const { t, batches } = await compose({
      batch: async (h, index, stop) => {
        await started(h, index, stop);
        await h.deps.store.putText(
          h.keys.batchOutput(index),
          JSON.stringify(output({ findings: [finding({ severity: "blocking" })] })),
        );
        const putText = h.deps.store.putText.bind(h.deps.store);
        h.deps.store.putText = async (key, body) => {
          // Stopped once the verifier is planned.
          if (key === h.keys.prepared) stop();
          return putText(key, body);
        };
      },
    });
    expect(batches).toEqual([0]);
    const row = await t.row();
    expect(row).toMatchObject({ settled: true, batches: 2, reviewBatches: 0 });
    expect(row?.costUsd).toBe("0.2700");
  });

  it("costs nothing when the verifier's plan failed, so post never ran", async () => {
    const options: Parameters<typeof compose>[0] = { stopInPrepare: true, broken: "output.json" };
    const { t } = await compose(options);
    expect(t.logs).toContain("failed");
    expect(await t.row()).toMatchObject({ settled: false });
    delete options.broken;
    expect(await t.settledLater()).toBe(0);
  });

  it("still counts a batch without a record when the run wasn't stopped", async () => {
    const { t } = await compose({});
    expect(await t.row()).toMatchObject({ settled: true, costUsd: "0.2700", reviewBatches: 0 });
  });

  it("leaves the run to the reconciler when the record can't be read", async () => {
    const { t } = await compose({ stopInPrepare: true, broken: "never-started.json" });
    expect(await t.row()).toMatchObject({ settled: false, costUsd: "0.6000" });
  });
});
