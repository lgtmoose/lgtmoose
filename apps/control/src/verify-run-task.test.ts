import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { budgetsSchema, type VerifyRunSetup } from "@lgtmoose/config";
import { headKeys } from "@lgtmoose/pipeline";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readCommand } from "./env.js";
import type { ControlDeps } from "./ports.js";
import { verifyRunUrls } from "./presign.js";
import type { SpendStore } from "./spend.js";
import type { VerifyCompute } from "./verify-compute.js";
import type { VerifyFindingStore } from "./verify-findings.js";
import {
  RUNNER_POLL_SECONDS,
  VERIFY_BUDGET_REACHED,
  finishVerifyRun,
  prepareVerifyRun,
  runnerInput,
  verifyRunKeys,
  type VerifyRunRow,
  type VerifyRunStore,
} from "./verify-run-task.js";

const ID = "11111111-2222-4333-8444-555555555555";
const HEAD = "c".repeat(40);
const SETUP: VerifyRunSetup = {
  image: "node24",
  start: { commands: ["pnpm install --frozen-lockfile", "pnpm dev"] },
  ready: { url: "http://localhost:3000/health" },
  readyTimeoutMinutes: 10,
  environment: "staging",
  hosts: [],
};
const DOCUMENT = {
  version: 1 as const,
  scenarios: [{ id: "home", title: "Home loads", steps: [{ action: "navigate", url: "/" }] }],
};
const PLAN = JSON.stringify({
  version: 1,
  plan: {},
  scenarios: { document: DOCUMENT, reasons: { home: "the change is on the home page" }, notes: [] },
});

describe("runnerInput: a run's setup as the runner's input", () => {
  it("runs the last start command, the others first, with an empty environment", () => {
    const made = runnerInput(SETUP, DOCUMENT as never);
    expect(made).toEqual({
      totalTimeoutMs: 20 * 60_000,
      input: {
        version: 1,
        checkoutDir: "/work/checkout",
        app: {
          setup: ["pnpm install --frozen-lockfile"],
          start: "pnpm dev",
          baseUrl: "http://localhost:3000",
        },
        ready: { url: "http://localhost:3000/health", timeoutMs: 10 * 60_000 },
        env: {},
        scenarios: DOCUMENT,
        limits: { totalTimeoutMs: 20 * 60_000 },
      },
    });
  });

  it("waits on a port on loopback, and keeps the run within its longest limit", () => {
    const made = runnerInput(
      { ...SETUP, ready: { port: 8080 }, readyTimeoutMinutes: 60 },
      DOCUMENT as never,
    );
    expect(made).toMatchObject({
      totalTimeoutMs: 40 * 60_000,
      input: {
        app: { baseUrl: "http://127.0.0.1:8080" },
        ready: { port: 8080, timeoutMs: 30 * 60_000 },
      },
    });
  });

  it("blocks a run recorded before base images, and a ready URL off loopback", () => {
    // As `verify_runs` holds a run recorded with the earlier `start: { image }` or no `image`.
    const recorded = "the run was recorded before `verify.image` named a base image";
    expect(runnerInput({ ...SETUP, image: undefined } as never, DOCUMENT as never)).toEqual({
      blocked: recorded,
    });
    expect(
      runnerInput({ start: { image: "ghcr.io/acme/web:1" } } as never, DOCUMENT as never),
    ).toEqual({ blocked: recorded });
    for (const url of ["https://localhost:3000/health", "http://api.staging.example.com/health"]) {
      expect(runnerInput({ ...SETUP, ready: { url } }, DOCUMENT as never)).toEqual({
        blocked: "the runner checks only an http ready URL on localhost for now",
      });
    }
  });
});

function fakeStore(row: VerifyRunRow | undefined) {
  const settled: { status: string; reason?: string }[] = [];
  let status = row?.status;
  const store: VerifyRunStore = {
    get: async (id) => (id === row?.id && status !== undefined ? { ...row, status } : undefined),
    settle: async (_id, next, reason) => {
      settled.push({ status: next, ...(reason === undefined ? {} : { reason }) });
      const changed = status === "queued" || status === "running";
      if (changed) status = next;
      return changed;
    },
  };
  return { store, settled };
}

