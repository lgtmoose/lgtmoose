/** A retried prepare step's reservation (NIC-2475): whole prepare runs on a real spend ledger. */
import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import { budgetsSchema } from "@lgtmoose/config";
import { postgresSpend, spendLedger, type Database } from "@lgtmoose/db";
import { MIGRATIONS_FOLDER } from "@lgtmoose/db/migrate";
import { runKeys } from "@lgtmoose/pipeline";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { WorkflowJob } from "./job.js";
import { prepare } from "./prepare.js";
import {
  commit,
  EXECUTION,
  finding,
  git,
  harness,
  headSha,
  HOOK_TIMEOUT,
  JOB,
  output,
  RUN_ID,
  setHeadSha,
  SETTINGS,
  TOTAL,
  useRepository,
  work,
} from "./testing/workflow-harness.js";
import { planVerification } from "./verify.js";

useRepository();

const client = new PGlite({ extensions: { vector } });
const db = drizzle(client) as unknown as Database;
const ledger = postgresSpend(db);
/** A standard-tier review batch, at the default tokens: 60k in and 6k out. */
const BATCH = 0.27;

/** The PR's heads: `small` makes one review batch, `big` three. */
let small: string;
let big: string;

beforeAll(async () => {
  await migrate(drizzle(client), { migrationsFolder: MIGRATIONS_FOLDER });
}, 60_000);
afterAll(() => client.close());
beforeEach(async () => {
  await db.delete(spendLedger);
  small = headSha;
  const lines = Array.from({ length: 1500 }, (_, n) => `export const value${n} = ${n} * 2;`);
  big = await commit(
    Object.fromEntries(["a", "b"].map((name) => [`src/${name}/big.ts`, `${lines.join("\n")}\n`])),
    "big",
  );
  await git(work, "push", "--quiet", "origin", "HEAD:refs/heads/feature");
}, HOOK_TIMEOUT);

function setup(budgets: unknown = {}) {
  const h = harness();
  // The harness's review runs aren't in the database.
  const runs = { lastCapped: async () => undefined, markCapped: async () => undefined };
  h.deps.spend = { store: { ...ledger, ...runs }, budgets: budgetsSchema.parse(budgets) };
  return h;
}
type Harness = ReturnType<typeof setup>;

const run = (h: Harness, head: string, job: WorkflowJob = JOB) => {
  setHeadSha(head);
  return prepare(h.deps, job, EXECUTION, SETTINGS);
};
/** A try that fails after it reserved, as the checkout's upload does. */
async function failedTry(h: Harness, head: string, job?: WorkflowJob) {
  const putFile = h.deps.store.putFile.bind(h.deps.store);
  h.deps.store.putFile = async () => {
    throw new Error("the upload failed");
  };
  await expect(run(h, head, job)).rejects.toThrow("the upload failed");
  h.deps.store.putFile = putFile;
}
async function row() {
  const rows = await db.select().from(spendLedger).where(eq(spendLedger.runId, RUN_ID));
  const [found] = rows;
  if (found === undefined) return undefined;
  const { costUsd, batches, dispatched, settleFacts } = found;
  return {
    costUsd: Number(costUsd),
    batches,
    indices: dispatched.map((batch) => batch.index),
    review: settleFacts?.review,
  };
}
const reserved = (count: number) => {
  const indices = Array.from({ length: count }, (_, index) => index);
  return { costUsd: Number((count * BATCH).toFixed(4)), batches: count, indices, review: indices };
};

