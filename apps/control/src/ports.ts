import type { HeadLeft } from "@lgtmoose/db";
import type { AuthorCredentialLookup } from "./author-credentials.js";
import type { Carried } from "./job.js";
import type { Budgets, FullBeforeApproval, RuntimeProvider } from "@lgtmoose/config";
import type {
  Finding,
  FindingBlocker,
  FindingPlace,
  HoldReason,
  RecheckReason,
  ReviewEvent,
  TurnedAwayReason,
} from "@lgtmoose/core";
import type { CloneOptions, Repo } from "@lgtmoose/git";
import type { BatchAttempt, LearningsForBatch, PullReader, PullTarget } from "@lgtmoose/pipeline";
import type { ListedReviewComment, Poster, PullRef } from "@lgtmoose/poster";
import type { CommentLink, UnlinkedFinding } from "./relink.js";
import type { TicketProvider } from "@lgtmoose/tickets";
import type { ReviewThread, ReviewThreadReader } from "./threads.js";
import type { BranchActivity } from "./github-access.js";
import type { Permission } from "./thread-policy.js";
import type { ReplyStore } from "./replies.js";
import type { NamedCheckStore } from "./named-checks.js";
import type { BootstrapDeps } from "./bootstrap.js";
import type { SpendStore } from "./spend.js";
import type { VerifyFindingStore } from "./verify-findings.js";
import type { VerifyRunStore } from "./verify-run-task.js";

/** A run's decision as it's stored on the run (NIC-1145). */
export interface RunDecisionRecord {
  /**
   * `skipped` when its head moved before it decided: recorded so every run of this version has
   * a decision, telling it from a run from before decisions were kept. Never shown as one.
   */
  outcome: "approve" | "request_changes" | "comment" | "skipped";
  /** The open findings `decide` counted: ours, other reviewers' verified ones and ticket gaps. */
  counts: { blocking: number; should_fix: number; nit: number };
  /** What kept it from approving, apart from findings (`decide`'s holds). */
  holds: readonly HoldReason[];
}

/** The artifact bucket, as the control task uses it. Keys are full object keys. */
export interface ArtifactStore {
  putText(key: string, body: string): Promise<void>;
  /**
   * Conditional writes, for the post step's claim and progress. Each returns the object's new
   * ETag, or undefined when the condition failed. A write racing another of the same key
   * throws. A failed condition on an object that holds exactly this body counts as success,
   * since it answers a retry of a write that was applied; so a body must be unique to its
   * writer (the claim names its attempt, and saved progress its attempt and write count).
   */
  /** Writes the object only if there's none yet. */
  createText(key: string, body: string): Promise<string | undefined>;
  /** Overwrites the object only if it's still the version with `etag`. */
  replaceText(key: string, body: string, etag: string): Promise<string | undefined>;
  /**
   * The object's text, ETag and, from S3, when it was last written (in ms, to the second), or
   * undefined when there's no such object.
   */
  getTagged(key: string): Promise<{ text: string; etag: string; modifiedAt?: number } | undefined>;
  /** Deletes the object only if it's still the version with `etag`; else leaves it. */
  deleteIfMatch(key: string, etag: string): Promise<void>;
  /** Uploads a local file, such as the checkout archive. */
  putFile(key: string, path: string, contentType: string): Promise<void>;
  /** The object's text, or undefined when there's no such object. */
  getText(key: string): Promise<string | undefined>;
  /** Deletes the object, if there is one. */
  delete(key: string): Promise<void>;
}

/** One review run, as the post step needs it. */
export interface RunRecord {
  runId: string;
  pullRequestId: string;
  /** The repository's name as the PR's record has it now: a rename moves it (NIC-2510). */
  repo?: string;
  /** The summary comment to edit, from an earlier run of this PR. */
  summaryCommentId: number | undefined;
  /** The head the PR's last posted review was for. Undefined before its first. */
  lastReviewedSha: string | undefined;
  /** The status label the last posted review set. */
  statusLabel: string | undefined;
  /** The event of the last review posted on the PR. */
  lastReviewEvent: ReviewEvent | undefined;
  /** That review's GitHub ID; undefined in shadow mode. */
  lastReviewId: number | undefined;
  /** That review's held sentence (`ReviewReport.held`, NIC-1771); undefined with none. */
  lastReviewHeld?: string | undefined;
  /**
   * The review and label above came from a live run, so they're on GitHub (NIC-1141). Left out
   * when they came from a shadow run, or it isn't known: a live run doesn't go by them then.
   */
  reviewLive?: boolean;
  /** The head the run reviews. */
  headSha: string;
  /** The execution the run belongs to. */
  executionArn: string | undefined;
  /** The run was marked failed. One whose execution is redriven after that stays so until it posts. */
  failed?: true;
  /** ISO timestamps for run duration and time-to-first-comment telemetry (`NIC-1060`). */
  createdAt?: string | undefined;
  startedAt?: string | undefined;
  eventAt?: string | undefined;
}

/** A file version a run reviewed. */
export interface FileRecord {
  path: string;
  blobSha: string;
  /** The base side's version (the merge base's), when there is one. */
  baseBlobSha: string | undefined;
  depth: "full" | "move" | "mechanical";
}

/**
 * What outcome learning did for one rejected finding: `skipped: "failed"` when it failed on it
 * and should be tried again (NIC-1140); any other skip, or a proposal, counts as done.
 */
export interface RejectionResult {
  findingId: string;
  skipped?: string;
}