/** No spend ledger in these deps, so nothing asks for a price or a task's times. */
const NO_COMPUTE: VerifyCompute = {
  hourlyUsd: async () => {
    throw new Error("not priced");
  },
  taskTimes: async () => {
    throw new Error("no task");
  },
};

let work: string;
beforeEach(async () => {
  work = await mkdtemp(join(tmpdir(), "verify-run-task-"));
});
afterEach(async () => {
  await rm(work, { recursive: true, force: true });
});

function fakeDeps(objects: Map<string, string>) {
  const comments: { installationId: number; target: unknown; body: string }[] = [];
  const logged: string[] = [];
  const cloned: unknown[] = [];
  const archived: string[][] = [];
  const files: string[] = [];
  const deps = {
    store: {
      getText: async (key: string) => objects.get(key),
      putText: async (key: string, body: string) => {
        objects.set(key, body);
      },
      putFile: async (key: string) => {
        files.push(key);
      },
    },
    github: async (installationId: number) => ({
      token: async () => `token-${installationId}`,
      conversation: {
        comment: async (target: unknown, body: string) => {
          comments.push({ installationId, target, body });
        },
      },
    }),
    cloneUrl: (owner: string, repo: string) => `https://github.com/${owner}/${repo}.git`,
    clone: async (options: { dir: string }) => {
      cloned.push(options);
      await mkdir(join(options.dir, ".git"), { recursive: true });
      await writeFile(join(options.dir, "package.json"), "{}");
    },
    archive: async (dir: string) => {
      archived.push(await readdir(dir));
    },
    workDir: async () => ({ dir: work, remove: async () => undefined }),
    log: (message: string) => {
      logged.push(message);
    },
    verifyCompute: NO_COMPUTE,
  } as unknown as ControlDeps & { verifyCompute: VerifyCompute };
  return { deps, cloned, archived, files, comments, logged };
}

const ROW: VerifyRunRow = {
  id: ID,
  repo: "acme/web",
  prNumber: 12,
  headSha: HEAD,
  setup: SETUP,
  status: "queued",
  blocking: false,
  installationId: 7,
};

describe("prepareVerifyRun: the checkout and the input, in the run's own objects", () => {
  it("clones the head, packs it without .git, writes the input and says how long to wait", async () => {
    const objects = new Map([[headKeys("acme/web", 12, HEAD).verifyPlan, PLAN]]);
    const f = fakeDeps(objects);
    const runs = fakeStore(ROW);
    const prepared = await prepareVerifyRun(
      { ...f.deps, verifyRuns: runs.store },
      { verifyRunId: ID, installationId: 7 },
    );
    // The run's own limit (20 minutes) and the start-up allowance (10), then it's stopped. The
    // workflow picks the run task by `image`, the repository's task role by `repo`, and fetch
    // reads `secret`.
    expect(prepared).toEqual({
      run: true,
      image: "node24",
      polls: (30 * 60) / RUNNER_POLL_SECONDS,
      repo: "acme/web",
      secret: "lgtmoose/verify/acme/web/staging",
    });
    expect(f.cloned).toEqual([
      expect.objectContaining({
        url: "https://github.com/acme/web.git",
        headSha: HEAD,
        token: "token-7",
      }),
    ]);
    expect(f.archived).toEqual([["package.json"]]);
    expect(f.files).toEqual([`runs/${ID}/checkout.tar.gz`]);
    // The input never holds the environment's values: the runner task reads them.
    const input = JSON.parse(objects.get(verifyRunKeys(ID).input) ?? "{}");
    expect(input.env).toEqual({});
    expect(input.scenarios).toEqual(DOCUMENT);
    expect(runs.settled).toEqual([{ status: "running" }]);
  });

  it("names the role and the secret by the repository lowercased, as the stacks do", async () => {
    const objects = new Map([[headKeys("Acme/Web", 12, HEAD).verifyPlan, PLAN]]);
    const runs = fakeStore({ ...ROW, repo: "Acme/Web" });
    await expect(
      prepareVerifyRun(
        { ...fakeDeps(objects).deps, verifyRuns: runs.store },
        { verifyRunId: ID, installationId: 7 },
      ),
    ).resolves.toMatchObject({ repo: "acme/web", secret: "lgtmoose/verify/acme/web/staging" });
  });

  it("blocks a run with no scenarios for its head, and clones nothing", async () => {
    const f = fakeDeps(new Map());
    const runs = fakeStore(ROW);
    await expect(
      prepareVerifyRun(
        { ...f.deps, verifyRuns: runs.store },
        { verifyRunId: ID, installationId: 7 },
      ),
    ).resolves.toEqual({ run: false });
    expect(runs.settled).toEqual([
      {
        status: "blocked",
        reason: "no scenarios for this head: the verification planner wrote none",
      },
    ]);
    expect(f.cloned).toEqual([]);
    // It ended, so it says so on the PR.
    expect(f.comments).toEqual([
      {
        installationId: 7,
        target: { owner: "acme", repo: "web", number: 12 },
        body: expect.stringContaining("the verification planner wrote none"),
      },
    ]);
  });

  it("starts nothing for a run that's already settled", async () => {
    const f = fakeDeps(new Map());
    const runs = fakeStore({ ...ROW, status: "blocked" });
    await expect(
      prepareVerifyRun(
        { ...f.deps, verifyRuns: runs.store },
        { verifyRunId: ID, installationId: 7 },
      ),
    ).resolves.toEqual({ run: false });
    expect(runs.settled).toEqual([]);
    expect(f.comments).toEqual([]);
  });
});

