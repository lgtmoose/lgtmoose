import {
  type DescribeExecutionCommand,
  StartExecutionCommand,
  type StopExecutionCommand,
} from "@aws-sdk/client-sfn";
import type { SendMessageCommand } from "@aws-sdk/client-sqs";
import type { InstallationLifecycleJob } from "@lgtmoose/core";
import { describe, expect, it, vi } from "vitest";
import {
  executionArnOf,
  sfnExecutions,
  sqsConversationQueue,
  sqsDeadLetter,
} from "./dispatch-aws.js";
import { BEFORE_ANY_EVENT, added, asksFor, type Carried } from "./job.js";
import {
  PUSH_DEBOUNCE_SECONDS,
  dispatch,
  dispatchBatch,
  executionName,
  parseQueuedJob,
  planExecutionName,
  executionPrefix,
  type DispatchDeps,
  type DispatchJob,
  type DispatchedExecution,
  type WorkflowInput,
} from "./dispatch.js";

const SM = "arn:aws:states:eu-west-1:123456789012:stateMachine:Review";
const OLD = "a".repeat(40);
const NEW = "b".repeat(40);
const T1 = "2026-11-14T00:00:01.000Z";
const T2 = "2026-11-14T00:00:02.000Z";
const T3 = "2026-11-14T00:00:03.000Z";

function job(overrides: Partial<DispatchJob> = {}): DispatchJob {
  return {
    kind: "pr_updated",
    deliveryId: "d-new",
    installationId: 7,
    repo: "acme/shop",
    prNumber: 12,
    headSha: NEW,
    actor: "dev",
    receivedAt: "2026-11-14T00:01:00.000Z",
    eventAt: T2,
    ...overrides,
  };
}

function must<T>(value: T | undefined): T {
  if (value === undefined) throw new Error("missing");
  return value;
}

const arn = (name: string) => executionArnOf(SM, name);
const nameOf = (sha: string, retryFor?: string) => executionName("acme/shop", 12, sha, retryFor);
const planOf = (sha: string) => planExecutionName("acme/shop", 12, sha);

/**
 * A fake state machine and dispatch store. Names are unique for good, as in Step Functions,
 * and starting a running execution again with the same input returns it.
 */
function fakeDeps() {
  const executions = new Map<string, { input: WorkflowInput; status: string }>();
  const recorded = new Map<string, DispatchedExecution & { pr: string; stopped: boolean }>();
  const latest = new Map<string, { eventAt: Date; closed: boolean; headSha?: string }>();
  /** Command deliveries the dispatcher handled, as `${pr} ${deliveryId}`. */
  const deliveries = new Set<string>();
  /** Run status by execution ARN, as `review_runs` would have it. */
  const runs = new Map<string, string>();
  const reviewedHeads = new Set<string>();
  /** Heads whose run its trigger turned away. */
  const waitingHeads = new Set<string>();
  /** PRs whose automatic reviews are paused. */
  const pausedPrs = new Set<string>();
  /** Jobs forwarded to the conversation queue. */
  const forwarded: string[] = [];
  /** Our findings' status by their inline comment's ID, as `findings` would have it. */
  const threadFindings = new Map<number, string>();
  const calls: string[] = [];
  const deadLettered: { messageId: string; reason: string }[] = [];
  /** Repositories whose jobs fail as if the database were down. */
  const failing = new Set<string>();
  const logs: { message: string; fields?: Record<string, unknown> }[] = [];
  const pr = (repo: string, n: number) => `${repo.toLowerCase()}#${n}`;
  const deps: DispatchDeps = {
    executions: {
      arnOf: arn,
      async start(name, input) {
        calls.push(`start ${name}`);
        const existing = executions.get(name);
        if (existing === undefined) {
          executions.set(name, { input, status: "RUNNING" });
          return { started: true };
        }
        const same = JSON.stringify(existing.input) === JSON.stringify(input);
        return { started: existing.status === "RUNNING" && same };
      },
      async status(executionArn) {
        return executions.get(executionArn.slice(executionArn.lastIndexOf(":") + 1))?.status;
      },
      async deliveryOf(executionArn) {
        return executions.get(executionArn.slice(executionArn.lastIndexOf(":") + 1))?.input
          .deliveryId;
      },
      async stop(executionArn) {
        calls.push(`stop ${executionArn}`);
        const execution = executions.get(executionArn.slice(executionArn.lastIndexOf(":") + 1));
        if (execution?.status === "RUNNING") execution.status = "ABORTED";
      },
    },
    store: {
      async latest(repo, n) {
        if (failing.has(repo)) throw new Error("database unavailable");
        return latest.get(pr(repo, n));
      },
      async advance(repo, n, eventAt, closed, headSha) {
        const head = headSha ?? latest.get(pr(repo, n))?.headSha;
        latest.set(pr(repo, n), {
          eventAt,
          closed,
          ...(head === undefined ? {} : { headSha: head }),
        });
      },
      async record(repo, n, execution) {
        const known = recorded.get(execution.executionArn);
        if (known === undefined) {
          recorded.set(execution.executionArn, { ...execution, pr: pr(repo, n), stopped: false });
        }
      },
      async carry(executionArn, carried) {
        if (!asksFor(carried)) return;
        calls.push(`carry ${executionArn}`);
        const known = recorded.get(executionArn);
        if (known !== undefined)
          known.merged =
            known.merged === undefined ? carried : added(known.merged, carried).carried;
      },
      async noteDelivery(repo, n, deliveryId) {
        deliveries.add(`${pr(repo, n)} ${deliveryId}`);
      },
      async startedFor(repo, n, deliveryId) {
        return deliveries.has(`${pr(repo, n)} ${deliveryId}`);
      },
      async runState(executionArn) {
        // "running" is a run planned to review code, "conversation" one planned only to judge
        // replies or answer explains; "preparing" (or none yet) one not planned yet, "taken" one
        // not planned yet that took the PR's replies (NIC-1288).
        const status = runs.get(executionArn) ?? "preparing";
        if (["running", "succeeded", "covered"].includes(status)) return "reviewing";
        if (status === "preparing" || status === "taken") return status;
        return status === "conversation" ? "conversation" : "waiting";
      },
      async unstopped(repo, n) {
        return [...recorded.values()]
          .filter((r) => r.pr === pr(repo, n) && !r.stopped)
          .map(({ executionArn, headSha, eventAt, request, merged }) => ({
            executionArn,
            headSha,
            eventAt,
            ...(merged === undefined ? {} : { merged }),
            ...(request === undefined ? {} : { request }),
          }));
      },
      async supersededUnplanned(executionArn) {
        return runs.get(executionArn) === "superseded";
      },
      async supersedeRun(executionArn) {
        calls.push(`supersede ${executionArn}`);
        if (runs.get(executionArn) === "running") runs.set(executionArn, "superseded");
      },
      async markStopped(executionArn) {
        calls.push(`marked ${executionArn}`);
        const row = recorded.get(executionArn);
        if (row) row.stopped = true;
      },
      async reviewed(_repo, _n, headSha) {
        return reviewedHeads.has(headSha);
      },
      async waitedForTrigger(_repo, _n, headSha) {
        return waitingHeads.has(headSha);
      },
      async paused(repo, n) {
        return pausedPrs.has(pr(repo, n));
      },
      async followThread(_repo, _n, commentId, resolved, actor) {
        calls.push(`thread ${commentId} ${resolved ? "resolved" : "unresolved"} by ${actor}`);
        const status = threadFindings.get(commentId);
        if (resolved && status === "open (blocking)") return { changed: 0, held: 1 };
        if (resolved && (status === "open" || status === "outdated")) {
          threadFindings.set(commentId, "resolved_by_human");
          return { changed: 1, held: 0 };
        }
        if (!resolved && status === "resolved_by_human") {
          threadFindings.set(commentId, "open");
          return { changed: 1, held: 0 };
        }
        return { changed: 0, held: 0 };
      },
    },
    async deadLetter(record, reason) {
      deadLettered.push({ messageId: record.messageId, reason });
    },
    conversation: {
      async send(job) {
        forwarded.push(job.deliveryId);
      },
    },
    log: (message, fields) => logs.push({ message, ...(fields ? { fields } : {}) }),
  };
  const status = (name: string) => executions.get(name)?.status;
  return {
    deps,
    executions,
    recorded,
    runs,
    latest,
    reviewedHeads,
    waitingHeads,
    pausedPrs,
    forwarded,
    threadFindings,
    calls,
    logs,
    status,
    deadLettered,
    failing,
  };
}

describe("executionName", () => {
  it("names the execution after the repository, the PR and the head", () => {
    const name = executionName("Acme/Shop", 12, NEW);
    expect(name).toMatch(/^acme_shop-[0-9a-f]{12}-12-b{40}$/);
    // No dots: Step Functions advises against them in names with CloudWatch logging.
    expect(executionName("acme/shop.js", 12, NEW)).toMatch(/^acme_shop-js-[0-9a-f]{12}-12-/);
    expect(name).toBe(executionName("acme/shop", 12, NEW));
  });

  it("fits Step Functions' limits for long names, SHA-256 heads and retries", () => {
    const repo = `${"o".repeat(39)}/${"r".repeat(100)}`;
    const name = executionName(repo, 2_147_483_647, "c".repeat(64));
    expect(name).toMatch(/^[A-Za-z0-9_.-]+$/);
    expect(name.endsWith(`-2147483647-${"c".repeat(40)}`)).toBe(true);
    const retry = executionName(repo, 2_147_483_647, "c".repeat(64), "delivery");
    expect(retry.length).toBeLessThanOrEqual(80);
    expect(retry).toMatch(new RegExp(`^${name}-[0-9a-f]{8}$`));
  });

  it("keeps repositories apart whose names only differ in the owner/name split", () => {
    expect(executionPrefix("a-b/c", 1)).not.toBe(executionPrefix("a/b-c", 1));
    expect(executionPrefix("a_b/c", 1)).not.toBe(executionPrefix("a/b_c", 1));
    expect(executionPrefix("a/b.c", 1)).not.toBe(executionPrefix("a/b-c", 1));
  });
});

