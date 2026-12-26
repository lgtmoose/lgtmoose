import { EventEmitter } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PGlite, types } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import { egressAllowlist, parseDeployConfig, SECRET_NAMES } from "@lgtmoose/config";
import { DEFAULT_TENANT_ID, jobQueue, localRunners, localSchedules, settings } from "@lgtmoose/db";
import type * as Migrate from "@lgtmoose/db/migrate";
import { MIGRATIONS_FOLDER } from "@lgtmoose/db/migrate";
import type * as Learnings from "@lgtmoose/learnings";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type * as ConversationLambda from "../conversation-lambda.js";
import type * as Feedback from "../feedback.js";
import type * as FindingAnswers from "../finding-answers.js";
import type * as LearningsSync from "../learnings-sync.js";
import type * as Reconcile from "../reconcile.js";
import type * as ReconcileAws from "../reconcile-aws.js";
import type * as Spend from "../spend.js";
import type * as Sandbox from "./sandbox.js";
import type * as Services from "./services.js";

/**
 * The compose runner's scheduled reconcile with an invalid stored override (NIC-2487). `main.ts`
 * itself starts, over an in-process Postgres; its timers never fire, and the test runs the task it
 * scheduled. GitHub, Docker and the PRs' records are stand-ins, and so are the steps after the
 * walk over the PRs: only whether each ran is asked.
 */

const fakes = vi.hoisted(() => ({
  pool: {} as Record<string, unknown>,
  tasks: new Map<string, () => Promise<unknown>>(),
  reconcile: vi.fn(),
  syncLabel: vi.fn(async () => ({ ok: true })),
  collectFeedback: vi.fn(),
  learnFromAnswers: vi.fn(),
  settleStaleSpend: vi.fn(),
  syncLearnings: vi.fn(),
  retireUnusedLearnings: vi.fn(async () => 0),
  conversationBatch: vi.fn(async () => ({ batchItemFailures: [] })),
  runner: undefined as
    { pushDebounceSeconds(): Promise<number>; workflow: { stopping?: AbortSignal } } | undefined,
  batches: undefined as
    | {
        stopping?: AbortSignal;
        holdsSlots?(arn: string): Promise<boolean>;
        broker: { executionRunning(arn: string): Promise<boolean> };
      }
    | undefined,
  killSandboxes: vi.fn(async () => undefined),
  /** The `every` timers' interval and first wait. */
  timers: new Map<string, (number | undefined)[]>(),
  /** Called when the runner deletes its row, which then never answers. */
  onRemove: undefined as (() => void) | undefined,
  /** Ends the runner's tick, which stays open until a test does. */
  endTick: () => undefined as void,
  onTick: () => undefined as void,
}));
const { reconcile, syncLabel, collectFeedback, learnFromAnswers, settleStaleSpend } = fakes;
vi.mock("pg", () => ({
  default: {
    Client: class {
      connect = async () => undefined;
      query = async () => ({ rows: [] });
      end = async () => undefined;
    },
    Pool: class {
      constructor() {
        return fakes.pool;
      }
    },
  },
}));
vi.mock("@lgtmoose/db/migrate", async (actual) => ({
  ...(await actual<typeof Migrate>()),
  runMigrations: async () => undefined,
}));
vi.mock("@lgtmoose/learnings", async (actual) => ({
  ...(await actual<typeof Learnings>()),
  retireUnusedLearnings: fakes.retireUnusedLearnings,
}));
vi.mock("./docker.js", () => ({
  Docker: class {
    networkExists = async () => true;
  },
  socketTransport: () => undefined,
}));
vi.mock("./sandbox.js", async (actual) => ({
  ...(await actual<typeof Sandbox>()),
  cleanUpStopped: async () => undefined,
  killSandboxes: fakes.killSandboxes,
  dockerBatchRunner: (deps: typeof fakes.batches) => {
    fakes.batches = deps;
    return async () => undefined;
  },
}));
vi.mock("./runner.js", () => ({
  JOBS_QUEUE: "jobs",
  DEAD_QUEUE: "dead",
  createRunner: (deps: typeof fakes.runner) => {
    fakes.runner = deps;
    const tick = () =>
      new Promise<void>((resolve) => {
        fakes.endTick = resolve;
        fakes.onTick();
      });
    return { recover: async () => undefined, tick, idle: async () => undefined, running: 0 };
  },
}));
vi.mock("./services.js", async (actual) => ({
  ...(await actual<typeof Services>()),
  every: (
    name: string,
    intervalMs: number,
    task: () => Promise<unknown>,
    _log: unknown,
    firstAfterMs?: number,
  ) => {
    fakes.timers.set(name, [intervalMs, firstAfterMs]);
    fakes.tasks.set(name, task);
    return async () => undefined;
  },
}));
vi.mock("../reconcile.js", async (actual) => {
  const real = await actual<typeof Reconcile>();
  fakes.reconcile.mockImplementation(real.reconcile);
  return { ...real, reconcile: fakes.reconcile };
});
vi.mock("../conversation-lambda.js", async (actual) => ({
  ...(await actual<typeof ConversationLambda>()),
  conversationBatch: fakes.conversationBatch,
}));
vi.mock("../learnings-sync.js", async (actual) => ({
  ...(await actual<typeof LearningsSync>()),
  syncLearnings: fakes.syncLearnings,
}));
vi.mock("../feedback.js", async (actual) => ({
  ...(await actual<typeof Feedback>()),
  collectFeedback: fakes.collectFeedback,
}));
vi.mock("../finding-answers.js", async (actual) => ({
  ...(await actual<typeof FindingAnswers>()),
  learnFromAnswers: fakes.learnFromAnswers,
}));
vi.mock("../spend.js", async (actual) => ({
  ...(await actual<typeof Spend>()),
  settleStaleSpend: fakes.settleStaleSpend,
}));
vi.mock("../reconcile-aws.js", async (actual) => ({
  ...(await actual<typeof ReconcileAws>()),
  githubReconcile: () => ({
    installations: async () => [{ id: 1, account: "acme" }],
    forInstallation: async () => github,
  }),
  drizzleReconcileStore: () => ({
    // #2's reviewed head lost its label, #3 has a comment no webhook brought.
    pullRequests: async () =>
      new Map(
        [2, 3].map((number) => [
          number,
          {
            id: `pr-${number}`,
            headSha: sha(number),
            lastReviewedSha: sha(number),
            statusLabel: number === 2 ? "LGTM" : undefined,
            commentsThrough: number === 3 ? new Date(5) : undefined,
            reviewLive: true,
          },
        ]),
      ),
    postedRunAt: async () => undefined,
    restore: async () => true,
  }),
}));