/** A spend ledger that records the verify reservations and settlements it's asked for. */
function fakeSpend(reserved: boolean, capUsd = 20) {
  const calls: unknown[][] = [];
  const store = {
    reserveVerify: async (...args: unknown[]) => {
      calls.push(["reserve", ...args.slice(0, 4)]);
      return { reserved, repoMonthUsd: 0 };
    },
    settle: async (runId: string, costUsd: number) => {
      calls.push(["settle", runId, costUsd]);
      return undefined;
    },
  } as unknown as SpendStore;
  return {
    calls,
    spend: { store, budgets: budgetsSchema.parse({ verifyPerRepoMonthlyUsd: capUsd }) },
  };
}

describe("prepareVerifyRun: the run's runner compute against its repository's verify cap", () => {
  const compute = (hourlyUsd: number): VerifyCompute => ({
    hourlyUsd: async () => hourlyUsd,
    taskTimes: async () => undefined,
  });

  it("reserves the run task's limit and start-up allowance at its price before the clone", async () => {
    const objects = new Map([[headKeys("acme/web", 12, HEAD).verifyPlan, PLAN]]);
    const f = fakeDeps(objects);
    const ledger = fakeSpend(true, 5);
    const prepared = await prepareVerifyRun(
      {
        ...f.deps,
        spend: ledger.spend,
        verifyCompute: compute(0.6),
        verifyRuns: fakeStore(ROW).store,
      },
      { verifyRunId: ID, installationId: 7 },
    );
    expect(prepared).toMatchObject({ run: true });
    // 20 minutes of the run's own limit and 10 of start-up, at 0.60 USD an hour.
    expect(ledger.calls).toEqual([
      ["reserve", ID, { repo: "acme/web", prNumber: 12 }, expect.closeTo(0.3, 6), 5],
    ]);
    expect(f.cloned).toHaveLength(1);
  });

  it("blocks a run that would pass the cap, says so on the PR, and clones nothing", async () => {
    const objects = new Map([[headKeys("acme/web", 12, HEAD).verifyPlan, PLAN]]);
    const f = fakeDeps(objects);
    const runs = fakeStore(ROW);
    const prepared = await prepareVerifyRun(
      {
        ...f.deps,
        spend: fakeSpend(false).spend,
        verifyCompute: compute(0.6),
        verifyRuns: runs.store,
      },
      { verifyRunId: ID, installationId: 7 },
    );
    expect(prepared).toEqual({ run: false });
    expect(runs.settled).toEqual([{ status: "blocked", reason: VERIFY_BUDGET_REACHED }]);
    expect(f.cloned).toEqual([]);
    expect(f.comments).toEqual([
      expect.objectContaining({
        body: expect.stringContaining("Why: verify budget reached for this repository."),
      }),
    ]);
  });
});

