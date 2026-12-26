import type { CheckConclusion } from "@lgtmoose/core";
import type { LabelClient } from "@lgtmoose/summary";
import {
  ANNOTATIONS_PER_REQUEST,
  CHECK_NAME,
  TEXT_LIMIT,
  CLOSED_AS_POSTED_MARKER,
  CLOSED_CHECK_MARKER,
  annotationPages,
  checkOutput,
  QUEUED_CHECK_EXTERNAL_ID_PREFIX,
  closedCheckExternalId,
  queuedCheckExternalId,
  type CheckRunInput,
  type CloseCheckRunInput,
  type QueuedCheckRunInput,
  type StartCheckRunInput,
} from "./check-run.js";
import { GitHubError, repoPath, type GitHubClient, type PullRef } from "./github.js";
import { GITHUB_BODY_LIMIT } from "./format.js";
import { reviewMarkerComment, withCommentsInBody, type ReviewPayload } from "./review.js";

/** What posting a review did. */
export interface PostedReview {
  /** The review's ID, or undefined in shadow mode. */
  id: number | undefined;
  /** GitHub refused a comment position, so every inline comment went into the body instead. */
  movedToBody: boolean;
  /** The payload that was posted (after the retry, when there was one). */
  payload: ReviewPayload;
  /**
   * Each of `payload.comments`' review-comment ID on GitHub, in the same order; undefined where
   * it couldn't be read (and always in shadow mode). Used to follow the comment's thread.
   */
  commentIds: (number | undefined)[];
}

export interface SummaryCommentResult {
  /** The comment's ID: store it to edit the comment next time. Undefined in shadow mode. */
  id: number | undefined;
  created: boolean;
}

/**
 * Everything a review run posts. `GitHubPoster` posts to GitHub; `ShadowPoster` records the
 * same calls to an object store and the log, for shadow mode.
 */
export interface Poster {
  /** Submits the run's one review on `commitId`. */
  submitReview(pull: PullRef, commitId: string, payload: ReviewPayload): Promise<PostedReview>;
  /**
   * Shows the run's check run in progress on the head (NIC-1755), under the run's ID: the queued
   * run of the head, when the priority queue left one open, becomes it, so the head keeps one
   * check run. Completed with `completeCheckRun` or `closeCheckRun` under the same ID. A retry
   * finds it again; one already completed is left as it is.
   */
  startCheckRun(pull: PullRef, input: StartCheckRunInput): Promise<number | undefined>;
  /** Creates or updates a queued/in-progress check run in place with live lane/position/ETA. */
  upsertQueuedCheckRun(pull: PullRef, input: QueuedCheckRunInput): Promise<number | undefined>;
  /** Completes (or creates, without `existingId`) the check run with its conclusion and annotations. */
  completeCheckRun(pull: PullRef, input: CheckRunInput): Promise<number | undefined>;
  /**
   * Completes the run's check run that `startCheckRun` left in progress, for a run that ended
   * without writing its decision. It shows the result of our newest other completed check run on
   * the head again, with the note, so a run that decided nothing never changes what the head's
   * check says; on a head with none, or with `posted`, the input's conclusion. Nothing when the run's
   * check run isn't in progress (never started, or already completed). A newer check run's result
   * is shown with its completion time, so this one doesn't count as completed after a result that
   * came since (NIC-2392). GitHub's answer is checked for a pass: when it kept no time or a later
   * one, the check run is written again at once with a result that doesn't pass. With `queued`,
   * the queue's check run on the head is completed the same way when it's still open, whether or
   * not the run had one.
   */
  closeCheckRun(pull: PullRef, input: CloseCheckRunInput): Promise<number | undefined>;
  /**
   * Edits the summary comment in place when `commentId` still exists, else creates it. With a
   * `marker`, the body ends with it hidden, and without a `commentId` a comment carrying it is
   * edited instead of creating another.
   */
  upsertSummaryComment(
    pull: PullRef,
    body: string,
    commentId?: number,
    marker?: string,
  ): Promise<SummaryCommentResult>;
  /**
   * Edits our comment carrying `marker` (see `upsertSummaryComment`) to `body`, if the PR has
   * one: never creates it. `edited` when it changed, `unchanged` when it already said that,
   * `none` without such a comment (always, in shadow mode, which records the edit).
   */
  editMarkedComment(
    pull: PullRef,
    marker: string,
    body: string,
  ): Promise<"edited" | "unchanged" | "none">;
  /** Status label calls for this PR, for `syncStatusLabel`. */
  labels(pull: PullRef): LabelClient;
  /**
   * The markers starting with `markerPrefix` (see `reviewMarkerComment`) in our reviews on
   * `commitId`, from any run, each with its review's state (APPROVED, CHANGES_REQUESTED,
   * COMMENTED, DISMISSED). Always none in shadow mode, where reviews are recorded, not posted.
   */
  markersAt(pull: PullRef, commitId: string, markerPrefix: string): Promise<MarkedReview[]>;
  /**
   * Our App's completed check runs on the head that carry an external ID (see
   * `CheckRunInput.externalId`), with how many annotations each has. One still queued or in
   * progress isn't listed, nor one `closeCheckRun` completed: neither's run finished the head.
   * Always none in shadow mode.
   */
  checkRunsOn(pull: PullRef, headSha: string): Promise<OurCheckRun[]>;
  /**
   * Dismisses our standing request for changes (NIC-1744), for a run whose new review,
   * `supersededBy`, requests none: a COMMENT review never replaces it on GitHub. It's the App's
   * own reviews in CHANGES_REQUESTED state posted before `supersededBy`, newer than its last
   * approval or dismissal. A person's or another bot's review is never touched. Returns the
   * dismissed reviews' IDs. Stops at the first dismissal that fails and throws a `DismissalError`;
   * the caller logs it. In shadow mode, recorded, never sent: none are dismissed.
   */
  dismissChangesRequested(pull: PullRef, supersededBy: number | undefined): Promise<number[]>;
  /**
   * Dismisses our standing approvals (NIC-2000), for a run that leaves the approval to a person
   * (`gate.human_approval`): every review of the App's own in APPROVED state posted before
   * `supersededBy`, our review that says so. Also for one that doesn't approve a diff that changed
   * at the same commit (`diffChanged`, NIC-2363). With `commitId`, only those of that commit, for
   * a run that no longer approves it (NIC-2453). Otherwise as `dismissChangesRequested`.
   */
  dismissApprovals(
    pull: PullRef,
    supersededBy: number | undefined,
    diffChanged?: boolean,
    commitId?: string,
  ): Promise<number[]>;
}

