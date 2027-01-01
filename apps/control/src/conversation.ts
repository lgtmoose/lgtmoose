import {
  ConfigError,
  type CheckMode,
  type VerifyRunsBlock,
  type VerifyRunsPolicy,
} from "@lgtmoose/config";
import {
  SKIP_LABEL,
  isMoneyOrSecurity,
  type CheckRerunJob,
  type FindingBlocker,
  type ReviewJob,
  type Severity,
  orgOption,
} from "@lgtmoose/core";
import {
  appliesTo,
  approveLearning,
  forgetLearning,
  learningsForPullRequest,
  proposeLearning,
  summarizeLearning,
  type Learning,
  type LearningDeps,
  type LearningStore,
  type OrgRole,
  type Permission,
} from "@lgtmoose/learnings";
import { headKeys } from "@lgtmoose/pipeline";
import type { ListedReviewComment, RerequestedCheck } from "@lgtmoose/poster";
import { midLine } from "@lgtmoose/summary";
import {
  addressesDocsHandle,
  handleHint,
  helpText,
  learningProposal,
  parseCommands,
  repeatedTagReply,
  type Command,
  type DeclineCommand,
} from "./commands.js";
import { decisionChangedBy, type NamedCheckStore } from "./named-checks.js";
import { describeFinding } from "./explain.js";
import {
  VERIFY_PLAN_OFF,
  parseStoredPlan,
  planOfOtherDiff,
  verifyPlanReply,
} from "./verify-plan.js";
import { answerFinding, type AnswerDeps } from "./dashboard-findings.js";
import { verifyFingerprint } from "./verify-findings.js";
import type { BranchActivity } from "./github-access.js";
import { verifyRunCommand, type VerifyRunRecord, type VerifyRunRequest } from "./verify-run.js";
import { patternKey, rememberText } from "./outcome-learning.js";
import { JUDGE_REPLY_MARKER, isTrivialReply, type ReplyStore } from "./replies.js";
import { relinkFindings, type CommentLink, type UnlinkedFinding } from "./relink.js";
import { logUnlinkedFindingThread } from "./log.js";
import {
  authorMayDeclineBlocking,
  declineRefusal,
  type AuthorDecline,
  type DeclineSource,
} from "./author-decline.js";
import {
  authorDeclineDetail,
  authorNeverClears,
  authorWithoutWriteAccess,
  resolutionHeld,
  withHint,
  type HeldReason,
} from "./thread-policy.js";

/**
 * The conversation handler: comment jobs the dispatcher forwards, on a path that doesn't clone
 * or run a model. Comments that hold `@lgtmoose` commands are handled here; others are left for
 * the reply judge (NIC-833), which this returns `deferred` for.
 *
 * Every fact about who asked comes from GitHub: the comment's author, their permission on the
 * repository, their org role. The comment's text only says which command they asked for.
 * Replies never echo comment text unescaped.
 */

/** Marks our replies, so a reply is never read as a command (bots are skipped besides). */
export const REPLY_MARKER = "<!-- lgtmoose:command-reply -->";

/** The most learnings listed by `learnings`. */
export const MAX_LISTED_LEARNINGS = 30;

/**
 * What a conversation job is about: an issue comment on the PR, a review comment on the diff, or
 * the body of a submitted review (`review`, read for commands only).
 */
export type CommentKind = "comment" | "review_comment" | "review";

/** The kinds GitHub takes reactions on: submitted reviews have no reactions API. */
export type ReactableKind = Exclude<CommentKind, "review">;

/** The comment a job is about, as GitHub reports it. */
export interface CommentInfo {
  body: string;
  author: string;
  authorIsBot: boolean;
  /**
   * For a review comment, the thread's first comment: the one it replies to, or itself when it
   * starts the thread. That's the comment a finding records.
   */
  threadRootId?: number;
  /** When it was written, as GitHub says: how far `comments_through` moves. */
  createdAt?: string;
  /**
   * Changed since it was written, by its author or anyone with write access (NIC-1397). Left out
   * for a submitted review: GitHub's REST API doesn't say when one was edited.
   */
  edited?: boolean;
}

/** A file a pull request changes: its path at head, and for a rename, its path before. */
export interface ChangedFile {
  path: string;
  previousPath?: string;
}

export interface PullInfo {
  headSha: string;
  /** The base commit: where the repo config is read. Left out by older fakes. */
  baseSha?: string;
  /**
   * The PR's base branch and the repository's default branch (NIC-1203): `decline.blocking_by`
   * applies only to a PR based on the default branch, as GitHub says when it's checked. Left
   * out, it doesn't apply.
   */
  baseRef?: string;
  defaultBranch?: string;
  author: string;
  open: boolean;
  /** Left out by older fakes. */
  draft?: boolean;
  /**
   * The head's repository as `owner/name` (NIC-1319): the base's own for a same-repository PR,
   * another for a fork, null when the fork is gone. Left out by older fakes, which read as a
   * fork, so `verify` never runs one.
   */
  headRepo?: string | null;
  /**
   * The head's branch, and the author's account type as GitHub gave it, such as `User` (NIC-1987):
   * what a verify run that nobody asked for is checked by. Left out, it gets none.
   */
  headRef?: string;
  authorAccountType?: string;
  /** Its labels, and when GitHub last changed it (NIC-2114). Left out by older fakes. */
  labels?: readonly string[];
  updatedAt?: string;
}

export type Reaction = "+1" | "confused";

/** GitHub for one installation, as the conversation handler uses it. `repo` is owner/name. */
export interface ConversationGitHub {
  /** The App's slug: the bot is `@<slug>`. */
  slug(): Promise<string>;
  /**
   * The comment; undefined when it's gone. `prNumber` lets a reply sent with a pending review be
   * told from an edited one (NIC-2278); without it, such a reply counts as edited.
   */
  comment(
    kind: ReactableKind,
    repo: string,
    commentId: number,
    prNumber?: number,
  ): Promise<CommentInfo | undefined>;
  /** A submitted review's body and author; undefined when it's gone. */
  review(repo: string, number: number, reviewId: number): Promise<CommentInfo | undefined>;
  pull(repo: string, number: number): Promise<PullInfo>;
  /**
   * The bots the repo config at `baseSha` trusts to ask for a review (`review.trusted_bots`).
   * Optional: without it, no bot's comment counts.
   */
  trustedBots?(repo: string, baseSha: string): Promise<readonly string[]>;
  /**
   * The commit `branch` points at now, from `git/ref/heads/<branch>` (never a tag of the same
   * name), for `decline.blocking_by` (NIC-1203). Optional: without it, nobody is listed.
   */
  branchTip?(repo: string, branch: string): Promise<string>;
  /**
   * The logins the repo config at commit `sha` lets decline a blocking finding on their own PR
   * (`decline.blocking_by`, NIC-1203), lowercased. Throws a `ConfigError` when the config there
   * is invalid. Optional: without it, nobody.
   */
  declineBlockingBy?(repo: string, sha: string): Promise<readonly string[]>;
  /** The merge base of a base commit and a head (NIC-2363). Optional: without it, any is another. */
  mergeBase?(repo: string, baseSha: string, headSha: string): Promise<string>;
  /**
   * Named checks in `.lgtmoose.yaml` at commit `sha` (the PR's base, NIC-1241). Throws a
   * `ConfigError` when the config there is invalid. Optional: without it, an override can't be
   * confirmed.
   */
  namedChecksAt?(
    repo: string,
    sha: string,
  ): Promise<readonly { name: string; instruction: string; mode: CheckMode }[]>;
  /**
   * Whether the repo config at `baseSha` turns on the verification plan (`verify_plan.enabled`,
   * NIC-1284). Throws a `ConfigError` when the config there is invalid. Optional: without it,
   * `verify-plan` is refused.
   */
  verifyPlanEnabled?(repo: string, baseSha: string): Promise<boolean>;
  /**
   * The `verify:` block in `.lgtmoose.yaml` at commit `sha` (NIC-1319), undefined when there's
   * none. Throws a `ConfigError` when the block there is invalid. Only ever asked at branch tips:
   * the base branch, and the default branch for `branches`. Optional: without it, `verify` can't be accepted.
   */
  verifyRunsBlockAt?(repo: string, sha: string): Promise<VerifyRunsBlock | undefined>;
  /**
   * The newest activity on a branch, which names who pushed its head (`latestBranchActivity`,
   * NIC-1987). Throws when it can't be read. Optional: without it, no automatic verify run starts.
   */
  latestActivity?(repo: string, branch: string): Promise<BranchActivity | undefined>;
  /** The files the PR changes: each one's path at head, and its path before for a rename. */
  files(repo: string, number: number): Promise<ChangedFile[]>;
  /**
   * The PR's review comments (`pullReviewComments`), to link findings saved without their
   * comment's ID (NIC-1815). Optional: without it, none are.
   */
  reviewComments?(repo: string, number: number): Promise<ListedReviewComment[]>;
  /** The collaborators API: a login's permission on the repository; `none` when unread. */
  permission(repo: string, login: string): Promise<Permission>;
  /** The same, but throws when GitHub can't say, so `decline` can tell the two apart. */
  permissionOrThrow(repo: string, login: string): Promise<Permission>;
  /** The org memberships API: an owner is `admin`. For a user account, only that user. */
  orgRole(org: string, login: string): Promise<OrgRole>;
  react(kind: ReactableKind, repo: string, commentId: number, content: Reaction): Promise<void>;
  /**
   * Whether the check run or suite someone asked to run again on `sha` is ours (NIC-2114).
   * Optional, with `restoreCheck`: without them, a "Re-run" does nothing.
   */
  isOurCheck?(repo: string, sha: string, asked: RerequestedCheck): Promise<boolean>;
  /** Writes our check's result on `sha` again, with a note (`GitHubPoster.restoreCheckRun`). */
  restoreCheck?(repo: string, sha: string, note?: string): Promise<void>;
  /**
   * A reply: in the thread for a review comment, on the PR for an issue comment or a submitted
   * review (whose `commentId` is then the review's ID).
   */
  reply(
    kind: CommentKind,
    repo: string,
    number: number,
    commentId: number,
    body: string,
  ): Promise<void>;
}

/** One of our findings, as `explain` and `ignore` read it. */
export interface StoredFinding {
  id: string;
  severity: Severity;
  ruleCategory: string;
  title: string;
  body: string;
  path: string | undefined;
  line: number | undefined;
  status: string;
  raisedAtSha: string;
}

/**
 * What claiming the PR's handle hint came to (NIC-1119):
 * - `claimed`: this comment may post it now;
 * - `mine-posted`: this comment already posted it (a retry after a later step failed);
 * - `mine-pending`: this comment holds an unposted claim that may still be posting;
 * - `other-posted`: another comment posted it;
 * - `other-pending`: another comment holds an unposted claim on it.
 */
export type HintClaim =
  "claimed" | "mine-posted" | "mine-pending" | "other-posted" | "other-pending";