describe("finishVerifyRun: settles the run's runner compute at the time ECS reports", () => {
  const TASK = "arn:aws:ecs:eu-west-1:123456789012:task/lgtmoose/abc";
  const finishCompute = async (taskArn: string | undefined, compute: Partial<VerifyCompute>) => {
    const ledger = fakeSpend(true);
    const runs = fakeStore({ ...ROW, status: "running" });
    const f = fakeDeps(new Map());
    const verifyFindings = {} as VerifyFindingStore;
    await finishVerifyRun(
      {
        ...f.deps,
        spend: ledger.spend,
        verifyRuns: runs.store,
        verifyFindings,
        verifyCompute: { ...NO_COMPUTE, hourlyUsd: async () => 0.6, ...compute },
      },
      ID,
      undefined,
      taskArn,
    );
    return { calls: ledger.calls, settled: runs.settled, logged: f.logged };
  };

  it("from the task's image pull to its stop, then records the run", async () => {
    const asked: string[] = [];
    const { calls, settled } = await finishCompute(TASK, {
      taskTimes: async (arn) => {
        asked.push(arn);
        return {
          pullStartedAt: new Date("2026-12-01T10:00:00Z"),
          startedAt: new Date("2026-12-01T10:02:00Z"),
          stoppedAt: new Date("2026-12-01T10:15:00Z"),
        };
      },
    });
    expect(asked).toEqual([TASK]);
    expect(calls).toEqual([["settle", ID, expect.closeTo(0.15, 6)]]);
    expect(settled).toEqual([{ status: "blocked", reason: "the runner left no result" }]);
  });

  it("at 0 when no task started, and at 0 for a task that stopped before it pulled", async () => {
    expect((await finishCompute(undefined, {})).calls).toEqual([["settle", ID, 0]]);
    const unpulled = await finishCompute(TASK, {
      taskTimes: async () => ({ stoppedAt: new Date("2026-12-01T10:15:00Z") }),
    });
    expect(unpulled.calls).toEqual([["settle", ID, 0]]);
  });

  it("leaves the reservation while ECS reports no stop, doesn't know the task, or can't be asked", async () => {
    const running = await finishCompute(TASK, {
      taskTimes: async () => ({ startedAt: new Date("2026-12-01T10:00:00Z") }),
    });
    const unknown = await finishCompute(TASK, { taskTimes: async () => undefined });
    const failed = await finishCompute(TASK, {
      taskTimes: async () => {
        throw new Error("throttled");
      },
    });
    for (const { calls, settled } of [running, unknown, failed]) {
      expect(calls).toEqual([]);
      // The run is still recorded.
      expect(settled).toEqual([{ status: "blocked", reason: "the runner left no result" }]);
    }
    expect(failed.logged).toContain("verify run task times unread; its reservation stands");
  });
});