/**
 * Dismissing one of our reviews failed (see `Poster.dismissChangesRequested` and
 * `Poster.dismissApprovals`): `dismissed` holds the IDs already dismissed, `failed` the one whose
 * request failed. The message is the cause's own.
 */
export class DismissalError extends Error {
  constructor(
    readonly dismissed: readonly number[],
    readonly failed: number,
    cause: unknown,
  ) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = "DismissalError";
  }
}

function rateLimited(error: unknown): boolean {
  return error instanceof GitHubError && error.rateLimited;
}

function isStatus(error: unknown, ...statuses: number[]): boolean {
  return error instanceof GitHubError && statuses.includes(error.status);
}

/** The label calls against GitHub. Labels are never created; removing a missing one is fine. */
export class GitHubLabelClient implements LabelClient {
  constructor(
    private readonly github: GitHubClient,
    private readonly pull: PullRef,
  ) {}

  private get issue(): string {
    return `${repoPath(this.pull)}/issues/${this.pull.pull}`;
  }

  async listRepoLabels(): Promise<string[]> {
    const labels = await this.github.list<{ name: string }>(`${repoPath(this.pull)}/labels`);
    return labels.map((label) => label.name);
  }

  async listPrLabels(): Promise<string[]> {
    const labels = await this.github.list<{ name: string }>(`${this.issue}/labels`);
    return labels.map((label) => label.name);
  }

  async addPrLabels(labels: readonly string[]): Promise<void> {
    if (labels.length === 0) return;
    await this.github.request("POST", `${this.issue}/labels`, { labels });
  }

  async removePrLabel(label: string): Promise<void> {
    try {
      await this.github.request("DELETE", `${this.issue}/labels/${encodeURIComponent(label)}`);
    } catch (error) {
      // Already gone (someone removed it meanwhile): the goal is reached.
      if (!isStatus(error, 404)) throw error;
    }
  }
}

/** A comment as the comments endpoint lists it. */
interface ListedComment {
  id: number;
  body?: string | null;
  user?: { type?: string } | null;
  performed_via_github_app?: { id?: number } | null;
}

/** One of our check runs on a commit, by its external ID. */
export interface OurCheckRun {
  externalId: string;
  /** How many annotations it has: GitHub's `annotations_count`. */
  annotations: number;
}

/** A check run as the check-runs endpoint lists it. */
interface ListedCheckRun {
  id: number;
  external_id?: string | null;
  status?: string | null;
  conclusion?: string | null;
  completed_at?: string | null;
  html_url?: string | null;
  check_suite?: { id?: number } | null;
  /** The App that created it. */
  app?: { id?: number } | null;
  output?: {
    title?: string | null;
    summary?: string | null;
    text?: string | null;
    annotations_count?: number;
  } | null;
}

/**
 * The results `closeCheckRun` shows again: those a decision or a wait settles for the head. Not
 * `skipped`, which says nothing about it (a superseded run's), so is never shown as its result.
 */
const SHOWN_AGAIN: ReadonlySet<string> = new Set<CheckConclusion>([
  "success",
  "failure",
  "neutral",
  "action_required",
]);

/** The conclusions an App may write: not `stale` or `startup_failure`, which only GitHub sets. */
const WRITABLE: ReadonlySet<string> = new Set([
  ...SHOWN_AGAIN,
  "cancelled",
  "skipped",
  "timed_out",
]);