/** The database, as the conversation handler uses it. `repo` is passed as the job has it. */
export interface ConversationStore {
  /** The PR's verify findings with this scenario ID, any app's and status (NIC-1397). */
  verifyFindings(
    repo: string,
    number: number,
    scenario: string,
  ): Promise<{ id: string; fingerprint: string; status: string }[]>;
  /** Pauses automatic reviews of the PR (`by` a login), or resumes them (`undefined`). */
  setPaused(repo: string, number: number, by: string | undefined): Promise<void>;
  /** Whether a run posted for the PR at this head (it was reviewed). */
  reviewedHead(repo: string, number: number, headSha: string): Promise<boolean>;
  /** The PR's last reviewed head, which an `override` decides again at; undefined with none. */
  lastReviewedHead(repo: string, number: number): Promise<string | undefined>;
  /**
   * The PRs whose newest event had `sha` as their head (NIC-2114), forks' too. GitHub says
   * whether it still is. Optional: without it, a "Re-run" finds none.
   */
  pullsAtHead?(repo: string, sha: string): Promise<number[]>;
  /**
   * Whether the PR's newest decision at `headSha` was held because its review was incomplete
   * (NIC-2114): `review` counts that head as reviewed. Optional: without it, never.
   */
  incompleteReview?(repo: string, number: number, headSha: string): Promise<boolean>;
  /**
   * Whether the PR's newest review of `headSha` left planned files unread (NIC-2560): a batch
   * failed or waited on the author's credentials, say. Not one held as incomplete only for what no
   * review reads (a lockfile, vendored code). Optional: without it, never.
   */
  filesUnread?(repo: string, number: number, headSha: string): Promise<boolean>;
  /**
   * Whether the PR's newest decision at `headSha` left a file unread that the review of it
   * skipped and the config no longer does (NIC-2604): `review` reads it, before anything else that
   * waits is decided again. Optional: without it, never.
   */
  skippedUnread?(repo: string, number: number, headSha: string): Promise<boolean>;
  /**
   * Whether one of our open or outdated findings on the PR is marked fixed and no recheck has
   * checked that claim at `headSha` (NIC-1206): a `review` of a reviewed head rechecks those.
   * Only claims the recheck can take count. In `shadow` mode an unanswered shadow finding does,
   * as the recheck takes it there. Optional: without it, a reviewed head is only ever "already
   * reviewed".
   */
  pendingFixClaims?(
    repo: string,
    number: number,
    headSha: string,
    shadow: boolean,
  ): Promise<boolean>;
  /**
   * Whether the PR's newest decision at `headSha` counted another reviewer's comment (NIC-2270),
   * whose thread may be resolved now, or a finding of ours was answered (NIC-2370) or
   * reopened (NIC-2448) since: `review` there decides again. Out of `shadow` mode, never on a head
   * with a decision made in it
   * (`decisionStaleAt`). Optional: without it, never.
   */
  decisionStale?(repo: string, number: number, headSha: string, shadow: boolean): Promise<boolean>;
  /**
   * The PR's latest posted review at `headSha` and the base it had then (NIC-2363), when that was
   * kept (`reviewedBaseAt`). Optional: without it, a changed base isn't looked for.
   */
  reviewedBase?(
    repo: string,
    number: number,
    headSha: string,
  ): Promise<{ baseSha: string } | undefined>;
  /** Our finding whose inline comment is `commentId`. */
  findingByComment(
    repo: string,
    number: number,
    commentId: number,
  ): Promise<StoredFinding | undefined>;
  /**
   * The PR's findings with no review comment ID whose run posted a review (NIC-1815), for
   * `relinkFindings`. Optional, with `linkComments`: without them, none are linked again.
   */
  unlinkedFindings?(repo: string, number: number): Promise<UnlinkedFinding[]>;
  /** Stores findings' review comment IDs and marks the tried ones, as `RelinkPorts.link` says. */
  linkComments?(links: readonly CommentLink[], tried: readonly string[]): Promise<number>;
  /**
   * Our open or outdated findings on the PR (NIC-1817), for the `learn:` reply. Out of shadow mode
   * (`shadow` false), an unposted shadow finding isn't one: nobody can see it. Optional: without
   * it, the reply doesn't mention them.
   */
  openFindings?(repo: string, number: number, shadow: boolean): Promise<StoredFinding[]>;
  /** Our findings on `path` at `line` (within their span). */
  findingsAt(repo: string, number: number, path: string, line: number): Promise<StoredFinding[]>;
  /**
   * Declines an open or outdated finding, with a `declined` event by the person. Returns false
   * when it wasn't open or outdated any more.
   */
  decline(findingId: string, login: string, commentId: number): Promise<boolean>;
  /**
   * Marks an open or outdated finding fixed (NIC-2273), as `lgtmoose findings ack <id> fixed`
   * does. False when it's closed, isn't on a line the recheck can read, or has a claim already;
   * or when it was claimed before and its stored reason says it was found still there at
   * `headSha`. A held `ignore` or declining reply since replaces that reason, and then it can be
   * claimed again at that head.
   */
  claimFix?(findingId: string, login: string, headSha: string): Promise<boolean>;
  /**
   * Records that the PR's author's `ignore` didn't count (NIC-1202) as the open finding's reason
   * it can't close yet: it needs someone else's decline. Not while a fix claim waits for a
   * recheck: one not checked at `headSha`, the PR's head as GitHub gives it now. Optional:
   * without it, the next run doesn't know.
   */
  heldDecline?(findingId: string, blocker: FindingBlocker, headSha: string): Promise<void>;
  /**
   * The reply that last declined or disputed the finding, as the reply judge stored it
   * (redacted; untrusted), for `remember` (NIC-1081). Undefined when there's none on record.
   */
  declineReason?(findingId: string): Promise<{ author: string; body: string } | undefined>;
  /**
   * Moves the PR's `comments_through` up to `at` (never back): comments up to then are
   * handled, so the reconciler only queues ones written later.
   */
  commentsThrough?(repo: string, number: number, at: Date): Promise<void>;
  /**
   * Claims the PR's one-time hint with the App's real handle (NIC-1119), for `claimant`: the
   * comment's ID, or `review-<id>` for a submitted review. `claimed` when it may post the hint:
   * the PR has had none; or an earlier claim was never posted and is either this claimant's own
   * and over two minutes old (a retry, with no attempt still posting) or anyone's and over 15
   * minutes old (its Lambda died). Otherwise it says whose the claim is and whether it was
   * posted (`HintClaim`).
   */
  claimHandleHint?(repo: string, number: number, claimant: string): Promise<HintClaim>;
  /** Records that the claimed hint was posted, so the claim never goes stale. */
  handleHintPosted?(repo: string, number: number): Promise<void>;
  /**
   * Gives `claimant`'s unposted claim back after its post failed, so a later comment can still
   * get the hint. Only the claim this claimant made last: one taken since by another comment, or
   * by a later attempt of the same one, or a posted one, is left alone.
   */
  releaseHandleHint?(repo: string, number: number, claimant: string): Promise<void>;
  /**
   * Claims the App's reply to one comment (NIC-1829), `<kind>:<id>`, before it's posted. True
   * when it may post: no job for that comment has claimed it. One statement, so two jobs for the
   * same comment can't both claim it. Optional: without it, the reply is posted unclaimed.
   */
  claimCommentReply?(repo: string, number: number, key: string): Promise<boolean>;
  /**
   * Whether `key` is claimed: a job has run the comment's commands already (NIC-1869). Optional:
   * without it, every job for a comment runs them.
   */
  commentReplyClaimed?(repo: string, number: number, key: string): Promise<boolean>;
  /**
   * Gives the claim on `key` back after its post failed, so the job's retry can post the reply.
   * Optional: without it, a claim whose post failed holds, and that reply isn't posted.
   */
  releaseCommentReply?(repo: string, number: number, key: string): Promise<void>;
  /**
   * Records an accepted verify run (NIC-1319), its repository lowercased here, as GitHub
   * compares names. A request already recorded (the same `requestKey` on the PR, a redelivery)
   * records nothing new. Returns the run's ID, the earlier one's on a redelivery. Optional:
   * without it, `verify` can't be accepted.
   */
  recordVerifyRun?(run: VerifyRunRecord): Promise<string>;
  /**
   * What a review run found and on which pull request, for the verify run that may follow a clean
   * one (NIC-1987); undefined when this tenant has no such run.
   */
  reviewOutcome?(runId: string): Promise<ReviewOutcome | undefined>;
  /**
   * The apps with a verify run at this head that wasn't blocked, leaving out any that has one
   * under `requestKey`, so a redelivered job finds its own again (NIC-1987).
   */
  verifiedApps?(
    repo: string,
    number: number,
    headSha: string,
    requestKey: string,
  ): Promise<ReadonlySet<string>>;
}

/** A review run as the database has it (`review_runs`, with its pull request). */
export interface ReviewOutcome {
  repo: string;
  prNumber: number;
  /** The installation the pull request's row records. */
  installationId?: number;
  headSha: string;
  status: string;
  reviewsCode: boolean;
  shadow: boolean;
  complete: boolean;
  /** `approve`, `request_changes`, `comment` or `skipped`; undefined when it made none. */
  decision?: string;
  /** Open blocking findings it counted; undefined when not kept. */
  blocking?: number;
  holds: readonly string[];
}

export interface ConversationDeps {
  github(installationId: number): Promise<ConversationGitHub>;
  store: ConversationStore;
  learnings: LearningStore;
  /** The most pending learnings one author may have (`LearningDeps.maxPendingPerAuthor`). */
  maxPendingLearnings?: number;
  /**
   * Replies on our findings' threads, waiting for the reply judge. Left out, replies are
   * deferred as before.
   */
  replies?: ReplyStore;
  /**
   * The most `explain`s the explainer answers per PR per run (`maxExplanations`). Left out or
   * 0, or without `replies`, `explain` replies with the finding as it's stored.
   */
  maxExplanations?: number;
  /**
   * Other handles commands may use besides `@<slug>` (`commandAliases`, NIC-1119), such as
   * `lgtmoose` for an App called `lgtmoose-<org>`. Left out: only the App's own handle.
   */
  commandAliases?: readonly string[];
  /**
   * Whether a comment using `@lgtmoose` where the App is called something else gets the one-time
   * hint with the real handle (`commandHint`, NIC-1119). It assumes no other App called
   * `lgtmoose` answers on the repository. Left out: on.
   */
  commandHint?: boolean;
  /**
   * Outcome learning (NIC-1081): a finding `ignore` declined may complete a repeated rejection.
   * Left out, an `ignore` teaches nothing. Failures are logged, never thrown.
   */
  outcomes?: {
    rejected(
      installationId: number,
      repo: string,
      rejected: readonly { findingId: string; commentId?: number }[],
    ): Promise<void>;
  };
  /**
   * Reads a head's stored verification plan by its key (`headKeys(...).verifyPlan`, NIC-1284),
   * undefined when none is stored. `verify-plan` posts a stored plan itself and queues a run only
   * when there's none. Left out, `verify-plan` replies that the plan couldn't be read.
   */
  storedPlan?(key: string): Promise<string | undefined>;
  /**
   * The deployment's verify-run policy (`verify` in lgtmoose.config.ts, NIC-1319): the
   * repositories that may run and the hosts it approves. Left out: verify runs are off, and
   * `verify` answers so.
   */
  verifyRuns?: VerifyRunsPolicy;
  /**
   * Starts an accepted verify run's workflow (NIC-1357). Left out (docker compose), an accepted
   * run is recorded `blocked`: "runner not deployed".
   */
  startVerifyRun?(run: {
    verifyRunId: string;
    installationId: number;
    tenantId?: string;
  }): Promise<void>;
  /** The dashboard's answers to findings, which `decline` goes through (NIC-1397). */
  answers: AnswerDeps;
  /** The job queue, for reviews a command asks for. */
  queue: { send(job: ReviewJob): Promise<void> };
  /** In shadow mode nothing is written to GitHub: reactions and replies are logged. */
  shadow: boolean;
  log(message: string, fields?: Record<string, unknown>): void;
  now?: () => Date;
  /**
   * Named-check overrides and the checks the PR's last decision settled (NIC-1241), in the
   * database. Left out, `override` says it can't be recorded.
   */
  namedChecks?: NamedCheckStore;
}

export type ConversationResult =
  | { action: "commands"; commands: string[]; ok: boolean; replied: boolean }
  /** A reply on one of our findings' threads, recorded for the judge (`queued`: a run asked). */
  | { action: "reply"; queued: boolean }
  /**
   * A reply on a thread the App started with no finding linked to it (NIC-1816), answered with
   * how to decline the finding by its ID (`replied`: false in shadow mode, where it's logged).
   */
  | { action: "unlinked"; replied: boolean }
  /** The PR's author resolved a finding's thread: marked fixed, for a recheck (NIC-2273). */
  | { action: "claimed"; findingId: string }
  /** A clean review's verify run that nobody asked for (NIC-1987), or why there's none. */
  | { action: "verify_after_review"; started: boolean; reason?: string }
  /** A "Re-run" (NIC-2114): the PRs a run was asked for, and why the others got none. */
  | { action: "rerun"; started: number[]; notes: string[] }
  | { action: "deferred"; reason: string }
  | { action: "ignored"; reason: string };

/** What one command did: whether it went through, and what to say, if anything. */
interface Outcome {
  ok: boolean;
  reply?: string;
}

const RANK: Record<Permission, number> = {
  admin: 5,
  maintain: 4,
  write: 3,
  triage: 2,
  read: 1,
  none: 0,
};

const short = (sha: string) => sha.slice(0, 7);
const sameLogin = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** Ends a suggested `findings ack` command: the repository's owner, with several tenants. */
const ackOrg = (repo: string, answers: Pick<AnswerDeps, "multiTenant">) =>
  orgOption(answers.multiTenant === true ? repo.split("/")[0] : undefined);

/** What a command in a thread says when the thread isn't one of our findings'. */
const NOT_OUR_THREAD = "This thread isn't one of my findings.";

/**
 * The answer on a thread the App started that no finding is linked to, even after the re-link
 * (NIC-1816). The finding can't be named here, so it says where to find its ID and how to
 * decline it by that.
 */
export function unlinkedThreadReply(
  repo: string,
  prNumber: number,
  answers: Pick<AnswerDeps, "multiTenant">,
): string {
  return [
    "I can't link this thread to one of my findings, so I can't act on replies here.",
    `To decline the finding, find its ID on this pull request's page on the dashboard, or with \`lgtmoose findings ${repo}#${prNumber}\`.`,
    `Then use Decline on the dashboard, or \`lgtmoose findings ack <id> declined --reason "…"${ackOrg(repo, answers)}\`.`,
  ].join(" ");
}

/**
 * Whether the thread `root` starts is the App's own: its first comment is `<slug>[bot]`'s. Asked
 * only once no finding is linked to it, even after the re-link (`relinkingStore`). When it is,
 * that's logged as a warning with its metric (NIC-1816): a break in linking shows up there.
 */