/** One of our findings recorded on a PR. */
export interface FindingRecord {
  id: string;
  fingerprint: string;
  ruleCategory: string;
  severity: "blocking" | "should_fix" | "nit";
  path: string;
  line: number;
  startLine: number | undefined;
  side: "LEFT" | "RIGHT";
  title: string;
  body: string;
  /** The head the finding was raised at: its line numbers are for that commit. */
  raisedAtSha: string;
  /** Outdated findings are followed too: one whose line comes back (a reverted fix) reopens. */
  status: "open" | "outdated";
  /** Its inline review comment on GitHub, when it was posted inline and the ID was read back. */
  githubCommentId: number | undefined;
  /**
   * The file's name on the base side of the PR's diff when it was raised: the file an old-side
   * line is in. Undefined for rows recorded before it was kept.
   */
  basePath: string | undefined;
  /**
   * When a person said it's fixed, from the CLI or the dashboard (NIC-1140), as an ISO time: the
   * recheck takes it first. Left out when nobody has, or the recheck has looked since.
   */
  fixClaimedAt?: string;
  /**
   * The head a recheck last checked this claim at without settling it (NIC-1201): it isn't taken
   * again at that head. Left out when it hasn't been, or there's no claim.
   */
  fixClaimCheckedSha?: string;
  /**
   * Raised in shadow mode, never posted, and unanswered since (NIC-1141, `unpostedShadow`): a
   * live run retires it (`retireShadowFindings`). Left out when it isn't.
   */
  unpostedShadow?: boolean;
  /**
   * Why it couldn't close yet when a run last considered it (NIC-1202). The recheck takes one
   * that waited on the recheck limit (`recheck_limit`) first. Left out when no run has.
   */
  blocker?: FindingBlocker;
  /**
   * The head of the run that recorded `blocker`. Left out when a person's held `ignore` did,
   * between runs, or there's no reason.
   */
  blockerSha?: string;
  /** When `blocker` was said, as an ISO time: a fix claim at or after it makes it stale. */
  blockerAt?: string;
  /**
   * What the last recheck that kept it open said, and of which head (NIC-2353). Untrusted, and
   * for the summary only: never for a decision or a prompt. Left out when there's none.
   */
  recheckReason?: RecheckReason;
  /**
   * The other places of the same issue (NIC-1220), at `raisedAtSha` like `line`: a re-raise at
   * any of them matches this finding, and its recheck considers them all. Left out: one place.
   */
  alsoAt?: FindingPlace[];
}

/** A finding to record, with its inline comment's ID when it was posted inline. */
export interface FindingToSave {
  finding: Finding;
  fingerprint: string;
  githubCommentId?: number;
  /** Its file's base-side name in the PR's diff (see `FindingRecord.basePath`). */
  basePath?: string;
  /** The learnings in its batch's prompt (NIC-1081). */
  learningIds?: readonly string[];
  /** Its other places, when it was merged from several (NIC-1220). */
  alsoAt?: readonly FindingPlace[];
}

