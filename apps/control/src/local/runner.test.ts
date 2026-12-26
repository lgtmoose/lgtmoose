import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import { budgetsSchema, type Budgets } from "@lgtmoose/config";
import type { ReviewJob } from "@lgtmoose/core";
import {
  PostgresQueue,
  postgresArtifactStore,
  postgresExecutions,
  postgresRunners,
  pendingReplies,
  postgresSpend,
  pullRequests,
  reviewRuns,
  spendLedger,
} from "@lgtmoose/db";
import { MIGRATIONS_FOLDER } from "@lgtmoose/db/migrate";
import { cloneAtSha } from "@lgtmoose/git";
import { runKeys, type BatchOutput, type PullRequest } from "@lgtmoose/pipeline";
import { GitHubError, ShadowPoster } from "@lgtmoose/poster";
import { eq } from "drizzle-orm";
import { findings as findingRows } from "@lgtmoose/db";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { drizzleFindingStore, drizzleRunStore, tarArchive } from "../aws.js";
import { leaseKey } from "../credentials.js";
import { drizzleDispatchStore } from "../dispatch-aws.js";
import type { ControlDeps } from "../ports.js";
import { drizzleReconcileStore } from "../reconcile-aws.js";
import { reconcile, type InstallationGitHub } from "../reconcile.js";
import { drizzleReplyStore } from "../replies-aws.js";
import { settleStaleSpend } from "../spend.js";
import {
  DEAD_QUEUE,
  JOBS_QUEUE,
  RUNNER_CRASHED,
  RUNNER_RESTARTED,
  createRunner,
} from "./runner.js";
import { dockerBatchRunner } from "./sandbox.js";
import { queueSender } from "./services.js";
import type { BatchRunner } from "./workflow.js";

const exec = promisify(execFile);

// The migrations create the vector extension (for learnings).
const client = new PGlite({ extensions: { vector } });
const db = drizzle(client);

// PGlite starts slowly, and more slowly while turbo runs other packages alongside.
beforeAll(async () => {
  await migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });
}, 60_000);

afterAll(async () => {
  await client.close();
});

let root: string;
let work: string;
let remote: string;
let baseSha: string;
let headSha: string;

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await exec("git", ["-C", cwd, ...args], { encoding: "utf8" });
  return stdout.trim();
}

async function commit(files: Record<string, string>, message: string): Promise<string> {
  for (const [path, text] of Object.entries(files)) {
    await mkdir(dirname(join(work, path)), { recursive: true });
    await writeFile(join(work, path), text);
  }
  await git(work, "add", "--all");
  await git(work, "commit", "--quiet", "-m", message);
  await git(work, "push", "--quiet", "--force", "--all", "origin");
  return git(work, "rev-parse", "HEAD");
}

const TOTAL = [
  "export function total(items: Item[]): number {",
  "  let sum = 0;",
  "  for (let i = 0; i < items.length; i++) {",
  "    sum += items[i].price;",
  "  }",
  "  return sum;",
  "}",
  "",
].join("\n");

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "lgtmoose-runner-"));
  work = join(root, "work");
  remote = join(root, "remote.git");
  await exec("git", ["init", "--quiet", "--bare", "--initial-branch=main", remote]);
  for (const key of ["uploadpack.allowFilter", "uploadpack.allowAnySHA1InWant"]) {
    await git(remote, "config", key, "true");
  }
  await exec("git", ["init", "--quiet", "--initial-branch=main", work]);
  for (const [key, value] of [
    ["user.name", "Fixture"],
    ["user.email", "fixture@example.com"],
    ["commit.gpgsign", "false"],
  ] as const) {
    await git(work, "config", key, value);
  }
  await git(work, "remote", "add", "origin", remote);
  baseSha = await commit({ "src/total.ts": TOTAL }, "base");
  await git(work, "checkout", "--quiet", "-b", "feature");
  headSha = await commit(
    { "src/total.ts": TOTAL.replace("i < items.length; i++", "i < items.length - 1; i++") },
    "head",
  );
}, 30_000);

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const store = postgresArtifactStore(db);

/** The sandbox stand-in: one blocking finding on the changed loop, like a real reviewer's. */
const reviewer: BatchRunner = async ({ runId, index }) => {
  const output: BatchOutput = {
    version: 1,
    index,
    findings: [
      {
        rule_category: "correctness",
        severity: "blocking",
        path: "src/total.ts",
        line: 3,
        side: "RIGHT",
        title: "Loop skips the last item",
        body: "The bound drops the last item from the total.",
        evidence: "for (let i = 0; i < items.length - 1; i++) {",
      },
    ],
    transcriptKeys: [],
  };
  await store.putText(runKeys(runId).batchOutput(index), JSON.stringify(output));
};

/** Each test gets its own PR number, so runs in the shared database don't meet. */
let nextPr = 100;

function setup(
  options: {
    runBatch?: BatchRunner;
    maxConcurrency?: number;
    maxExecutions?: number;
    attempts?: number;
    stopping?: AbortSignal;
    /** Every wait the workflow asks for, in order. */
    sleep?: (ms: number) => Promise<void>;
    /** GitHub as the recheck's writes need it: comment IDs, threads and a conversation writer. */
    github?: Partial<Awaited<ReturnType<ControlDeps["github"]>>>;
    /** Wraps the finding store, to make its writes fail. */
    findings?: (store: ControlDeps["findings"]) => ControlDeps["findings"];
    /** Replies and explains are answered, on a draft while this says so. */
    draft?: () => boolean;
    /** The spend ledger, with the file's budgets (none: no caps). */
    spend?: boolean;
    /** The budgets each execution reads as it starts (NIC-1408). */
    budgets?: () => Promise<Budgets>;
    /** A push's wait, read as each batch of jobs is dispatched (NIC-1408). */
    pushDebounceSeconds?: () => Promise<number>;
  } = {},
) {
  const prNumber = nextPr++;
  const logs: { message: string; fields?: Record<string, unknown> }[] = [];
  const log = (message: string, fields?: Record<string, unknown>) => {
    logs.push({ message, ...(fields === undefined ? {} : { fields }) });
  };
  const pull = (): PullRequest => ({
    title: "Fix totals",
    body: "Small fix.",
    author: "dev",
    headSha,
    headRef: "feature",
    baseSha,
    baseRef: "main",
    state: "open",
    ...(options.draft?.() === true ? { draft: true } : {}),
  });
  const control: ControlDeps = {
    store,
    runs: drizzleRunStore(db),
    findings: (options.findings ?? ((store) => store))(drizzleFindingStore(db)),
    // Prepare and post report back to Step Functions only on AWS.
    tokens: { succeed: async () => undefined, fail: async () => undefined },
    async github() {
      return {
        reader: { pull: async () => pull(), comments: async () => [] },
        threads: { reviewThreads: async () => [] },
        token: async () => "",
        poster: (runId) =>
          new ShadowPoster({ store: { put: (key, body) => store.putText(key, body) }, runId }),
        ...options.github,
      };
    },
    clone: cloneAtSha,
    cloneUrl: () => pathToFileURL(remote).href,
    async workDir() {
      const dir = await mkdtemp(join(root, "task-"));
      return { dir, remove: () => rm(dir, { recursive: true, force: true }) };
    },
    archive: tarArchive,
    log,
    ...(options.draft === undefined ? {} : { replies: drizzleReplyStore(db) }),
    ...(options.spend === true
      ? { spend: { store: postgresSpend(db), budgets: budgetsSchema.parse({}) } }
      : {}),
  };
  const jobs = new PostgresQueue(db, JOBS_QUEUE);
  const dead = new PostgresQueue(db, DEAD_QUEUE);
  const executions = postgresExecutions(db);
  const owner = `runner-${prNumber}`;
  const runner = createRunner({
    jobs,
    dead,
    executions,
    dispatchStore: drizzleDispatchStore(db),
    ...(options.pushDebounceSeconds === undefined
      ? {}
      : { pushDebounceSeconds: options.pushDebounceSeconds }),
    workflow: {
      control,
      // Each execution's deps, with the budgets it reads as it starts (NIC-1408).
      ...(options.budgets === undefined
        ? {}
        : {
            forExecution: async () => {
              const budgets = await options.budgets?.();
              if (budgets === undefined || control.spend === undefined) throw new Error("no spend");
              return {
                control: { ...control, spend: { ...control.spend, budgets } },
                settings: { model: "", batchTimeoutMs: 60_000 },
              };
            },
          }),
      runBatch: options.runBatch ?? reviewer,
      settings: {
        model: "",
        batchTimeoutMs: 60_000,
        ...(options.draft === undefined ? {} : { maxReplyJudgements: 10, maxExplanations: 10 }),
      },
      maxConcurrency: options.maxConcurrency ?? 2,
      attempts: options.attempts ?? 1,
      ...(options.stopping === undefined ? {} : { stopping: options.stopping }),
      sleep: options.sleep ?? (async () => undefined),
      runnerAlive: async () => false,
    },
    owner,
    staleMs: 60_000,
    maxExecutions: options.maxExecutions ?? 2,
    log,
  });
  const job = (overrides: Partial<ReviewJob> = {}): ReviewJob => ({
    kind: "pr_opened",
    deliveryId: `delivery-${prNumber}-${Math.random()}`,
    installationId: 1,
    repo: "acme/shop",
    prNumber,
    headSha,
    actor: "dev",
    receivedAt: new Date().toISOString(),
    eventAt: new Date().toISOString(),
    ...overrides,
  });
  /** What the gateway does with a verified delivery (`postgresJobQueue`). */
  const deliver = (queued: ReviewJob) =>
    jobs.send({
      groupId: `${queued.repo}#${queued.prNumber}`,
      dedupeId: queued.deliveryId,
      body: JSON.stringify(queued),
    });
  /** Ticks until the runner has nothing left to do. */
  const drain = async () => {
    for (let round = 0; round < 10; round += 1) {
      const { jobs: taken, started } = await runner.tick();
      await runner.idle();
      if (taken === 0 && started === 0) return;
    }
    throw new Error("the runner didn't settle");
  };
  const runsOfPr = () =>
    db
      .select({ status: reviewRuns.status, executionArn: reviewRuns.executionArn })
      .from(reviewRuns)
      .where(eq(reviewRuns.executionArn, executions.arnOf(executionNameFor(prNumber))));
  return {
    prNumber,
    control,
    runner,
    jobs,
    dead,
    executions,
    owner,
    logs,
    job,
    deliver,
    drain,
    runsOfPr,
  };
}