/** Under a newer check run's result on an older one: whose it is, and where. */
function newerNote(newer: ListedCheckRun): string {
  const result =
    typeof newer.html_url === "string"
      ? `[the newer run's result](${newer.html_url})`
      : "the newer run's result";
  return `A newer run on this commit wrote its result before this one ended. This is ${result}.`;
}

/** For a run whose own result passes, when a newer pass can't be shown on its check run. */
const NOT_CONFIRMED = {
  conclusion: "action_required",
  title: "Result not confirmed",
  summary:
    "A newer run on this commit wrote its result before this one ended. See the newest LGTMoose check run on this commit.",
} as const;

type RepoRef = Pick<PullRef, "owner" | "repo">;

/** A check run or a check suite someone asked GitHub to run again (NIC-2114). */
export interface RerequestedCheck {
  checkRunId?: number;
  checkSuiteId?: number;
}

/** Around the note `restoreCheckRun` adds, so the next one replaces it. */
const RERUN_NOTE = /<!-- lgtmoose:rerun -->[\s\S]*?<!-- \/lgtmoose:rerun -->\n*/g;

/** Whether `closeCheckRun` completed a listed check run: it holds no decision. */
function closedWithoutDecision(run: ListedCheckRun): boolean {
  return run.output?.text?.includes(CLOSED_CHECK_MARKER) === true;
}

/** Whether a listed check run is still queued or in progress. */
function isOpen(run: ListedCheckRun): boolean {
  return run.status === "queued" || run.status === "in_progress";
}

export interface GitHubPosterOptions {
  /**
   * The App's ID and slug. A comment or review found by its marker must be the App's own:
   * anyone can quote a marker. Comments carry the App's ID; reviews only its bot user,
   * `<slug>[bot]`.
   */
  appId?: number;
  /** Asked only when a review is looked up, so steps that never do skip the request. */
  appSlug?: () => Promise<string>;
  /** A log line with fields. Never passed secrets. */
  log?: (message: string, fields: Record<string, unknown>) => void;
}

/** How often a check run that may pass wrongly is written again (`closeCheckRun`). */
const UNKEPT_ATTEMPTS = 3;

/** A marker found in one of our reviews, and that review's state. */
export interface MarkedReview {
  /** The review's GitHub ID; left out when the App's slug isn't known, so it may not be ours. */
  id?: number;
  marker: string;
  state: string;
}

/** A review as the reviews endpoint lists it (the fields read here). */
export interface ListedReview {
  id?: number;
  html_url?: string | null;
  state?: string | null;
  body?: string | null;
  commit_id?: string | null;
  user?: { login?: string; type?: string } | null;
}

/**
 * The message on our dismissed request for changes (NIC-1744), pointing to the review that
 * superseded it when its link is known. That review has no open blocking finding, but may
 * still hold approval (should-fix findings, an incomplete review, a large PR's full review), so
 * it says no more than that.
 */
export function dismissalMessage(url: string | undefined): string {
  const latest =
    url === undefined ? "LGTMoose's latest review" : `LGTMoose's latest review (${url})`;
  return `Superseded: ${latest} has no open blocking findings, so it no longer requests changes.`;
}

/**
 * The IDs of our reviews to dismiss for `supersededBy` (see `Poster.dismissChangesRequested`), from the
 * PR's reviews oldest first: those by `bot` before it, back to its last approval or dismissal,
 * that request changes. None when `supersededBy` isn't listed: a review posted after it (by a
 * run at a newer head) may be a request for changes that stands.
 */
export function changesRequestedBefore(
  reviews: readonly ListedReview[],
  bot: string,
  supersededBy: number,
): number[] {
  const at = reviews.findIndex((review) => review.id === supersededBy);
  const found: number[] = [];
  for (let i = at - 1; i >= 0; i -= 1) {
    const review = reviews[i];
    if (review === undefined || review.user?.type !== "Bot" || review.user.login !== bot) continue;
    if (review.state === "APPROVED" || review.state === "DISMISSED") break;
    if (review.state === "CHANGES_REQUESTED" && typeof review.id === "number")
      found.push(review.id);
  }
  return found.reverse();
}

/** The message on our dismissed approval (NIC-2000). */
export const APPROVAL_DISMISSAL_MESSAGE =
  "LGTMoose no longer approves this pull request: a person needs to approve it (`gate.human_approval`).";

/** The same, when the base changed the diff since and the new review doesn't approve (NIC-2363). */
export const DIFF_CHANGED_DISMISSAL_MESSAGE =
  "This pull request's diff changed with its base since LGTMoose approved it, and the newer review doesn't approve.";

/** The same, when a newer decision doesn't approve the commit (NIC-2453); its review says why. */
export function withdrawnApprovalMessage(url: string | undefined): string {
  const latest = url === undefined ? "its latest review" : `its latest review (${url})`;
  return `LGTMoose no longer approves this commit: ${latest} doesn't approve it.`;
}

/**
 * The IDs of our approvals to dismiss for `supersededBy` (see `Poster.dismissApprovals`), from the
 * PR's reviews oldest first: every one by `bot` before it that's still APPROVED, newest first, so
 * the one GitHub goes by is dismissed even if a later request fails. Only those of `commitId`, if
 * given. None when `supersededBy` isn't listed, as in `changesRequestedBefore`.
 */