describe("finishVerifyRun: settles the run from its result", () => {
  const finishWith = async (row: VerifyRunRow, result: string | undefined, error?: string) => {
    const objects = new Map<string, string>();
    if (result !== undefined) objects.set(verifyRunKeys(ID).result, result);
    const runs = fakeStore(row);
    const recorded: { failed: string[]; passed: string[] }[] = [];
    const verifyFindings: VerifyFindingStore = {
      openVerifyFindings: async () => ({
        pullRequestId: "pull",
        findings: [{ id: "f-old", scenarioId: "home", verifyRunId: "earlier" }],
      }),
      raiseVerifyFindings: async (_pull, _run, _head, raised) => {
        recorded.push({ failed: raised.map((finding) => finding.scenarioId), passed: [] });
      },
      closeVerifyFindings: async (ids) => {
        recorded.push({ failed: [], passed: [...ids] });
      },
    };
    const f = fakeDeps(objects);
    await finishVerifyRun(
      { ...f.deps, verifyRuns: runs.store, verifyFindings },
      ID,
      ...(error === undefined ? [] : [error]),
    );
    return { settled: runs.settled, recorded, comments: f.comments, logged: f.logged };
  };
  const finish = async (result: string | undefined, error?: string) =>
    (await finishWith({ ...ROW, status: "running" }, result, error)).settled;

  const ran = (id: string, verdict: "pass" | "fail") => ({
    id,
    verdict,
    steps: [],
    evidence: { consoleErrors: [], failedRequests: [] },
  });
  const completed = (scenarios: unknown[]) =>
    JSON.stringify({
      version: 1,
      status: "completed",
      summary: { pass: 0, fail: 0, blocked: 0 },
      scenarios,
    });

  it("records a completed run's findings, then settles it failed when a scenario failed", async () => {
    const { settled, recorded } = await finishWith(
      { ...ROW, status: "running" },
      completed([ran("home", "pass"), ran("cart", "fail")]),
    );
    expect(recorded).toEqual([
      { failed: ["cart"], passed: [] },
      { failed: [], passed: ["f-old"] },
    ]);
    expect(settled).toEqual([{ status: "failed" }]);
  });

  it("posts the run's comment once it's settled, as the PR's installation", async () => {
    const { comments } = await finishWith(
      { ...ROW, status: "running" },
      completed([ran("home", "pass"), ran("cart", "fail")]),
    );
    expect(comments).toEqual([
      {
        installationId: 7,
        target: { owner: "acme", repo: "web", number: 12 },
        body: expect.stringContaining("| 1 | 1 | 0 |"),
      },
    ]);
  });

  it("posts nothing for a PR with no row, and says so", async () => {
    const row: VerifyRunRow = { ...ROW, status: "running" };
    delete row.installationId;
    const { comments, logged } = await finishWith(row, completed([ran("home", "pass")]));
    expect(comments).toEqual([]);
    expect(logged).toContain("verify run comment not posted: the pull request has no row");
  });

  it("settles it passed only when every scenario passed", async () => {
    expect(await finish(completed([ran("home", "pass")]))).toEqual([{ status: "passed" }]);
    expect(
      await finish(completed([ran("home", "pass"), { id: "cart", verdict: "blocked" }])),
    ).toEqual([{ status: "blocked", reason: "1 of 2 scenarios couldn't run" }]);
    expect(await finish(completed([]))).toEqual([
      { status: "blocked", reason: "the runner ran no scenarios" },
    ]);
  });

  it("keeps the workflow's error when a workflow step also failed", async () => {
    expect(await finish(completed([ran("home", "pass")]), "States.Timeout")).toEqual([
      {
        status: "passed",
        reason: "a workflow step failed (States.Timeout)",
      },
    ]);
    expect(await finish(completed([]), "States.TaskFailed")).toEqual([
      {
        status: "blocked",
        reason: "the runner ran no scenarios; a workflow step failed (States.TaskFailed)",
      },
    ]);
  });

  it("records nothing again for a run that's already settled", async () => {
    const { settled, recorded } = await finishWith(
      { ...ROW, status: "failed" },
      completed([ran("cart", "fail")]),
    );
    expect(recorded).toEqual([]);
    expect(settled).toEqual([]);
  });

  it("posts nothing again when a finish finds the run already settled", async () => {
    const { comments } = await finishWith({ ...ROW, status: "blocked" }, undefined);
    expect(comments).toEqual([]);
  });

  it("keeps the runner's own reason for a run it blocked", async () => {
    const blocked = JSON.stringify({
      version: 1,
      status: "blocked",
      blocked: { reason: "app_not_ready", message: "The app didn't answer." },
      scenarios: [{ id: "1", verdict: "blocked", reason: "app_not_ready" }],
    });
    expect(await finish(blocked)).toEqual([
      { status: "blocked", reason: "the runner blocked the run (app_not_ready)" },
    ]);
  });

  it("keeps a runner reason only as a reason code: the result is untrusted", async () => {
    const blocked = JSON.stringify({
      version: 1,
      status: "blocked",
      blocked: { reason: "@team see http://x" },
      scenarios: [],
    });
    expect(await finish(blocked)).toEqual([
      {
        status: "blocked",
        reason: "the runner blocked the run (a reason that isn't a reason code)",
      },
    ]);
  });

  it("says when there's no result, with the workflow's error", async () => {
    expect(await finish(undefined, "States.Timeout")).toEqual([
      { status: "blocked", reason: "the run failed (States.Timeout) and left no result" },
    ]);
    expect(await finish("not json")).toEqual([
      { status: "blocked", reason: "the runner's result couldn't be read" },
    ]);
  });

  it("never reads a result that doesn't match the runner's result format as a pass", async () => {
    const unreadable = [
      // Only a status: no version or scenarios.
      { status: "completed" },
      { version: 2, status: "completed", scenarios: [] },
      // A scenario that ran under an ID the scenario format doesn't allow.
      {
        version: 1,
        status: "completed",
        scenarios: [{ id: "Not An ID", verdict: "pass", steps: [], evidence: {} }],
      },
      { version: 1, status: "completed", scenarios: [{ id: "a", verdict: "maybe" }] },
    ];
    for (const result of unreadable) {
      expect(await finish(JSON.stringify(result))).toEqual([
        { status: "blocked", reason: "the runner's result couldn't be read" },
      ]);
    }
  });
});