/** Shadow records the post step wrote, of one kind (`review`, `check-run`…). */
async function shadowRecords(what: string): Promise<Record<string, unknown>[]> {
  const result = (await client.query<{ key: string; body: Buffer }>(
    `select key, body from artifacts where key like 'shadow/%' and key like '%-${what}.json'`,
  )) as { rows: { key: string; body: Buffer | Uint8Array }[] };
  return result.rows.map(
    (row) => JSON.parse(Buffer.from(row.body).toString("utf8")) as Record<string, unknown>,
  );
}

/** The execution name the dispatcher gives a PR's head (see `executionName`). */
let executionNameFor: (prNumber: number) => string = () => "";

beforeAll(async () => {
  const { executionName } = await import("../dispatch.js");
  executionNameFor = (prNumber) => executionName("acme/shop", prNumber, headSha);
});

describe("the compose runner", () => {
  it("takes a delivered job through dispatch, prepare, the batch and post", async () => {
    const t = setup();
    await t.deliver(t.job());
    await t.drain();

    const arn = t.executions.arnOf(executionNameFor(t.prNumber));
    expect(await t.executions.status(arn)).toBe("SUCCEEDED");
    expect(await t.runsOfPr()).toEqual([{ status: "succeeded", executionArn: arn }]);
    // The review the blocking finding asked for, recorded in shadow mode.
    const reviews = await shadowRecords("review");
    const ours = reviews.filter(
      (record) => (record.pull as { pull?: number } | undefined)?.pull === t.prNumber,
    );
    expect(ours).toHaveLength(1);
    expect(ours[0]).toMatchObject({ event: "REQUEST_CHANGES" });
    // The job is done: nothing is waiting.
    expect(await t.jobs.receive(10, 60_000)).toEqual([]);
  }, 60_000);

  it("runs each execution with the budgets read as it starts (NIC-1408)", async () => {
    const capOf = async (t: ReturnType<typeof setup>) => {
      const [run] = await db
        .select({ spendCap: reviewRuns.spendCap })
        .from(reviewRuns)
        .where(eq(reviewRuns.executionArn, t.executions.arnOf(executionNameFor(t.prNumber))));
      return run?.spendCap;
    };
    // The file sets no caps; an owner's override sets a monthly cap of nothing.
    let reads = 0;
    const capped = setup({
      spend: true,
      budgets: async () => {
        reads += 1;
        return budgetsSchema.parse({ monthlyUsd: 0 });
      },
    });
    await capped.deliver(capped.job());
    await capped.drain();
    expect(reads).toBe(1);
    expect(await capOf(capped)).toBe("monthly");

    const file = setup({ spend: true });
    await file.deliver(file.job());
    await file.drain();
    expect(await capOf(file)).toBeNull();
  }, 60_000);

  it("fails the execution when its budgets can't be read (NIC-1408)", async () => {
    const t = setup({
      spend: true,
      budgets: async () => {
        throw new Error("The runtime settings are invalid: monthlyUsd");
      },
    });
    await t.deliver(t.job());
    await t.drain();
    const arn = t.executions.arnOf(executionNameFor(t.prNumber));
    expect(await t.executions.status(arn)).toBe("FAILED");
  }, 60_000);

  it("reads a push's wait as it dispatches, so an override applies to the next push (NIC-1408)", async () => {
    let reads = 0;
    const t = setup({
      pushDebounceSeconds: async () => {
        reads += 1;
        return 0;
      },
    });
    await t.deliver(t.job({ kind: "pr_updated" }));
    await t.drain();
    expect(reads).toBe(1);
    const arn = t.executions.arnOf(executionNameFor(t.prNumber));
    expect(await t.executions.status(arn)).toBe("SUCCEEDED");
  }, 60_000);

  it("starts one review for a redelivered job", async () => {
    const t = setup();
    const job = t.job();
    await t.deliver(job);
    // GitHub redelivers: same delivery ID, dropped by the queue.
    expect(await t.deliver(job)).toBe(false);
    // A second delivery for the same head: the dispatcher's execution name dedupes it.
    await t.deliver(t.job({ kind: "pr_ready" }));
    await t.drain();
    expect(await t.runsOfPr()).toHaveLength(1);
  }, 60_000);

  it("posts an incomplete review, not an approval, when a batch fails", async () => {
    const t = setup({
      runBatch: async () => {
        throw new Error("the sandbox died");
      },
    });
    await t.deliver(t.job());
    await t.drain();
    const arn = t.executions.arnOf(executionNameFor(t.prNumber));
    expect(await t.executions.status(arn)).toBe("SUCCEEDED");
    const reviews = (await shadowRecords("review")).filter(
      (record) => (record.pull as { pull?: number } | undefined)?.pull === t.prNumber,
    );
    expect(reviews).toHaveLength(1);
    expect(reviews[0]).not.toMatchObject({ event: "APPROVE" });
    expect(t.logs.map((entry) => entry.message)).toContain("batch failed");
  }, 60_000);

  it("dead-letters a message that isn't a job, and lets its PR's next job through", async () => {
    const t = setup();
    await t.jobs.send({ groupId: `acme/shop#${t.prNumber}`, dedupeId: "junk", body: "not json" });
    await t.runner.tick();
    const [letter] = await t.dead.receive(10, 60_000);
    expect(JSON.parse(letter?.body ?? "{}")).toMatchObject({ queue: JOBS_QUEUE, body: "not json" });
    expect(await t.jobs.receive(10, 60_000)).toEqual([]);
  });

  it("fails a run another runner process left running", async () => {
    const t = setup({
      runBatch: async () => {
        throw new Error("never reached");
      },
    });
    // Another runner took the execution, then its process stopped.
    const name = executionNameFor(t.prNumber);
    await t.executions.start(name, { ...t.job(), debounceSeconds: 0 });
    await t.executions.claim("a-runner-that-stopped", 100);
    expect(await t.runner.recover()).toBeGreaterThanOrEqual(1);
    expect(await t.executions.status(t.executions.arnOf(name))).toBe("FAILED");
    expect(t.logs.some((entry) => entry.fields?.error === RUNNER_RESTARTED)).toBe(true);
  }, 60_000);

  it("leaves a live runner's runs alone", async () => {
    const t = setup();
    const name = executionNameFor(t.prNumber);
    await t.executions.start(name, { ...t.job(), debounceSeconds: 0 });
    // Another runner, beating, runs it.
    await postgresRunners(db).register("a-live-runner", "host-b");
    await t.executions.claim("a-live-runner", 100);
    await t.runner.recover();
    const execution = await t.executions.get(t.executions.arnOf(name));
    expect(execution).toMatchObject({ status: "RUNNING", owner: "a-live-runner" });
  }, 60_000);

  it("ends a posted run posted on its last post attempt, though a recheck reply keeps failing", async () => {
    // Each inline comment gets an ID, as on GitHub, so the recheck has a thread to reply on.
    let nextComment = 7000;
    const writes: string[] = [];
    let closes = 0;
    const t = setup({
      attempts: 3,
      github: {
        threads: {
          reviewThreads: async () => [{ resolved: false, firstCommentId: 7000, id: "PRRT_1" }],
        },
        conversation: {
          reply: async () => {
            throw new GitHubError(502, "Bad Gateway", "POST", "/replies");
          },
          comment: async () => undefined,
          resolveThread: async (id) => {
            writes.push(`resolve ${id}`);
          },
        },
        poster: (runId) => {
          const shadow = new ShadowPoster({
            store: { put: (key, body) => store.putText(key, body) },
            runId,
          });
          const submit = shadow.submitReview.bind(shadow);
          shadow.submitReview = async (...args) => {
            const review = await submit(...args);
            return { ...review, commentIds: review.payload.comments.map(() => nextComment++) };
          };
          return shadow;
        },
      },
      // The first post attempt that closes a finding fails there, before the recheck's writes.
      findings: (inner) => ({
        ...inner,
        closeFixed: async (id, sha) => {
          closes += 1;
          if (closes === 1) throw new Error("the database went away");
          return (await inner.closeFixed?.(id, sha)) ?? "theirs";
        },
      }),
      runBatch: async ({ runId, index }) => {
        const input = JSON.parse(
          (await store.getText(runKeys(runId).batchInput(index))) ?? "{}",
        ) as {
          role?: string;
        };
        const output: BatchOutput =
          input.role === "recheck"
            ? {
                version: 1,
                index,
                verdicts: [
                  { id: "F1", confirmed: false, reason: "src/checkout.ts line 1 adds the item." },
                ],
                transcriptKeys: [],
              }
            : {
                version: 1,
                index,
                findings:
                  closes === 0 && nextComment === 7000
                    ? [
                        {
                          rule_category: "correctness",
                          severity: "blocking",
                          path: "src/total.ts",
                          line: 3,
                          side: "RIGHT",
                          title: "Loop skips the last item",
                          body: "The bound drops the last item from the total.",
                          evidence: "for (let i = 0; i < items.length - 1; i++) {",
                        },
                      ]
                    : [],
                transcriptKeys: [],
              };
        await store.putText(runKeys(runId).batchOutput(index), JSON.stringify(output));
      },
    });
    // The first review raises the finding.
    await t.deliver(t.job());
    await t.drain();
    expect(nextComment).toBe(7001);
    // The fix lands in another file: the next review's recheck closes it, and every reply to
    // its thread fails for now. Post attempt 1 fails before the writes, 2 leaves the reply to
    // the next, and 3 is the last: it gives the reply up and the run ends posted.
    headSha = await commit(
      { "src/checkout.ts": "export const items = (all: Item[]) => [...all, { price: 0 }];\n" },
      "fix in the caller",
    );
    await t.deliver(t.job({ kind: "pr_updated", headSha }));
    await t.drain();
    const arn = t.executions.arnOf(executionNameFor(t.prNumber));
    expect(await t.executions.status(arn)).toBe("SUCCEEDED");
    const messages = t.logs.map((entry) => entry.message);
    expect(messages.filter((message) => message === "post failed")).toHaveLength(2);
    expect(messages).toContain("recheck replies or resolves given up");
    const [row] = await db
      .select({ status: findingRows.status })
      .from(findingRows)
      .where(eq(findingRows.githubCommentId, 7000));
    expect(row?.status).toBe("fixed");
  }, 120_000);
});

