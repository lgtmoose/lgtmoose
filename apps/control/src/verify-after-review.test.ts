import { parseVerifyRunsBlock, type VerifyRunsPolicy } from "@lgtmoose/config";
import { memoryLearningStore } from "@lgtmoose/learnings";
import { recordAttempt, runKeys } from "@lgtmoose/pipeline";
import { GitHubError } from "@lgtmoose/poster";
import { describe, expect, it } from "vitest";
import type { ConversationDeps, ConversationGitHub, ReviewOutcome } from "./conversation.js";
import { conversationBatch } from "./conversation-lambda.js";
import { dispatch, parseQueuedJob, type DispatchDeps } from "./dispatch.js";
import type { WorkflowJob } from "./job.js";
import { prepare } from "./prepare.js";
import { runCommand } from "./run.js";
import {
  commit,
  EXECUTION,
  finding,
  git,
  harness,
  JOB,
  output,
  setBaseSha,
  setHeadSha,
  SETTINGS,
  TOTAL,
  useRepository,
  WALKTHROUGH_OFF,
  work,
} from "./testing/workflow-harness.js";
import { handleVerifyAfterReview, notCleanReason } from "./verify-after-review.js";
import {
  conversationGroupId,
  queueVerifyAfterReview,
  type VerifyAfterReviewJob,
} from "./verify-after-review-job.js";
import { AUTOMATIC_READ_FAILED } from "./verify-auto.js";
import type { VerifyRunRecord } from "./verify-run.js";

/** A clean review's verify run that nobody asked for (NIC-1987), from post to the Lambda. */

const yaml = (trigger?: string) =>
  [
    "verify:",
    "  image: node24",
    "  start: [pnpm dev]",
    "  ready: { port: 3000 }",
    "  environment: staging",
    "  branches: [main, release]",
    ...(trigger === undefined ? [] : [`  trigger: ${trigger}`]),
    "",
  ].join("\n");
const block = (trigger?: string) => parseVerifyRunsBlock(yaml(trigger));