/** `findings` and `finding_events`, for our own findings. */
export interface FindingStore {
  /** Our findings on the PR that are open or outdated, oldest first. */
  trackedFindings(pullRequestId: string): Promise<FindingRecord[]>;
  /**
   * Our findings on the PR a person resolved or declined, at their recorded place: the person's
   * decision wins, so the reviewer raising one again is dropped.
   */
  closedFindings(pullRequestId: string): Promise<Omit<FindingRecord, "status">[]>;
  /**
   * Records a run's new findings as open, raised at `headSha`. A fingerprint already on the PR
   * (say, outdated, then raised again) is reopened at the new place; its severity is never
   * lowered, and it keeps its comment ID unless a new one is given.
   */
  saveFindings(
    pullRequestId: string,
    runId: string,
    headSha: string,
    findings: readonly FindingToSave[],
  ): Promise<void>;
  /**
   * Retires the PR's findings raised in shadow mode, never posted and unanswered since
   * (NIC-1141, `unpostedShadow`): status `shadow`, with a `shadow_retired` event at `sha`.
   * Nobody could see them, so on a live run they don't count. Returns how many this call retired;
   * a second call retires none. Without it, nothing is retired.
   */
  retireShadowFindings?(pullRequestId: string, sha: string): Promise<number>;
  /**
   * The fingerprints of the PR's findings retired from shadow mode since its last full review
   * (`retiredSinceFullReview`), for the summary's note. Without it, no note.
   */
  retiredShadowFindings?(pullRequestId: string): Promise<string[]>;
  /**
   * Whether one of the PR's blocking or should-fix findings stopped counting since the full review
   * `runId` with no person settling it (NIC-2116): closed as fixed or disputed, outdated, or
   * retired from shadow mode. That review then doesn't count at a later head: the finding's problem
   * may be back. Closed at another head while that review ran counts too: it may not have read the
   * code that closed it. Its own closes don't, nor a dispute answered at its head. Without it, an
   * earlier full review never counts.
   */
  closedSinceFullReview?(pullRequestId: string, runId: string): Promise<boolean>;
  /**
   * The findings `filesToReread` looks at (NIC-2610): those `closedSinceFullReview` means, and every
   * one in a protected category, whatever became of it. Without it, a large PR's approval waits
   * for a full review as with `always`.
   */
  findingsToReread?(pullRequestId: string, runId: string): Promise<FindingToReread[]>;
  /**
   * How many of the PR's verify findings are open and blocking (NIC-1380): raised by a verify
   * run with `verify.blocking`. Each counts as a blocking finding in the review's decision.
   * Without it, none do.
   */
  openVerifyBlocking?(pullRequestId: string): Promise<number>;
  /**
   * Follows what people did to our comments' review threads: an open or outdated finding whose
   * thread is resolved becomes `resolved_by_human`, and one resolved that way whose thread was
   * unresolved again is open again. Each with an event by a person. Findings whose comment
   * isn't in `threads` (deleted, or never posted inline) are left as they are.
   */
  syncThreads(
    pullRequestId: string,
    threads: readonly ReviewThread[],
    sha: string,
  ): Promise<{ resolved: number; unresolved: number }>;
  /**
   * The PR's findings with no review comment ID whose run posted a review (NIC-1815), for
   * `relinkFindings`. Optional, with `linkComments`: without them, none are linked again.
   */
  unlinkedFindings?(pullRequestId: string): Promise<UnlinkedFinding[]>;
  /** Stores findings' review comment IDs and marks the tried ones, as `RelinkPorts.link` says. */
  linkComments?(links: readonly CommentLink[], tried: readonly string[]): Promise<number>;
  /** Marks open findings outdated at `sha`: the lines they're on no longer exist. */
  markOutdated(ids: readonly string[], sha: string): Promise<void>;
  /** Reopens outdated findings at `sha`: the lines they're on exist again. */
  reopen(ids: readonly string[], sha: string): Promise<void>;
  /**
   * Raises open findings' severity at `sha`, with an `escalated` event: the reviewer raised them
   * again more severely. Only ever upwards; a finding no longer open is left as it is.
   */
  escalate(
    changes: readonly { id: string; severity: FindingRecord["severity"] }[],
    sha: string,
  ): Promise<void>;
  /**
   * Closes an open or outdated finding after the reply judge (`decideReply`): `fixed` and
   * `disputed` by us, `declined` by the reply's author. With an event naming the reply. False
   * when the finding wasn't open or outdated any more. Optional: without it, no reply is acted on.
   */
  closeForReply?(
    findingId: string,
    status: "fixed" | "declined" | "disputed",
    reply: { login: string; commentId: number },
    sha: string,
  ): Promise<boolean>;
  /**
   * Closes an open or outdated finding as fixed on the recheck's word (NIC-1120): our decision,
   * with no person's reply behind it. `closed` when this call closed it; `ours` when it was
   * closed already by our own `fixed` at `sha` (an earlier attempt of this run); `theirs` when
   * it was closed some other way (a person resolved or declined it, say).
   */
  closeFixed?(findingId: string, sha: string): Promise<"closed" | "ours" | "theirs">;
  /**
   * Clears the fix claims (NIC-1140) the run's recheck looked at, each only while it's still the
   * claim the run saw (`fixClaimedAt`, an ISO time): a person who says it again meanwhile keeps
   * theirs for the next run. Optional: without it, a claim stays until the finding closes.
   */
  clearFixClaims?(claims: readonly { findingId: string; fixClaimedAt: string }[]): Promise<void>;
  /**
   * Records that the run's recheck checked these fix claims at `headSha` without settling them
   * (NIC-1201), each only while it's still the claim the run saw: the recheck doesn't take them
   * again at that head (`FindingRecord.fixClaimCheckedSha`). A new claim clears it. Optional:
   * without it, an unsettled claim is checked again on every run.
   */
  markFixClaimsChecked?(
    claims: readonly { findingId: string; fixClaimedAt: string }[],
    headSha: string,
  ): Promise<void>;
  /**
   * Records why each of the PR's open or outdated findings can't close yet (NIC-1202), by
   * fingerprint, as the run at `sha` saw it: what the summary, `lgtmoose findings` and the
   * dashboard show. Stamped `asOf`, when the run read the findings (`clock`): a finding closed,
   * marked fixed, or given a reason (a held `ignore`) after that is left as it is. Optional:
   * without it, none is recorded.
   */
  setBlockers?(
    pullRequestId: string,
    /**
     * `headless`: a person's decline said once, saved with no run's head (`RunBlocker`).
     * `recheckReason`: what the run's recheck said (NIC-2353), null to clear the one it has. Left
     * out: it keeps the one it has.
     */
    blockers: readonly {
      fingerprint: string;
      blocker: FindingBlocker;
      headless?: boolean;
      recheckReason?: RecheckReason | null;
    }[],
    sha: string,
    asOf: string,
  ): Promise<void>;
  /**
   * The database's time now, as an ISO time (NIC-1202): what a run's reasons are stamped with,
   * on the clock fix claims are stamped with. Optional: without it, the control task's clock.
   */
  clock?(): Promise<string>;
  /** Records that we replied on a finding's thread (`replied` or `dispute_answered`). */
  recordReply?(
    findingId: string,
    type: "replied" | "dispute_answered",
    commentId: number,
    sha: string,
  ): Promise<void>;
  /** The findings among `ids` with a `dispute_answered` event: never answered twice. */
  disputesAnswered?(ids: readonly string[]): Promise<Set<string>>;
  /**
   * Our inline comments on the PR's findings closed as fixed after a reply. They aren't a
   * reason to drop the reviewer raising the problem again, so they're left out of its context
   * and of the duplicate check against the PR's comments: a re-raise reopens the finding.
   */
  fixedCommentIds?(pullRequestId: string): Promise<number[]>;
}

/** A run that ended, or an execution that failed before it had one. */
export type EndedRun = { runId: string } | { executionArn: string };

/** An earlier run at a head, and the PR's base when it started (NIC-2363), when that was kept. */
export interface HeadRun {
  runId: string;
  baseSha?: string;
}

/**
 * What a run that only decides again needs from the head's review once its files expired
 * (NIC-2408). Counts, flags and commits only: the files are deleted early because they hold code
 * and ticket text.
 */
export interface KeptReview {
  mergeBase: string;
  /** The missing core ticket requirements it counted (`ticketGapCount`). */
  ticketGaps: number;
  /** Whether the prompt-injection detector flagged a linked ticket's text. */
  ticketsInjected: boolean;
}

/**
 * What tells whether a full review still counts at a later head (`earlierFullReview`), from its
 * manifest or, once that expired, from the database (NIC-2418).
 */
export interface FullReviewFacts {
  headSha: string;
  /** The base commit its config and rules were read at. */
  baseSha: string;
  mergeBase: string;
  /** The PR's base branch. */
  baseRef: string;
  /** Of the repository's config it went by (`configSha256`). */
  configSha256: string;
}