describe("a run whose runner stopped (NIC-2486)", () => {
  const HOUR = 3_600_000;
  /** Two review batches and the walkthrough. */
  const RESERVED = 1.29;

  /**
   * Runs a review of three batches on a runner without a heartbeat, one at a time: once `batch`
   * has done its part of one, another runner takes the execution over. Then the first one's batch
   * never ends (`dead`), or it goes on, only slow.
   */
  async function takenOver(options: {
    batch?: (runId: string, index: number) => Promise<void>;
    dead?: boolean;
    /** A newer push stopped the execution before its runner did (NIC-2492). */
    stopped?: boolean;
    next?: (t: ReturnType<typeof setup>) => Promise<void>;
  }) {
    const files = Array.from({ length: 3 }, (_, file) => [
      `src/part${file}/list.ts`,
      Array.from({ length: 700 }, (_, n) => `export const v${n} = ${n};\n`).join(""),
    ]);
    headSha = await commit(Object.fromEntries(files) as Record<string, string>, "more");
    const next = setup({ spend: true });
    const started: number[] = [];
    let taken = () => undefined as void;
    const over = new Promise<void>((resolve) => (taken = resolve));
    const t = setup({
      spend: true,
      maxConcurrency: 1,
      runBatch: async ({ runId, index }) => {
        started.push(index);
        await options.batch?.(runId, index);
        if (started.length > 1) return;
        await options.next?.(next);
        const stoppedArn = next.executions.arnOf(executionNameFor(t.prNumber));
        if (options.stopped === true) await next.executions.stop(stoppedArn, "a newer push");
        await next.runner.recover();
        taken();
        if (options.dead === true) await new Promise(() => undefined);
      },
    });
    await t.deliver(t.job());
    await t.runner.tick();
    await over;
    if (options.dead !== true) await t.runner.idle();
    const arn = t.executions.arnOf(executionNameFor(t.prNumber));
    expect(await t.executions.status(arn)).toBe(options.stopped === true ? "ABORTED" : "FAILED");
    const [run] = await db.select().from(reviewRuns).where(eq(reviewRuns.executionArn, arn));
    const row = async () => {
      const [found] = await db
        .select()
        .from(spendLedger)
        .where(eq(spendLedger.runId, run?.id ?? ""));
      if (found === undefined) throw new Error("nothing reserved");
      return found;
    };
    const reserved = await row();
    // The reconciler, once the run is stale.
    const now = new Date(reserved.createdAt.getTime() + 7 * HOUR);
    const spend = { store: postgresSpend(db), budgets: budgetsSchema.parse({}) };
    await settleStaleSpend(spend, store, now, () => undefined, 6 * HOUR);
    const settled = await row();
    expect(settled).toMatchObject({ settled: true, batches: 3 });
    return { started, costUsd: Number(settled.costUsd), reviewBatches: settled.reviewBatches };
  }

  const start = (runId: string, index: number) =>
    store.putText(runKeys(runId).batchUrls(index), "{}");

  it.each([true, false])("costs nothing when it started no batch (dead: %s)", async (dead) => {
    // Its first batch still waits for a credential.
    const run = await takenOver({ dead });
    expect(run).toEqual({ started: [0], costUsd: 0, reviewBatches: 0 });
  });

  it.each([true, false])("counts a batch that left no output (dead: %s)", async (dead) => {
    const run = await takenOver({ dead, batch: start });
    // The reconciler counts it at the run's average, post at its own estimate.
    expect(run).toEqual({ started: [0], costUsd: dead ? RESERVED / 3 : 0.27, reviewBatches: 0 });
  });

  it("counts a batch at what it reported", async () => {
    const run = await takenOver({
      dead: true,
      async batch(runId, index) {
        await start(runId, index);
        const usage = { inputTokens: 1_000, outputTokens: 0 };
        const output = { version: 1, index, findings: [], transcriptKeys: [], usage };
        await store.putText(runKeys(runId).batchOutput(index), JSON.stringify(output));
      },
    });
    expect(run).toEqual({ started: [0], costUsd: 0.003, reviewBatches: 1 });
  });

  it("counts a batch the first runner starts just before the execution ends", async () => {
    let runId = "";
    const run = await takenOver({
      batch: async (id) => void (runId = id),
      async next(t) {
        const finish = t.executions.finish.bind(t.executions);
        t.executions.finish = async (...args) => {
          await start(runId, 0);
          await finish(...args);
        };
      },
    });
    expect(run).toEqual({ started: [0], costUsd: 0.27, reviewBatches: 0 });
  });

  it("counts every batch when the next runner couldn't end the execution's run", async () => {
    const run = await takenOver({
      dead: true,
      async next(t) {
        t.control.runs.failRun = async () => {
          throw new Error("the database went away");
        };
      },
    });
    expect(run.costUsd).toBe(RESERVED);
  });

  it("costs nothing for the batches of a run a newer push had stopped (NIC-2492)", async () => {
    const run = await takenOver({ dead: true, stopped: true });
    expect(run).toEqual({ started: [0], costUsd: 0, reviewBatches: 0 });
  });

  it.each([true, false])(
    "counts a batch that started in a run a newer push had stopped (dead: %s)",
    async (dead) => {
      const run = await takenOver({ dead, stopped: true, batch: start });
      expect(run).toEqual({ started: [0], costUsd: dead ? RESERVED / 3 : 0.27, reviewBatches: 0 });
    },
  );

  it("records nothing for a stopped run whose runner is alive (NIC-2492)", async () => {
    const run = await takenOver({
      dead: true,
      stopped: true,
      async next() {
        await postgresRunners(db).register(`runner-${nextPr - 1}`, "host-a");
      },
    });
    // The two review batches and the walkthrough: none left a record that it never started.
    expect(run.costUsd).toBe(RESERVED);
  });
});