describe("the post step: what a finished review queues", () => {
  useRepository();

  const COMMAND = { command: "post" as const, taskToken: "p" };

  interface Options {
    findings?: ReturnType<typeof finding>[];
    allowed?: boolean;
    shadow?: boolean;
    outcome?: "reviewed" | "fell_back";
    send?: () => Promise<void>;
  }

  /** The base branch's `.lgtmoose.yaml`, with the pull request's change on top of it. */
  async function branches(trigger?: string, head: Record<string, string> = {}) {
    await git(work, "checkout", "--quiet", "main");
    setBaseSha(await commit({ ".lgtmoose.yaml": `${WALKTHROUGH_OFF}${yaml(trigger)}` }, "verify"));
    await git(work, "checkout", "--quiet", "-B", "feature");
    setHeadSha(
      await commit({ "src/total.ts": TOTAL.replace("sum = 0", "sum = 0.5"), ...head }, "head"),
    );
  }

  /** A review prepared, its one batch reviewed, and posted. */
  async function reviewed(options: Options = {}, h = harness(), job: WorkflowJob = JOB) {
    // A new execution each time, as the dispatcher starts.
    const executionArn = `${EXECUTION}-${h.runs.runs.size}`;
    h.deps.shadow = options.shadow ?? false;
    const sent: VerifyAfterReviewJob[] = [];
    /** What had happened when the job was sent. */
    const at: { reported: number; status: unknown }[] = [];
    if (options.allowed !== false) {
      h.deps.verifyAfterReviewQueue = {
        send: async (message) => {
          at.push({
            reported: h.tokens.succeeded.length,
            status: h.runs.runs.get(message.reviewRunId)?.status,
          });
          await options.send?.();
          sent.push(message);
        },
      };
    }
    const { runId } = await prepare(h.deps, job, executionArn, SETTINGS);
    await recordAttempt(
      async (key, body) => void h.objects.set(key, body),
      runId,
      0,
      {
        position: 1,
        credential: { kind: "provider", providerId: "bedrock" },
        outcome: options.outcome ?? "reviewed",
        reason: "reviewed",
      },
      new Date(),
      () => undefined,
    );
    h.objects.set(
      runKeys(runId).batchOutput(0),
      JSON.stringify(output({ findings: options.findings ?? [] })),
    );
    const before = h.tokens.succeeded.length;
    await runCommand(h.deps, { ...COMMAND, executionArn, runId }, { ...SETTINGS, shadow: false });
    return { h, runId, sent, at, before };
  }

  it("asks once the review is recorded and its step reported, naming only the run", async () => {
    await branches("after_review");
    const r = await reviewed();
    expect(r.sent).toEqual([
      {
        kind: "verify_after_review",
        deliveryId: `verify-after-${r.runId}`,
        reviewRunId: r.runId,
        installationId: JOB.installationId,
        repo: JOB.repo,
        prNumber: JOB.prNumber,
        receivedAt: expect.any(String),
      },
    ]);
    expect(r.at).toEqual([{ reported: r.before + 1, status: "succeeded" }]);
    // And the dispatcher takes it as it was sent.
    expect(parseQueuedJob(JSON.stringify(r.sent[0]))).toEqual(r.sent[0]);
  });

  it.each<[string, Options]>([
    ["the deployment doesn't allow it", { allowed: false }],
    ["a blocking finding is open", { findings: [finding()] }],
    ["no batch reviewed anything", { outcome: "fell_back" }],
    ["the review is in shadow mode", { shadow: true }],
  ])("asks for nothing when %s", async (_, options) => {
    await branches("after_review");
    const r = await reviewed(options);
    expect(r.h.tokens.failed).toEqual([]);
    expect(r.h.runs.runs.get(r.runId)?.status).toBe("succeeded");
    expect(r.at).toEqual([]);
  });

  it.each([undefined, "command"])(
    "asks for nothing with trigger %s at the base, whatever the pull request's own copy says",
    async (trigger) => {
      await branches(trigger, { ".lgtmoose.yaml": `${WALKTHROUGH_OFF}${yaml("after_review")}` });
      const r = await reviewed();
      expect(r.h.runs.runs.get(r.runId)?.status).toBe("succeeded");
      expect(r.at).toEqual([]);
    },
  );

  it("asks for nothing after a run that only decides again, as a verify run's does: no loop", async () => {
    await branches("after_review");
    const h = harness();
    const first = await reviewed({}, h);
    expect(first.sent).toHaveLength(1);
    const again = await reviewed({}, h, {
      ...JOB,
      requested: "review",
      actor: "dev",
      claimsOnly: true,
      verifySettled: true,
    });
    expect(again.runId).not.toBe(first.runId);
    expect(h.runs.runs.get(again.runId)?.status).toBe("succeeded");
    expect(again.sent).toEqual([]);
  });

  it("asks again for the next head's clean review", async () => {
    await branches("after_review");
    const h = harness();
    const first = await reviewed({}, h);
    setHeadSha(await commit({ "src/total.ts": TOTAL.replace("sum = 0", "sum = 0.25") }, "next"));
    const next = await reviewed({}, h);
    expect(next.sent).toMatchObject([{ reviewRunId: next.runId }]);
    expect(next.runId).not.toBe(first.runId);
  });

  it("leaves the review as it is when the job can't be queued", async () => {
    await branches("after_review");
    const r = await reviewed({
      send: async () => {
        throw new Error("SQS is down");
      },
    });
    expect(r.at).toHaveLength(1);
    expect(r.sent).toEqual([]);
    expect(r.h.tokens.failed).toEqual([]);
    expect(r.h.tokens.succeeded).toHaveLength(r.before + 1);
    expect(r.h.runs.runs.get(r.runId)?.status).toBe("succeeded");
    expect(r.h.logFields).toContainEqual({
      message: "automatic verify run not asked",
      runId: r.runId,
      error: "SQS is down",
    });
  });
});