describe("a prepare step retried after it reserved (NIC-2475)", () => {
  it.each([
    ["more batches", () => [small, big], 3],
    ["fewer batches", () => [big, small], 1],
    ["the same batches", () => [big, big], 3],
  ])("reserves what the retry plans: %s", async (_, heads, count) => {
    const [first = "", second = ""] = heads();
    const h = setup();
    await failedTry(h, first);
    expect((await run(h, second)).batches).toHaveLength(count);
    expect(await row()).toEqual(reserved(count));
  });

  it.each([
    ["runs a day", { perPullRequest: { runsPerDay: 1 } }],
    ["cost a day", { perPullRequest: { costPerDayUsd: 1 } }],
    ["cost a month for the repository", { perRepoMonthlyUsd: 1 }],
    ["cost a month", { monthlyUsd: 1 }],
  ])("doesn't count its first try against the cap on %s", async (_, budgets) => {
    // Room for one try's three batches ($0.81), not for two tries'.
    const h = setup(budgets);
    await failedTry(h, big);
    const retried = await run(h, big);
    expect(retried.superseded).toBe(false);
    expect(retried.batches).toHaveLength(3);
    expect(await row()).toEqual(reserved(3));
  });

  it("still counts other runs against the cap", async () => {
    const h = setup({ monthlyUsd: 1 });
    await failedTry(h, big);
    const other = "7d1f0c3e-1a2b-4c5d-8e9f-0a1b2c3d4e5f";
    await ledger.reserve(other, { repo: "acme/shop", prNumber: 8 }, new Date(), () => ({
      costUsd: 0.4,
      batches: 1,
    }));
    expect((await run(h, big)).batches).toHaveLength(2);
    expect(await row()).toMatchObject({ costUsd: 0.54, indices: [0, 1] });
  });

  it("leaves nothing reserved when the retry ends with nothing to run", async () => {
    const h = setup();
    await failedTry(h, big);
    // A newer push has its own execution.
    const retried = await prepare(h.deps, { ...JOB, headSha: small }, EXECUTION, SETTINGS);
    expect(retried).toMatchObject({ superseded: true, batches: [] });
    expect(await row()).toBeUndefined();
  });

  it("leaves nothing reserved when the retry posts a review with no batch to run", async () => {
    // The PR's change is undone: nothing to review, but the run isn't turned away.
    await git(work, "checkout", "--quiet", "-b", "undone", small);
    const undone = await commit({ "src/total.ts": TOTAL }, "undo");
    const h = setup();
    await failedTry(h, big);
    expect(await run(h, undone)).toMatchObject({ superseded: false, batches: [] });
    expect(await row()).toBeUndefined();
  });

  it("reserves a draft's batches at the commit the retry reviews", async () => {
    const h = setup();
    const github = h.deps.github.bind(h.deps);
    h.deps.github = async (installationId) => {
      const access = await github(installationId);
      const pull: typeof access.reader.pull = async (target) => ({
        ...(await access.reader.pull(target)),
        draft: true,
      });
      return { ...access, reader: { ...access.reader, pull } };
    };
    const job = { ...JOB, headSha: small, requested: "review" as const, actor: "lead" };
    await failedTry(h, small, job);
    expect((await run(h, big, job)).batches).toHaveLength(3);
    expect(await row()).toEqual(reserved(3));
  });

  it("reserves the verifier's batch, not taken for one the first try reserved", async () => {
    const h = setup();
    await failedTry(h, big);
    await run(h, small);
    h.objects.set(
      runKeys(RUN_ID).batchOutput(0),
      JSON.stringify(output({ findings: [finding({ severity: "blocking" })] })),
    );
    // Index 1 was a review batch of the first try's.
    expect((await planVerification(h.deps, RUN_ID, SETTINGS)).batches).toEqual([{ index: 1 }]);
    const after = await row();
    expect(after).toMatchObject({ batches: 2, indices: [0, 1], review: [0] });
    expect(after?.costUsd).toBeGreaterThan(BATCH);
  });

  it("replaces a try's reservation that failed on its last write but one", async () => {
    const h = setup();
    const setPlan = h.deps.runs.setPlan.bind(h.deps.runs);
    h.deps.runs.setPlan = async () => {
      throw new Error("the database is down");
    };
    await expect(run(h, small)).rejects.toThrow("the database is down");
    h.deps.runs.setPlan = setPlan;
    await run(h, big);
    expect(await row()).toEqual(reserved(3));
  });
});

describe("a try that overlaps its retry (NIC-2475)", () => {
  /** Starts a try at `head`, held at `at` until `go`. */
  async function held(h: Harness, head: string, at: "clone" | "upload") {
    let go: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (go = resolve));
    let arrived: () => void = () => undefined;
    const there = new Promise<void>((resolve) => (arrived = resolve));
    const wait = async () => {
      arrived();
      await gate;
    };
    const deps = {
      ...h.deps,
      ...(at === "clone"
        ? {
            clone: async (options: Parameters<typeof h.deps.clone>[0]) => {
              await wait();
              return h.deps.clone(options);
            },
          }
        : {
            store: {
              ...h.deps.store,
              putFile: async (...args: Parameters<typeof h.deps.store.putFile>) => {
                await wait();
                return h.deps.store.putFile(...args);
              },
            },
          }),
    };
    setHeadSha(head);
    const done = prepare(deps, JOB, EXECUTION, SETTINGS).then(
      () => "done",
      (error: unknown) => String(error),
    );
    await there;
    return { go, done };
  }

  it("can't replace the reservation once the retry has finished", async () => {
    const h = setup();
    const late = await held(h, small, "clone");
    await run(h, big);
    late.go();
    await late.done;
    expect(await row()).toMatchObject({ costUsd: 0.81, indices: [0, 1, 2] });
  });

  it("can't drop the reservation once the retry has finished", async () => {
    const h = setup();
    await run(h, big);
    await prepare(h.deps, { ...JOB, headSha: small }, EXECUTION, SETTINGS);
    expect(await row()).toEqual(reserved(3));
  });

  it("fails rather than run batches another try's reservation took the place of", async () => {
    const h = setup();
    const first = await held(h, big, "upload");
    const second = await held(h, small, "upload");
    first.go();
    expect(await first.done).toContain("other batches");
    second.go();
    expect(await second.done).toBe("done");
    expect(await row()).toEqual(reserved(1));
  });

  it("keeps two tries and another run under a cap together", async () => {
    const h = setup({ monthlyUsd: 1 });
    const tries = await Promise.all([held(h, big, "upload"), held(h, big, "upload")]);
    const other = await ledger.reserve(
      "7d1f0c3e-1a2b-4c5d-8e9f-0a1b2c3d4e5f",
      { repo: "acme/shop", prNumber: 8 },
      new Date(),
      (snapshot) => {
        expect(snapshot.monthUsd).toBeCloseTo(0.81);
        return undefined;
      },
    );
    expect(other.decision).toBeUndefined();
    for (const { go } of tries) go();
    expect(await Promise.all(tries.map(({ done }) => done))).toEqual(["done", "done"]);
    expect(await row()).toEqual(reserved(3));
  });
});