describe("an execution its runner doesn't run (NIC-2492)", () => {
  /** Another runner took `t`'s PR's execution, then stopped. */
  async function orphaned(t: ReturnType<typeof setup>) {
    const name = executionNameFor(t.prNumber);
    await t.executions.start(name, { ...t.job(), debounceSeconds: 0 });
    await t.executions.claim(`${t.owner}-stopped`, 100);
    return t.executions.arnOf(name);
  }

  it("ends the others when ending one fails, and that one on the next pass", async () => {
    const t = setup();
    const first = await orphaned(t);
    const second = await orphaned(setup());
    const finish = t.executions.finish.bind(t.executions);
    let failures = 0;
    t.executions.finish = async (...args) => {
      if ([first, second].includes(args[0]) && failures++ === 0) {
        throw new Error("the database went away");
      }
      await finish(...args);
    };
    await t.runner.recover();
    const statuses = async () =>
      new Set(await Promise.all([first, second].map((arn) => t.executions.status(arn))));
    expect(await statuses()).toEqual(new Set(["FAILED", "RUNNING"]));
    await t.runner.recover();
    expect(await statuses()).toEqual(new Set(["FAILED"]));
  }, 60_000);

  it("ends one it took and never started, so its head can be reviewed again", async () => {
    const t = setup();
    const claim = t.executions.claim.bind(t.executions);
    t.executions.claim = async (...args) => {
      await claim(...args);
      throw new Error("the connection was lost after the commit");
    };
    await t.deliver(t.job());
    await expect(t.runner.tick()).rejects.toThrow("connection was lost");
    t.executions.claim = claim;
    const arn = t.executions.arnOf(executionNameFor(t.prNumber));
    // Until it ends, a job for the same head counts as its duplicate.
    await t.deliver(t.job());
    await t.drain();
    expect(await t.runsOfPr()).toEqual([]);
    expect(await t.executions.status(arn)).toBe("RUNNING");

    await t.runner.recover();
    expect(await t.executions.status(arn)).toBe("FAILED");
    const again = t.job();
    await t.deliver(again);
    await t.drain();
    const { executionName } = await import("../dispatch.js");
    const retry = executionName("acme/shop", t.prNumber, headSha, again.deliveryId);
    expect(await t.executions.status(t.executions.arnOf(retry))).toBe("SUCCEEDED");
  }, 60_000);

  it("leaves one it's just taking, runs or has just finished", async () => {
    let batches = 0;
    const t = setup({
      runBatch: async () => {
        batches += 1;
        await t.runner.recover();
      },
    });
    const claim = t.executions.claim.bind(t.executions);
    let recovered: Promise<number> | undefined;
    t.executions.claim = async (...args) => {
      const claimed = await claim(...args);
      // Its own from here on, and not started yet.
      if (claimed.length > 0) {
        recovered = t.runner.recover();
        await t.executions.status(claimed[0]?.arn ?? "");
      }
      return claimed;
    };
    // The last pass lists it just before it ends, and goes on once it has.
    const runningOf = t.executions.runningOf.bind(t.executions);
    const finish = t.executions.finish.bind(t.executions);
    let last: Promise<number> | undefined;
    t.executions.finish = async (...args) => {
      await new Promise<void>((listed) => {
        t.executions.runningOf = async (owner) => {
          const arns = await runningOf(owner);
          expect(arns).toContain(args[0]);
          listed();
          await t.runner.idle();
          return arns;
        };
        last = t.runner.recover();
      });
      await finish(...args);
    };
    await t.deliver(t.job());
    await t.drain();
    await Promise.all([recovered, last]);
    expect(batches).toBeGreaterThan(0);
    expect(recovered).toBeDefined();
    expect(last).toBeDefined();
    expect(await t.runsOfPr()).toMatchObject([{ status: "succeeded" }]);
    const arn = t.executions.arnOf(executionNameFor(t.prNumber));
    const failed = t.logs.filter((entry) => entry.message === "failed");
    expect(failed.filter((entry) => entry.fields?.executionArn === arn)).toEqual([]);
  }, 60_000);

  it("goes on when it can't write that an execution ended, and ends it on the next pass", async () => {
    const t = setup();
    const finish = t.executions.finish.bind(t.executions);
    t.executions.finish = async () => {
      throw new Error("the database went away");
    };
    await t.deliver(t.job());
    await t.drain();
    t.executions.finish = finish;
    const arn = t.executions.arnOf(executionNameFor(t.prNumber));
    expect(await t.executions.status(arn)).toBe("RUNNING");
    await t.runner.recover();
    expect(await t.executions.status(arn)).toBe("FAILED");
    // Its review is out: the run stays as post left it.
    expect(await t.runsOfPr()).toMatchObject([{ status: "succeeded" }]);
  }, 60_000);
});