/**
 * The PR's newest posted review, as a run that only finishes it needs it (NIC-2568). What it didn't
 * record is left out: that run then reads everything.
 */
export interface NewestReview extends Partial<Omit<FullReviewFacts, "headSha">> {
  runId: string;
  headSha: string;
  /** A run for another head started since: findings may have been closed there. */
  movedSince: boolean;
  kind: "first" | "incremental" | "full" | "comments";
  complete?: boolean;
  reviewsCode?: boolean;
  shadow: boolean;
  /** A spend cap kept some of its batches from running. */
  capped: boolean;
  /** The first or full review its chain started from (`review_runs.rest_of_run_id`). */
  restOf?: string;
}

/** A head's latest posted review (`RunStore.headReview`). */
export interface HeadReview extends HeadRun {
  complete: boolean;
  /** Undefined when it recorded none: it's from before they were kept. */
  kept?: KeptReview;
  /**
   * A later run at the head may have left its own check run there (NIC-2363): it failed, was
   * superseded, or was turned away to wait or by a limit, and none has posted since.
   */
  unsettled?: true;
}

/** One posted review of a head (`RunStore.reviewsAt`). */
export interface ReviewAt {
  runId: string;
  complete: boolean;
  /** It left unread a file an earlier review of the head skipped (`SKIPPED_UNREAD`). */
  skippedUnread?: true;
}

/** An earlier finding whose file may need another look (`FindingStore.findingsToReread`). */
export interface FindingToReread {
  id: string;
  /** Its path where it was raised. Undefined when it has none. */
  path: string | undefined;
  why: "closed" | "protected";
}

/** The PR's posted reviews since a full review (`RunStore.postedSince`). */
export interface PostedSince {
  /** What the full review recorded as read. */
  full: FileRecord[];
  /** Newest first, with what each recorded as covered at its head. */
  later: { runId: string; headSha: string; files: FileRecord[] }[];
}