const HEAD = "c".repeat(40);
const TIPS: Record<string, string> = { main: "d".repeat(40), release: "e".repeat(40) };
const RUN = "0b6f6d8e-3c1a-4c3e-9a51-6f1f0e0c2a11";
const MESSAGE: VerifyAfterReviewJob = {
  kind: "verify_after_review",
  deliveryId: `verify-after-${RUN}`,
  reviewRunId: RUN,
  installationId: 7,
  repo: "acme/web",
  prNumber: 12,
  receivedAt: "2026-12-30T00:00:00.000Z",
};
const CLEAN: ReviewOutcome = {
  repo: "acme/web",
  prNumber: 12,
  installationId: 7,
  headSha: HEAD,
  status: "succeeded",
  reviewsCode: true,
  shadow: false,
  complete: true,
  decision: "approve",
  blocking: 0,
  holds: [],
};
const POLICY: VerifyRunsPolicy = {
  repos: ["acme/web"],
  hosts: [],
  images: ["node24"],
  allowAfterReview: true,
};

interface World {
  policy?: VerifyRunsPolicy;
  shadow?: boolean;
  review?: Partial<ReviewOutcome> | null;
  baseRef?: string;
  /** `verify.trigger` at each branch's tip; `after_review` by default. */
  triggers?: Record<string, string | undefined>;
  pull?: object;
  activity?: () => Promise<Awaited<ReturnType<NonNullable<ConversationGitHub["latestActivity"]>>>>;
  ran?: string[];
  start?: () => Promise<void>;
}

/** The conversation Lambda's side: the database, GitHub and the verify workflow. */
function world(options: World = {}) {
  const recorded: VerifyRunRecord[] = [];
  const started: unknown[] = [];
  const logs: { message: string; fields?: Record<string, unknown> }[] = [];
  const calls: string[] = [];
  const comments: unknown[] = [];
  const github = {
    pull: async (repo: string, number: number) => {
      calls.push(`pull ${repo}#${number}`);
      return {
        headSha: HEAD,
        headRef: "feature",
        headRepo: "acme/web",
        baseRef: options.baseRef ?? "main",
        defaultBranch: "main",
        author: "dev",
        authorAccountType: "User",
        open: true,
        draft: false,
        ...options.pull,
      };
    },
    branchTip: async (_repo: string, branch: string) => TIPS[branch]!,
    verifyRunsBlockAt: async (_repo: string, sha: string) => {
      const branch = Object.keys(TIPS).find((name) => TIPS[name] === sha)!;
      return block(
        options.triggers && branch in options.triggers ? options.triggers[branch] : "after_review",
      );
    },
    permission: async () => "write" as const,
    latestActivity: async (_repo: string, branch: string) => {
      calls.push(`activity ${branch}`);
      return options.activity === undefined
        ? {
            ref: "refs/heads/feature",
            type: "push",
            after: HEAD,
            actor: { login: "dev", type: "User" },
          }
        : options.activity();
    },
    files: async () => [{ path: "src/app.ts" }],
    reply: async (...args: unknown[]) => void comments.push(args),
  };
  const deps = {
    github: async (installationId: number) => {
      calls.push(`installation ${installationId}`);
      return github as unknown as ConversationGitHub;
    },
    store: {
      reviewOutcome: async (id: string) =>
        id === RUN && options.review !== null ? { ...CLEAN, ...options.review } : undefined,
      verifiedApps: async () => new Set(options.ran ?? []),
      recordVerifyRun: async (run: VerifyRunRecord) => {
        recorded.push(run);
        return "11111111-2222-4333-8444-555555555555";
      },
    },
    learnings: memoryLearningStore(),
    shadow: options.shadow ?? false,
    verifyRuns: options.policy ?? POLICY,
    startVerifyRun: async (run: unknown) => {
      await options.start?.();
      started.push(run);
    },
    log: (message: string, fields?: Record<string, unknown>) =>
      logs.push({ message, ...(fields === undefined ? {} : { fields }) }),
  } as unknown as ConversationDeps;
  return { deps, recorded, started, logs, calls, comments };
}

const NOTHING = (reason: string) => ({ action: "verify_after_review", started: false, reason });