describe("an execution that crashes in a live runner (NIC-2495)", () => {
  /**
   * A review of three batches. Once `batch` says so, the runner's next read of the execution's
   * status fails, as in a lane about to start another batch.
   */
  async function crashing(
    batch: (
      t: ReturnType<typeof setup>,
      run: { runId: string; index: number; arn: string },
    ) => Promise<boolean>,
    maxConcurrency = 1,
  ) {
    const files = Array.from({ length: 3 }, (_, file) => [
      `src/part${file}/list.ts`,
      Array.from({ length: 700 }, (_, n) => `export const v${n} = ${n};\n`).join(""),
    ]);
    headSha = await commit(Object.fromEntries(files) as Record<string, string>, "more");
    let crash = false;
    let run = { runId: "", index: 0, arn: "" };
    const t = setup({
      maxConcurrency,
      runBatch: async ({ runId, index, executionArn: arn }) => {
        run = { runId, index, arn };
        if (await batch(t, run)) crash = true;
      },
    });
    const status = t.executions.status.bind(t.executions);
    t.executions.status = async (arn) => {
      if (crash && arn === run.arn) {
        crash = false;
        throw new Error("the database went away: postgres://user:secret@db/x");
      }
      return status(arn);
    };
    await t.deliver(t.job());
    return {
      t,
      /** The run's row, the execution's status and the batches recorded as never started. */
      ended: async () => {
        const { runId, arn } = run;
        const [row] = await db.select().from(reviewRuns).where(eq(reviewRuns.id, runId));
        const records = await Promise.all(
          [0, 1, 2].map((index) => store.getText(runKeys(runId).batchNeverStarted(index))),
        );
        return {
          execution: await status(arn),
          run: row?.status,
          error: row?.error,
          neverStarted: [0, 1, 2].filter((index) => records[index] !== undefined),
        };
      },
      closed: async () =>
        (await shadowRecords("check-run-close")).filter(
          (record) => (record.pull as { pull?: number } | undefined)?.pull === t.prNumber,
        ),
    };
  }

  const start = (runId: string, index: number) =>
    store.putText(runKeys(runId).batchUrls(index), "{}");
  const crashed = { execution: "FAILED", run: "failed", error: RUNNER_CRASHED };

  it("fails its run, closes its check and records the batches it never started", async () => {
    const { t, ended, closed } = await crashing(async (_t, { runId, index }) => {
      await start(runId, index);
      return true;
    });
    // A recovery pass meanwhile leaves it: its crash is still being handled.
    const finish = t.executions.finish.bind(t.executions);
    t.executions.finish = async (...args) => {
      await t.runner.recover();
      await finish(...args);
    };
    await t.drain();
    expect(await ended()).toEqual({ ...crashed, neverStarted: [1, 2] });
    expect(await closed()).toHaveLength(1);
    const messages = t.logs.map((entry) => entry.message);
    expect(messages.filter((message) => message === "execution crashed")).toHaveLength(1);
    const arn = t.executions.arnOf(executionNameFor(t.prNumber));
    const orphaned = t.logs.filter((entry) => entry.message === "orphaned execution failed");
    expect(orphaned.filter((entry) => entry.fields?.executionArn === arn)).toEqual([]);
  }, 60_000);

  it("counts a batch another lane starts just before the execution ends", async () => {
    let end = () => undefined as void;
    const ending = new Promise<void>((resolve) => (end = resolve));
    let linked = () => undefined as void;
    const links = new Promise<void>((resolve) => (linked = resolve));
    let after: string | undefined;
    let done: Promise<void> | undefined;
    const { t, ended } = await crashing(async (runner, { runId, index, arn }) => {
      if (index !== 0) {
        await start(runId, index);
        return true;
      }
      // Still waits for a credential when the other lane crashes, then goes on as `runContainer`.
      const work = async () => {
        await ending;
        await start(runId, index);
        linked();
        await runner.runner.idle();
        after = await runner.executions.status(arn);
      };
      done = work();
      await done;
      return false;
    }, 2);
    const finish = t.executions.finish.bind(t.executions);
    t.executions.finish = async (...args) => {
      end();
      await links;
      await finish(...args);
    };
    await t.drain();
    await done;
    expect(await ended()).toEqual({ ...crashed, neverStarted: [2] });
    // So it makes no container.
    expect(after).toBe("FAILED");
  }, 60_000);

  it("records a verifier batch it never started, not the review's", async () => {
    let runId = "";
    const t = setup({
      runBatch: async (batch) => {
        ({ runId } = batch);
        await start(runId, batch.index);
        await reviewer(batch);
      },
    });
    const manifest = async () =>
      JSON.parse((await store.getText(runKeys(runId).prepared)) ?? "{}") as {
        verification?: { runs?: { index: number }[] };
      };
    // Fails once the verifier is planned: the read before its first batch.
    const status = t.executions.status.bind(t.executions);
    t.executions.status = async (arn) => {
      if (runId !== "" && (await manifest()).verification !== undefined) {
        throw new Error("the database went away");
      }
      return status(arn);
    };
    await t.deliver(t.job());
    await t.runner.tick();
    await t.runner.idle();
    const [verifier] = (await manifest()).verification?.runs ?? [];
    const recorded = (index: number) => store.getText(runKeys(runId).batchNeverStarted(index));
    expect(await recorded(verifier?.index ?? -1)).toBeDefined();
    expect(await recorded(0)).toBeUndefined();
    expect(await t.runsOfPr()).toMatchObject([{ status: "failed" }]);
  }, 60_000);

  it("leaves it to the next recovery when its run can't be failed", async () => {
    const { t, ended } = await crashing(async (_t, { runId, index }) => {
      await start(runId, index);
      return true;
    });
    const { runs } = t.control;
    t.control.runs = {
      ...runs,
      failRun: async () => {
        throw new Error("the database went away");
      },
    };
    await t.drain();
    expect(await ended()).toMatchObject({ execution: "RUNNING", run: "running" });
    t.control.runs = runs;
    await t.runner.recover();
    expect(await ended()).toEqual({ ...crashed, error: RUNNER_RESTARTED, neverStarted: [1, 2] });
  }, 60_000);

  it("keeps one a newer push stopped, and its superseded run, as they are", async () => {
    const { t, ended } = await crashing(async (runner, { runId, index, arn }) => {
      await start(runId, index);
      await drizzleDispatchStore(db).supersedeRun(arn);
      await runner.executions.stop(arn, "a newer push");
      return true;
    });
    await t.drain();
    expect(await ended()).toEqual({
      execution: "ABORTED",
      run: "superseded",
      error: null,
      neverStarted: [1, 2],
    });
  }, 60_000);

  it("keeps a posted review's run and check when only its end can't be written", async () => {
    const t = setup();
    const finish = t.executions.finish.bind(t.executions);
    t.executions.finish = async (arn, status, cause) => {
      if (status === "SUCCEEDED") throw new Error("the database went away");
      await finish(arn, status, cause);
    };
    await t.deliver(t.job());
    await t.drain();
    const arn = t.executions.arnOf(executionNameFor(t.prNumber));
    expect(await t.executions.status(arn)).toBe("FAILED");
    expect(await t.runsOfPr()).toMatchObject([{ status: "succeeded" }]);
    // The poster completes only an open check run, and then with what the review decided.
    const title = async (what: string) =>
      (await shadowRecords(what)).find(
        (record) => (record.pull as { pull?: number } | undefined)?.pull === t.prNumber,
      )?.title;
    expect(await title("check-run")).toMatch(/^Changes requested/);
    expect(await title("check-run-close")).toBe(await title("check-run"));
  }, 60_000);
});