const sha = (number: number) => String(number).repeat(40);
/** #1 was never recorded: its webhook was missed. */
const github = {
  repositories: async () => [{ repo: "acme/web", githubRepoId: 1 }],
  openPulls: async () =>
    [1, 2, 3].map((number) => ({
      number,
      headSha: sha(number),
      baseSha: "c".repeat(40),
      baseRef: "main",
      author: "dev",
      authorIsBot: false,
      draft: false,
      labels: [],
      updatedAt: new Date().toISOString(),
    })),
  pullOpen: async () => true,
  statusLabels: async () => ["LGTM"],
  humanComments: async (_repo: string, number: number) =>
    number === 3 ? [{ id: 6, author: "dev", kind: "issue_comment" as const }] : [],
  syncLabel: fakes.syncLabel,
} as unknown as Reconcile.InstallationGitHub;

const client = new PGlite({ extensions: { vector } });
const db = drizzle(client);
const connection = {
  async query(config: string | { text: string; rowMode?: "array" }, values?: unknown[]) {
    const { text, rowMode } = typeof config === "string" ? { text: config } : config;
    if (fakes.onRemove !== undefined && text.startsWith('delete from "local_runners"')) {
      fakes.onRemove();
      return new Promise<never>(() => undefined);
    }
    const raw = (value: string) => value;
    const result = await client.query(text, values, {
      ...(rowMode === undefined ? {} : { rowMode }),
      parsers: { [types.TIMESTAMPTZ]: raw, [types.TIMESTAMP]: raw, [types.DATE]: raw },
    });
    return { ...result, rowCount: result.affectedRows ?? result.rows.length };
  },
  release: () => undefined,
};
let dir: string;
/** What the runner's pool emits. */
const poolEvents = new EventEmitter();

