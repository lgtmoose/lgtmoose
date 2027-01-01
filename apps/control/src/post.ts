import { randomUUID } from "node:crypto";
import {
  DEFAULT_COOLDOWN_MS,
  isCooldownReason,
  LEGACY_PERSONAL_PROVIDER_ID,
  payerOf,
  FURTHER_PERSON_ACCOUNTS,
  personChainCooldownKey,
  statusLabels,
  verifyRunsAfterReview,
} from "@lgtmoose/config";
import type { ReviewedClean } from "./verify-after-review-job.js";
import {
  isMoneyOrSecurity,
  plainLine,
  SEVERITIES,
  type Finding,
  type FindingBlocker,
  type FindingPlace,
  type ReviewDecision,
  type ReviewEvent,
  type SettledCheck,
  type Severity,
  type Verdict,
} from "@lgtmoose/core";
import { DEFAULT_TENANT_ID } from "@lgtmoose/db";
import { computeTimeToFirstReviewMs, emitOnboardingFunnelEvent } from "./onboarding-telemetry.js";
import {
  changedPaths,
  diffCommits,
  pathsOf,
  pool,
  rawDiff,
  trackLines,
  type ChangedPath,
  type LineRef,
  type RawDiff,
  type Repo,
} from "@lgtmoose/git";
import {
  categoriesOf,
  AUTHOR_CREDENTIALS_ERROR,
  STATED_PLAN_LIMIT_COOLDOWN_MS,
  finishReview,
  headKeys,
  otherReviewerFindings,
  outputAttempt,
  paidByPerson,
  readAttempts,
  replacedAttempts,
  runKeys,
  waitedOnAuthor,
  wantsFallback,
  type BatchAttempt,
  type BatchOutcome,
  type EarlierFinding,
  type PreparedReview,
  type PullTarget,
  type ReviewReport,
} from "@lgtmoose/pipeline";
import {
  DismissalError,
  GitHubError,
  annotationsFor,
  buildReview,
  type MarkedReview,
  type PullRef,
} from "@lgtmoose/poster";
import {
  clip,
  moreReasonsText,
  openFindingsText,
  syncStatusLabel,
  type ProviderUsage,
  type RoleBatches,
} from "@lgtmoose/summary";
import { z } from "zod";
import {
  UNCHECKED_CREDENTIALS_NOTICE,
  WAITING_ON_AUTHOR_TITLE,
  noteCredentialsAdded,
} from "./access-gate.js";
import { brokerCooldown, limitedUntil, storedSince } from "./credentials.js";
import { TASK_MISSING } from "./ecs.js";
import { answerExplanations } from "./explain.js";
import {
  SPEND_CAP_TITLE,
  alertCaps,
  authorOnlyBatches,
  attemptSpend,
  batchUsage,
  pricedUsage,
  NEVER_STARTED,
  settledCost,
  spendAlerts,
  type BatchUsage,
  type DispatchedBatch,
} from "./spend.js";
import {
  confirmFixes,
  replyWritesSchema,
  settleReplies,
  writeReplies,
  type FixCandidate,
  type ReplyWrites,
  type SettleDeps,
} from "./judged-replies.js";
import { learningIdsFor } from "./outcome-learning.js";
import { readJudgement, readOutcome, readWalkthrough } from "./outcomes.js";
import {
  isOutsideDiff,
  readVerdicts,
  recheckBlockers,
  recheckOutcome,
  recheckReasons,
  recheckReply,
  recheckWritesSchema,
  verdictCounts,
  type RecheckWrites,
} from "./recheck.js";
import { JUDGE_REPLY_MARKER } from "./replies.js";
import {
  CHECK_SPEND_CAP_NOTE,
  lastDecisionStands,
  namedCheckReview,
  recordNamedCheckDecision,
} from "./named-checks.js";
import { ticketGapCount, ticketReview } from "./tickets.js";
import { verifyPlanFor, verifyPlanReply } from "./verify-plan.js";
import type { ControlDeps, FindingRecord, RunRecord } from "./ports.js";
import { endCheckRun, type CheckRunEnd, type PostedResult } from "./check-run-lifecycle.js";
import {
  commandHandle,
  readManifest,
  type RunManifest,
  type VerifyPlanSkipped,
} from "./prepare.js";
import { underName } from "./job.js";
import { applyVerification } from "./verify.js";
import {
  authorMayDeclineBlocking,
  readerDeclineSource,
  type AuthorDecline,
} from "./author-decline.js";
import { authorDeclineDetail, resolutionHeld, type Permission } from "./thread-policy.js";
import { runBlockers, withRecheckReasons, type RunBlocker } from "./finding-blockers.js";
import { GraphQlError } from "./threads.js";
import { assignReviewUnits } from "./review-units.js";
import { fullReviewOfDiff, sameDiff } from "./base-change.js";
import { fullBeforeApprovalOf, largeLinesOf } from "./large-pr.js";
import { readSinceNotice, shownWhole, stillCounts, type ReadSinceFull } from "./read-since-full.js";
import { stillFinishes } from "./rest-of-review.js";
import {
  approvalStands,
  configSha256,
  fullReviewRequired,
  fullReviewQueued,
  isLargePr,
} from "./full-before-approval.js";
import { emitRunTimingMetrics } from "./scheduler-metrics.js";
import { relinkFindings } from "./relink.js";

/** The App's slug, for the `remember` offer; none when it can't be read (no offer then). */
async function slugOf(github: { slug?: () => Promise<string> }): Promise<{ slug?: string }> {
  try {
    const slug = await github.slug?.();
    return slug === undefined ? {} : { slug };
  } catch {
    return {};
  }
}

/**
 * Links the PR's open and outdated findings saved without their review comment's ID (before
 * NIC-1814) to that comment (`relinkFindings`, NIC-1815), before anything goes by the IDs: thread
 * sync, replies, closing threads. A failed read or write leaves them as they were.
 */