describe("a runner told to stop (NIC-2521)", () => {
  const ended = async (t: ReturnType<typeof setup>) => {
    const arn = t.executions.arnOf(executionNameFor(t.prNumber));
    const [run] = await db.select().from(reviewRuns).where(eq(reviewRuns.executionArn, arn));
    return { execution: await t.executions.status(arn), run: run?.status, error: run?.error };
  };
  const posted = async (t: ReturnType<typeof setup>, what: string) =>
    (await shadowRecords(what)).filter(
      (record) => (record.pull as { pull?: number } | undefined)?.pull === t.prNumber,
    ).length;

  it("ends its reviews once their batches are over, posts none and takes no more", async () => {
    const stop = new AbortController();
    let during: string | undefined;
    const t: ReturnType<typeof setup> = setup({
      stopping: stop.signal,
      runBatch: async ({ runId, index, executionArn }) => {
        await store.putText(runKeys(runId).batchUrls(index), "{}");
        stop.abort();
        // Still RUNNING while its batch hands its credential back.
        during = await t.executions.status(executionArn);
      },
    });
    await t.deliver(t.job());
    await t.runner.tick();
    await t.runner.idle();
    expect(during).toBe("RUNNING");
    expect(await ended(t)).toEqual({ execution: "FAILED", run: "failed", error: RUNNER_RESTARTED });
    expect([await posted(t, "review"), await posted(t, "check-run-close")]).toEqual([0, 1]);
    const next = setup({ stopping: stop.signal });
    await next.deliver(next.job());
    expect((await next.runner.tick()).started).toBe(0);
    await next.executions.stop(next.executions.arnOf(executionNameFor(next.prNumber)), "test");
  }, 60_000);

  it("stops a push's wait", async () => {
    const stop = new AbortController();
    const t = setup({
      stopping: stop.signal,
      pushDebounceSeconds: async () => 900,
      sleep: async () => stop.abort(),
    });
    await t.deliver(t.job({ kind: "pr_updated" }));
    await t.runner.tick();
    await t.runner.idle();
    expect((await ended(t)).execution).toBe("FAILED");
  }, 60_000);

  /** Which stage a batch is of. */
  const stageOf = async ({ runId, index }: { runId: string; index: number }) => {
    const manifest = JSON.parse((await store.getText(runKeys(runId).prepared)) ?? "{}") as {
      verification?: { runs?: { index: number }[] };
    };
    const verifies = manifest.verification?.runs?.some((run) => run.index === index) === true;
    return verifies ? "verifier" : "review";
  };

  it("posts nothing when it stops while the verifier runs", async () => {
    const stop = new AbortController();
    const ran: string[] = [];
    const t = setup({
      stopping: stop.signal,
      runBatch: async (batch) => {
        ran.push(await stageOf(batch));
        if (ran.at(-1) === "verifier") stop.abort();
        else await reviewer(batch);
      },
    });
    await t.deliver(t.job());
    await t.runner.tick();
    await t.runner.idle();
    expect(ran).toContain("verifier");
    expect(await ended(t)).toMatchObject({ execution: "FAILED", error: RUNNER_RESTARTED });
    expect(await posted(t, "review")).toBe(0);
  }, 60_000);

  it.each(["review", "verifier"])(
    "closes the check of one a newer push had stopped, and runs no more, during a %s batch",
    async (stage) => {
      const stop = new AbortController();
      const after: string[] = [];
      const t: ReturnType<typeof setup> = setup({
        stopping: stop.signal,
        maxConcurrency: 1,
        runBatch: async (batch) => {
          const now = await stageOf(batch);
          if (stop.signal.aborted) after.push(now);
          await reviewer(batch);
          if (now !== stage) return;
          await drizzleDispatchStore(db).supersedeRun(batch.executionArn);
          await t.executions.stop(batch.executionArn, "a newer push");
          stop.abort();
        },
      });
      await t.deliver(t.job());
      await t.runner.tick();
      await t.runner.idle();
      expect(stop.signal.aborted).toBe(true);
      expect(after).toEqual([]);
      expect(await ended(t)).toEqual({ execution: "ABORTED", run: "superseded", error: null });
      expect([await posted(t, "review"), await posted(t, "check-run-close")]).toEqual([0, 1]);
    },
    60_000,
  );

  it("lets a post that has begun finish, once", async () => {
    const stop = new AbortController();
    const t = setup({ stopping: stop.signal });
    // Post's first read of its run.
    const getRun = t.control.runs.getRun.bind(t.control.runs);
    t.control.runs.getRun = async (runId) => {
      stop.abort();
      return getRun(runId);
    };
    await t.deliver(t.job());
    await t.runner.tick();
    await t.runner.idle();
    expect(stop.signal.aborted).toBe(true);
    expect(await ended(t)).toMatchObject({ execution: "SUCCEEDED", run: "succeeded" });
    expect(await posted(t, "review")).toBe(1);
  }, 60_000);
});

describe("the reconciler after a stop (NIC-2521)", () => {
  /** Stops a runner in `during`, then reconciles; whether that queued a review, and its end. */
  async function stopThenReconcile(options: { known: boolean; during: "debounce" | "batch" }) {
    const stop = new AbortController();
    let stopNow = false;
    const halt = () => {
      if (stopNow) stop.abort();
    };
    const t = setup({
      stopping: stop.signal,
      pushDebounceSeconds: async () => (stopNow && options.during === "debounce" ? 900 : 0),
      sleep: async () => halt(),
      runBatch: async (batch) => {
        halt();
        if (!stop.signal.aborted) await reviewer(batch);
      },
    });
    if (options.known) {
      await t.deliver(t.job());
      await t.drain();
      headSha = await commit({ "src/total.ts": `${TOTAL}// newer\n` }, "newer");
    }
    stopNow = true;
    const arn = t.executions.arnOf(executionNameFor(t.prNumber));
    await t.deliver(t.job({ kind: "pr_updated" }));
    await t.runner.tick();
    await t.runner.idle();
    expect(await t.executions.status(arn)).toBe("FAILED");

    const github: InstallationGitHub = {
      repositories: async () => [{ repo: "acme/shop" }],
      openPulls: async () => [
        {
          number: t.prNumber,
          headSha,
          baseSha,
          baseRef: "main",
          author: "dev",
          authorIsBot: false,
          draft: false,
          labels: [],
          updatedAt: new Date().toISOString(),
        },
      ],
      pullOpen: async () => true,
      statusLabels: async () => [],
      humanComments: async () => [],
      syncLabel: async () => ({ ok: true }),
    };
    const { openPullRequests, missedHeads } = await reconcile({
      github: {
        installations: async () => [{ id: 1, account: "acme" }],
        forInstallation: async () => github,
      },
      store: drizzleReconcileStore(db),
      queue: { send: (job, to) => queueSender(t.jobs).sendWith(job as ReviewJob, to) },
      allowedOrgs: ["acme"],
      shadow: true,
      lookbackMs: 86_400_000,
      log: () => undefined,
    });
    // The next start, on the same queue.
    const next = setup();
    await next.drain();
    const runs = await db
      .select({ status: reviewRuns.status, headSha: reviewRuns.headSha })
      .from(reviewRuns)
      .innerJoin(pullRequests, eq(pullRequests.id, reviewRuns.pullRequestId))
      .where(eq(pullRequests.number, t.prNumber));
    return {
      openPullRequests,
      missedHeads,
      runs: runs.filter((run) => run.headSha === headSha).map((r) => r.status),
    };
  }

  it.each([false, true])(
    "queues a review stopped in its wait, before it had a run (a known pull request: %s)",
    async (known) => {
      expect(await stopThenReconcile({ known, during: "debounce" })).toEqual({
        openPullRequests: 1,
        missedHeads: 1,
        runs: ["succeeded"],
      });
    },
    60_000,
  );

  it.each([false, true])(
    "queues none for one whose batches had started (a known pull request: %s)",
    async (known) => {
      expect(await stopThenReconcile({ known, during: "batch" })).toEqual({
        openPullRequests: 1,
        missedHeads: 0,
        runs: ["failed"],
      });
    },
    60_000,
  );
});