/** `review_runs` and `pull_requests` in the database. */
export interface RunStore {
  /** Records the PR and a running review run for it, with the workflow's execution ARN. */
  startRun(input: {
    installationId: number;
    repo: string;
    /** GitHub's ID of the repository, to record the PR under the name it has now. */
    githubRepoId?: number;
    number: number;
    author: string;
    /** The author's numeric GitHub user ID, when GitHub gave it (NIC-1230). */
    authorId?: number;
    headSha: string;
    baseSha: string;
    executionArn: string;
    /** When the job's event happened, which orders the PR's runs. */
    eventAt?: Date;
  }): Promise<RunRecord>;
  getRun(runId: string): Promise<RunRecord | undefined>;
  /**
   * The PR's latest posted run at `headSha` that reviewed code (NIC-1206): a claims-only recheck
   * there decides with its completeness and its tickets. `complete` as it recorded it (no failed,
   * capped or unreviewed batch); false when it recorded none. Optional: without it, a claims-only
   * recheck takes the head's review as incomplete.
   */
  headReview?(pullRequestId: string, headSha: string): Promise<HeadReview | undefined>;
  /**
   * The PR's newest posted run that reviewed code, at any head, but `exceptRunId` (NIC-2568).
   * Optional: without it, a run that finishes an incomplete review reads everything.
   */
  newestReview?(pullRequestId: string, exceptRunId: string): Promise<NewestReview | undefined>;
  /**
   * The PR's posted runs that reviewed code at `headSha`, newest first (NIC-2604). Optional:
   * without it, no run looks for files an earlier review of the head skipped.
   */
  reviewsAt?(pullRequestId: string, headSha: string): Promise<ReviewAt[]>;
  /**
   * Whether the newest decision at `headSha` left such a file unread (`skippedUnreadAt`): a
   * `review` there reads only what's missing. Optional: without it, it reads everything.
   */
  skippedUnread?(pullRequestId: string, headSha: string): Promise<boolean>;
  /** What that run recorded as read at its head, every file it stood for included (NIC-2568). */
  filesOf?(runId: string): Promise<FileRecord[]>;
  /**
   * Whether the PR's newest decision at `headSha` counted another reviewer's comment (NIC-2270),
   * or a finding of ours was answered (NIC-2370) or reopened (NIC-2448) or a verify
   * run changed what blocks (NIC-2403) since: a claims-only run then has a decision to make again.
   * Out of `shadow` mode, never on a head with a decision made in it
   * (`decisionStaleAt`). Optional: without it, never.
   */
  decisionStale?(pullRequestId: string, headSha: string, shadow: boolean): Promise<boolean>;
  /**
   * Whether a run that started after `runId` at `headSha` made a decision there, or may have: one
   * that failed or was superseded can have posted it first (NIC-2408). True when `runId` is gone.
   * `askingRunId` doesn't count: a retry of its post step finds it recorded as succeeded.
   */
  decidedSince?(
    pullRequestId: string,
    headSha: string,
    runId: string,
    askingRunId: string,
  ): Promise<boolean>;
  /**
   * Records that the run's prepare step is about to take the PR's pending replies and explains
   * (NIC-1288). It takes no more after, so the dispatcher answers a later one beside it.
   */
  takingReplies(runId: string): Promise<void>;
  /**
   * The posted runs that read the whole PR at `headSha` (NIC-1643), newest first: each a succeeded
   * `first` or `full` run there, or one that finished such a run (`restOf`, NIC-2568), that
   * reviewed code (not a claims-only run), no spend cap stopped, and that recorded itself `complete` (NIC-1733): every planned file was read and nothing left
   * the review incomplete. A large PR is approved only when one read the diff it has now
   * (`fullReviewOfDiff`). Optional: without it, no decision waits for a full review.
   */
  fullReviewsAt?(pullRequestId: string, headSha: string): Promise<HeadRun[]>;
  /**
   * Whether the head had a full review already, whatever became of it, so the reconciler queues it
   * no other for its approval (NIC-2581). Optional: without it, a held run doesn't say so.
   */
  fullReviewTried?(pullRequestId: string, headSha: string): Promise<boolean>;
  /**
   * The PR's latest run that counts as a full review of its own head, by the same test as
   * `fullReviewsAt` (NIC-2116): what a later head is compared with (`earlierFullReview`). `kept`
   * is undefined unless it recorded every fact (NIC-2418), and `restOf` is the review it finished,
   * if it did (NIC-2568). Optional: without it, only a full review of the head itself counts.
   */
  lastFullReview?(
    pullRequestId: string,
  ): Promise<{ runId: string; restOf?: string; kept?: FullReviewFacts } | undefined>;
  /**
   * The full review `runId` and the newest `limit` posted runs of its PR since that reviewed code
   * (NIC-2610). Never a shadow run, whose review nobody saw: undefined when `runId` was one, or is
   * gone. Optional: without it, a large PR's approval waits for a full review as with `always`.
   */
  postedSince?(
    pullRequestId: string,
    runId: string,
    limit: number,
  ): Promise<PostedSince | undefined>;
  /** Records what the run reviews: how many files, and whether only since `fromSha`. */
  setPlan(
    runId: string,
    plan: {
      filesTotal: number;
      kind: "first" | "incremental" | "full";
      fromSha: string | undefined;
      /** False for a run kept from the code: one that only judges replies or answers explains. */
      reviewsCode?: boolean;
    },
  ): Promise<void>;
  /**
   * For each path, what the PR's latest posted (succeeded) run to cover it recorded: the version,
   * how closely it was read, and that run's head (`reviewedAt`), which the next incremental
   * review compares the file's PR change with. Only the latest counts: after a fix and a revert,
   * the reverted file's old blob was reviewed once, but its findings were marked outdated since.
   * Unposted runs' files are left out: their findings were never posted (see `unpostedRuns`).
   */
  reviewedFiles(pullRequestId: string): Promise<(FileRecord & { reviewedAt: string })[]>;
  /** Records file versions a posted run reviewed. Recording one twice is a no-op. */
  recordFiles(runId: string, files: readonly FileRecord[]): Promise<void>;
  /**
   * The PR's runs since its last posted one that didn't post (stopped, superseded, turned away
   * or failed), newest first, at most `limit`, leaving out `exceptRunId`. Their finished batches
   * can be picked up.
   */
  unpostedRuns(pullRequestId: string, exceptRunId: string, limit: number): Promise<string[]>;
  /**
   * Marks the run succeeded (it posted) and records what it set on the PR, unless a newer run
   * of the PR has already succeeded: the PR's record is the newest posted run's.
   */
  succeedRun(
    runId: string,
    result: {
      filesDone: number;
      costUsd: number | undefined;
      /**
       * The head to record as the PR's last reviewed commit, the start of the next incremental
       * review. Recorded even when a batch failed: its files have no record at this head, so
       * the next run reviews them (see `prepareReview`).
       */
      headSha: string;
      /** The label it set or set out to; undefined leaves the PR's recorded one alone. */
      statusLabel: string | undefined;
      summaryCommentId: number | undefined;
      /**
       * The review this run posted: its event, ID and held sentence. Undefined when it posted
       * none.
       */
      review?: { event: ReviewEvent; id: number | undefined; held?: string } | undefined;
      /**
       * It reviewed everything it set out to (NIC-1141): no failed or spend-capped batch, no
       * file left unreviewed, no spend cap from the prepare step.
       */
      complete?: boolean;
      /**
       * What the run decided, and the open findings it counted (NIC-1145). Every run that
       * succeeds has one, a quiet run included: it posted no new review, but it decided. Left
       * out by older callers: a skipped decision (the head moved) is recorded as `skipped`.
       */
      decision?: RunDecisionRecord | undefined;
      /** Kept with the decision's holds: a file the head's review skipped is unread (NIC-2604). */
      skippedUnread?: true;
      /** How many other reviewers' comments the decision counted (NIC-2270). */
      others?: number;
      /**
       * For a run that reviewed code: kept for a later decision at this head (NIC-2408), or at a
       * later one (NIC-2418). The run's head and base are those its last prepare attempt found
       * (`startRun`), which its manifest has too.
       */
      kept?: KeptReview & Pick<FullReviewFacts, "baseRef" | "configSha256">;
      /**
       * For a run that read only what an incomplete review missed (NIC-2568): the first or full
       * review its chain started from. With `complete`, the run counts as a full review.
       */
      restOf?: string;
    },
  ): Promise<void>;
  /**
   * Marks the execution's run failed, if it got as far as having one and it hasn't ended. Returns
   * the run's ID, also when it had ended (its check run may still be open, NIC-1755); undefined
   * when the execution has no run.
   */
  failRun(executionArn: string, error: string): Promise<string | undefined>;
  /**
   * Records which credential each attempt at the run's batches used, in `provider_usage`
   * (NIC-1230): a PR author's own token by `person_id`, a provider by id, and why a batch fell
   * back. Each attempt's `usage` is what it cost, priced as spend is (`tierPrices`): the output's
   * on the attempt that wrote it, and their own on attempts whose output a later one replaced
   * (NIC-1467). A retried post replaces what it recorded before. Left out (tests), nothing is
   * recorded.
   */
  recordBatchCredentials?(
    runId: string,
    batches: readonly {
      index: number;
      role: string;
      attempts: readonly (BatchAttempt & { reviewUnits?: number | undefined })[];
    }[],
  ): Promise<void>;
  /**
   * Idempotently records deduplicated human contributors for `(tenantId, billingPeriod)` once
   * a PR code review executes (`NIC-1553`). Never called for bots, comment-only runs, or skipped runs.
   */
  recordActiveContributors?(
    repo: string,
    contributors: readonly {
      login: string;
      userId?: number | undefined;
      sourceKind: "pr_opened" | "pr_push" | "pr_commit";
    }[],
    at?: Date,
  ): Promise<void>;
  /**
   * Tenant creation timestamp (`tenants.created_at`) for computing `timeToFirstReviewMs`
   * onboarding funnel telemetry (`NIC-1569`).
   */
  tenantCreatedAt?(): Promise<Date | undefined>;
  /**
   * Per-tenant concurrent batch ceiling (`maxConcurrentBatches`) for Cloud `MapState`
   * batch fan-out control (`NIC-1060`). Left out in self-hosted runs.
   */
  batchConcurrency?(): Promise<number | undefined>;
  /**
   * Multi-tenant Cloud tenant plan and per-tenant limits JSON (`NIC-1072`).
   * Left out (or returns undefined) in self-hosted runs.
   */
  tenantPlan?(): Promise<{ plan: string; limits: Record<string, unknown> } | undefined>;
  /**
   * PR authors' own tokens sitting out after a limit or refusal (NIC-1230), in
   * `provider_cooldowns` under `person:<id>`: prepare doesn't name an author whose token is
   * cooling down, and post puts one there. Left out, there are no cooldowns.
   */
  personCooldowns?: {
    cooledUntil(keys: readonly string[], now: Date): Promise<Map<string, Date>>;
    /** `leasedAt`: when the credential was leased, if known (`DbCooldownStore.coolDown`). */
    coolDown(key: string, until: Date, reason: string, leasedAt?: Date): Promise<void>;
  };
  /**
   * Whether a run of the same PR for a later event has written PR-level state: it succeeded,
   * or it was covered and wrote the PR's outputs (`coverRun` with `pr`). Its summary comment
   * and label are then the PR's, and an older run mustn't write over them.
   */
  newerRunPosted(run: RunRecord): Promise<boolean>;
  /**
   * Marks the run covered: it posted no review, since another run's review already covered its
   * head. Without `pr`, the PR's record is left to the run that posted.
   */
  coverRun(
    runId: string,
    result: {
      filesDone: number;
      costUsd: number | undefined;
      /**
       * The covering run's PR-level outputs this run wrote: recorded on the PR too, unless a
       * newer run has written PR-level state, and the run then counts as having written it.
       */
      pr?: {
        headSha: string;
        /** The label it set or set out to; undefined leaves the PR's recorded one alone. */
        statusLabel: string | undefined;
        summaryCommentId: number | undefined;
      };
    },
  ): Promise<void>;
  /** `headLeftByQueue` in @lgtmoose/db (NIC-1758). Without it, there's no priority queue. */
  headLeftByQueue?(ended: EndedRun): Promise<HeadLeft | undefined>;
  /** Marks a queued or running run superseded: a newer head or a close made it moot. */
  supersedeRun(runId: string): Promise<void>;
  /**
   * Marks a queued or running run turned away (NIC-1221): its gate said no in the prepare step
   * (its trigger, the wait for CI or a spend cap), so it reviews nothing, and `reason` says why.
   * Everything that counts runs treats it as it does a superseded one. `job`, for a run turned
   * away for its author's credentials: its job's kind and request, so the run the reconciler
   * queues once they store one is the same (`turned_away_kind`, `turned_away_requested`,
   * `turned_away_actor`). For one a spend cap or a size limit turned away, its request
   * only (`baseInHand`).
   */
  turnAwayRun(
    runId: string,
    reason: TurnedAwayReason,
    job?: { kind?: string; requested?: string; actor?: string },
  ): Promise<void>;
  /**
   * Records whether the run's post is in shadow mode (NIC-1141), which decides whether its
   * findings were posted. The post step calls it holding its claims, before it writes its review;
   * once the review is out, no attempt calls it again.
   */
  recordShadow?(runId: string, shadow: boolean): Promise<void>;
  /**
   * Succeeded automatic reviews of the pull request (`first` or `incremental`, not a full review
   * and not one a spend cap stopped) that started after `resume` or a review someone asked for.
   * The run that fulfills the request is not one of them. A failed run is not one of them, nor
   * one that reviewed no code (a claims-only run, or one that planned no files on a head already
   * reviewed, such as a run that only answers a reply or an `explain`).
   */
  automaticReviews(repo: string, number: number): Promise<number>;
  /** Whether automatic reviews of the pull request are paused now (`@lgtmoose pause`). */
  paused(repo: string, number: number): Promise<boolean>;
  /** Starts that count over and forgets a review someone asked for that hadn't started. */
  resetAutomaticReviews(repo: string, number: number): Promise<void>;
  /**
   * A `review` or `full review` was asked for on `headSha`. The count starts over now. The run
   * that then reviews this head (this one, or the one CI releases) is not an automatic review.
   */
  armRequestedReview(repo: string, number: number, headSha: string): Promise<void>;
  /** The head from `armRequestedReview`, until that run starts or the pull request moves on. */
  requestedReviewHead(repo: string, number: number): Promise<string | undefined>;
  /** The pull request moved to another commit, so the asked-for review is no longer waiting. */
  forgetRequestedReview(repo: string, number: number): Promise<void>;
  /** `runId` is the review someone asked for, so it does not count as an automatic one. */
  noteRequestedRun(repo: string, number: number, runId: string): Promise<void>;
  /**
   * Whether a run for replies or `explain` that was a duplicate of the execution put its duty on
   * it (`DispatchedExecution.merged`, NIC-1209): a run its trigger turns away then answers them.
   * Optional: without it, only the job's own `answersConversation` counts.
   */
  carriesConversation?(executionArn: string): Promise<boolean>;
}