async function relinkOwnFindings(
  deps: ControlDeps,
  github: Awaited<ReturnType<ControlDeps["github"]>>,
  target: PullTarget,
  pullRequestId: string,
  runId: string,
): Promise<void> {
  const { findings } = deps;
  const { reviewComments } = github;
  if (findings.unlinkedFindings === undefined || findings.linkComments === undefined) return;
  if (reviewComments === undefined) return;
  try {
    const linked = await relinkFindings({
      unlinked: async () => (await findings.unlinkedFindings?.(pullRequestId)) ?? [],
      comments: () => reviewComments(target),
      bot: async () => (github.slug === undefined ? undefined : `${await github.slug()}[bot]`),
      link: async (links, tried) => (await findings.linkComments?.(links, tried)) ?? 0,
    });
    if (linked > 0) deps.log("findings linked to their review comments", { runId, linked });
  } catch (error) {
    deps.log("findings not linked to their review comments", {
      runId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * What the run's judged replies teach (NIC-1081), once they're written: rejected findings may
 * make a learning of a repeated pattern, and fixed ones reinforce the learnings in their
 * prompts. Logged on failure, never thrown: the post is done either way.
 */
async function learnFromOutcomes(
  deps: ControlDeps,
  installationId: number,
  repo: string,
  writes: Pick<ReplyWrites, "fixed" | "rejected">,
): Promise<void> {
  const { outcomes } = deps;
  if (outcomes === undefined) return;
  try {
    if ((writes.fixed ?? []).length > 0) await outcomes.fixed(writes.fixed ?? []);
    if ((writes.rejected ?? []).length > 0) {
      await outcomes.rejected(installationId, repo, writes.rejected ?? []);
    }
  } catch (error) {
    deps.log("outcomes not learned from", {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/** Why a run for `verify-plan` (NIC-1284) ran no planner, by `RunManifest.verifyPlanSkipped`. */
const PLAN_SKIPPED: Record<VerifyPlanSkipped | "unknown", string> = {
  spend_cap: "a spend cap was reached",
  author_budget: "the author's model credentials had no room left for the planner this run",
  unknown: "the planner wasn't run this time",
};

/**
 * The post step of a conversation-only run (`RunManifest.conversationOnly`, NIC-1077): a run for
 * replies or `explain` while the PR's code waits for a review trigger, or for `verify-plan`
 * (NIC-1284). It writes what the reply judge and the explainer came to, and a `verify-plan`
 * run's plan, and nothing else: no review, check run (the prepare step
 * posted "Waiting for a trigger"), summary or label. A fix the judge saw isn't closed, since no
 * review of this run read its file: it gets the "wasn't reviewed again" reply. The run ends
 * superseded, so the PR's last reviewed head stays put and its new commits stay unreviewed.
 * Attempts take turns on the run's claim and pick up from its saved progress, like `post`.
 */
async function postConversation(
  deps: ControlDeps,
  runId: string,
  run: RunRecord,
  manifest: RunManifest,
  options: {
    attempt: PostAttempt;
    taskStatus: (taskArn: string) => Promise<string>;
    stopped: boolean;
  },
): Promise<PostOutput> {
  const keys = runKeys(runId);
  const { target, pr } = manifest.review;
  const github = await deps.github(manifest.installationId);
  await relinkOwnFindings(deps, github, target, run.pullRequestId, runId);
  const permission = memo(async (login: string) =>
    github.permission === undefined ? "none" : github.permission(target, login),
  );
  let threads: Awaited<ReturnType<typeof github.threads.reviewThreads>> = [];
  try {
    threads = await github.threads.reviewThreads(target);
  } catch (error) {
    // Unread, a fixed finding's thread isn't resolved; it isn't closed here anyway.
    deps.log("review threads unread", {
      runId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
  const replied = await settleRunReplies(deps, runId, manifest, {
    prAuthor: pr.author,
    authorDecline: liveAuthorDecline(deps, github.reader, target, pr.author),
    permission,
    threadId: (firstCommentId) =>
      threads.find((thread) => thread.firstCommentId === firstCommentId)?.id,
    pullRequestId: run.pullRequestId,
    stopped: options.stopped,
    ...(await slugOf(github)),
  });
  let replyWrites: ReplyWrites | undefined;
  if (replied !== undefined) {
    if (!replied.saved && replied.fixes.length > 0) {
      // Nothing reviewed in this run: each claimed fix stays open, with one reply saying why.
      await confirmFixes(
        replied.fixes,
        { reraised: [], reviewedNow: [] },
        replied.writes,
        replied.close,
      );
    }
    replyWrites = replied.saved
      ? replied.writes
      : await saveReplyWrites(deps, runId, replied.writes);
  }

  const claim = await holdClaim(deps, options, keys.reviewClaim, runId);
  const saved = await deps.store.getTagged(keys.posted);
  const progress = readProgress(saved?.text);
  const resolveRefused = refusalLogger(deps, runId, progress);
  let progressEtag = saved?.etag;
  const save = async () => {
    progress.attempt = options.attempt.id;
    progress.writes = (progress.writes ?? 0) + 1;
    const body = JSON.stringify(progress);
    const etag =
      progressEtag === undefined
        ? await deps.store.createText(keys.posted, body)
        : await deps.store.replaceText(keys.posted, body, progressEtag);
    if (etag === undefined)
      throw new Error("Another attempt saved this post's progress meanwhile.");
    progressEtag = etag;
  };
  const writer = github.conversation;
  const { replies } = deps;
  if (replyWrites !== undefined && !progress.replies) {
    const recordReply = deps.findings.recordReply?.bind(deps.findings);
    if (writer !== undefined && replies !== undefined && recordReply !== undefined) {
      const propose = deps.proposeLearning;
      const written = await writeReplies(replyWrites, {
        reply: (root, body) => writer.reply(target, root, body),
        resolveThread: (id) => writer.resolveThread(id),
        threadResolved: (id) => threads.some((thread) => thread.id === id && thread.resolved),
        resolveRefused,
        recordReply: (id, type, commentId) => recordReply(id, type, commentId, pr.headSha),
        ...(propose === undefined
          ? {}
          : {
              proposeLearning: (write) =>
                propose(manifest.installationId, {
                  text: write.learning ?? "",
                  repo: `${target.owner}/${target.repo}`,
                  prNumber: target.number,
                  commentId: write.commentId,
                  author: write.author,
                }),
            }),
        replies,
        runId,
        log: (message, fields) => deps.log(message, fields),
      });
      deps.log("replies written", { runId, closed: replyWrites.closed, replied: written.replied });
      await learnFromOutcomes(
        deps,
        manifest.installationId,
        `${target.owner}/${target.repo}`,
        written.outcomes,
      );
    }
    progress.replies = true;
    await save();
  }
  const explained = manifest.explanations ?? [];
  if (explained.length > 0 && !progress.explanations) {
    if (writer !== undefined && replies !== undefined) {
      const answered = await answerExplanations(
        explained,
        {
          runId,
          repo: `${target.owner}/${target.repo}`,
          prNumber: target.number,
          headSha: pr.headSha,
          stopped: options.stopped,
        },
        {
          store: deps.store,
          reply: (root, body) => writer.reply(target, root, body),
          comment: (body) => writer.comment(target, body),
          replies,
          log: (message, fields) => deps.log(message, fields),
        },
      );
      deps.log("explains answered", { runId, count: explained.length, answered });
    }
    progress.explanations = true;
    await save();
  }
  // `verify-plan` (NIC-1284): the head's plan, kept for later runs at this head if this run made
  // it, posted as a comment on the PR. Nothing else reads it: no decision, summary or check run.
  if (manifest.requested === "verify_plan" && !progress.verifyPlan) {
    if (writer !== undefined) {
      const plan =
        manifest.verifyPlan === undefined
          ? undefined
          : await verifyPlanFor(deps.store, runId, manifest.review, manifest.verifyPlan);
      // No planner batch: why, as prepare recorded it, when it did.
      const reply = verifyPlanReply(
        pr.headSha,
        plan,
        manifest.review.config.verify_plan?.enabled === true,
        manifest.verifyPlan === undefined
          ? PLAN_SKIPPED[manifest.verifyPlanSkipped ?? "unknown"]
          : undefined,
      );
      await writer.comment(target, `${reply}\n\n${JUDGE_REPLY_MARKER}`);
      deps.log("verification plan posted", {
        runId,
        planned: plan !== undefined,
        reused: manifest.verifyPlan?.plan !== undefined,
      });
    }
    progress.verifyPlan = true;
    await save();
  }
  await deps.runs.supersedeRun(runId);
  await deps.store.deleteIfMatch(keys.reviewClaim, claim.etag).catch((release: unknown) => {
    deps.log("releasing a claim failed", {
      runId,
      key: keys.reviewClaim,
      error: release instanceof Error ? release.message : String(release),
    });
  });
  deps.log("conversation only: posted replies, no review", { runId });
  return { runId, posted: false, event: "COMMENT", complete: true, findings: 0, reviewed: false };
}

/** What the post step did, for the log and the state machine. */
export interface PostOutput {
  runId: string;
  /**
   * False when the run stopped counting before it posted: its execution was stopped, the PR's
   * head moved on or the PR closed. No review, check run, summary or label was posted then, and
   * nothing recorded; only the replies it settled were answered.
   */
  posted: boolean;
  /**
   * Why `posted` is false, for a run that no longer counts (NIC-1755): the PR's head moved on
   * (`head_moved`), its base changed the diff under a run that only decides again
   * (`base_changed`), or the run stopped counting on the PR's head: its execution was stopped or
   * the PR closed (`stopped`). Left out for a run that only answered.
   */
  stale?: "head_moved" | "base_changed" | "stopped";
  /**
   * The marker of another run's review that already covers this head, when this run posted
   * nothing because of it. Then it wrote nothing to the PR, and left the PR's record alone.
   */
  coveredBy?: string;
  event: ReviewEvent;
  complete: boolean;
  /** New findings this run posted. */
  findings: number;
  /**
   * False when no review was posted for the run's decision: an incremental run found nothing
   * new and the review on the PR already has this run's event and label (for an approval, one
   * that still stands), a verify run's decision has the review's event (NIC-1715), or another
   * run's review covers the head.
   */
  reviewed: boolean;
  /**
   * Set when a verify run may follow (NIC-1987): this run reviewed code, completely, left nothing
   * blocking, posted live, and the base branch's `verify.trigger` is `after_review`.
   */
  verifyAfter?: ReviewedClean;
}

/** The check run's title, before the open findings' counts or the reason (`checkTitle`). */
const CHECK_TITLE: Record<ReviewEvent, string> = {
  APPROVE: "Approved",
  COMMENT: "Reviewed, not approved",
  REQUEST_CHANGES: "Changes requested",
};

/** Longest check run title GitHub takes, and the longest reason in ours. */
const TITLE_LENGTH = 255;
const TITLE_REASON_LENGTH = 200;

/**
 * The check run's title with a reason instead of counts (NIC-1647). A title is plain text, so
 * the reason isn't escaped as Markdown: it's made one line and cut, and the count of other
 * reasons always fits after it. The counts of any findings `open` follow when they fit whole
 * (NIC-2089).
 */
export function reasonTitle(
  decision: string,
  reason: NonNullable<ReviewReport["decisionReason"]>,
  open: ReviewReport["openCounts"] = { blocking: 0, should_fix: 0, nit: 0 },
): string {
  const text = clip(plainLine(reason.text), TITLE_REASON_LENGTH);
  const title = `${decision}: ${text}${moreReasonsText(reason.others)}`;
  if (open.blocking + open.should_fix + open.nit === 0) return title;
  const counted = `${title} · ${openFindingsText(open)}`;
  return counted.length <= TITLE_LENGTH ? counted : title;
}

/** The check run's title for a draft that would otherwise be approved (NIC-2113). */
const WAITING_FOR_READY_TITLE = "Approval waits until this is ready for review";

/** The check run's title for a large PR's run that waits for a full review (NIC-1643). */
const WAITING_FOR_FULL_REVIEW_TITLE = "Approval waits for a full review";

/** The check run's title for a PR that `gate.human_approval` leaves to a person (NIC-1983). */
const WAITING_FOR_PERSON_TITLE = "Approval waits for a person";

function withoutUndefined<T extends object>(
  value: T,
): { [K in keyof T]: Exclude<T[K], undefined> } {
  return Object.fromEntries(Object.entries(value).filter(([, field]) => field !== undefined)) as {
    [K in keyof T]: Exclude<T[K], undefined>;
  };
}

/**
 * What a run's review was posted with (or would have been, when GitHub's already said it): its
 * decision, held sentence, and its check run's title and summary. The label is `decisionLabel`.
 */
const decidedSchema = z.object({
  outcome: z.enum(["approve", "request_changes", "comment", "skipped"]),
  event: z.enum(["APPROVE", "REQUEST_CHANGES", "COMMENT"]),
  conclusion: z.enum(["success", "failure", "neutral", "action_required", "skipped"]).optional(),
  holds: z.array(
    z.enum([
      "incomplete",
      "prompt_injection",
      "approve_disabled",
      "draft",
      "full_review_required",
      "human_approval_required",
    ]),
  ),
  counts: z.object({ blocking: z.number(), should_fix: z.number(), nit: z.number() }),
  held: z.string().optional(),
  title: z.string(),
  summary: z.string(),
});

/** How much each decision holds a merge, for a retry never to loosen what its review said. */
const STRICTNESS = { approve: 0, comment: 1, request_changes: 2, skipped: 3 };

/** A finding raised again as more severe that's still to be told so in its thread (NIC-2120). */
const escalationReplySchema = z.object({
  findingId: z.string(),
  commentId: z.number().int().positive(),
  body: z.string(),
});

/**
 * The reply in the thread of a finding that counts at a higher severity now (NIC-2120). Fixed
 * text: the duplicate check reads our replies as comments on the line, so a title in one could
 * hide a later finding.
 */
function escalationReply(headSha: string, from: Severity, to: Severity): string {
  const text = (severity: Severity) => severity.replace("_", "-");
  return `This now counts as **${text(to)}**, up from ${text(from)}: the review of ${headSha.slice(0, 7)} raised it again at that severity.`;
}

/** What the post step has posted for a run, so far. */
interface PostProgress {
  /** Set when another run's review covered the head, so this run posted nothing. */
  coveredBy?: string;
  /** The attempt that saved it, and how many saves it has made: no two writers' match. */
  attempt?: string;
  writes?: number;
  review?: boolean;
  checkRun?: boolean;
  summary?: boolean;
  summaryCommentId?: number;
  label?: boolean;
  /** What it wrote to the PR, so a run its review covers can bring the PR up to it. */
  summaryBody?: string;
  labelTarget?: string;
  /** The label its decision calls for, saved before its first write to GitHub. */
  decisionLabel?: string;
  /** How many annotations its check run is to have, saved before creating it. */
  checkRunAnnotations?: number;
  /** The review it posted, by GitHub ID (none in shadow mode). */
  reviewId?: number;
  /** It posted no review: GitHub's already says what its decision does (see `post`). */
  quiet?: boolean;
  /**
   * Whether our earlier request for changes is still to be dismissed (NIC-1858): true when the
   * review about to be posted clears it, false once that was tried. Missing in progress saved
   * before it was kept.
   */
  owesDismissal?: boolean;
  /** Whether our approval of this commit goes (`withdrawsApproval`), saved with `decided`. */
  withdrawsApproval?: boolean;
  /** Dismissing our earlier approvals was tried, for a run whose decision calls for it (NIC-2000). */
  approvalsDismissed?: boolean;
  /**
   * What it decided, saved with its review: a retry goes by it, also once the PR's head has moved
   * (NIC-2099) or GitHub's threads read differently (NIC-2294). Missing in progress saved before
   * it was kept.
   */
  decided?: z.infer<typeof decidedSchema>;
  /**
   * The replies it owes threads whose finding became more severe (NIC-2120), saved with its
   * review: once the findings are recorded, a retry can't tell which did. Each is taken off
   * before it's sent, so none is sent twice.
   */
  escalations?: z.infer<typeof escalationReplySchema>[];
  /** Its findings are recorded: outdated, reopened, escalated and new ones. */
  findings?: boolean;
  /** What the reply judge led to is written: replies and resolved threads (`writeReplies`). */
  replies?: boolean;
  /** The run's `explain`s are answered (`answerExplanations`). */
  explanations?: boolean;
  /** A `verify-plan` run's comment is posted (NIC-1284). */
  verifyPlan?: boolean;
  /** The recheck's fixed findings all got their thread replies (NIC-1120). */
  rechecks?: boolean;
  /** The recheck's fixed findings whose thread reply is written (or can't ever be). */
  rechecksReplied?: string[];
  /** The recheck's fixed findings whose thread is resolved (or has none to resolve). */
  rechecksResolved?: string[];
  /** Those of them GitHub wouldn't let the App resolve: their reply asks a person to (NIC-2654). */
  rechecksRefused?: string[];
  /** The log says that GitHub refuses to resolve threads (`refusalLogger`). */
  refusalLogged?: boolean;
  /** How many attempts have tried the recheck's writes: after a few, the rest are given up. */
  recheckAttempts?: number;
}

const postProgressSchema = z.object({
  coveredBy: z.string().optional(),
  attempt: z.string().optional(),
  writes: z.number().int().nonnegative().optional(),
  review: z.boolean().optional(),
  checkRun: z.boolean().optional(),
  summary: z.boolean().optional(),
  summaryCommentId: z.number().int().positive().optional(),
  label: z.boolean().optional(),
  summaryBody: z.string().optional(),
  labelTarget: z.string().optional(),
  /** The label its decision calls for, saved before its first write to GitHub. */
  decisionLabel: z.string().optional(),
  checkRunAnnotations: z.number().int().nonnegative().optional(),
  reviewId: z.number().int().positive().optional(),
  quiet: z.boolean().optional(),
  owesDismissal: z.boolean().optional(),
  withdrawsApproval: z.boolean().optional(),
  approvalsDismissed: z.boolean().optional(),
  // Unreadable (another version's), it counts as missing: the check run then never passes.
  decided: decidedSchema.optional().catch(undefined),
  escalations: z.array(escalationReplySchema).optional(),
  findings: z.boolean().optional(),
  replies: z.boolean().optional(),
  explanations: z.boolean().optional(),
  verifyPlan: z.boolean().optional(),
  rechecks: z.boolean().optional(),
  rechecksReplied: z.array(z.string()).optional(),
  rechecksResolved: z.array(z.string()).optional(),
  rechecksRefused: z.array(z.string()).optional(),
  refusalLogged: z.boolean().optional(),
  recheckAttempts: z.number().int().nonnegative().optional(),
});

/**
 * Another run's saved progress, read for what it wrote. Missing (it expires) or unreadable,
 * what it wrote is unknown: undefined.
 */
function readTheirs(text: string | undefined): PostProgress | undefined {
  try {
    return text === undefined ? undefined : readProgress(text);
  } catch {
    return undefined;
  }
}

/**
 * An earlier attempt's progress. Progress that's there but can't be read fails the step: a
 * retry mustn't assume nothing was posted.
 */
function readProgress(text: string | undefined): PostProgress {
  if (text === undefined) return {};
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error("The post step's saved progress isn't JSON.");
  }
  const parsed = postProgressSchema.safeParse(json);
  if (!parsed.success) throw new Error("The post step's saved progress doesn't match its schema.");
  return withoutUndefined(parsed.data);
}

/**
 * What the check run of a run that failed for good is to say, when its review is out (NIC-2106):
 * what the review was posted with. Undefined when it posted none, also when another run's review
 * covered it. A run that stayed quiet counts as posted: GitHub's review already said the same.
 * Empty when what it decided, or whether it posted, can't be told. Never throws.
 */
export async function postedResult(
  deps: Pick<ControlDeps, "github" | "log" | "store">,
  runId: string,
): Promise<PostedResult | undefined> {
  try {
    const keys = runKeys(runId);
    const text = await deps.store.getText(keys.posted);
    if (text === undefined) return undefined;
    const progress = readProgress(text);
    if (progress.coveredBy !== undefined) return undefined;
    if (progress.review !== true) {
      // It may have died between posting its review and saving that: GitHub says.
      const manifest = readManifest((await deps.store.getText(keys.prepared)) ?? "");
      const { target, pr } = manifest.review;
      const pull: PullRef = { owner: target.owner, repo: target.repo, pull: target.number };
      const github = await deps.github(manifest.installationId);
      const marker = `${REVIEW_MARKER_PREFIX}${runId}:`;
      const ours = await github.poster(runId, pull).markersAt(pull, pr.headSha, marker);
      if (ours.length === 0) return undefined;
    }
    const { conclusion, title, summary } = progress.decided ?? {};
    return withoutUndefined({ conclusion, title, summary });
  } catch (error) {
    deps.log("what the failed run posted isn't known", {
      runId,
      error: error instanceof Error ? error.message : String(error),
    });
    return {};
  }
}

function parseJson(text: string | undefined): unknown {
  if (text === undefined) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** How every run's review marker starts. */
export const REVIEW_MARKER_PREFIX = "lgtmoose-run:";

/**
 * The hidden marker in a run's review, by which a later post finds it on GitHub: the run, and
 * whether the review covered the whole PR (an incomplete one, after failed batches, mustn't
 * keep a complete one from being posted).
 */
export function reviewMarker(runId: string, complete: boolean): string {
  return `${REVIEW_MARKER_PREFIX}${runId}:${complete ? "complete" : "incomplete"}`;
}

/**
 * Our reviews on the head that could make another from this run moot, the complete ones
 * first. One does once its run has finished the head (see `post`): a complete review, or an
 * incomplete one when this run is incomplete too. A complete run posts over an incomplete
 * review, whatever it decided: the incomplete run's posted findings are recorded, and count in
 * this run's decision as earlier findings, so it can't approve past their blocking ones.
 */
export function coveringReviews(
  reviews: readonly MarkedReview[],
  complete: boolean,
): MarkedReview[] {
  const done = reviews.filter((review) => review.marker.endsWith(":complete"));
  const incomplete = reviews.filter((review) => review.marker.endsWith(":incomplete"));
  return [...done, ...(complete ? [] : incomplete)];
}

/**
 * The run's judged replies, settled (`settleReplies`): decided and their findings closed, with
 * what to write saved once to `replies.json`, which a retried attempt reads back instead. Undefined
 * when the run judged none, or the stores it needs aren't there.
 */
async function settleRunReplies(
  deps: ControlDeps,
  runId: string,
  manifest: RunManifest,
  context: {
    prAuthor: string;
    /** Whether the PR's author may decline a blocking finding, checked live (NIC-1203). */
    authorDecline?: () => Promise<AuthorDecline>;
    permission: (login: string) => Promise<Permission>;
    threadId: (firstCommentId: number) => string | undefined;
    pullRequestId: string;
    /** As `PostOptions.stopped`. */
    stopped: boolean;
    /** The App's slug, for the `remember` offer (NIC-1081). */
    slug?: string;
  },
): Promise<
  | {
      writes: ReplyWrites;
      /** Already saved by an earlier attempt: nothing to decide, confirm or save again. */
      saved: boolean;
      fixes: FixCandidate[];
      close: SettleDeps["close"];
    }
  | undefined
> {
  const judged = manifest.judgements ?? [];
  const { findings } = deps;
  if (
    judged.length === 0 ||
    deps.replies === undefined ||
    findings.closeForReply === undefined ||
    findings.disputesAnswered === undefined
  ) {
    return undefined;
  }
  const closeFinding = findings.closeForReply.bind(findings);
  const close: SettleDeps["close"] = (id, status, reply) =>
    closeFinding(id, status, reply, manifest.review.pr.headSha);
  const saved = await deps.store.getText(runKeys(runId).replies);
  if (saved !== undefined) {
    return { writes: replyWritesSchema.parse(JSON.parse(saved)), saved: true, fixes: [], close };
  }
  // Only the replies this run still holds (NIC-1210): one another run took since (this run was
  // stopped while its post ran, or its claim lapsed) is that run's to act on. Its verdict is
  // dropped whole here, so no finding is closed, thread resolved or learning proposed for it.
  const held = await deps.replies.stillHeld?.(
    runId,
    judged.map((job) => job.commentId),
  );
  let ours = held === undefined ? judged : judged.filter((job) => held.has(job.commentId));
  if (ours.length < judged.length) {
    deps.log("judged replies dropped: another run took them", {
      runId,
      count: judged.length - ours.length,
    });
  }
  if (context.stopped) {
    const judgements = await Promise.all(
      ours.map((job) => readJudgement(deps.store, runId, job.index)),
    );
    ours = ours.filter((_, at) => judgements[at] !== undefined);
  }
  const answered = findings.disputesAnswered.bind(findings);
  const settled = await settleReplies(ours, {
    judgement: (index) => readJudgement(deps.store, runId, index),
    findings: await findings.trackedFindings(context.pullRequestId),
    threadId: context.threadId,
    prAuthor: context.prAuthor,
    ...(context.authorDecline === undefined ? {} : { authorDecline: context.authorDecline }),
    permission: context.permission,
    ...(context.slug === undefined ? {} : { slug: context.slug }),
    close,
    disputesAnswered: answered,
    log: (message, fields) => deps.log(message, fields),
  });
  return { ...settled, saved: false, close };
}

/**
 * A full review's carried blocking findings that its recheck leaves open (NIC-1123), each with
 * why: so a "changes requested" a fix should have cleared can be traced to the finding and the
 * recheck's reason.
 */
async function logStillOpen(
  deps: Pick<ControlDeps, "log" | "store">,
  runId: string,
  job: NonNullable<RunManifest["recheck"]>,
  fixed: readonly { findingId: string }[],
  reraised: ReadonlySet<string>,
  /** Outdated as post reads them, prepare's mark or not. */
  outdated: ReadonlySet<string>,
): Promise<void> {
  const verdicts: readonly Verdict[] = (await readVerdicts(deps.store, runId, job.index)) ?? [];
  const closed = new Set(fixed.map((fix) => fix.findingId));
  for (const entry of job.targets) {
    // An outdated one doesn't count towards the decision, so it holds nothing up, unless it's
    // about money or security (NIC-1769).
    const isOutdated = entry.outdated === true || outdated.has(entry.findingId);
    if (
      entry.severity !== "blocking" ||
      (isOutdated && !isMoneyOrSecurity(entry.ruleCategory)) ||
      closed.has(entry.findingId)
    ) {
      continue;
    }
    const verdict = verdicts.find((candidate) => candidate.id === entry.id);
    let why: string;
    if (reraised.has(entry.fingerprint)) why = "this review raised it again";
    else if (verdict === undefined) why = "the recheck gave no verdict for it";
    else if (verdict.confirmed) why = "the recheck says the problem is still there";
    else why = "a fix the recheck saw doesn't count here";
    deps.log("full review left a carried blocking finding open", {
      runId,
      findingId: entry.findingId,
      why,
      ...(verdict === undefined ? {} : { reason: verdict.reason.slice(0, 500) }),
    });
  }
}

/** What the recheck came to (NIC-1120): the fixes, and whether they're saved already. */
interface RecheckPlan {
  writes: RecheckWrites;
  /** Read from `rechecks.json`, saved by an earlier attempt of this run. */
  saved: boolean;
}

/**
 * The carried findings the run's recheck showed are fixed (NIC-1120), for the decision to count
 * closed. Worked out in memory: nothing is saved or closed until this attempt holds the claims
 * and the run still counts (`applyRecheck`). `fixedByRecheck` says which: the problem is gone,
 * this run's review didn't raise it again, and a protected-category one names its fix. A
 * finding on a file this review changed and didn't review (its batch failed, timed out or was
 * capped, or the planner skipped the file) stays open: "not raised again" says nothing there.
 * So does one whose file was renamed since it was raised and wasn't reviewed under its new
 * name: the recheck looked for it under a path head doesn't have. An earlier attempt's saved list
 * stands. Without a recheck, or when its batch gave no verdicts, every finding stays open.
 *
 * `outdated` (NIC-1124): the findings whose cited line head doesn't have, outdated by this run
 * or an earlier one and not reopened. One of those closes by the same rules, and only when this
 * review read its file under the name it was raised on: with its line gone, there's no place at
 * head to follow it to. One that isn't closed stays outdated, its thread unresolved.
 */
async function planRecheck(
  deps: ControlDeps,
  runId: string,
  manifest: RunManifest,
  report: Pick<ReviewReport, "reraised" | "reviewedNow">,
  open: readonly { id: string; finding: { path: string } }[],
  outdated: ReadonlySet<string> = new Set(),
  /** Findings outside the diff (NIC-1774), by ID: their named generated file is their fix. */
  outside: ReadonlySet<string> = new Set(),
): Promise<RecheckPlan | undefined> {
  const job = manifest.recheck;
  if (job === undefined || deps.findings.closeFixed === undefined) return undefined;
  const saved = await deps.store.getText(runKeys(runId).rechecks);
  if (saved !== undefined) {
    return { writes: recheckWritesSchema.parse(JSON.parse(saved)), saved: true };
  }
  const verdicts = await readVerdicts(deps.store, runId, job.index);
  if (verdicts === undefined) {
    deps.log("recheck gave no verdicts; the findings stay open", {
      runId,
      count: job.targets.length,
    });
    return undefined;
  }
  const reviewed = new Set(report.reviewedNow);
  const unreviewed = new Set(
    manifest.review.files.map((file) => file.path).filter((path) => !reviewed.has(path)),
  );
  const counts = verdictCounts({
    mode: job.mode ?? "incremental",
    // Each finding's file at head, followed from where it was raised (renames included).
    pathNow: new Map(open.map((entry) => [entry.id, entry.finding.path])),
    outdated,
    reviewed,
    unreviewed,
    outside,
  });
  const { fixes, settledClaims, checkedClaims } = recheckOutcome(job, verdicts, {
    reraised: new Set(report.reraised),
    open: new Set([...open.map((entry) => entry.id), ...outdated]),
    counts,
    reviewed,
    unreviewed,
    skipped: new Set(manifest.review.plan.skipped.map((entry) => entry.file.path)),
    outside,
  });
  return {
    writes: {
      version: 1,
      fixed: fixes.map((fix) => ({
        findingId: fix.entry.findingId,
        ...(fix.entry.githubCommentId === undefined
          ? {}
          : { githubCommentId: fix.entry.githubCommentId }),
        reason: fix.reason,
      })),
      ...(settledClaims.length === 0 ? {} : { settledClaims }),
      ...(checkedClaims.length === 0 ? {} : { checkedClaims }),
    },
    saved: false,
  };
}

/**
 * Closes the recheck's fixes, once this attempt holds the claims and the run still counts (a
 * stale run closes nothing). What it means to do is saved first (`rechecks.json`, once: an
 * attempt racing this one decided the same, and its file stands), then applied. So an attempt
 * that dies part way through leaves the whole list, and its retry closes the rest and writes
 * every reply; closing a finding already closed changes nothing. Returns those that are ours to
 * reply to and resolve.
 */
async function applyRecheck(
  deps: ControlDeps,
  runId: string,
  manifest: RunManifest,
  plan: RecheckPlan,
): Promise<RecheckWrites> {
  const closeFixed = deps.findings.closeFixed?.bind(deps.findings);
  if (closeFixed === undefined) return { ...plan.writes, fixed: [] };
  let { writes } = plan;
  if (!plan.saved) {
    const key = runKeys(runId).rechecks;
    if ((await deps.store.createText(key, JSON.stringify(writes))) === undefined) {
      const theirs = await deps.store.getText(key);
      if (theirs !== undefined) writes = recheckWritesSchema.parse(JSON.parse(theirs));
    }
  }
  // One that was closed already is ours when an earlier attempt of this run closed it (our
  // `fixed` at this head), and someone else's when a person resolved or declined it meanwhile:
  // only ours gets the reply and the resolve.
  const ours: RecheckWrites["fixed"] = [];
  for (const fixed of writes.fixed) {
    if ((await closeFixed(fixed.findingId, manifest.review.pr.headSha)) !== "theirs") {
      ours.push(fixed);
    }
  }
  deps.log("carried findings rechecked", {
    runId,
    checked: manifest.recheck?.targets.length ?? 0,
    closed: ours.length,
    ...(ours.length < writes.fixed.length
      ? { closedOtherwise: writes.fixed.length - ours.length }
      : {}),
  });
  return { ...writes, fixed: ours };
}

/**
 * Clears the fix claims (NIC-1140) the run's recheck settled: those it closed, and the others it
 * gave a verdict that counts on (`settledFixClaims`). Any other claim stays for the next run. A
 * failure is only logged.
 */
export async function clearFixClaims(
  deps: ControlDeps,
  runId: string,
  manifest: RunManifest,
  writes: RecheckWrites,
): Promise<void> {
  const job = manifest.recheck;
  if (job === undefined) return;
  // A held claim (judged as unclaimed, NIC-1201) is cleared by the time the run saw it too.
  const claimsOf = (ids: ReadonlySet<string>) =>
    job.targets.flatMap((target) => {
      const at = target.fixClaimedAt ?? target.claimHeldAt;
      return at === undefined || !ids.has(target.findingId)
        ? []
        : [{ findingId: target.findingId, fixClaimedAt: at }];
    });
  // Each write runs when the store has it, on its own: one missing or failing doesn't stop the
  // other.
  const clear = deps.findings.clearFixClaims?.bind(deps.findings);
  if (clear !== undefined) {
    try {
      const claims = claimsOf(
        new Set([...writes.fixed.map((fixed) => fixed.findingId), ...(writes.settledClaims ?? [])]),
      );
      if (claims.length > 0) await clear(claims);
    } catch (error) {
      deps.log("fix claims not cleared", {
        runId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  // Checked and not settled (NIC-1201): kept, but not taken again at this head.
  const mark = deps.findings.markFixClaimsChecked?.bind(deps.findings);
  if (mark !== undefined) {
    try {
      const checked = claimsOf(new Set(writes.checkedClaims ?? []));
      if (checked.length > 0) {
        await mark(checked, manifest.review.pr.headSha);
        deps.log("fix claims kept: the recheck couldn't settle them at this head", {
          runId,
          findingIds: checked.map((claim) => claim.findingId),
        });
      }
    } catch (error) {
      deps.log("fix claims not marked checked", {
        runId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}

/**
 * Whether a GitHub write failed for now (a 5xx, a rate limit, the network) rather than for good
 * (the comment is gone, the conversation is locked: a 403, 404 or 422). A write that failed for
 * good is never retried: it would fail the same way every time.
 */
function transient(error: unknown): boolean {
  if (error instanceof GraphQlError) return !error.permanent;
  if (error instanceof GitHubError) {
    const { status, rateLimited } = error;
    if (rateLimited || status < 400 || status >= 500) return true;
    return RETRIED_STATUSES.has(status);
  }
  return networkFailure(error);
}

/**
 * Logs, at most once per attempt, that GitHub won't let the App resolve review threads
 * (NIC-2654). It's expected with the permissions the App asks for, and every other resolve would
 * say the same. The save that follows keeps that it was said, so a retry says it again only when
 * the attempt before it failed first.
 */
function refusalLogger(deps: ControlDeps, runId: string, progress: PostProgress): () => void {
  return () => {
    if (progress.refusalLogged === true) return;
    progress.refusalLogged = true;
    deps.log(
      "GitHub doesn't let the App resolve review threads: closed findings' threads stay open for a person to resolve",
      { runId },
    );
  };
}

/** How often a dismissal of our earlier reviews is tried while it fails for now (NIC-2203). */
const DISMISSAL_ATTEMPTS = 3;

/** 4xx answers worth trying again: bad credentials (a token refreshed), a timeout, a conflict. */
const RETRIED_STATUSES = new Set([401, 408, 409, 429]);

/**
 * Whether an error that isn't GitHub's answer is the network failing (fetch's TypeError, a
 * timeout, a reset connection). Anything else (a parse error, a bug) fails the same way again.
 */
function networkFailure(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (error.name === "AbortError" || error.name === "TimeoutError") return true;
  if (error instanceof TypeError && error.message === "fetch failed") return true;
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" && /^(?:E[A-Z]+|UND_ERR_[A-Z_]+)$/.test(code);
}

/**
 * Counts this start of the post step in the run's objects and returns its number, from 1. Not
 * conditional: two attempts at once are a race the claims settle, and either count is close.
 */
export async function countAttempt(
  deps: Pick<ControlDeps, "store">,
  runId: string,
): Promise<number> {
  const key = runKeys(runId).postAttempts;
  const text = await deps.store.getText(key);
  // Bad JSON counts as none, as a missing file does.
  const parsed = z
    .string()
    .transform((body, context) => {
      try {
        return JSON.parse(body) as unknown;
      } catch {
        context.addIssue({ code: "custom", message: "not JSON" });
        return z.NEVER;
      }
    })
    .pipe(z.object({ attempts: z.number().int().nonnegative() }))
    .safeParse(text);
  const number = (parsed.success ? parsed.data.attempts : 0) + 1;
  await deps.store.putText(key, JSON.stringify({ attempts: number }));
  return number;
}

/** Attempts at the recheck's writes before what's left is given up, so none blocks for ever. */
const RECHECK_WRITE_ATTEMPTS = 3;

/**
 * Saves what the judged replies led to, once: an attempt racing this one decided the same
 * replies, and its file stands.
 */
async function saveReplyWrites(
  deps: ControlDeps,
  runId: string,
  writes: ReplyWrites,
): Promise<ReplyWrites> {
  const key = runKeys(runId).replies;
  if ((await deps.store.createText(key, JSON.stringify(writes))) !== undefined) return writes;
  const theirs = await deps.store.getText(key);
  return theirs === undefined ? writes : replyWritesSchema.parse(JSON.parse(theirs));
}

/** `read`, called the first time only: its promise is shared by every later call. */
function once<T>(read: () => Promise<T>): () => Promise<T> {
  let result: Promise<T> | undefined;
  return () => (result ??= read());
}

/**
 * Whether the PR's author may decline a blocking finding (`decline.blocking_by`, NIC-1203),
 * checked live with the App's token when first asked, then shared by the run's thread sync and
 * reply judge: the PR's base and the default branch as GitHub says now, and the config at that
 * branch's tip now. Never the manifest's: the PR may have been retargeted since it was prepared.
 */
function liveAuthorDecline(
  deps: ControlDeps,
  reader: Parameters<typeof readerDeclineSource>[0],
  target: { owner: string; repo: string; number: number },
  prAuthor: string,
): () => Promise<AuthorDecline> {
  return once(() =>
    authorMayDeclineBlocking(
      readerDeclineSource(reader, target),
      `${target.owner}/${target.repo}`,
      target.number,
      prAuthor,
      (message, fields) => deps.log(message, fields),
    ),
  );
}

/** `read` per key, called once for each key. */
function memo<T>(read: (key: string) => Promise<T>): (key: string) => Promise<T> {
  const results = new Map<string, Promise<T>>();
  return (key) => {
    let result = results.get(key);
    if (result === undefined) {
      result = read(key);
      results.set(key, result);
    }
    return result;
  };
}

/** The run a review marker names. */
export function markerRun(marker: string): string {
  return marker.slice(REVIEW_MARKER_PREFIX.length).split(":")[0] ?? "";
}

/** Who a post attempt is, for the review claim. */
export interface PostAttempt {
  /** Unique to the attempt. */
  id: string;
  /** The ECS task running it; undefined off ECS. */
  taskArn: string | undefined;
  /**
   * How many attempts the post step has (its retries and the first). Unset when not known: then
   * any attempt may be the last, and none fails the step over the recheck's notes.
   */
  of?: number;
  /** Its number, from 1, as the run's own count has it (`countAttempt`); counted here if unset. */
  number?: number;
  /** The state's retry count for it (from 0), as the workflow says. */
  retry?: number;
}

/** What `post` needs besides the control task's dependencies. */
export interface PostOptions {
  /** Whether the run's execution is still running (not stopped). */
  running?: () => Promise<boolean>;
  /** This attempt. */
  attempt?: PostAttempt;
  /** An ECS task's last status (RUNNING, STOPPED…, or MISSING), for a claim's holder. */
  taskStatus?: (taskArn: string) => Promise<string>;
  /**
   * The execution was stopped before its batches were over, which may have cut some short: docker
   * compose only (NIC-2523), since on AWS post never starts then. A reply or an `explain` whose
   * batch gave no answer is left to the next run, with no try counted.
   */
  stopped?: boolean;
  /**
   * Another execution's status (RUNNING, SUCCEEDED…), undefined when it doesn't exist: whether
   * a covering run may still be retried.
   */
  executionStatus?: (executionArn: string) => Promise<string | undefined>;
}

const claimSchema = z.object({
  attempt: z.string(),
  /** The run the attempt is for: the head's claim can be held by another run. */
  runId: z.string().optional(),
  taskArn: z.string().optional(),
  claimedAt: z.number().optional(),
});

/**
 * How long a claim held off ECS counts. Its holder can't be checked, so past the post step's
 * longest run (its 30-minute task timeout) it's taken to have ended.
 */
export const OFF_ECS_CLAIM_TTL_MS = 30 * 60_000;

/**
 * A claim's holder is done with it: its containers have stopped (DEPROVISIONING comes after
 * STOPPING, as the task's network is torn down), the task has stopped or been deleted, or ECS
 * no longer knows it. A task still DEACTIVATING or STOPPING may yet be running its process.
 */
const HOLDER_GONE = new Set(["DEPROVISIONING", "STOPPED", "DELETED", TASK_MISSING]);

/** The summary comment's hidden marker: one per PR, so any run finds the PR's comment. */
export const SUMMARY_MARKER = "lgtmoose-summary";

/**
 * Takes a claim for this attempt. The run's claim is held before the post writes anything to
 * GitHub, so two attempts (a retry and the attempt it replaced, still alive) never write at
 * once: only the holder posts the review, sends check-run annotations, or saves progress. The
 * head's claim is held around checking the head for our review and submitting one, so two
 * runs at one head take turns there. The claim names the attempt's ECS task. Returns the
 * claim's ETag. When another attempt holds it:
 * - its task has stopped (or is gone): the claim is taken over, with a write conditional on
 *   the claim being unchanged, so two attempts can't both take it over;
 * - its task is still running, or can't be told: the step fails, and its retry tries later.
 * Our own write that S3 applied but answered 412 to the SDK's retry counts as ours (see
 * `conditionalPut`): the claim's body names this attempt.
 */
async function holdClaim(
  deps: ControlDeps,
  options: { attempt: PostAttempt; taskStatus: (taskArn: string) => Promise<string> },
  claimKey: string,
  runId: string,
  what = "this run's post",
): Promise<{ etag: string; tookOver: boolean }> {
  const mine = JSON.stringify({
    attempt: options.attempt.id,
    runId,
    ...(options.attempt.taskArn === undefined
      ? { claimedAt: Date.now() }
      : { taskArn: options.attempt.taskArn }),
  });
  const created = await deps.store.createText(claimKey, mine);
  if (created !== undefined) return { etag: created, tookOver: false };
  const current = await deps.store.getTagged(claimKey);
  // Released since: claim it afresh, once.
  if (current === undefined) {
    const again = await deps.store.createText(claimKey, mine);
    if (again !== undefined) return { etag: again, tookOver: false };
    throw new Error(`Another attempt claimed ${what} just now.`);
  }
  const holder = claimSchema.safeParse(parseJson(current.text));
  const holderTask = holder.success ? holder.data.taskArn : undefined;
  // A holder off ECS can't be checked. An earlier attempt of this same run, when this one is
  // off ECS too (a local or dev run, with no parallel retries), has ended: take it over at
  // once. Anyone else waits until the claim expires; one with no time on it never does.
  if (holder.success && holderTask === undefined) {
    const sameRunOffEcs = options.attempt.taskArn === undefined && holder.data.runId === runId;
    const claimedAt = holder.data.claimedAt;
    const expired = claimedAt !== undefined && Date.now() - claimedAt >= OFF_ECS_CLAIM_TTL_MS;
    if (!sameRunOffEcs && !expired) {
      throw new Error(`Another attempt, off ECS, holds the claim on ${what}.`);
    }
  }
  // An unreadable claim has no holder to wait for.
  if (holderTask !== undefined) {
    const status = await options.taskStatus(holderTask);
    if (!HOLDER_GONE.has(status)) {
      throw new Error(`Another attempt (task ${status}) holds the claim on ${what}.`);
    }
  }
  const taken = await deps.store.replaceText(claimKey, mine, current.etag);
  if (taken === undefined) throw new Error(`Another attempt took over the claim on ${what}.`);
  deps.log("took over a stopped attempt's claim", { claimKey, holderTask });
  return { etag: taken, tookOver: true };
}

/** GitHub refused the request outright: it wasn't carried out, so nothing was posted. */
function refused(error: unknown): boolean {
  return error instanceof GitHubError && error.status >= 400 && error.status < 500;
}

/** Why a run for `headSha` no longer counts, given the PR as GitHub has it now. */
function staleReason(now: { state: string; headSha: string }, headSha: string): string | undefined {
  if (now.state !== "open") return "the PR is closed";
  if (now.headSha !== headSha) return "the PR's head moved on";
  return undefined;
}

/** The run's batches the workflow ran: every batch with a prompt that no spend cap kept back. */
export function dispatchedBatches(manifest: RunManifest): DispatchedBatch[] {
  const capped = new Set(manifest.spendCap?.batches ?? []);
  return [
    ...manifest.review.jobs.flatMap((job) =>
      job.prompt === undefined || capped.has(job.index)
        ? []
        : [{ index: job.index, tier: "standard" as const }],
    ),
    ...(manifest.judgements ?? []).map((judge) => ({
      index: judge.index,
      tier: "fast" as const,
    })),
    ...(manifest.tickets?.tickets ?? []).flatMap((ticket) =>
      ticket.index === undefined ? [] : [{ index: ticket.index, tier: "fast" as const }],
    ),
    ...(manifest.checks?.index === undefined
      ? []
      : [{ index: manifest.checks.index, tier: "fast" as const }]),
    ...(manifest.explanations ?? []).flatMap((explain) =>
      explain.index === undefined ? [] : [{ index: explain.index, tier: "fast" as const }],
    ),
    ...(manifest.recheck === undefined
      ? []
      : [{ index: manifest.recheck.index, tier: "fast" as const }]),
    ...(manifest.verification?.runs ?? []).map((run) => ({
      index: run.index,
      tier: "deep" as const,
    })),
    ...(manifest.verifyPlan?.index === undefined
      ? []
      : [{ index: manifest.verifyPlan.index, tier: "fast" as const }]),
    ...(manifest.walkthrough === undefined
      ? []
      : [{ index: manifest.walkthrough.index, tier: "fast" as const }]),
  ];
}

/** The role each of the run's batches ran, as `provider_usage.role` names it. */
function batchRoles(manifest: RunManifest): Map<number, string> {
  const roles = new Map<number, string>();
  for (const job of manifest.review.jobs) roles.set(job.index, "reviewer");
  for (const judge of manifest.judgements ?? []) roles.set(judge.index, "replyJudge");
  for (const ticket of manifest.tickets?.tickets ?? []) {
    if (ticket.index !== undefined) roles.set(ticket.index, "ticketChecker");
  }
  if (manifest.checks?.index !== undefined) roles.set(manifest.checks.index, "namedChecks");
  for (const explain of manifest.explanations ?? []) {
    if (explain.index !== undefined) roles.set(explain.index, "explainer");
  }
  if (manifest.recheck !== undefined) roles.set(manifest.recheck.index, "recheck");
  for (const run of manifest.verification?.runs ?? []) roles.set(run.index, "verifier");
  if (manifest.verifyPlan?.index !== undefined) {
    roles.set(manifest.verifyPlan.index, "verifyPlanner");
  }
  if (manifest.walkthrough !== undefined) roles.set(manifest.walkthrough.index, "walkthrough");
  return roles;
}

/**
 * Puts a PR author's own token in a cooldown (`person:<id>` in `provider_cooldowns`) when one of
 * the run's batches hit a limit or a refusal on it (fell back, or failed there), so the author's next runs start on
 * the provider chain until it's over (NIC-1230). Logged, never thrown.
 *
 * A personal Claude or Grok Build provider's plan limit ends when the broker's cooldown for it ends
 * (`brokerCooldown`), which the broker read from the limit message's reset
 * (`STATED_PLAN_LIMIT_COOLDOWN_MS`, NIC-1471), so the Contributors page shows the same time
 * (NIC-1473). Without a plan limit the broker recorded, the default hour.
 */
export async function coolDownPeople(
  deps: ControlDeps,
  runId: string,
  attempts: readonly BatchAttempt[],
): Promise<void> {
  const cooldowns = deps.runs.personCooldowns;
  if (cooldowns === undefined) return;
  const now = Date.now();
  const several = await coolDownAccounts(deps, runId, attempts, now);
  for (const attempt of attempts) {
    if (
      attempt.credential.kind !== "person" ||
      // By its reason, whatever its outcome: a refused token in a batch that then failed is
      // recorded failed, and still sits out.
      !isCooldownReason(attempt.reason)
    ) {
      continue;
    }
    const { userId } = attempt.credential;
    const providerId = attempt.credential.providerId ?? LEGACY_PERSONAL_PROVIDER_ID;
    if (several.has(personChainCooldownKey(userId, providerId))) continue;
    const at = Date.parse(attempt.at);
    let until =
      (Number.isFinite(at) ? Math.min(at, now) : now) + DEFAULT_COOLDOWN_MS[attempt.reason];
    const harness = deps.providers?.[providerId]?.harness;
    // Unreadable, or for something else: the default wait, for a credential leased who knows when.
    const recorded = await brokerCooldown(deps.store, userId, providerId).catch(() => undefined);
    const broker = recorded?.reason === attempt.reason ? recorded : undefined;
    if (
      broker?.reason === "plan_limit" &&
      harness !== undefined &&
      STATED_PLAN_LIMIT_COOLDOWN_MS[harness] !== undefined
    ) {
      until = broker.until;
    }
    try {
      await cooldowns.coolDown(
        personChainCooldownKey(userId, providerId),
        new Date(until),
        attempt.reason,
        leasedAt(broker),
      );
    } catch (error) {
      deps.log("personal token cooldown not stored", {
        runId,
        personalUserId: attempt.credential.userId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}

/** When the credential a broker's cooldown is for was leased, where it's recorded. */
const leasedAt = (cooldown: { takenAt?: number | undefined } | undefined) =>
  cooldown?.takenAt === undefined ? undefined : new Date(cooldown.takenAt);

/**
 * For each author and provider the run used where the author has, or had, an account past the
 * first (NIC-2618): stores each of their accounts' cooldowns under its own key, as the broker
 * recorded it. The attempts don't say which account they ran on, and a later try's record replaces
 * an earlier one's. Returns the first accounts' keys of those it covered, which the attempts' own
 * reasons then don't decide.
 */
async function coolDownAccounts(
  deps: ControlDeps,
  runId: string,
  attempts: readonly BatchAttempt[],
  now: number,
): Promise<Set<string>> {
  const covered = new Set<string>();
  const used = new Map<string, { userId: number; providerId: string }>();
  for (const { credential } of attempts) {
    if (credential.kind !== "person") continue;
    const { userId, providerId = LEGACY_PERSONAL_PROVIDER_ID } = credential;
    used.set(personChainCooldownKey(userId, providerId), { userId, providerId });
  }
  for (const [first, { userId, providerId }] of used) {
    const look = async (account: number) => ({
      account,
      cooldown: await brokerCooldown(deps.store, userId, providerId, account),
      // Undefined when it can't be told: the cooldown then stands as recorded.
      state: await deps.authorCredentials
        ?.current?.(userId, providerId, account)
        .catch(() => undefined),
    });
    try {
      const further = await Promise.all(FURTHER_PERSON_ACCOUNTS.map(look));
      // One stored, or removed since it hit a limit in this run or an earlier one.
      const several = further.some(
        ({ cooldown, state }) =>
          cooldown !== undefined || (state !== undefined && state !== "none"),
      );
      if (!several) continue;
      covered.add(first);
      for (const { account, cooldown, state } of [await look(1), ...further]) {
        if (cooldown === undefined || cooldown.until <= now) continue;
        // Removed or stored again since: that limit isn't this credential's.
        if (state === "none" || (state !== undefined && storedSince(cooldown, state))) continue;
        if (!isCooldownReason(cooldown.reason)) continue;
        await deps.runs.personCooldowns?.coolDown(
          personChainCooldownKey(userId, providerId, account),
          new Date(cooldown.until),
          cooldown.reason,
          leasedAt(cooldown),
        );
      }
    } catch (error) {
      deps.log("personal accounts' cooldowns not stored", {
        runId,
        personalUserId: userId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return covered;
}

/** A run's batches with the attempts recorded for them, and each one's role and tier. */
type AttemptedBatch = {
  index: number;
  role: string;
  tier: string;
  attempts: BatchAttempt[];
  /** What the batch's output reported: it goes on the attempt that produced the output. */
  usage?: BatchUsage;
};

/**
 * A batch as `recordBatchCredentials` records it (NIC-1467): each attempt carries what it cost,
 * priced as spend is (`pricedUsage`). The output's usage goes on the attempt that wrote it
 * (`outputAttempt`), each attempt whose output a later one replaced keeps its own
 * (`replacedAttempts`), and the rest carry none, so no attempt's usage counts twice.
 */
function usageRecord(batch: AttemptedBatch, spend: ControlDeps["spend"]) {
  const output = outputAttempt(batch.attempts);
  const replaced = new Set<BatchAttempt>(replacedAttempts(batch.attempts));
  return {
    index: batch.index,
    role: batch.role,
    attempts: batch.attempts.map((attempt, i): BatchAttempt => {
      const { usage, ...rest } = attempt;
      if (i === output) return batch.usage === undefined ? rest : { ...rest, usage: batch.usage };
      if (usage !== undefined && replaced.has(attempt)) {
        const providerId = attempt.credential.providerId ?? LEGACY_PERSONAL_PROVIDER_ID;
        return { ...rest, usage: pricedUsage(usage, batch.tier, spend, providerId) };
      }
      return rest;
    }),
  };
}

/**
 * The run's model usage per provider, for the summary (NIC-1507): each attempt's usage as
 * `recordCredentialUse` records it (`usageRecord`), so no attempt counts twice. A shared provider says who pays for it (`payerOf` its harness and auth in the
 * deploy config; unknown for one the config no longer has). The PR author's own credentials are
 * one entry with no provider id or payer (`ProviderUsage.authorCredential`): the summary may be
 * public, and the payer would say what they stored. An attempt that never ran (`busy`) is left
 * out. Input counts cache reads and writes, as the cost estimate does.
 */
function summaryUsage(deps: ControlDeps, attempted: readonly AttemptedBatch[]): ProviderUsage[] {
  const usage = new Map<string, ProviderUsage>();
  for (const batch of attempted) {
    for (const attempt of usageRecord(batch, deps.spend).attempts) {
      if (attempt.reason === "busy") continue;
      const { credential } = attempt;
      // Provider ids match `/^[a-z]/`, so this key is never one of theirs.
      const key = credential.kind === "person" ? "(author)" : credential.providerId;
      let entry = usage.get(key);
      if (entry === undefined) {
        const provider =
          credential.kind === "person" ? undefined : deps.providers?.[credential.providerId];
        entry = {
          providerId: credential.kind === "person" ? "" : credential.providerId,
          runs: 0,
          inputTokens: 0,
          cachedInputTokens: 0,
          outputTokens: 0,
          costUsd: 0,
          limitHits: 0,
          fallbacks: 0,
          ...(credential.kind === "person" ? { authorCredential: true as const } : {}),
          ...(provider === undefined ? {} : { payer: payerOf(provider).label }),
        };
        usage.set(key, entry);
      }
      if (attempt.usage !== undefined) {
        entry.runs += 1;
        // Cache reads and writes count as input, as the cost estimate prices them.
        const cached = (attempt.usage.cacheReadTokens ?? 0) + (attempt.usage.cacheWriteTokens ?? 0);
        entry.inputTokens += (attempt.usage.inputTokens ?? 0) + cached;
        entry.cachedInputTokens += cached;
        entry.outputTokens += attempt.usage.outputTokens ?? 0;
        entry.costUsd += attempt.usage.costUsd ?? 0;
      }
      if (isCooldownReason(attempt.reason)) entry.limitHits += 1;
      if (attempt.outcome === "fell_back") entry.fallbacks += 1;
    }
  }
  return [...usage.values()];
}

/**
 * The run's batches by role, for the summary (NIC-2612), in the order the run lists them. An
 * attempt is abandoned when it ran (`busy` never did) and its answer wasn't used. A batch none of
 * whose attempts ran is left out, as `summaryUsage` leaves them out. It names no
 * provider, so it says nothing about the author's own credentials.
 */
function batchesByRole(attempted: readonly AttemptedBatch[]): RoleBatches[] {
  const roles = new Map<string, RoleBatches>();
  for (const { role, attempts } of attempted) {
    const ran = attempts.filter(({ reason }) => reason !== "busy");
    if (ran.length === 0) continue;
    const entry = roles.get(role) ?? { role, batches: 0, abandoned: 0 };
    entry.batches += 1;
    entry.abandoned += ran.filter(({ outcome }) => outcome !== "reviewed").length;
    roles.set(role, entry);
  }
  return [...roles.values()];
}

/**
 * Each of the run's batches' recorded attempts (NIC-1230), from the records only the broker and
 * the outcome check write, with the usage its output reported. A batch with no attempts is left
 * out. Undefined, and logged, when a read fails: which batches their author paid for isn't known.
 */
async function attemptedBatches(
  deps: ControlDeps,
  runId: string,
  manifest: RunManifest,
): Promise<AttemptedBatch[] | undefined> {
  try {
    const roles = batchRoles(manifest);
    const authorOnly = authorOnlyBatches(manifest);
    const batches: AttemptedBatch[] = [];
    for (const batch of dispatchedBatches(manifest)) {
      const { index } = batch;
      const getText = (key: string) => deps.store.getText(key);
      const read = await readAttempts(
        getText,
        runId,
        index,
        // As the run recorded them; an older manifest has none, so the current config's.
        manifest.firstShared ?? deps.firstShared,
      );
      if (read.length === 0) continue;
      // Not when it reviewed (its reviewing attempt's record lost, say). Output that isn't a
      // review doesn't count: a credential refused for auth, or a timeout, wrote some as it failed.
      const attempts = authorOnly.has(index)
        ? await endedFailed(
            read,
            async () =>
              !(await waitedOnAuthor(getText, runId, index)) &&
              wantsFallback(await getText(runKeys(runId).batchOutput(index))).reason !== "reviewed",
          )
        : read;
      const usage = await batchUsage(
        deps.store,
        runId,
        { ...batch, ...attemptSpend(read) },
        deps.spend,
      );
      batches.push({
        index,
        role: roles.get(index) ?? "reviewer",
        tier: batch.tier,
        attempts,
        ...(usage === undefined ? {} : { usage }),
      });
    }
    return batches;
  } catch (error) {
    deps.log("batch attempts not read", {
      runId,
      error: error instanceof Error ? error.message : String(error),
    });
    return undefined;
  }
}

/**
 * An author-only batch's attempts as it ended. One whose last attempt that ran fell back, and that
 * has no review in its output, either ended waiting on its author (a limit, with its record:
 * `waitedOnAuthor`) or failed
 * (`PersonalFailed`: another of theirs fell back for something else, and the later one the broker
 * judged would follow it couldn't run). That attempt is then recorded failed, as the batch ended.
 * A trailing `busy` record (`skipPerson`) never ran, so it's left as it is.
 */
async function endedFailed(
  attempts: BatchAttempt[],
  failed: () => Promise<boolean>,
): Promise<BatchAttempt[]> {
  const at = attempts.findLastIndex((attempt) => attempt.reason !== "busy");
  const last = attempts[at];
  if (last?.outcome !== "fell_back" || last.credential.kind !== "person") return attempts;
  if (!(await failed())) return attempts;
  return attempts.map((attempt, n) => (n === at ? { ...attempt, outcome: "failed" } : attempt));
}

/**
 * The batches a PR author's own plan paid for (`paidByPerson`): reviewed or failed on their
 * token, or, for a batch kept off the shared providers (`authorOnly`, from `authorOnlyBatches`),
 * limited there too. Not the deployment's spend.
 */
export function paidByPeople(
  batches: readonly AttemptedBatch[],
  authorOnly: ReadonlySet<number> = new Set(),
): Set<number> {
  return new Set(
    batches.flatMap((batch) =>
      paidByPerson(batch.attempts, authorOnly.has(batch.index)) ? [batch.index] : [],
    ),
  );
}

/**
 * The attempts of the earlier runs' review batches this run resumed (`RunManifest.resumedFrom`),
 * for the credentials notice: read only when the PR has one. One that can't be read counts as
 * none: the notice is only edited, never needed.
 */
export async function resumedAttempts(
  deps: ControlDeps,
  runId: string,
  manifest: Pick<RunManifest, "credentialsNotice" | "resumedFrom">,
): Promise<BatchAttempt[]> {
  if (manifest.credentialsNotice === undefined) return [];
  const read = await Promise.all(
    (manifest.resumedFrom ?? []).map(async (from) => {
      try {
        return await readAttempts(
          (key) => deps.store.getText(key),
          from.runId,
          from.index,
          // That run's own, as its post step would read them.
          from.firstShared ?? deps.firstShared,
        );
      } catch (error) {
        deps.log("resumed batch attempts not read", {
          runId,
          from,
          error: error instanceof Error ? error.message : String(error),
        });
        return [];
      }
    }),
  );
  return read.flat();
}

/**
 * Records which credential each of the run's batches used, attempt by attempt (NIC-1230): a PR
 * author's own token by GitHub user ID, or a provider by id, with why a batch fell back. A failure
 * is logged, not thrown: it's the dashboard's record, and the review stands either way.
 */
export async function recordCredentialUse(
  deps: ControlDeps,
  runId: string,
  batches: readonly AttemptedBatch[],
  manifest?: RunManifest,
): Promise<void> {
  if (batches.length === 0) return;
  // Each step logs its own failure: a usage record that can't be written mustn't keep a person
  // whose token hit a limit out of their cooldown, nor the other way round.
  await coolDownPeople(
    deps,
    runId,
    batches.flatMap((batch) => batch.attempts),
  );
  const runs = deps.runs;
  if (runs.recordBatchCredentials === undefined) return;
  try {
    const usageBatches = batches.map((batch) => usageRecord(batch, deps.spend));
    await runs.recordBatchCredentials(runId, assignReviewUnits(manifest, usageBatches));
    const people = new Set(
      batches.flatMap((batch) =>
        batch.attempts.flatMap((attempt) =>
          attempt.credential.kind === "person" && attempt.outcome === "reviewed"
            ? [attempt.credential.userId]
            : [],
        ),
      ),
    );
    deps.log("batch credentials recorded", {
      runId,
      batches: batches.length,
      ...(people.size === 0 ? {} : { reviewedOnPersonalToken: [...people] }),
    });
  } catch (error) {
    deps.log("batch credentials not recorded", {
      runId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * Settles the run in the spend ledger (NIC-1079) at what its dispatched batches reported, priced
 * by `tierPrices`, and raises the monthly caps' alerts. A batch reviewed on its PR author's own
 * token (NIC-1230) is left out: the author's plan paid for it, not the deployment. So is one recorded
 * as never started (`recordNeverStarted`). A failure here
 * is logged, not thrown: the review is posted either way. A record that couldn't be read is one
 * (NIC-2479): the reservation then counts until a retry or the reconciler (`settleStaleSpend`)
 * settles the run.
 */
export async function settleSpend(
  deps: ControlDeps,
  runId: string,
  manifest: RunManifest,
  repo: string,
): Promise<void> {
  await settleRun(deps, runId, manifest, repo);
}

/**
 * `settleSpend` for the post step. `read`: the attempts it already read (`attemptedBatches`) for
 * the summary's usage line. When it couldn't, they're read again here, and a second failure
 * leaves the run unsettled.
 */
async function settleRun(
  deps: ControlDeps,
  runId: string,
  manifest: RunManifest,
  repo: string,
  read?: AttemptedBatch[],
): Promise<void> {
  // Which credential each batch ran on (NIC-1230): recorded whatever the spend ledger does.
  const attempted = read ?? (await attemptedBatches(deps, runId, manifest));
  if (attempted === undefined) return;
  await recordCredentialUse(deps, runId, attempted, manifest);
  await settleAttempted(deps, runId, manifest, repo, attempted);
}

async function settleAttempted(
  deps: ControlDeps,
  runId: string,
  manifest: RunManifest,
  repo: string,
  attempted: readonly AttemptedBatch[],
): Promise<void> {
  const { spend } = deps;
  if (spend === undefined) return;
  try {
    const authorOnly = authorOnlyBatches(manifest);
    const personal = paidByPeople(attempted, authorOnly);
    // An author-only batch that recorded no attempt (past the plan, or nothing stored) isn't in
    // `attempted`: no shared provider could have run it either (`paidByPerson`).
    const recorded = new Set(attempted.map((batch) => batch.index));
    for (const index of authorOnly) if (!recorded.has(index)) personal.add(index);
    const attemptsOf = new Map(attempted.map((batch) => [batch.index, batch.attempts]));
    // Those a stopped run never started (NIC-2480) cost nothing, as the reconciler has it.
    const neverStarted = new Set<number>();
    for (const { index } of dispatchedBatches(manifest)) {
      const record = await deps.store.getText(runKeys(runId).batchNeverStarted(index));
      if (record === NEVER_STARTED) neverStarted.add(index);
    }
    const dispatched = dispatchedBatches(manifest)
      .filter((batch) => !personal.has(batch.index) && !neverStarted.has(batch.index))
      .map((batch): DispatchedBatch => {
        // Attempts whose output a later one replaced were paid for too (NIC-1467).
        return { ...batch, ...attemptSpend(attemptsOf.get(batch.index) ?? []) };
      });
    if (personal.size > 0) {
      deps.log("spend leaves out batches on a PR author's own token", {
        runId,
        batches: personal.size,
      });
    }
    if (dispatched.length === 0) {
      // Nothing the deployment paid for: settle at nothing, so the reservation doesn't count.
      // No review batch of its own either, so it adds nothing to the average (NIC-1672).
      if (personal.size + neverStarted.size > 0) {
        await spend.store.settle(runId, 0, { costUsd: 0, batches: 0 });
      }
      return;
    }
    const { costUsd, ownKeyUsd, review } = await settledCost(
      deps.store,
      runId,
      dispatched,
      new Set(manifest.review.jobs.map((job) => job.index)),
      spend,
    );
    const caps = await alertCaps(
      spend,
      (message, fields) => deps.log(message, { runId, ...fields }),
      manifest.review.config.budgets,
    );
    const settled = await spend.store.settle(runId, costUsd, review, ownKeyUsd);
    if (settled === undefined) return;
    deps.log("spend settled", {
      runId,
      costUsd: Number(costUsd.toFixed(4)),
      estimateUsd: Number(settled.reservedUsd.toFixed(4)),
    });
    if (settled.wasSettled) return;
    await spendAlerts(
      spend.store,
      { repo, addedUsd: costUsd, ownKeyUsd },
      caps,
      new Date(),
      (message, fields) => deps.log(message, fields),
    );
  } catch (error) {
    deps.log("spend not settled", {
      runId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * What the run's review batches cost, as their harnesses reported it: each output's cost, plus
 * that of the attempts whose output a later attempt replaced (`replacedAttempts`, NIC-1467).
 */
function costOf(report: ReviewReport, attempted: readonly AttemptedBatch[]): number | undefined {
  const attemptsOf = new Map(attempted.map((batch) => [batch.index, batch.attempts]));
  const costs = report.batches.flatMap((batch) => [
    ...(batch.usage?.costUsd === undefined ? [] : [batch.usage.costUsd]),
    ...replacedAttempts(attemptsOf.get(batch.index) ?? []).flatMap((attempt) =>
      attempt.usage.costUsd === undefined ? [] : [attempt.usage.costUsd],
    ),
  ]);
  return costs.length === 0 ? undefined : costs.reduce((sum, cost) => sum + cost, 0);
}

/**
 * A finding to follow: one of our records, with its status when it's one `standing` may move
 * (open or outdated). Closed ones (resolved or declined by a person) have none.
 */
type TrackedRecord = Omit<FindingRecord, "status"> & { status?: FindingRecord["status"] };

/** A file's names now: at head, for new-side findings; at today's merge base, for old-side ones. */
interface Names {
  nameAtHead: (path: string) => string;
  /**
   * An old-side finding's file at today's merge base: its recorded base-side name, followed
   * through the base's renames since the base its commit had, when that's known. Rows recorded
   * without a base-side name go through their head name.
   */
  baseNow: (record: TrackedRecord) => string;
}

/**
 * The findings to follow to the new head: those `followAll` picks, and the rest only while the
 * PR still changes their file: a new-side one's file at head (`names.nameAtHead`), an old-side
 * one's base file (`names.baseNow`). Findings on files the PR left alone stay as they are,
 * which keeps the work from growing with the PR's age.
 */
function toTrack<T extends TrackedRecord>(
  records: readonly T[],
  { atHead, changedBase }: PrPaths,
  followAll: (record: T) => boolean,
  names: Names,
): T[] {
  return records.filter(
    (record) =>
      followAll(record) ||
      (record.side === "RIGHT"
        ? atHead.has(names.nameAtHead(record.path))
        : changedBase.has(names.baseNow(record))) ||
      // Or one of a merged finding's other places (NIC-1220), on its side.
      (record.alsoAt ?? []).some((place) =>
        place.side === "RIGHT"
          ? atHead.has(names.nameAtHead(place.path))
          : changedBase.has(names.baseNow({ ...record, path: place.path, basePath: undefined })),
      ),
  );
}

/**
 * What following findings needs to know about their commits and files' names, read once: which
 * commits are here, the base each old-side finding's commit had, the names files have now (two
 * maps, never mixed: head names for new-side findings, merge-base names for old-side ones, so an
 * old-side finding's base file never takes a name only head has), each such base's names, and
 * each commit's file list to head (for `trackLines` to reuse).
 */
interface History extends Names {
  present: ReadonlySet<string>;
  /** Each old-side finding's commit's merge base with today's; "" without shared history. */
  raisedBase: ReadonlyMap<string, string>;
  /** For each such base, a merge-base name's name at that base. */
  nameAtBase: ReadonlyMap<string, ReadonlyMap<string, string>>;
  /** Each present commit's file list to head. */
  since: ReadonlyMap<string, RawDiff>;
}

/**
 * Names from the PR's diff alone (merge base to head): each file's head name under its own and
 * its base-side name. Enough to tell which findings need their commits' history to be placed.
 * A path the PR deletes isn't placed: against the merge base, a file rewritten and then renamed
 * shows as deleted plus added, though it's a rename since the finding's commit. Its history says
 * where it went, or that it's gone.
 */
function prNames(changes: readonly ChangedPath[]): Map<string, string> {
  // New-side names only: what each file is called at head.
  const names = new Map<string, string>();
  for (const file of changes) if (file.status !== "deleted") names.set(file.path, file.path);
  for (const file of changes) {
    if (file.oldPath !== undefined && file.status !== "deleted" && !names.has(file.oldPath)) {
      names.set(file.oldPath, file.path);
    }
  }
  return names;
}

/**
 * Old-side names from the PR's diff alone: a base-side file's name at today's merge base, under
 * its name at head (a rename the PR makes) and its own. Paths the PR adds aren't base files.
 */
function prBaseNames(changes: readonly ChangedPath[]): Map<string, string> {
  const names = new Map<string, string>();
  for (const file of changes) {
    if (file.status !== "added") names.set(file.path, file.oldPath ?? file.path);
  }
  for (const file of changes) {
    if (file.oldPath !== undefined && !names.has(file.oldPath)) {
      names.set(file.oldPath, file.oldPath);
    }
  }
  return names;
}

/** The PR's diff alone, as `Names`: before any history is read. */
function prOnlyNames(changes: readonly ChangedPath[]): Names {
  const head = prNames(changes);
  const base = prBaseNames(changes);
  return {
    nameAtHead: (path) => head.get(path) ?? path,
    baseNow: (record) => record.basePath ?? base.get(record.path) ?? record.path,
  };
}

/**
 * Reads `records`' history: whether their commits are here, the base each old-side one's commit
 * had, and the names their files have now. Head names come from the PR's renames (merge base to
 * head) and its renames since each finding's commit (that commit to head: one file list per
 * commit, reused to follow its lines). Merge-base names come from the PR's diff and the base's
 * renames since each such base (that base to today's merge base).
 */
async function readHistory(
  repo: Repo,
  records: readonly TrackedRecord[],
  changes: readonly ChangedPath[],
  mergeBase: string,
  headSha: string,
): Promise<History> {
  const names = prNames(changes);
  const nameAtHead = (path: string) => names.get(path) ?? path;
  const learn = (from: string, to: string) => {
    if (!names.has(from)) names.set(from, to);
  };
  // For rows recorded without a base-side name: the PR's base-side names, with the base's
  // renames learned below.
  const baseNames = prBaseNames(changes);
  const nameAtMergeBase = (path: string) => baseNames.get(path) ?? path;
  // For each finding's base, a name there's name at today's merge base.
  const movedSince = new Map<string, Map<string, string>>();

  // One check for every commit the findings were raised at.
  const present = await repo.hasCommits(records.map((record) => record.raisedAtSha));
  const followable = records.filter((record) => present.has(record.raisedAtSha));
  const raisedShas = [...new Set(followable.map((record) => record.raisedAtSha))];
  const sinceList = await pool(raisedShas, FOLLOW_AT_ONCE, (sha) => rawDiff(repo, sha, headSha));
  const since = new Map(raisedShas.map((sha, i) => [sha, sinceList[i] as RawDiff]));
  for (const raw of sinceList) {
    for (const file of pathsOf(raw)) {
      if (file.oldPath !== undefined && file.status !== "deleted") {
        learn(file.oldPath, nameAtHead(file.path));
      }
    }
  }
  // The base each old-side finding's commit had: its merge base with today's. Also for one with
  // an old-side place among its others (NIC-1220).
  const leftShas = [
    ...new Set(
      followable
        .filter((r) => r.side === "LEFT" || (r.alsoAt ?? []).some((p) => p.side === "LEFT"))
        .map((r) => r.raisedAtSha),
    ),
  ];
  const leftBases = await pool(leftShas, FOLLOW_AT_ONCE, async (sha) =>
    // No common history: exit 1, no output.
    (await repo.git(["merge-base", sha, mergeBase], { okExitCodes: [1] })).trim(),
  );
  const raisedBase = new Map(leftShas.map((sha, i) => [sha, leftBases[i] ?? ""]));
  const bases = [...new Set([...raisedBase.values()].filter((base) => base !== ""))];
  const baseMoves = await pool(bases, FOLLOW_AT_ONCE, (base) =>
    changedPaths(repo, base, mergeBase),
  );
  const nameAtBase = new Map<string, Map<string, string>>();
  for (const [i, base] of bases.entries()) {
    const earlier = new Map<string, string>();
    const later = new Map<string, string>();
    for (const file of baseMoves[i] ?? []) {
      if (file.oldPath === undefined || file.status === "deleted") continue;
      earlier.set(file.path, file.oldPath);
      later.set(file.oldPath, file.path);
      if (!baseNames.has(file.oldPath)) baseNames.set(file.oldPath, file.path);
    }
    nameAtBase.set(base, earlier);
    movedSince.set(base, later);
  }
  // Its recorded base-side name, followed through the base's renames since the base it was
  // raised on. Without that base (its commit is gone, or shares no history), it can't be
  // followed anyway: as recorded.
  const baseNow = (record: TrackedRecord) => {
    if (record.basePath === undefined) return nameAtMergeBase(record.path);
    const base = raisedBase.get(record.raisedAtSha) ?? "";
    return movedSince.get(base)?.get(record.basePath) ?? record.basePath;
  };
  return { present, raisedBase, nameAtHead, baseNow, nameAtBase, since };
}

/** Which of `paths` are files at `headSha` (one tree read). */
async function pathsAtHead(
  repo: Repo,
  headSha: string,
  paths: readonly string[],
): Promise<Set<string>> {
  const wanted = [...new Set(paths)];
  if (wanted.length === 0) return new Set();
  const out = await repo.git([
    "ls-tree",
    "-z",
    "--name-only",
    headSha,
    "--",
    ...wanted.map((path) => `:(literal)${path}`),
  ]);
  return new Set(out.split("\0").filter((path) => path !== ""));
}

/**
 * The files the PR changes: those at head (not deleted), by head name, and those on the base side
 * (not added), by merge-base name.
 */
interface PrPaths {
  atHead: ReadonlySet<string>;
  changedBase: ReadonlySet<string>;
}

function prPaths(changes: readonly ChangedPath[]): PrPaths {
  return {
    atHead: new Set(changes.flatMap((file) => (file.status === "deleted" ? [] : [file.path]))),
    changedBase: new Set(
      changes.flatMap((file) => (file.status === "added" ? [] : [file.oldPath ?? file.path])),
    ),
  };
}

/**
 * One of our recorded findings as an earlier finding at `place` (its recorded one by default),
 * `followed` there from the commit it was raised at, or not. A merged finding (NIC-1220) has
 * its other places followed to this head in `alsoAt`; `startLine`, when given, is the range's
 * start at `place` (one of those other places, when its own line is gone).
 */
function recordToEarlier(
  record: TrackedRecord,
  place: LineRef = { path: record.path, line: record.line },
  followed = true,
  merged: { alsoAt: readonly FindingPlace[]; startLine?: number | undefined } = { alsoAt: [] },
): EarlierFinding {
  const shift = place.line - record.line;
  let startLine = record.startLine === undefined ? undefined : record.startLine + shift;
  // At another of a merged finding's places (NIC-1220): that place's own range.
  if ("startLine" in merged) startLine = merged.startLine;
  return {
    finding: {
      rule_category: record.ruleCategory,
      severity: record.severity,
      path: place.path,
      line: place.line,
      side: record.side,
      ...(startLine === undefined || startLine < 1 ? {} : { start_line: startLine }),
      title: record.title,
      body: record.body,
      // Not kept, and never shown: this is a stand-in, not quoted code. An earlier finding is only
      // counted, listed and matched, or posted again without it when it's more severe (NIC-2120).
      evidence: record.title,
    },
    fingerprint: record.fingerprint,
    ...(record.githubCommentId === undefined ? {} : { commentId: record.githubCommentId }),
    ...(merged.alsoAt.length === 0 ? {} : { alsoAt: merged.alsoAt }),
    ...(followed ? {} : { followed: false }),
  };
}

/** How many commits' lines are followed at once. */
const FOLLOW_AT_ONCE = 4;

/**
 * Splits the PR's tracked findings into those standing at `headSha`, moved to where their lines
 * are now, and those whose lines don't exist there (changed, deleted, or the PR no longer
 * changes the file). Open findings that no longer stand are `outdated`; outdated ones that stand
 * again, such as after a fix is reverted, are `reopened`.
 *
 * A finding on the old side is on a line the PR deletes. It's followed from the base the PR had
 * when it was raised (its merge base with today's) to today's merge base, and stands while the
 * PR still deletes that line. When the commit a finding was raised at is gone (force-pushed
 * away) or shares no history with the base, its lines can't be followed exactly, so it doesn't
 * stand: an open one goes outdated. Only open ones go `outdated` and only outdated ones are
 * `reopened`; a record with no status (a closed one) just stands or not.
 *
 * An open one in the review body on a file the PR doesn't change (`outside`, NIC-1767) stands
 * while its line is at head, as followed from its commit (NIC-1774): the PR not changing its
 * file is what it's about.
 */
async function standing(
  repo: Repo,
  records: readonly TrackedRecord[],
  mergeBase: string,
  headSha: string,
  history: History,
  { atHead }: PrPaths,
  prDiff: RawDiff,
  outside: (record: TrackedRecord) => boolean = () => false,
): Promise<{ open: (EarlierFinding & { id: string })[]; outdated: string[]; reopened: string[] }> {
  if (records.length === 0) return { open: [], outdated: [], reopened: [] };
  // A base-side file's name at head (a deleted one keeps its own).
  const fromBase = new Map(
    pathsOf(prDiff).flatMap((file) =>
      file.status === "added" ? [] : [[file.oldPath ?? file.path, file.path]],
    ),
  );
  const refs = (list: readonly TrackedRecord[], path: (record: TrackedRecord) => string) =>
    list.map((record) => ({ path: path(record), line: record.line }));

  const { present, raisedBase, baseNow, nameAtBase, since } = history;
  const followable = records.filter((record) => present.has(record.raisedAtSha));

  // Where each finding is now. Undefined: its line is gone. Not in the map: it can't be
  // followed (the commit it was raised at is gone, or shares no history with the base).
  const at = new Map<TrackedRecord, LineRef | undefined>();
  // New-side lines: from the head they were raised at to this head (renames followed).
  const right = followable.filter((record) => record.side === "RIGHT");
  // A merged finding's other new-side places (NIC-1220), followed with it: where each is now.
  const othersAt = new Map<TrackedRecord, FindingPlace[]>();
  await pool(
    [...Map.groupBy(right, (record) => record.raisedAtSha)],
    FOLLOW_AT_ONCE,
    async ([sha, group]) => {
      const others = group.flatMap((record) =>
        (record.alsoAt ?? [])
          .filter((place) => place.side === "RIGHT")
          .map((place) => ({ record, place })),
      );
      const moved = await trackLines(
        repo,
        sha,
        headSha,
        [
          ...refs(group, (record) => record.path),
          ...others.map(({ place }) => ({ path: place.path, line: place.line })),
        ],
        since.get(sha),
      );
      for (const [i, record] of group.entries()) at.set(record, moved[i]);
      for (const [i, { record, place }] of others.entries()) {
        const now = moved[group.length + i];
        if (now === undefined) continue;
        const start =
          place.start_line === undefined ? undefined : place.start_line + now.line - place.line;
        const list = othersAt.get(record) ?? [];
        list.push({
          path: now.path,
          line: now.line,
          ...(start === undefined || start < 1 ? {} : { start_line: start }),
          side: "RIGHT",
        });
        othersAt.set(record, list);
      }
    },
  );
  // Old-side lines: from the base the PR had when they were raised to today's merge base, by
  // their name at that base; one diff per such base. They stand while the PR still deletes
  // that line, so only the patches of the files they end up in are read.
  // A merged finding's old-side places (NIC-1220) are followed the same way, from its base.
  type LeftRef = { record: TrackedRecord; other?: FindingPlace };
  const leftRefs: LeftRef[] = followable
    .filter((record) => raisedBase.get(record.raisedAtSha) !== "")
    .flatMap((record) => [
      ...(record.side === "LEFT" ? [{ record }] : []),
      ...(record.alsoAt ?? [])
        .filter((other) => other.side === "LEFT")
        .map((other) => ({ record, other })),
    ]);
  const leftPlaces = new Map<LeftRef, LineRef | undefined>();
  await pool(
    [...Map.groupBy(leftRefs, (ref) => raisedBase.get(ref.record.raisedAtSha) ?? "")],
    FOLLOW_AT_ONCE,
    async ([base, group]) => {
      // Old-side names only: never a name only head has. Its recorded base-side name is its
      // name at that base; rows without one go back from today's.
      const atBase = ({ record, other }: LeftRef) => {
        if (other === undefined && record.basePath !== undefined) return record.basePath;
        const merged = baseNow(
          other === undefined ? record : { ...record, path: other.path, basePath: undefined },
        );
        return nameAtBase.get(base)?.get(merged) ?? merged;
      };
      const moved = await trackLines(
        repo,
        base,
        mergeBase,
        group.map((ref) => ({ path: atBase(ref), line: ref.other?.line ?? ref.record.line })),
      );
      for (const [i, ref] of group.entries()) leftPlaces.set(ref, moved[i]);
    },
  );
  const leftPaths = [...leftPlaces.values()].flatMap((place) =>
    place === undefined ? [] : [place.path, fromBase.get(place.path) ?? place.path],
  );
  const patches =
    leftPaths.length === 0
      ? []
      : await diffCommits(repo, mergeBase, headSha, {
          paths: [...new Set(leftPaths)],
          raw: prDiff,
        });
  // The lines the PR deletes, by base file.
  const deletedLines = new Map(
    patches.map((file) => [
      file.oldPath ?? file.path,
      new Set(
        file.hunks.flatMap((hunk) =>
          hunk.lines.flatMap((line) =>
            line.kind === "del" && line.oldLine !== undefined ? [line.oldLine] : [],
          ),
        ),
      ),
    ]),
  );
  for (const [{ record, other }, place] of leftPlaces) {
    // Stands only while the PR still deletes that line, under the file's name at head.
    const deleted = place !== undefined && deletedLines.get(place.path)?.has(place.line);
    const now =
      deleted === true && place !== undefined
        ? { path: fromBase.get(place.path) ?? place.path, line: place.line }
        : undefined;
    if (other === undefined) {
      at.set(record, now);
    } else if (now !== undefined) {
      const start =
        other.start_line === undefined ? undefined : other.start_line + now.line - other.line;
      const list = othersAt.get(record) ?? [];
      list.push({
        ...now,
        ...(start === undefined || start < 1 ? {} : { start_line: start }),
        side: "LEFT",
      });
      othersAt.set(record, list);
    }
  }
  const open: (EarlierFinding & { id: string })[] = [];
  const outdated: string[] = [];
  const reopened: string[] = [];
  for (const record of records) {
    const isLeft = record.side === "LEFT";
    // Not in `at`: it can't be followed exactly, so it doesn't stand.
    let place = at.get(record);
    if (place !== undefined && !isLeft && !atHead.has(place.path)) {
      if (record.status !== "open" || !outside(record)) place = undefined;
    }
    // A merged finding (NIC-1220) stands while any of its places does: a fix at one place
    // leaves the issue open at the others, at the first of them.
    // An old-side place stands while the PR deletes its line, as the finding's own does.
    const others = (othersAt.get(record) ?? []).filter(
      (other) => other.side === "LEFT" || atHead.has(other.path),
    );
    let merged: Parameters<typeof recordToEarlier>[3] = { alsoAt: others };
    // It moves only to a place on its own side, which its record keeps.
    const next = others.find((other) => other.side === record.side);
    if (place === undefined && at.has(record) && next !== undefined) {
      place = { path: next.path, line: next.line };
      merged = { alsoAt: others.filter((other) => other !== next), startLine: next.start_line };
    }
    if (place === undefined) {
      if (record.status === "open") outdated.push(record.id);
      continue;
    }
    if (record.status === "outdated") reopened.push(record.id);
    // Followed to its place now.
    open.push({ ...recordToEarlier(record, place, true, merged), id: record.id });
  }
  return { open, outdated, reopened };
}

function withoutId({ id: _id, ...entry }: EarlierFinding & { id: string }): EarlierFinding {
  return entry;
}

/**
 * Whether a decision clears our earlier request for changes (NIC-1744): it posts a COMMENT and
 * counts no open blocking finding, so it wouldn't request changes itself. Never a skipped
 * decision (the head moved): it posts COMMENT whatever its findings.
 */
export function clearsChangesRequested(decision: ReviewDecision): boolean {
  return (
    decision.event === "COMMENT" && decision.outcome !== "skipped" && decision.counts.blocking === 0
  );
}

/**
 * Whether our approval of this same commit goes (NIC-2453): the decision is a comment, for
 * something LGTMoose knows now that means it wouldn't approve. Not when the run only waits (a
 * draft, a full review), didn't finish, or couldn't tell: an inconclusive check, or another
 * reviewer's comment whose thread may be resolved. Nor for `gate.approve: false` alone, whose clean
 * decision still passes. A request for changes replaces the approval on GitHub by itself.
 */
export function withdrawsApproval(
  report: Pick<ReviewReport, "decision" | "openCounts" | "others" | "ticketGaps">,
  checks: readonly Pick<SettledCheck, "effect" | "result">[] = [],
  threadsUnread = false,
): boolean {
  const { decision, openCounts, others, ticketGaps } = report;
  if (decision.outcome !== "comment") return false;
  return (
    decision.holds.includes("prompt_injection") ||
    // Nothing blocks, so other reviewers' comments counted here are all should-fix ones.
    openCounts.should_fix > (threadsUnread ? others : 0) ||
    ticketGaps > 0 ||
    checks.some(({ effect, result }) => effect === "should_fix" && result === "fail")
  );
}

/**
 * The post step: reads the prepared review and every batch's output, finishes the review
 * (placement, duplicates, decision, summary) and posts it: one review, the check run, the
 * summary comment and the status label. In shadow mode the poster records instead.
 *
 * A stopped execution's post task keeps running (it waits for a task token, so a stop can't
 * cut it short). So before its first write to GitHub it checks that the run still counts:
 * `running()` (its execution isn't stopped), and the PR still open at the run's head. If not,
 * it posts no review, check run, summary or label and marks the run superseded. It still
 * answers the replies it settled, whose findings settling may have closed. Once it has written
 * anything it records what it posted; `succeedRun` leaves the PR's record to a newer run that
 * has already posted.
 *
 * Our findings from earlier runs that are still open count towards the decision; those whose
 * lines are gone are marked outdated, and outdated ones whose lines are back are reopened. An
 * incremental run that found nothing new, and whose decision is the review event, label and
 * held sentence already on the PR (for an approval, one that still stands), posts no review, but still
 * updates the check run, the summary and the label, and records the head as reviewed.
 */
export async function post(
  deps: ControlDeps,
  runId: string,
  options: PostOptions = {},
): Promise<PostOutput> {
  const output = await postRun(deps, runId, options);
  // The run's check run, if this run didn't write its decision there (NIC-1755): stale, stopped,
  // covered by another run's review, or one that posts no decision (it only answered).
  let end: CheckRunEnd = "no_decision";
  if (output.stale === "head_moved") end = "superseded";
  else if (output.stale !== undefined) end = "stopped";
  await endCheckRun(deps, { runId }, end, undefined, output.stale === "base_changed");
  // Ended, after every write: what this run took and left unanswered is free for the next run
  // (NIC-1210). Until now a retry of this step could still answer it. Best effort: left held,
  // the claim lapses (`CLAIM_LAPSES_AFTER_MS`).
  try {
    await deps.replies?.release?.({ runId });
  } catch (error) {
    deps.log("claimed replies not released", {
      runId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
  return output;
}

/** `post`, up to freeing what the run took. */
async function postRun(
  deps: ControlDeps,
  runId: string,
  options: PostOptions,
): Promise<PostOutput> {
  const running = options.running ?? (async () => true);
  const attempt = options.attempt ?? { id: randomUUID(), taskArn: undefined };
  const taskStatus = options.taskStatus ?? (async () => TASK_MISSING);
  const executionStatus = options.executionStatus ?? (async () => undefined);
  const stopped = options.stopped === true;
  // This attempt's number, counted before anything can fail: an attempt that dies early still
  // counts, so the last one is known for what it is.
  // Unknown when it can't be counted: then the retry count, or nothing, says which it is.
  const attemptNumber =
    attempt.number ??
    (await countAttempt(deps, runId).catch((error: unknown) => {
      deps.log("post attempt not counted", {
        runId,
        error: error instanceof Error ? error.message : String(error),
      });
      return undefined;
    }));
  const run = await deps.runs.getRun(runId);
  if (run === undefined) throw new Error(`No review run ${runId}.`);
  const keys = runKeys(runId);
  const preparedText = await deps.store.getText(keys.prepared);
  if (preparedText === undefined) throw new Error(`Run ${runId} has no prepared review.`);
  // Written by this run's own prepare step with the control task's role; still shape-checked.
  const manifest = readManifest(preparedText);
  // Renamed since the run was prepared (NIC-2510): its records and its claims go by the new name.
  const { target: from } = manifest.review;
  const [owner = "", repo = ""] = underName(`${from.owner}/${from.repo}`, run.repo).split("/");
  manifest.review.target = { ...from, owner, repo };
  if (manifest.conversationOnly === true) {
    // Its judge and explainer batches ran: settle them as for any run (NIC-1079).
    const { target } = manifest.review;
    await settleSpend(deps, runId, manifest, `${target.owner}/${target.repo}`);
    return postConversation(deps, runId, run, manifest, { attempt, taskStatus, stopped });
  }
  const prepared = manifest.review;
  const categoryOf = await categoriesOf(prepared);
  const readOutcomes = (
    await Promise.all(
      prepared.jobs
        .filter((job) => job.prompt !== undefined)
        .map((job) => readOutcome(deps.store, runId, job.index, categoryOf)),
    )
  ).filter((outcome): outcome is BatchOutcome => outcome !== undefined);
  let outcomes = readOutcomes;
  // The batches, verifier runs included, that ended on their author's credentials as the
  // workflow recorded (`recordWaitedOnAuthor`): only these say they wait on the author.
  const waited = async (indexes: readonly number[]) =>
    (
      await Promise.all(
        indexes.map(async (index) =>
          (await waitedOnAuthor((key) => deps.store.getText(key), runId, index)) ? [index] : [],
        ),
      )
    ).flat();
  // Only the review's own batches: a judge, explain, ticket or recheck batch that waited reviews
  // no code, so it neither makes the review wait nor says the lookup failed.
  const reviewIndexes = new Set(prepared.jobs.map((job) => job.index));
  const waitedBatches =
    manifest.authorOnly === undefined
      ? []
      : await waited(manifest.authorOnly.batches.filter((index) => reviewIndexes.has(index)));
  const person = manifest.authorOnly?.person;
  const authorLimitedUntil =
    waitedBatches.length === 0 || person === undefined
      ? undefined
      : await limitedUntil(deps.store, person, Date.now(), deps.authorCredentials);
  // The lookup of the author's credentials failed (`authorOnly.unchecked`): a review that waits
  // on them says so, since they may have stored none.
  const uncheckedNotice =
    manifest.authorOnly?.unchecked === true && waitedBatches.length > 0
      ? UNCHECKED_CREDENTIALS_NOTICE
      : undefined;
  let verifiedCarried = prepared.carried;
  let verificationNotice: string | undefined;
  if (manifest.verification !== undefined) {
    const verdicts = new Map(
      await Promise.all(
        manifest.verification.runs.map(
          async (run) => [run.index, await readVerdicts(deps.store, runId, run.index)] as const,
        ),
      ),
    );
    const applied = applyVerification(
      outcomes,
      prepared.carried,
      manifest.verification,
      verdicts,
      new Set(
        manifest.authorOnly?.person === undefined
          ? []
          : await waited(manifest.verification.runs.map((run) => run.index)),
      ),
    );
    if (applied === undefined) {
      deps.log("verifier not applied: findings moved", { runId });
    } else {
      outcomes = applied.outcomes;
      verifiedCarried = applied.carried;
      verificationNotice = applied.notice;
    }
  }

  const { target, pr, config } = prepared;
  const pull: PullRef = { owner: target.owner, repo: target.repo, pull: target.number };
  const github = await deps.github(manifest.installationId);
  const poster = github.poster(runId, pull);
  await relinkOwnFindings(deps, github, target, run.pullRequestId, runId);
  // What people did to our comments' threads first: a resolved one takes its finding out of the
  // decision, and one unresolved again puts it back. If the threads can't be read, findings
  // stay as they are.
  // Read once: also tells which of other reviewers' threads are resolved. Unread, none counts as
  // resolved, so their comments all hold (NIC-2291), and the summary says so.
  let threads: Awaited<ReturnType<typeof github.threads.reviewThreads>> | undefined;
  // Our blocking or protected findings whose thread is resolved, but not by someone it counts
  // for (`resolutionHeld`): they stay open, and the summary says so.
  const heldResolutions = new Set<string>();
  // Those the PR's author declined or resolved this run, which didn't count (NIC-1202).
  const authorDeclined = new Map<string, FindingBlocker>();
  // Why each open finding can't close yet (NIC-1202): for the summary, by fingerprint, and saved
  // with the findings.
  let blockers: RunBlocker[] = [];
  // When they were read, which they're stamped with: prepare's read, or for a run prepared
  // before it was kept, this step's, before anything below reads them.
  const findingsReadAt =
    manifest.findingsReadAt ?? (await deps.findings.clock?.()) ?? new Date().toISOString();
  // Works them out again for the recheck's closes that go through (set once the plan is made).
  let blockersFor: (applied: ReadonlySet<string>) => typeof blockers = () => blockers;
  const authorDecline = liveAuthorDecline(deps, github.reader, target, pr.author);
  try {
    threads = await github.threads.reviewThreads(target);
    const before = await deps.findings.trackedFindings(run.pullRequestId);
    const byComment = new Map(
      before.flatMap((record) =>
        record.githubCommentId === undefined ? [] : [[record.githubCommentId, record] as const],
      ),
    );
    const permission = memo(async (login: string) =>
      github.permission === undefined ? "none" : github.permission(target, login),
    );
    const counted: typeof threads = [];
    for (const thread of threads) {
      const record =
        thread.firstCommentId === undefined ? undefined : byComment.get(thread.firstCommentId);
      const held =
        thread.resolved && record !== undefined
          ? await resolutionHeld(
              record,
              thread.resolvedBy,
              pr.author,
              permission,
              async () => (await authorDecline()).allowed,
            )
          : undefined;
      if (held === undefined || record === undefined) {
        counted.push(thread);
      } else {
        heldResolutions.add(record.id);
        deps.log("review thread resolution held", { runId, findingId: record.id, reason: held });
        // The PR's author resolved it, which didn't count (NIC-1202).
        const detail = authorDeclineDetail(record.ruleCategory, held);
        if (detail !== undefined) {
          authorDeclined.set(record.id, { reason: "needs_other_decline", detail });
        }
      }
    }
    const synced = await deps.findings.syncThreads(run.pullRequestId, counted, pr.headSha);
    if (synced.resolved + synced.unresolved > 0) deps.log("review threads", { runId, ...synced });
  } catch (error) {
    deps.log("review threads unread", {
      runId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
  // People's replies on our findings, as the reply judge read them: the findings they close are
  // closed before the decision, so it counts them closed. What to write on GitHub waits for the
  // claim, below.
  const replied = await settleRunReplies(deps, runId, manifest, {
    prAuthor: pr.author,
    authorDecline,
    permission: memo(async (login: string) =>
      github.permission === undefined ? "none" : github.permission(target, login),
    ),
    threadId: (firstCommentId) =>
      threads?.find((thread) => thread.firstCommentId === firstCommentId)?.id,
    pullRequestId: run.pullRequestId,
    stopped,
    ...(await slugOf(github)),
  });
  // Findings raised in shadow mode that nobody answered have no thread anyone could see, reply
  // to or resolve (NIC-1141). A live run retires them before deciding, so they don't count; a
  // review that raises one again posts it as new. A retry finds none left to retire.
  const retiredNow =
    deps.shadow === true || deps.findings.retireShadowFindings === undefined
      ? 0
      : await deps.findings.retireShadowFindings(run.pullRequestId, pr.headSha);
  if (retiredNow > 0) deps.log("shadow findings retired", { runId, count: retiredNow });
  // The summary's note: those retired since the PR's last full review, from the stored state.
  // `finishReview` leaves out those this run raises again, so every summary says the same until
  // a full review runs or they're raised again.
  const shadowRetired = (await deps.findings.retiredShadowFindings?.(run.pullRequestId)) ?? [];
  const records = await deps.findings.trackedFindings(run.pullRequestId);
  // Which credential each batch ran on, read once: the summary's usage line (NIC-1507) and the
  // spend ledger (`settleRun`) both go by it. The batches have all ended by now.
  const readAttempted = await attemptedBatches(deps, runId, manifest);
  const attempted = readAttempted ?? [];
  const usage = summaryUsage(deps, attempted);
  const batches = batchesByRole(attempted);
  const work = await deps.workDir();
  let report: ReviewReport;
  let latest: Awaited<ReturnType<typeof github.reader.pull>>;
  let outdated: string[];
  let reopened: string[];
  let recheckPlan: RecheckPlan | undefined;
  // Findings whose cited line is gone at head (NIC-1124): only money or security ones at
  // should-fix or above count towards the decision (NIC-1769).
  let outdatedNow = new Set<string>();
  // The report before the recheck's fixes were counted closed: for a run that won't close them.
  let reportOpen: ReviewReport | undefined;
  /** The review this run finishes no longer counts (`stillFinishes`): it's incomplete. */
  let earlierGone = false;
  /** The earlier full review this run may count on, though the PR changed since (NIC-2610). */
  let sinceFull: ReadSinceFull | undefined;
  // To make the decision again once the claims are held, should the recheck saved by then
  // differ from this attempt's plan: the findings it can close, and the report from them.
  let stillOpen: (EarlierFinding & { id: string })[] = [];
  // The named checks the decision settled (NIC-1241), recorded once it's posted.
  let settledChecks: SettledCheck[] | undefined;
  // Whether an other reviewer's comment may be resolved after all: no thread was read, or its own
  // is among those a partial read left out (NIC-2295).
  let threadsUnread: "all" | "some" | undefined;
  // What a later decision needs of a review of the code, here (NIC-2408) or at a later head
  // (NIC-2418).
  let kept: Parameters<ControlDeps["runs"]["succeedRun"]>[1]["kept"];
  let finishWith:
    | ((
        open: (EarlierFinding & { id: string })[],
        closing: ReadonlySet<string>,
      ) => Promise<ReviewReport>)
    | undefined;
  try {
    // Blobs only, for the cited code: no checkout.
    const repo = await deps.clone({
      url: deps.cloneUrl(target.owner, target.repo),
      dir: work.dir,
      headSha: pr.headSha,
      otherShas: [pr.baseSha],
      token: await github.token(),
      checkout: "none",
    });
    let earlier: Awaited<ReturnType<typeof standing>> = { open: [], outdated: [], reopened: [] };
    // Findings a person resolved or declined: followed to this head like the others (renames
    // included), so a re-raise is matched at their place now. Those whose line is gone or can't
    // be followed are matched by fingerprint and comment ID only.
    const closedRecords = await deps.findings.closedFindings(run.pullRequestId);
    const closedIds = new Set(closedRecords.map((record) => record.id));
    let closed: EarlierFinding[] = closedRecords.map((record) =>
      recordToEarlier(record, undefined, false),
    );
    // The files the PR changes that head has (deleted ones left out), as the recheck reads them.
    let changedAtHead: ReadonlySet<string> = new Set();
    // The open findings outside the diff (NIC-1774), by ID, as the recheck tells them apart.
    let outsideIds: ReadonlySet<string> = new Set();
    if (records.length + closedRecords.length > 0) {
      // Which files the PR changes: names only, no patches or contents.
      const prDiff = await rawDiff(repo, prepared.mergeBase, pr.headSha);
      const changes = pathsOf(prDiff);
      // Open ones are always followed; outdated and closed ones only while the PR still changes
      // their file (a new-side one's at head, an old-side one's base file). One whose commit is
      // gone can't be followed exactly and doesn't stand; closed ones are never marked outdated
      // or reopened.
      const followAll = (record: TrackedRecord) => record.status === "open";
      const candidates: TrackedRecord[] = [...records, ...closedRecords];
      // The PR's own renames tell most findings' files apart. One whose recorded file is neither
      // in the PR under some name nor at head under that name was renamed (by the PR since, or
      // by the base) or is gone: its commit's history says which.
      const paths = prPaths(changes);
      changedAtHead = paths.atHead;
      const { changedBase } = paths;
      const known = prNames(changes);
      const prOnly = prOnlyNames(changes);
      // The file a finding is on: at head for a new-side one, on the base side for an old-side.
      const fileOf = (record: TrackedRecord) =>
        record.side === "RIGHT" ? record.path : (record.basePath ?? record.path);
      const unplaced = candidates.filter((record) =>
        record.side === "RIGHT"
          ? !known.has(record.path)
          : !changedBase.has(prOnly.baseNow(record)),
      );
      const atHead = await pathsAtHead(repo, pr.headSha, unplaced.map(fileOf));
      const needHistory = unplaced.filter((record) => !atHead.has(fileOf(record)));
      const byName = toTrack(candidates, paths, followAll, prOnly);
      const read = [...new Set([...byName, ...needHistory])];
      // The commits those findings were raised at: one request.
      await repo.fetchCommits(read.map((record) => record.raisedAtSha));
      const history = await readHistory(repo, read, changes, prepared.mergeBase, pr.headSha);
      const tracked = toTrack(read, paths, followAll, history);
      // The PR's files by either name, deleted ones too: a finding outside them that names one
      // is in the review body (NIC-1767) and stands while its line does (NIC-1774).
      const changedNames = new Set(
        changes.flatMap((file) =>
          file.oldPath === undefined ? [file.path] : [file.path, file.oldPath],
        ),
      );
      outsideIds = new Set(
        records.flatMap((record) =>
          record.status === "open" && isOutsideDiff(record, changedNames) ? [record.id] : [],
        ),
      );
      const all = await standing(
        repo,
        tracked,
        prepared.mergeBase,
        pr.headSha,
        history,
        paths,
        prDiff,
        (record) => isOutsideDiff(record, changedNames),
      );
      const followed = new Map(
        all.open.filter((entry) => closedIds.has(entry.id)).map((entry) => [entry.id, entry]),
      );
      closed = closedRecords.map((record, i) => {
        const entry = followed.get(record.id);
        return entry === undefined ? (closed[i] as EarlierFinding) : withoutId(entry);
      });
      earlier = {
        open: all.open.filter((entry) => !closedIds.has(entry.id)),
        outdated: all.outdated,
        reopened: all.reopened,
      };
    }
    ({ outdated, reopened } = earlier);
    // Those whose cited line is gone (NIC-1124): outdated now, or by an earlier run and not
    // reopened. The decision gets them too: a money or security one at should-fix or above
    // still counts there (NIC-1769), at the place it was raised. Not a new-side one on a file
    // the PR no longer changes (reverted to the base, or deleted): the change it was about is
    // gone, and the recheck never picks it, so nothing could close it but a person.
    const reopenedIds = new Set(reopened);
    const outdatedIds = new Set([
      ...outdated,
      ...records.flatMap((record) =>
        record.status === "outdated" && !reopenedIds.has(record.id) ? [record.id] : [],
      ),
    ]);
    const outdatedEntries = records
      .filter(
        (record) =>
          outdatedIds.has(record.id) && (record.side === "LEFT" || changedAtHead.has(record.path)),
      )
      .map((record) => ({ ...recordToEarlier(record, undefined, false), id: record.id }));
    latest = await github.reader.pull(target);
    // Other reviewers' unresolved Critical, Major and bug comments on the files the PR changes,
    // read by this run or not (NIC-2206): open findings of theirs, counted and listed, never
    // posted. Their text is untrusted and goes nowhere but the severity check.
    const changed = prepared.prFiles ?? prepared.files;
    const others = otherReviewerFindings(prepared.comments, {
      paths: new Set(changed.flatMap((file) => (file.status === "deleted" ? [] : [file.path]))),
      resolved: new Set(
        (threads ?? []).flatMap((thread) =>
          thread.resolved && thread.firstCommentId !== undefined ? [thread.firstCommentId] : [],
        ),
      ),
      ...(prepared.ownLogin === undefined ? {} : { ownLogin: prepared.ownLogin }),
      ...(github.appId === undefined ? {} : { ourAppId: github.appId }),
      ourCommentIds: new Set(
        [...records, ...closedRecords].flatMap((record) =>
          record.githubCommentId === undefined ? [] : [record.githubCommentId],
        ),
      ),
    });
    const readThreads = new Set((threads ?? []).map((thread) => thread.firstCommentId));
    if (threads === undefined) {
      threadsUnread = "all";
    } else if (
      threads.partial === true &&
      others.some((other) => !readThreads.has(other.commentId))
    ) {
      threadsUnread = "some";
    }
    // Threads of findings closed as fixed after a reply don't stand for them: the reviewer raising
    // one again is a new finding, which reopens it.
    const fixedThreads = new Set((await deps.findings.fixedCommentIds?.(run.pullRequestId)) ?? []);
    const reviewed: PreparedReview =
      fixedThreads.size === 0
        ? { ...prepared, carried: verifiedCarried }
        : {
            ...prepared,
            carried: verifiedCarried,
            comments: prepared.comments.filter((comment) => {
              const root = comment.inReplyTo ?? comment.id;
              return root === undefined || !fixedThreads.has(root);
            }),
          };
    // Linked tickets' checklists (NIC-839): this run's, or ones kept from earlier runs here.
    const tickets =
      manifest.tickets === undefined
        ? undefined
        : await ticketReview(deps.store, runId, prepared, manifest.tickets);
    if (manifest.reviewedBefore === undefined) {
      kept = {
        mergeBase: prepared.mergeBase,
        ticketGaps: ticketGapCount(tickets?.tickets ?? []),
        ticketsInjected: (tickets?.injected ?? []).length > 0,
        baseRef: prepared.pr.baseRef,
        configSha256: configSha256(prepared.config),
      };
    }
    const checks =
      manifest.checks === undefined
        ? undefined
        : await namedCheckReview(deps.store, deps.namedChecks, runId, prepared, manifest.checks, {
            // A claims-only recheck (NIC-1206) keeps the head's last decision for a check its
            // batch didn't answer, unless a later one there wasn't recorded (NIC-2408).
            claimsOnly:
              manifest.reviewedBefore !== undefined &&
              manifest.checks.results === undefined &&
              (await lastDecisionStands(deps.namedChecks, deps.runs, prepared, run)),
          });
    settledChecks = checks;
    // The head's verification plan (NIC-1242), on a repository that opted in: advice for the
    // summary, never part of the decision.
    const verifyPlan =
      manifest.verifyPlan === undefined
        ? undefined
        : await verifyPlanFor(deps.store, runId, prepared, manifest.verifyPlan);
    // The walkthrough (NIC-1641), for the summary only: one that failed or doesn't validate is
    // left out, and the review posts without it.
    const walkthrough =
      manifest.walkthrough === undefined
        ? undefined
        : await readWalkthrough(deps.store, runId, manifest.walkthrough.index);
    // Open verify findings from runs with `verify.blocking` (NIC-1380): each blocks.
    const verifyBlocking = (await deps.findings.openVerifyBlocking?.(run.pullRequestId)) ?? 0;
    // Files the commit's review skipped and the config no longer does (NIC-2604) hold approval, but
    // take back none we gave this very commit.
    const unread = manifest.reviewedBefore === undefined ? undefined : manifest.skippedUnread;
    const approvalKept =
      unread?.onlyThese === true &&
      (await approvalStands(github.reader, target, run, prepared.pr.headSha));
    // The handle the summary's footer names (NIC-1119): the slug, else the first alias, else none.
    const handle = await commandHandle(deps, github);
    // A large PR is approved only after a full review of its head (NIC-1643). A claims-only run
    // never counts as one. A manifest from before the setting has no limit: no wait, as before.
    const largeLines = largeLinesOf(prepared.config.review, deps.fullBeforeApproval);
    const afterLargeChanges =
      fullBeforeApprovalOf(prepared.config.review, deps.fullBeforeApproval) ===
      "after_large_changes";
    // One that finishes a first or full review counts as that review once it's complete (NIC-2568).
    const fullRun =
      manifest.reviewedBefore === undefined &&
      (prepared.kind === "full" || manifest.restOf !== undefined);
    const needsFull = fullReviewRequired({
      changedLines: prepared.pr.changedLines,
      largeLines,
      fullRun,
      readBefore:
        fullRun || !isLargePr(prepared.pr.changedLines, largeLines)
          ? undefined
          : await fullReviewOfDiff(deps, github.reader, target, run.pullRequestId, prepared.pr),
    });
    // Then the reconciler queues none for this head, and the summary doesn't promise one (NIC-2581).
    const tried =
      needsFull &&
      (await deps.runs.fullReviewTried?.(run.pullRequestId, prepared.pr.headSha)) === true;
    const queued = isLargePr(prepared.pr.changedLines, largeLines)
      ? await fullReviewQueued(deps, {
          repo: `${target.owner}/${target.repo}`,
          number: target.number,
          pr: latest,
          settings: prepared.config.review,
          capped: manifest.spendCap !== undefined,
        })
      : undefined;
    const largePr =
      queued === undefined || !afterLargeChanges ? queued : { ...queued, mayCount: true as const };
    // Or though it changed since, as prepare found (NIC-2610), until `stillCounts` says otherwise.
    const { readSince } = manifest;
    const shown = new Set(shownWhole(prepared));
    if (needsFull && afterLargeChanges && readSince?.due.length === 0) sinceFull = readSince;
    // The last full review counts while the PR's change is the same (NIC-2116, prepare compared)
    // and no finding stopped counting since: read after `records`; `finish` adds what this run closes.
    const earlierFull = needsFull ? manifest.fullReviewOf : undefined;
    const closedSince =
      earlierFull !== undefined &&
      (await deps.findings.closedSinceFullReview?.(run.pullRequestId, earlierFull.runId)) !== false;
    // Read just now, not from the event: it may have been marked ready, or turned back into a
    // draft, while the run was going (NIC-2113). A retry keeps the hold an earlier attempt's review
    // was posted with: what it records must match that review, for the decision after it.
    const isDraft =
      latest.draft === true ||
      readProgress(await deps.store.getText(keys.posted)).decided?.holds.includes("draft") === true;
    // `closing`: those this run closes, outdated ones among them, left out of the decision.
    const finish = async (open: typeof earlier.open, closing: ReadonlySet<string> = new Set()) => {
      const closesNow = records.filter(
        ({ id, severity }) => severity !== "nit" && (closing.has(id) || outdated.includes(id)),
      );
      // Those this run closes are in files it was shown whole, or their files need another look. One
      // that the review before approval closes always needs it: what to read didn't count on that.
      const settled = closesNow.every(
        ({ path }) => manifest.rereadOnly !== true && shown.has(path),
      );
      const counts = settled ? sinceFull : undefined;
      if (counts !== undefined) {
        const made = await finishAs(open, closing, false, readSinceNotice(counts));
        // Each of those was read: its batch finished and none of its findings were cut.
        const read = new Set(made.reviewedNow);
        if ([...shown].every((path) => read.has(path))) return made;
      }
      const waitsForFull =
        needsFull && (earlierFull === undefined || closedSince || closesNow.length > 0);
      const earlierFullNotice =
        waitsForFull || earlierFull === undefined
          ? undefined
          : `The full review of ${earlierFull.headSha.slice(0, 7)} still counts: this pull request's change is the same.`;
      const due = closesNow.length === 0 ? (readSince?.due.length ?? 0) : 0;
      const files = due > 0 ? due : ("some" as const);
      const mayBeFiles = readSince !== undefined || earlierFull !== undefined;
      const orFiles = mayBeFiles ? { files } : {};
      return finishAs(
        open,
        closing,
        waitsForFull,
        earlierFullNotice,
        waitsForFull && afterLargeChanges ? orFiles : undefined,
      );
    };
    const finishAs = (
      open: typeof earlier.open,
      closing: ReadonlySet<string>,
      waitsForFull: boolean,
      earlierFullNotice: string | undefined,
      fullReviewOrFiles?: { files?: number | "some" },
    ) =>
      finishReview(repo, reviewed, outcomes, latest.headSha, {
        ...(isDraft ? { draft: true } : {}),
        ...(waitsForFull ? { fullReviewRequired: true } : {}),
        ...(tried ? { fullReviewTried: true } : {}),
        ...(fullReviewOrFiles === undefined ? {} : { fullReviewOrFiles }),
        ...(largePr === undefined ? {} : { largePr }),
        ...(tickets === undefined ? {} : { tickets }),
        ...(checks === undefined ? {} : { checks }),
        ...(verifyBlocking === 0 ? {} : { verifyBlocking }),
        ...(verifyPlan === undefined ? {} : { verifyPlan }),
        ...(walkthrough === undefined ? {} : { walkthrough }),
        ...(manifest.reviewedBefore === undefined
          ? {}
          : { reviewedBefore: approvalKept ? { complete: true } : manifest.reviewedBefore }),
        ...(unread === undefined
          ? {}
          : { skippedUnread: { files: unread.files, holds: !approvalKept } }),
        ...(manifest.restOf === undefined && manifest.skippedUnread === undefined
          ? {}
          : { restOnly: true as const }),
        ...(manifest.rereadOnly === true ? { rereadOnly: true as const } : {}),
        ...(earlierGone ? { earlierGone } : {}),
        ...(manifest.fromSha === undefined ? {} : { since: manifest.fromSha }),
        ...(manifest.spendCap === undefined
          ? {}
          : {
              spendCap: { batches: manifest.spendCap.batches, reason: manifest.spendCap.reason },
            }),
        // Batches recorded as having run out of their author's credentials; any other batch
        // with no output keeps its own error.
        ...(waitedBatches.length === 0
          ? {}
          : {
              waitedOnAuthor: {
                batches: waitedBatches,
                ...(authorLimitedUntil === undefined ? {} : { until: authorLimitedUntil }),
              },
            }),
        ...(manifest.notices === undefined &&
        earlierFullNotice === undefined &&
        verificationNotice === undefined &&
        uncheckedNotice === undefined
          ? {}
          : {
              notices: [
                ...(manifest.notices ?? []),
                ...(earlierFullNotice === undefined ? [] : [earlierFullNotice]),
                ...(verificationNotice === undefined ? [] : [verificationNotice]),
                ...(uncheckedNotice === undefined ? [] : [uncheckedNotice]),
              ],
            }),
        ...(shadowRetired.length > 0 ? { shadowRetired } : {}),
        fixedComments: prepared.comments.filter((comment) => !reviewed.comments.includes(comment)),
        ...(handle === undefined ? {} : { commandHandle: handle }),
        ...(deps.multiTenant === true ? { ackOrg: target.owner } : {}),
        ...(usage.length === 0 ? {} : { usage }),
        ...(batches.length === 0 ? {} : { batches }),
        earlier: open.map(withoutId),
        outdated: outdatedEntries.filter((entry) => !closing.has(entry.id)).map(withoutId),
        closed,
        stored: records.map((record) => ({
          fingerprint: record.fingerprint,
          severity: record.severity,
        })),
        others,
        ...(threadsUnread === undefined ? {} : { threadsUnread }),
        // One this run closes as fixed no longer counts.
        heldResolutions: [...heldResolutions].filter((id) => !closing.has(id)).length,
        ...(github.appId === undefined ? {} : { ourAppId: github.appId }),
        // NIC-1202: worked out below, once the recheck's verdicts are read.
        ...(blockers.length === 0
          ? {}
          : {
              // What the recheck said (NIC-2353) can tell more than the finding does, so, like
              // tickets' text, it's shown only on a repository GitHub says is private.
              blockers: new Map(
                blockers.map(({ fingerprint, blocker, recheck }) => [
                  fingerprint,
                  latest.repoPrivate === true && recheck ? { ...blocker, recheck } : blocker,
                ]),
              ),
            }),
      });
    report = await finish(earlier.open);
    // Fixes the judge saw are checked against this run's review, which read their files without
    // our comments on them: a re-raise keeps a finding open. Those that hold up are closed, and
    // the decision is made again without them.
    let judgedFixed = new Set<string>();
    if (replied !== undefined && replied.fixes.length > 0) {
      const fixed = new Set(
        await confirmFixes(replied.fixes, report, replied.writes, replied.close),
      );
      judgedFixed = fixed;
      deps.log("claimed fixes checked against the review", {
        runId,
        claimed: replied.fixes.length,
        closed: fixed.size,
        reraised: report.reraised.length,
        reviewed: report.reviewedNow.length,
      });
      if (fixed.size > 0)
        report = await finish(
          earlier.open.filter((entry) => !fixed.has(entry.id)),
          fixed,
        );
    }
    // Carried findings the recheck showed are fixed elsewhere (NIC-1120): the decision is made
    // again without them. They're closed once the claims are held and the run still counts.
    stillOpen = earlier.open.filter((entry) => !judgedFixed.has(entry.id));
    // The outdated ones the reply judge closed stay out of it as well.
    finishWith = (open, closing) => finish(open, new Set([...judgedFixed, ...closing]));
    // The outdated ones the reply judge didn't close: the recheck can close them too, and
    // resolve their threads.
    outdatedNow = new Set([...outdatedIds].filter((id) => !judgedFixed.has(id)));
    recheckPlan = await planRecheck(
      deps,
      runId,
      manifest,
      report,
      stillOpen,
      outdatedNow,
      outsideIds,
    );
    const recheckClosed = new Set(recheckPlan?.writes.fixed.map((fixed) => fixed.findingId));
    // Why each one left open can't close yet (NIC-1202), from what this run saw: the summary
    // shows it, and it's saved with the findings.
    const openNow = new Set([...stillOpen.map((entry) => entry.id), ...outdatedNow]);
    const verdicts =
      manifest.recheck === undefined
        ? undefined
        : await readVerdicts(deps.store, runId, manifest.recheck.index);
    const said = recheckReasons(manifest.recheck ?? { targets: [] }, verdicts, pr.headSha);
    // The targets' reasons, with none left out for a close this plan makes: whether a close is
    // applied is known only later (the run may go stale, or another attempt's saved list stands).
    const targetReasons =
      manifest.recheck === undefined
        ? new Map<string, FindingBlocker>()
        : recheckBlockers(manifest.recheck, verdicts, {
            reraised: new Set(report.reraised),
            closed: new Set(
              manifest.recheck.targets
                .map((target) => target.findingId)
                .filter((id) => !openNow.has(id)),
            ),
            skipped: new Set(manifest.review.plan.skipped.map((entry) => entry.file.path)),
            // No plan: nothing decided what closes, so a "gone" one says it wasn't applied.
            decided: recheckPlan !== undefined,
            outside: outsideIds,
          });
    const reportAt = report;
    // A reply's held decline is said once, so it stands until something newer applies; a
    // thread's is seen again while the thread stays resolved.
    const repliedNow = new Map(
      (replied?.writes.authorDeclined ?? []).map(
        ({ findingId, detail }) =>
          [findingId, { reason: "needs_other_decline", detail }] as [string, FindingBlocker],
      ),
    );
    // Each open finding's reason when the recheck's closes in `applied` go through: one the
    // recheck showed fixed that isn't closed after all says its fix wasn't applied.
    blockersFor = (applied) => {
      const targets = new Map(targetReasons);
      for (const id of recheckClosed) {
        if (!applied.has(id)) targets.set(id, { reason: "fix_not_applied" });
      }
      const reasons = runBlockers({
        records: records.filter((record) => openNow.has(record.id) && !applied.has(record.id)),
        targets,
        prepared: new Map(
          (manifest.blockers ?? []).map(({ findingId, ...blocker }) => [findingId, blocker]),
        ),
        authorDeclined,
        heldDeclines: repliedNow,
        reraised: new Set(reportAt.reraised),
        posted: reportAt.posted,
        readAt: findingsReadAt,
        headSha: pr.headSha,
        // Unread, a thread hold can't be seen again: it's carried.
        threadsRead: threads !== undefined,
      });
      return withRecheckReasons(reasons, { records, said, reopened, posted: reportAt.posted });
    };
    // Made again with the reasons in the summary; as it was when there are none. The one that
    // counts the recheck's fixes open says theirs weren't applied.
    blockers = blockersFor(new Set());
    reportOpen = blockers.length === 0 ? report : await finish(stillOpen, judgedFixed);
    blockers = blockersFor(recheckClosed);
    report =
      recheckClosed.size > 0
        ? await finish(
            stillOpen.filter((entry) => !recheckClosed.has(entry.id)),
            new Set([...judgedFixed, ...recheckClosed]),
          )
        : reportOpen;
    if (report.others > 0 || report.misses.length > 0) {
      deps.log("other reviewers' findings", {
        runId,
        counted: report.others,
        missed: report.misses.length,
      });
    }
  } catch (error) {
    await work.remove();
    throw error;
  }
  // The checkout is kept until the claims are held, for the report to be made again from the
  // recheck saved by then; any failure before that removes it too.
  const removeWork = once(() => work.remove());
  const keepingWork = async <T>(step: () => Promise<T>): Promise<T> => {
    try {
      return await step();
    } catch (error) {
      await removeWork();
      throw error;
    }
  };
  let replyWrites: ReplyWrites | undefined;
  if (replied !== undefined) {
    const { writes } = replied;
    replyWrites = replied.saved
      ? writes
      : await keepingWork(() => saveReplyWrites(deps, runId, writes));
  }

  // Two claims, both held before the first write to GitHub. The run's: attempts of this run
  // take turns, so only one writes or saves progress. The head's: runs at this head take turns
  // for the whole post (review, check run, summary, label and the record), so two runs at one
  // head never interleave; it's let go once the run is recorded. Progress is read once both are
  // held, so its version is the one this attempt saves over.
  const claim = await keepingWork(() =>
    holdClaim(deps, { attempt, taskStatus }, keys.reviewClaim, runId),
  );
  const headClaim = headKeys(
    `${target.owner}/${target.repo}`,
    target.number,
    pr.headSha,
  ).reviewClaim;
  const head = await keepingWork(() =>
    holdClaim(deps, { attempt, taskStatus }, headClaim, runId, "this head's post"),
  );
  // What the recheck saved, read again now the claims are held: an attempt that held them
  // while this one waited may have saved it and closed its findings since this one planned.
  // Its list is what's closed, so the decision is made again from it when it differs.
  await keepingWork(async () => {
    if (recheckPlan === undefined || recheckPlan.saved) return;
    const text = await deps.store.getText(keys.rechecks);
    if (text === undefined) return;
    const writes = recheckWritesSchema.parse(JSON.parse(text));
    const savedIds = new Set(writes.fixed.map((fixed) => fixed.findingId));
    const plannedIds = new Set(recheckPlan.writes.fixed.map((fixed) => fixed.findingId));
    recheckPlan = { writes, saved: true };
    const same =
      savedIds.size === plannedIds.size && [...savedIds].every((id) => plannedIds.has(id));
    if (!same && finishWith !== undefined) {
      deps.log("recheck saved by another attempt differs; deciding again from it", { runId });
      blockers = blockersFor(savedIds);
      report = await finishWith(
        stillOpen.filter((entry) => !savedIds.has(entry.id)),
        savedIds,
      );
    }
  });
  /** Makes the decision again, with the recheck's fixes counted open (`reportOpen`) and closed. */
  const decideAgain = async (decide: NonNullable<typeof finishWith>) => {
    const closing = new Set(recheckPlan?.writes.fixed.map((fixed) => fixed.findingId));
    blockers = blockersFor(new Set());
    reportOpen = await decide(stillOpen, new Set());
    blockers = blockersFor(closing);
    report = await decide(
      stillOpen.filter((entry) => !closing.has(entry.id)),
      closing,
    );
  };
  // The review this run finishes may have been followed by another one, or the PR may have changed,
  // since prepare (NIC-2568). Then what it read no longer counts, and this run is incomplete.
  const { restOf } = manifest;
  await keepingWork(async () => {
    if (restOf === undefined || finishWith === undefined) return;
    const { reader } = github;
    if (await stillFinishes(deps, reader, target, run, restOf, prepared.pr)) return;
    deps.log("the review this run finishes no longer counts: posted as incomplete", {
      runId,
      earlier: restOf.runId,
    });
    earlierGone = true;
    await decideAgain(finishWith);
  });
  // Another run may have posted, a finding closed or the PR changed since prepare (NIC-2610). Then
  // the earlier full review doesn't count, and the approval waits for one.
  await keepingWork(async () => {
    if (sinceFull === undefined || finishWith === undefined) return;
    if (await stillCounts(deps, github.reader, target, run, sinceFull, prepared)) return;
    deps.log("the earlier full review no longer counts", { runId });
    sinceFull = undefined;
    await decideAgain(finishWith);
  });
  await removeWork();
  const releaseLogged = (key: string, etag: string) =>
    deps.store.deleteIfMatch(key, etag).catch((release: unknown) => {
      deps.log("releasing a claim failed", {
        runId,
        key,
        error: release instanceof Error ? release.message : String(release),
      });
    });
  const saved = await deps.store.getTagged(keys.posted);
  const progress = readProgress(saved?.text);
  const resolveRefused = refusalLogger(deps, runId, progress);
  // Each save is conditional on the version this attempt last wrote (or read), so two
  // overlapping attempts can't overwrite each other's progress: the second fails its step.
  let progressEtag = saved?.etag;
  const save = async () => {
    // Our attempt ID and a write count make the body ours alone, so a 412 answering the SDK's
    // retry of a write S3 applied is told from another attempt's write (see `conditionalPut`).
    progress.attempt = attempt.id;
    progress.writes = (progress.writes ?? 0) + 1;
    const body = JSON.stringify(progress);
    const etag =
      progressEtag === undefined
        ? await deps.store.createText(keys.posted, body)
        : await deps.store.replaceText(keys.posted, body, progressEtag);
    if (etag === undefined) {
      throw new Error("Another attempt saved this post's progress meanwhile.");
    }
    progressEtag = etag;
  };

  // Our reviews on the head, from any run: listed once per post.
  const headReviews = once(() => poster.markersAt(pull, pr.headSha, REVIEW_MARKER_PREFIX));
  const ownMarker = `${REVIEW_MARKER_PREFIX}${runId}:`;
  const ownReview = async () =>
    (await headReviews()).find((review) => review.marker.startsWith(ownMarker));

  // An earlier attempt may have posted this run's review and stopped before saving that. Then
  // it's posted, whatever has happened to the PR since: record it, never supersede.
  const adopted = progress.review ? undefined : await ownReview();
  if (adopted !== undefined) {
    progress.review = true;
    if (adopted.id !== undefined) progress.reviewId = adopted.id;
    await save();
  }

  // An earlier attempt posted it: what's left to do goes by the PR as it is now.
  const postedEarlier = progress.review === true;

  // What the run's batches cost, settled in the spend ledger whether it posts or not: they ran.
  await settleRun(deps, runId, manifest, `${target.owner}/${target.repo}`, readAttempted);

  /**
   * Writes what the judged replies led to, once per run: the replies, thread resolutions and
   * learnings, then the outcomes. Settling closed their findings already, so a run that no longer
   * counts writes them too: otherwise those findings stay closed and the replies unanswered.
   * Such a run posts no review, so a reply that cites it (`citesReview`) isn't written or marked:
   * its finding is still open, and the next run answers it.
   */
  const writeRunReplies = async (reviewed: boolean) => {
    if (replyWrites !== undefined && !progress.replies) {
      let toWrite = replyWrites;
      if (!reviewed) {
        const left = new Set(
          replyWrites.writes.flatMap((write) =>
            write.citesReview === true ? [write.commentId] : [],
          ),
        );
        const leftIds = new Set(
          (manifest.judgements ?? []).flatMap((job) =>
            left.has(job.commentId) ? [job.replyId] : [],
          ),
        );
        toWrite = {
          ...replyWrites,
          judged: replyWrites.judged.filter((id) => !leftIds.has(id)),
          writes: replyWrites.writes.filter((write) => write.citesReview !== true),
        };
      }
      const writer = github.conversation;
      const replies = deps.replies;
      const recordReply = deps.findings.recordReply?.bind(deps.findings);
      if (writer !== undefined && replies !== undefined && recordReply !== undefined) {
        const propose = deps.proposeLearning;
        const written = await writeReplies(toWrite, {
          reply: (root, body) => writer.reply(target, root, body),
          resolveThread: (id) => writer.resolveThread(id),
          threadResolved: (id) =>
            (threads ?? []).some((thread) => thread.id === id && thread.resolved),
          resolveRefused,
          recordReply: (id, type, commentId) => recordReply(id, type, commentId, pr.headSha),
          ...(propose === undefined
            ? {}
            : {
                proposeLearning: (write) =>
                  propose(manifest.installationId, {
                    text: write.learning ?? "",
                    repo: `${target.owner}/${target.repo}`,
                    prNumber: target.number,
                    commentId: write.commentId,
                    author: write.author,
                  }),
              }),
          replies,
          runId,
          log: (message, fields) => deps.log(message, fields),
        });
        deps.log("replies written", { runId, closed: toWrite.closed, replied: written.replied });
        await learnFromOutcomes(
          deps,
          manifest.installationId,
          `${target.owner}/${target.repo}`,
          written.outcomes,
        );
      }
      progress.replies = true;
      await save();
    }
  };

  /** Whether the run was ended as failed, such as one stopped by hand, and a newer one posted. */
  const outrun = async () => run.failed === true && (await deps.runs.newerRunPosted(run));

  // Why the run no longer counts, if it doesn't. Marked superseded here, since the dispatcher
  // may never stop this execution (it may not have seen the event that made it stale).
  let stale: string | undefined;
  if (!progress.review) {
    stale = (await running()) ? staleReason(latest, pr.headSha) : "its execution was stopped";
    // Redriven after it was ended as failed (NIC-2608): the newer run's result stands.
    if (stale === undefined && (await outrun())) stale = "a newer run posted since it was ended";
  }
  // A base change leaves a run that only decides again going, as one that reviews no code. Its
  // decision is for the diff that was reviewed: it doesn't count for another one, nor when
  // GitHub can't say whether it is. The base change's own run, or the reconciler's, decides.
  const baseChanged =
    !progress.review &&
    stale === undefined &&
    manifest.reviewedBefore !== undefined &&
    latest.baseSha !== pr.baseSha &&
    !(await sameDiff(deps, github.reader, target, { runId, baseSha: pr.baseSha }, latest));
  if (baseChanged) stale = "the PR's base changed its diff";
  if (stale !== undefined) {
    // Its replies' findings are closed already (settled above), so the replies still go out.
    // Superseded and its head let go whatever: a write that fails fails the step, and its
    // retry, stale too, writes them.
    try {
      await writeRunReplies(false);
    } finally {
      await deps.runs.supersedeRun(runId);
      await releaseLogged(headClaim, head.etag);
    }
    deps.log("not posted", { runId, reason: stale });
    let staleKind: PostOutput["stale"] = baseChanged ? "base_changed" : "stopped";
    if (latest.headSha !== pr.headSha) staleKind = "head_moved";
    const findings = report.inline.length + report.body.length;
    return {
      runId,
      posted: false,
      stale: staleKind,
      event: report.decision.event,
      complete: false,
      findings,
      reviewed: false,
    };
  }

  let recheckWrites: RecheckWrites | undefined;
  // A run that no longer counts closes nothing it hasn't saved: a retry after the review was
  // posted skipped the stale check above, and the PR may have moved on since. Its summary,
  // check run, label and record then count those findings open, as the store still has them.
  // One already saved is finished whatever: its findings may be closed, and are owed notes.
  let fixesDropped = false;
  const recheckStale = staleReason(latest, pr.headSha);
  if (
    recheckPlan !== undefined &&
    !recheckPlan.saved &&
    recheckPlan.writes.fixed.length > 0 &&
    recheckStale !== undefined
  ) {
    deps.log("recheck's fixes not closed: the run no longer counts", {
      runId,
      reason: recheckStale,
    });
    recheckPlan = undefined;
    fixesDropped = true;
    // Their fixes weren't applied (NIC-1202): the reasons the summary and the store get say so.
    if (reportOpen !== undefined) {
      blockers = blockersFor(new Set());
      report = reportOpen;
    }
  }
  const { decision } = report;
  const withdraws = withdrawsApproval(report, settledChecks, threadsUnread !== undefined);
  // This run's review is out: what it said goes on the record, and its result on the commit's check
  // run, whatever has changed since: the PR's head moved (NIC-2099), or the threads read
  // differently (NIC-2294). Not its result when the fixes it counted weren't closed, just above:
  // this attempt's decision then stands, unless it's the more lenient one.
  const reviewSaid = postedEarlier ? progress.decided : undefined;
  const decidedThen =
    fixesDropped &&
    reviewSaid !== undefined &&
    STRICTNESS[decision.outcome] >= STRICTNESS[reviewSaid.outcome]
      ? undefined
      : reviewSaid;
  // The summary comment and the label go by it too, except once the head has moved.
  const saidHere = decision.outcome === "skipped" ? undefined : decidedThen;
  const standingLabel = saidHere === undefined ? decision.label : progress.decisionLabel;
  // How many other reviewers' comments the decision that stands counted: this attempt's count when
  // both counted the same findings, else unknown here, and what an earlier attempt recorded stays.
  const sameCounts = SEVERITIES.every(
    (severity) =>
      decidedThen === undefined || decidedThen.counts[severity] === decision.counts[severity],
  );
  const { outcome, counts: decidedCounts, holds } = decidedThen ?? decision;
  const { event, held } = reviewSaid ?? { event: decision.event, held: report.held };
  const fresh = report.inline.length + report.body.length;
  // Open findings this review raised again as more severe (NIC-2120), at their place now. One with
  // a comment gets a reply in its thread; one without is posted with this review, like a new one.
  // Not in shadow mode, where no finding has a comment.
  const escalated =
    deps.shadow === true
      ? []
      : report.escalated.flatMap(({ fingerprint, severity }) => {
          const entry = stillOpen.find((candidate) => candidate.fingerprint === fingerprint);
          return entry === undefined ? [] : [{ ...entry, severity }];
        });
  const uncommented = escalated
    .filter((entry) => entry.commentId === undefined)
    .map(({ finding, fingerprint, severity, alsoAt }) => ({
      finding: { ...finding, severity },
      fingerprint,
      ...(alsoAt === undefined ? {} : { alsoAt: [...alsoAt] }),
    }));
  // Nothing to say when the review on GitHub already says it: same event, same label, the same
  // reason approval is held (NIC-1771), and for an approval, one that still stands (a push can
  // dismiss it as stale). Decided once: a retry after the review was posted (or skipped) goes
  // by what was done.
  // A verify run's decision (NIC-1396) posts one only when its event isn't the PR's last
  // review's (NIC-1715): a run that closed the findings a request for changes listed posts the
  // approval or comment it decided, so the PR's latest review states the current decision. A
  // comment doesn't replace GitHub's "changes requested" state for LGTMoose, so a COMMENT
  // review that requests none dismisses our earlier request after it (NIC-1744).
  const sameEvent = async () =>
    decision.event === run.lastReviewEvent &&
    report.held === run.lastReviewHeld &&
    (decision.event !== "APPROVE" ||
      (await approvalStands(github.reader, target, run, pr.headSha)));
  const alreadySaid = async () => {
    // A shadow run's review and label were never on GitHub (NIC-1141, NIC-1745): a live run posts
    // its own. In shadow mode, nothing is posted either way, so the record is all there is.
    if (deps.shadow !== true && run.reviewLive !== true) return false;
    if (manifest.verifySettled === true) return sameEvent();
    return (
      // A claims-only run reviewed nothing, whatever its plan's kind (full when the PR has no
      // reviewed file, say only a lockfile).
      (report.kind === "incremental" || manifest.reviewedBefore !== undefined) &&
      fresh === 0 &&
      uncommented.length === 0 &&
      decision.label !== undefined &&
      decision.label === run.statusLabel &&
      (await sameEvent())
    );
  };
  const quiet = progress.review ? progress.quiet === true : await alreadySaid();
  // Each inline finding's comment on GitHub, to follow its review thread (this attempt's only).
  const commentIds = new Map<Finding, number>();
  const payload = buildReview({
    event: decision.event,
    inline: [...report.inline, ...uncommented.map((entry) => entry.finding)],
    outsideDiff: report.body,
    files: prepared.files,
    nitCap: config.gate.nit_cap,
    // How nits are posted changes nothing else (NIC-2115): the decision, the check run and what's
    // stored count them the same. A manifest from before the setting has none: inline.
    collapseNits: config.gate.nits === "collapsed",
    // The summary's headline leads the body (NIC-1639): the decision, counts and coverage, with
    // the reason when no open finding explains the decision (NIC-2089).
    intro: report.headline,
    // Why a COMMENT review didn't approve (NIC-1715), or the CI checks that failed under an
    // approval (NIC-1716): the summary that said so is edited later.
    ...(report.held === undefined ? {} : { held: report.held }),
    marker: reviewMarker(runId, report.complete),
  });
  const counts = {
    // Only those read: `review` reviews the commit again for the rest (`filesUnread`, NIC-2560).
    filesDone: report.plan.reviewed - report.filesUnread,
    costUsd: costOf(report, attempted),
  };
  // For `review`, which then reads what's missing: a run that decided again read none of it, and one
  // that reviewed code all but what its batches missed.
  const missed = new Set(
    report.batches.flatMap((batch) => (batch.error === undefined ? [] : batch.files)),
  );
  const leftUnread =
    manifest.skippedUnread?.files.some(
      (file) => manifest.reviewedBefore !== undefined || missed.has(file),
    ) === true;
  const record = () =>
    deps.runs.succeedRun(runId, {
      ...counts,
      headSha: pr.headSha,
      // The label it set, or meant to: the reconciler re-syncs a label that didn't take. None
      // (the decision was skipped) leaves the recorded one as it is, like the label itself.
      statusLabel: standingLabel,
      summaryCommentId: progress.summaryCommentId ?? run.summaryCommentId,
      // The review it posted; a quiet run leaves the PR's last review as it is.
      review: quiet
        ? undefined
        : {
            event,
            id: progress.reviewId,
            ...(held === undefined ? {} : { held }),
          },
      // Whether it reviewed everything (NIC-1141): a complete full review clears the summary's
      // note on findings retired from shadow mode, by the same test `finishReview` uses.
      complete: report.complete && manifest.spendCap === undefined,
      // What it decided (NIC-1145), recorded even when quiet: the dashboard and the CLI show it.
      // A skipped decision is recorded as `skipped`, which they never show as one.
      decision: { outcome, counts: decidedCounts, holds },
      ...(leftUnread ? { skippedUnread: true as const } : {}),
      ...(sameCounts ? { others: report.others } : {}),
      ...(kept === undefined ? {} : { kept }),
      // Without it no later run finishes this one, when the review it stood on no longer counts.
      ...(restOf === undefined || earlierGone ? {} : { restOf: restOf.root }),
    });
  /**
   * Records the run's findings once its review is out (or skipped as quiet): outdated first (a
   * finding raised again at its new place, same fingerprint, is reopened), then reopened,
   * escalated and new ones, and the files it reviewed. Once per run: a retry skips it.
   */
  const recordFindings = async () => {
    if (progress.findings) return;
    await deps.findings.markOutdated(outdated, pr.headSha);
    await deps.findings.reopen(reopened, pr.headSha);
    // Raised again more severely: stored at the higher severity, as the decision counted it.
    const raisedTo = new Map(report.escalated.map((entry) => [entry.fingerprint, entry.severity]));
    await deps.findings.escalate(
      records.flatMap((record) => {
        const severity = raisedTo.get(record.fingerprint);
        return severity === undefined ? [] : [{ id: record.id, severity }];
      }),
      pr.headSha,
    );
    await deps.findings.saveFindings(
      run.pullRequestId,
      runId,
      pr.headSha,
      // Those posted again as more severe too: they're this run's now, with its comment's ID.
      [...report.posted, ...uncommented].map((entry) => {
        const id = commentIds.get(entry.finding);
        const file = prepared.files.find((candidate) => candidate.path === entry.finding.path);
        const basePath = file === undefined ? undefined : (file.oldPath ?? file.path);
        const learningIds = learningIdsFor(prepared.jobs, entry.finding.path);
        return {
          ...entry,
          ...(id === undefined ? {} : { githubCommentId: id }),
          ...(basePath === undefined ? {} : { basePath }),
          ...(learningIds.length === 0 ? {} : { learningIds }),
        };
      }),
    );
    // Why each open one can't close yet (NIC-1202), new ones included: by fingerprint, after the
    // new ones are saved. One closed meanwhile is left as it is.
    // A carried one keeps the head and time it was said at.
    const said = blockers.filter((entry) => entry.carried !== true);
    if (said.length > 0) {
      await deps.findings.setBlockers?.(
        run.pullRequestId,
        said.map(({ fingerprint, blocker, headless, recheck }) => ({
          fingerprint,
          blocker,
          ...(headless === true ? { headless } : {}),
          // An earlier run's words stay as they're stored (NIC-2353).
          ...(recheck === null || recheck?.sha === pr.headSha ? { recheckReason: recheck } : {}),
        })),
        pr.headSha,
        findingsReadAt,
      );
    }
    // A failed batch's files have no record at this head, so the next run reviews them however
    // far the incremental range has moved on.
    await deps.runs.recordFiles(runId, report.reviewedFiles);
    // What other reviewers caught that we didn't, for the evals: no comment text.
    if (report.misses.length > 0) {
      await deps.store.putText(
        runKeys(runId).misses,
        `${JSON.stringify({ version: 1, runId, headSha: pr.headSha, misses: report.misses })}\n`,
      );
    }
    progress.findings = true;
    await save();
  };
  /** The summary comment, written (or found by its marker and edited) with `body`. */
  const writeSummary = async (body: string) => {
    const summaryId = progress.summaryCommentId ?? run.summaryCommentId;
    const comment = await poster.upsertSummaryComment(pull, body, summaryId, SUMMARY_MARKER);
    const id = comment.id ?? summaryId;
    if (id !== undefined) progress.summaryCommentId = id;
    progress.summary = true;
    progress.summaryBody = body;
    await save();
  };
  const writeLabel = async (target: string) => {
    const labels = await syncStatusLabel(poster.labels(pull), {
      target,
      statusLabels: statusLabels(config),
    });
    if (!labels.ok) deps.log("label sync", { runId, problem: labels.problem });
    progress.label = true;
    progress.labelTarget = target;
    await save();
  };
  /** The head's check run. This run holds the head, so it's this run's to write. */
  const annotations = annotationsFor([...report.inline, ...report.body]);
  /**
   * What a run this one's review covers needs from it, saved before the first write to GitHub:
   * the label its decision calls for, to set should this run not, and how many annotations its
   * check run is to have, to tell from GitHub's count that it was sent in full, should this
   * run die before saving that it was. A retry whose report came out differently saves its own,
   * but keeps the label when it goes by what the review said (`decidedThen`).
   */
  const saveIntent = async (always = false) => {
    const checkRunAnnotations = decision.conclusion === undefined ? undefined : annotations.length;
    const label = decidedThen === undefined ? decision.label : progress.decisionLabel;
    if (
      !always &&
      progress.decisionLabel === label &&
      progress.checkRunAnnotations === checkRunAnnotations
    ) {
      return;
    }
    if (label === undefined) delete progress.decisionLabel;
    else progress.decisionLabel = label;
    if (checkRunAnnotations === undefined) delete progress.checkRunAnnotations;
    else progress.checkRunAnnotations = checkRunAnnotations;
    await save();
  };
  // A review whose unreviewed batches all ran out of their author's own credentials says so
  // (`authorOnly`); one with any other failure doesn't, since a push alone may not fix it.
  const checkTitle = () => {
    if (manifest.spendCap !== undefined) return SPEND_CAP_TITLE;
    const unreviewed = report.batches.filter((batch) => batch.error !== undefined);
    if (
      unreviewed.length > 0 &&
      unreviewed.every((batch) => batch.error === AUTHOR_CREDENTIALS_ERROR)
    ) {
      return WAITING_ON_AUTHOR_TITLE;
    }
    // With the open findings' counts (NIC-1639), such as "Changes requested: 2 blocking findings".
    // With none open, a decision that isn't an approval gives its reason instead (NIC-1647): a
    // failed named check, a ticket gap or a verify result counts but is no open finding. So does
    // a request for changes whose open findings aren't what blocks (NIC-2089): something else
    // counted as blocking, or `gate.fail_on: should_fix` made the findings what does (NIC-2364).
    const { blocking, should_fix, nit } = report.openCounts;
    const reason = report.decisionReason;
    const waits =
      decision.holds.includes("draft") ||
      decision.holds.includes("full_review_required") ||
      decision.holds.includes("human_approval_required");
    const noneOpen = blocking + should_fix + nit === 0 && decision.event !== "APPROVE" && !waits;
    const noneBlocks =
      decision.event === "REQUEST_CHANGES" && blocking === 0 && decision.counts.blocking > 0;
    if ((noneOpen || noneBlocks) && reason !== undefined) {
      return reasonTitle(CHECK_TITLE[decision.event], reason, report.openCounts);
    }
    let title = CHECK_TITLE[decision.event];
    if (decision.holds.includes("draft")) title = WAITING_FOR_READY_TITLE;
    if (decision.holds.includes("full_review_required")) title = WAITING_FOR_FULL_REVIEW_TITLE;
    if (decision.holds.includes("human_approval_required")) title = WAITING_FOR_PERSON_TITLE;
    return `${title}: ${openFindingsText(report.openCounts)}`;
  };
  /** What this attempt decided, for a retry once its review is out. */
  const decidedNow = (): NonNullable<PostProgress["decided"]> => ({
    outcome: decision.outcome,
    event: decision.event,
    ...(decision.conclusion === undefined ? {} : { conclusion: decision.conclusion }),
    holds: decision.holds,
    counts: decision.counts,
    ...(report.held === undefined ? {} : { held: report.held }),
    title: checkTitle(),
    summary: report.summary,
  });
  const writeCheckRun = async () => {
    const { conclusion } = decidedThen ?? decision;
    if (conclusion === undefined || progress.checkRun || (await outrun())) return;
    await saveIntent();
    await poster.completeCheckRun(pull, {
      headSha: pr.headSha,
      conclusion,
      title: decidedThen?.title ?? checkTitle(),
      summary: decidedThen?.summary ?? report.summary,
      annotations,
      // A retry finds the run an earlier attempt created, instead of adding another.
      externalId: runId,
    });
    progress.checkRun = true;
    await save();
  };
  // Read once per post: other runs' saved progress, and our check runs on the head.
  const theirProgress = memo((theirRun) =>
    deps.store.getText(runKeys(theirRun).posted).then(readTheirs),
  );
  const headCheckRuns = once(() => poster.checkRunsOn(pull, pr.headSha));
  /**
   * Whether the run behind a review on the head finished the head: its check run is on GitHub
   * too. Its saved progress says so, or GitHub lists our App's check run under its external ID
   * with every annotation it was to have (it saved how many before creating the run, and may
   * have died before saving that it was done). With that progress gone (it expires) or
   * unreadable, our App's check run under its external ID is enough. Without a check run
   * (`gate.check_run: off`), the review alone is.
   */
  const finishedHead = async (marker: string) => {
    if (decision.conclusion === undefined) return true;
    const theirRun = markerRun(marker);
    const theirs = await theirProgress(theirRun);
    if (theirs?.checkRun === true) return true;
    const expected = theirs?.checkRunAnnotations;
    // Readable progress without a count: it never got as far as creating its check run.
    if (theirs !== undefined && expected === undefined) return false;
    const listed = (await headCheckRuns()).find((check) => check.externalId === theirRun);
    return listed !== undefined && (expected === undefined || listed.annotations === expected);
  };
  /** Whether a run is done with its post: no attempt of it can come along and write still. */
  const settled = async (theirRun: string) => {
    const theirs = await deps.runs.getRun(theirRun);
    if (theirs?.executionArn === undefined) return true;
    return (await executionStatus(theirs.executionArn)) !== "RUNNING";
  };
  /**
   * A covered run's record, from what its saved progress says it wrote (this attempt's or an
   * earlier one's): on the PR's record too once it has written the PR's summary or label.
   */
  const coveredResult = (wrote: PostProgress) => ({
    ...counts,
    ...(wrote.summary === true || wrote.label === true
      ? {
          pr: {
            headSha: pr.headSha,
            statusLabel: wrote.labelTarget,
            summaryCommentId: wrote.summaryCommentId ?? run.summaryCommentId,
          },
        }
      : {}),
  });
  /**
   * Records the covered run, first bringing the PR up to the head when this run still owes it
   * the summary or the label (by its own progress), the head is still the PR's, and no run for
   * a later event has written the PR's state: the covering run's summary, from its saved
   * progress, and its label (the one it set, else the one its decision called for, else this
   * run's own). Only once the covering run is settled, though: one still to be retried writes
   * them itself, and a label it then leaves to this newer run would be left unset. The label
   * is saved as this run's target before the first write, so its record always carries it.
   */
  const cover = async (coveredBy: string) => {
    const theirRun = markerRun(coveredBy);
    const theirs = await theirProgress(theirRun);
    // An earlier attempt's saved target first: the label it set out to write.
    // Never this run's own decision's: it wasn't posted. With neither (the covering run's
    // decision set no label), it writes none and leaves the PR's recorded label as it is.
    const label = progress.labelTarget ?? theirs?.labelTarget ?? theirs?.decisionLabel;
    const summaryBody = theirs?.summaryBody;
    const owesSummary = !progress.summary && summaryBody !== undefined;
    // Once its summary is out, it owes the label whatever the covering run's progress says now.
    const owesLabel =
      label !== undefined && !progress.label && (progress.summary === true || owesSummary);
    if (
      (owesSummary || owesLabel) &&
      latest.headSha === pr.headSha &&
      (await settled(theirRun)) &&
      !(await deps.runs.newerRunPosted(run))
    ) {
      if (label !== undefined && progress.labelTarget === undefined) {
        progress.labelTarget = label;
        await save();
      }
      // Checked again right before each write, as on the posting path.
      if (owesSummary && !(await deps.runs.newerRunPosted(run))) {
        await writeSummary(summaryBody);
      }
      if (owesLabel && !(await deps.runs.newerRunPosted(run))) await writeLabel(label);
    }
    await deps.runs.coverRun(runId, coveredResult(progress));
  };
  /**
   * The recheck's fixes (NIC-1120): a reply in each finding's thread saying where it was fixed,
   * and the thread resolved, as for a fix the judge saw. The resolve goes first: when GitHub
   * refuses it, the reply asks a person to do it (NIC-2654). Written after the review, check run,
   * summary and label, so a write that keeps failing never holds those up. Each one written is
   * saved; the step is done only when all are, so a failed one is written by the step's retry.
   */
  const writeRechecks = async () => {
    if (recheckWrites === undefined || recheckWrites.fixed.length === 0 || progress.rechecks) {
      return;
    }
    // Whether this is the post step's last attempt. Either count saying so is enough: losing a
    // note on a thread is cheaper than failing a run whose review is out. The own count misses
    // an attempt that died before counting (and carries over into a redriven execution); the
    // retry count includes tasks that never ran. With no total known, or neither count, any
    // attempt may be the last.
    const lastAttempt =
      attempt.of === undefined ||
      (attemptNumber === undefined && attempt.retry === undefined) ||
      (attemptNumber !== undefined && attemptNumber >= attempt.of) ||
      (attempt.retry !== undefined && attempt.retry + 1 >= attempt.of);
    // Counted before any write, so an attempt that fails part way still counts.
    const tries = (progress.recheckAttempts ?? 0) + 1;
    progress.recheckAttempts = tries;
    // Whether what fails for now is given up rather than left to a retry.
    const lastTry = lastAttempt || tries >= RECHECK_WRITE_ATTEMPTS;
    await save();
    const writer = github.conversation;
    const replied = new Set(progress.rechecksReplied ?? []);
    const resolved = new Set(progress.rechecksResolved ?? []);
    const refused = new Set(progress.rechecksRefused ?? []);
    // Saved after each write, so an attempt that dies part way never writes one twice.
    const mark = async (set: Set<string>, findingId: string) => {
      set.add(findingId);
      progress.rechecksReplied = [...replied];
      progress.rechecksResolved = [...resolved];
      progress.rechecksRefused = [...refused];
      await save();
    };
    // The threads, read again here if the read before the decision failed: a thread is
    // resolved only by its ID. Undefined means the thread is gone: the list was read in full
    // and none starts at the comment. Unread, read in part (a page past the limit, threads
    // GitHub left out) or listed without an ID (null), the resolve waits for the step's retry.
    let known = threads;
    // A read that failed isn't tried again in this attempt: the retry reads them.
    let unreadable = false;
    const threadOf = async (
      root: number,
    ): Promise<{ id: string; resolved: boolean } | undefined | null> => {
      if (known === undefined) {
        if (unreadable) return null;
        try {
          known = await github.threads.reviewThreads(target);
        } catch {
          unreadable = true;
          return null;
        }
      }
      const thread = known.find((entry) => entry.firstCommentId === root);
      if (thread?.id !== undefined) return { id: thread.id, resolved: thread.resolved };
      if (thread !== undefined) return null;
      return known.partial === true ? null : undefined;
    };
    let later = 0;
    /** Logs a failed write; true when it failed for now, and the step's retry writes it. */
    const failed = async (findingId: string, what: string, error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      if (transient(error)) {
        later += 1;
        deps.log(`recheck ${what} not written; the retry writes it`, {
          runId,
          findingId,
          error: message,
        });
        return true;
      }
      // For good (the comment is gone, the conversation locked, the thread deleted): the
      // finding is closed either way, and trying again would only fail again.
      deps.log(`recheck ${what} can't be written`, { runId, findingId, error: message });
      await mark(what === "reply" ? replied : resolved, findingId);
      return false;
    };
    /** Resolves a finding's thread. False when it failed for now, and the step's retry may do it. */
    const resolve = async (findingId: string, root: number): Promise<boolean> => {
      const thread = await threadOf(root);
      if (thread === null) {
        later += 1;
        return false;
      }
      // No thread to resolve (its comment is gone): nothing more to do.
      if (thread !== undefined) {
        try {
          await writer?.resolveThread(thread.id);
        } catch (error) {
          if (!(error instanceof GraphQlError && error.refused)) {
            return !(await failed(findingId, "resolve", error));
          }
          resolveRefused();
          // Saved with the mark below, so a retry that has only the reply left still says it.
          // Nobody is asked to resolve one that's resolved already, by the PR's author, say.
          if (!thread.resolved) refused.add(findingId);
        }
      }
      await mark(resolved, findingId);
      return true;
    };
    if (deps.shadow === true) {
      // Shadow findings have no thread, so there is nothing to reply in or resolve. What would
      // have been written is logged instead, so a shadow run shows this path (NIC-1125).
      for (const fixed of recheckWrites.fixed) {
        deps.log("shadow: would reply and resolve", {
          runId,
          findingId: fixed.findingId,
          sha: pr.headSha,
          reply: recheckReply(pr.headSha, fixed.reason),
        });
      }
    } else if (writer !== undefined) {
      for (const fixed of recheckWrites.fixed) {
        const root = fixed.githubCommentId;
        if (root === undefined) continue;
        // The resolve first, so the reply can say when GitHub refused it. One that failed for
        // now holds the reply for the step's retry, unless there's none: then it's sent as it is.
        if (!resolved.has(fixed.findingId) && !(await resolve(fixed.findingId, root)) && !lastTry) {
          continue;
        }
        // An attempt by an older version replied first: that reply stays as it was.
        if (replied.has(fixed.findingId)) continue;
        // A reply that failed for now (a timeout, a 5xx) may have reached GitHub all the
        // same; its retry then posts it again. Rare, and harmless: the same note twice.
        try {
          await writer.reply(
            target,
            root,
            `${recheckReply(pr.headSha, fixed.reason, refused.has(fixed.findingId))}\n\n${JUDGE_REPLY_MARKER}`,
          );
        } catch (error) {
          await failed(fixed.findingId, "reply", error);
          continue;
        }
        // Saved straight after it went out, outside the catch: a reply on GitHub is never
        // taken for one that failed.
        await mark(replied, fixed.findingId);
      }
    }
    // The post step's last attempt never fails here: its review is out, and failing would
    // mark the run failed over a note on a thread.
    if (later > 0 && !lastTry) {
      throw new Error(
        `${later} recheck replies or resolves weren't written; the retry writes them.`,
      );
    }
    if (later > 0) {
      // The findings are closed either way: only the notes on their threads are missing.
      deps.log("recheck replies or resolves given up", {
        runId,
        attempts: tries,
        left: later,
        ...(attemptNumber === undefined ? {} : { stepAttempt: attemptNumber }),
      });
    }
    progress.rechecks = true;
    delete progress.rechecksReplied;
    delete progress.rechecksResolved;
    delete progress.rechecksRefused;
    delete progress.recheckAttempts;
    await save();
  };
  /**
   * The replies owed to threads whose finding became more severe (NIC-2120). Best effort: one that
   * fails is logged and not tried again, since GitHub may have it. A finding closed since is
   * left alone.
   */
  const writeEscalations = async () => {
    const writer = github.conversation;
    while (writer !== undefined && progress.escalations?.[0] !== undefined) {
      const [{ findingId, commentId, body }, ...left] = progress.escalations;
      progress.escalations = left;
      await save();
      if (!records.some((record) => record.id === findingId)) continue;
      try {
        await writer.reply(target, commentId, `${body}\n\n${JUDGE_REPLY_MARKER}`);
      } catch (error) {
        deps.log("higher severity not said in the finding's thread", {
          runId,
          findingId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  };
  /** Why a retry must leave our earlier request for changes, by the PR as it is now. */
  const dismissalBlocked = async (): Promise<string | undefined> => {
    if (decision.counts.blocking > 0) return "a blocking finding is open";
    if (decision.event === "REQUEST_CHANGES") return "a should-fix finding fails the check";
    // The head's claim is held: no other run posts at this head meanwhile.
    const ours = await headReviews();
    const at = ours.findIndex((review) => review.marker.startsWith(ownMarker));
    if (ours[at]?.state !== "COMMENTED") return "this run's review isn't a standing comment";
    // Missing when an earlier version found the review by its marker.
    const reviewId = progress.reviewId ?? ours[at].id;
    if (reviewId === undefined) return "this run's review ID isn't known";
    progress.reviewId = reviewId;
    const { headSha } = await github.reader.pull(target);
    const later = [
      ...ours.slice(at + 1),
      ...(headSha === pr.headSha
        ? []
        : await poster.markersAt(pull, headSha, REVIEW_MARKER_PREFIX)),
    ];
    // A newer run that posted no review goes by the PR's last one, so that one counts too.
    const newer = (await deps.runs.newerRunPosted(run))
      ? (await deps.runs.getRun(runId))?.lastReviewEvent
      : undefined;
    return newer === "REQUEST_CHANGES" ||
      later.some((review) => review.state === "CHANGES_REQUESTED")
      ? "a newer review requests changes"
      : undefined;
  };
  /**
   * Runs a dismissal of our earlier reviews, and again shortly after when it fails for now
   * (NIC-2203): the earlier review would stand until another run. It never throws: the last
   * failure is logged like the others. Trying again is safe, since only reviews that still stand
   * are dismissed.
   */
  const dismissing = async (what: string, dismiss: () => Promise<void>) => {
    for (let attempt = 1; ; attempt += 1) {
      try {
        await dismiss();
        return;
      } catch (error) {
        const failure = error instanceof DismissalError ? error.cause : error;
        const again = attempt < DISMISSAL_ATTEMPTS && transient(failure);
        deps.log(`${what} not dismissed${again ? "; trying again" : ""}`, {
          runId,
          ...(error instanceof DismissalError
            ? { dismissed: error.dismissed, failed: error.failed }
            : {}),
          error: error instanceof Error ? error.message : String(error),
        });
        if (!again) return;
        await new Promise((resolve) => setTimeout(resolve, deps.dismissalRetryMs ?? 2_000));
      }
    }
  };
  /**
   * Our earlier request for changes, dismissed once this run's review is out (NIC-1744): a
   * COMMENT review never replaces it on GitHub, so it would show LGTMoose requesting changes
   * until an approval, which `gate.approve: false` never posts. Only for a decision that
   * requests none (`clearsChangesRequested`). Best effort: a dismissal GitHub refuses (a repo
   * that restricts who may dismiss, a review gone) is logged, and neither fails the run nor is
   * tried again; one that fails for now is (`dismissing`). An attempt that dies before this
   * leaves it to the retry (NIC-1858), which may come after a newer run's review: it dismisses
   * only while none of ours requests changes since.
   */
  const dismissStaleRequest = () =>
    dismissing("our earlier request for changes", async () => {
      if (postedEarlier) {
        const reason = await dismissalBlocked();
        if (reason !== undefined) {
          deps.log("our earlier request for changes left as it is", { runId, reason });
          return;
        }
      }
      const dismissed = await poster.dismissChangesRequested(pull, progress.reviewId);
      if (dismissed.length > 0) {
        deps.log("dismissed our earlier request for changes", { runId, reviews: dismissed });
      }
    });
  /**
   * Our earlier approvals, dismissed once this run's review leaves the approval to a person
   * (NIC-2000), or only those of `commitId`, once it no longer approves that commit (NIC-2453).
   * A quiet run goes by the PR's last review, which said the same. Best effort, as
   * `dismissStaleRequest`: a retry dismisses what's left. Not once a newer run approves: at the
   * same head, it may count on an approval from before.
   */
  const dismissApprovals = (commitId?: string) =>
    dismissing("our earlier approval", async () => {
      if (
        (await deps.runs.newerRunPosted(run)) &&
        (await deps.runs.getRun(runId))?.lastReviewEvent === "APPROVE"
      ) {
        deps.log("our earlier approval left as it is: a newer run approves", { runId });
        return;
      }
      const supersededBy = quiet ? run.lastReviewId : progress.reviewId;
      const dismissed = await poster.dismissApprovals(
        pull,
        supersededBy,
        !(progress.decided ?? decision).holds.includes("human_approval_required"),
        commitId,
      );
      if (dismissed.length > 0) {
        deps.log("dismissed our earlier approval", { runId, reviews: dismissed });
      }
    });
  try {
    // The fixes the review counted stay open: should this attempt die too, the failure path
    // mustn't pass the commit on what the review said (NIC-2106).
    if (
      fixesDropped &&
      decidedThen === undefined &&
      progress.decided !== undefined &&
      decision.conclusion !== undefined
    ) {
      const { conclusion } = decision;
      const { summary } = report;
      progress.decided = { ...progress.decided, conclusion, title: checkTitle(), summary };
      await save();
    }
    if (!progress.review) {
      // The mode this post runs in decides whether its findings reach GitHub (NIC-1141):
      // recorded holding the claims, before the review is written and the findings saved. Once
      // the review is out, no attempt records it again, so it stays the mode it was posted in.
      await deps.runs.recordShadow?.(runId, deps.shadow === true);
      progress.escalations = escalated.flatMap(({ id, commentId, finding, severity }) =>
        commentId === undefined
          ? []
          : [
              {
                findingId: id,
                commentId,
                body: escalationReply(pr.headSha, finding.severity, severity),
              },
            ],
      );
      // Our review on the head covers this run when it's complete, or when this run wouldn't
      // be complete either (see `coveringReviews`), and its run finished the head. A run that
      // didn't (it died after its review) leaves the head to this one, which posts a review
      // of its own. Holding the head's claim, nobody adds one between this look and the submit.
      // A run someone asked for (a full review, or one for replies) is never covered: it ran
      // because the head's review isn't the last word any more. Nor is the full review the
      // approval gate waits for (NIC-1712): the head's review is the one that held it. Nor is one
      // of a diff that changed since that review (NIC-2363).
      let coveredBy: string | undefined;
      const coverable =
        manifest.requested === undefined &&
        manifest.fullForApproval !== true &&
        manifest.diffChanged !== true
          ? coveringReviews(await headReviews(), report.complete)
          : [];
      const leavesToPerson = decision.holds.includes("human_approval_required");
      const requestsChanges = decision.event === "REQUEST_CHANGES";
      // Nor is a run that takes our approval of the head back (NIC-2453) or requests changes
      // (NIC-2457), while that approval stands: until we request changes after it.
      const standing =
        coverable.length === 0
          ? undefined
          : (await headReviews()).findLast(({ state }) =>
              ["APPROVED", "CHANGES_REQUESTED"].includes(state),
            )?.state;
      const overApproval = standing === "APPROVED" && (withdraws || requestsChanges);
      for (const review of overApproval ? [] : coverable) {
        // From then on the approval covers no run: its summary and label are out of date.
        if (review.state === "APPROVED" && standing !== "APPROVED") continue;
        // Nor is a run that leaves the approval to a person by our approval of the head, standing
        // or dismissed (NIC-2000): its summary and label say LGTMoose approved.
        if (leavesToPerson && ["APPROVED", "DISMISSED"].includes(review.state)) continue;
        // Nor is one that takes our approval back by one dismissed already (NIC-2453).
        if (withdraws && review.state === "DISMISSED") continue;
        // Nor one that requests changes, unless what was dismissed requested them too.
        if (requestsChanges && review.state === "DISMISSED") {
          const theirs = await theirProgress(markerRun(review.marker));
          if (theirs?.decided?.event !== "REQUEST_CHANGES") continue;
        }
        if (await finishedHead(review.marker)) {
          coveredBy = review.marker;
          break;
        }
      }
      if (coveredBy === undefined && quiet) {
        deps.log("the PR's review already says this; not posting another", { runId });
        progress.quiet = true;
        progress.decided = decidedNow();
        progress.withdrawsApproval = withdraws;
        if (decision.label !== undefined) progress.decisionLabel = decision.label;
      } else if (coveredBy === undefined) {
        // Saved with it, for a retry that finds the review by its marker.
        progress.owesDismissal = clearsChangesRequested(decision);
        progress.decided = decidedNow();
        progress.withdrawsApproval = withdraws;
        await saveIntent(true);
        try {
          const review = await poster.submitReview(pull, pr.headSha, payload);
          if (review.id !== undefined) progress.reviewId = review.id;
          for (const [i, finding] of review.payload.commented.entries()) {
            const id = review.commentIds[i];
            if (id !== undefined) commentIds.set(finding, id);
          }
        } catch (error) {
          // Refused, it's not on GitHub: let the next attempt claim both at once. Otherwise (a
          // timeout, a 5xx) it may be, and the claims stay until this task has stopped, when
          // the next attempt takes them over and looks.
          if (refused(error)) {
            await releaseLogged(keys.reviewClaim, claim.etag);
            await releaseLogged(headClaim, head.etag);
          }
          throw error;
        }
      } else {
        deps.log("the head already has our review; not posting another", { runId, coveredBy });
        progress.coveredBy = coveredBy;
      }
      // Saved before anything else is tried, so a retry knows the review and what it still owes.
      progress.review = true;
      await save();
      // What a full review's recheck left open (NIC-1123), once the close list is settled (the
      // saved one, if another attempt saved it) and the run counts: once per run, with the review.
      // Log only: a failed read here must never fail the post after its review is out.
      if (progress.coveredBy === undefined && manifest.recheck?.mode === "full") {
        await logStillOpen(
          deps,
          runId,
          manifest.recheck,
          recheckPlan?.writes.fixed ?? [],
          new Set(report.reraised),
          outdatedNow,
        ).catch((error: unknown) => {
          deps.log("couldn't log what the full review's recheck left open", {
            runId,
            error: error instanceof Error ? error.message : String(error),
          });
        });
      }
    }
    // Progress saved before `owesDismissal` was kept doesn't say: by this attempt's decision then.
    if (
      progress.coveredBy === undefined &&
      progress.quiet !== true &&
      (progress.owesDismissal ?? clearsChangesRequested(decision))
    ) {
      await dismissStaleRequest();
      progress.owesDismissal = false;
      await save();
    }
    // By what the review said: a retry once the head has moved can't decide again. An approval of
    // this commit was of another diff when the base changed it since (NIC-2363).
    const said = progress.decided ?? decision;
    const outdatedApproval =
      manifest.diffChanged === true && said.outcome !== "approve" && said.outcome !== "skipped";
    const everyApproval = said.holds.includes("human_approval_required") || outdatedApproval;
    if (
      progress.coveredBy === undefined &&
      progress.approvalsDismissed !== true &&
      (everyApproval || (progress.withdrawsApproval ?? withdraws))
    ) {
      // An approval of an earlier commit stays, except for the first two reasons.
      await dismissApprovals(everyApproval ? undefined : pr.headSha);
      progress.approvalsDismissed = true;
      await save();
    }
    // The recheck's fixes, closed now that this attempt holds the claims (and the run counts,
    // or they were saved already: see above). Not when another run's review covers this one:
    // that review is what the PR shows, and it still counts them.
    if (
      progress.coveredBy === undefined &&
      recheckPlan !== undefined &&
      recheckPlan.writes.fixed.length > 0 &&
      !progress.rechecks
    ) {
      recheckWrites = await applyRecheck(deps, runId, manifest, recheckPlan);
    }
    // The fix claims the recheck settled (NIC-1140): a finding still there goes back to its
    // usual place in the order. Only once it gave verdicts and the run still counts (a stale
    // run's recheck closed nothing, so its claims stay for the next run); each claim only while
    // it's the one the run saw. Never fails the post.
    if (
      progress.coveredBy === undefined &&
      recheckPlan !== undefined &&
      staleReason(latest, pr.headSha) === undefined
    ) {
      await clearFixClaims(deps, runId, manifest, recheckPlan.writes);
    }
    // What the judged replies led to, now that this attempt holds the run's claim.
    await writeRunReplies(true);
    // The `explain`s someone asked for: answered whatever the review came to.
    const explained = manifest.explanations ?? [];
    if (explained.length > 0 && !progress.explanations) {
      const writer = github.conversation;
      const replies = deps.replies;
      if (writer !== undefined && replies !== undefined) {
        const answered = await answerExplanations(
          explained,
          {
            runId,
            repo: `${target.owner}/${target.repo}`,
            prNumber: target.number,
            headSha: pr.headSha,
          },
          {
            store: deps.store,
            reply: (root, body) => writer.reply(target, root, body),
            comment: (body) => writer.comment(target, body),
            replies,
            log: (message, fields) => deps.log(message, fields),
          },
        );
        deps.log("explains answered", { runId, count: explained.length, answered });
      }
      progress.explanations = true;
      await save();
    }
    if (progress.coveredBy !== undefined) {
      await cover(progress.coveredBy);
      await releaseLogged(headClaim, head.etag);
      deps.log("covered", { runId, coveredBy: progress.coveredBy });
      return {
        runId,
        posted: false,
        coveredBy: progress.coveredBy,
        event: decision.event,
        complete: report.complete,
        findings: report.inline.length + report.body.length,
        reviewed: false,
      };
    }
    await recordFindings();
    await writeCheckRun();
    // The summary comment and the label are the PR's: once a run for a later event has
    // posted they're its, and this one leaves them alone. Checked right before each write.
    if (!progress.summary && !(await deps.runs.newerRunPosted(run))) {
      await writeSummary(saidHere?.summary ?? report.summary);
    }
    if (standingLabel !== undefined && !progress.label && !(await deps.runs.newerRunPosted(run))) {
      await writeLabel(standingLabel);
    }
    await writeEscalations();
    await writeRechecks();
  } catch (error) {
    // The review is on GitHub: record the run, with the summary comment if it got that far, so
    // a later run edits that comment and doesn't review the head again. Covered, it records
    // as covered, and on the PR's record only once it has written the PR's summary or label.
    // Then fail the step, whose retry finishes the rest.
    if (progress.review) {
      const finish =
        progress.coveredBy === undefined
          ? record()
          : deps.runs.coverRun(runId, coveredResult(progress));
      await finish.catch((recordError: unknown) => {
        deps.log("recording a partly posted run failed", {
          runId,
          error: recordError instanceof Error ? recordError.message : String(recordError),
        });
      });
    }
    throw error;
  }

  await record();
  const reviewedCode =
    attempted.some(
      (batch) =>
        batch.role === "reviewer" &&
        batch.attempts.some((attempt) => attempt.outcome === "reviewed"),
    ) || prepared.jobs.some((job) => job.done === true);
  if (
    reviewedCode &&
    manifest.conversationOnly !== true &&
    manifest.reviewedBefore === undefined &&
    manifest.verifySettled !== true &&
    (manifest.activeContributors?.length ?? 0) > 0 &&
    deps.runs.recordActiveContributors !== undefined
  ) {
    await deps.runs
      .recordActiveContributors(`${target.owner}/${target.repo}`, manifest.activeContributors ?? [])
      .catch((error: unknown) => {
        deps.log("active contributors not recorded", {
          runId,
          error: error instanceof Error ? error.message : String(error),
        });
      });
  }
  if (
    deps.multiTenant === true ||
    (deps.tenantId !== undefined && deps.tenantId !== DEFAULT_TENANT_ID)
  ) {
    const tenantId = deps.tenantId ?? DEFAULT_TENANT_ID;
    const occurredAt = new Date();
    const startRef = run.startedAt ?? run.createdAt;
    if (startRef !== undefined) {
      const startMs = Date.parse(startRef);
      const runDurationMs = Number.isFinite(startMs)
        ? Math.max(0, occurredAt.getTime() - startMs)
        : 0;
      const firstCommentRef = manifest.requestedAt ?? run.eventAt ?? startRef;
      const firstCommentStartMs = Date.parse(firstCommentRef);
      const isFirstCommentOnPr =
        !quiet &&
        progress.coveredBy === undefined &&
        run.lastReviewedSha === undefined &&
        run.summaryCommentId === undefined;
      const timeToFirstCommentMs =
        isFirstCommentOnPr && Number.isFinite(firstCommentStartMs)
          ? Math.max(0, occurredAt.getTime() - firstCommentStartMs)
          : undefined;
      emitRunTimingMetrics((message, fields) => deps.log(message, fields), {
        tenantId,
        runId,
        runDurationMs,
        ...(timeToFirstCommentMs === undefined ? {} : { timeToFirstCommentMs }),
        now: occurredAt,
      });
    }
    if (
      reviewedCode &&
      manifest.conversationOnly !== true &&
      manifest.reviewedBefore === undefined &&
      manifest.verifySettled !== true
    ) {
      const installAt = await deps.runs.tenantCreatedAt?.().catch(() => undefined);
      const timeToFirstReviewMs = computeTimeToFirstReviewMs(installAt, occurredAt);
      emitOnboardingFunnelEvent((message, fields) => deps.log(message, fields), {
        tenantId,
        stage: "first_review",
        source: "post.review",
        eventId: `first_review:${tenantId}:${runId}`,
        occurredAt,
        ...(timeToFirstReviewMs === undefined ? {} : { timeToFirstReviewMs }),
      });
    }
  }
  // What the decision settled for the named checks (NIC-1241), only now it's posted (or recorded
  // in shadow mode): a run that failed, went stale or was superseded never gets here. Not
  // recorded (a failed write is only logged: the decision is already posted), the head keeps the
  // rows of an earlier decision there, which no later run falls back on (`lastDecisionStands`).
  // With none there, `review` and a claims-only run at this head count any check the base asks as
  // a change, with or without an override (`decisionChangedBy`), and decide again.
  // A run that asked no checks (the base branch turned them all off) records that too, so the
  // head's last decision has none. A conversation-only run never posts a decision, so it's left
  // out.
  if (manifest.conversationOnly !== true) {
    await recordNamedCheckDecision(
      deps.namedChecks,
      prepared,
      manifest.checks ?? { defined: [] },
      // On a retry that goes by the posted decision, which overrides it counted isn't known: none
      // is recorded, so one that applies is decided again (NIC-2294).
      // One a spend cap left out of a run that only decides again isn't recorded either, so a later
      // `review` asks it (NIC-2407). An overridden one doesn't count, so it needn't be asked.
      (settledChecks ?? [])
        .filter(
          (check) =>
            manifest.reviewedBefore === undefined ||
            check.overridden ||
            check.reason !== CHECK_SPEND_CAP_NOTE,
        )
        .map((check) => (decidedThen === undefined ? check : { ...check, overridden: false })),
      runId,
    ).catch((error: unknown) => {
      deps.log("named checks' decision not recorded", {
        runId,
        error: error instanceof Error ? error.message : String(error),
      });
    });
  }
  await releaseLogged(headClaim, head.etag);
  // A PR turned away for its author's credentials, now reviewed on them: its notice says so.
  // Only once the review is posted (not for a conversation-only or superseded run), and only
  // for the code review's own batches, those it resumed from earlier runs included.
  await noteCredentialsAdded(deps, runId, manifest, [
    ...attempted.filter((batch) => batch.role === "reviewer").flatMap((batch) => batch.attempts),
    ...(await resumedAttempts(deps, runId, manifest)),
  ]);
  deps.log("posted", {
    runId,
    event,
    complete: report.complete,
    reviewed: !quiet,
    outdated: outdated.length,
    reopened: reopened.length,
    escalated: report.escalated.length,
  });
  return {
    runId,
    posted: true,
    event,
    complete: report.complete,
    findings: fresh,
    reviewed: !quiet,
    ...(reviewedCode &&
    manifest.reviewedBefore === undefined &&
    manifest.verifySettled !== true &&
    progress.coveredBy === undefined &&
    deps.shadow !== true &&
    report.complete &&
    event !== "REQUEST_CHANGES" &&
    prepared.config.verify !== undefined &&
    verifyRunsAfterReview(prepared.config.verify)
      ? {
          verifyAfter: {
            installationId: manifest.installationId,
            repo: `${target.owner}/${target.repo}`,
            prNumber: target.number,
          },
        }
      : {}),
  };
}