async function unlinkedAppThread(
  deps: ConversationDeps,
  github: ConversationGitHub,
  job: ReviewJob,
  commentId: number,
  root: number,
): Promise<boolean> {
  const bot = `${await github.slug()}[bot]`;
  const rootComment = await github.comment("review_comment", job.repo, root);
  if (rootComment === undefined || !sameLogin(rootComment.author, bot)) return false;
  logUnlinkedFindingThread((message, fields) => deps.log(message, fields), {
    repo: job.repo,
    prNumber: job.prNumber,
    commentId,
    threadRootId: root,
  });
  return true;
}

/** The handles commands may use here: the App's own, then the deployment's aliases. */
const handles = (deps: Pick<ConversationDeps, "commandAliases">, slug: string): string[] => [
  slug,
  ...(deps.commandAliases ?? []),
];

/**
 * Whether a comment with no command for this App gets the handle hint (NIC-1119): it mentions
 * `@lgtmoose` followed by a whole command, `lgtmoose` isn't this App's slug or an alias, and the
 * deployment hasn't turned the hint off (`commandHint`). Without a store that can record the
 * hint, no comment is treated this way: it goes down the normal path instead.
 */
function wantsHint(deps: ConversationDeps, body: string, slug: string): boolean {
  return (
    deps.commandHint !== false &&
    deps.store.claimHandleHint !== undefined &&
    addressesDocsHandle(body, handles(deps, slug))
  );
}

/**
 * Whether the reply judge would read this comment: a reply, not the root, in the thread of one
 * of our findings that's still open or outdated, with the judge on. The same conditions as
 * `recordReply`, so a wrong-handle comment on a resolved finding gets the 😕 like any other.
 */
async function judgeReads(
  deps: ConversationDeps,
  job: ReviewJob & { commentId: number },
  kind: ReactableKind,
  comment: CommentInfo,
): Promise<boolean> {
  const root = comment.threadRootId;
  if (kind !== "review_comment" || root === undefined || root === job.commentId) return false;
  if (deps.replies === undefined) return false;
  const finding = await deps.store.findingByComment(job.repo, job.prNumber, root);
  return finding !== undefined && (finding.status === "open" || finding.status === "outdated");
}

/**
 * What became of a hint:
 * - `posted`: posted now;
 * - `mine`: this comment's own, posted before or being posted by an overlapping delivery;
 * - `already`: another comment posted it;
 * - `pending`: another comment's claim on it may still be posting;
 * - `failed`: posting failed;
 * - `shadow`: only logged, in shadow mode.
 *
 * Only `already` earns the 😕: the PR has the hint, and this comment did nothing.
 */
type HintOutcome = "posted" | "mine" | "already" | "pending" | "failed" | "shadow";

/**
 * The one-time hint (NIC-1119) for a comment that used `@lgtmoose` where this App is called
 * something else. It's posted once per PR and carries the reply marker, so nothing reads it as a
 * command.
 *
 * - **Claimed before it's posted:** once posted, that's recorded. A claim left unposted by a
 *   Lambda that died can be claimed again: by the same comment's retry after two minutes, or by
 *   any comment after 15. Rarely, that posts the hint twice: an attempt that posted it but died
 *   before recording so is retried and posts it again. That's accepted, as the hint is a
 *   courtesy.
 * - **When the post fails** (a 502, a locked conversation): the claim is given back, so a later
 *   comment can still get the hint, and the failure is logged, not thrown. The comment's job
 *   carries on.
 * - **In shadow mode:** logged, and not posted or claimed.
 */
async function hintHandle(
  deps: ConversationDeps,
  job: ReviewJob,
  slug: string,
  /** The comment's ID, or `review-<id>`: a retry of the same one may claim the hint again. */
  claimant: string,
  post: (body: string) => Promise<void>,
): Promise<HintOutcome> {
  const { store } = deps;
  const where = { repo: job.repo, prNumber: job.prNumber };
  if (deps.shadow) {
    deps.log("shadow: handle hint not posted", where);
    return "shadow";
  }
  if (store.claimHandleHint === undefined) return "pending";
  const claim = await store.claimHandleHint(job.repo, job.prNumber, claimant);
  // This comment has the hint already, posted or being posted: nothing more, and no 😕.
  if (claim === "mine-posted" || claim === "mine-pending") return "mine";
  if (claim === "other-posted") return "already";
  // Another comment is posting it, or died doing so: say nothing, as the hint may come yet.
  if (claim === "other-pending") return "pending";
  try {
    await post(`${handleHint(slug)}\n\n${REPLY_MARKER}`);
  } catch (error) {
    deps.log("handle hint not posted", {
      ...where,
      error: error instanceof Error ? error.message : String(error),
    });
    try {
      await store.releaseHandleHint?.(job.repo, job.prNumber, claimant);
    } catch {
      // Left claimed: it goes stale, and a later comment can claim it then.
    }
    return "failed";
  }
  deps.log("handle hint posted", where);
  try {
    await store.handleHintPosted?.(job.repo, job.prNumber);
  } catch {
    // Unrecorded: once the claim is stale, a later comment may post one more hint.
  }
  return "posted";
}

/**
 * Posts the App's reply to a comment once (NIC-1829): a command's reply, or the answer on a
 * thread with no finding linked. The comment is claimed first (`claimCommentReply`), so a job
 * retried after the reply was posted, or a second job for the same comment (the reconciler's),
 * posts nothing. When the post fails, the claim is given back and the error thrown, so the job's
 * retry posts it, as before claims. A GitHub error that made the comment all the same posts a
 * second copy then, as before. If the release fails too, the claim holds and that reply isn't
 * posted; that's logged. Returns whether this job posted it. Without a store that claims, the
 * reply is posted unclaimed.
 */
async function replyOnce(
  deps: ConversationDeps,
  github: ConversationGitHub,
  job: ReviewJob & { commentId: number },
  kind: CommentKind,
  body: string,
): Promise<boolean> {
  const { store } = deps;
  const post = () => github.reply(kind, job.repo, job.prNumber, job.commentId, body);
  if (store.claimCommentReply === undefined) {
    await post();
    return true;
  }
  const where = { repo: job.repo, prNumber: job.prNumber, commentId: job.commentId };
  const key = claimKeyOf(kind, job.commentId);
  if (!(await store.claimCommentReply(job.repo, job.prNumber, key))) {
    deps.log("comment reply already claimed", where);
    return false;
  }
  try {
    await post();
  } catch (error) {
    try {
      await store.releaseCommentReply?.(job.repo, job.prNumber, key);
    } catch (released) {
      deps.log("comment reply claim not released", {
        ...where,
        error: released instanceof Error ? released.message : String(released),
      });
    }
    throw error;
  }
  return true;
}

/** What a comment's claim is stored under: issue and review comments may share an ID. */
const claimKeyOf = (kind: CommentKind, commentId: number) => `${kind}:${commentId}`;

interface Context {
  deps: ConversationDeps;
  github: ConversationGitHub;
  job: ReviewJob;
  kind: CommentKind;
  /** The comment's ID; undefined for a submitted review, which isn't a comment. */
  commentId: number | undefined;
  /**
   * What the commands came from, for the IDs that make a request once: `<comment ID>` or
   * `review-<review ID>` (the two are separate ID spaces on GitHub).
   */
  sourceKey: string;
  comment: CommentInfo;
  slug: string;
  owner: string;
  pull: () => Promise<PullInfo>;
  /** A login's permission on the PR's repository. */
  permission: (login: string) => Promise<Permission>;
  /**
   * A login's permission on any repository (`owner/name`), read once per repository and login
   * per job: a learning's own repository may not be the PR's. `none` when the installation
   * can't see it.
   */
  permissionOn: (repo: string, login: string) => Promise<Permission>;
  /**
   * Whether the comment's thread is one the App started, asked once per job after a miss on its
   * root (`unlinkedAppThread`). False outside a review comment's thread.
   */
  unlinkedThread: () => Promise<boolean>;
}

/**
 * What a thread command says when no finding is linked to the thread: how to decline it by its
 * ID on a thread the App started (NIC-1816), `NOT_OUR_THREAD` on anyone else's.
 */
async function threadMissReply(context: Context): Promise<string> {
  return (await context.unlinkedThread())
    ? unlinkedThreadReply(context.job.repo, context.job.prNumber, context.deps.answers)
    : NOT_OUR_THREAD;
}

function memo<T>(read: (key: string) => Promise<T>): (key: string) => Promise<T> {
  const cache = new Map<string, Promise<T>>();
  return (key) => {
    const lower = key.toLowerCase();
    let value = cache.get(lower);
    if (value === undefined) {
      value = read(key);
      cache.set(lower, value);
    }
    return value;
  };
}

async function hasWrite(context: Context): Promise<boolean> {
  return RANK[await context.permission(context.comment.author)] >= RANK.write;
}

const needsWrite = (what: string): Outcome => ({
  ok: false,
  reply: `\`${what}\` needs write access to this repository.`,
});

async function reviewCommand(
  context: Context,
  askedFull: boolean,
  rest: true | undefined,
): Promise<Outcome> {
  const pull = await context.pull();
  if (!pull.open) return { ok: false, reply: "This pull request is closed, so it isn't reviewed." };
  // Reviews cost model time: the PR's author or someone with write access may ask for one.
  const isAuthor = sameLogin(context.comment.author, pull.author);
  if (!isAuthor && !(await hasWrite(context))) {
    return {
      ok: false,
      reply: "Only the pull request's author or someone with write access can ask for a review.",
    };
  }
  const { store } = context.deps;
  const { repo, prNumber } = context.job;
  const head = await store.reviewedHead(repo, prNumber, pull.headSha);
  // A reviewed head whose review left files unread is reviewed again for those (NIC-2560,
  // NIC-2568), as "Re-run" does: neither a claims-only run nor deciding again would read them. A
  // spend-capped one doesn't count as reviewed: `review` picks it up where it stopped.
  // So is one whose review skipped a file the config no longer does (NIC-2604): the prepare step
  // reads only that file.
  let full =
    askedFull ||
    (head &&
      ((await store.filesUnread?.(repo, prNumber, pull.headSha)) === true ||
        (await store.skippedUnread?.(repo, prNumber, pull.headSha)) === true));
  // A reviewed head with findings marked fixed since: only those claims are rechecked (NIC-1206).
  let claimsOnly = false;
  // Or its diff changed with the PR's base since (NIC-2363): it's reviewed again.
  const reviewed = !full && head;
  const baseChanged = reviewed && (await diffChanged(context, pull));
  if (reviewed && !baseChanged) {
    claimsOnly =
      (await store.pendingFixClaims?.(
        repo,
        prNumber,
        pull.headSha,
        context.deps.shadow === true,
      )) === true;
    // Or a decision the named checks have moved past (NIC-1241): overrides saved since that
    // change which checks count (one saved while that review was posting, say), or a check the
    // base branch added or changed since. The claims-only run decides again: for a changed
    // instruction, prepare finds no kept result and asks it again; for a new mode alone, it
    // reuses the result and counts it in that mode. A check the base turned off or removed
    // doesn't count, as prepare reads them.
    if (!claimsOnly) claimsOnly = await overridesUndecided(context, pull);
    // Or a decision that counted another reviewer's comment (NIC-2270): its thread may be
    // resolved now, which starts nothing by itself. The run reads the threads and comments again.
    // Or one of our findings was declined, resolved (NIC-2370) or reopened (NIC-2448) since, which
    // may start nothing.
    // Or a verify run changed what blocks (NIC-2403), and its own decision run never decided.
    if (!claimsOnly) {
      const shadow = context.deps.shadow === true;
      claimsOnly = (await store.decisionStale?.(repo, prNumber, pull.headSha, shadow)) === true;
    }
    // Nothing to decide again, but held as incomplete, also by a review from before unread files
    // were counted: reviewed again too.
    if (!claimsOnly) {
      full = (await store.incompleteReview?.(repo, prNumber, pull.headSha)) === true;
    }
    if (!claimsOnly && !full) {
      const open = await holdingFindings(context);
      return {
        ok: true,
        reply:
          open === undefined
            ? `${short(pull.headSha)} is already reviewed. \`@${context.slug} full review\` reads the whole PR again, say after its rules or settings changed.`
            : `${short(pull.headSha)} is already reviewed, and ${open} open. Fix and push, or answer in the thread.`,
      };
    }
  }
  await queueRequestedReview(
    context.deps,
    context.job,
    pull.headSha,
    context.comment.author,
    context.sourceKey,
    {
      full,
      // Only `full review` always reads everything.
      ...(full && (!askedFull || rest === true) ? { restOnly: true as const } : {}),
      ...(claimsOnly ? { claimsOnly } : {}),
      ...(baseChanged ? { baseChanged } : {}),
      ...(context.commentId === undefined ? {} : { commentId: context.commentId }),
    },
  );
  // Never refused, but someone who asks for one after each fix is told what costs less (NIC-2607).
  const open = askedFull && rest !== true ? await holdingFindings(context) : undefined;
  if (open === undefined) return { ok: true };
  return {
    ok: true,
    reply: `Asked for a review of the whole PR. ${open} open as of the last review. After a push, \`@${context.slug} review\` reads only the changes; leave the full review for last.`,
  };
}