describe("dispatch", () => {
  it("records and starts a push's review with the debounce wait and its job as input", async () => {
    const f = fakeDeps();
    const result = await dispatch(f.deps, job());
    expect(result).toEqual({ action: "started", executionArn: arn(nameOf(NEW)), stopped: [] });
    expect(f.executions.get(nameOf(NEW))?.input).toEqual({
      ...job(),
      debounceSeconds: PUSH_DEBOUNCE_SECONDS,
    });
    expect(f.recorded.get(arn(nameOf(NEW)))).toMatchObject({ headSha: NEW, eventAt: new Date(T2) });
  });

  it("starts an opened or ready PR's review at once", async () => {
    const f = fakeDeps();
    await dispatch(f.deps, job({ kind: "pr_opened", headSha: OLD, eventAt: T1 }));
    await dispatch(f.deps, job({ kind: "pr_ready" }));
    expect(f.executions.get(nameOf(OLD))?.input.debounceSeconds).toBe(0);
    expect(f.executions.get(nameOf(NEW))?.input.debounceSeconds).toBe(0);
  });

  it("stops older jobs' executions, marking each run superseded before the stop", async () => {
    const f = fakeDeps();
    await dispatch(f.deps, job({ headSha: OLD, eventAt: T1, deliveryId: "d-old" }));
    f.runs.set(arn(nameOf(OLD)), "running");
    await dispatch(f.deps, job({ kind: "pr_opened", repo: "acme/other", eventAt: T1 }));
    f.calls.length = 0;
    const result = await dispatch(f.deps, job());
    expect(result).toEqual({
      action: "started",
      executionArn: arn(nameOf(NEW)),
      stopped: [arn(nameOf(OLD))],
    });
    expect(f.calls).toEqual([
      `start ${nameOf(NEW)}`,
      `supersede ${arn(nameOf(OLD))}`,
      `stop ${arn(nameOf(OLD))}`,
      `marked ${arn(nameOf(OLD))}`,
    ]);
    expect(f.runs.get(arn(nameOf(OLD)))).toBe("superseded");
    // Other PRs' executions keep running.
    expect(f.executions.get(executionName("acme/other", 12, NEW))?.status).toBe("RUNNING");
  });

  it("starts no second review of a head when the repository was renamed meanwhile (NIC-2510)", async () => {
    const f = fakeDeps();
    await dispatch(f.deps, job());
    // The rename moved the execution's record to the new name with the pull request's.
    must(f.recorded.get(arn(nameOf(NEW)))).pr = "acme/renamed#12";
    const again = job({ repo: "acme/renamed", deliveryId: "d-again" });
    expect(await dispatch(f.deps, again)).toMatchObject({ action: "duplicate" });
    expect([...f.executions.keys()]).toEqual([nameOf(NEW)]);
  });

  it("does nothing for a push older than the PR's newest, even one GitHub sent late", async () => {
    const f = fakeDeps();
    await dispatch(f.deps, job());
    const result = await dispatch(f.deps, job({ headSha: OLD, eventAt: T1, deliveryId: "d-old" }));
    expect(result).toMatchObject({ action: "stale" });
    expect(f.status(nameOf(NEW))).toBe("RUNNING");
    expect(f.executions.has(nameOf(OLD))).toBe(false);
  });

  it("ignores an old push redelivered while its own execution still runs", async () => {
    const f = fakeDeps();
    const old = job({ headSha: OLD, eventAt: T1, deliveryId: "d-old" });
    await dispatch(f.deps, old);
    await dispatch(f.deps, job());
    // Say the stop hasn't taken yet: starting the old one again with the same input would
    // "succeed", as Step Functions returns a running execution.
    must(f.executions.get(nameOf(OLD))).status = "RUNNING";
    expect(await dispatch(f.deps, old)).toMatchObject({ action: "stale" });
    expect(f.status(nameOf(NEW))).toBe("RUNNING");
  });

  it("does nothing for an open that arrives after a later push", async () => {
    const f = fakeDeps();
    await dispatch(f.deps, job());
    const opened = job({ kind: "pr_opened", headSha: OLD, eventAt: T1, deliveryId: "d-open" });
    expect(await dispatch(f.deps, opened)).toMatchObject({ action: "stale" });
    expect(f.status(nameOf(NEW))).toBe("RUNNING");
  });

  it("runs both jobs of the same second: prepare tells them apart by the real head", async () => {
    const f = fakeDeps();
    await dispatch(f.deps, job({ headSha: OLD, deliveryId: "d-old" }));
    const result = await dispatch(f.deps, job());
    expect(result).toMatchObject({ action: "started", stopped: [] });
    expect(f.status(nameOf(OLD))).toBe("RUNNING");
  });

  it("stops older executions in parallel, and finishes the others when one fails", async () => {
    const f = fakeDeps();
    const shas = ["1", "2", "3"].map((c) => c.repeat(40));
    for (const [i, sha] of shas.entries()) {
      await dispatch(f.deps, job({ headSha: sha, eventAt: T1, deliveryId: `d-${i}` }));
    }
    const { executions } = f.deps;
    const real = { ...executions };
    let inFlight = 0;
    let most = 0;
    executions.stop = async (executionArn, cause) => {
      inFlight += 1;
      most = Math.max(most, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight -= 1;
      if (executionArn === arn(nameOf(shas[1] ?? ""))) throw new Error("throttled");
      await real.stop(executionArn, cause);
    };
    await expect(dispatch(f.deps, job())).rejects.toThrow("throttled");
    expect(most).toBe(3);
    expect(f.status(nameOf(shas[0] ?? ""))).toBe("ABORTED");
    expect(f.status(nameOf(shas[2] ?? ""))).toBe("ABORTED");
    expect(f.recorded.get(arn(nameOf(shas[1] ?? "")))?.stopped).toBe(false);
  });

  it("supersedes again when the same message is retried after a failed stop", async () => {
    const f = fakeDeps();
    await dispatch(f.deps, job({ headSha: OLD, eventAt: T1, deliveryId: "d-old" }));
    f.runs.set(arn(nameOf(OLD)), "running");
    const { executions } = f.deps;
    const real = { ...executions };
    let fail = true;
    executions.stop = async (executionArn, cause) => {
      if (fail) throw new Error("throttled");
      await real.stop(executionArn, cause);
    };
    await expect(dispatch(f.deps, job())).rejects.toThrow("throttled");
    // The run was marked before the stop; the execution wasn't marked stopped.
    expect(f.runs.get(arn(nameOf(OLD)))).toBe("superseded");
    expect(f.recorded.get(arn(nameOf(OLD)))?.stopped).toBe(false);
    fail = false;
    expect(await dispatch(f.deps, job())).toMatchObject({ stopped: [arn(nameOf(OLD))] });
    expect(f.status(nameOf(OLD))).toBe("ABORTED");
  });

  it("stops every execution of a closed PR, and ignores pushes from before the close", async () => {
    const f = fakeDeps();
    await dispatch(f.deps, job());
    const closed = job({ kind: "pr_closed", eventAt: T2, deliveryId: "d-close" });
    expect(await dispatch(f.deps, closed)).toEqual({
      action: "stopped",
      stopped: [arn(nameOf(NEW))],
    });
    expect(f.status(nameOf(NEW))).toBe("ABORTED");
    const late = job({ headSha: OLD, eventAt: T1, deliveryId: "d-late" });
    expect(await dispatch(f.deps, late)).toMatchObject({ action: "stale" });
    // A reopen in the same second as the close is taken as before it.
    const tie = job({ kind: "pr_opened", eventAt: T2, deliveryId: "d-tie" });
    expect(await dispatch(f.deps, tie)).toMatchObject({ action: "stale" });
  });

  it("keeps a reopened PR's review when the close arrives after the reopen", async () => {
    const f = fakeDeps();
    await dispatch(f.deps, job({ kind: "pr_opened", eventAt: T3, deliveryId: "d-reopen" }));
    const close = job({ kind: "pr_closed", eventAt: T2, deliveryId: "d-close" });
    expect(await dispatch(f.deps, close)).toMatchObject({ action: "stale" });
    expect(f.status(nameOf(NEW))).toBe("RUNNING");
  });

  it("reviews a PR reopened at the head its close stopped, once per delivery", async () => {
    const f = fakeDeps();
    await dispatch(f.deps, job({ kind: "pr_opened", eventAt: T1, deliveryId: "d-open" }));
    await dispatch(f.deps, job({ kind: "pr_closed", eventAt: T2, deliveryId: "d-close" }));
    const reopened = job({ kind: "pr_opened", eventAt: T3, deliveryId: "d-reopen" });
    const retry = nameOf(NEW, "d-reopen");
    expect(await dispatch(f.deps, reopened)).toEqual({
      action: "retried",
      executionArn: arn(retry),
      stopped: [],
    });
    expect(f.status(retry)).toBe("RUNNING");
    expect(retry.startsWith(executionPrefix("acme/shop", 12))).toBe(true);

    // The same delivery again, once its retry has ended: a duplicate.
    must(f.executions.get(retry)).status = "FAILED";
    expect(await dispatch(f.deps, reopened)).toMatchObject({ action: "duplicate", name: retry });
  });

  it("doesn't start a second retry while the first still runs", async () => {
    const f = fakeDeps();
    await dispatch(f.deps, job({ kind: "pr_opened", eventAt: T1, deliveryId: "d-open" }));
    await dispatch(f.deps, job({ kind: "pr_closed", eventAt: T2, deliveryId: "d-close" }));
    await dispatch(f.deps, job({ kind: "pr_opened", eventAt: T3, deliveryId: "d-reopen" }));
    const ready = job({
      kind: "pr_ready",
      eventAt: "2026-11-14T00:00:04.000Z",
      deliveryId: "d-ready",
    });
    expect(await dispatch(f.deps, ready)).toMatchObject({ action: "duplicate", stopped: [] });
    expect(f.status(nameOf(NEW, "d-reopen"))).toBe("RUNNING");
    expect(f.executions.has(nameOf(NEW, "d-ready"))).toBe(false);
  });

  it("starts no review of a head that a run reviewed, or one still running", async () => {
    const f = fakeDeps();
    await dispatch(f.deps, job({ kind: "pr_opened", eventAt: T1, deliveryId: "d-open" }));
    await dispatch(f.deps, job({ kind: "pr_closed", eventAt: T2, deliveryId: "d-close" }));
    // An earlier reopen's retry posted the review for this head.
    f.reviewedHeads.add(NEW);
    const again = job({ kind: "pr_opened", eventAt: T3, deliveryId: "d-again" });
    // Its run only reviews if the diff changed with the base while it was closed (NIC-2363).
    expect(await dispatch(f.deps, again)).toMatchObject({ action: "retried" });
    expect(must(f.executions.get(nameOf(NEW, "d-again"))).input.baseChanged).toBe(true);
    // A second job for a head whose execution still runs is a duplicate too.
    const g = fakeDeps();
    await dispatch(g.deps, job({ kind: "pr_opened", eventAt: T1, deliveryId: "d-open" }));
    const ready = job({ kind: "pr_ready", eventAt: T3, deliveryId: "d-ready" });
    expect(await dispatch(g.deps, ready)).toMatchObject({ action: "duplicate", stopped: [] });
    expect(g.status(nameOf(NEW))).toBe("RUNNING");
  });

  it("decides again on a reviewed head marked ready, on a paused PR too (NIC-2113)", async () => {
    const f = fakeDeps();
    await dispatch(f.deps, job({ requested: "review", actor: "lead", eventAt: T1 }));
    must(f.executions.get(nameOf(NEW))).status = "SUCCEEDED";
    f.reviewedHeads.add(NEW);
    f.pausedPrs.add("acme/shop#12");
    const ready = job({ kind: "pr_ready", eventAt: T2, deliveryId: "d-ready" });
    expect(await dispatch(f.deps, ready)).toMatchObject({ action: "retried" });
    expect(f.executions.get(nameOf(NEW, "d-ready"))?.input).toMatchObject({
      requested: "review",
      claimsOnly: true,
      verifySettled: true,
    });
    // A head no run reviewed gets its normal review.
    const g = fakeDeps();
    expect(await dispatch(g.deps, ready)).toMatchObject({ action: "started" });
    expect(g.executions.get(nameOf(NEW))?.input).not.toHaveProperty("claimsOnly");
  });

  it("reviews a head again after a force-push back to it, when a later push stopped it", async () => {
    const f = fakeDeps();
    await dispatch(f.deps, job({ headSha: OLD, eventAt: T1, deliveryId: "d-1" }));
    await dispatch(f.deps, job({ eventAt: T2, deliveryId: "d-2" }));
    const back = job({ headSha: OLD, eventAt: T3, deliveryId: "d-3" });
    const retry = nameOf(OLD, "d-3");
    expect(await dispatch(f.deps, back)).toEqual({
      action: "retried",
      executionArn: arn(retry),
      stopped: [arn(nameOf(NEW))],
    });
    expect(f.status(retry)).toBe("RUNNING");
    expect(f.status(nameOf(NEW))).toBe("ABORTED");
  });

  it("forwards comment jobs and submitted reviews to the conversation queue", async () => {
    const f = fakeDeps();
    const comment = job({ kind: "comment", commentId: 3, deliveryId: "c-1" });
    expect(await dispatch(f.deps, comment)).toEqual({ action: "forwarded" });
    const inline = job({ kind: "review_comment", commentId: 4, deliveryId: "c-2" });
    expect(await dispatch(f.deps, inline)).toEqual({ action: "forwarded" });
    // A review goes under its review ID, so two deliveries of it dedupe on the queue.
    const review = job({ kind: "review", reviewId: 5, deliveryId: "r-1" });
    expect(await dispatch(f.deps, review)).toEqual({ action: "forwarded" });
    expect(await dispatch(f.deps, { ...review, deliveryId: "r-2" })).toEqual({
      action: "forwarded",
    });
    expect(f.forwarded).toEqual(["c-1", "c-2", "review-5", "review-5"]);
    expect(await dispatch(f.deps, job({ kind: "review" }))).toMatchObject({ action: "ignored" });
    // Without a conversation queue, comments are dropped as before.
    const withoutQueue: DispatchDeps = { ...f.deps };
    delete withoutQueue.conversation;
    expect(await dispatch(withoutQueue, comment)).toMatchObject({ action: "deferred" });
    expect(f.executions.size).toBe(0);
  });

  it("ignores a push without a head", async () => {
    const f = fakeDeps();
    const headless = job();
    delete headless.headSha;
    expect(await dispatch(f.deps, headless)).toEqual({ action: "ignored", reason: "no head SHA" });
    expect(f.executions.size).toBe(0);
  });
});

describe("dispatch: pause and requested reviews", () => {
  it("starts no automatic review on a paused PR, but keeps its event time", async () => {
    const f = fakeDeps();
    f.pausedPrs.add("acme/shop#12");
    expect(await dispatch(f.deps, job())).toEqual({ action: "paused" });
    expect(f.executions.size).toBe(0);
    // An older push stays stale: the paused one still advanced the PR's event time.
    const older = job({ headSha: OLD, eventAt: T1 });
    expect(await dispatch(f.deps, older)).toMatchObject({ action: "stale" });
  });

  it("runs a review a person asked for on a paused PR, at once", async () => {
    const f = fakeDeps();
    f.pausedPrs.add("acme/shop#12");
    const asked = job({ requested: "review", deliveryId: "command-7-review" });
    expect(await dispatch(f.deps, asked)).toMatchObject({ action: "started" });
    expect(f.executions.get(nameOf(NEW))?.input.debounceSeconds).toBe(0);
  });

  it("uses the deployment's push wait, and none for a label", async () => {
    const f = fakeDeps();
    f.deps.pushDebounceSeconds = 300;
    await dispatch(f.deps, job({ headSha: OLD, eventAt: T1 }));
    expect(f.executions.get(nameOf(OLD))?.input.debounceSeconds).toBe(300);
    await dispatch(f.deps, job({ kind: "pr_labeled", label: "lgtmoose:review" }));
    expect(f.executions.get(nameOf(NEW))?.input).toMatchObject({
      kind: "pr_labeled",
      label: "lgtmoose:review",
      debounceSeconds: 0,
    });
  });

  it("drops a bot's label on a reviewed head (our own status labels) before anything else", async () => {
    const f = fakeDeps();
    f.reviewedHeads.add(NEW);
    const ours = job({
      kind: "pr_labeled",
      label: "Approved",
      actor: "moose[bot]",
      botActor: true,
    });
    expect(await dispatch(f.deps, ours)).toEqual({
      action: "ignored",
      reason: "a bot's label on a reviewed head",
    });
    expect(f.calls).toEqual([]);
    expect(f.executions.size).toBe(0);
    expect(f.recorded.size).toBe(0);
    // A person's label on that head still goes through, as a duplicate.
    const person = job({ kind: "pr_labeled", label: "lgtmoose:review", deliveryId: "d-person" });
    expect(await dispatch(f.deps, person)).toMatchObject({ action: "started" });
  });

  it("holds a listed bot's push on a paused PR, and starts it on another (NIC-2117)", async () => {
    const f = fakeDeps();
    const push = job({ actor: "claude[bot]", botActor: true });
    f.pausedPrs.add("acme/shop#12");
    expect(await dispatch(f.deps, push)).toEqual({ action: "paused" });
    f.pausedPrs.clear();
    expect(await dispatch(f.deps, { ...push, deliveryId: "d-2" })).toMatchObject({
      action: "started",
    });
    expect(f.executions.get(nameOf(NEW))?.input).toMatchObject({ botActor: true });
  });

  it("starts a label's run on a paused PR: the repo's trigger decides in the prepare step", async () => {
    const f = fakeDeps();
    f.pausedPrs.add("acme/shop#12");
    const labelled = job({ kind: "pr_labeled", label: "lgtmoose:review" });
    expect(await dispatch(f.deps, labelled)).toMatchObject({ action: "started" });
  });

  it("starts a credentials wait whose label came off on a paused PR, for its gate to turn away", async () => {
    const f = fakeDeps();
    f.pausedPrs.add("acme/shop#12");
    const gone = job({ kind: "pr_labeled", labelGone: true });
    expect(await dispatch(f.deps, gone)).toMatchObject({ action: "started" });
    // Marked, so if it's gated as a push (the trigger changed), the pause still holds.
    expect(JSON.stringify([...f.executions.values()].map((e) => e.input))).toContain(
      '"pausedPr":true',
    );
    // Not paused: unmarked.
    const open = fakeDeps();
    await dispatch(open.deps, gone);
    expect(JSON.stringify([...open.executions.values()].map((e) => e.input))).not.toContain(
      "pausedPr",
    );
  });

  it("starts a label's run again for a head whose run waited, and not for a reviewed one", async () => {
    const f = fakeDeps();
    // The push's run waited for the label: its execution ended, and nothing was reviewed.
    await dispatch(f.deps, job({ eventAt: T1 }));
    must(f.executions.get(nameOf(NEW))).status = "SUCCEEDED";
    const labelled = job({ kind: "pr_labeled", label: "lgtmoose:review", deliveryId: "d-label" });
    expect(await dispatch(f.deps, labelled)).toMatchObject({
      action: "retried",
      executionArn: arn(nameOf(NEW, "d-label")),
    });
    // Once the head is reviewed, a label added again is a duplicate.
    must(f.executions.get(nameOf(NEW, "d-label"))).status = "SUCCEEDED";
    f.reviewedHeads.add(NEW);
    const again = job({
      kind: "pr_labeled",
      label: "lgtmoose:review",
      deliveryId: "d-label-2",
      eventAt: T3,
    });
    expect(await dispatch(f.deps, again)).toMatchObject({ action: "duplicate" });
  });

  it("starts a full review of a reviewed head, once per request", async () => {
    const f = fakeDeps();
    f.reviewedHeads.add(NEW);
    expect(await dispatch(f.deps, job())).toMatchObject({ action: "started" });
    must(f.executions.get(nameOf(NEW))).status = "SUCCEEDED";
    const full = job({ requested: "full_review", deliveryId: "command-8-full" });
    expect(await dispatch(f.deps, full)).toMatchObject({
      action: "retried",
      executionArn: arn(nameOf(NEW, "command-8-full")),
    });
    expect(f.executions.get(nameOf(NEW, "command-8-full"))?.input.requested).toBe("full_review");
    // The same request again (a redelivery) starts nothing new: the execution has its name.
    await dispatch(f.deps, full);
    expect(f.executions.size).toBe(2);
    must(f.executions.get(nameOf(NEW, "command-8-full"))).status = "SUCCEEDED";
    expect(await dispatch(f.deps, full)).toMatchObject({ action: "duplicate" });
    expect(f.executions.size).toBe(2);
  });

  it("starts the full review the approval gate waits for, once per head, never on a paused PR (NIC-1659)", async () => {
    const f = fakeDeps();
    f.reviewedHeads.add(NEW);
    expect(await dispatch(f.deps, job())).toMatchObject({ action: "started" });
    must(f.executions.get(nameOf(NEW))).status = "SUCCEEDED";
    const gated = job({ fullForApproval: true, deliveryId: "reconcile-gate", eventAt: T3 });
    expect(await dispatch(f.deps, gated)).toMatchObject({
      action: "retried",
      executionArn: arn(nameOf(NEW, "reconcile-gate")),
    });
    const input = must(f.executions.get(nameOf(NEW, "reconcile-gate"))).input;
    expect(input).toMatchObject({ fullForApproval: true, kind: "pr_updated" });
    expect(input.requested).toBeUndefined();
    // Recorded with no request: a push that stops it carries nothing on.
    const recorded = must(f.recorded.get(arn(nameOf(NEW, "reconcile-gate"))));
    expect(recorded.headSha).toBe(NEW);
    expect(recorded.request).toBeUndefined();
    // The next sweep's copy starts nothing, running or ended.
    expect(await dispatch(f.deps, gated)).toMatchObject({ action: "retried" });
    must(f.executions.get(nameOf(NEW, "reconcile-gate"))).status = "FAILED";
    expect(await dispatch(f.deps, gated)).toMatchObject({ action: "duplicate" });
    expect(f.executions.size).toBe(2);

    // On a paused PR it doesn't run.
    const paused = fakeDeps();
    paused.reviewedHeads.add(NEW);
    paused.pausedPrs.add("acme/shop#12");
    expect(await dispatch(paused.deps, gated)).toMatchObject({ action: "paused" });
    expect(paused.executions.size).toBe(0);
  });

  describe("a changed base (NIC-2363)", () => {
    const edited = (overrides: Partial<DispatchJob> = {}) =>
      job({ baseChanged: true, deliveryId: "edit-1", eventAt: T3, ...overrides });
    const DECIDES = { requested: "review", claimsOnly: true, verifySettled: true };
    const started = (f: ReturnType<typeof fakeDeps>, delivery: string) =>
      must(f.executions.get(nameOf(NEW, delivery))).input;

    it("starts a run of its own on a reviewed head, at once, and once per delivery", async () => {
      const f = fakeDeps();
      f.reviewedHeads.add(NEW);
      expect(await dispatch(f.deps, edited())).toMatchObject({ action: "retried", stopped: [] });
      expect(started(f, "edit-1")).toEqual({ ...edited(), debounceSeconds: 0 });
      must(f.executions.get(nameOf(NEW, "edit-1"))).status = "SUCCEEDED";
      expect(await dispatch(f.deps, edited())).toMatchObject({ action: "duplicate" });
      expect(f.executions.size).toBe(1);
    });

    it("starts nothing on a head with no review, and doesn't make its push stale", async () => {
      const f = fakeDeps();
      expect(await dispatch(f.deps, edited())).toMatchObject({ action: "ignored" });
      expect(f.executions.size).toBe(0);
      expect(await dispatch(f.deps, job())).toMatchObject({ action: "started" });
    });

    it("gates a head its trigger turned away again on the new base, as a push", async () => {
      const f = fakeDeps();
      await dispatch(f.deps, job());
      f.waitingHeads.add(NEW);
      // Still ending: its run read the base as it was, or reads the new one.
      expect(must(f.executions.get(nameOf(NEW))).status).toBe("RUNNING");
      must(f.executions.get(nameOf(NEW))).status = "SUCCEEDED";
      expect(await dispatch(f.deps, edited())).toMatchObject({ action: "retried", stopped: [] });
      expect(started(f, "edit-1").baseChanged).toBeUndefined();
      expect(started(f, "edit-1").requested).toBeUndefined();
      must(f.executions.get(nameOf(NEW, "edit-1"))).status = "SUCCEEDED";
      expect(await dispatch(f.deps, edited())).toMatchObject({ action: "duplicate" });
      f.pausedPrs.add("acme/shop#12");
      expect(await dispatch(f.deps, edited({ deliveryId: "edit-2" }))).toEqual({
        action: "paused",
      });
      expect(f.executions.size).toBe(2);
    });

    it("is compared on a paused PR too, once per delivery (NIC-2373)", async () => {
      const f = fakeDeps();
      f.reviewedHeads.add(NEW);
      f.pausedPrs.add("acme/shop#12");
      expect(await dispatch(f.deps, edited())).toMatchObject({ action: "retried" });
      expect(started(f, "edit-1")).toEqual({ ...edited(), debounceSeconds: 0 });
      must(f.executions.get(nameOf(NEW, "edit-1"))).status = "SUCCEEDED";
      expect(await dispatch(f.deps, edited())).toMatchObject({ action: "duplicate" });
      // A push there still starts nothing.
      const push = job({ eventAt: "2026-11-14T00:00:04.000Z", deliveryId: "push-4" });
      expect(await dispatch(f.deps, push)).toEqual({ action: "paused" });
      expect(f.executions.size).toBe(1);
    });

    it("leaves a paused PR's first review running: its head has no result yet (NIC-2373)", async () => {
      const f = fakeDeps();
      await dispatch(f.deps, job({ eventAt: T2 }));
      f.pausedPrs.add("acme/shop#12");
      expect(await dispatch(f.deps, edited())).toEqual({ action: "paused" });
      expect(f.status(nameOf(NEW))).toBe("RUNNING");
      expect(f.executions.size).toBe(1);
    });

    it("carries on the full review it stops on a paused PR (NIC-2373)", async () => {
      const f = fakeDeps();
      f.reviewedHeads.add(NEW);
      f.pausedPrs.add("acme/shop#12");
      await dispatch(f.deps, job({ requested: "full_review", actor: "lead", deliveryId: "full" }));
      f.runs.set(arn(nameOf(NEW, "full")), "running");
      await dispatch(f.deps, edited());
      expect(f.status(nameOf(NEW, "full"))).toBe("ABORTED");
      expect(started(f, "edit-1")).toMatchObject({ requested: "full_review", actor: "lead" });
    });

    it("starts nothing on a closed pull request", async () => {
      const closed = fakeDeps();
      closed.reviewedHeads.add(NEW);
      await dispatch(closed.deps, job({ kind: "pr_closed", eventAt: T3 }));
      expect(await dispatch(closed.deps, edited())).toMatchObject({ action: "stale" });
      expect(closed.executions.size).toBe(0);
    });

    it("stops the run reviewing the head and carries on what it was asked for", async () => {
      const f = fakeDeps();
      const asked = job({ requested: "full_review", actor: "lead", deliveryId: "full-1" });
      await dispatch(f.deps, asked);
      const running = arn(nameOf(NEW, "full-1"));
      f.runs.set(running, "running");
      expect(await dispatch(f.deps, edited())).toMatchObject({ action: "retried" });
      expect(f.status(nameOf(NEW, "full-1"))).toBe("ABORTED");
      expect(f.runs.get(running)).toBe("superseded");
      expect(started(f, "edit-1")).toMatchObject({
        baseChanged: true,
        requested: "full_review",
        actor: "lead",
      });
    });

    it("stops the run of the base change before it, and may only decide again", async () => {
      const f = fakeDeps();
      f.reviewedHeads.add(NEW);
      await dispatch(f.deps, edited({ eventAt: T2 }));
      f.runs.set(arn(nameOf(NEW, "edit-1")), "running");
      await dispatch(f.deps, edited({ deliveryId: "edit-2" }));
      expect(f.status(nameOf(NEW, "edit-1"))).toBe("ABORTED");
      expect(started(f, "edit-2")).toMatchObject({ baseChanged: true, ...DECIDES });
    });

    it("has a review asked for after one leave the run reviewing the head", async () => {
      const f = fakeDeps();
      f.reviewedHeads.add(NEW);
      const asked = () => edited({ requested: "review", actor: "dev", deliveryId: "command-1" });
      expect(await dispatch(f.deps, asked())).toMatchObject({ action: "retried" });
      expect(started(f, "command-1")).toMatchObject({ requested: "review", baseChanged: true });
      expect(started(f, "command-1")).not.toHaveProperty("claimsOnly");

      const busy = fakeDeps();
      busy.reviewedHeads.add(NEW);
      await dispatch(busy.deps, edited({ eventAt: T2 }));
      busy.runs.set(arn(nameOf(NEW, "edit-1")), "running");
      expect(await dispatch(busy.deps, asked())).toMatchObject({ action: "duplicate" });
      expect(busy.status(nameOf(NEW, "edit-1"))).toBe("RUNNING");
    });

    describe("that no run compared", () => {
      const reviewed = async () => {
        const f = fakeDeps();
        await dispatch(f.deps, job({ eventAt: T1, deliveryId: "push-1" }));
        must(f.executions.get(nameOf(NEW))).status = "SUCCEEDED";
        f.reviewedHeads.add(NEW);
        return f;
      };
      const reopened = () => job({ kind: "pr_opened", eventAt: T3, deliveryId: "open-1" });

      it("is compared when the PR is reopened, or a push goes back to the reviewed head", async () => {
        const closed = await reviewed();
        await dispatch(closed.deps, edited({ eventAt: T2 }));
        await dispatch(closed.deps, job({ kind: "pr_closed", eventAt: T2, deliveryId: "close-1" }));
        expect(closed.status(nameOf(NEW, "edit-1"))).toBe("ABORTED");
        expect(await dispatch(closed.deps, reopened())).toMatchObject({ action: "retried" });
        expect(started(closed, "open-1")).toMatchObject({ kind: "pr_opened", baseChanged: true });
        const recorded = must(closed.recorded.get(arn(nameOf(NEW, "open-1"))));
        expect(recorded.request).toEqual({ labels: [], baseChanged: true });

        const pushed = await reviewed();
        await dispatch(pushed.deps, job({ headSha: OLD, eventAt: T2, deliveryId: "push-2" }));
        expect(
          await dispatch(pushed.deps, edited({ headSha: OLD, eventAt: T2 })),
        ).not.toMatchObject({ action: "stale" });
        const back = job({ eventAt: T3, deliveryId: "push-3" });
        expect(await dispatch(pushed.deps, back)).toMatchObject({ action: "retried" });
        expect(started(pushed, "push-3")).toMatchObject({ baseChanged: true });
      });

      it("starts one run: not for a redelivery, nor while one for the head is going", async () => {
        const f = await reviewed();
        const again = job({ eventAt: T1, deliveryId: "push-1" });
        expect(await dispatch(f.deps, again)).toMatchObject({ action: "duplicate" });
        expect(f.executions.size).toBe(1);
        await dispatch(f.deps, reopened());
        expect(await dispatch(f.deps, reopened())).toMatchObject({ action: "duplicate" });
        const push = job({ eventAt: "2026-11-14T00:00:04.000Z", deliveryId: "push-4" });
        expect(await dispatch(f.deps, push)).toMatchObject({ action: "duplicate" });
        expect(f.status(nameOf(NEW, "open-1"))).toBe("RUNNING");
        expect(f.executions.size).toBe(2);
      });

      it("starts nothing on a paused PR", async () => {
        const f = await reviewed();
        f.pausedPrs.add("acme/shop#12");
        expect(await dispatch(f.deps, reopened())).toMatchObject({ action: "paused" });
        expect(f.executions.size).toBe(1);
      });

      it("takes the review whose author stored a credential, though the PR's time is the same", async () => {
        const f = await reviewed();
        for (const requested of [{}, { requested: "review" as const }]) {
          const deliveryId = `stored-${Object.keys(requested).length}`;
          const stored = job({
            eventAt: T1,
            credentialsAdded: true,
            deliveryId,
            ...requested,
          });
          expect(await dispatch(f.deps, stored)).toMatchObject({ action: "retried" });
          expect(started(f, deliveryId)).toMatchObject({ baseChanged: true, ...requested });
          must(f.executions.get(nameOf(NEW, deliveryId))).status = "SUCCEEDED";
        }
      });
    });

    it("leaves a run that only answers replies to answer them", async () => {
      const f = fakeDeps();
      f.reviewedHeads.add(NEW);
      await dispatch(f.deps, job({ requested: "replies", deliveryId: "replies-1" }));
      f.runs.set(arn(nameOf(NEW, "replies-1")), "conversation");
      expect(await dispatch(f.deps, edited())).toMatchObject({ action: "retried" });
      expect(f.status(nameOf(NEW, "replies-1"))).toBe("RUNNING");
      expect(started(f, "edit-1").requested).toBeUndefined();
    });
  });

  it("starts a claims-only recheck of a reviewed head, on a paused PR too (NIC-1206)", async () => {
    const f = fakeDeps();
    f.reviewedHeads.add(NEW);
    expect(await dispatch(f.deps, job())).toMatchObject({ action: "started" });
    must(f.executions.get(nameOf(NEW))).status = "SUCCEEDED";
    f.pausedPrs.add("acme/shop#12");
    const asked = { requested: "review", actor: "author", deliveryId: "command-8-review" } as const;
    // Without the flag, a review of the reviewed head is a duplicate, as before.
    expect(await dispatch(f.deps, job(asked))).toMatchObject({ action: "duplicate" });
    const recheck = job({ ...asked, deliveryId: "command-9-review", claimsOnly: true });
    expect(await dispatch(f.deps, recheck)).toMatchObject({
      action: "retried",
      executionArn: arn(nameOf(NEW, "command-9-review")),
    });
    expect(f.executions.get(nameOf(NEW, "command-9-review"))?.input).toMatchObject({
      requested: "review",
      claimsOnly: true,
      debounceSeconds: 0,
    });
  });

  /** The job a verify run's finish queues (`decideAfterVerifyRun`): older than any event. */
  const decide = (overrides: Partial<DispatchJob> = {}) =>
    job({
      requested: "review",
      actor: "author",
      claimsOnly: true,
      verifySettled: true,
      deliveryId: "verify-1",
      eventAt: BEFORE_ANY_EVENT,
      ...overrides,
    });

  it("runs a verify run's decision only on its own head, and carries it onto nothing (NIC-1396)", async () => {
    const f = fakeDeps();
    f.reviewedHeads.add(NEW);
    expect(await dispatch(f.deps, job())).toMatchObject({ action: "started" });
    must(f.executions.get(nameOf(NEW))).status = "SUCCEEDED";
    // For the head, even when the job is older than the PR's newest event.
    expect(await dispatch(f.deps, decide())).toMatchObject({ action: "retried" });
    expect(f.executions.get(nameOf(NEW, "verify-1"))?.input).toMatchObject({
      claimsOnly: true,
      verifySettled: true,
    });
    // Asked twice (a retried finish, NIC-1616): the same delivery ID, so it runs once.
    must(f.executions.get(nameOf(NEW, "verify-1"))).status = "SUCCEEDED";
    expect(await dispatch(f.deps, decide())).toMatchObject({ action: "stale" });
    // For a head the PR moved on from: stale, never the review a command would be.
    const older = decide({ headSha: OLD, deliveryId: "verify-2" });
    expect(await dispatch(f.deps, older)).toMatchObject({ action: "stale" });
    expect(f.executions.has(nameOf(NEW, "verify-2"))).toBe(false);

    // Beside the head's review under way: a duplicate, and nothing carried onto it.
    const busy = fakeDeps();
    await dispatch(busy.deps, job());
    busy.runs.set(arn(nameOf(NEW)), "running");
    expect(await dispatch(busy.deps, decide())).toMatchObject({
      action: "duplicate",
    });
    expect(busy.calls.filter((call) => call.startsWith("carry"))).toEqual([]);
  });

  it("never stops or drops a push's review, whichever comes first (NIC-1396)", async () => {
    // OLD was reviewed; a push to NEW comes in the second the verify run for OLD settles.
    const reviewed = () => {
      const f = fakeDeps();
      f.reviewedHeads.add(OLD);
      return f;
    };
    const push = job({ deliveryId: "d-push", eventAt: T2 });

    // The push first: the verify job is for a head the PR moved on from, and starts nothing.
    const pushFirst = reviewed();
    await dispatch(pushFirst.deps, job({ headSha: OLD, deliveryId: "d-old", eventAt: T1 }));
    must(pushFirst.executions.get(nameOf(OLD))).status = "SUCCEEDED";
    expect(await dispatch(pushFirst.deps, push)).toMatchObject({ action: "started" });
    const stops = pushFirst.calls.filter((call) => call.startsWith("stop"));
    expect(await dispatch(pushFirst.deps, decide({ headSha: OLD }))).toMatchObject({
      action: "stale",
    });
    // The verify job stopped nothing, and NEW's review runs.
    expect(pushFirst.calls.filter((call) => call.startsWith("stop"))).toEqual(stops);
    expect(must(pushFirst.executions.get(nameOf(NEW))).status).toBe("RUNNING");

    // The verify job first: it runs on OLD at OLD's event, and the push still starts NEW's review.
    const verifyFirst = reviewed();
    await dispatch(verifyFirst.deps, job({ headSha: OLD, deliveryId: "d-old", eventAt: T1 }));
    must(verifyFirst.executions.get(nameOf(OLD))).status = "SUCCEEDED";
    expect(await dispatch(verifyFirst.deps, decide({ headSha: OLD }))).toMatchObject({
      action: "retried",
    });
    expect(await dispatch(verifyFirst.deps, push)).toMatchObject({ action: "started" });
    expect(must(verifyFirst.executions.get(nameOf(NEW))).status).toBe("RUNNING");
  });

  it("starts a run for replies at a reviewed head, but not on a paused PR", async () => {
    const f = fakeDeps();
    f.reviewedHeads.add(NEW);
    expect(await dispatch(f.deps, job())).toMatchObject({ action: "started" });
    must(f.executions.get(nameOf(NEW))).status = "SUCCEEDED";
    const replies = job({ requested: "replies", deliveryId: "replies-501" });
    expect(await dispatch(f.deps, replies)).toMatchObject({
      action: "retried",
      executionArn: arn(nameOf(NEW, "replies-501")),
    });
    expect(f.executions.get(nameOf(NEW, "replies-501"))?.input.requested).toBe("replies");
    // Once it ended, only another delivery ID starts one: the reconciler's next day (NIC-2389).
    must(f.executions.get(nameOf(NEW, "replies-501"))).status = "SUCCEEDED";
    expect(await dispatch(f.deps, replies)).toMatchObject({ action: "duplicate" });
    const nextDay = { ...replies, deliveryId: "replies-501-next" };
    expect(await dispatch(f.deps, nextDay)).toMatchObject({ action: "retried" });

    const paused = fakeDeps();
    paused.pausedPrs.add("acme/shop#12");
    expect(await dispatch(paused.deps, replies)).toEqual({ action: "paused" });
    expect(paused.executions.size).toBe(0);
  });

  it("starts a run for an explain at a reviewed head, on a paused PR too", async () => {
    const f = fakeDeps();
    f.reviewedHeads.add(NEW);
    f.pausedPrs.add("acme/shop#12");
    const explain = job({ requested: "explain", deliveryId: "explain-901" });
    expect(await dispatch(f.deps, explain)).toMatchObject({
      executionArn: arn(nameOf(NEW, "explain-901")),
    });
    expect(f.executions.get(nameOf(NEW, "explain-901"))?.input.requested).toBe("explain");
    expect(f.executions.get(nameOf(NEW, "explain-901"))?.input).not.toHaveProperty(
      "conversationOnly",
    );
  });

  it("starts a run of its own for verify-plan, paused or beside a run, and records none (NIC-1284)", async () => {
    const f = fakeDeps();
    f.pausedPrs.add("acme/shop#12");
    // A requested review's run for NEW, still waiting out its debounce.
    await dispatch(f.deps, job({ requested: "review", actor: "author", deliveryId: "c-r" }));
    const before = new Map(f.recorded);
    const plan = job({ requested: "verify_plan", deliveryId: "verify-plan-501", eventAt: T3 });
    expect(await dispatch(f.deps, plan)).toEqual({
      action: "started",
      executionArn: arn(planOf(NEW)),
      stopped: [],
    });
    expect(f.calls).not.toContain(`stop ${arn(nameOf(NEW, "c-r"))}`);
    expect(f.executions.get(planOf(NEW))?.input).toMatchObject({
      requested: "verify_plan",
      conversationOnly: true,
      debounceSeconds: 0,
    });
    // Not recorded with the PR's executions: no other job sees it, and theirs are as they were.
    expect(f.recorded.has(arn(planOf(NEW)))).toBe(false);
    expect(f.recorded).toEqual(before);
    // A redelivery is that run (Step Functions starts a running name with the same input once).
    const executions = f.executions.size;
    expect(await dispatch(f.deps, plan)).toMatchObject({
      executionArn: arn(planOf(NEW)),
    });
    expect(f.executions.size).toBe(executions);
  });

  it("starts a run for verify-plan asked before a push that was dispatched first (NIC-1284)", async () => {
    const f = fakeDeps();
    // The push to NEW (T2) overtook the comment asked at OLD (T1) on the conversation queue.
    await dispatch(f.deps, job({ eventAt: T2 }));
    const asked = job({
      requested: "verify_plan",
      deliveryId: "verify-plan-502",
      headSha: OLD,
      eventAt: T1,
    });
    // Not dropped as stale: its run, at the head it was asked at, says the PR moved on.
    expect(await dispatch(f.deps, asked)).toEqual({
      action: "started",
      executionArn: arn(planOf(OLD)),
      stopped: [],
    });
    expect(f.status(nameOf(NEW))).toBe("RUNNING");
    expect(f.recorded.has(arn(planOf(OLD)))).toBe(false);
    // On a closed PR it's stale, as before.
    const closed = fakeDeps();
    await dispatch(closed.deps, job({ kind: "pr_closed", eventAt: T2 }));
    expect(await dispatch(closed.deps, asked)).toMatchObject({ action: "stale" });
  });

  it("leaves other runs' conversation duty as it was beside a run for verify-plan (NIC-1284)", async () => {
    const f = fakeDeps();
    await dispatch(f.deps, job());
    must(f.executions.get(nameOf(NEW))).status = "SUCCEEDED";
    await dispatch(f.deps, job({ requested: "verify_plan", deliveryId: "p-1", eventAt: T2 }));
    must(f.executions.get(planOf(NEW))).status = "RUNNING";
    // A reply's run starts as it would with no plan run: it answers the reply itself.
    const reply = job({ requested: "replies", deliveryId: "r-1", eventAt: T3 });
    const without = fakeDeps();
    await dispatch(without.deps, job());
    must(without.executions.get(nameOf(NEW))).status = "SUCCEEDED";
    const expected = await dispatch(without.deps, reply);
    expect(await dispatch(f.deps, reply)).toEqual(expected);
    expect(f.calls).not.toContain(`stop ${arn(planOf(NEW))}`);
    expect(f.executions.get(nameOf(NEW, "r-1"))?.input).toEqual(
      without.executions.get(nameOf(NEW, "r-1"))?.input,
    );
    expect(f.recorded.get(arn(nameOf(NEW, "r-1")))).toEqual(
      without.recorded.get(arn(nameOf(NEW, "r-1"))),
    );
  });

  it("starts one plan run for repeated verify-plan requests on a head (NIC-1291)", async () => {
    const f = fakeDeps();
    const asks = ["verify-plan-601", "verify-plan-602", "verify-plan-603"].map((deliveryId) =>
      job({ requested: "verify_plan", deliveryId, actor: "author", eventAt: T2 }),
    );
    expect(await dispatch(f.deps, must(asks[0]))).toEqual({
      action: "started",
      executionArn: arn(planOf(NEW)),
      stopped: [],
    });
    // The others while it runs: its post on the PR answers them too.
    for (const ask of asks.slice(1)) {
      expect(await dispatch(f.deps, ask)).toEqual({
        action: "duplicate",
        name: planOf(NEW),
        stopped: [],
      });
    }
    expect(f.calls.filter((call) => call.startsWith("start "))).toEqual([
      `start ${planOf(NEW)}`,
      `start ${planOf(NEW)}`,
      `start ${planOf(NEW)}`,
    ]);
    expect(f.executions.size).toBe(1);
    // Another head has its own.
    expect(
      await dispatch(f.deps, job({ requested: "verify_plan", deliveryId: "p-old", headSha: OLD })),
    ).toMatchObject({ action: "started", executionArn: arn(planOf(OLD)) });
  });

  it("starts the next plan run once the head's ended with no plan, one at a time (NIC-1291)", async () => {
    const f = fakeDeps();
    const first = job({ requested: "verify_plan", deliveryId: "p-1", eventAt: T2 });
    await dispatch(f.deps, first);
    // Turned away for credentials, say: no plan kept, so the conversation Lambda queues more.
    must(f.executions.get(planOf(NEW))).status = "SUCCEEDED";
    // A redelivery of the request that started it is that run.
    expect(await dispatch(f.deps, first)).toEqual({
      action: "duplicate",
      name: planOf(NEW),
      stopped: [],
    });
    expect(f.executions.size).toBe(1);
    const next = nameOf(NEW, `verify-plan after ${planOf(NEW)}`);
    const again = job({ requested: "verify_plan", deliveryId: "p-2", eventAt: T3 });
    expect(await dispatch(f.deps, again)).toEqual({
      action: "started",
      executionArn: arn(next),
      stopped: [],
    });
    // Requests after the same run collide on the next one: duplicates while it runs.
    const third = job({ requested: "verify_plan", deliveryId: "p-3", eventAt: T3 });
    expect(await dispatch(f.deps, third)).toEqual({ action: "duplicate", name: next, stopped: [] });
    // The first request, delivered again, is still its own run's.
    expect(await dispatch(f.deps, first)).toMatchObject({ action: "duplicate", name: planOf(NEW) });
    expect(f.executions.size).toBe(2);
    // Past five ended runs, a request starts one named after itself, which a redelivery dedupes.
    for (let generation = 2; generation < 5; generation += 1) {
      for (const execution of f.executions.values()) execution.status = "FAILED";
      await dispatch(
        f.deps,
        job({ requested: "verify_plan", deliveryId: `p-gen-${generation}`, eventAt: T3 }),
      );
    }
    expect(f.executions.size).toBe(5);
    for (const execution of f.executions.values()) execution.status = "FAILED";
    const late = job({ requested: "verify_plan", deliveryId: "p-late", eventAt: T3 });
    expect(await dispatch(f.deps, late)).toEqual({
      action: "started",
      executionArn: arn(nameOf(NEW, "p-late")),
      stopped: [],
    });
    must(f.executions.get(nameOf(NEW, "p-late"))).status = "FAILED";
    expect(await dispatch(f.deps, late)).toEqual({
      action: "duplicate",
      name: nameOf(NEW, "p-late"),
      stopped: [],
    });
  });

  /** The job onboarding's sample review queues, for the head the dashboard last saw. */
  const sample = (overrides: Partial<DispatchJob> = {}) =>
    job({
      requested: "full_review",
      actor: "owner",
      deliveryId: "onboarding-1",
      eventAt: BEFORE_ANY_EVENT,
      ...overrides,
    });

  it("runs a sample review on a newer push's head, not over it (NIC-2150)", async () => {
    const f = fakeDeps();
    await dispatch(f.deps, job({ headSha: OLD, deliveryId: "d-old", eventAt: T1 }));
    must(f.executions.get(nameOf(OLD))).status = "SUCCEEDED";
    // The push to NEW waits out its debounce when someone clicks, on a page that shows OLD.
    await dispatch(f.deps, job());
    expect(await dispatch(f.deps, sample({ headSha: OLD }))).toMatchObject({ action: "retried" });
    // NEW gets the full review asked for, in place of the push's own; OLD gets none.
    expect(f.executions.get(nameOf(NEW, "onboarding-1"))).toMatchObject({
      status: "RUNNING",
      input: { headSha: NEW, requested: "full_review" },
    });
    expect(f.executions.has(nameOf(OLD, "onboarding-1"))).toBe(false);

    // A push after it still replaces it.
    await dispatch(f.deps, job({ headSha: "c".repeat(40), deliveryId: "d-next", eventAt: T3 }));
    expect(f.status(nameOf(NEW, "onboarding-1"))).toBe("ABORTED");
  });

  it("leaves a sample review to the push's review once that's reviewing the head (NIC-2150)", async () => {
    const f = fakeDeps();
    await dispatch(f.deps, job());
    f.runs.set(arn(nameOf(NEW)), "running");
    expect(await dispatch(f.deps, sample({ headSha: OLD }))).toMatchObject({ action: "duplicate" });
    expect(f.status(nameOf(NEW))).toBe("RUNNING");
  });

  it("starts one sample review for two clicks, and another once it ended (NIC-2150)", async () => {
    const f = fakeDeps();
    await dispatch(f.deps, job());
    must(f.executions.get(nameOf(NEW))).status = "SUCCEEDED";
    f.reviewedHeads.add(NEW);
    expect(await dispatch(f.deps, sample())).toMatchObject({ action: "retried" });
    const second = sample({ deliveryId: "onboarding-2" });
    expect(await dispatch(f.deps, second)).toMatchObject({ action: "duplicate", stopped: [] });
    expect(f.status(nameOf(NEW, "onboarding-1"))).toBe("RUNNING");
    must(f.executions.get(nameOf(NEW, "onboarding-1"))).status = "SUCCEEDED";
    const third = sample({ deliveryId: "onboarding-3" });
    expect(await dispatch(f.deps, third)).toMatchObject({ action: "retried" });
  });

  it("starts a sample review of a PR the dispatcher has no record of (NIC-2150)", async () => {
    const f = fakeDeps();
    expect(await dispatch(f.deps, sample())).toMatchObject({ action: "retried" });
    expect(f.executions.get(nameOf(NEW, "onboarding-1"))?.input).toMatchObject({ headSha: NEW });
  });

  it("starts a plan run beside a review of the head, whatever it does (NIC-1291)", async () => {
    const f = fakeDeps();
    await dispatch(f.deps, job());
    // Reviewing the head: it may yet keep no plan (a spend cap, say), so the request runs its own.
    f.runs.set(arn(nameOf(NEW)), "running");
    expect(
      await dispatch(f.deps, job({ requested: "verify_plan", deliveryId: "p-1", eventAt: T2 })),
    ).toEqual({ action: "started", executionArn: arn(planOf(NEW)), stopped: [] });
  });

  it("answers a reply beside a push run its trigger turned away (NIC-1209)", async () => {
    const f = fakeDeps();
    // The push's run for NEW, still running: `on_push: manual` turned it away.
    await dispatch(f.deps, job());
    f.runs.set(arn(nameOf(NEW)), "turned_away");
    const replies = job({ requested: "replies", deliveryId: "r-1", eventAt: T3 });
    expect(await dispatch(f.deps, replies)).toMatchObject({
      action: "retried",
      executionArn: arn(nameOf(NEW, "r-1")),
      stopped: [],
    });
    expect(f.calls).not.toContain(`stop ${arn(nameOf(NEW))}`);
    expect(f.executions.get(nameOf(NEW, "r-1"))?.input).toMatchObject({
      requested: "replies",
      conversationOnly: true,
      debounceSeconds: 0,
    });
    // A redelivery is that run.
    expect(await dispatch(f.deps, replies)).toMatchObject({
      action: "retried",
      executionArn: arn(nameOf(NEW, "r-1")),
    });
  });

  it("leaves a reply to a push still debouncing: a duplicate, its duty on the push (NIC-1209)", async () => {
    const f = fakeDeps();
    // The push's run for NEW waits out its debounce: no run recorded yet.
    await dispatch(f.deps, job());
    const replies = job({ requested: "replies", deliveryId: "r-1", eventAt: T3 });
    expect(await dispatch(f.deps, replies)).toMatchObject({ action: "duplicate" });
    expect(f.executions.has(nameOf(NEW, "r-1"))).toBe(false);
    expect(f.calls).not.toContain(`stop ${arn(nameOf(NEW))}`);
    // It takes the reply when it prepares, or answers it if its trigger turns it away.
    expect(must(f.recorded.get(arn(nameOf(NEW)))).merged).toEqual({
      labels: [],
      conversation: true,
    });
    // Still preparing, not planned: the same.
    f.runs.set(arn(nameOf(NEW)), "preparing");
    const again = job({ requested: "explain", deliveryId: "x-1", eventAt: T3 });
    expect(await dispatch(f.deps, again)).toMatchObject({ action: "duplicate" });
  });

  it("answers a reply beside a run that took its replies but hasn't planned yet (NIC-1288)", async () => {
    const f = fakeDeps();
    await dispatch(f.deps, job());
    // The push's run for NEW took the PR's replies and is still preparing (the clone, the
    // prompts): it takes no more, so the reply is answered beside it, not left for the
    // reconciler.
    f.runs.set(arn(nameOf(NEW)), "taken");
    for (const [requested, deliveryId] of [
      ["replies", "r-1"],
      ["explain", "x-1"],
    ] as const) {
      expect(await dispatch(f.deps, job({ requested, deliveryId, eventAt: T3 }))).toMatchObject({
        action: "retried",
        executionArn: arn(nameOf(NEW, deliveryId)),
      });
      expect(f.executions.get(nameOf(NEW, deliveryId))?.input).toMatchObject({
        requested,
        conversationOnly: true,
      });
      // Planned, it only answers.
      f.runs.set(arn(nameOf(NEW, deliveryId)), "conversation");
    }
    expect(f.calls).not.toContain(`stop ${arn(nameOf(NEW))}`);
    expect(must(f.recorded.get(arn(nameOf(NEW)))).merged).toBeUndefined();
    // A requested review still takes it over, as one still preparing: it hasn't planned.
    const review = job({ requested: "review", actor: "lead", deliveryId: "c-1", eventAt: T3 });
    expect(await dispatch(f.deps, review)).toMatchObject({ action: "retried" });
    expect(f.calls).toContain(`stop ${arn(nameOf(NEW))}`);
  });

  it("answers an explain beside a review that waits for CI (NIC-1209)", async () => {
    const f = fakeDeps();
    await dispatch(f.deps, job({ requested: "review", actor: "author", deliveryId: "c-r" }));
    // Its run, still running, was turned away to wait for CI.
    f.runs.set(arn(nameOf(NEW)), "turned_away");
    const explain = job({ requested: "explain", deliveryId: "x-1", eventAt: T3 });
    expect(await dispatch(f.deps, explain)).toMatchObject({
      action: "retried",
      executionArn: arn(nameOf(NEW, "x-1")),
    });
    expect(f.calls).not.toContain(`stop ${arn(nameOf(NEW))}`);
    expect(f.executions.get(nameOf(NEW, "x-1"))?.input).toMatchObject({
      requested: "explain",
      conversationOnly: true,
    });
    // Neither carries the other's request.
    expect(must(f.recorded.get(arn(nameOf(NEW)))).merged).toBeUndefined();
    expect(must(f.recorded.get(arn(nameOf(NEW, "x-1")))).request).toEqual({
      labels: [],
      conversation: true,
      answersOnly: true,
    });
  });

  it("doesn't start a full review while a requested review of the head is running", async () => {
    const f = fakeDeps();
    expect(
      await dispatch(f.deps, job({ requested: "review", actor: "lead", deliveryId: "c-0" })),
    ).toMatchObject({ action: "started" });
    const full = job({ requested: "full_review", deliveryId: "command-9-full" });
    expect(await dispatch(f.deps, full)).toMatchObject({ action: "duplicate" });
    expect(f.executions.has(nameOf(NEW, "command-9-full"))).toBe(false);
  });
});

describe("dispatch: a review someone asked for, carried across pushes (NIC-1204)", () => {
  const T4 = "2026-11-14T00:00:04.000Z";
  const THIRD = "c".repeat(40);
  const inputOf = (f: ReturnType<typeof fakeDeps>, name: string) =>
    must(f.executions.get(name)).input;
  function waitingFor(f: ReturnType<typeof fakeDeps>, request: Carried) {
    const cleared: string[] = [];
    f.deps.checksWaits = {
      get: async () => ({ headSha: OLD, since: new Date(T1), state: "pending", request }),
      clear: async (repo, n) => {
        cleared.push(`${repo}#${n}`);
      },
    };
    return cleared;
  }

  it("gives a push the command its push stopped: its kind and asker, and one review", async () => {
    const f = fakeDeps();
    const command = job({
      requested: "review",
      actor: "lead",
      headSha: OLD,
      eventAt: T1,
      deliveryId: "c-1",
    });
    await dispatch(f.deps, command);
    expect(await dispatch(f.deps, job())).toMatchObject({ action: "started" });
    expect(f.calls).toContain(`stop ${arn(nameOf(OLD))}`);
    expect(inputOf(f, nameOf(NEW))).toMatchObject({ requested: "review", actor: "lead" });
    // It still waits like a push, so the next push in a burst stops it first.
    expect(inputOf(f, nameOf(NEW)).debounceSeconds).toBe(PUSH_DEBOUNCE_SECONDS);
  });

  it("runs a command that reached the dispatcher after a push made just after it", async () => {
    // The command went through the conversation queue; the push came straight to the dispatcher.
    const f = fakeDeps();
    await dispatch(f.deps, job({ eventAt: T2 }));
    const command = job({
      requested: "full_review",
      actor: "lead",
      headSha: OLD,
      eventAt: T1,
      deliveryId: "command-7-full",
    });
    expect(await dispatch(f.deps, command)).toMatchObject({ action: "retried" });
    // On the push's head, as asked, by its asker; the push's own execution goes.
    expect(inputOf(f, nameOf(NEW, "command-7-full"))).toMatchObject({
      headSha: NEW,
      requested: "full_review",
      actor: "lead",
      eventAt: T2,
    });
    expect(f.calls).toContain(`stop ${arn(nameOf(NEW))}`);
    // A stale push is still stale.
    expect(
      await dispatch(f.deps, job({ headSha: OLD, eventAt: T1, deliveryId: "d-old" })),
    ).toMatchObject({ action: "stale" });
  });

  it("keeps a stale command's own head when no execution was recorded for it: a paused PR", async () => {
    const f = fakeDeps();
    await dispatch(f.deps, job({ headSha: OLD, eventAt: T1, deliveryId: "d-b" }));
    must(f.executions.get(nameOf(OLD))).status = "SUCCEEDED";
    f.reviewedHeads.add(OLD);
    // Paused: a push to NEW advances the PR's event time and records no execution.
    f.pausedPrs.add("acme/shop#12");
    expect(await dispatch(f.deps, job({ eventAt: T3, deliveryId: "d-c" }))).toMatchObject({
      action: "paused",
    });
    // The command read NEW from GitHub, but reached the dispatcher after that push.
    const command = job({ requested: "review", actor: "lead", eventAt: T2, deliveryId: "c-c" });
    expect(await dispatch(f.deps, command)).toMatchObject({ action: "started" });
    expect(inputOf(f, nameOf(NEW))).toMatchObject({ headSha: NEW, requested: "review" });
  });

  it("carries the review label waiting for CI over another label's running execution", async () => {
    const f = fakeDeps();
    await dispatch(
      f.deps,
      job({ kind: "pr_labeled", label: "bug", actor: "dev", headSha: OLD, eventAt: T1 }),
    );
    waitingFor(f, { labels: [{ label: "lgtmoose:review", actor: "lead" }] });
    await dispatch(f.deps, job());
    // Every label (the running run's own first): the review label's gate is the one that lets
    // the push's run through.
    expect(inputOf(f, nameOf(NEW)).carriedLabels).toEqual([
      { label: "bug", actor: "dev" },
      { label: "lgtmoose:review", actor: "lead" },
    ]);
  });

  it("starts nothing for a redelivered command that ran already, however stale", async () => {
    const f = fakeDeps();
    const command = job({ requested: "review", actor: "lead", headSha: OLD, eventAt: T1 });
    await dispatch(f.deps, command);
    await dispatch(f.deps, job({ eventAt: T2 }));
    const before = f.executions.size;
    expect(await dispatch(f.deps, command)).toMatchObject({ action: "stale" });
    expect(f.executions.size).toBe(before);
  });

  it("leaves a push whose review is under way to finish: a command for its head is a duplicate", async () => {
    const f = fakeDeps();
    await dispatch(f.deps, job());
    // Past its debounce: its run is preparing or reviewing.
    f.runs.set(arn(nameOf(NEW)), "running");
    const asked = job({ requested: "review", actor: "lead", deliveryId: "c-9", eventAt: T3 });
    expect(await dispatch(f.deps, asked)).toMatchObject({ action: "duplicate" });
    expect(f.calls).not.toContain(`stop ${arn(nameOf(NEW))}`);
  });

  it("keeps a request a push carries when the push's own start is a duplicate", async () => {
    // B was reviewed; a force-push to A, a full review asked on A, a force-push back to B.
    const f = fakeDeps();
    await dispatch(f.deps, job({ headSha: NEW, eventAt: T1, deliveryId: "d-b" }));
    must(f.executions.get(nameOf(NEW))).status = "SUCCEEDED";
    f.reviewedHeads.add(NEW);
    await dispatch(f.deps, job({ headSha: OLD, eventAt: T2, deliveryId: "d-a" }));
    await dispatch(
      f.deps,
      job({
        requested: "full_review",
        actor: "lead",
        headSha: OLD,
        eventAt: T2,
        deliveryId: "c-a",
      }),
    );
    const back = job({ headSha: NEW, eventAt: T3, deliveryId: "d-back" });
    expect(await dispatch(f.deps, back)).toMatchObject({ action: "retried" });
    expect(inputOf(f, nameOf(NEW, "d-back"))).toMatchObject({
      requested: "full_review",
      actor: "lead",
    });
  });

  it("ends a wait for CI on another head when a push supersedes it, whatever it carries", async () => {
    const f = fakeDeps();
    await dispatch(
      f.deps,
      job({ requested: "full_review", actor: "lead", headSha: OLD, eventAt: T1, deliveryId: "c" }),
    );
    // A label's run waits for CI on OLD too; the running full review is stronger.
    const cleared = waitingFor(f, { labels: [{ label: "lgtmoose:review", actor: "dev" }] });
    await dispatch(f.deps, job());
    expect(inputOf(f, nameOf(NEW))).toMatchObject({ requested: "full_review" });
    expect(cleared).toEqual(["acme/shop#12"]);
  });

  it("remembers a command it handled as a duplicate, so its redelivery stays stale", async () => {
    const f = fakeDeps();
    await dispatch(f.deps, job({ headSha: OLD, eventAt: T1, deliveryId: "d-a" }));
    f.runs.set(arn(nameOf(OLD)), "running");
    const command = job({
      requested: "review",
      actor: "lead",
      headSha: OLD,
      eventAt: T1,
      deliveryId: "c-dup",
    });
    expect(await dispatch(f.deps, command)).toMatchObject({ action: "duplicate" });
    await dispatch(f.deps, job({ eventAt: T2 }));
    const before = f.executions.size;
    expect(await dispatch(f.deps, command)).toMatchObject({ action: "stale" });
    expect(f.executions.size).toBe(before);
  });

  it("runs a command over a push whose run was turned away, not under way", async () => {
    const f = fakeDeps();
    await dispatch(f.deps, job());
    // on_push: manual: its prepare turned its run away (NIC-1221); the execution is still finishing.
    f.runs.set(arn(nameOf(NEW)), "turned_away");
    const asked = job({ requested: "review", actor: "lead", deliveryId: "c-s", eventAt: T3 });
    expect(await dispatch(f.deps, asked)).toMatchObject({ action: "retried" });
    expect(f.calls).toContain(`stop ${arn(nameOf(NEW))}`);
    expect(inputOf(f, nameOf(NEW, "c-s"))).toMatchObject({ requested: "review", actor: "lead" });
  });

  it("keeps a stale command stale on a PR whose newest event has no head recorded", async () => {
    const f = fakeDeps();
    // Recorded before the head was kept with the event.
    f.latest.set("acme/shop#12", { eventAt: new Date(T2), closed: false });
    const command = job({ requested: "review", actor: "lead", headSha: OLD, eventAt: T1 });
    expect(await dispatch(f.deps, command)).toMatchObject({ action: "stale" });
    // Not without a word.
    expect(f.logs).toContainEqual({
      message: "requested review dropped: no head recorded",
      fields: { level: "warn", repo: "acme/shop", prNumber: 12, deliveryId: "d-new" },
    });
  });

  it("carries every label people added, whichever order they came in", async () => {
    for (const order of [
      ["lgtmoose:review", "bug"],
      ["bug", "lgtmoose:review"],
    ]) {
      const f = fakeDeps();
      for (const [index, label] of order.entries()) {
        await dispatch(
          f.deps,
          job({
            kind: "pr_labeled",
            label,
            actor: "dev",
            headSha: OLD,
            eventAt: T1,
            deliveryId: `l-${index}`,
          }),
        );
      }
      await dispatch(f.deps, job());
      const carried = inputOf(f, nameOf(NEW)).carriedLabels?.map((request) => request.label);
      expect(carried?.sort()).toEqual(["bug", "lgtmoose:review"]);
    }
  });

  it("puts a carried request on the execution under way for the head, not a finished one", async () => {
    // H was reviewed by its base execution; a retry of H (H-d1) is under way.
    const f = fakeDeps();
    await dispatch(f.deps, job({ eventAt: T1, deliveryId: "d-h" }));
    must(f.executions.get(nameOf(NEW))).status = "SUCCEEDED";
    f.reviewedHeads.add(NEW);
    const retry = nameOf(NEW, "d-1");
    f.executions.set(retry, { input: { ...job(), debounceSeconds: 0 }, status: "RUNNING" });
    f.recorded.set(arn(retry), {
      executionArn: arn(retry),
      headSha: NEW,
      eventAt: new Date(T1),
      pr: "acme/shop#12",
      stopped: false,
    });
    f.runs.set(arn(retry), "running");
    // A full review asked on OLD runs; a push back to H carries it.
    const fullName = nameOf(OLD, "c-f");
    const full = job({ requested: "full_review", actor: "lead", headSha: OLD, eventAt: T2 });
    f.executions.set(fullName, { input: { ...full, debounceSeconds: 0 }, status: "RUNNING" });
    f.recorded.set(arn(fullName), {
      executionArn: arn(fullName),
      headSha: OLD,
      eventAt: new Date(T2),
      request: { command: { kind: "full_review", actor: "lead" }, labels: [] },
      pr: "acme/shop#12",
      stopped: false,
    });
    expect(await dispatch(f.deps, job({ eventAt: T3, deliveryId: "d-back" }))).toMatchObject({
      action: "duplicate",
    });
    expect(f.calls).toContain(`carry ${arn(retry)}`);
    expect(must(f.recorded.get(arn(retry))).merged).toEqual({
      command: { kind: "full_review", actor: "lead" },
      labels: [],
    });
    // A push that stops H-d1 carries the full review on.
    const THIRD = "c".repeat(40);
    await dispatch(f.deps, job({ headSha: THIRD, eventAt: T4, deliveryId: "d-third" }));
    expect(inputOf(f, nameOf(THIRD))).toMatchObject({ requested: "full_review", actor: "lead" });
  });

  it("stops its own head's plain execution in its debounce to run what it carries", async () => {
    // The base execution of H is a plain push's, still waiting out its debounce.
    const f = fakeDeps();
    await dispatch(
      f.deps,
      job({
        kind: "pr_labeled",
        label: "lgtmoose:review",
        actor: "lead",
        headSha: OLD,
        eventAt: T1,
      }),
    );
    const base = nameOf(NEW);
    f.executions.set(base, { input: { ...job(), debounceSeconds: 60 }, status: "RUNNING" });
    f.recorded.set(arn(base), {
      executionArn: arn(base),
      headSha: NEW,
      eventAt: new Date(T2),
      pr: "acme/shop#12",
      stopped: false,
    });
    // A push event for H again, carrying the label whose run it stops.
    expect(await dispatch(f.deps, job({ eventAt: T3, deliveryId: "d-again" }))).toMatchObject({
      action: "retried",
    });
    expect(inputOf(f, nameOf(NEW, "d-again")).carriedLabels).toEqual([
      { label: "lgtmoose:review", actor: "lead" },
    ]);
    expect(f.calls).toContain(`stop ${arn(nameOf(NEW))}`);
  });

  it("puts a wait's request on the head's review under way when the push is a duplicate", async () => {
    const f = fakeDeps();
    await dispatch(f.deps, job());
    f.runs.set(arn(nameOf(NEW)), "running");
    const cleared = waitingFor(f, { labels: [{ label: "lgtmoose:review", actor: "dev" }] });
    expect(await dispatch(f.deps, job({ eventAt: T3, deliveryId: "d-dup" }))).toMatchObject({
      action: "duplicate",
    });
    expect(must(f.recorded.get(arn(nameOf(NEW)))).merged).toEqual({
      labels: [{ label: "lgtmoose:review", actor: "dev" }],
    });
    expect(cleared).toEqual(["acme/shop#12"]);
  });

  it("ends a wait on another head when a push goes back to a reviewed one", async () => {
    // X was reviewed; a push to Y waits for CI with a plain review asked; a force-push back to X.
    const f = fakeDeps();
    await dispatch(f.deps, job({ headSha: NEW, eventAt: T1, deliveryId: "d-x" }));
    must(f.executions.get(nameOf(NEW))).status = "SUCCEEDED";
    f.reviewedHeads.add(NEW);
    const cleared: string[] = [];
    f.deps.checksWaits = {
      get: async () => ({
        headSha: OLD,
        since: new Date(T1),
        state: "pending",
        request: { command: { kind: "review", actor: "lead" }, labels: [] },
      }),
      clear: async (repo, n) => {
        cleared.push(`${repo}#${n}`);
      },
    };
    const back = job({ headSha: NEW, eventAt: T3, deliveryId: "d-back" });
    // X is reviewed: its run does the plain review it carries only if the diff changed (NIC-2363).
    expect(await dispatch(f.deps, back)).toMatchObject({ action: "retried" });
    expect(must(f.executions.get(nameOf(NEW, "d-back"))).input).toMatchObject({
      requested: "review",
      baseChanged: true,
    });
    expect(cleared).toEqual(["acme/shop#12"]);
  });

  it("starts no second review for a carried full review while one runs for the head", async () => {
    const f = fakeDeps();
    // A review of NEW is under way (its run started)...
    await dispatch(f.deps, job({ eventAt: T2 }));
    f.runs.set(arn(nameOf(NEW)), "running");
    // ...and a full review asked on OLD before it still runs.
    const fullName = nameOf(OLD, "c-f");
    const full = job({ requested: "full_review", actor: "lead", headSha: OLD, eventAt: T1 });
    f.executions.set(fullName, { input: { ...full, debounceSeconds: 0 }, status: "RUNNING" });
    f.recorded.set(arn(fullName), {
      executionArn: arn(fullName),
      headSha: OLD,
      eventAt: new Date(T1),
      request: { command: { kind: "full_review", actor: "lead" }, labels: [] },
      pr: "acme/shop#12",
      stopped: false,
    });
    const push = job({ eventAt: T3, deliveryId: "d-again" });
    expect(await dispatch(f.deps, push)).toMatchObject({ action: "duplicate" });
    expect(f.executions.has(nameOf(NEW, "d-again"))).toBe(false);
  });

  it("runs a stale command's redelivery when its first try failed to start", async () => {
    const f = fakeDeps();
    await dispatch(f.deps, job({ eventAt: T2 }));
    const command = job({
      requested: "full_review",
      actor: "lead",
      headSha: OLD,
      eventAt: T1,
      deliveryId: "command-8-full",
    });
    const executions = f.deps.executions;
    f.deps.executions = {
      ...executions,
      start: async () => {
        throw new Error("throttled");
      },
    };
    await expect(dispatch(f.deps, command)).rejects.toThrow("throttled");
    f.deps.executions = executions;
    expect(await dispatch(f.deps, command)).toMatchObject({ action: "retried" });
    expect(inputOf(f, nameOf(NEW, "command-8-full"))).toMatchObject({ requested: "full_review" });
  });

  it("keeps a run's own review label when duplicates add more labels than are carried", async () => {
    const f = fakeDeps();
    await dispatch(
      f.deps,
      job({
        kind: "pr_labeled",
        label: "lgtmoose:review",
        actor: "lead",
        headSha: OLD,
        eventAt: T1,
      }),
    );
    for (let n = 0; n < 5; n += 1) {
      await f.deps.store.carry(arn(nameOf(OLD)), {
        labels: [{ label: `extra-${n}`, actor: "dev" }],
      });
    }
    await dispatch(f.deps, job());
    const labels = inputOf(f, nameOf(NEW)).carriedLabels?.map((request) => request.label);
    expect(labels).toHaveLength(5);
    expect(labels).toContain("lgtmoose:review");
    // The one dropped is logged, with the runs it came from.
    expect(f.logs).toContainEqual({
      message: "carried labels dropped at the cap",
      fields: expect.objectContaining({
        dropped: [{ label: "extra-4", source: `merged ${arn(nameOf(OLD))}` }],
      }),
    });
  });

  it("runs a command over a label's run its gate turned away, carrying the label", async () => {
    const f = fakeDeps();
    await dispatch(f.deps, job({ kind: "pr_labeled", label: "bug", actor: "dev", eventAt: T2 }));
    // The label run's prepare turned it away (NIC-1221); its execution is still finishing.
    f.runs.set(arn(nameOf(NEW)), "turned_away");
    const asked = job({ requested: "review", actor: "lead", deliveryId: "c-b", eventAt: T3 });
    expect(await dispatch(f.deps, asked)).toMatchObject({ action: "retried" });
    expect(inputOf(f, nameOf(NEW, "c-b"))).toMatchObject({
      requested: "review",
      actor: "lead",
      carriedLabels: [{ label: "bug", actor: "dev" }],
    });
    expect(f.calls).toContain(`stop ${arn(nameOf(NEW))}`);
  });

  it("leaves a run for replies on a reviewed head to answer: a review command is a duplicate kept with it", async () => {
    const f = fakeDeps();
    await dispatch(f.deps, job());
    must(f.executions.get(nameOf(NEW))).status = "SUCCEEDED";
    f.reviewedHeads.add(NEW);
    await dispatch(f.deps, job({ requested: "replies", deliveryId: "r-1", eventAt: T2 }));
    // Planned conversation-only, or posting: stopping it now could answer a reply twice.
    f.runs.set(arn(nameOf(NEW, "r-1")), "conversation");
    const asked = job({ requested: "review", actor: "lead", deliveryId: "c-r", eventAt: T3 });
    expect(await dispatch(f.deps, asked)).toMatchObject({ action: "duplicate" });
    expect(f.calls).not.toContain(`stop ${arn(nameOf(NEW, "r-1"))}`);
    expect(must(f.recorded.get(arn(nameOf(NEW, "r-1")))).merged).toMatchObject({
      command: { kind: "review", actor: "lead" },
    });
  });

  it("reviews beside a run for replies answering them: neither stops the other, none answered twice", async () => {
    // The push's run was turned away (on_push: manual, say): the head isn't reviewed.
    const f = fakeDeps();
    await dispatch(f.deps, job());
    must(f.executions.get(nameOf(NEW))).status = "SUCCEEDED";
    await dispatch(f.deps, job({ requested: "replies", deliveryId: "r-1", eventAt: T2 }));
    const replies = arn(nameOf(NEW, "r-1"));
    // Planned conversation-only: it's answering the replies, and reviews no code.
    f.runs.set(replies, "conversation");
    const asked = job({ requested: "review", actor: "lead", deliveryId: "c-r", eventAt: T3 });
    expect(await dispatch(f.deps, asked)).toMatchObject({
      action: "retried",
      executionArn: arn(nameOf(NEW, "c-r")),
      stopped: [],
    });
    expect(f.calls).not.toContain(`stop ${replies}`);
    // It reviews the head, without the replies run's duty: each run answers what it claims.
    const input = inputOf(f, nameOf(NEW, "c-r"));
    expect(input).toMatchObject({ requested: "review", actor: "lead" });
    expect(input).not.toHaveProperty("answersConversation");
    // It carries none of that run's duty, and the replies run carries nothing of the command.
    expect(must(f.recorded.get(arn(nameOf(NEW, "c-r")))).request).toEqual({
      command: { kind: "review", actor: "lead" },
      labels: [],
    });
    expect(must(f.recorded.get(replies)).merged).toBeUndefined();
    // Both run on the head: a later job for it stops neither.
    f.runs.set(arn(nameOf(NEW, "c-r")), "running");
    await dispatch(f.deps, job({ requested: "explain", deliveryId: "x-2", eventAt: T4 }));
    expect(f.calls).not.toContain(`stop ${replies}`);
    expect(f.calls).not.toContain(`stop ${arn(nameOf(NEW, "c-r"))}`);
  });

  it("stops both runs on the head for a push, carrying the command and the replies' duty", async () => {
    const f = fakeDeps();
    await dispatch(f.deps, job());
    must(f.executions.get(nameOf(NEW))).status = "SUCCEEDED";
    await dispatch(f.deps, job({ requested: "replies", deliveryId: "r-1", eventAt: T2 }));
    f.runs.set(arn(nameOf(NEW, "r-1")), "conversation");
    await dispatch(
      f.deps,
      job({ requested: "review", actor: "lead", deliveryId: "c-r", eventAt: T3 }),
    );
    f.runs.set(arn(nameOf(NEW, "c-r")), "running");
    const THIRD = "c".repeat(40);
    const pushed = await dispatch(f.deps, job({ headSha: THIRD, eventAt: T4, deliveryId: "d-3" }));
    expect(pushed).toMatchObject({ action: "started" });
    expect(f.calls).toContain(`stop ${arn(nameOf(NEW, "r-1"))}`);
    expect(f.calls).toContain(`stop ${arn(nameOf(NEW, "c-r"))}`);
    // The replies run may not have finished answering: the push's run answers what's left.
    const input = inputOf(f, nameOf(THIRD));
    expect(input).toMatchObject({ requested: "review", actor: "lead", answersConversation: true });
  });

  it("keeps a command a duplicate of a run reviewing the head", async () => {
    const f = fakeDeps();
    await dispatch(f.deps, job());
    f.runs.set(arn(nameOf(NEW)), "running");
    const asked = job({ requested: "review", actor: "lead", deliveryId: "c-r", eventAt: T3 });
    expect(await dispatch(f.deps, asked)).toMatchObject({ action: "duplicate" });
    expect(f.executions.has(nameOf(NEW, "c-r"))).toBe(false);
    expect(must(f.recorded.get(arn(nameOf(NEW)))).merged).toMatchObject({
      command: { kind: "review", actor: "lead" },
    });
  });

  it("takes over a run for replies still preparing, with its duty", async () => {
    const f = fakeDeps();
    await dispatch(f.deps, job());
    must(f.executions.get(nameOf(NEW))).status = "SUCCEEDED";
    await dispatch(f.deps, job({ requested: "replies", deliveryId: "r-1", eventAt: T2 }));
    f.runs.set(arn(nameOf(NEW, "r-1")), "preparing");
    const asked = job({ requested: "review", actor: "lead", deliveryId: "c-r", eventAt: T3 });
    expect(await dispatch(f.deps, asked)).toMatchObject({ action: "retried" });
    expect(f.calls).toContain(`stop ${arn(nameOf(NEW, "r-1"))}`);
    const input = inputOf(f, nameOf(NEW, "c-r"));
    expect(input).toMatchObject({ requested: "review", answersConversation: true });
  });

  it("runs a full review beside a run for explain answering it", async () => {
    const f = fakeDeps();
    await dispatch(f.deps, job());
    must(f.executions.get(nameOf(NEW))).status = "SUCCEEDED";
    f.reviewedHeads.add(NEW);
    await dispatch(f.deps, job({ requested: "explain", deliveryId: "x-1", eventAt: T2 }));
    f.runs.set(arn(nameOf(NEW, "x-1")), "conversation");
    const asked = job({ requested: "full_review", actor: "lead", deliveryId: "c-f", eventAt: T3 });
    expect(await dispatch(f.deps, asked)).toMatchObject({ action: "retried" });
    expect(f.calls).not.toContain(`stop ${arn(nameOf(NEW, "x-1"))}`);
    expect(inputOf(f, nameOf(NEW, "c-f"))).toMatchObject({ requested: "full_review" });
    expect(inputOf(f, nameOf(NEW, "c-f"))).not.toHaveProperty("answersConversation");
  });

  it("runs a claims-only recheck beside a run for replies answering it (NIC-1206)", async () => {
    const f = fakeDeps();
    await dispatch(f.deps, job());
    must(f.executions.get(nameOf(NEW))).status = "SUCCEEDED";
    f.reviewedHeads.add(NEW);
    await dispatch(f.deps, job({ requested: "replies", deliveryId: "r-1", eventAt: T2 }));
    f.runs.set(arn(nameOf(NEW, "r-1")), "conversation");
    const asked = job({
      requested: "review",
      actor: "dev",
      claimsOnly: true,
      deliveryId: "c-r",
      eventAt: T3,
    });
    expect(await dispatch(f.deps, asked)).toMatchObject({
      action: "retried",
      executionArn: arn(nameOf(NEW, "c-r")),
    });
    expect(f.calls).not.toContain(`stop ${arn(nameOf(NEW, "r-1"))}`);
    expect(inputOf(f, nameOf(NEW, "c-r"))).toMatchObject({
      requested: "review",
      claimsOnly: true,
    });
    expect(inputOf(f, nameOf(NEW, "c-r"))).not.toHaveProperty("answersConversation");
  });

  it("takes no duty to answer from a run it stops beside a run answering: the items stay waiting", async () => {
    // A label's run for NEW carrying an explain's duty, still preparing, beside a run for replies.
    const f = fakeDeps();
    await dispatch(f.deps, job());
    must(f.executions.get(nameOf(NEW))).status = "SUCCEEDED";
    await dispatch(f.deps, job({ requested: "replies", deliveryId: "r-1", eventAt: T2 }));
    f.runs.set(arn(nameOf(NEW, "r-1")), "conversation");
    const label = nameOf(NEW, "l-1");
    f.executions.set(label, {
      input: { ...job({ kind: "pr_labeled", label: "bug", actor: "dev" }), debounceSeconds: 0 },
      status: "RUNNING",
    });
    f.recorded.set(arn(label), {
      executionArn: arn(label),
      headSha: NEW,
      eventAt: new Date(T2),
      pr: "acme/shop#12",
      stopped: false,
      request: { labels: [{ label: "bug", actor: "dev" }], conversation: true },
    });
    const asked = job({ requested: "review", actor: "lead", deliveryId: "c-r", eventAt: T3 });
    expect(await dispatch(f.deps, asked)).toMatchObject({ action: "retried" });
    expect(f.calls).toContain(`stop ${arn(label)}`);
    const input = inputOf(f, nameOf(NEW, "c-r"));
    expect(input).toMatchObject({ carriedLabels: [{ label: "bug", actor: "dev" }] });
    expect(input).not.toHaveProperty("answersConversation");
    // Nor is it put on the run beside it, past its prepare: the replies and explains stay
    // waiting, for the next run that answers them or the reconciler.
    expect(must(f.recorded.get(arn(nameOf(NEW, "r-1")))).merged).toBeUndefined();
    expect(must(f.recorded.get(arn(nameOf(NEW, "c-r")))).request).not.toHaveProperty(
      "conversation",
    );
  });

  it("doesn't stop a debouncing push for a push that carries only a run for replies' duty", async () => {
    const f = fakeDeps();
    // A run for explain on OLD, and a push to NEW waiting out its debounce.
    await dispatch(
      f.deps,
      job({ requested: "explain", headSha: OLD, eventAt: T1, deliveryId: "x" }),
    );
    const base = nameOf(NEW);
    f.executions.set(base, { input: { ...job(), debounceSeconds: 60 }, status: "RUNNING" });
    f.recorded.set(arn(base), {
      executionArn: arn(base),
      headSha: NEW,
      eventAt: new Date(T2),
      pr: "acme/shop#12",
      stopped: false,
    });
    // Another push event for NEW: it inherits the explain's duty, and nothing else.
    expect(await dispatch(f.deps, job({ eventAt: T3, deliveryId: "d-again" }))).toMatchObject({
      action: "duplicate",
    });
    expect(f.calls).not.toContain(`stop ${arn(base)}`);
    // The debouncing push takes the explain when it prepares, or answers it if its trigger turns
    // it away (NIC-1209): the duty goes on it.
    expect(f.executions.has(nameOf(NEW, "d-again"))).toBe(false);
    expect(must(f.recorded.get(arn(base))).merged).toEqual({ labels: [], conversation: true });
  });

  it("answers a duty carried onto a command run that may wait for CI beside it (NIC-1209)", async () => {
    const f = fakeDeps();
    // A run for explain on OLD, NEW's push run turned away (`on_push: manual`), and a review
    // command's run on NEW, turned away to wait for CI.
    await dispatch(
      f.deps,
      job({ requested: "explain", headSha: OLD, eventAt: T1, deliveryId: "x" }),
    );
    f.executions.set(nameOf(NEW), {
      input: { ...job(), debounceSeconds: 60 },
      status: "SUCCEEDED",
    });
    const command = nameOf(NEW, "c-r");
    const asked = job({ requested: "review", actor: "lead", deliveryId: "c-r" });
    f.executions.set(command, { input: { ...asked, debounceSeconds: 0 }, status: "RUNNING" });
    f.recorded.set(arn(command), {
      executionArn: arn(command),
      headSha: NEW,
      eventAt: new Date(T2),
      pr: "acme/shop#12",
      stopped: false,
      request: { command: { kind: "review", actor: "lead" }, labels: [] },
    });
    f.runs.set(arn(command), "turned_away");
    // A push event for NEW stops the explain run and takes its duty. The command's run is the
    // head's review, so it's a duplicate of it: the command's run may wait for CI and never
    // answer, so a run beside it answers the explain.
    expect(await dispatch(f.deps, job({ eventAt: T3, deliveryId: "d-again" }))).toMatchObject({
      action: "retried",
      executionArn: arn(nameOf(NEW, "d-again")),
    });
    expect(f.calls).not.toContain(`stop ${arn(nameOf(NEW, "c-r"))}`);
    expect(inputOf(f, nameOf(NEW, "d-again"))).toMatchObject({
      requested: "replies",
      conversationOnly: true,
    });
    expect(must(f.recorded.get(arn(nameOf(NEW, "d-again")))).request).toEqual({
      labels: [],
      conversation: true,
      answersOnly: true,
    });
    expect(must(f.recorded.get(arn(nameOf(NEW, "c-r")))).merged).toBeUndefined();
  });

  it("stops the push it took over when a redelivery finds its own run already started", async () => {
    const f = fakeDeps();
    await dispatch(f.deps, job());
    // Stopping the push fails once, after the command's execution started.
    const stop = f.deps.executions.stop.bind(f.deps.executions);
    let failures = 1;
    f.deps.executions.stop = async (executionArn, cause) => {
      if (failures > 0) {
        failures -= 1;
        throw new Error("throttled");
      }
      return stop(executionArn, cause);
    };
    const asked = job({ requested: "review", actor: "lead", deliveryId: "c-s", eventAt: T3 });
    await expect(dispatch(f.deps, asked)).rejects.toThrow("throttled");
    expect(must(f.executions.get(nameOf(NEW, "c-s"))).status).toBe("RUNNING");
    expect(must(f.executions.get(nameOf(NEW))).status).toBe("RUNNING");
    // A label carried onto the push in between: its run started with the first delivery's input.
    await f.deps.store.carry(arn(nameOf(NEW)), { labels: [{ label: "bug", actor: "dev" }] });
    // The redelivery: its own execution is running, so it isn't blocked by it, and the push goes.
    expect(await dispatch(f.deps, asked)).toMatchObject({
      action: "retried",
      executionArn: arn(nameOf(NEW, "c-s")),
    });
    expect(must(f.executions.get(nameOf(NEW))).status).toBe("ABORTED");
    expect(must(f.recorded.get(arn(nameOf(NEW)))).stopped).toBe(true);
    // The label goes on with the command's execution, for a push that stops it to carry on.
    expect(must(f.recorded.get(arn(nameOf(NEW, "c-s")))).merged).toMatchObject({
      labels: [{ label: "bug", actor: "dev" }],
    });
  });

  it("stops the push a full review took over when a redelivery finds it already started", async () => {
    const f = fakeDeps();
    await dispatch(f.deps, job());
    const stop = f.deps.executions.stop.bind(f.deps.executions);
    let failures = 1;
    f.deps.executions.stop = async (executionArn, cause) => {
      if (failures > 0) {
        failures -= 1;
        throw new Error("throttled");
      }
      return stop(executionArn, cause);
    };
    const asked = job({ requested: "full_review", actor: "lead", deliveryId: "c-f", eventAt: T3 });
    await expect(dispatch(f.deps, asked)).rejects.toThrow("throttled");
    // Meanwhile the push recorded more for itself: the redelivery's input isn't the first's.
    await f.deps.store.carry(arn(nameOf(NEW)), {
      labels: [{ label: "bug", actor: "dev" }],
    });
    expect(await dispatch(f.deps, asked)).toMatchObject({
      action: "retried",
      executionArn: arn(nameOf(NEW, "c-f")),
    });
    expect(must(f.executions.get(nameOf(NEW))).status).toBe("ABORTED");
    expect(must(f.recorded.get(arn(nameOf(NEW, "c-f")))).merged).toMatchObject({
      labels: [{ label: "bug", actor: "dev" }],
    });
  });

  it("runs a command asked during a label run's debounce, whatever its gate says later", async () => {
    const f = fakeDeps();
    await dispatch(f.deps, job({ kind: "pr_labeled", label: "bug", actor: "dev", eventAt: T2 }));
    // Its run hasn't started: the command takes over, and the label goes with it.
    const asked = job({ requested: "review", actor: "lead", deliveryId: "c-d", eventAt: T3 });
    expect(await dispatch(f.deps, asked)).toMatchObject({ action: "retried" });
    expect(inputOf(f, nameOf(NEW, "c-d"))).toMatchObject({
      requested: "review",
      actor: "lead",
      carriedLabels: [{ label: "bug", actor: "dev" }],
    });
    expect(f.calls).toContain(`stop ${arn(nameOf(NEW))}`);
    // The label run's gate turning it away later changes nothing: it was stopped.
    expect(must(f.executions.get(nameOf(NEW))).status).toBe("ABORTED");
  });

  it("takes over a push run still preparing, and is a duplicate of an empty-plan review", async () => {
    const f = fakeDeps();
    await dispatch(f.deps, job());
    // A push on a label-trigger PR: its prepare may turn it away.
    f.runs.set(arn(nameOf(NEW)), "preparing");
    const asked = job({ requested: "review", actor: "lead", deliveryId: "c-p", eventAt: T3 });
    expect(await dispatch(f.deps, asked)).toMatchObject({ action: "retried" });
    expect(f.calls).toContain(`stop ${arn(nameOf(NEW))}`);
    expect(inputOf(f, nameOf(NEW, "c-p"))).toMatchObject({ requested: "review", actor: "lead" });

    const empty = fakeDeps();
    await dispatch(empty.deps, job());
    // Planned to review, with nothing of the diff left.
    empty.runs.set(arn(nameOf(NEW)), "running");
    const again = job({ requested: "review", actor: "lead", deliveryId: "c-e", eventAt: T3 });
    expect(await dispatch(empty.deps, again)).toMatchObject({ action: "duplicate" });
  });

  it("carries the newest of equally strong commands from the runs a push stops", async () => {
    const f = fakeDeps();
    const older = "c".repeat(40);
    // The newer command dispatched first, so the fake's order can't decide it.
    await dispatch(
      f.deps,
      job({ requested: "review", actor: "second", headSha: OLD, eventAt: T2, deliveryId: "c-2" }),
    );
    await dispatch(
      f.deps,
      job({ requested: "review", actor: "first", headSha: older, eventAt: T1, deliveryId: "c-1" }),
    );
    expect(f.executions.has(nameOf(older))).toBe(false);
    // T1 was stale, so it ran on the newest head (OLD) as a duplicate; put both on record.
    f.executions.set(nameOf(older), {
      input: { ...job({ headSha: older }), debounceSeconds: 0 },
      status: "RUNNING",
    });
    f.recorded.set(arn(nameOf(older)), {
      executionArn: arn(nameOf(older)),
      headSha: older,
      eventAt: new Date(T1),
      request: { command: { kind: "review", actor: "first" }, labels: [] },
      pr: "acme/shop#12",
      stopped: false,
    });
    await dispatch(f.deps, job({ eventAt: T3 }));
    expect(inputOf(f, nameOf(NEW))).toMatchObject({ requested: "review", actor: "second" });
  });

  it("takes over a run for explain still preparing", async () => {
    const f = fakeDeps();
    await dispatch(f.deps, job());
    must(f.executions.get(nameOf(NEW))).status = "SUCCEEDED";
    f.reviewedHeads.add(NEW);
    await dispatch(f.deps, job({ requested: "explain", deliveryId: "x-1", eventAt: T2 }));
    f.runs.set(arn(nameOf(NEW, "x-1")), "preparing");
    const asked = job({ requested: "review", actor: "lead", deliveryId: "c-x", eventAt: T3 });
    expect(await dispatch(f.deps, asked)).toMatchObject({ action: "retried" });
    expect(f.calls).toContain(`stop ${arn(nameOf(NEW, "x-1"))}`);
    // It takes on the explain run's duty: it answers the explain if it doesn't review.
    expect(inputOf(f, nameOf(NEW, "c-x"))).toMatchObject({
      requested: "review",
      actor: "lead",
      answersConversation: true,
    });
    // A push that stops it carries the duty on too.
    const THIRD = "c".repeat(40);
    await dispatch(f.deps, job({ headSha: THIRD, eventAt: T4, deliveryId: "d-third" }));
    expect(inputOf(f, nameOf(THIRD))).toMatchObject({
      requested: "review",
      answersConversation: true,
    });
  });

  it("runs the review once CI passes, after a run that answered in its place", async () => {
    // The review answered the explain and waits for CI on NEW; no push follows.
    const f = fakeDeps();
    await dispatch(f.deps, job());
    must(f.executions.get(nameOf(NEW))).status = "SUCCEEDED";
    f.deps.checksWaits = {
      get: async () => ({
        headSha: NEW,
        since: new Date(T1),
        state: "pending",
        request: { command: { kind: "review", actor: "lead" }, labels: [] },
      }),
    };
    const checks = job({ kind: "pr_checks", deliveryId: "d-ci", eventAt: T3, actor: "ci[bot]" });
    expect(await dispatch(f.deps, checks)).toMatchObject({ action: "retried" });
    expect(inputOf(f, nameOf(NEW, "d-ci"))).toMatchObject({ requested: "review", actor: "lead" });
    expect(inputOf(f, nameOf(NEW, "d-ci"))).not.toHaveProperty("answersConversation");
  });

  it("carries the later recorded of two commands as strong at one event time", async () => {
    const f = fakeDeps();
    for (const [head, actor] of [
      ["c".repeat(40), "first"],
      ["d".repeat(40), "second"],
    ] as const) {
      const name = nameOf(head, actor);
      f.executions.set(name, {
        input: { ...job({ headSha: head }), debounceSeconds: 0 },
        status: "RUNNING",
      });
      f.recorded.set(arn(name), {
        executionArn: arn(name),
        headSha: head,
        eventAt: new Date(T1),
        request: { command: { kind: "review", actor }, labels: [] },
        pr: "acme/shop#12",
        stopped: false,
      });
    }
    await dispatch(f.deps, job({ eventAt: T3 }));
    expect(inputOf(f, nameOf(NEW))).toMatchObject({ requested: "review", actor: "second" });
  });

  it("carries it on across two pushes, the strongest when several are stopped", async () => {
    const f = fakeDeps();
    await dispatch(
      f.deps,
      job({
        requested: "full_review",
        actor: "lead",
        headSha: OLD,
        eventAt: T1,
        deliveryId: "c-f",
      }),
    );
    await dispatch(f.deps, job({ requested: "review", actor: "dev", headSha: OLD, eventAt: T1 }));
    await dispatch(f.deps, job({ eventAt: T2 }));
    await dispatch(f.deps, job({ headSha: THIRD, eventAt: T3, deliveryId: "d-third" }));
    expect(inputOf(f, nameOf(THIRD))).toMatchObject({ requested: "full_review", actor: "lead" });
  });

  it("carries a label as a label run to fall back on, and a command over a label", async () => {
    const f = fakeDeps();
    await dispatch(
      f.deps,
      job({
        kind: "pr_labeled",
        label: "lgtmoose:review",
        actor: "lead",
        headSha: OLD,
        eventAt: T1,
      }),
    );
    await dispatch(f.deps, job());
    expect(inputOf(f, nameOf(NEW))).toMatchObject({
      kind: "pr_updated",
      carriedLabels: [{ label: "lgtmoose:review", actor: "lead" }],
    });
    expect(inputOf(f, nameOf(NEW)).requested).toBeUndefined();
    // A bot's label is no request.
    const bot = fakeDeps();
    await dispatch(
      bot.deps,
      job({
        kind: "pr_labeled",
        label: "lgtmoose:review",
        botActor: true,
        headSha: OLD,
        eventAt: T1,
      }),
    );
    await dispatch(bot.deps, job());
    expect(inputOf(bot, nameOf(NEW)).carriedLabels).toBeUndefined();
  });

  it("carries the request waiting for CI on the old head, and ends that wait", async () => {
    const cases: [Carried, Record<string, unknown>][] = [
      [
        { command: { kind: "full_review", actor: "lead" }, labels: [] },
        { requested: "full_review", actor: "lead" },
      ],
      [
        { labels: [{ label: "lgtmoose:review", actor: "lead" }] },
        { carriedLabels: [{ label: "lgtmoose:review", actor: "lead" }] },
      ],
    ];
    for (const [request, expected] of cases) {
      const f = fakeDeps();
      const cleared = waitingFor(f, request);
      await dispatch(f.deps, job());
      expect(inputOf(f, nameOf(NEW))).toMatchObject(expected);
      expect(cleared).toEqual(["acme/shop#12"]);
    }
  });

  it("carries both a full review and a label that waited for CI on the old head", async () => {
    const f = fakeDeps();
    waitingFor(f, {
      command: { kind: "full_review", actor: "lead" },
      labels: [{ label: "lgtmoose:review", actor: "dev" }],
    });
    await dispatch(f.deps, job());
    expect(inputOf(f, nameOf(NEW))).toMatchObject({
      requested: "full_review",
      actor: "lead",
      carriedLabels: [{ label: "lgtmoose:review", actor: "dev" }],
    });
  });

  it("gives the run a finished check starts the request that waited for CI on that head", async () => {
    const f = fakeDeps();
    f.deps.checksWaits = {
      get: async () => ({
        headSha: NEW,
        since: new Date(T1),
        state: "pending",
        request: { command: { kind: "full_review", actor: "lead" }, labels: [] },
      }),
    };
    await dispatch(f.deps, job());
    must(f.executions.get(nameOf(NEW))).status = "SUCCEEDED";
    const checks = job({ kind: "pr_checks", deliveryId: "d-check", eventAt: T3, actor: "ci[bot]" });
    expect(await dispatch(f.deps, checks)).toMatchObject({ action: "retried" });
    expect(inputOf(f, nameOf(NEW, "d-check"))).toMatchObject({
      requested: "full_review",
      actor: "lead",
    });
  });

  it("carries nothing a plain push, a finished run or a paused PR had", async () => {
    // A plain push stopped by the next: nothing asked for.
    const plain = fakeDeps();
    await dispatch(plain.deps, job({ headSha: OLD, eventAt: T1 }));
    await dispatch(plain.deps, job());
    expect(inputOf(plain, nameOf(NEW)).requested).toBeUndefined();
    // A full review whose run finished: that was the end of it.
    const done = fakeDeps();
    await dispatch(
      done.deps,
      job({ requested: "full_review", actor: "lead", headSha: OLD, eventAt: T1, deliveryId: "c" }),
    );
    must(done.executions.get(nameOf(OLD, "c"))).status = "SUCCEEDED";
    await dispatch(done.deps, job());
    expect(inputOf(done, nameOf(NEW)).requested).toBeUndefined();
    // A paused PR's push starts nothing, and carries nothing.
    const paused = fakeDeps();
    await dispatch(
      paused.deps,
      job({ requested: "review", actor: "lead", headSha: OLD, eventAt: T1 }),
    );
    paused.pausedPrs.add("acme/shop#12");
    expect(await dispatch(paused.deps, job())).toMatchObject({ action: "paused" });
    expect(paused.executions.has(nameOf(NEW))).toBe(false);
  });

  it("runs a command asked during a push's debounce, and stops the push's execution", async () => {
    for (const requested of ["review", "full_review"] as const) {
      const f = fakeDeps();
      await dispatch(f.deps, job());
      const asked = job({ requested, actor: "lead", deliveryId: "c-1", eventAt: T4 });
      expect(await dispatch(f.deps, asked)).toMatchObject({ action: "retried" });
      expect(inputOf(f, nameOf(NEW, "c-1"))).toMatchObject({ requested, actor: "lead" });
      expect(f.calls).toContain(`stop ${arn(nameOf(NEW))}`);
    }
    // A request already running for the head is its review: a duplicate, as before.
    const f = fakeDeps();
    await dispatch(f.deps, job({ requested: "review", actor: "dev", deliveryId: "c-0" }));
    const again = job({ requested: "review", actor: "lead", deliveryId: "c-2", eventAt: T4 });
    expect(await dispatch(f.deps, again)).toMatchObject({ action: "duplicate" });
  });
});

describe("dispatch: review threads", () => {
  it("resolves the finding behind a thread a person resolved, without a review", async () => {
    const f = fakeDeps();
    f.threadFindings.set(900, "open");
    const resolved = job({ kind: "thread_resolved", commentId: 900, threadNodeId: "PRRT_1" });
    expect(await dispatch(f.deps, resolved)).toEqual({
      action: "resolved",
      changed: 1,
      held: 0,
    });
    expect(f.threadFindings.get(900)).toBe("resolved_by_human");
    expect(f.forwarded).toEqual([]);
    expect(f.calls).toContain("thread 900 resolved by dev");
    expect(f.executions.size).toBe(0);
  });

  it("passes on a resolution the store holds: the finding stays open", async () => {
    const f = fakeDeps();
    f.threadFindings.set(902, "open (blocking)");
    expect(await dispatch(f.deps, job({ kind: "thread_resolved", commentId: 902 }))).toEqual({
      action: "resolved",
      changed: 0,
      held: 1,
    });
    expect(f.threadFindings.get(902)).toBe("open (blocking)");
    // The conversation handler reads whose resolve it was (NIC-2273); no run starts.
    expect(f.forwarded).toHaveLength(1);
    expect(f.executions.size).toBe(0);
  });

  it("follows a person unresolving it again: the person's latest action wins", async () => {
    const f = fakeDeps();
    f.threadFindings.set(900, "resolved_by_human");
    const unresolved = job({ kind: "thread_unresolved", commentId: 900 });
    expect(await dispatch(f.deps, unresolved)).toEqual({
      action: "unresolved",
      changed: 1,
      held: 0,
    });
    expect(f.threadFindings.get(900)).toBe("open");
  });

  it("ignores threads that aren't ours, and events without the first comment", async () => {
    const f = fakeDeps();
    expect(await dispatch(f.deps, job({ kind: "thread_resolved", commentId: 1 }))).toEqual({
      action: "ignored",
      reason: "not a thread of one of our open findings",
    });
    expect(await dispatch(f.deps, job({ kind: "thread_resolved" }))).toMatchObject({
      action: "ignored",
    });
    expect(f.executions.size).toBe(0);
  });

  it("leaves a declined finding alone when its thread is unresolved", async () => {
    const f = fakeDeps();
    f.threadFindings.set(901, "declined");
    expect(
      await dispatch(f.deps, job({ kind: "thread_unresolved", commentId: 901 })),
    ).toMatchObject({ action: "ignored" });
    expect(f.threadFindings.get(901)).toBe("declined");
  });
});

describe("dispatchBatch", () => {
  const record = (messageId: string, group: string | undefined, body: unknown) => ({
    messageId,
    body: typeof body === "string" ? body : JSON.stringify(body),
    ...(group === undefined ? {} : { attributes: { MessageGroupId: group } }),
  });

  it("handles every message and reports no failures", async () => {
    const f = fakeDeps();
    const result = await dispatchBatch(f.deps, [
      record("m1", "pr", job({ headSha: OLD, eventAt: T1 })),
      record("m2", "pr", job({ deliveryId: "d-2" })),
    ]);
    expect(result).toEqual({ batchItemFailures: [] });
    expect(f.status(nameOf(OLD))).toBe("ABORTED");
  });

  it("holds back the rest of a failed message's group, and only that group", async () => {
    const f = fakeDeps();
    f.failing.add("acme/down");
    const result = await dispatchBatch(f.deps, [
      record("m1", "a", job()),
      record("m2", "b", job({ repo: "acme/down" })),
      record("m3", "a", job({ eventAt: T3, headSha: OLD })),
      record("m4", "b", job({ repo: "acme/other" })),
      record("m5", "c", job({ repo: "acme/third" })),
    ]);
    expect(result.batchItemFailures).toEqual([{ itemIdentifier: "m2" }, { itemIdentifier: "m4" }]);
    expect(f.executions.has(executionName("acme/third", 12, NEW))).toBe(true);
    expect(f.executions.has(executionName("acme/other", 12, NEW))).toBe(false);
    expect(f.logs.find((l) => l.message === "dispatch failed")?.fields).toMatchObject({
      messageId: "m2",
      error: "database unavailable",
    });
  });

  it("holds back everything after a failed message without a group", async () => {
    const f = fakeDeps();
    f.failing.add("acme/down");
    const result = await dispatchBatch(f.deps, [
      record("m1", undefined, job({ repo: "acme/down" })),
      record("m2", "a", job()),
    ]);
    expect(result.batchItemFailures).toEqual([{ itemIdentifier: "m1" }, { itemIdentifier: "m2" }]);
  });

  it("dead-letters a job without an event time: it can't be ordered", async () => {
    const f = fakeDeps();
    const untimed: Partial<DispatchJob> = job();
    delete untimed.eventAt;
    const result = await dispatchBatch(f.deps, [record("m1", "a", untimed)]);
    expect(result).toEqual({ batchItemFailures: [] });
    expect(f.deadLettered).toEqual([
      { messageId: "m1", reason: expect.stringContaining("eventAt") },
    ]);
    expect(f.executions.size).toBe(0);
  });

  it("dead-letters a message that isn't a job and goes on with its group", async () => {
    const f = fakeDeps();
    const result = await dispatchBatch(f.deps, [
      record("m1", "a", "not json"),
      record("m2", "a", job()),
    ]);
    expect(result).toEqual({ batchItemFailures: [] });
    expect(f.deadLettered).toEqual([{ messageId: "m1", reason: "The message isn't JSON." }]);
    expect(f.status(nameOf(NEW))).toBe("RUNNING");
  });

  it("fails the message when it can't be dead-lettered", async () => {
    const f = fakeDeps();
    f.deps.deadLetter = async () => {
      throw new Error("sqs down");
    };
    const result = await dispatchBatch(f.deps, [record("m1", "a", "{}"), record("m2", "a", job())]);
    expect(result.batchItemFailures).toEqual([{ itemIdentifier: "m1" }, { itemIdentifier: "m2" }]);
  });

  it("names a bad job's fields without quoting their values", async () => {
    const f = fakeDeps();
    await dispatchBatch(f.deps, [
      record("m1", "a", { ...job(), repo: "secret value", prNumber: -1 }),
    ]);
    const reason = f.deadLettered[0]?.reason ?? "";
    expect(reason).toContain("repo");
    expect(reason).toContain("prNumber");
    expect(reason).not.toContain("secret value");
  });
});

describe("sfnExecutions", () => {
  function client(reply: (command: unknown) => unknown) {
    return { send: vi.fn(async (command: unknown) => reply(command)) };
  }
  const named = (name: string) => Object.assign(new Error(name), { name });

  it("starts with the input as JSON, and reports an existing name as not started", async () => {
    const c = client((command) => {
      if (command instanceof StartExecutionCommand && command.input.name === "dup") {
        throw named("ExecutionAlreadyExists");
      }
      return { executionArn: "arn:new" };
    });
    const executions = sfnExecutions(c, SM);
    const input = { ...job(), debounceSeconds: 60 };
    expect(await executions.start("n", input)).toEqual({ started: true });
    const sent = c.send.mock.calls[0]?.[0] as StartExecutionCommand | undefined;
    expect(sent?.input).toEqual({ stateMachineArn: SM, name: "n", input: JSON.stringify(input) });
    expect(await executions.start("dup", input)).toEqual({ started: false });
    expect(executions.arnOf("dup")).toBe(
      "arn:aws:states:eu-west-1:123456789012:execution:Review:dup",
    );
  });

  it("rethrows other start errors", async () => {
    const executions = sfnExecutions(
      client(() => {
        throw named("ThrottlingException");
      }),
      SM,
    );
    await expect(executions.start("n", { ...job(), debounceSeconds: 0 })).rejects.toThrow();
  });

  it("reads an execution's status, and undefined when there's none", async () => {
    const c = client((command) => {
      const executionArn = (command as DescribeExecutionCommand).input.executionArn;
      if (executionArn?.endsWith(":gone")) throw named("ExecutionDoesNotExist");
      return { status: "ABORTED" };
    });
    const executions = sfnExecutions(c, SM);
    expect(await executions.status(arn("n"))).toBe("ABORTED");
    expect(await executions.status(arn("gone"))).toBeUndefined();
    const sent = c.send.mock.calls[0]?.[0] as DescribeExecutionCommand | undefined;
    expect(sent?.input.executionArn).toBe(arn("n"));
  });

  it("reads the delivery an execution was started for, and undefined when there's none", async () => {
    const c = client((command) => {
      const executionArn = (command as DescribeExecutionCommand).input.executionArn;
      if (executionArn?.endsWith(":gone")) throw named("ExecutionDoesNotExist");
      if (executionArn?.endsWith(":bare")) return { input: "{}" };
      if (executionArn?.endsWith(":odd")) return { input: "not json" };
      return { input: JSON.stringify({ ...job(), deliveryId: "verify-plan-7" }) };
    });
    const executions = sfnExecutions(c, SM);
    expect(await executions.deliveryOf(arn("n"))).toBe("verify-plan-7");
    expect(await executions.deliveryOf(arn("bare"))).toBeUndefined();
    expect(await executions.deliveryOf(arn("odd"))).toBeUndefined();
    expect(await executions.deliveryOf(arn("gone"))).toBeUndefined();
  });

  it("stops with a cause; an execution that ended or never started is fine", async () => {
    const statuses: Record<string, string> = { "arn:done": "SUCCEEDED", "arn:busy": "RUNNING" };
    const c = client((command) => {
      const input = (command as StopExecutionCommand).input;
      if ("cause" in input) {
        if (input.executionArn === "arn:1") return {};
        throw named("ValidationException");
      }
      const status = statuses[input.executionArn ?? ""];
      if (status === undefined) throw named("ExecutionDoesNotExist");
      return { status };
    });
    const executions = sfnExecutions(c, SM);
    await executions.stop("arn:1", "why");
    expect((c.send.mock.calls[0]?.[0] as StopExecutionCommand | undefined)?.input).toEqual({
      executionArn: "arn:1",
      cause: "why",
    });
    await executions.stop("arn:done", "why");
    await executions.stop("arn:never", "why");
    await expect(executions.stop("arn:busy", "why")).rejects.toThrow("ValidationException");
  });
});

describe("sqsDeadLetter", () => {
  it("sends the body to the dead-letter queue in its group, deduped by message ID", async () => {
    const send = vi.fn(async (_command: SendMessageCommand) => ({}));
    await sqsDeadLetter({ send }, "https://sqs/dlq")(
      { messageId: "m1", body: "junk", attributes: { MessageGroupId: "acme/shop#12" } },
      "The message isn't JSON.",
    );
    await sqsDeadLetter({ send }, "https://sqs/dlq")({ messageId: "m2", body: "junk" }, "why");
    expect(send.mock.calls[0]?.[0].input).toEqual({
      QueueUrl: "https://sqs/dlq",
      MessageBody: "junk",
      MessageGroupId: "acme/shop#12",
      MessageDeduplicationId: "m1",
      MessageAttributes: { reason: { DataType: "String", StringValue: "The message isn't JSON." } },
    });
    expect(send.mock.calls[1]?.[0].input.MessageGroupId).toBe("invalid");
  });
});

describe("dispatch: checks finishing (NIC-1078)", () => {
  const checks = (overrides: Partial<DispatchJob> = {}) =>
    job({ kind: "pr_checks", deliveryId: "d-check", eventAt: T3, actor: "ci[bot]", ...overrides });

  function waitingOn(f: ReturnType<typeof fakeDeps>, headSha: string | undefined) {
    f.deps.checksWaits = {
      get: async () =>
        headSha === undefined ? undefined : { headSha, since: new Date(T1), state: "pending" },
    };
  }

  it("starts nothing for a PR that doesn't wait for CI, or waits on another head", async () => {
    for (const head of [undefined, OLD]) {
      const f = fakeDeps();
      waitingOn(f, head);
      await dispatch(f.deps, job());
      const before = f.executions.size;
      expect(await dispatch(f.deps, checks())).toMatchObject({ action: "ignored" });
      expect(f.executions.size).toBe(before);
    }
    // And without the store at all.
    const f = fakeDeps();
    expect(await dispatch(f.deps, checks())).toMatchObject({ action: "ignored" });
  });

  it("starts a run for the waiting head at the PR's own event time, stopping and advancing nothing", async () => {
    const f = fakeDeps();
    waitingOn(f, NEW);
    await dispatch(f.deps, job());
    // The push's run ended: it waited for CI.
    must(f.executions.get(nameOf(NEW))).status = "SUCCEEDED";
    expect(await dispatch(f.deps, checks())).toMatchObject({ action: "retried", stopped: [] });
    const started = must(f.executions.get(nameOf(NEW, "d-check")));
    expect(started.input).toMatchObject({ kind: "pr_checks", eventAt: T2, debounceSeconds: 20 });
    // The check's own time didn't advance the PR: a push at the PR's time isn't made stale.
    const next = job({ headSha: OLD, eventAt: T2, deliveryId: "d-next" });
    expect(await dispatch(f.deps, next)).not.toMatchObject({ action: "stale" });
  });

  it("starts none while a run for the head is running: that one reads the checks after its wait", async () => {
    const f = fakeDeps();
    waitingOn(f, NEW);
    await dispatch(f.deps, job());
    expect(await dispatch(f.deps, checks())).toMatchObject({ action: "duplicate" });
    expect(f.calls.filter((call) => call.startsWith("stop"))).toEqual([]);
  });

  it("starts one beside a run that only answers: it never reads the checks (NIC-1209)", async () => {
    const f = fakeDeps();
    waitingOn(f, NEW);
    // The push's run waited for CI and was turned away, while still running; a reply's run went
    // beside it, only answering.
    await dispatch(f.deps, job());
    f.runs.set(arn(nameOf(NEW)), "turned_away");
    await dispatch(f.deps, job({ requested: "replies", deliveryId: "r-1", eventAt: T3 }));
    must(f.executions.get(nameOf(NEW))).status = "SUCCEEDED";
    expect(must(f.recorded.get(arn(nameOf(NEW, "r-1")))).request).toMatchObject({
      answersOnly: true,
    });
    expect(await dispatch(f.deps, checks())).toMatchObject({
      action: "retried",
      executionArn: arn(nameOf(NEW, "d-check")),
    });
    // Nor does a run planned only to answer.
    const g = fakeDeps();
    waitingOn(g, NEW);
    await dispatch(g.deps, job());
    g.runs.set(arn(nameOf(NEW)), "conversation");
    expect(await dispatch(g.deps, checks())).toMatchObject({ action: "retried" });
  });

  it("starts one beside a run ending turned away, superseded or failed: it won't read them", async () => {
    for (const status of ["turned_away", "superseded", "failed"]) {
      const f = fakeDeps();
      waitingOn(f, NEW);
      await dispatch(f.deps, job());
      // Its execution still winding down.
      f.runs.set(arn(nameOf(NEW)), status);
      expect(await dispatch(f.deps, checks())).toMatchObject({ action: "retried" });
    }
    // One reviewing the head still reads them.
    const f = fakeDeps();
    waitingOn(f, NEW);
    await dispatch(f.deps, job());
    f.runs.set(arn(nameOf(NEW)), "running");
    expect(await dispatch(f.deps, checks())).toMatchObject({ action: "duplicate" });
  });

  it("starts nothing for a reviewed head, a paused PR or a closed one", async () => {
    const reviewed = fakeDeps();
    waitingOn(reviewed, NEW);
    await dispatch(reviewed.deps, job());
    must(reviewed.executions.get(nameOf(NEW))).status = "SUCCEEDED";
    reviewed.reviewedHeads.add(NEW);
    expect(await dispatch(reviewed.deps, checks())).toMatchObject({ action: "ignored" });

    const paused = fakeDeps();
    waitingOn(paused, NEW);
    await dispatch(paused.deps, job());
    paused.pausedPrs.add("acme/shop#12");
    expect(await dispatch(paused.deps, checks())).toEqual({ action: "paused" });

    const closed = fakeDeps();
    waitingOn(closed, NEW);
    await dispatch(closed.deps, job({ kind: "pr_closed" }));
    expect(await dispatch(closed.deps, checks())).toMatchObject({ action: "ignored" });
  });
});

describe("dispatch: a full review waiting for CI on a reviewed head (NIC-1684)", () => {
  const checks = (deliveryId: string) =>
    job({ kind: "pr_checks", deliveryId, eventAt: T3, actor: "ci[bot]" });

  /** The PR's head was reviewed, and its wait for CI holds `request`, until a run clears it. */
  async function reviewedWaiting(request?: Carried) {
    const f = fakeDeps();
    const wait = {
      current: { headSha: NEW, since: new Date(T1), state: "pending", request } as
        { headSha: string; since: Date; state: string; request?: Carried } | undefined,
    };
    f.deps.checksWaits = { get: async () => wait.current };
    await dispatch(f.deps, job());
    must(f.executions.get(nameOf(NEW))).status = "SUCCEEDED";
    f.reviewedHeads.add(NEW);
    return { f, wait };
  }

  it("resumes a base change's review, keeping `baseChanged` (NIC-2363)", async () => {
    const { f } = await reviewedWaiting({ labels: [], baseChanged: true });
    expect(await dispatch(f.deps, checks("d-ci"))).toMatchObject({ action: "retried" });
    const { input } = must(f.executions.get(nameOf(NEW, "d-ci")));
    expect(input).toMatchObject({ kind: "pr_checks", headSha: NEW, baseChanged: true });
  });

  it("resumes the approval gate's full review, keeping `fullForApproval`", async () => {
    const { f } = await reviewedWaiting({ labels: [], fullForApproval: true });
    expect(await dispatch(f.deps, checks("d-ci"))).toMatchObject({
      action: "retried",
      executionArn: arn(nameOf(NEW, "d-ci")),
    });
    const input = must(f.executions.get(nameOf(NEW, "d-ci"))).input;
    expect(input).toMatchObject({ kind: "pr_checks", headSha: NEW, fullForApproval: true });
    expect(input.requested).toBeUndefined();
    // It's no request: nothing is recorded for a push to carry on.
    expect(must(f.recorded.get(arn(nameOf(NEW, "d-ci")))).request).toBeUndefined();
  });

  it("resumes a requested full review, as the person asked", async () => {
    const { f } = await reviewedWaiting({
      command: { kind: "full_review", actor: "dev" },
      labels: [],
    });
    expect(await dispatch(f.deps, checks("d-ci"))).toMatchObject({ action: "retried" });
    expect(must(f.executions.get(nameOf(NEW, "d-ci"))).input).toMatchObject({
      kind: "pr_checks",
      requested: "full_review",
      actor: "dev",
    });
  });

  it("still drops an incremental wait on a reviewed head", async () => {
    for (const request of [
      undefined,
      { command: { kind: "review" as const, actor: "dev" }, labels: [] },
      { labels: [{ label: "lgtmoose:review", actor: "dev" }] },
    ]) {
      const { f } = await reviewedWaiting(request);
      const before = f.executions.size;
      expect(await dispatch(f.deps, checks("d-ci"))).toMatchObject({
        action: "ignored",
        reason: "the head is reviewed",
      });
      expect(f.executions.size).toBe(before);
    }
  });

  it("isn't carried by a push to another head: it was for the held head only", async () => {
    const f = fakeDeps();
    f.deps.checksWaits = {
      get: async () => ({
        headSha: OLD,
        since: new Date(T1),
        state: "pending",
        request: { labels: [], fullForApproval: true },
      }),
      clear: async () => {},
    };
    await dispatch(f.deps, job({ eventAt: T3, deliveryId: "d-push" }));
    const input = must(f.executions.get(nameOf(NEW))).input;
    expect(input.fullForApproval).toBeUndefined();
    expect(input.requested).toBeUndefined();
  });

  it("resumes it once: a second check is a duplicate while it runs, and nothing once it cleared the wait", async () => {
    const { f, wait } = await reviewedWaiting({ labels: [], fullForApproval: true });
    expect(await dispatch(f.deps, checks("d-ci-1"))).toMatchObject({ action: "retried" });
    expect(await dispatch(f.deps, checks("d-ci-2"))).toMatchObject({ action: "duplicate" });
    expect(f.executions.has(nameOf(NEW, "d-ci-2"))).toBe(false);
    // Its prepare step read the passing checks and cleared the wait, then the run ended.
    wait.current = undefined;
    must(f.executions.get(nameOf(NEW, "d-ci-1"))).status = "SUCCEEDED";
    expect(await dispatch(f.deps, checks("d-ci-3"))).toMatchObject({ action: "ignored" });
    expect(f.executions.has(nameOf(NEW, "d-ci-3"))).toBe(false);
  });
});

describe("dispatch: a check's re-run (NIC-2114)", () => {
  it("forwards it to the conversation queue, and starts nothing itself", async () => {
    const f = fakeDeps();
    const rerun = {
      kind: "check_rerun" as const,
      deliveryId: "d-rerun",
      installationId: 7,
      repo: "acme/shop",
      sha: NEW,
      checkRunId: 5,
      actor: "dev",
      receivedAt: T3,
    };
    const sent: unknown[] = [];
    f.deps.conversation = { send: async (forwarded) => void sent.push(forwarded) };
    const parsed = parseQueuedJob(JSON.stringify(rerun));
    expect(await dispatch(f.deps, parsed)).toEqual({ action: "forwarded" });
    expect(sent).toEqual([rerun]);
    expect(f.executions.size).toBe(0);
  });

  it.each(["review", "full_review"] as const)(
    "runs one %s for a press GitHub sends twice, or as a check run and a suite",
    async (requested) => {
      const f = fakeDeps();
      await dispatch(f.deps, job());
      must(f.executions.get(executionName("acme/shop", 12, NEW))).status = "FAILED";
      const asked = (deliveryId: string) =>
        dispatch(f.deps, job({ kind: "pr_updated", requested, deliveryId }));
      expect(await asked("command-rerun-a-12")).toMatchObject({ action: "retried" });
      const running = f.executions.size;
      await asked("command-rerun-a-12");
      expect(await asked("command-rerun-b-12")).toMatchObject({ action: "duplicate" });
      expect(f.executions.size).toBe(running);
    },
  );

  it("goes on the conversation queue in its commit's group", async () => {
    const groups: unknown[] = [];
    const client = {
      send: async (command: { input: { MessageGroupId?: string } }) =>
        groups.push(command.input.MessageGroupId),
    };
    const queue = sqsConversationQueue(
      client as unknown as Parameters<typeof sqsConversationQueue>[0],
      "q",
    );
    await queue.send({
      kind: "check_rerun",
      deliveryId: "d-rerun",
      installationId: 7,
      repo: "acme/shop",
      sha: NEW,
      actor: "dev",
      receivedAt: T3,
    });
    expect(groups).toEqual([NEW]);
  });
});

describe("dispatch: commit statuses (NIC-1088)", () => {
  const status = {
    kind: "commit_status" as const,
    deliveryId: "d-status",
    installationId: 7,
    repo: "acme/shop",
    sha: NEW,
    receivedAt: T3,
  };

  it("starts nothing when no pull request waits on the commit", async () => {
    const f = fakeDeps();
    f.deps.checksWaits = { get: async () => undefined, byHead: async () => [] };
    expect(await dispatch(f.deps, status)).toMatchObject({ action: "ignored" });
    expect(f.executions.size).toBe(0);
  });

  it("runs the check path for every pull request waiting on the commit", async () => {
    const f = fakeDeps();
    await dispatch(f.deps, job({ prNumber: 12 }));
    await dispatch(f.deps, job({ prNumber: 13, deliveryId: "d-13" }));
    must(f.executions.get(executionName("acme/shop", 12, NEW))).status = "SUCCEEDED";
    must(f.executions.get(executionName("acme/shop", 13, NEW))).status = "SUCCEEDED";
    const before = f.executions.size;
    f.deps.checksWaits = {
      get: async (_repo, number) =>
        number === 12 || number === 13
          ? { headSha: NEW, since: new Date(T1), state: "pending" }
          : undefined,
      byHead: async () => [13, 12],
    };
    expect(await dispatch(f.deps, status)).toEqual({ action: "fanned", count: 2 });
    expect(f.executions.size).toBe(before + 2);
    expect(
      must(f.executions.get(executionName("acme/shop", 12, NEW, "d-status"))).input,
    ).toMatchObject({
      kind: "pr_checks",
      prNumber: 12,
      headSha: NEW,
      debounceSeconds: 20,
    });
    expect(f.executions.has(executionName("acme/shop", 13, NEW, "d-status"))).toBe(true);
  });

  it("returns that pull request's result when it is the only one waiting", async () => {
    const f = fakeDeps();
    await dispatch(f.deps, job({ prNumber: 12 }));
    must(f.executions.get(executionName("acme/shop", 12, NEW))).status = "SUCCEEDED";
    f.deps.checksWaits = {
      get: async () => ({ headSha: NEW, since: new Date(T1), state: "pending" }),
      byHead: async () => [12],
    };
    expect(await dispatch(f.deps, status)).toMatchObject({ action: "retried" });
    expect(f.executions.has(executionName("acme/shop", 12, NEW, "d-status"))).toBe(true);
  });

  it("wakes the other pull requests when one of them fails, then retries the failure", async () => {
    const f = fakeDeps();
    await dispatch(f.deps, job({ prNumber: 12 }));
    await dispatch(f.deps, job({ prNumber: 13, deliveryId: "d-13" }));
    must(f.executions.get(executionName("acme/shop", 12, NEW))).status = "SUCCEEDED";
    must(f.executions.get(executionName("acme/shop", 13, NEW))).status = "SUCCEEDED";
    const executions = f.deps.executions;
    const blocked = executionName("acme/shop", 13, NEW);
    f.deps.executions = {
      ...executions,
      async status(executionArn) {
        if (executionArn.endsWith(`:${blocked}`)) throw new Error("status down");
        return executions.status(executionArn);
      },
    };
    f.deps.checksWaits = {
      get: async (_repo, number) =>
        number === 12 || number === 13
          ? { headSha: NEW, since: new Date(T1), state: "pending" }
          : undefined,
      byHead: async () => [13, 12],
    };
    await expect(dispatch(f.deps, status)).rejects.toThrow("status down");
    expect(f.executions.has(executionName("acme/shop", 12, NEW, "d-status"))).toBe(true);
    expect(f.executions.has(executionName("acme/shop", 13, NEW, "d-status"))).toBe(false);
  });

  it("fails when the checks-wait store can't look a commit up", async () => {
    const f = fakeDeps();
    f.deps.checksWaits = { get: async () => undefined };
    await expect(dispatch(f.deps, status)).rejects.toThrow("find a head SHA");
    expect(f.executions.size).toBe(0);
  });
});

describe("installation lifecycle jobs (NIC-1548)", () => {
  const createdJob: InstallationLifecycleJob = {
    kind: "installation",
    action: "created",
    deliveryId: "d-install-1",
    installationId: 5566,
    accountId: 9911,
    login: "New-Tenant",
    accountType: "Organization",
    repositorySelection: "selected",
    repositoriesAdded: [{ id: 101, fullName: "New-Tenant/api", private: true }],
    receivedAt: "2026-11-14T00:01:00.000Z",
    eventAt: T2,
  };

  const repoSyncJob: InstallationLifecycleJob = {
    kind: "installation_repositories",
    action: "added",
    deliveryId: "d-install-2",
    installationId: 5566,
    accountId: 9911,
    login: "New-Tenant",
    accountType: "Organization",
    repositorySelection: "selected",
    repositoriesAdded: [{ id: 102, fullName: "New-Tenant/web", private: false }],
    repositoriesRemoved: [{ id: 101, fullName: "New-Tenant/api", private: true }],
    receivedAt: "2026-11-14T00:02:00.000Z",
  };

  it("parses valid installation jobs and rejects invalid actions or missing fields", () => {
    expect(parseQueuedJob(JSON.stringify(createdJob))).toEqual(createdJob);
    expect(parseQueuedJob(JSON.stringify(repoSyncJob))).toEqual(repoSyncJob);
    expect(() => parseQueuedJob(JSON.stringify({ ...createdJob, action: "added" }))).toThrow(
      /action/,
    );
    expect(() => parseQueuedJob(JSON.stringify({ ...repoSyncJob, action: "created" }))).toThrow(
      /action/,
    );
    expect(() => parseQueuedJob(JSON.stringify({ ...createdJob, installationId: 0 }))).toThrow(
      /installationId/,
    );
  });

  it("dispatches installation lifecycle and repository sync batches and dead-letters malformed jobs", async () => {
    const f = fakeDeps();
    const provisioned: unknown[] = [];
    const lifecycle: unknown[] = [];
    const synced: unknown[] = [];
    let known = false;
    f.deps.installations = {
      async upsertFromInstallation(input) {
        provisioned.push(input);
        known = true;
        return { tenantId: "11111111-1111-4111-8111-111111111111", status: "trial" };
      },
      async updateLifecycleStatus(input) {
        lifecycle.push(input);
        if (!known || input.githubInstallationId !== 5566) return undefined;
        return {
          tenantId: "11111111-1111-4111-8111-111111111111",
          status: input.action === "suspend" ? "suspended" : "deleted",
        };
      },
      async syncRepositories(input) {
        synced.push(input);
        if (!known || input.githubInstallationId !== 5566) return undefined;
        return {
          tenantId: "11111111-1111-4111-8111-111111111111",
          added: input.added?.length ?? 0,
          removed: input.removed?.length ?? 0,
        };
      },
    };

    const unknownSync = await dispatch(f.deps, { ...repoSyncJob, installationId: 9999 });
    expect(unknownSync).toEqual({ action: "ignored", reason: "unknown installation: 9999" });

    const batch = await dispatchBatch(f.deps, [
      {
        messageId: "m-bad",
        body: JSON.stringify({ ...createdJob, action: "added" }),
        attributes: { MessageGroupId: "installation#5566" },
      },
      {
        messageId: "m-created",
        body: JSON.stringify(createdJob),
        attributes: { MessageGroupId: "installation#5566" },
      },
      {
        messageId: "m-repos",
        body: JSON.stringify(repoSyncJob),
        attributes: { MessageGroupId: "installation#5566" },
      },
      {
        messageId: "m-suspend",
        body: JSON.stringify({
          ...createdJob,
          action: "suspend",
          deliveryId: "d-install-3",
        }),
        attributes: { MessageGroupId: "installation#5566" },
      },
    ]);
    expect(batch).toEqual({ batchItemFailures: [] });
    expect(f.deadLettered).toHaveLength(1);
    expect(provisioned).toEqual([
      {
        githubInstallationId: 5566,
        githubAccountId: 9911,
        login: "New-Tenant",
        accountType: "Organization",
        repositories: [{ id: 101, fullName: "New-Tenant/api", private: true }],
      },
    ]);
    expect(synced).toContainEqual({
      githubInstallationId: 5566,
      added: [{ id: 102, fullName: "New-Tenant/web", private: false }],
      removed: [{ id: 101, fullName: "New-Tenant/api", private: true }],
    });
    expect(lifecycle).toContainEqual({ githubInstallationId: 5566, action: "suspend" });
    expect(f.logs).toContainEqual(
      expect.objectContaining({
        message: "dispatched",
        fields: expect.objectContaining({
          kind: "installation",
          action: "provisioned",
          lifecycleAction: "created",
          installationId: 5566,
          login: "New-Tenant",
        }),
      }),
    );
  });

  it("throws / returns batchItemFailure when installations store is missing or throws", async () => {
    const f = fakeDeps();
    await expect(dispatch(f.deps, createdJob)).rejects.toThrow(
      "An installation job needs an installation provisioning store.",
    );
    const failed = await dispatchBatch(f.deps, [
      {
        messageId: "m-1",
        body: JSON.stringify(createdJob),
        attributes: { MessageGroupId: "installation#5566" },
      },
    ]);
    expect(failed).toEqual({ batchItemFailures: [{ itemIdentifier: "m-1" }] });
  });
});

describe("dispatch multi-tenant gating and scoping (NIC-1561)", () => {
  const TENANT_A = "11111111-1111-4111-8111-111111111111";

  it("drops unknown, inactive, and disabled-repo deliveries cleanly with TenantGateDropped EMF metric", async () => {
    const f = fakeDeps();
    f.deps.multiTenant = true;
    f.deps.now = () => new Date("2026-12-11T12:00:00Z");
    f.deps.resolveTenant = async (installationId, repo) => {
      if (installationId === 1001) return { allowed: false, reason: "unknown_installation" };
      if (installationId === 1002) {
        return {
          allowed: false,
          reason: "inactive_tenant",
          tenantId: TENANT_A,
          status: "suspended",
        };
      }
      if (repo === "acme/disabled") {
        return {
          allowed: false,
          reason: "repository_disabled",
          tenantId: TENANT_A,
          status: "trial",
        };
      }
      return { allowed: true, tenantId: TENANT_A, status: "active" };
    };

    const batch = await dispatchBatch(f.deps, [
      {
        messageId: "m-unknown",
        body: JSON.stringify(job({ installationId: 1001, deliveryId: "d-unk" })),
        attributes: { MessageGroupId: "acme/shop#1" },
      },
      {
        messageId: "m-suspended",
        body: JSON.stringify(job({ installationId: 1002, deliveryId: "d-susp" })),
        attributes: { MessageGroupId: "acme/shop#2" },
      },
      {
        messageId: "m-disabled",
        body: JSON.stringify(
          job({ installationId: 1003, repo: "acme/disabled", deliveryId: "d-dis" }),
        ),
        attributes: { MessageGroupId: "acme/disabled#1" },
      },
    ]);

    expect(batch).toEqual({ batchItemFailures: [] });
    expect(f.deadLettered).toEqual([]);
    expect(f.executions.size).toBe(0);
    expect(f.forwarded).toEqual([]);
    expect(f.logs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          message: "tenant gate dropped delivery",
          fields: expect.objectContaining({
            Component: "dispatcher",
            Reason: "unknown_installation",
            TenantGateDropped: 1,
            installationId: 1001,
          }),
        }),
        expect.objectContaining({
          message: "tenant gate dropped delivery",
          fields: expect.objectContaining({
            Component: "dispatcher",
            Reason: "inactive_tenant",
            TenantGateDropped: 1,
            installationId: 1002,
            tenantId: TENANT_A,
            tenantStatus: "suspended",
          }),
        }),
        expect.objectContaining({
          message: "tenant gate dropped delivery",
          fields: expect.objectContaining({
            Component: "dispatcher",
            Reason: "repository_disabled",
            TenantGateDropped: 1,
            installationId: 1003,
            repo: "acme/disabled",
            tenantId: TENANT_A,
          }),
        }),
      ]),
    );
  });

  it("gives the gate GitHub's ID and time, and goes on under the stored name (NIC-2501)", async () => {
    const f = fakeDeps();
    const asked: unknown[] = [];
    f.deps.multiTenant = true;
    f.deps.resolveTenant = async (...args) => {
      asked.push(args);
      return { allowed: true, tenantId: TENANT_A, status: "active", repo: "acme/new" };
    };
    const late = job({ repo: "acme/old", githubRepoId: 71 });
    await dispatchBatch(f.deps, [{ messageId: "m-late", body: JSON.stringify(late) }]);
    expect(asked).toEqual([
      [late.installationId, "acme/old", { githubRepoId: 71, eventAt: new Date(late.eventAt) }],
    ]);
    expect([...f.executions.keys()]).toEqual([expect.stringMatching(/^acme_new-/)]);
  });

  it("scopes stores per tenant and threads tenantId into WorkflowInput, statusJob, and conversation", async () => {
    const f = fakeDeps();
    const scopedCalls: string[] = [];
    const tenantWaitsCalls: string[] = [];
    f.deps.multiTenant = true;
    f.deps.resolveTenant = async () => ({
      allowed: true,
      tenantId: TENANT_A,
      status: "trial",
    });
    f.deps.storeForTenant = (tenantId) => {
      scopedCalls.push(tenantId);
      return f.deps.store;
    };
    f.deps.checksWaitsForTenant = (tenantId) => {
      tenantWaitsCalls.push(tenantId);
      return {
        get: async (_repo, number) =>
          number === 12 ? { headSha: NEW, since: new Date(T1), state: "pending" } : undefined,
        byHead: async () => [12],
      };
    };

    await dispatch(f.deps, job({ installationId: 2001 }));
    expect(scopedCalls).toEqual([TENANT_A]);
    expect([...f.executions.values()][0]?.input).toMatchObject({ tenantId: TENANT_A });
    must(f.executions.get(nameOf(NEW))).status = "SUCCEEDED";

    const forwardedJobs: unknown[] = [];
    f.deps.conversation = {
      send: async (forwardedJob) => {
        forwardedJobs.push(forwardedJob);
      },
    };
    await dispatch(f.deps, job({ kind: "comment", commentId: 9, installationId: 2001 }));
    expect(forwardedJobs[0]).toMatchObject({
      kind: "comment",
      tenantId: TENANT_A,
    });

    await dispatch(f.deps, {
      kind: "commit_status",
      deliveryId: "d-status",
      installationId: 2001,
      repo: "acme/shop",
      sha: NEW,
      receivedAt: T3,
    });
    expect(tenantWaitsCalls).toEqual([TENANT_A, TENANT_A, TENANT_A]);
    expect([...f.executions.values()][1]?.input).toMatchObject({
      kind: "pr_checks",
      prNumber: 12,
      tenantId: TENANT_A,
    });
  });
});