describe("a status read that fails (NIC-2497)", () => {
  /**
   * A review of three batches, one at a time, whose steps are tried three times. `failing` says,
   * before each read of its execution's status, whether that read fails.
   */
  async function reading(options: {
    failing: () => boolean;
    batch?: (t: ReturnType<typeof setup>, arn: string) => Promise<void>;
    debounceSeconds?: number;
    onSleep?: (t: ReturnType<typeof setup>, ms: number) => Promise<void>;
  }) {
    const files = Array.from({ length: 3 }, (_, file) => [
      `src/part${file}/list.ts`,
      Array.from({ length: 700 }, (_, n) => `export const v${n} = ${n};\n`).join(""),
    ]);
    headSha = await commit(Object.fromEntries(files) as Record<string, string>, "more");
    const started: number[] = [];
    const sleeps: number[] = [];
    const t: ReturnType<typeof setup> = setup({
      maxConcurrency: 1,
      attempts: 3,
      pushDebounceSeconds: async () => options.debounceSeconds ?? 0,
      sleep: async (ms) => {
        sleeps.push(ms);
        await options.onSleep?.(t, ms);
      },
      runBatch: async ({ runId, index, executionArn }) => {
        started.push(index);
        const output = { version: 1, index, findings: [], transcriptKeys: [] };
        await store.putText(runKeys(runId).batchOutput(index), JSON.stringify(output));
        await options.batch?.(t, executionArn);
      },
    });
    const arn = t.executions.arnOf(executionNameFor(t.prNumber));
    const status = t.executions.status.bind(t.executions);
    t.executions.status = async (read) => {
      if (read === arn && options.failing()) throw new Error("the database went away");
      return status(read);
    };
    return {
      t,
      started,
      sleeps,
      run: async () => {
        await t.deliver(t.job({ kind: "pr_updated" }));
        await t.runner.tick();
        await t.runner.idle();
        const [run] = await t.runsOfPr();
        return { execution: await status(arn), run: run?.status };
      },
    };
  }

  it("goes on with the review once a read succeeds", async () => {
    let failures = 0;
    const t = await reading({
      failing: () => failures > 0 && failures-- > 0,
      batch: async () => void (failures = t.started.length === 1 ? 2 : 0),
    });
    expect(await t.run()).toEqual({ execution: "SUCCEEDED", run: "succeeded" });
    expect(t.started).toEqual([0, 1, 2]);
    expect(t.sleeps).toEqual([10_000, 20_000]);
  }, 60_000);

  it("starts no batch, and fails the run, when the reads keep failing", async () => {
    let failing = false;
    const t = await reading({
      failing: () => failing,
      batch: async () => void (failing = true),
    });
    expect(await t.run()).toEqual({ execution: "FAILED", run: "failed" });
    expect(t.started).toEqual([0]);
    expect(t.sleeps).toEqual([10_000, 20_000]);
  }, 60_000);

  it("starts no batch when the execution was stopped while the reads failed", async () => {
    let failures = 0;
    const t = await reading({
      failing: () => failures > 0 && failures-- > 0,
      batch: async (runner, arn) => {
        failures = 1;
        await drizzleDispatchStore(db).supersedeRun(arn);
        await runner.executions.stop(arn, "a newer push");
      },
    });
    expect(await t.run()).toEqual({ execution: "ABORTED", run: "superseded" });
    expect(t.started).toEqual([0]);
    expect(t.sleeps).toEqual([10_000]);
  }, 60_000);

  it("adds no wait to a debounce whose reads succeed", async () => {
    const waits = await reading({ failing: () => false, debounceSeconds: 3 });
    expect(await waits.run()).toMatchObject({ execution: "SUCCEEDED" });
    expect(waits.sleeps).toEqual([1_000, 1_000, 1_000]);
  }, 60_000);

  it("goes on with a debounce after a failed read", async () => {
    let failures = 0;
    const fails = await reading({
      failing: () => failures > 0 && failures-- > 0,
      debounceSeconds: 2,
      onSleep: async () => void (failures = fails.sleeps.length === 1 ? 1 : 0),
    });
    expect(await fails.run()).toMatchObject({ execution: "SUCCEEDED" });
    expect(fails.sleeps).toEqual([1_000, 10_000, 1_000]);
  }, 60_000);

  it("notices a stop at the debounce's next read", async () => {
    const t = await reading({
      failing: () => false,
      debounceSeconds: 30,
      onSleep: async (runner) => {
        const arn = runner.executions.arnOf(executionNameFor(runner.prNumber));
        if (t.sleeps.length === 2) await runner.executions.stop(arn, "a newer push");
      },
    });
    expect(await t.run()).toEqual({ execution: "ABORTED", run: undefined });
    expect(t.sleeps).toEqual([1_000, 1_000]);
  }, 60_000);

  it("records a stopped run's unstarted batches after a failed read", async () => {
    let reads: number | undefined;
    const t = await reading({
      // The lane reads twice, for the two batches left, then the record reads once more.
      failing: () => reads !== undefined && ++reads === 3,
      batch: async (runner, arn) => {
        reads = 0;
        await runner.executions.stop(arn, "a newer push");
      },
    });
    expect(await t.run()).toMatchObject({ execution: "ABORTED" });
    expect(t.started).toEqual([0]);
    expect(t.sleeps).toEqual([10_000]);
    const arn = t.t.executions.arnOf(executionNameFor(t.t.prNumber));
    const [run] = await db.select().from(reviewRuns).where(eq(reviewRuns.executionArn, arn));
    const recorded = await Promise.all(
      [1, 2].map((index) => store.getText(runKeys(run?.id ?? "").batchNeverStarted(index))),
    );
    expect(recorded).not.toContain(undefined);
  }, 60_000);

  it("leaves a read that fails in post to post's own tries", async () => {
    let posting = false;
    const t = await reading({ failing: () => posting });
    const github = t.t.control.github.bind(t.t.control);
    t.t.control.github = async (...args) => {
      if (t.started.length === 3) posting = true;
      return github(...args);
    };
    expect(await t.run()).toEqual({ execution: "FAILED", run: "failed" });
    expect(t.sleeps).toEqual([10_000, 20_000]);
    const failed = t.t.logs.filter((entry) => entry.message === "post failed");
    expect(failed.map((entry) => entry.fields?.error)).toEqual(
      Array.from({ length: 3 }, () => "the database went away"),
    );
  }, 60_000);
});