beforeAll(async () => {
  await migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });
  Object.assign(fakes.pool, connection, {
    on: poolEvents.on.bind(poolEvents),
    connect: async () => connection,
  });
  dir = await mkdtemp(join(tmpdir(), "lgtmoose-main-"));
  const config = {
    region: "us-east-1",
    allowedOrgs: ["acme"],
    providers: [{ id: "claude", harness: "claude-code", auth: "api-key" }],
    learnings: { embeddings: { provider: "none" } },
    shadow: false,
    tickets: { provider: "linear" },
  };
  await writeFile(join(dir, "config.json"), JSON.stringify(config));
  await writeFile(
    join(dir, SECRET_NAMES.githubApp.replaceAll("/", "__")),
    JSON.stringify({ appId: 1, privateKey: "k" }),
  );
  vi.stubEnv("DATABASE_URL", "postgres://unused");
  vi.stubEnv("LGTMOOSE_CONFIG", join(dir, "config.json"));
  vi.stubEnv("LGTMOOSE_SECRETS_DIR", dir);
  vi.stubEnv("LGTMOOSE_SANDBOX_IMAGE", "sandbox");
  vi.stubEnv("LGTMOOSE_EGRESS_HOSTS", egressAllowlist(parseDeployConfig(config)).join(","));
  const started = new Promise<void>((resolve, reject) => {
    const set = fakes.tasks.set.bind(fakes.tasks);
    fakes.tasks.set = (name, task) => {
      set(name, task);
      if (name === "reconcile") resolve();
      return fakes.tasks;
    };
    vi.spyOn(process.stderr, "write").mockImplementation((line) => {
      reject(new Error(String(line)));
      return true;
    });
  });
  await import("./main.js");
  await started;
  vi.restoreAllMocks();
}, 60_000);
afterAll(async () => {
  vi.unstubAllEnvs();
  await client.close();
  await rm(dir, { recursive: true, force: true });
});

beforeEach(async () => {
  for (const fake of [reconcile, syncLabel, collectFeedback, learnFromAnswers, settleStaleSpend]) {
    fake.mockClear();
  }
  collectFeedback.mockResolvedValue({ feedbackCommentsRead: 0, categoriesFlagged: 0, errors: 0 });
  learnFromAnswers.mockResolvedValue(0);
  settleStaleSpend.mockResolvedValue(0);
  for (const table of [settings, jobQueue, localSchedules]) await db.delete(table);
});

/** Stores an override as an earlier release may have: no schema is asked. */
const store = (key: string, value: unknown) =>
  db.insert(settings).values({ tenantId: DEFAULT_TENANT_ID, key, value, updatedBy: "olga" });

const queueComment = () =>
  db.insert(jobQueue).values({
    tenantId: DEFAULT_TENANT_ID,
    queue: "conversation",
    groupId: "acme/web#1",
    dedupeId: "d1",
    body: "{}",
  });

/** What `task` returned or threw, and logged. */
async function watch(task: () => Promise<unknown> | undefined) {
  const lines: string[] = [];
  const stdout = vi.spyOn(process.stdout, "write").mockImplementation((line) => {
    lines.push(String(line));
    return true;
  });
  const error = await task()?.then(
    () => undefined,
    (thrown: Error) => thrown.message,
  );
  stdout.mockRestore();
  const logged = lines.map((line) => JSON.parse(line) as Record<string, unknown>);
  return { error, logged, text: lines.join("") };
}

/** What one firing of the reconcile timer did. */
const fire = () => watch(() => fakes.tasks.get("reconcile")?.());

/** Which parts of the pass ran. */
async function ran() {
  const queued = (await db.select().from(jobQueue)).map(
    ({ body }) => (JSON.parse(body) as { prNumber: number }).prNumber,
  );
  return {
    missedPush: queued.includes(1),
    comment: queued.includes(3),
    bootstraps: reconcile.mock.calls[0]?.[0].bootstraps !== undefined,
    label: syncLabel.mock.calls.length > 0,
    feedback: collectFeedback.mock.calls.length > 0,
    learnsFromReactions: collectFeedback.mock.calls[0]?.[0].onRejected !== undefined,
    answers: learnFromAnswers.mock.calls.length > 0,
    spend: settleStaleSpend.mock.calls.length > 0,
  };
}
const ALL = {
  missedPush: true,
  comment: true,
  bootstraps: true,
  label: true,
  feedback: true,
  learnsFromReactions: true,
  answers: true,
  spend: true,
};
const NO_JOBS = { missedPush: false, comment: false, bootstraps: false };
const SECRET = "not-a-valid-value";