/** Step Functions task tokens, for the prepare step (`waitForTaskToken`). */
export interface TaskTokens {
  succeed(token: string, output: unknown): Promise<void>;
  fail(token: string, error: string, cause: string): Promise<void>;
}

/** Everything the control task's steps touch, per installation. Tests pass fakes. */
export interface ControlDeps {
  store: ArtifactStore;
  runs: RunStore;
  findings: FindingStore;
  tokens: TaskTokens;
  /**
   * GitHub for one installation: the PR reader, the clone token and the run's poster (in shadow
   * mode, one that records under the run's ID instead of posting).
   */
  github(installationId: number): Promise<{
    reader: PullReader;
    /** The App's ID: its own comments aren't another reviewer's. Undefined in tests and CLI. */
    appId?: number;
    /** The App's slug, `@<slug>` in commands: what a waiting PR's check run tells people to type. */
    slug?: () => Promise<string>;
    /**
     * A login's permission on the PR's repository (the collaborators API): whether a resolved
     * thread on a blocking or protected finding counts (`resolutionHeld`). Without one, such a
     * resolution never counts.
     */
    permission?: (target: PullTarget, login: string) => Promise<Permission>;
    /**
     * The newest activity on a branch of the PR's repository, for who pushed an automatic verify
     * run's head (NIC-1987). Throws when it can't be read. Without it, no automatic run starts.
     */
    latestActivity?: (target: PullTarget, branch: string) => Promise<BranchActivity | undefined>;
    /** The PR's review threads, through GraphQL, to follow resolved ones. */
    threads: ReviewThreadReader;
    /**
     * The PR's review comments (`pullReviewComments`), to link findings saved without their
     * comment's ID (NIC-1815). Without it, none are.
     */
    reviewComments?: (target: PullTarget) => Promise<ListedReviewComment[]>;
    /**
     * Writes for the reply judge: a reply in a finding's review thread, and resolving that
     * thread. In shadow mode, logged instead. Without them, judgements aren't acted on.
     */
    conversation?: {
      reply(target: PullTarget, commentId: number, body: string): Promise<void>;
      /** A comment on the PR's conversation. */
      comment(target: PullTarget, body: string): Promise<void>;
      /** Resolves a review thread by its GraphQL node ID. */
      resolveThread(threadId: string): Promise<void>;
    };
    token: () => Promise<string>;
    poster: (runId: string, pull: PullRef) => Poster;
  }>;
  clone(options: CloneOptions): Promise<Repo>;
  cloneUrl(owner: string, repo: string): string;
  /** A fresh, empty directory, and how to remove it. */
  workDir(): Promise<{ dir: string; remove(): Promise<void> }>;
  /** Writes a gzip tarball of `dir` (hidden files included) to `archive`. */
  archive(dir: string, archive: string): Promise<void>;
  log(message: string, fields?: Record<string, unknown>): void;
  /** Replies waiting for the reply judge (`pending_replies`). Left out, none are judged. */
  replies?: ReplyStore;
  /**
   * Named-check overrides and the checks each posted decision settled (NIC-1241), in the
   * database. Left out, no override applies and nothing is recorded.
   */
  namedChecks?: NamedCheckStore;
  /**
   * Proposes a learning from a declined finding's reply, as its author's (through the learnings
   * policy, which reads their access from GitHub). Left out, none are proposed.
   */
  proposeLearning?: (
    installationId: number,
    proposal: { text: string; repo: string; prNumber: number; commentId: number; author: string },
  ) => Promise<void>;
  /**
   * Learning from outcomes (NIC-1081), after the post step settled judged replies: findings
   * people rejected (declined or disputed, with the reply that did it) may make a learning of a
   * repeated pattern, and record the learnings in their prompts as not followed; fixed ones
   * reinforce theirs. Left out, outcomes teach nothing. Failures are logged, never thrown.
   */
  outcomes?: {
    rejected(
      installationId: number,
      /** owner/name */
      repo: string,
      rejected: readonly { findingId: string; commentId?: number }[],
    ): Promise<void>;
    /**
     * `rejected`, with what it did for each finding (NIC-1140), so a caller can try again the
     * ones it failed on. Optional: without it, every finding counts as done.
     */
    rejectedResults?(
      installationId: number,
      repo: string,
      rejected: readonly { findingId: string; commentId?: number }[],
    ): Promise<readonly RejectionResult[]>;
    fixed(fixes: readonly { findingId: string; commentId?: number }[]): Promise<void>;
  };
  /**
   * The team's learnings for one batch of a PR in `org`'s `repo` (owner/name): retrieved here,
   * in the control task, never in the sandbox. Left out, prompts have none.
   */
  learnings?: (
    query: { org: string; repo: string } & Parameters<LearningsForBatch>[0],
  ) => ReturnType<LearningsForBatch>;
  /**
   * Ticket coverage (NIC-839): the ticket provider, which reads tickets here in the control task
   * with its own credential (the sandbox never gets it), the most tickets checked per PR, and
   * whether a public repository's summary may show ticket text (`tickets.detailsOnPublicRepos`).
   * Left out, tickets aren't read.
   */
  tickets?: {
    provider: TicketProvider;
    maxPerPullRequest: number;
    detailsOnPublicRepos?: boolean;
  };
  /**
   * Learning from a repository's review history (NIC-1080): the bootstraps, GitHub as a bootstrap
   * reads it, and the learnings it stores as pending. Left out, the deployment runs none.
   */
  bootstrap?: BootstrapDeps;
  /** Verify runs (NIC-1357), for the verify workflow's steps. Left out, they fail. */
  verifyRuns?: VerifyRunStore;
  /**
   * A verify environment secret's string value, by name (NIC-1398): prepare puts the values in
   * the run's input. Left out, prepare fails.
   */
  readVerifyEnvironment?: (secretName: string) => Promise<string>;
  /**
   * A verify environment's settings, with their values, and its secret variables' names
   * (NIC-1910), which prepare reads with `readVerifyEnvironment` by their own secrets' names and
   * merges with the environment's own secret. Left out, prepare reads only the environment's own
   * secret.
   */
  verifyVariables?: VerifyVariableSources;
  /**
   * A verify environment's sign-in variables' names (`VERIFY_LOGIN_*`, NIC-1874), never their
   * values: the verification planner is told them. Left out, it's told none.
   */
  verifyLoginNames?: (repo: string, environment: string) => Promise<readonly string[]>;
  /** Verify findings (NIC-1323), recorded when a verify run completes. Left out, finish fails. */
  verifyFindings?: VerifyFindingStore;
  /**
   * Spend caps (NIC-1079): the ledger and the deploy config's `budgets`. Left out (tests, the
   * CLI), nothing is capped or recorded.
   */
  spend?: {
    store: SpendStore;
    budgets: Budgets;
    /** The runtime settings' providers: their models price the batches (`tierPrices`). */
    providers?: Readonly<Record<string, RuntimeProvider>>;
    /** Several tenants share the deployment's cap (`tierPrices`). */
    multiTenant?: boolean;
    firstShared?: number;
    tenantBudgets?: () => Promise<{
      dailyUsd?: number | undefined;
      monthlyUsd?: number | undefined;
      perRepoMonthlyUsd?: number | undefined;
      dailyReviewUnits?: number | undefined;
      monthlyReviewUnits?: number | undefined;
    }>;
    tenantUsage?: (now: Date) => Promise<{
      dayUsd: number;
      monthUsd: number;
      dayReviewUnits: number;
      monthReviewUnits: number;
    }>;
  };
  /**
   * The position a batch's first shared attempt is recorded at (`firstSharedFor`): the ones
   * below are the author's personal providers. Left out, 1.
   */
  firstShared?: number;
  /**
   * The deploy config's providers by id (the runtime settings' `providers`): the summary's usage
   * line says who pays for each (`payerOf`, NIC-1507). Left out (tests, the CLI): it says the
   * payer is unknown.
   */
  providers?: Readonly<Record<string, Pick<RuntimeProvider, "harness" | "auth">>>;
  /**
   * Which head a PR's review waits for CI on (`review.wait_for_checks`, NIC-1078), kept with the
   * dispatcher's records so a check finishing on that head asks for a run again. Left out
   * (tests, the CLI), no run waits for CI.
   */
  checksWaits?: ChecksWaitStore;
  /**
   * `commandAliases` (NIC-1119). A check run that says how to ask for a review names the App's
   * slug, or the first alias when the slug can't be read, or no handle at all.
   */
  commandAliases?: readonly string[];
  /**
   * Which personal providers a PR's author has a credential stored for (the access gate), by
   * describing their secrets, never reading them. Left out (tests, the CLI): the author counts as
   * having every one, and the broker finds out, as before the gate.
   */
  authorCredentials?: AuthorCredentialLookup;
  /**
   * The dashboard's origin, when it's deployed: the credentials notice links its Contributors
   * page. Left out, or undefined: no link.
   */
  dashboardUrl?: () => Promise<string | undefined>;
  /**
   * Shadow mode: nothing is written to GitHub. A recheck's fixes are logged with the reply each
   * would have had (NIC-1125), since shadow findings have no thread to write it in.
   */
  shadow?: boolean;
  /** The wait before a dismissal that failed for now is tried again (NIC-2203); 2 s by default. */
  dismissalRetryMs?: number;
  /**
   * `fullBeforeApproval` (NIC-2610): when a large PR needs a full review before approval, for
   * repositories that don't say. Left out: always.
   */
  fullBeforeApproval?: FullBeforeApproval;
  /** Org-level default rule pack IDs persisted during onboarding (`NIC-1557`). */
  defaultRulepacks?: readonly string[];
  /** Tenant UUID scoping this control run (`DEFAULT_TENANT_ID` when self-hosted). */
  tenantId?: string;
  /** True when running in multi-tenant Cloud mode (`NIC-1569`). */
  multiTenant?: boolean;
}