export function approvalsBefore(
  reviews: readonly ListedReview[],
  bot: string,
  supersededBy: number,
  commitId?: string,
): number[] {
  const at = reviews.findIndex((review) => review.id === supersededBy);
  return reviews
    .slice(0, Math.max(at, 0))
    .filter((review) => commitId === undefined || review.commit_id === commitId)
    .flatMap(({ id, state, user }) =>
      user?.type === "Bot" && user.login === bot && state === "APPROVED" && id !== undefined
        ? [id]
        : [],
    )
    .reverse();
}

/** A review comment as `GET /pulls/{n}/comments` lists it (the fields read here). */
export interface ListedReviewComment {
  id: number;
  pull_request_review_id?: number | null;
  path: string;
  side?: string | null;
  line?: number | null;
  original_side?: string | null;
  original_line?: number | null;
  user?: { login?: string; type?: string } | null;
}

/** A place in one review: the inline comment wanted there. */
export interface ReviewCommentPlace {
  reviewId: number;
  path: string;
  side: string;
  line: number;
}

/** The PR's review comments, every review's, oldest first. */
export function pullReviewComments(
  github: Pick<GitHubClient, "list">,
  pull: PullRef,
): Promise<ListedReviewComment[]> {
  return github.list<ListedReviewComment>(`${repoPath(pull)}/pulls/${pull.pull}/comments`);
}

/**
 * Where a listed comment was posted: its review, path, and the posted commit's side and line.
 * The original line and side are that commit's, which is what the review gave; the current ones
 * are GitHub's move of them to the PR's head (none once outdated), used only when there's no
 * original. Undefined without a review or a line.
 */
export function reviewCommentPlace(item: ListedReviewComment): ReviewCommentPlace | undefined {
  const line = item.original_line ?? item.line;
  const reviewId = item.pull_request_review_id;
  if (typeof reviewId !== "number" || typeof line !== "number") return undefined;
  return { reviewId, path: item.path, side: item.original_side ?? item.side ?? "RIGHT", line };
}

/**
 * Each place's comment ID among `listed`, in order: a comment of that review at that place
 * (`reviewCommentPlace`), none given twice. Undefined where none matches.
 */
export function matchReviewComments(
  listed: readonly ListedReviewComment[],
  places: readonly ReviewCommentPlace[],
): (number | undefined)[] {
  const used = new Set<number>();
  return places.map((place) => {
    const match = listed.find((item) => {
      const at = reviewCommentPlace(item);
      return (
        !used.has(item.id) &&
        at !== undefined &&
        at.reviewId === place.reviewId &&
        at.path === place.path &&
        at.side === place.side &&
        at.line === place.line
      );
    });
    if (match === undefined) return undefined;
    used.add(match.id);
    return match.id;
  });
}

/** Posts to GitHub with an installation token. */
export class GitHubPoster implements Poster {
  constructor(
    private readonly github: GitHubClient,
    private readonly options: GitHubPosterOptions = {},
  ) {}

  /** Whether the App wrote the comment (or, without its ID, a bot did). */
  private ours(comment: ListedComment): boolean {
    if (this.options.appId !== undefined) {
      return comment.performed_via_github_app?.id === this.options.appId;
    }
    return comment.user?.type === "Bot";
  }

  async markersAt(pull: PullRef, commitId: string, markerPrefix: string): Promise<MarkedReview[]> {
    // The opening of a marker comment with this prefix (the prefix must be a marker's start).
    const opening = reviewMarkerComment(markerPrefix).replace(/ -->$/, "");
    // The App's bot (or, without its slug, any bot): anyone can quote a marker.
    const bot =
      this.options.appSlug === undefined ? undefined : `${await this.options.appSlug()}[bot]`;
    const reviews = await this.github.list<ListedReview>(
      `${repoPath(pull)}/pulls/${pull.pull}/reviews`,
    );
    const markers: MarkedReview[] = [];
    for (const review of reviews) {
      if (review.commit_id !== commitId || review.user?.type !== "Bot") continue;
      if (bot !== undefined && review.user.login !== bot) continue;
      const body = review.body ?? "";
      for (let at = body.indexOf(opening); at >= 0; at = body.indexOf(opening, at + 1)) {
        const end = body.indexOf(" -->", at);
        if (end > at) {
          markers.push({
            ...(bot !== undefined && typeof review.id === "number" ? { id: review.id } : {}),
            marker: body.slice(at + "<!-- ".length, end),
            state: review.state ?? "",
          });
        }
      }
    }
    return markers;
  }

  dismissChangesRequested(pull: PullRef, supersededBy: number | undefined): Promise<number[]> {
    return this.dismiss(pull, supersededBy, changesRequestedBefore, dismissalMessage);
  }