describe("a scheduled job that fails (NIC-2529)", () => {
  it("is looked for every five minutes, but a job that runs each hour or sooner isn't", () => {
    const retries = [...fakes.timers].filter(([name]) => name.endsWith(" retry"));
    expect(retries.map(([name, [interval]]) => [name, interval])).toEqual([
      ["credential health retry", 300_000],
      ["learnings sync retry", 300_000],
      ["retention sweep retry", 300_000],
    ]);
  });

  it("runs the learnings sync again when some of it failed, until none does", async () => {
    const run = (name: string) => watch(() => fakes.tasks.get(name)?.());
    const pass = (minutes: number) =>
      db.execute(
        sql`update local_schedules set last_run_at = last_run_at - make_interval(mins => ${minutes})`,
      );
    fakes.syncLearnings.mockResolvedValueOnce({ errors: 2 }).mockResolvedValue({ errors: 0 });
    expect((await run("learnings sync")).error).toBe("2 of its steps failed");
    expect((await run("learnings sync retry")).error).toBeUndefined();
    expect(fakes.syncLearnings).toHaveBeenCalledTimes(1);
    await pass(5);
    expect((await run("learnings sync retry")).error).toBeUndefined();
    await pass(60);
    await run("learnings sync retry");
    expect(fakes.syncLearnings).toHaveBeenCalledTimes(2);
  });

  it("gives a learnings sync a minute to end before its retry may start (NIC-2548)", async () => {
    fakes.syncLearnings.mockResolvedValue({ errors: 0 });
    await watch(() => fakes.tasks.get("learnings sync")?.());
    expect(fakes.syncLearnings.mock.lastCall?.[0]).toMatchObject({ budgetMs: 4 * 60_000 });
    const [retryEvery] = fakes.timers.get("learnings sync retry") ?? [];
    expect(retryEvery).toBe(5 * 60_000);
  });
});

it("listens to each database connection it opens, so one that drops doesn't end it (NIC-2548)", async () => {
  const client = new EventEmitter();
  poolEvents.emit("connect", client);
  const { logged } = await watch(async () => {
    client.emit("error", new Error("Connection terminated unexpectedly"));
    // As an idle one's error, which the pool passes on.
    poolEvents.emit("error", new Error("again"), client);
  });
  expect(logged).toEqual([
    { message: "database connection dropped", error: "Connection terminated unexpectedly" },
  ]);
});