/** A PR waiting for its CI: the head, since when, and what its check run last said. */
export interface ChecksWait {
  headSha: string;
  since: Date;
  state: string | undefined;
  /** The reviews someone asked for that wait (NIC-1204), if the waiting run asked for any. */
  request?: Carried;
}

/** `pull_request_dispatches`' wait for CI. `repo` is passed as the job has it. */
export interface ChecksWaitStore {
  get(repo: string, number: number): Promise<ChecksWait | undefined>;
  /**
   * Records that the PR waits on `headSha`, with `state` as its check run's: since now, or
   * since the wait on that head began when it was already waiting on it. `request` is the review
   * someone asked for that waits, if the run was one (NIC-1204). Returns the wait as it was
   * before (undefined when the PR wasn't waiting on this head).
   */
  wait(
    repo: string,
    number: number,
    headSha: string,
    state: string,
    now: Date,
    request?: Carried,
  ): Promise<ChecksWait | undefined>;
  /** The PR no longer waits: its review started, or nothing is to be waited for. */
  clear(repo: string, number: number): Promise<void>;
  /**
   * Pull requests of `repo` waiting on `sha`. A commit status names the commit and not a pull
   * request, so the dispatcher asks here and runs each match. Empty when nothing waits.
   */
  byHead(repo: string, sha: string): Promise<readonly number[]>;
}

/** Where prepare finds a verify environment's settings and secret variables (NIC-1910). */
export interface VerifyVariableSources {
  /** The environment's settings: public values. */
  settings(repo: string, environment: string): Promise<{ name: string; value: string }[]>;
  /** The environment's secret variables' names, never their values. */
  secretNames(repo: string, environment: string): Promise<string[]>;
}