describe("handleVerifyAfterReview: the run read again from the database", () => {
  it("records and starts one run for the reviewed head, and says nothing on the pull request", async () => {
    const w = world();
    expect(await handleVerifyAfterReview(w.deps, MESSAGE)).toEqual({
      action: "verify_after_review",
      started: true,
    });
    expect(w.recorded).toEqual([
      expect.objectContaining({
        repo: "acme/web",
        prNumber: 12,
        headSha: HEAD,
        requestKey: `auto-${HEAD}`,
        status: "queued",
      }),
    ]);
    expect(w.started).toEqual([
      { verifyRunId: "11111111-2222-4333-8444-555555555555", installationId: 7 },
    ]);
    expect(w.comments).toEqual([]);
  });

  it("goes by the database's pull request and installation, whatever the message says", async () => {
    const w = world();
    const forged = { ...MESSAGE, repo: "acme/other", prNumber: 99, installationId: 1 };
    await handleVerifyAfterReview(w.deps, forged);
    expect(w.calls).toContain("installation 7");
    expect(w.calls).toContain("pull acme/web#12");
    expect(w.recorded.map(({ repo, prNumber }) => `${repo}#${prNumber}`)).toEqual(["acme/web#12"]);
  });

  it.each<[string, World]>([
    ["no such review run", { review: null }],
    ["the review didn't succeed", { review: { status: "running" } }],
    ["the run reviewed no code", { review: { reviewsCode: false } }],
    ["shadow mode", { review: { shadow: true } }],
    ["shadow mode", { shadow: true }],
    ["the review is incomplete", { review: { complete: false } }],
    ["not a clean review", { review: { decision: "request_changes" } }],
    ["not a clean review", { review: { decision: "skipped" } }],
    ["blocking findings are open", { review: { blocking: 1 } }],
    ["a prompt injection was flagged", { review: { holds: ["prompt_injection"] } }],
    [
      "not allowed by the deployment",
      { policy: { repos: ["acme/web"], hosts: [], images: ["node24"] } },
    ],
  ])("starts nothing, and asks GitHub nothing: %s", async (reason, options) => {
    const w = world(options);
    expect(await handleVerifyAfterReview(w.deps, MESSAGE)).toEqual(NOTHING(reason));
    expect(w.calls).toEqual([]);
    expect(w.recorded).toEqual([]);
  });

  it("counts an unknown number of blocking findings as not clean", () => {
    const unknown = { ...CLEAN };
    delete unknown.blocking;
    expect(notCleanReason(unknown)).toBe("blocking findings are open");
  });

  it("counts a review that waits for a person's approval as clean", () => {
    const held = { ...CLEAN, decision: "comment", holds: ["human_approval_required"] };
    expect(notCleanReason(held)).toBeUndefined();
  });

  it.each<[string, World]>([
    ["the base branch says nothing", { triggers: { main: undefined } }],
    ["the base branch says command", { triggers: { main: "command" } }],
    ["only the default branch says so", { baseRef: "release", triggers: { release: "command" } }],
    ["the default branch doesn't", { baseRef: "release", triggers: { main: undefined } }],
  ])("starts nothing when %s, before it reads who pushed", async (_, options) => {
    const w = world(options);
    expect(await handleVerifyAfterReview(w.deps, MESSAGE)).toEqual(NOTHING("trigger"));
    expect(w.recorded).toEqual([]);
    expect(w.calls.filter((call) => call.startsWith("activity"))).toEqual([]);
  });

  it("starts one when both the base and the default branch say so", async () => {
    const w = world({ baseRef: "release" });
    expect(await handleVerifyAfterReview(w.deps, MESSAGE)).toMatchObject({ started: true });
  });

  it.each<[string, World]>([
    ["head_moved", { pull: { headSha: "a".repeat(40) } }],
    ["not_same_repository", { pull: { headRepo: "evil/web" } }],
    ["author_not_a_person", { pull: { authorAccountType: "Bot" } }],
    // GitHub gave no type: not taken for a person's.
    ["author_not_a_person", { pull: { authorAccountType: undefined } }],
    ["pusher_no_entry", { pull: { headRef: undefined } }],
    ["pusher_no_entry", { activity: async () => undefined }],
  ])("starts nothing for a head that doesn't qualify: %s", async (reason, options) => {
    const w = world(options);
    expect(await handleVerifyAfterReview(w.deps, MESSAGE)).toEqual(NOTHING(reason));
    expect(w.recorded).toEqual([]);
  });

  it("logs the status GitHub refused the branch's activity with", async () => {
    const w = world({
      activity: async () => {
        throw new GitHubError(
          403,
          "Resource not accessible by integration",
          "GET",
          "/repos/acme/web/activity",
        );
      },
    });
    expect(await handleVerifyAfterReview(w.deps, MESSAGE)).toEqual(NOTHING("pusher_unread"));
    expect(w.logs).toContainEqual({
      message: AUTOMATIC_READ_FAILED,
      fields: expect.objectContaining({
        reason: "pusher_unread",
        status: 403,
        repo: "acme/web",
        prNumber: 12,
        headSha: HEAD,
      }),
    });
  });

  it("skips an app that already has a run at the head", async () => {
    const w = world({ ran: [""] });
    expect(await handleVerifyAfterReview(w.deps, MESSAGE)).toEqual(
      NOTHING("Each app already has a verify run at this commit."),
    );
    expect(w.recorded).toEqual([]);
  });
});

