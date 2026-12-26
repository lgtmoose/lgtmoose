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
import type { ControlDeps } from "./ports.js";
import { PREPARE_FAILED, runCommand } from "./run.js";
import { settleStaleSpend } from "./spend.js";
import {
  EXECUTION,
  harness,
  JOB,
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
    /** What the run costs once the reconciler has settled it. */
    async settledLater() {
      const row = await run.row();
      if (row === undefined) return undefined;
      const now = new Date(row.createdAt.getTime() + 7 * HOUR);
      const spend = { store: ledger, budgets: budgetsSchema.parse({}) };
      await settleStaleSpend(spend, h.deps.store, now, () => undefined, 6 * HOUR);
      const settled = await run.row();
      expect(settled?.settled).toBe(true);
      return Number(settled?.costUsd);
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

  it("logs a release that failed, and still fails the run", async () => {
    const t = setup(runId, job);
    t.breakUpload();
    await t.prepare();
    (t.deps.spend as NonNullable<ControlDeps["spend"]>).store.release = async () => {
      throw new Error("the database is down");
    };
    await t.fail(PREPARE_FAILED);
    expect(t.logs).toEqual(expect.arrayContaining(["reservation not released", "failed"]));
    expect(await t.settledLater()).toBeGreaterThan(0);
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