// Last: what its runs cost would change the estimates the tests above expect.
/** A newer push stops a run while its judge or explainer runs, whose sandbox is then ended. */
describe("replies and explains of a run a push stopped (NIC-2523)", () => {
  it.each([
    ["explain_pr", true, false],
    ["reply", true, false],
    ["reply", false, false],
    // Its sandbox was over by then: its own answer is posted, as before.
    ["explain_pr", true, true],
    ["reply", true, true],
    // Closed instead: no run follows, so the reconciler asks for one once it's open again.
    ["explain_pr", true, false, "closed"],
    ["reply", true, false, "closed"],
  ] as const)(
    "answers one once (%s, answer-only run: %s, its batch was over: %s, %s)",
    async (kind, only, over, closed?: "closed") => {
      let draft = false;
      const comments: string[] = [];
      const answering: string[] = [];
      let cutShort: string | undefined;
      const t = setup({
        draft: () => draft,
        // The next run starts once the stopped one has posted.
        maxExecutions: 1,
        spend: true,
        github: {
          conversation: {
            reply: async (_pull, _root, body) => void comments.push(body),
            comment: async (_pull, body) => void comments.push(body),
            resolveThread: async () => undefined,
          },
          poster: (runId) => {
            const shadow = new ShadowPoster({
              store: { put: (key, body) => store.putText(key, body) },
              runId,
            });
            const submit = shadow.submitReview.bind(shadow);
            let id = t.prNumber * 1000;
            shadow.submitReview = async (...args) => {
              const review = await submit(...args);
              return { ...review, commentIds: review.payload.comments.map(() => id++) };
            };
            return shadow;
          },
        },
        runBatch: async (batch) => {
          const keys = runKeys(batch.runId);
          const manifest = JSON.parse((await store.getText(keys.prepared)) ?? "{}") as {
            conversationOnly?: true;
            judgements?: { index: number }[];
            explanations?: { index?: number }[];
          };
          const jobs = kind === "reply" ? manifest.judgements : manifest.explanations;
          if (jobs?.some(({ index }) => index === batch.index) !== true) return reviewer(batch);
          answering.push(batch.runId);
          await store.putText(keys.batchUrls(batch.index), "{}");
          if (answering.length === 1) {
            cutShort = batch.runId;
            expect(manifest.conversationOnly === true).toBe(only);
            // The push arrives while the sandbox runs, and it ends with no output.
            draft = false;
            headSha = await commit({ "src/next.ts": "export const next = 1;\n" }, "next");
            await t.deliver(
              t.job({ kind: closed === undefined ? "pr_updated" : "pr_closed", headSha }),
            );
            await t.runner.tick();
            expect(await t.executions.status(batch.executionArn)).toBe("ABORTED");
            if (!over) return;
          }
          const answer =
            kind === "reply"
              ? { judgement: { kind: "question", text: "The bound is one short." } }
              : { explanation: { text: "The bound is one short." } };
          await store.putText(
            keys.batchOutput(batch.index),
            JSON.stringify({ version: 1, index: batch.index, transcriptKeys: [], ...answer }),
          );
        },
      });
      await t.deliver(t.job());
      await t.drain();
      const [pull] = await db
        .select()
        .from(pullRequests)
        .where(eq(pullRequests.number, t.prNumber));
      const [finding] = await db
        .select()
        .from(findingRows)
        .where(eq(findingRows.pullRequestId, pull?.id ?? ""));
      const commentId = t.prNumber * 1000 + 500;
      await drizzleReplyStore(db).add({
        repo: "acme/shop",
        prNumber: t.prNumber,
        findingId: finding?.id ?? "",
        commentId,
        author: "dev",
        body: "Why does this matter?",
        kind,
      });
      headSha = await commit({ "src/more.ts": "export const more = 1;\n" }, "more");
      draft = only;
      const requested = kind === "reply" ? ("replies" as const) : ("explain" as const);
      await t.deliver(
        t.job({
          kind: "pr_updated",
          headSha,
          ...(only ? { requested } : {}),
        }),
      );
      await t.drain();

      if (closed !== undefined) {
        expect(answering).toHaveLength(1);
        expect(comments).toEqual([]);
        const store = drizzleReconcileStore(db, () => new Date(Date.now() + 3_600_000));
        const waiting = await store.pendingReply?.(pull?.id ?? "");
        expect(waiting).toMatchObject({ kind, attempts: 0 });
        await t.deliver(t.job({ kind: "pr_updated", headSha, requested }));
        await t.drain();
      }

      // One cut short is left to the next run, with no try counted.
      expect(answering).toHaveLength(over ? 1 : 2);
      expect(comments).toEqual([expect.stringContaining("The bound is one short.")]);
      const [row] = await db
        .select()
        .from(pendingReplies)
        .where(eq(pendingReplies.githubCommentId, commentId));
      expect(row).toMatchObject({ status: "judged", attempts: 0, claimedBy: answering.at(-1) });
      // The stopped run is over all the same, and settled.
      const [stopped] = await db
        .select()
        .from(reviewRuns)
        .where(eq(reviewRuns.id, cutShort ?? ""));
      expect(stopped?.status).toBe("superseded");
      const [spent] = await db
        .select()
        .from(spendLedger)
        .where(eq(spendLedger.runId, cutShort ?? ""));
      expect(spent?.settled).toBe(true);
    },
    60_000,
  );
});

/** The runner with the real batch runner, whose only credential slot another review holds. */
describe("a review stopped while its batch waits for a credential slot (NIC-2529)", () => {
  it("starts no sandbox and costs nothing", async () => {
    const holder = "arn-of-another-review";
    const slot = leaseKey("p", 0);
    await store.putText(
      slot,
      JSON.stringify({
        holder: "another-holder-0123456789",
        runId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeffff0000",
        index: 0,
        executionArn: holder,
        versionId: "v1",
        takenAt: Date.now(),
        expiresAt: Date.now() + 3_600_000,
      }),
    );
    const notUsed = async () => {
      throw new Error("no sandbox is made");
    };
    let made = 0;
    const waits: number[] = [];
    const t: ReturnType<typeof setup> = setup({
      spend: true,
      runBatch: dockerBatchRunner({
        docker: {
          createSandbox: async () => {
            made += 1;
            return notUsed();
          },
          putArchive: notUsed,
          start: notUsed,
          wait: notUsed,
          kill: notUsed,
          logs: notUsed,
          getArchive: notUsed,
          remove: notUsed,
        },
        store,
        secrets: {
          describe: async () => ({
            exists: true,
            deleting: false,
            currentVersion: "v1",
            currentSince: new Date(0),
          }),
          read: async () => "a-key",
          write: notUsed,
        },
        broker: {
          store,
          executionRunning: async (arn) =>
            arn === holder || (await t.executions.status(arn)) === "RUNNING",
          leaseTtlMs: 3_600_000,
          now: Date.now,
          newToken: () => `token-0123456789-${Math.random()}`,
          random: () => 0,
          audit: () => undefined,
          problem: () => undefined,
        },
        providers: [
          {
            id: "p",
            harness: "codex",
            auth: "api-key",
            model: "default",
            fastModel: "default",
            credential: { secretId: "s", limit: 1 },
          },
        ],
        image: "sandbox",
        network: "sandbox",
        runnerId: "runner-waits",
        proxyUrl: "http://egress-proxy:3128",
        timeoutMs: 60_000,
        memoryBytes: 1 << 30,
        cpus: 1,
        leaseWaitMs: 60_000,
        // The pull request is closed and the slot comes free during the batch's first wait.
        sleep: async (ms) => {
          waits.push(ms);
          if (waits.length > 1) return;
          await t.deliver(t.job({ kind: "pr_closed" }));
          await t.runner.tick();
          await store.delete(slot);
        },
        log: () => undefined,
      }),
    });
    await t.deliver(t.job());
    await t.runner.tick();
    await t.runner.idle();
    expect(made).toBe(0);
    expect(waits.length).toBeGreaterThan(0);
    expect(await store.getTagged(slot)).toBeUndefined();
    const arn = t.executions.arnOf(executionNameFor(t.prNumber));
    expect(await t.executions.status(arn)).toBe("ABORTED");
    const [run] = await db.select().from(reviewRuns).where(eq(reviewRuns.executionArn, arn));
    expect(run?.status).toBe("superseded");
    const [spent] = await db
      .select()
      .from(spendLedger)
      .where(eq(spendLedger.runId, run?.id ?? ""));
    expect(spent).toMatchObject({ settled: true, reviewBatches: 0 });
    expect(Number(spent?.costUsd)).toBe(0);
  }, 60_000);
});