describe("the job on its way", () => {
  const batch = (w: ReturnType<typeof world>, body: unknown) =>
    conversationBatch(w.deps, [
      {
        messageId: "m1",
        body: JSON.stringify(body),
        attributes: { MessageGroupId: conversationGroupId(MESSAGE) },
      },
    ]);

  it("is forwarded by the dispatcher, which starts nothing itself", async () => {
    const sent: unknown[] = [];
    const deps = {
      conversation: { send: async (job: unknown) => void sent.push(job) },
      log: () => undefined,
    } as unknown as DispatchDeps;
    expect(await dispatch(deps, MESSAGE)).toEqual({ action: "forwarded" });
    expect(sent).toEqual([MESSAGE]);
  });

  it("is handled by the conversation Lambda, which logs what came of it", async () => {
    const w = world({ review: { blocking: 2 } });
    expect(await batch(w, MESSAGE)).toEqual({ batchItemFailures: [] });
    expect(w.logs).toContainEqual({
      message: "conversation",
      fields: expect.objectContaining({
        kind: "verify_after_review",
        started: false,
        reason: "blocking findings are open",
      }),
    });
  });

  it("is tried again when the workflow can't be started", async () => {
    const w = world({
      start: async () => {
        throw new Error("StartExecution throttled");
      },
    });
    expect(await batch(w, MESSAGE)).toEqual({ batchItemFailures: [{ itemIdentifier: "m1" }] });
  });

  it("has a message group of its own, so a failed one never holds up the pull request", () => {
    const comment = { kind: "comment" as const, repo: MESSAGE.repo, prNumber: MESSAGE.prNumber };
    expect(conversationGroupId(comment)).toBe("acme/web#12");
    expect(conversationGroupId(MESSAGE)).toBe("acme/web#12:verify");
  });

  it.each([
    { ...MESSAGE, reviewRunId: "not-a-run" },
    { ...MESSAGE, reviewRunId: undefined },
    // Nothing it could ask for beyond the run it names.
    { ...MESSAGE, headSha: HEAD },
    { ...MESSAGE, trigger: "after_review" },
  ])("isn't read with another shape: %j", (body) => {
    expect(() => parseQueuedJob(JSON.stringify(body))).toThrow("isn't a review job");
  });

  it("never throws when it can't be queued", async () => {
    const logs: string[] = [];
    await queueVerifyAfterReview(
      {
        queue: {
          send: async () => {
            throw new Error("down");
          },
        },
        log: (message) => logs.push(message),
      },
      RUN,
      MESSAGE,
    );
    expect(logs).toEqual(["automatic verify run not asked"]);
  });
});