  dismissApprovals(
    pull: PullRef,
    supersededBy: number | undefined,
    diffChanged = false,
    commitId?: string,
  ): Promise<number[]> {
    if (commitId !== undefined) {
      const ofCommit: typeof approvalsBefore = (reviews, bot, by) =>
        approvalsBefore(reviews, bot, by, commitId);
      return this.dismiss(pull, supersededBy, ofCommit, withdrawnApprovalMessage);
    }
    const message = diffChanged ? DIFF_CHANGED_DISMISSAL_MESSAGE : APPROVAL_DISMISSAL_MESSAGE;
    return this.dismiss(pull, supersededBy, approvalsBefore, () => message);
  }

  /** Dismisses those of our reviews `pick` gives, with `message` (given `supersededBy`'s link). */
  private async dismiss(
    pull: PullRef,
    supersededBy: number | undefined,
    pick: typeof changesRequestedBefore,
    message: typeof dismissalMessage,
  ): Promise<number[]> {
    if (supersededBy === undefined) return [];
    // Only the App's own bot: without its slug, another bot's review can't be told from ours.
    if (this.options.appSlug === undefined) {
      throw new Error("The App's slug isn't known, so its own reviews can't be told apart.");
    }
    const bot = `${await this.options.appSlug()}[bot]`;
    const path = `${repoPath(pull)}/pulls/${pull.pull}/reviews`;
    const reviews = await this.github.list<ListedReview>(path);
    const url = reviews.find((review) => review.id === supersededBy)?.html_url ?? undefined;
    const dismissed: number[] = [];
    for (const id of pick(reviews, bot, supersededBy)) {
      try {
        await this.github.request("PUT", `${path}/${id}/dismissals`, {
          message: message(url),
          event: "DISMISS",
        });
      } catch (error) {
        throw new DismissalError(dismissed, id, error);
      }
      dismissed.push(id);
    }
    return dismissed;
  }

  async submitReview(
    pull: PullRef,
    commitId: string,
    payload: ReviewPayload,
  ): Promise<PostedReview> {
    const path = `${repoPath(pull)}/pulls/${pull.pull}/reviews`;
    const send = (sent: ReviewPayload) =>
      this.github.request<{ id: number }>("POST", path, {
        commit_id: commitId,
        event: sent.event,
        body: sent.body,
        comments: sent.comments,
      });
    let review: { id: number };
    let posted = payload;
    try {
      review = await send(payload);
    } catch (error) {
      // 422 usually means a comment position GitHub won't take (the diff changed, a line
      // outside a hunk). It doesn't say which, so all comments go into the body, once.
      if (!isStatus(error, 422) || payload.comments.length === 0) throw error;
      posted = withCommentsInBody(payload);
      review = await send(posted);
    }
    return {
      id: review.id,
      movedToBody: posted !== payload,
      payload: posted,
      commentIds: await this.commentIds(pull, review.id, posted),
    };
  }

  /**
   * The review's comment IDs, matched to the payload's comments by place (`matchReviewComments`),
   * in order. They're read from the PR's review comments: the review's own comments endpoint
   * gives no line or side, only a diff position (NIC-1814). The review is already posted: if
   * they can't be read, they're left undefined.
   */
  private async commentIds(
    pull: PullRef,
    reviewId: number,
    payload: ReviewPayload,
  ): Promise<(number | undefined)[]> {
    if (payload.comments.length === 0) return [];
    let listed: ListedReviewComment[];
    try {
      listed = await pullReviewComments(this.github, pull);
    } catch {
      return payload.comments.map(() => undefined);
    }
    return matchReviewComments(
      listed,
      payload.comments.map(({ path, side, line }) => ({ reviewId, path, side, line })),
    );
  }

  async startCheckRun(pull: PullRef, input: StartCheckRunInput): Promise<number> {
    const runs = await this.checkRuns(pull, input.headSha);
    const fields = { status: "in_progress", output: checkOutput(input, []) };
    const own = runs.find((run) => run.external_id === input.externalId);
    // A retry of the step: still in progress, it's refreshed; completed, it's left as it is.
    if (own !== undefined) {
      if (!isOpen(own)) return own.id;
      return this.updateCheckRun(pull, own.id, fields);
    }
    const queued = runs.find(
      (run) => run.external_id === queuedCheckExternalId(input.headSha) && isOpen(run),
    );
    if (queued !== undefined) {
      return this.updateCheckRun(pull, queued.id, { ...fields, external_id: input.externalId });
    }
    const created = await this.github.request<{ id: number }>(
      "POST",
      `${repoPath(pull)}/check-runs`,
      { name: CHECK_NAME, head_sha: input.headSha, external_id: input.externalId, ...fields },
    );
    return created.id;
  }