describe("the compose reconciler with an invalid stored override", () => {
  it("changes nothing when every override is valid", async () => {
    await store("budgets.monthlyUsd", 50);
    await store("feedback.minSamples", 7);
    const { error, logged } = await fire();
    expect(error).toBeUndefined();
    expect(await ran()).toEqual(ALL);
    expect(settleStaleSpend.mock.calls[0]?.[0]).toMatchObject({
      budgets: { monthlyUsd: 50 },
      manifests: true,
    });
    expect(collectFeedback.mock.calls[0]?.[0].minSamples).toBe(7);
    expect(logged.at(-1)).toMatchObject({ ReconcileErrors: 0, MissedHeads: 1 });
  });

  it.each([
    ["budgets.monthlyUsd", { ...NO_JOBS, spend: false }],
    ["providers.claude.models.standard", { ...NO_JOBS, spend: false }],
    ["shadow", { ...NO_JOBS, label: false }],
    ["learnings.repeatThreshold", { ...NO_JOBS, answers: false, learnsFromReactions: false }],
    ["reconcileLookbackHours", { missedPush: false, comment: false }],
    ["feedback.minSamples", { feedback: false, learnsFromReactions: false }],
  ])("%s: skips what needs it, does the rest, then fails", async (key, skipped) => {
    await store(key, { [SECRET]: SECRET });
    const { error, logged, text } = await fire();
    const section = key.split(".")[0];
    expect(error).toBe(`The runtime settings are invalid: ${section}`);
    expect(await ran()).toEqual({ ...ALL, ...skipped });
    expect(logged).toContainEqual(
      expect.objectContaining({ tenantId: DEFAULT_TENANT_ID, sections: [section] }),
    );
    expect(logged.at(-1)).toMatchObject({ ReconcileErrors: 1 });
    expect(text).not.toContain(SECRET);
  });

  it.each([
    "commandAliases",
    "maxExplanations",
    "batchStaggerSeconds",
    "access.whenMissing",
    "tickets.maxPerPullRequest",
  ])("%s, which only control tasks read: holds jobs, does the rest", async (key) => {
    await store(key, SECRET);
    const { error, logged, text } = await fire();
    const section = key.split(".")[0];
    expect(error).toBe(`The runtime settings are invalid: ${section}`);
    expect(await ran()).toEqual({ ...ALL, ...NO_JOBS });
    expect(logged).toContainEqual({
      message: "reconcile: runtime settings invalid, what needs them is skipped",
      tenantId: DEFAULT_TENANT_ID,
      sections: [section],
    });
    expect(logged.at(-1)).toMatchObject({ ReconcileErrors: 1 });
    expect(text).not.toContain(SECRET);
  });

  it("holds nothing for valid overrides only control tasks read", async () => {
    await store("commandAliases", ["moose"]);
    await store("maxExplanations", 0);
    await store("access.whenMissing", "notify");
    await store("tickets.maxPerPullRequest", 10);
    expect((await fire()).error).toBeUndefined();
    expect(await ran()).toEqual(ALL);
  });

  it("keeps a valid section's override next to an invalid one", async () => {
    await store("budgets.monthlyUsd", 50);
    await store("feedback.minSamples", SECRET);
    await fire();
    expect(settleStaleSpend.mock.calls[0]?.[0].budgets.monthlyUsd).toBe(50);
  });

  it("doesn't run again until the next interval once it failed", async () => {
    await store("feedback.minSamples", SECRET);
    expect((await fire()).error).toBeDefined();
    // Another runner's timer, moments later.
    expect(await fire()).toEqual({ error: undefined, logged: [], text: "" });
    expect(settleStaleSpend).toHaveBeenCalledTimes(1);
  });
});

describe("a step of the compose reconciler that fails", () => {
  it("logs and counts unused learnings not retired, and does the rest", async () => {
    fakes.retireUnusedLearnings.mockRejectedValueOnce(new Error("database gone"));
    const { error, logged } = await fire();
    expect(error).toBeUndefined();
    expect(await ran()).toEqual(ALL);
    expect(logged).toContainEqual({
      message: "reconcile: unused learnings not retired",
      error: "database gone",
    });
    expect(logged.at(-1)).toMatchObject({ ReconcileErrors: 1 });
  });
});

describe("the runner's jobs with an invalid stored override (NIC-2491)", () => {
  /** The rest of the runner's loop after a tick, with a comment queued: until its next tick. */
  const converse = async () => {
    fakes.conversationBatch.mockClear();
    await queueComment();
    return watch(
      () =>
        new Promise<void>((resolve) => {
          fakes.onTick = resolve;
          fakes.endTick();
        }),
    );
  };

  it("waits the default for an invalid reviewDebounceSeconds, else the override", async () => {
    await store("reviewDebounceSeconds", 900);
    expect(await fakes.runner?.pushDebounceSeconds()).toBe(900);
    await db.update(settings).set({ value: SECRET });
    let seconds: number | undefined;
    const { logged } = await watch(async () => {
      seconds = await fakes.runner?.pushDebounceSeconds();
    });
    expect(seconds).toBe(60);
    expect(logged).toEqual([
      {
        message: expect.any(String),
        tenantId: DEFAULT_TENANT_ID,
        sections: ["reviewDebounceSeconds"],
      },
    ]);
  });

  it("handles comments without the hint for an invalid commandHint", async () => {
    await store("commandHint", SECRET);
    const { logged, text } = await converse();
    expect(fakes.conversationBatch.mock.calls).toMatchObject([
      [{ commandHint: false, shadow: false }, [{ body: "{}" }]],
    ]);
    expect(logged).toEqual([
      { message: expect.any(String), tenantId: DEFAULT_TENANT_ID, sections: ["commandHint"] },
    ]);
    expect(text).not.toContain(SECRET);
  });

  it("still handles none for an invalid shadow beside it", async () => {
    await store("commandHint", SECRET);
    await store("shadow", SECRET);
    const { logged } = await converse();
    expect(fakes.conversationBatch).not.toHaveBeenCalled();
    expect(logged).toEqual([
      { message: "tick failed", error: expect.stringContaining("runtime settings are invalid") },
    ]);
  });
});