/**
 * Our blocking and should-fix findings that hold the PR, an outdated one only when it still counts
 * (`isMoneyOrSecurity`, NIC-1769), as "2 blocking or should-fix findings are
 * still". Undefined with none, or when they can't be read: it's only for a reply.
 */
async function holdingFindings(context: Context): Promise<string | undefined> {
  const { deps, job } = context;
  try {
    const open = (await deps.store.openFindings?.(job.repo, job.prNumber, deps.shadow)) ?? [];
    const holding = open.filter(
      ({ severity, status, ruleCategory }) =>
        severity !== "nit" && (status === "open" || isMoneyOrSecurity(ruleCategory)),
    ).length;
    if (holding === 0) return undefined;
    return `${holding} blocking or should-fix ${holding === 1 ? "finding is" : "findings are"} still`;
  } catch (error) {
    deps.log("open findings not read for a reply", {
      error: error instanceof Error ? error.message : String(error),
    });
    return undefined;
  }
}

/**
 * Whether the reviewed head's diff changed with the PR's base since its review (NIC-2363). False
 * when the review's base wasn't kept. When the two can't be compared, it counts as changed: the
 * run's prepare step compares them again.
 */
async function diffChanged(
  context: Context,
  pull: { headSha: string; baseSha?: string },
): Promise<boolean> {
  const { deps, github, job } = context;
  const reviewed = await deps.store.reviewedBase?.(job.repo, job.prNumber, pull.headSha);
  const now = pull.baseSha;
  if (reviewed === undefined || now === undefined || reviewed.baseSha === now) return false;
  if (github.mergeBase === undefined) return true;
  try {
    const [before, after] = await Promise.all([
      github.mergeBase(job.repo, reviewed.baseSha, pull.headSha),
      github.mergeBase(job.repo, now, pull.headSha),
    ]);
    return before !== after;
  } catch (error) {
    deps.log("the diff can't be compared with the review's: taken as changed", {
      error: error instanceof Error ? error.message : String(error),
    });
    return true;
  }
}

/**
 * Whether the PR's overrides change which of the base branch's current named checks the head's
 * last posted decision counted (`decisionChangedBy`). False when overrides or decisions can't be
 * read here, or the base's checks can't be read.
 */