  async closeCheckRun(pull: PullRef, input: CloseCheckRunInput): Promise<number | undefined> {
    const runs = await this.checkRuns(pull, input.headSha);
    const queueId = queuedCheckExternalId(input.headSha);
    const closes = [input.externalId, ...(input.queued === true ? [queueId] : [])];
    const open = runs.filter((run) => isOpen(run) && closes.includes(run.external_id ?? ""));
    const own = runs.find((run) => run.external_id === input.externalId);
    // Another run's decision on the head, the newest (for a run whose review is out, only one from
    // a run newer than it); never a queued run the queue closed, nor a run closed here: it holds no
    // decision, and `gate.check_run` may have changed since.
    const newest = runs
      .filter(
        (run) =>
          !isOpen(run) &&
          !closedWithoutDecision(run) &&
          (input.posted !== true || (own !== undefined && run.id > own.id)) &&
          SHOWN_AGAIN.has(run.conclusion ?? "") &&
          typeof run.external_id === "string" &&
          !run.external_id.startsWith(QUEUED_CHECK_EXTERNAL_ID_PREFIX),
      )
      .sort((a, b) => b.id - a.id)[0];
    const passes = newest?.conclusion === "success" || newest?.conclusion === "neutral";
    // A pass kept back for a changed diff is kept back by later closes too: this result is the one
    // they show again. When it isn't known, a later run that finds the diff the same shows the pass.
    const keptBack = input.diffChanged === true && passes;
    const marker =
      input.posted === true || keptBack ? CLOSED_AS_POSTED_MARKER : CLOSED_CHECK_MARKER;
    const fieldsFor = (run: ListedCheckRun) => {
      const newer = newest !== undefined && newest.id > run.id ? newest : undefined;
      // GitHub doesn't document whether the newest of a commit's check runs counts, or the last
      // completed. If GitHub keeps the newer one's time, this copy outranks no result written after
      // `runs` was read, either way; `copyPass` checks that it did. Without that time, a pass that
      // needs `newerApproval` isn't shown.
      const completedAt = newer?.completed_at ?? undefined;
      const stands =
        newer?.conclusion === "success" &&
        newer.external_id === input.newerApproval &&
        completedAt !== undefined;
      const shown = input.diffChanged !== undefined && passes && !stands ? undefined : newest;
      if (shown === undefined) {
        return {
          status: "completed",
          conclusion: input.conclusion,
          output: checkOutput({ ...input, text: marker }, []),
        };
      }
      const note = newer === undefined || input.posted === true ? input.note : newerNote(newer);
      return {
        status: "completed",
        conclusion: shown.conclusion,
        ...(completedAt === undefined ? {} : { completed_at: completedAt }),
        output: checkOutput(
          {
            title: shown.output?.title ?? input.title,
            summary: shown.output?.summary ?? input.summary,
            text: `${note}\n\n${CLOSED_CHECK_MARKER}`,
          },
          [],
        ),
      };
    };
    let closed: number | undefined;
    for (const run of open) {
      // The queue's ID is freed: the head's next queued review gets a new check run, so the
      // newest one keeps showing the newest result. So is the run's own, when it asks (`freeId`).
      const freed =
        run.external_id === queueId || input.freeId === true
          ? { external_id: closedCheckExternalId(input.headSha) }
          : {};
      const fields = { ...fieldsFor(run), ...freed };
      if (fields.conclusion === "success" && fields.completed_at !== undefined) {
        // Its own result may be a pass too, when its review is out: that isn't shown here either.
        const own =
          input.posted === true && ["success", "neutral"].includes(input.conclusion)
            ? { ...input, ...NOT_CONFIRMED }
            : input;
        closed = await this.copyPass(pull, run.id, fields, fields.completed_at, {
          status: "completed",
          conclusion: own.conclusion,
          output: checkOutput({ ...own, text: marker }, []),
          ...freed,
        });
      } else closed = await this.updateCheckRun(pull, run.id, fields);
    }
    return closed;
  }