it("keeps a stopped execution's slots while its runner may be ending its sandbox (NIC-2523)", async () => {
  const insert = (name: string, minutes: number) =>
    db.execute(sql`
      insert into local_executions (arn, name, input, status, owner, updated_at)
      values (${name}, ${name}, '{}', 'ABORTED', 'runner-x', now() - make_interval(mins => ${minutes}))`);
  await insert("just-stopped", 3);
  await insert("long-stopped", 5);
  expect(await fakes.batches?.broker.executionRunning("just-stopped")).toBe(false);
  expect(await fakes.batches?.holdsSlots?.("just-stopped")).toBe(true);
  expect(await fakes.batches?.holdsSlots?.("long-stopped")).toBe(false);
});

describe("SIGTERM (NIC-2521)", () => {
  const exit = vi.fn();

  /** Starts the runner afresh, and tells it to stop in its first tick, which stays open. */
  async function stopInTick() {
    // The runner started before has its own handler and row.
    process.removeAllListeners("SIGTERM").removeAllListeners("SIGINT");
    await db.delete(localRunners);
    exit.mockReset();
    vi.spyOn(process, "exit").mockImplementation(exit as never);
    vi.resetModules();
    const ticking = new Promise<void>((resolve) => {
      fakes.onTick = resolve;
    });
    await import("./main.js");
    await ticking;
    fakes.onTick = () => undefined;
    const [row] = await db.select().from(localRunners);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { logged } = await watch(async () => process.emit("SIGTERM"));
    expect(logged).toEqual([{ message: "stopping", signal: "SIGTERM" }]);
    return row?.id;
  }
  /** Lets everything that waits on no timer happen. */
  const settle = async () => {
    for (let n = 0; n < 50; n += 1) await new Promise((resolve) => setImmediate(resolve));
  };
  const exited = () => vi.waitFor(() => expect(exit.mock.calls).toEqual([[0]]));

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    fakes.onRemove = undefined;
  });

  it("ends the tick it's in, answers no comments, deletes its row and exits", async () => {
    await stopInTick();
    fakes.conversationBatch.mockClear();
    await queueComment();
    const { logged } = await watch(async () => {
      fakes.endTick();
      await settle();
      vi.useRealTimers();
      await exited();
    });
    expect(fakes.conversationBatch).not.toHaveBeenCalled();
    expect(await db.select().from(localRunners)).toEqual([]);
    expect(logged).toEqual([{ message: "stopped", clean: true, executions: 0 }]);
  }, 30_000);

  it("tells its workflow and its batches, and kills its own sandboxes at once", async () => {
    const owner = await stopInTick();
    expect(fakes.runner?.workflow.stopping?.aborted).toBe(true);
    expect(fakes.batches?.stopping?.aborted).toBe(true);
    await settle();
    expect(fakes.timers.get("stopping sandboxes")).toEqual([250, 0]);
    await fakes.tasks.get("stopping sandboxes")?.();
    expect(owner).toBeDefined();
    expect(fakes.killSandboxes.mock.calls).toEqual([[expect.anything(), owner]]);
  }, 30_000);

  it("waits 8 seconds for its work, and 1 more to delete its row", async () => {
    await stopInTick();
    let removing = 0;
    fakes.onRemove = () => {
      removing += 1;
    };
    const { logged } = await watch(async () => {
      await settle();
      await vi.advanceTimersByTimeAsync(7_999);
      await settle();
      expect(removing).toBe(0);
      await vi.advanceTimersByTimeAsync(1);
      await settle();
      expect(removing).toBe(1);
      await vi.advanceTimersByTimeAsync(999);
      await settle();
      expect(exit).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await settle();
      expect(exit.mock.calls).toEqual([[0]]);
    });
    expect(logged).toEqual([{ message: "stopped", clean: false, executions: 0 }]);
  }, 30_000);
});