async function overridesUndecided(
  context: Context,
  pull: { headSha: string; baseSha?: string },
): Promise<boolean> {
  const checks = context.deps.namedChecks;
  const { github } = context;
  if (checks === undefined || github.namedChecksAt === undefined || pull.baseSha === undefined) {
    return false;
  }
  const { repo, prNumber } = context.job;
  try {
    const current = (await github.namedChecksAt(repo, pull.baseSha)).filter(
      (check) => check.mode !== "off",
    );
    return decisionChangedBy(
      await checks.decided(repo, prNumber),
      await checks.overrides(repo, prNumber),
      pull.headSha,
      current,
    );
  } catch (error) {
    context.deps.log("named checks not read", {
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}

/** Queues the review a command asked for. One comment asks once: the delivery ID dedupes. */
async function queueRequestedReview(
  deps: ConversationDeps,
  job: ReviewJob,
  headSha: string,
  actor: string,
  sourceKey: string,
  options: {
    full: boolean;
    restOnly?: true;
    claimsOnly?: boolean;
    baseChanged?: boolean;
    override?: true;
    commentId?: number;
  },
): Promise<void> {
  const now = deps.now?.() ?? new Date();
  // Its own ID: a `review` in the same comment as an `override` is a request of its own.
  const command = options.override === true ? "override" : "review";
  await deps.queue.send({
    kind: "pr_updated",
    requested: options.full ? "full_review" : "review",
    ...(options.restOnly === true ? { restOnly: true as const } : {}),
    ...(options.claimsOnly === true ? { claimsOnly: true as const } : {}),
    ...(options.baseChanged === true ? { baseChanged: true as const } : {}),
    ...(options.override === true ? { overrideDecision: true as const } : {}),
    // A redelivery dedupes on the queue and in the dispatcher.
    deliveryId: `command-${sourceKey}-${options.full ? "full" : command}`,
    installationId: job.installationId,
    ...(job.tenantId === undefined ? {} : { tenantId: job.tenantId }),
    ...(job.githubRepoId === undefined ? {} : { githubRepoId: job.githubRepoId }),
    repo: job.repo,
    prNumber: job.prNumber,
    headSha,
    actor,
    ...(options.commentId === undefined ? {} : { commentId: options.commentId }),
    // The command's own, so its wait in the conversation queue counts (NIC-2156).
    receivedAt: job.receivedAt,
    eventAt: job.eventAt ?? now.toISOString(),
  });
}

async function pauseCommand(context: Context, pause: boolean): Promise<Outcome> {
  if (!(await hasWrite(context))) return needsWrite(pause ? "pause" : "resume");
  await context.deps.store.setPaused(
    context.job.repo,
    context.job.prNumber,
    pause ? context.comment.author : undefined,
  );
  if (!pause) await compareBase(context);
  return { ok: true };
}

/**
 * After `resume`, queues a job for a reviewed head as a reopen's (NIC-2373): the PR's base may have
 * changed while it was paused. The dispatcher has its run compare the bases (`mayHaveNewBase`), and
 * it's an automatic review, not one the commenter asked for. A head with no review waits for the
 * next push, as before, and so does what a push wouldn't review: a draft, or `skip-lgtmoose`.
 */
async function compareBase(context: Context): Promise<void> {
  const { deps, job, comment, commentId } = context;
  const { open, draft, labels, headSha } = await context.pull();
  if (!open || draft === true || labels?.includes(SKIP_LABEL) === true) return;
  if (!(await deps.store.reviewedHead(job.repo, job.prNumber, headSha))) return;
  await deps.queue.send({
    kind: "pr_opened",
    deliveryId: `command-${context.sourceKey}-resume`,
    installationId: job.installationId,
    ...(job.tenantId === undefined ? {} : { tenantId: job.tenantId }),
    ...(job.githubRepoId === undefined ? {} : { githubRepoId: job.githubRepoId }),
    repo: job.repo,
    prNumber: job.prNumber,
    headSha,
    actor: comment.author,
    ...(commentId === undefined ? {} : { commentId }),
    receivedAt: job.receivedAt,
    eventAt: job.eventAt ?? (deps.now?.() ?? new Date()).toISOString(),
  });
}

/**
 * Asks the explainer about one finding (NIC-1053): records the request and asks for a run,
 * whose post step answers it. False when it isn't asked: then the stored finding is the reply.
 * Only the PR's author or someone with write access asks, since it costs model time, and only
 * about an open or outdated finding on an open PR.
 */
async function askExplainer(
  context: Context,
  finding: StoredFinding,
  where: "thread" | "pr",
): Promise<boolean> {
  const { deps, job, commentId } = context;
  if (deps.replies === undefined || (deps.maxExplanations ?? 0) <= 0) return false;
  // A submitted review's body isn't a comment: nothing to record the request by, so its
  // `explain path:line` gets the stored finding in the review's reply.
  if (commentId === undefined) return false;
  if (finding.status !== "open" && finding.status !== "outdated") return false;
  const pull = await context.pull();
  if (!pull.open) return false;
  if (!sameLogin(context.comment.author, pull.author) && !(await hasWrite(context))) return false;
  const added = await deps.replies.add({
    repo: job.repo,
    prNumber: job.prNumber,
    findingId: finding.id,
    commentId,
    author: context.comment.author,
    body: context.comment.body,
    kind: where === "thread" ? "explain" : "explain_pr",
  });
  // A redelivery: its run was asked for the first time.
  if (!added) return true;
  const now = deps.now?.() ?? new Date();
  await deps.queue.send({
    kind: "pr_updated",
    requested: "explain",
    // One comment asks once: a redelivery dedupes on the queue and in the dispatcher.
    deliveryId: `explain-${commentId}`,
    installationId: job.installationId,
    ...(job.tenantId === undefined ? {} : { tenantId: job.tenantId }),
    ...(job.githubRepoId === undefined ? {} : { githubRepoId: job.githubRepoId }),
    repo: job.repo,
    prNumber: job.prNumber,
    headSha: pull.headSha,
    actor: context.comment.author,
    commentId,
    receivedAt: now.toISOString(),
    eventAt: job.eventAt ?? now.toISOString(),
  });
  return true;
}

async function explainCommand(
  context: Context,
  at: { path: string; line: number } | undefined,
): Promise<Outcome> {
  const { store } = context.deps;
  const { repo, prNumber } = context.job;
  let found: StoredFinding[] = [];
  if (at !== undefined) {
    found = await store.findingsAt(repo, prNumber, at.path, at.line);
  } else if (context.comment.threadRootId !== undefined) {
    const finding = await store.findingByComment(repo, prNumber, context.comment.threadRootId);
    // The App's own thread with no finding linked: how to decline it, not "no finding there".
    if (finding === undefined && (await context.unlinkedThread())) {
      return { ok: false, reply: unlinkedThreadReply(repo, prNumber, context.deps.answers) };
    }
    found = finding === undefined ? [] : [finding];
  } else {
    return {
      ok: false,
      reply: `\`explain\` works in a finding's thread, or as \`@${context.slug} explain path:line\`.`,
    };
  }
  if (found.length === 0) return { ok: false, reply: "I have no finding there." };
  // One finding: the explainer answers, in a later run. Several at one line: the stored ones.
  const [only] = found;
  if (
    found.length === 1 &&
    only !== undefined &&
    (await askExplainer(context, only, at === undefined ? "thread" : "pr"))
  ) {
    return { ok: true };
  }
  return { ok: true, reply: found.slice(0, 3).map(describeFinding).join("\n\n---\n\n") };
}

/**
 * `verify-plan` (NIC-1284): asks for a run that posts the head's verification plan as a comment
 * on the PR. That run reviews no code, changes no decision and posts no check run: it reuses the
 * plan stored for the head, or makes one if there's none. Who may ask follows `explain`: the PR's
 * author or someone with write access, since a plan may cost model time. Only on an open PR
 * whose repo config at the base turns the plan on.
 */
async function verifyPlanCommand(context: Context): Promise<Outcome> {
  const { deps, job, github } = context;
  const pull = await context.pull();
  if (!pull.open) {
    return { ok: false, reply: "This pull request is closed, so it gets no verification plan." };
  }
  if (!sameLogin(context.comment.author, pull.author) && !(await hasWrite(context))) {
    return {
      ok: false,
      reply:
        "Only the pull request's author or someone with write access can ask for a verification plan.",
    };
  }
  const cantRead = (what: string, error?: Error | string): Outcome => {
    deps.log(`verify-plan: ${what} couldn't be read`, {
      repo: job.repo,
      prNumber: job.prNumber,
      ...(error === undefined ? {} : { error: error instanceof Error ? error.message : error }),
    });
    return {
      ok: false,
      reply: `The ${what} couldn't be read, so no verification plan was posted.`,
    };
  };
  const baseSha = pull.baseSha;
  if (baseSha === undefined || github.verifyPlanEnabled === undefined) {
    return cantRead("repo config at the base");
  }
  let enabled: boolean;
  try {
    enabled = await github.verifyPlanEnabled(job.repo, baseSha);
  } catch (error) {
    // As the dashboard's plan route says it.
    if (error instanceof ConfigError) {
      return {
        ok: false,
        reply:
          "The repo config at the pull request's base is invalid, so no verification plan was posted.",
      };
    }
    return cantRead("repo config at the base", error instanceof Error ? error : String(error));
  }
  if (!enabled) return { ok: false, reply: VERIFY_PLAN_OFF };
  if (deps.storedPlan === undefined) return cantRead("stored verification plan");
  let stored: string | undefined;
  try {
    stored = await deps.storedPlan(headKeys(job.repo, job.prNumber, pull.headSha).verifyPlan);
    // Not one made for another diff (NIC-2369): a run makes another.
    const now = () => github.mergeBase?.(job.repo, baseSha, pull.headSha);
    if (await planOfOtherDiff(stored, now)) stored = undefined;
  } catch (error) {
    return cantRead("stored verification plan", error instanceof Error ? error : String(error));
  }
  // A plan stored for the head is posted here: no run, credential gate or spend cap.
  const plan = parseStoredPlan(stored);
  if (plan !== undefined) return { ok: true, reply: verifyPlanReply(pull.headSha, plan, true) };
  // None yet: a plan-only run makes it and posts it (it takes no replies or explains). The
  // dispatcher runs one per head at a time (NIC-1291): a request while it runs is answered by
  // its post.
  const now = deps.now?.() ?? new Date();
  await deps.queue.send({
    kind: "pr_updated",
    requested: "verify_plan",
    // One comment asks once: a redelivery dedupes on the queue and in the dispatcher.
    deliveryId: `verify-plan-${context.sourceKey}`,
    installationId: job.installationId,
    ...(job.tenantId === undefined ? {} : { tenantId: job.tenantId }),
    ...(job.githubRepoId === undefined ? {} : { githubRepoId: job.githubRepoId }),
    repo: job.repo,
    prNumber: job.prNumber,
    headSha: pull.headSha,
    actor: context.comment.author,
    ...(context.commentId === undefined ? {} : { commentId: context.commentId }),
    receivedAt: now.toISOString(),
    eventAt: job.eventAt ?? now.toISOString(),
  });
  return { ok: true };
}

/** What `ignore` says when the PR's author can't ignore the finding (NIC-1203). */
function authorCantIgnore(ruleCategory: string, check: AuthorDecline | undefined): string {
  if (authorNeverClears(ruleCategory)) {
    return "A protected finding can't be ignored by the pull request's author. Someone else with write access can.";
  }
  return withHint(
    "A blocking finding can't be ignored by the pull request's author. Someone else with write access can.",
    check === undefined ? undefined : declineRefusal(check),
  );
}

/**
 * `decline.blocking_by` as the conversation Lambda reads it, with the App's token: the PR's base
 * and the default branch as GitHub says now, the branch's tip resolved as a branch, and the
 * config at that commit.
 */
function conversationDeclineSource(github: ConversationGitHub): DeclineSource {
  return {
    async pullBase(repo, number) {
      const pull = await github.pull(repo, number);
      if (pull.baseRef === undefined || pull.defaultBranch === undefined) {
        throw new Error("GitHub didn't give the base or default branch.");
      }
      return { baseRef: pull.baseRef, defaultBranch: pull.defaultBranch };
    },
    async branchTip(repo, branch) {
      if (github.branchTip === undefined) throw new Error("The branch can't be resolved.");
      return github.branchTip(repo, branch);
    },
    async declineList(repo, sha) {
      if (github.declineBlockingBy === undefined) throw new Error("The repo config can't be read.");
      return github.declineBlockingBy(repo, sha);
    },
  };
}

/** What `ignore` says when it doesn't count, by why. */
function ignoreHeldReply(
  held: HeldReason,
  ruleCategory: string,
  check: AuthorDecline | undefined,
): string {
  if (held === "author") return authorCantIgnore(ruleCategory, check);
  if (held === "author_without_write_access") {
    return authorWithoutWriteAccess(ruleCategory, "ignore");
  }
  return "A blocking finding can only be ignored by someone with write access.";
}

/**
 * Whether `login` clearing `finding` is held (`resolutionHeld`), read live. The author list is
 * checked only once write access is known; `check` is what it said, when it was asked.
 */
async function heldNow(
  { deps, github, job, permission }: Pick<Context, "deps" | "github" | "job" | "permission">,
  finding: StoredFinding,
  login: string,
  prAuthor: string,
): Promise<{ held: HeldReason | undefined; check: AuthorDecline | undefined }> {
  let check: AuthorDecline | undefined;
  const held = await resolutionHeld(
    finding,
    login,
    prAuthor,
    permission,
    github.declineBlockingBy === undefined
      ? undefined
      : async () => {
          check = await authorMayDeclineBlocking(
            conversationDeclineSource(github),
            job.repo,
            job.prNumber,
            prAuthor,
            (message, fields) => deps.log(message, fields),
          );
          return check.allowed;
        },
  );
  return { held, check };
}

/**
 * The PR's author resolved the thread of a finding they can't clear (NIC-2273): people do that
 * once they've fixed it, so it's a fix claim, as `lgtmoose findings ack <id> fixed` makes. Like
 * that one it starts no run and closes nothing: the next review, or `@lgtmoose review`, rechecks
 * it. A resolve that counts is left to the next run's thread sync, and anyone else's claims
 * nothing.
 */
async function handleResolve(deps: ConversationDeps, job: ReviewJob): Promise<ConversationResult> {
  const ignored = (reason: string) => ({ action: "ignored" as const, reason });
  if (job.commentId === undefined) return ignored("no comment ID");
  const finding = await deps.store.findingByComment(job.repo, job.prNumber, job.commentId);
  if (finding === undefined) return ignored("not one of our findings' threads");
  const github = await deps.github(job.installationId);
  const pull = await github.pull(job.repo, job.prNumber);
  if (!pull.open) return ignored("the pull request is closed");
  if (!sameLogin(job.actor, pull.author)) return ignored("not resolved by the PR's author");
  const permission = (login: string) => github.permission(job.repo, login);
  const { held } = await heldNow(
    { deps, github, job, permission },
    finding,
    job.actor,
    pull.author,
  );
  if (held === undefined) return ignored("the resolve counts, once a run reads it");
  return (await deps.store.claimFix?.(finding.id, job.actor, pull.headSha)) === true
    ? { action: "claimed", findingId: finding.id }
    : ignored("closed, claimed already, checked at this head, or not on a line");
}

/**
 * Why a comment that can release a held merge isn't acted on when it was edited (NIC-2278), or
 * undefined when it wasn't: GitHub's comment names its author, not who edited it, and anyone
 * with write access may have. An edited comment stays edited, so this is final for it.
 */
function editedRefusal(comment: CommentInfo): string | undefined {
  if (comment.edited !== true) return undefined;
  return "the comment was edited, so I can't tell who asked. Post it as a new comment.";
}

async function ignoreCommand(context: Context): Promise<Outcome> {
  const root = context.comment.threadRootId;
  const commentId = context.commentId;
  if (context.kind !== "review_comment" || root === undefined || commentId === undefined) {
    return { ok: false, reply: "`ignore` works as a reply in one of my findings' threads." };
  }
  const finding = await context.deps.store.findingByComment(
    context.job.repo,
    context.job.prNumber,
    root,
  );
  if (finding === undefined) return { ok: false, reply: await threadMissReply(context) };
  if (finding.status !== "open" && finding.status !== "outdated") {
    return { ok: true, reply: `This finding is already ${finding.status.replaceAll("_", " ")}.` };
  }
  const edited = editedRefusal(context.comment);
  if (edited !== undefined) return { ok: false, reply: `Not ignored: ${edited}` };
  // Same rule as resolving its thread: a finding that holds a merge isn't self-service.
  const pull = await context.pull();
  const { held, check } = await heldNow(context, finding, context.comment.author, pull.author);
  if (held !== undefined) {
    // The PR's author's: the finding's reason it can't close yet (NIC-1202). Never fails `ignore`.
    const detail = authorDeclineDetail(finding.ruleCategory, held);
    if (detail !== undefined) {
      await context.deps.store
        .heldDecline?.(finding.id, { reason: "needs_other_decline", detail }, pull.headSha)
        .catch((error: unknown) =>
          context.deps.log("held decline not recorded", {
            findingId: finding.id,
            error: error instanceof Error ? error.message : String(error),
          }),
        );
    }
    return {
      ok: false,
      reply: ignoreHeldReply(held, finding.ruleCategory, check),
    };
  }
  const declined = await context.deps.store.decline(finding.id, context.comment.author, commentId);
  if (!declined) return { ok: true, reply: "This finding was already closed." };
  const { outcomes } = context.deps;
  if (outcomes !== undefined) {
    try {
      await outcomes.rejected(context.job.installationId, context.job.repo, [
        { findingId: finding.id, commentId },
      ]);
    } catch (error) {
      context.deps.log("outcomes not learned from", {
        findingId: finding.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return { ok: true };
}

/**
 * `decline <scenario-id> <reason>` in a PR comment (NIC-1397): declines the verify finding a failed
 * scenario raised, which has no thread. This only finds which finding is meant and who asks:
 * whether they may, and the decline itself, are the dashboard's own (`answerFinding`).
 */
async function declineCommand(context: Context, command: DeclineCommand): Promise<Outcome> {
  const { deps, github, job, comment } = context;
  const { scenario, app, reason } = command;
  const id = `${app === undefined ? "" : `${app}/`}${scenario}`;
  const refused = (why: string) => ({ ok: false, reply: `Not declined: ${why}` });
  const inThread = `To decline a review finding, reply in its thread with the reason, or with \`@${context.slug} ignore\`.`;
  if (context.kind !== "comment") {
    return refused(
      `\`decline\` is for a verify run's findings, in a comment on the pull request. ${inThread}`,
    );
  }
  const edited = editedRefusal(comment);
  if (edited !== undefined) return refused(edited);
  const [finding, other] = (
    await deps.store.verifyFindings(job.repo, job.prNumber, scenario)
  ).filter((row) => app === undefined || row.fingerprint === verifyFingerprint(app, scenario));
  if (finding === undefined) {
    return refused(
      `no verify finding on this pull request has the scenario ID \`${id}\`. The verify run's comment lists them. ${inThread}`,
    );
  }
  if (other !== undefined) {
    return refused(
      `more than one app has a finding for \`${id}\`. Name the app too: \`@${context.slug} decline <app>/${scenario} <reason>\`. One from before the repository had \`verify.apps\` has no app name: decline it from the dashboard or with \`lgtmoose findings ack${ackOrg(context.job.repo, context.deps.answers)}\`.`,
    );
  }
  if (finding.status !== "open" && finding.status !== "outdated") {
    return { ok: true, reply: `\`${id}\` is already ${finding.status.replaceAll("_", " ")}.` };
  }
  if (reason === undefined) {
    return refused(`say why: \`@${context.slug} decline ${id} <reason>\`.`);
  }
  let permission: Permission;
  try {
    permission = await github.permissionOrThrow(job.repo, comment.author);
  } catch (error) {
    deps.log("decline: permission unread", {
      error: error instanceof Error ? error.message : String(error),
    });
    return refused("GitHub couldn't say whether you have write access here. Try again.");
  }
  // The author as GitHub says now, as `ignore` compares: the row may have an old login.
  const prAuthor = (await context.pull()).author;
  const answerTarget: AnswerDeps["store"]["answerTarget"] = async (findingId) => {
    const target = await deps.answers.store.answerTarget(findingId);
    return target === undefined ? undefined : { ...target, prAuthor };
  };
  const { status, body } = await answerFinding(
    { ...deps.answers, store: { ...deps.answers.store, answerTarget } },
    {
      login: comment.author,
      access: async () => (RANK[permission] >= RANK.write ? "write" : "read"),
      declineSource: conversationDeclineSource(github),
    },
    finding.id,
    JSON.stringify({ outcome: "declined", reason }),
  );
  if (status === 200) {
    return {
      ok: true,
      reply: `Declined \`${id}\`. If it blocked the merge, the decision on this commit stays as it is until the next review: \`@${context.slug} full review\` asks for one.`,
    };
  }
  if (reason.length > 2_000) return refused("the reason must be 1 to 2,000 characters of text.");
  const { error } = JSON.parse(body) as { error: string };
  return refused(`${error.replace(/[.]$/, "")}.`);
}

/**
 * `remember` in a declined finding's thread (NIC-1081): a learning not to raise findings like it
 * in this repo, from the finding and the reason it was declined with. It goes through the
 * learnings policy as the commenter's: active with write access, pending otherwise, refused for
 * a protected category. A trusted bot never gets here (`handleBotComment`).
 */
async function rememberCommand(context: Context): Promise<Outcome> {
  const root = context.comment.threadRootId;
  const commentId = context.commentId;
  if (context.kind !== "review_comment" || root === undefined || commentId === undefined) {
    return {
      ok: false,
      reply: "`remember` works as a reply in one of my declined findings' threads.",
    };
  }
  const { store } = context.deps;
  const finding = await store.findingByComment(context.job.repo, context.job.prNumber, root);
  if (finding === undefined) return { ok: false, reply: await threadMissReply(context) };
  if (finding.status !== "declined" && finding.status !== "disputed") {
    return {
      ok: false,
      reply: `There's nothing to remember yet: this finding is ${finding.status.replaceAll("_", " ")}. Decline it first, with a reason.`,
    };
  }
  const reason = await store.declineReason?.(finding.id);
  const result = await proposeLearning(
    learningDeps(context),
    {
      kind: "scoping",
      category: finding.ruleCategory,
      text: rememberText(finding, reason?.body),
      scope: { level: "repo" },
    },
    {
      repo: context.job.repo,
      pr: context.job.prNumber,
      commentId,
      author: context.comment.author,
    },
    { patternKey: patternKey(finding.ruleCategory, finding.title) },
  );
  if (result.outcome === "refused") {
    return { ok: false, reply: `Not remembered: ${midLine(result.reason)}.` };
  }
  const state =
    result.outcome === "active"
      ? "is active"
      : "is pending: it applies once someone with write access approves it";
  return {
    ok: true,
    reply: `Learning \`${result.learning.id}\` (not raising findings like this one here) ${state}.`,
  };
}

function learningDeps(context: Context): LearningDeps {
  return {
    store: context.deps.learnings,
    // The permission on the repository asked about (a learning's source repository), never
    // just the PR's: write on one repository mustn't approve or forget another's learnings.
    permissions: (repo, login) => context.permissionOn(repo, login),
    orgRoles: (org, login) => context.github.orgRole(org, login),
    ...(context.deps.maxPendingLearnings === undefined
      ? {}
      : { maxPendingPerAuthor: context.deps.maxPendingLearnings }),
  };
}

async function learnCommand(context: Context, text: string): Promise<Outcome> {
  const proposal = learningProposal(text);
  if ("repeatedTag" in proposal)
    return { ok: false, reply: repeatedTagReply(proposal.repeatedTag) };
  const result = await proposeLearning(learningDeps(context), proposal, {
    repo: context.job.repo,
    pr: context.job.prNumber,
    // A review's ID isn't a comment ID, so a learning from a review body records none.
    ...(context.commentId === undefined ? {} : { commentId: context.commentId }),
    author: context.comment.author,
  });
  if (result.outcome === "refused") {
    return { ok: false, reply: `Not learned: ${midLine(result.reason)}.` };
  }
  const { learning } = result;
  const redacted =
    result.redacted.length === 0 ? "" : ` Removed from the text: ${result.redacted.join(", ")}.`;
  const state =
    result.outcome === "active"
      ? "is active"
      : `is pending: it applies once someone with ${learning.repo === undefined ? "the org's owner role" : "write access"} approves it`;
  const open = result.outcome === "active" ? await openFindingsNote(context, learning) : "";
  return {
    ok: true,
    reply: `Learning \`${learning.id}\` (${learning.kind}, ${midLine(summarizeLearning(learning).scope)}) ${state}.${redacted}${open}`,
  };
}

/**
 * What the reply to a `learn:` that's active at once, or to an `approve` on the PR the learning
 * came from (NIC-1832), adds when the PR has open findings on paths the learning covers
 * (`appliesTo`), NIC-1817: a learning never closes an open finding (the recheck reads no
 * learnings), so each still holds approval until it's fixed or someone declines it. In
 * the thread of a finding it covers, that finding; otherwise how many. Then what the PR's author
 * can't decline (`authorDeclineNote`). Empty when none is covered, or the store can't list them;
 * a failed read is logged, as the learning is already stored.
 */
async function openFindingsNote(context: Context, learning: Learning): Promise<string> {
  const { store } = context.deps;
  if (store.openFindings === undefined) return "";
  const { repo, prNumber } = context.job;
  const covers = (finding: StoredFinding) =>
    (finding.status === "open" || finding.status === "outdated") &&
    appliesTo(learning, {
      org: context.owner,
      repo,
      paths: finding.path === undefined ? [] : [finding.path],
    });
  const ignore = `\`@${context.slug} ignore\``;
  const org = ackOrg(repo, context.deps.answers);
  const ack = (id: string) => `\`lgtmoose findings ack ${id} declined --reason "…"${org}\``;
  const byId = (id: string) => `or by ID with Decline on the dashboard or ${ack(id)}.`;
  try {
    const root = context.comment.threadRootId;
    if (context.kind === "review_comment" && root !== undefined) {
      const thread = await store.findingByComment(repo, prNumber, root);
      if (thread !== undefined && covers(thread)) {
        return ` This learning doesn't close this finding: decline it here with ${ignore}, ${byId(thread.id)}${await authorDeclineNote(context, [thread])}`;
      }
    }
    const covered = (await store.openFindings(repo, prNumber, context.deps.shadow)).filter(covers);
    const count = covered.length;
    if (count === 0) return "";
    const [open, each] =
      count === 1 ? ["the open finding", "it"] : [`the ${count} open findings`, "each"];
    return ` This learning doesn't close ${open} on paths it covers here: decline ${each} in its thread with ${ignore}, ${byId("<id>")}${await authorDeclineNote(context, covered)}`;
  } catch (error) {
    context.deps.log("open findings not listed for a learning", {
      repo,
      prNumber,
      error: error instanceof Error ? error.message : String(error),
    });
    return "";
  }
}

/**
 * What `openFindingsNote` adds when the PR's author may not decline some of these findings
 * (NIC-1833), by the rule `ignore` follows (`resolutionHeld`). It doesn't read
 * `decline.blocking_by`, so where that decides, it says "may not". Empty for anyone else: whoever
 * gets the note has write access, as the learning needed it. When the PR can't be read, it says
 * the same of "the pull request's author", whoever asked.
 */
async function authorDeclineNote(
  context: Context,
  findings: readonly StoredFinding[],
): Promise<string> {
  const login = context.comment.author;
  let never = false;
  let unlessListed = false;
  for (const finding of findings) {
    let listDecides = false;
    const held = await resolutionHeld(
      finding,
      login,
      login,
      async () => "write",
      async () => {
        listDecides = true;
        return false;
      },
    );
    if (held === undefined) continue;
    if (listDecides) unlessListed = true;
    else never = true;
  }
  if (!never && !unlessListed) return "";
  let who = "As the pull request's author, you";
  try {
    if (!sameLogin(login, (await context.pull()).author)) return "";
  } catch (error) {
    context.deps.log("pull request's author not read for a learning", {
      repo: context.job.repo,
      prNumber: context.job.prNumber,
      error: error instanceof Error ? error.message : String(error),
    });
    who = "The pull request's author";
  }
  const limits = [
    ...(never ? ["can't decline a protected finding"] : []),
    ...(unlessListed ? ["may not be able to decline a blocking finding"] : []),
  ];
  return ` ${who} ${limits.join(" and ")}; someone else with write access can.`;
}

async function forgetCommand(context: Context, id: string): Promise<Outcome> {
  // Only this account's learnings: an ID from elsewhere is as good as unknown.
  const learning = await context.deps.learnings.get(id);
  if (learning === undefined || !sameLogin(learning.org, context.owner)) {
    return { ok: false, reply: "There's no such learning here." };
  }
  const result = await forgetLearning(learningDeps(context), id, {
    login: context.comment.author,
    ...(context.commentId === undefined ? {} : { commentId: context.commentId }),
  });
  if (result.outcome === "refused")
    return { ok: false, reply: `Not forgotten: ${midLine(result.reason)}.` };
  if (result.outcome === "unchanged")
    return { ok: true, reply: "That learning is already retired." };
  return { ok: true };
}

async function approveCommand(context: Context, id: string): Promise<Outcome> {
  // Only this account's learnings: an ID from elsewhere is as good as unknown.
  const learning = await context.deps.learnings.get(id);
  if (learning === undefined || !sameLogin(learning.org, context.owner)) {
    return { ok: false, reply: "There's no such learning here." };
  }
  const result = await approveLearning(learningDeps(context), id, {
    login: context.comment.author,
    ...(context.commentId === undefined ? {} : { commentId: context.commentId }),
  });
  if (result.outcome === "refused") {
    return { ok: false, reply: `Not approved: ${midLine(result.reason)}.` };
  }
  if (result.outcome === "unchanged") {
    return {
      ok: true,
      reply:
        result.learning?.status === "active"
          ? "That learning is already active."
          : "Only a pending learning can be approved.",
    };
  }
  const { sourceRepo, sourcePr } = result.learning;
  const { repo, prNumber } = context.job;
  // Only on the PR it came from (NIC-1832), as when its `learn:` applies at once.
  const open =
    sourcePr === prNumber && sourceRepo.toLowerCase() === repo.toLowerCase()
      ? await openFindingsNote(context, result.learning)
      : "";
  return { ok: true, reply: `Learning \`${result.learning.id}\` is active.${open}` };
}

async function learningsCommand(context: Context): Promise<Outcome> {
  const paths = (await context.github.files(context.job.repo, context.job.prNumber)).map(
    (file) => file.path,
  );
  const found = await learningsForPullRequest(context.deps.learnings, {
    org: context.owner,
    repo: context.job.repo,
    paths,
  });
  if (found.length === 0) return { ok: true, reply: "No learnings apply to this pull request." };
  const rows = found.slice(0, MAX_LISTED_LEARNINGS).map((learning) => {
    const summary = summarizeLearning(learning);
    const text = summary.text.length > 200 ? `${summary.text.slice(0, 199)}…` : summary.text;
    return `| \`${summary.id}\` | ${summary.kind} | ${midLine(summary.scope)} | ${midLine(text)} |`;
  });
  const more =
    found.length > MAX_LISTED_LEARNINGS
      ? [``, `…and ${found.length - MAX_LISTED_LEARNINGS} more.`]
      : [];
  return {
    ok: true,
    reply: [
      "Learnings that apply to this pull request:",
      "",
      "| ID | Kind | Scope | Learning |",
      "| --- | --- | --- | --- |",
      ...rows,
      ...more,
    ].join("\n"),
  };
}

const helpOptions = (deps: ConversationDeps) => ({ verifyRuns: deps.verifyRuns !== undefined });

/**
 * `verify` (NIC-1319), or `verify <app>` (NIC-1873): see `verifyRunCommand` for who may start a
 * verify run, and which apps' runs start.
 */
function verifyRun(context: Context, app: string | undefined): Promise<Outcome> {
  return verifyRunCommand({
    ...verifyRunInputs(context.deps, context.github, context.job),
    requester: context.comment.author,
    requestKey: context.sourceKey,
    ...(app === undefined ? {} : { app }),
    pull: context.pull,
    hasWrite: () => hasWrite(context),
  });
}

/** What `verifyRunCommand` reads and writes with, whoever or whatever asks for the run. */
export function verifyRunInputs(
  deps: Pick<ConversationDeps, "store" | "startVerifyRun" | "verifyRuns" | "log">,
  github: ConversationGitHub,
  job: Pick<ReviewJob, "repo" | "prNumber" | "installationId" | "tenantId">,
): Omit<VerifyRunRequest, "requester" | "requestKey" | "app" | "pull" | "hasWrite"> {
  const { store } = deps;
  const tip = github.branchTip?.bind(github);
  const record = store.recordVerifyRun?.bind(store);
  const startRun = deps.startVerifyRun?.bind(deps);
  return {
    policy: deps.verifyRuns,
    repo: job.repo,
    prNumber: job.prNumber,
    ...(tip === undefined ? {} : { branchTip: (branch: string) => tip(job.repo, branch) }),
    ...(github.verifyRunsBlockAt === undefined
      ? {}
      : { blockAt: async (sha: string) => github.verifyRunsBlockAt?.(job.repo, sha) }),
    // A rename counts both paths: moving `.lgtmoose.yaml` away changes it too, and moving a file
    // out of an app's paths changes that app.
    files: async () => {
      const files = await github.files(job.repo, job.prNumber);
      return {
        paths: files.flatMap((file) =>
          file.previousPath === undefined ? [file.path] : [file.path, file.previousPath],
        ),
        listed: files.length,
      };
    },
    ...(record === undefined ? {} : { record }),
    ...(startRun === undefined
      ? {}
      : {
          start: (verifyRunId: string) =>
            startRun({
              verifyRunId,
              installationId: job.installationId,
              ...(job.tenantId === undefined ? {} : { tenantId: job.tenantId }),
            }),
        }),
    log: (message, fields) => deps.log(message, fields),
  };
}

async function run(context: Context, command: Command): Promise<Outcome> {
  switch (command.name) {
    case "help":
      return { ok: true, reply: helpText(context.slug, helpOptions(context.deps)) };
    case "unknown":
      return { ok: false, reply: helpText(context.slug, helpOptions(context.deps)) };
    case "review":
      return reviewCommand(context, command.full, command.rest);
    case "pause":
      return pauseCommand(context, true);
    case "resume":
      return pauseCommand(context, false);
    case "explain":
      return explainCommand(context, command.at);
    case "verify_plan":
      return verifyPlanCommand(context);
    case "verify_run":
      return verifyRun(context, command.app);
    case "ignore":
      return ignoreCommand(context);
    case "decline":
      return declineCommand(context, command);
    case "remember":
      return rememberCommand(context);
    case "learn":
      return learnCommand(context, command.text);
    case "forget":
      return forgetCommand(context, command.id);
    case "approve":
      return approveCommand(context, command.id);
    case "learnings":
      return learningsCommand(context);
    case "override":
      return overrideCommand(context, command.check);
  }
}

/**
 * `override <check>` (NIC-1241): a failed or inconclusive named check no longer counts, while
 * its question and mode on the base branch stay the same. On a head that's already reviewed, it
 * asks for a claims-only run (NIC-1206), which decides again with the override, so the summary,
 * label and check run change there; otherwise the next review applies it. On a head that was
 * reviewed but isn't the last one reviewed (after a force-push back), nothing could decide again
 * without a review nobody asked for: refused, and not recorded (NIC-2199). Same permission as
 * declining a blocking finding: write access, and the pull request's author only when
 * `decline.blocking_by` allows it. Not in a thread, and not on a closed PR.
 */
async function overrideCommand(context: Context, checkName: string): Promise<Outcome> {
  if (context.kind === "review_comment") {
    return {
      ok: false,
      reply: "`override` works in a pull request comment or a review, not in a thread.",
    };
  }
  const store = context.deps.namedChecks;
  if (store === undefined || context.github.namedChecksAt === undefined) {
    return { ok: false, reply: "An override can't be recorded here." };
  }
  const edited = editedRefusal(context.comment);
  if (edited !== undefined) return { ok: false, reply: `Not overridden: ${edited}` };
  const permission = await context.permission(context.comment.author);
  if (RANK[permission] < RANK.write) {
    return { ok: false, reply: "Overriding a check needs write access." };
  }
  const pull = await context.pull();
  // A closed PR isn't reviewed, so an override there would never count: refused, as `review` is.
  if (!pull.open) {
    return { ok: false, reply: "This pull request is closed, so it isn't reviewed." };
  }
  if (sameLogin(context.comment.author, pull.author)) {
    if (context.github.declineBlockingBy === undefined) {
      return {
        ok: false,
        reply:
          "The pull request's author can override a check only when `decline.blocking_by` lets them decline a blocking finding.",
      };
    }
    const check = await authorMayDeclineBlocking(
      conversationDeclineSource(context.github),
      context.job.repo,
      context.job.prNumber,
      pull.author,
      (message, fields) => context.deps.log(message, fields),
    );
    if (!check.allowed) {
      const detail = declineRefusal(check);
      return {
        ok: false,
        reply: [
          "The pull request's author can override a check only when `decline.blocking_by` lets them decline a blocking finding.",
          ...(detail === undefined ? [] : [detail]),
        ].join(" "),
      };
    }
  }
  if (pull.baseSha === undefined) {
    return {
      ok: false,
      reply: "The pull request's base can't be read, so the check can't be confirmed.",
    };
  }
  let checks: readonly { name: string; instruction: string; mode: CheckMode }[];
  try {
    checks = await context.github.namedChecksAt(context.job.repo, pull.baseSha);
  } catch (error) {
    context.deps.log("named checks not read", {
      error: error instanceof Error ? error.message : String(error),
    });
    return { ok: false, reply: "The repository's checks couldn't be read." };
  }
  const found = checks.find(
    (check) => check.name.toLowerCase() === checkName && check.mode !== "off",
  );
  if (found === undefined) {
    return {
      ok: false,
      reply: `\`${checkName}\` isn't a check on this pull request's base branch.`,
    };
  }
  const { repo, prNumber } = context.job;
  // A check the last decision at this head found passing, on the same question and mode, has
  // nothing to override: refused, so the reply never says it changed something.
  const decided = await store.decided(repo, prNumber);
  const passed = decided.some(
    (check) =>
      check.headSha === pull.headSha &&
      check.name === found.name &&
      check.instruction === found.instruction &&
      check.mode === found.mode &&
      check.result === "pass",
  );
  if (passed) {
    return {
      ok: false,
      reply: `\`${found.name}\` passed at ${short(pull.headSha)}, so there's nothing to override.`,
    };
  }
  if (await context.deps.store.reviewedHead(repo, prNumber, pull.headSha)) {
    const last = await context.deps.store.lastReviewedHead(repo, prNumber);
    if (last !== pull.headSha) {
      return {
        ok: false,
        reply: `Not overridden: ${short(pull.headSha)} was reviewed before, but it isn't the last commit reviewed here${last === undefined ? "" : ` (${short(last)} is)`}, so there's no current decision to change. Comment \`@${context.slug} review\` first, then \`override\` again once that review has posted.`,
      };
    }
  }
  try {
    await store.saveOverride(
      repo,
      prNumber,
      {
        name: found.name,
        instruction: found.instruction,
        mode: found.mode === "error" ? "error" : "warning",
        login: context.comment.author,
      },
      // Every check the base defines, those turned off included: an override of one turned off
      // applies again when it's turned back on unchanged.
      checks,
    );
  } catch (error) {
    context.deps.log("check override not saved", {
      error: error instanceof Error ? error.message : String(error),
    });
    return { ok: false, reply: "The override couldn't be recorded. Try again." };
  }
  if (await context.deps.store.reviewedHead(repo, prNumber, pull.headSha)) {
    // The head's last decision already counts it (the same override again), and asked the
    // base's checks as they are now: nothing to decide again, and a claims-only run would be
    // turned away without posting. A check added or changed since counts as a change
    // (`decisionChangedBy`). Overrides that can't be read back queue the run anyway; its prepare
    // decides.
    const current = checks.filter((check) => check.mode !== "off");
    const changed = await store.overrides(repo, prNumber).then(
      (overrides) => decisionChangedBy(decided, overrides, pull.headSha, current),
      (error: unknown) => {
        context.deps.log("check overrides not read", {
          error: error instanceof Error ? error.message : String(error),
        });
        return true;
      },
    );
    if (!changed) {
      return {
        ok: true,
        reply: `Recorded. \`${found.name}\` no longer counts while its question and mode stay the same. The decision for ${short(pull.headSha)} already reflects it.`,
      };
    }
    // Decided again at this head: a claims-only run, with no claim to recheck, posts a new
    // decision when the override changes which checks count.
    await queueRequestedReview(
      context.deps,
      context.job,
      pull.headSha,
      context.comment.author,
      context.sourceKey,
      {
        full: false,
        claimsOnly: true,
        override: true,
        ...(context.commentId === undefined ? {} : { commentId: context.commentId }),
      },
    );
    return {
      ok: true,
      reply: `Recorded. \`${found.name}\` no longer counts while its question and mode stay the same. The decision for ${short(pull.headSha)} is being made again with it. If a review already under way posts without it, \`@${context.slug} review\` decides again with it.`,
    };
  }
  // Not reviewed yet: the review under way, or the next one, applies it. One already posting may
  // have read the overrides before this one; then `review` decides again with it.
  return {
    ok: true,
    reply: `Recorded. \`${found.name}\` won't count in the next decision on ${short(pull.headSha)} while its question and mode stay the same. If a review already under way posts without it, \`@${context.slug} review\` decides again with it.`,
  };
}

/**
 * A bot's comment (NIC-1077). Bots are ignored, except one the repo lists in
 * `review.trusted_bots` (its config at the PR's base, which the PR can't change) asking
 * `@lgtmoose review` in an issue comment: a coding agent saying its PR is ready. That's all a
 * trusted bot can do: no other command, not `full review`, and no reply, so two bots never talk
 * to each other. LGTMoose's own comments never count. The 👍 says the review was asked for.
 */
async function handleBotComment(
  deps: ConversationDeps,
  github: ConversationGitHub,
  job: ReviewJob & { commentId: number },
  comment: CommentInfo,
): Promise<ConversationResult> {
  const ignored = { action: "ignored", reason: "a bot's comment" } as const;
  if (job.kind !== "comment" || github.trustedBots === undefined) return ignored;
  const slug = await github.slug();
  if (sameLogin(comment.author, `${slug}[bot]`)) return ignored;
  const commands = parseCommands(comment.body, handles(deps, slug));
  if (!commands.some((command) => command.name === "review" && !command.full)) return ignored;
  const pull = await github.pull(job.repo, job.prNumber);
  if (!pull.open || pull.baseSha === undefined) return ignored;
  const trusted = await github.trustedBots(job.repo, pull.baseSha);
  if (!trusted.some((bot) => sameLogin(bot, comment.author))) {
    return { action: "ignored", reason: "a bot the repository doesn't trust" };
  }
  if (await deps.store.reviewedHead(job.repo, job.prNumber, pull.headSha)) {
    return { action: "commands", commands: ["review"], ok: true, replied: false };
  }
  await queueRequestedReview(deps, job, pull.headSha, comment.author, String(job.commentId), {
    full: false,
    commentId: job.commentId,
  });
  if (deps.shadow) {
    deps.log("shadow: command reaction not posted", { repo: job.repo, commentId: job.commentId });
  } else {
    await github.react("comment", job.repo, job.commentId, "+1");
  }
  return { action: "commands", commands: ["review"], ok: true, replied: false };
}

/**
 * The store, with `findingByComment` linking the PR's findings saved without their review
 * comment's ID (NIC-1815) when it finds none for a thread whose root comment is the App's own,
 * then looking again: replies, `ignore`, `remember` and `explain` then reach such a finding. Links
 * at most once per job; a failed read or write is logged and leaves the lookup's miss.
 */
function relinkingStore(
  deps: ConversationDeps,
  github: ConversationGitHub,
  job: ReviewJob,
): ConversationStore {
  const { store } = deps;
  if (store.unlinkedFindings === undefined || store.linkComments === undefined) return store;
  if (github.reviewComments === undefined) return store;
  let tried = false;
  const findingByComment: ConversationStore["findingByComment"] = async (repo, number, root) => {
    const found = await store.findingByComment(repo, number, root);
    if (found !== undefined || tried || repo !== job.repo || number !== job.prNumber) return found;
    tried = true;
    try {
      // The database first: most PRs have none left, and then GitHub isn't asked.
      const unlinked = (await store.unlinkedFindings?.(repo, number)) ?? [];
      if (!unlinked.some((finding) => finding.tracked)) return undefined;
      const bot = `${await github.slug()}[bot]`;
      const rootComment = await github.comment("review_comment", repo, root);
      if (rootComment?.author !== bot) return undefined;
      const linked = await relinkFindings({
        unlinked: async () => unlinked,
        comments: async () => (await github.reviewComments?.(repo, number)) ?? [],
        bot: async () => bot,
        link: async (links, tried) => (await store.linkComments?.(links, tried)) ?? 0,
      });
      if (linked === 0) return undefined;
      deps.log("findings linked to their review comments", { repo, prNumber: number, linked });
    } catch (error) {
      deps.log("findings not linked to their review comments", {
        repo,
        prNumber: number,
        error: error instanceof Error ? error.message : String(error),
      });
      return undefined;
    }
    return store.findingByComment(repo, number, root);
  };
  return Object.assign(Object.create(store) as ConversationStore, { findingByComment });
}

/** Handles one forwarded comment, review or resolved thread. Throws when it should be retried. */
export async function handleConversation(
  deps: ConversationDeps,
  job: ReviewJob,
): Promise<ConversationResult> {
  if (job.kind === "review") return handleReview(deps, job);
  if (job.kind === "thread_resolved") return handleResolve(deps, job);
  if (job.kind !== "comment" && job.kind !== "review_comment") {
    return { action: "deferred", reason: `${job.kind} jobs arrive with M5` };
  }
  if (job.commentId === undefined) return { action: "ignored", reason: "no comment ID" };
  const kind: ReactableKind = job.kind;
  const commentId = job.commentId;
  const github = await deps.github(job.installationId);
  const comment = await github.comment(kind, job.repo, commentId, job.prNumber);
  if (comment === undefined) return { action: "ignored", reason: "the comment is gone" };
  if (comment.body.includes(REPLY_MARKER) || comment.body.includes(JUDGE_REPLY_MARKER)) {
    return { action: "ignored", reason: "a bot's comment" };
  }
  if (comment.authorIsBot) return handleBotComment(deps, github, { ...job, commentId }, comment);
  deps = { ...deps, store: relinkingStore(deps, github, job) };
  // Handled one way or another from here: the reconciler needn't queue it again.
  const handled = async () => {
    if (comment.createdAt === undefined || deps.store.commentsThrough === undefined) return;
    const at = new Date(comment.createdAt);
    if (!Number.isNaN(at.getTime())) {
      await deps.store.commentsThrough(job.repo, job.prNumber, at);
    }
  };
  const slug = await github.slug();
  const commands = parseCommands(comment.body, handles(deps, slug));
  // Not a command: a reply for the judge, if it's on one of our findings' threads.
  if (commands.length === 0) {
    if (wantsHint(deps, comment.body, slug)) {
      const outcome = await hintHandle(deps, job, slug, String(commentId), (body) =>
        github.reply(kind, job.repo, job.prNumber, commentId, body),
      );
      // In one of our findings' threads, the reply judge still reads it, whatever it meant:
      // a person may be answering the finding. The hint is only a pointer.
      if (!(await judgeReads(deps, { ...job, commentId }, kind, comment))) {
        // The PR has had its hint: a 😕 says this comment did nothing, without a second hint.
        if (outcome === "already" && !deps.shadow) {
          try {
            await github.react(kind, job.repo, commentId, "confused");
          } catch (error) {
            deps.log("wrong-handle reaction not posted", {
              repo: job.repo,
              prNumber: job.prNumber,
              commentId,
              error: error instanceof Error ? error.message : String(error),
            });
          }
        }
        await handled();
        return { action: "ignored", reason: "a command for @lgtmoose, not this App's handle" };
      }
    }
    const result = await recordReply(deps, github, { ...job, commentId }, kind, comment);
    await handled();
    return result;
  }

  // An earlier job ran these commands (NIC-1869): the webhook's, or this one before a retry.
  // Claimed only once they've all run, so a job that died before that leaves them to its retry.
  // A PR's jobs run one at a time (its queue group), so nothing runs them in between.
  const key = claimKeyOf(kind, commentId);
  if ((await deps.store.commentReplyClaimed?.(job.repo, job.prNumber, key)) === true) {
    deps.log("comment's commands already run", {
      repo: job.repo,
      prNumber: job.prNumber,
      commentId,
    });
    await handled();
    return { action: "ignored", reason: "an earlier job ran the comment's commands" };
  }
  const { ok, names, body } = await runCommands(deps, github, job, comment, slug, commands, {
    kind,
    commentId,
    sourceKey: String(commentId),
  });
  const reaction: Reaction = ok ? "+1" : "confused";
  // In shadow mode, whether there was a reply to log.
  let replied = body !== undefined;
  if (deps.shadow) {
    deps.log("shadow: command reply not posted", {
      repo: job.repo,
      prNumber: job.prNumber,
      commentId,
      commands: names,
      reaction,
      ...(body === undefined ? {} : { reply: body }),
    });
  } else {
    await github.react(kind, job.repo, commentId, reaction);
    if (body !== undefined) {
      replied = await replyOnce(deps, github, { ...job, commentId }, kind, body);
    } else {
      // Nothing to say: claimed all the same, so a second job doesn't run them and answer.
      await deps.store.claimCommentReply?.(job.repo, job.prNumber, key);
    }
  }
  await handled();
  return { action: "commands", commands: names, ok, replied };
}

/** Runs a comment's or review's commands in order, and builds the reply to post. */
async function runCommands(
  deps: ConversationDeps,
  github: ConversationGitHub,
  job: ReviewJob,
  comment: CommentInfo,
  slug: string,
  commands: readonly Command[],
  source: Pick<Context, "kind" | "commentId" | "sourceKey">,
): Promise<{ ok: boolean; names: string[]; body: string | undefined; replies: string[] }> {
  const [owner = ""] = job.repo.split("/");
  let pull: Promise<PullInfo> | undefined;
  const permission = memo((login) => github.permission(job.repo, login));
  const otherPermission = memo((key) => {
    const [repo = "", login = ""] = key.split("\n");
    return github.permission(repo, login);
  });
  let unlinked: Promise<boolean> | undefined;
  const root = comment.threadRootId;
  const context: Context = {
    deps,
    github,
    job,
    ...source,
    comment,
    slug,
    owner,
    pull: () => (pull ??= github.pull(job.repo, job.prNumber)),
    permission,
    permissionOn: (repo, login) =>
      repo.toLowerCase() === job.repo.toLowerCase()
        ? permission(login)
        : otherPermission(`${repo}\n${login}`),
    unlinkedThread: () => {
      const commentId = source.commentId;
      if (source.kind !== "review_comment" || root === undefined || commentId === undefined) {
        return Promise.resolve(false);
      }
      unlinked ??= unlinkedAppThread(deps, github, job, commentId, root);
      return unlinked;
    },
  };
  const outcomes: Outcome[] = [];
  for (const command of commands) outcomes.push(await run(context, command));

  const ok = outcomes.every((outcome) => outcome.ok);
  const replies = [...new Set(outcomes.flatMap((outcome) => outcome.reply ?? []))];
  const body = replies.length === 0 ? undefined : `${replies.join("\n\n")}\n\n${REPLY_MARKER}`;
  return { ok, names: commands.map((command) => command.name), body, replies };
}

/**
 * The `@lgtmoose` commands in a submitted review's body. Same parser and rules as a comment's,
 * with three differences. GitHub has no reactions API for reviews, so the outcome is always a
 * reply on the PR (an issue comment), saying "Done." when a command had nothing else to say. A
 * review without commands is left alone: review bodies never go to the reply judge. And the
 * review's ID isn't a comment ID, so nothing it does records one; the IDs that make a request
 * once use `review-<ID>` instead.
 */
async function handleReview(deps: ConversationDeps, job: ReviewJob): Promise<ConversationResult> {
  if (job.reviewId === undefined) return { action: "ignored", reason: "no review ID" };
  const reviewId = job.reviewId;
  const github = await deps.github(job.installationId);
  const review = await github.review(job.repo, job.prNumber, reviewId);
  if (review === undefined) return { action: "ignored", reason: "the review is gone" };
  if (
    review.authorIsBot ||
    review.body.includes(REPLY_MARKER) ||
    review.body.includes(JUDGE_REPLY_MARKER)
  ) {
    return { action: "ignored", reason: "a bot's review" };
  }
  const slug = await github.slug();
  const commands = parseCommands(review.body, handles(deps, slug));
  if (commands.length === 0) {
    if (wantsHint(deps, review.body, slug)) {
      const outcome = await hintHandle(deps, job, slug, `review-${reviewId}`, (body) =>
        github.reply("review", job.repo, job.prNumber, reviewId, `@${review.author}: ${body}`),
      );
      // A review takes no reactions, so after the PR's hint there's nothing to answer with.
      if (outcome === "already") {
        deps.log("wrong-handle review after the hint", {
          repo: job.repo,
          prNumber: job.prNumber,
          reviewId,
        });
      }
    }
    return { action: "ignored", reason: "no commands in the review" };
  }

  const { ok, names, replies } = await runCommands(deps, github, job, review, slug, commands, {
    kind: "review",
    commentId: undefined,
    sourceKey: `review-${reviewId}`,
  });
  const text = replies.length === 0 ? [ok ? "Done." : "That didn't work."] : replies;
  const body = `@${review.author}: ${text.join("\n\n")}\n\n${REPLY_MARKER}`;
  if (deps.shadow) {
    deps.log("shadow: command reply not posted", {
      repo: job.repo,
      prNumber: job.prNumber,
      reviewId,
      commands: names,
      reply: body,
    });
  } else {
    await github.reply("review", job.repo, job.prNumber, reviewId, body);
  }
  return { action: "commands", commands: names, ok, replied: true };
}

/**
 * GitHub's "Re-run" on our check (NIC-2114): the `review` command from whoever pressed it, on each
 * open PR whose head is the check's commit, with that command's own rules. Where the head's review
 * was incomplete it finishes that review (NIC-2568), also where `review` would only decide again.
 * A comment there would do nothing on a PR labelled `skip-lgtmoose` or from a bot, so neither does
 * this. GitHub may show the check as queued from the press, so its result is written again
 * whatever came of it, saying why when no review started.
 */
export async function handleCheckRerun(
  deps: ConversationDeps,
  job: CheckRerunJob,
): Promise<ConversationResult> {
  const { repo, sha } = job;
  const github = await deps.github(job.installationId);
  if (github.isOurCheck === undefined || github.restoreCheck === undefined) {
    return { action: "ignored", reason: "checks can't be read here" };
  }
  if (!(await github.isOurCheck(repo, sha, job))) {
    return { action: "ignored", reason: "not our check" };
  }
  const started: number[] = [];
  const refused: { prNumber: number; note: string }[] = [];
  const slug = await github.slug();
  const pulls = job.botActor === true ? [] : ((await deps.store.pullsAtHead?.(repo, sha)) ?? []);
  for (const prNumber of pulls) {
    const pull = await github.pull(repo, prNumber);
    if (!pull.open || pull.headSha !== sha) continue;
    if (pull.labels?.includes(SKIP_LABEL) === true) {
      refused.push({ prNumber, note: `The pull request is labelled \`${SKIP_LABEL}\`.` });
      continue;
    }
    // One a spend cap cut short isn't counted as reviewed: `review` picks it up where it stopped.
    const full =
      (await deps.store.reviewedHead(repo, prNumber, sha)) &&
      (await deps.store.incompleteReview?.(repo, prNumber, sha)) === true;
    const { ok, replies } = await runCommands(
      deps,
      // The PR as it was checked above: a push since is the next event's.
      { ...github, pull: async () => pull },
      {
        kind: "comment",
        deliveryId: job.deliveryId,
        installationId: job.installationId,
        ...(job.tenantId === undefined ? {} : { tenantId: job.tenantId }),
        ...(job.githubRepoId === undefined ? {} : { githubRepoId: job.githubRepoId }),
        repo,
        prNumber,
        actor: job.actor,
        receivedAt: job.receivedAt,
        // As a comment's: the PR's own time, so a push GitHub sends late still counts as newer.
        eventAt: pull.updatedAt ?? job.receivedAt,
      },
      { body: "", author: job.actor, authorIsBot: false },
      slug,
      [{ name: "review", full, ...(full ? { rest: true as const } : {}) }],
      // One press asks once for each PR, however often GitHub delivers it.
      { kind: "comment", commentId: undefined, sourceKey: `rerun-${job.deliveryId}-${prNumber}` },
    );
    if (ok && replies.length === 0) started.push(prNumber);
    else refused.push({ prNumber, note: replies.join(" ") });
  }
  const notes = refused.map(({ prNumber, note }) =>
    refused.length + started.length > 1 ? `#${prNumber}: ${note}` : note,
  );
  if (started.length === 0 && notes.length === 0) {
    notes.push(
      job.botActor === true
        ? "Bots can't start a review this way."
        : "LGTMoose knows no open pull request with this commit as its head.",
    );
  }
  const note = started.length === 0 ? notes.join(" ") : undefined;
  if (deps.shadow) deps.log("shadow: check not restored", { repo, sha, note });
  else await github.restoreCheck(repo, sha, note);
  return { action: "rerun", started, notes };
}

/**
 * A comment that isn't a command. A person's reply on one of our open findings' threads is
 * recorded for the reply judge, and a run is asked for so it's judged without waiting for a
 * push (`requested: "replies"`; the dispatcher leaves it alone on a paused PR). Thanks, emoji
 * and other replies with nothing to judge are left alone, and so is everything else: top-level
 * comments and other reviewers' threads. A reply on a thread the App started that no finding is
 * linked to, even after the re-link, is answered with how to decline the finding by its ID
 * (NIC-1816), unless it's thanks or the like (NIC-1830). An edited reply isn't recorded, as the
 * judge may decline the finding or close it as fixed on its author's word: it's answered once,
 * asking for a new one (NIC-2278).
 */
async function recordReply(
  deps: ConversationDeps,
  github: ConversationGitHub,
  job: ReviewJob & { commentId: number },
  kind: CommentKind,
  comment: CommentInfo,
): Promise<ConversationResult> {
  const root = comment.threadRootId;
  if (kind !== "review_comment" || root === undefined || root === job.commentId) {
    return { action: "deferred", reason: "not a reply on a review thread" };
  }
  if (deps.replies === undefined) return { action: "deferred", reason: "no reply judge" };
  const finding = await deps.store.findingByComment(job.repo, job.prNumber, root);
  if (finding === undefined) {
    // A person's or another bot's thread: left alone, as ever.
    if (!(await unlinkedAppThread(deps, github, job, job.commentId, root))) {
      return { action: "ignored", reason: "not one of our findings' threads" };
    }
    // Thanks and the like ask for no answer (NIC-1830). Not claimed: nothing is posted.
    if (isTrivialReply(comment.body)) return { action: "ignored", reason: "nothing to answer" };
    // The App's own, with no finding linked even after the re-link (NIC-1816): one answer per
    // reply, claimed before it's posted, as a command's reply is (NIC-1829).
    const body = `${unlinkedThreadReply(job.repo, job.prNumber, deps.answers)}\n\n${REPLY_MARKER}`;
    if (deps.shadow) {
      deps.log("shadow: unlinked thread reply not posted", {
        repo: job.repo,
        prNumber: job.prNumber,
        commentId: job.commentId,
        reply: body,
      });
      return { action: "unlinked", replied: false };
    }
    return { action: "unlinked", replied: await replyOnce(deps, github, job, kind, body) };
  }
  if (finding.status !== "open" && finding.status !== "outdated") {
    return { action: "ignored", reason: `the finding is ${finding.status}` };
  }
  if (isTrivialReply(comment.body)) return { action: "ignored", reason: "nothing to judge" };
  const edited = editedRefusal(comment);
  if (edited !== undefined) {
    // Recorded before it was edited: the judge has the words it was written with.
    if ((await deps.replies.recorded?.(job.commentId)) === true) {
      return { action: "reply", queued: false };
    }
    const body = `Not acted on: ${edited}\n\n${REPLY_MARKER}`;
    if (deps.shadow) {
      deps.log("shadow: edited reply's answer not posted", {
        repo: job.repo,
        prNumber: job.prNumber,
        commentId: job.commentId,
        reply: body,
      });
    } else {
      await replyOnce(deps, github, job, kind, body);
    }
    return { action: "ignored", reason: "the reply was edited" };
  }
  const added = await deps.replies.add({
    repo: job.repo,
    prNumber: job.prNumber,
    findingId: finding.id,
    commentId: job.commentId,
    author: comment.author,
    body: comment.body,
  });
  // A redelivery: its run was asked for the first time.
  if (!added) return { action: "reply", queued: false };
  const pull = await github.pull(job.repo, job.prNumber);
  if (!pull.open) return { action: "reply", queued: false };
  const now = deps.now?.() ?? new Date();
  await deps.queue.send({
    kind: "pr_updated",
    requested: "replies",
    // One reply asks once: a redelivery dedupes on the queue and in the dispatcher.
    deliveryId: `replies-${job.commentId}`,
    installationId: job.installationId,
    ...(job.tenantId === undefined ? {} : { tenantId: job.tenantId }),
    ...(job.githubRepoId === undefined ? {} : { githubRepoId: job.githubRepoId }),
    repo: job.repo,
    prNumber: job.prNumber,
    headSha: pull.headSha,
    actor: comment.author,
    commentId: job.commentId,
    receivedAt: now.toISOString(),
    eventAt: job.eventAt ?? now.toISOString(),
  });
  return { action: "reply", queued: true };
}