  /**
   * Writes a newer check run's pass on an older one (NIC-2392), then checks that GitHub kept the
   * completion time sent, or an earlier one (it may drop fractions of a second). If it didn't, or
   * the write failed and may have gone through, `instead` is written at once.
   */
  private async copyPass(
    pull: RepoRef,
    id: number,
    pass: Record<string, unknown>,
    sent: string,
    instead: Record<string, unknown>,
  ): Promise<number> {
    const where = { repo: `${pull.owner}/${pull.repo}`, checkRun: id };
    const reason = (error: unknown) => (error instanceof Error ? error.message : String(error));
    let problem: Record<string, unknown>;
    try {
      const kept = (await this.patchCheckRun(pull, id, pass)).completed_at;
      // Not `>`: a time that's missing or can't be read isn't kept.
      if (Date.parse(kept ?? "") <= Date.parse(sent)) return id;
      problem = { sent, kept };
    } catch (error) {
      problem = { error: reason(error) };
    }
    this.options.log?.("a newer pass isn't shown: its completion time wasn't confirmed", {
      ...where,
      ...problem,
    });
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await this.updateCheckRun(pull, id, instead);
      } catch (error) {
        if (attempt < UNKEPT_ATTEMPTS) continue;
        this.options.log?.("check run may pass wrongly: a pass couldn't be taken back", {
          ...where,
          error: reason(error),
        });
        throw error;
      }
    }
  }

  private async updateCheckRun(
    pull: RepoRef,
    id: number,
    fields: Record<string, unknown>,
  ): Promise<number> {
    return (await this.patchCheckRun(pull, id, fields)).id;
  }

  private patchCheckRun(
    pull: RepoRef,
    id: number,
    fields: Record<string, unknown>,
  ): Promise<ListedCheckRun> {
    return this.github.request("PATCH", `${repoPath(pull)}/check-runs/${id}`, fields);
  }

  /** Whether the check run or suite someone asked to run again on the commit is ours (NIC-2114). */
  async isOurCheck(repo: RepoRef, headSha: string, asked: RerequestedCheck): Promise<boolean> {
    return (await this.checkRuns(repo, headSha)).some(
      (run) =>
        (asked.checkRunId !== undefined && run.id === asked.checkRunId) ||
        (asked.checkSuiteId !== undefined && run.check_suite?.id === asked.checkSuiteId),
    );
  }

  /**
   * Writes the commit's LGTMoose result again after a "Re-run" (NIC-2114): GitHub sets the check
   * suite back to queued and leaves it to the App to update its check run. Only the newest of our
   * check runs, with its own conclusion and completion time, so an older one never becomes the
   * commit's latest result. Nothing while one is queued or in progress: its run completes it.
   * `note` says why no review started, above the text the check run has. Returns the ID of the
   * check run it wrote, if any.
   */
  async restoreCheckRun(
    repo: RepoRef,
    headSha: string,
    note?: string,
  ): Promise<number | undefined> {
    const runs = await this.checkRuns(repo, headSha);
    if (runs.some(isOpen)) return undefined;
    const newest = runs.sort((a, b) => b.id - a.id)[0];
    if (newest === undefined || !WRITABLE.has(newest.conclusion ?? "")) return undefined;
    const text = (newest.output?.text ?? "").replace(RERUN_NOTE, "");
    const noted = `<!-- lgtmoose:rerun -->\n**Re-run:** ${note}\n<!-- /lgtmoose:rerun -->\n\n${text}`;
    return this.updateCheckRun(repo, newest.id, {
      status: "completed",
      conclusion: newest.conclusion,
      ...(typeof newest.completed_at === "string" ? { completed_at: newest.completed_at } : {}),
      // Never cut the text it has: a marker at its end says what the check run holds.
      ...(note === undefined || noted.length > TEXT_LIMIT
        ? {}
        : {
            output: checkOutput(
              {
                title: newest.output?.title ?? CHECK_NAME,
                summary: newest.output?.summary ?? "",
                text: noted,
              },
              [],
            ),
          }),
    });
  }

  async upsertQueuedCheckRun(pull: PullRef, input: QueuedCheckRunInput): Promise<number> {
    const externalId = input.externalId ?? queuedCheckExternalId(input.headSha);
    const fields = {
      status: input.status ?? "queued",
      external_id: externalId,
      output: checkOutput(input, []),
    };
    let runId = input.existingId;
    if (runId !== undefined) {
      try {
        const updated = await this.github.request<{ id: number }>(
          "PATCH",
          `${repoPath(pull)}/check-runs/${runId}`,
          fields,
        );
        return updated.id;
      } catch (error) {
        if (!isStatus(error, 404)) throw error;
        runId = undefined;
      }
    }
    const existing = await this.findCheckRun(pull, input.headSha, externalId);
    if (existing !== undefined) {
      const updated = await this.github.request<{ id: number }>(
        "PATCH",
        `${repoPath(pull)}/check-runs/${existing.id}`,
        fields,
      );
      return updated.id;
    }
    const created = await this.github.request<{ id: number }>(
      "POST",
      `${repoPath(pull)}/check-runs`,
      {
        name: CHECK_NAME,
        head_sha: input.headSha,
        ...fields,
      },
    );
    return created.id;
  }

  async completeCheckRun(pull: PullRef, input: CheckRunInput): Promise<number> {
    const pages = annotationPages(input.annotations);
    let runId = input.existingId;
    let sent = 0;
    let adoptedQueued = false;
    if (runId === undefined && input.externalId !== undefined) {
      // Created by an earlier attempt: carry on from the annotations it got in. GitHub
      // counts them, and every page but the last is full, so the count says how many pages.
      const runs = await this.checkRuns(pull, input.headSha);
      const existing = runs.find((run) => run.external_id === input.externalId);
      if (existing !== undefined) {
        runId = existing.id;
        sent = Math.ceil((existing.output?.annotations_count ?? 0) / ANNOTATIONS_PER_REQUEST);
        // The run's own in-progress check run (`startCheckRun`) is completed here.
        if (!isOpen(existing) && sent >= pages.length) return existing.id;
      } else {
        const queued = runs.find((run) => run.external_id === queuedCheckExternalId(input.headSha));
        if (queued !== undefined) {
          runId = queued.id;
          adoptedQueued = true;
        }
      }
    }
    const fields = {
      status: "completed",
      conclusion: input.conclusion,
      ...(adoptedQueued && input.externalId !== undefined ? { external_id: input.externalId } : {}),
      ...(input.detailsUrl === undefined ? {} : { details_url: input.detailsUrl }),
      output: checkOutput(input, pages[sent] ?? []),
    };
    const run =
      runId === undefined
        ? await this.github.request<{ id: number }>("POST", `${repoPath(pull)}/check-runs`, {
            name: CHECK_NAME,
            head_sha: input.headSha,
            ...(input.externalId === undefined ? {} : { external_id: input.externalId }),
            ...fields,
          })
        : await this.github.request<{ id: number }>(
            "PATCH",
            `${repoPath(pull)}/check-runs/${runId}`,
            fields,
          );
    // GitHub appends each update's annotations to the run's, 50 at a time.
    for (const page of pages.slice(sent + 1)) {
      await this.github.request("PATCH", `${repoPath(pull)}/check-runs/${run.id}`, {
        output: checkOutput(input, page),
      });
    }
    return run.id;
  }

  async checkRunsOn(pull: PullRef, headSha: string): Promise<OurCheckRun[]> {
    return (await this.checkRuns(pull, headSha)).flatMap((run) =>
      typeof run.external_id === "string" &&
      !isOpen(run) &&
      !closedWithoutDecision(run) &&
      run.output?.text?.includes(CLOSED_AS_POSTED_MARKER) !== true
        ? [{ externalId: run.external_id, annotations: run.output?.annotations_count ?? 0 }]
        : [],
    );
  }

  /** Our check run on the head with this external ID, if there is one. */
  private async findCheckRun(
    pull: PullRef,
    headSha: string,
    externalId: string,
  ): Promise<ListedCheckRun | undefined> {
    return (await this.checkRuns(pull, headSha)).find((run) => run.external_id === externalId);
  }

  /**
   * Our check runs on the head, every one of them. Only our App's: a workflow in the PR can
   * create a check run with our name and any external ID (its token has `checks: write`), so
   * neither says the run is ours. Without the App's ID (tests, local runs) the name decides.
   */
  private async checkRuns(pull: RepoRef, headSha: string): Promise<ListedCheckRun[]> {
    // `filter=all`: by default GitHub lists only the latest run of each name.
    const name = encodeURIComponent(CHECK_NAME);
    const runs = await this.github.list<ListedCheckRun>(
      `${repoPath(pull)}/commits/${headSha}/check-runs?check_name=${name}&filter=all`,
      (page) => (page as { check_runs?: ListedCheckRun[] }).check_runs ?? [],
    );
    const { appId } = this.options;
    return appId === undefined ? runs : runs.filter((run) => run.app?.id === appId);
  }

  async upsertSummaryComment(
    pull: PullRef,
    body: string,
    commentId?: number,
    marker?: string,
  ): Promise<SummaryCommentResult> {
    if (marker !== undefined) {
      // Callers leave room for it (`SUMMARY_MARKER_ROOM` in @lgtmoose/summary).
      body = `${body}\n\n${reviewMarkerComment(marker)}`;
      if (body.length > GITHUB_BODY_LIMIT) {
        throw new Error("The summary comment is too long to add its marker.");
      }
    }
    if (commentId === undefined && marker !== undefined) {
      // No stored ID (a first review, or an attempt that didn't get to store it): find the
      // comment by its marker, so a retry edits the one an earlier attempt made.
      const comment = reviewMarkerComment(marker);
      const comments = await this.github.list<ListedComment>(
        `${repoPath(pull)}/issues/${pull.pull}/comments`,
      );
      commentId = comments.find(
        (candidate) => this.ours(candidate) && candidate.body?.includes(comment) === true,
      )?.id;
    }
    if (commentId !== undefined) {
      try {
        await this.github.request("PATCH", `${repoPath(pull)}/issues/comments/${commentId}`, {
          body,
        });
        return { id: commentId, created: false };
      } catch (error) {
        // Deleted by someone (404), or not ours to edit (a 403 that isn't a rate limit): post
        // a new one, and the caller stores the new ID.
        const gone = isStatus(error, 404) || (isStatus(error, 403) && !rateLimited(error));
        if (!gone) throw error;
      }
    }
    const comment = await this.github.request<{ id: number }>(
      "POST",
      `${repoPath(pull)}/issues/${pull.pull}/comments`,
      { body },
    );
    return { id: comment.id, created: true };
  }

  async editMarkedComment(
    pull: PullRef,
    marker: string,
    body: string,
  ): Promise<"edited" | "unchanged" | "none"> {
    const tag = reviewMarkerComment(marker);
    const full = `${body}\n\n${tag}`;
    if (full.length > GITHUB_BODY_LIMIT) throw new Error("The comment is too long.");
    const comments = await this.github.list<ListedComment>(
      `${repoPath(pull)}/issues/${pull.pull}/comments`,
    );
    const found = comments.find(
      (candidate) => this.ours(candidate) && candidate.body?.includes(tag) === true,
    );
    if (found === undefined) return "none";
    if (found.body === full) return "unchanged";
    await this.github.request("PATCH", `${repoPath(pull)}/issues/comments/${found.id}`, {
      body: full,
    });
    return "edited";
  }

  labels(pull: PullRef): LabelClient {
    return new GitHubLabelClient(this.github, pull);
  }
}