describe("the run task's presigned URLs", () => {
  it("are GETs for the checkout and the input for fetch, a PUT for the result for the executor, all the run's own", async () => {
    const signed: string[] = [];
    const urls = await verifyRunUrls(
      {
        presign: async (method, key, ttl) => {
          signed.push(`${method} ${key} ${ttl}`);
          return `https://bucket/${key}?sig`;
        },
      },
      { action: "verify-run", verifyRunId: ID },
      900,
    );
    expect(signed).toEqual([
      `GET runs/${ID}/checkout.tar.gz 900`,
      `GET runs/${ID}/verify-input.json 900`,
      `PUT runs/${ID}/verify-result.json 900`,
    ]);
    expect(Object.keys(urls)).toEqual(["fetch", "executor"]);
    expect(JSON.parse(urls.fetch)).toEqual({
      checkout: `https://bucket/runs/${ID}/checkout.tar.gz?sig`,
      input: `https://bucket/runs/${ID}/verify-input.json?sig`,
    });
    expect(JSON.parse(urls.executor)).toEqual({
      result: `https://bucket/runs/${ID}/verify-result.json?sig`,
    });
    await expect(
      verifyRunUrls(
        { presign: async () => "" },
        { action: "verify-run", verifyRunId: "../x" } as never,
        900,
      ),
    ).rejects.toThrow();
  });
});

describe("the control task's verify-run commands", () => {
  it("reads prepare's job and token, and finish's run and error", () => {
    expect(
      readCommand({
        LGTMOOSE_COMMAND: "verify-run-prepare",
        LGTMOOSE_EXECUTION_ARN: "arn:x",
        LGTMOOSE_JOB: "{}",
        LGTMOOSE_TASK_TOKEN: "t",
      }),
    ).toEqual({ command: "verify-run-prepare", executionArn: "arn:x", job: "{}", taskToken: "t" });
    expect(
      readCommand({
        LGTMOOSE_COMMAND: "verify-run-finish",
        LGTMOOSE_EXECUTION_ARN: "arn:x",
        LGTMOOSE_VERIFY_RUN_ID: ID,
        LGTMOOSE_ERROR: "States.Timeout",
      }),
    ).toEqual({
      command: "verify-run-finish",
      executionArn: "arn:x",
      verifyRunId: ID,
      error: "States.Timeout",
    });
    // Finish after the run task started names it, for its time.
    expect(
      readCommand({
        LGTMOOSE_COMMAND: "verify-run-finish",
        LGTMOOSE_EXECUTION_ARN: "arn:x",
        LGTMOOSE_VERIFY_RUN_ID: ID,
        LGTMOOSE_VERIFY_TASK_ARN: "arn:aws:ecs:eu-west-1:1:task/c/t",
      }),
    ).toEqual({
      command: "verify-run-finish",
      executionArn: "arn:x",
      verifyRunId: ID,
      taskArn: "arn:aws:ecs:eu-west-1:1:task/c/t",
    });
  });
});
