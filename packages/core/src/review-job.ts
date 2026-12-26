import { createHash } from "node:crypto";
import { isAutoReviewBot } from "@lgtmoose/config";
import { isBotUser } from "./contributors.js";

/**
 * Turns a verified GitHub webhook delivery into the small job the dispatcher consumes. Pure: the
 * gateway does the I/O (signature, queue), this decides what the delivery means.
 *
 * Payloads are typed `unknown` on purpose. They arrive as JSON from the network, so every field
 * is checked before use rather than trusted to match a TypeScript type.
 */

export const PULL_REQUEST_JOB_KINDS = [
  "pr_opened",
  "pr_updated",
  "pr_ready",
  "pr_closed",
  "pr_labeled",
  "pr_checks",
  "comment",
  "review",
  "review_comment",
  "thread_resolved",
  "thread_unresolved",
] as const;

/**
 * A commit status, and a check someone asked to run again, name a commit, not a pull request, so
 * they aren't among the kinds above.
 */
export const REVIEW_JOB_KINDS = [
  ...PULL_REQUEST_JOB_KINDS,
  "commit_status",
  "check_rerun",
] as const;

export type PullRequestJobKind = (typeof PULL_REQUEST_JOB_KINDS)[number];

export type ReviewJobKind = (typeof REVIEW_JOB_KINDS)[number];

/**
 * Why a run was asked for rather than started by a push: a person's `review` or `full review`
 * command (the latest commit, or the whole PR again), or `replies`, which the conversation
 * handler queues when a person replies on one of our findings' threads, so the reply judge
 * runs without waiting for a push, or `explain`, which it queues when a person asks
 * `@lgtmoose explain` on a finding, so the explainer answers with a model, or `verify_plan`,
 * which it queues for `@lgtmoose verify-plan` (NIC-1284), so a run that reviews no code posts
 * the head's verification plan, making it first if there's none.
 */
export const REVIEW_REQUESTS = [
  "review",
  "full_review",
  "replies",
  "explain",
  "verify_plan",
] as const;

export type ReviewRequest = (typeof REVIEW_REQUESTS)[number];

/**
 * One unit of work for the dispatcher. Only what it needs to find the PR and decide what to do;
 * it fetches anything else from GitHub itself, so a stale or oversized payload never travels.
 */
export interface ReviewJob {
  kind: PullRequestJobKind;
  /**
   * X-GitHub-Delivery. The queue dedupes on it for five minutes; after that the dispatcher's
   * execution names (per head, plus this ID for a retry) catch redeliveries.
   */
  deliveryId: string;
  installationId: number;
  /** "owner/name", as GitHub spells it. */
  repo: string;
  /** GitHub's ID of the repository, which a rename keeps. */
  githubRepoId?: number;
  prNumber: number;
  /** The PR head at the time of the event, when the payload carries the PR. */
  headSha?: string;
  /** Login of the user who caused the event. */
  actor: string;
  /** The issue comment or review comment that triggered the job. */
  commentId?: number;
  /** The submitted review that triggered the job. */
  reviewId?: number;
  /** GraphQL node ID of a resolved or unresolved review thread (threads have no REST id). */
  threadNodeId?: string;
  /** For `pr_labeled`: the label that was added. Whether it starts a review is the repo's call. */
  label?: string;
  /**
   * The actor is a bot. Bots' events are ignored, except a label added or a comment that may
   * ask for a review, which a repo may trust from the bots it lists (`review.trusted_bots`,
   * NIC-1077): whoever acts on the job checks that list. And except a PR opened, marked ready or
   * pushed to by a bot in the deployment's `autoReviewBots` (NIC-2117), checked before the job is
   * queued. Nothing else a bot does counts.
   */
  botActor?: true;
  /**
   * Set when a person asked for this review with an `@lgtmoose review` or `full review`
   * command, never by the gateway. A requested review isn't debounced and runs on a paused PR;
   * a full one also leaves earlier reviews out, so the whole PR is reviewed again. `replies`
   * is queued for replies waiting for the reply judge, and doesn't run on a paused PR.
   */
  requested?: ReviewRequest;
  /**
   * Set with `requested: "full_review"` when nobody asked for that (NIC-2568): the head's review
   * was incomplete, and a `review` or "Re-run" finishes it. The prepare step then reads only the
   * files that review missed, when it can tell that the rest still counts, and everything
   * otherwise. So whatever drops this flag only makes the run read more.
   */
  restOnly?: true;
  /**
   * Set with `requested: "review"` when the head was reviewed already and the PR has fix claims
   * no recheck has checked at it (NIC-1206): the run rechecks only the claimed findings, with no
   * review batches, and posts the outcome. A run of its own, like a full review.
   */
  claimsOnly?: true;
  /**
   * Set with `claimsOnly` by a verify run's finish step (NIC-1396): a verify run with
   * `verify.blocking`, or one that closed a blocking verify finding (NIC-1616) or raised it again as
   * should-fix (NIC-2105), completed for this head, which was reviewed, so its decision is made again
   * with the PR's open blocking verify findings. Only for this head: on any other, nothing runs.
   * It carries no command: it isn't anyone asking for a review. The dispatcher also sets it for a
   * PR marked ready whose head was reviewed already (NIC-2113), which may have been as a draft.
   */
  verifySettled?: true;
  /**
   * Set with `claimsOnly` by `@lgtmoose override` (NIC-2196): the reviewed head's decision is made
   * again with the override. It carries no command: it isn't anyone asking for a review, so a push
   * that stops it doesn't review for it. Only for this head: on any other, nothing runs. A
   * `review` that only decides again doesn't set it.
   */
  overrideDecision?: true;
  /**
   * Queued by the reconciler for a run the access gate turned away (`credentials_required`)
   * once the author stored a credential. That run had already passed its trigger, so this one
   * isn't gated again by `review.trigger`, `on_push` or `auto_pause_after`. It carries that run's
   * `requested` (`review` or `full_review`) and, for a label, its kind, so it behaves as the
   * original job: without them it's not a requested review, and doesn't lift the PR's caps or
   * restart the automatic-review count.
   */
  credentialsAdded?: true;
  /**
   * Queued by the reconciler for a large PR whose approval waits only for a full review of its
   * head (NIC-1659, the approval gate of NIC-1643). The run is planned as a full review, as
   * `requested: "full_review"` is, and started even though the head was reviewed. Nothing else of
   * a requested review: it carries no `requested`, so it lifts no spend cap, waits for CI like a
   * push (the wait keeps `fullForApproval`, so the run once CI passes is this full review,
   * NIC-1684), doesn't start the automatic-review count over (a full review isn't counted), doesn't
   * run on a paused PR, isn't carried by a later push as a command, and reads no one's access. Its
   * trigger gate lets it through as it does `credentialsAdded`: the run it follows passed it.
   */
  fullForApproval?: true;
  /**
   * The PR's base branch changed (NIC-2363): its diff may have too, at the same head. The prepare
   * step compares the two: the same diff costs no review, another is reviewed as a push's is, also
   * when the head was reviewed.
   */
  baseChanged?: true;
  /**
   * Queued by the reconciler for a run the access gate turned away under `review.trigger: label`
   * whose label has since come off: its trigger gate always turns it away as waiting for the
   * label, whatever the labels are by then, so its check run says so in place of the one asking
   * for credentials. A label added again starts a review of its own, gated as any.
   */
  labelGone?: true;
  /**
   * Set by the dispatcher on a `labelGone` job it starts on a paused PR (`@lgtmoose pause`): if
   * the repo's trigger has since changed, so the job is gated as the push it stands for, the
   * pause still holds. The prepare step reads the pause again and sets or clears it to match.
   */
  pausedPr?: true;
  /**
   * Multi-tenant Cloud mode: optional tenant UUID resolved by the dispatcher / control layer.
   * Left out in self-hosted deployments.
   */
  tenantId?: string;
  /** ISO 8601 time the gateway received the delivery. */
  receivedAt: string;
  /**
   * The PR's `updated_at` from the payload: when GitHub says the event happened, in whole
   * seconds. Deliveries can arrive out of order, so the dispatcher orders a PR's jobs by this.
   */
  eventAt?: string;
}

/**
 * A commit status changed (`status`). Statuses name a commit, not a pull request, so this is
 * grouped by repository and SHA. The dispatcher finds the pull requests waiting on that SHA.
 */
export interface CommitStatusJob {
  kind: "commit_status";
  deliveryId: string;
  installationId: number;
  tenantId?: string;
  /** "owner/name", as GitHub spells it. */
  repo: string;
  /** GitHub's ID of the repository, which a rename keeps. */
  githubRepoId?: number;
  sha: string;
  receivedAt: string;
}

/**
 * Someone pressed "Re-run" on GitHub (NIC-2114): `rerequested` on a check run or a check suite.
 * Like a status it names a commit, and its `pull_requests` is empty for a fork's PR. The
 * conversation handler finds the commit's pull requests, checks that the check is LGTMoose's, and
 * runs the review command for whoever pressed it.
 */
export interface CheckRerunJob {
  kind: "check_rerun";
  deliveryId: string;
  installationId: number;
  tenantId?: string;
  /** "owner/name", as GitHub spells it. */
  repo: string;
  /** GitHub's ID of the repository, which a rename keeps. */
  githubRepoId?: number;
  sha: string;
  /** Which check or suite was asked for: exactly one is set. */
  checkRunId?: number;
  checkSuiteId?: number;
  /** Login of who pressed it. */
  actor: string;
  botActor?: true;
  receivedAt: string;
}

export interface Ignored {
  ignored: string;
}

export interface ToReviewJobOptions {
  deliveryId: string;
  /** GitHub orgs or users whose repositories may be reviewed. Compared case-insensitively. */
  allowedOrgs: readonly string[];
  /**
   * Multi-tenant Cloud mode: bypasses the static `allowedOrgs` allowlist at webhook ingestion so
   * any verified installation can reach the dispatcher for active-tenant database gating.
   */
  cloudInstallations?: boolean;
  /** The deploy config's `autoReviewBots`: bots whose opened, ready and pushed PRs count. */
  autoReviewBots?: readonly string[];
  receivedAt: Date;
}

/** A PR carrying this label is never reviewed. */
export const SKIP_LABEL = "skip-lgtmoose";

/** Which actions of which events become jobs, and as what kind. */
const KINDS: Record<string, Record<string, PullRequestJobKind>> = {
  pull_request: {
    opened: "pr_opened",
    // A reopened PR may have moved on since it closed; treat it as new.
    reopened: "pr_opened",
    synchronize: "pr_updated",
    // Only a changed base counts, not a title or body (`baseChanged`).
    edited: "pr_updated",
    ready_for_review: "pr_ready",
    // A label may be the repo's review trigger (`review.trigger: label`).
    labeled: "pr_labeled",
    // Closed PRs become jobs so the dispatcher can cancel runs and clean up.
    closed: "pr_closed",
  },
  issue_comment: { created: "comment" },
  pull_request_review: { submitted: "review" },
  pull_request_review_comment: { created: "review_comment" },
  pull_request_review_thread: { resolved: "thread_resolved", unresolved: "thread_unresolved" },
  // A check suite finishing may be what a PR's review waits for (`review.wait_for_checks`).
  // One suite is one event per workflow. The dispatcher drops it unless the PR waits on that
  // head. `check_run` is not here: a suite already covers its jobs, and a delivered run is
  // ignored below so an App that still subscribes does not enqueue one per job.
  check_suite: { completed: "pr_checks" },
};

function isPullRequestJobKind(value: unknown): value is PullRequestJobKind {
  return typeof value === "string" && (PULL_REQUEST_JOB_KINDS as readonly string[]).includes(value);
}

export function isReviewJobKind(value: unknown): value is ReviewJobKind {
  return typeof value === "string" && (REVIEW_JOB_KINDS as readonly string[]).includes(value);
}

/**
 * The events a draft still gets (NIC-2113): what people say on it, so commands and replies are
 * answered. Everything else on a draft starts nothing. A finished check suite names no draft
 * state, so the prepare step reads it (`triggered`).
 */
const ON_DRAFTS: ReadonlySet<PullRequestJobKind> = new Set(["comment", "review", "review_comment"]);

/** FIFO message group: jobs for one PR are handled in order, different PRs in parallel. */
export function reviewJobGroupId(job: Pick<ReviewJob, "repo" | "prNumber">): string {
  return `${job.repo}#${job.prNumber}`;
}

/**
 * FIFO message group for a commit status or a check's re-run: one SHA, not a pull request. Several
 * PRs can be at that SHA; one job covers each of them.
 */
export function commitStatusGroupId(repo: string, sha: string): string {
  return `${repo}#${sha}`;
}

/** SQS caps group and deduplication IDs at 128 characters from this set. */
const FIFO_ID = /^[\w!"#$%&'()*+,\-./:;<=>?@[\\\]^`{|}~]{1,128}$/;

/**
 * A group or deduplication ID SQS accepts. Real values fit (`owner/repo#123`, a delivery GUID),
 * but an owner and repo name can together pass 128 characters, so anything that doesn't fit is
 * hashed. Every sender to a FIFO queue uses this, so they shorten a long ID the same way. Hashing
 * is deterministic, so ordering per PR and dedupe per delivery still hold.
 */
export function fifoId(id: string): string {
  return FIFO_ID.test(id) ? id : `sha256-${createHash("sha256").update(id).digest("hex")}`;
}

type Json = Record<string, unknown>;

function record(value: unknown): Json | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Json)
    : undefined;
}

function str(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/** A timestamp from the payload as ISO 8601, or undefined when it isn't one. */
function isoTime(value: unknown): string | undefined {
  const text = str(value);
  const time = text === undefined ? Number.NaN : Date.parse(text);
  return Number.isNaN(time) ? undefined : new Date(time).toISOString();
}

function positiveInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function labelNames(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((label) => {
    const name = str(record(label)?.name);
    return name === undefined ? [] : [name];
  });
}

/**
 * Bots include our own App, so this also stops LGTMoose reacting to its own comments and
 * reviews. GitHub sets `type: "Bot"` for Apps, `[bot]` suffixes, and known automation logins.
 */
function isBot(sender: Json): boolean {
  return isBotUser({ login: str(sender.login) ?? "", type: str(sender.type) });
}

/**
 * A bot's comment that may be a trusted agent's `@lgtmoose review` (NIC-1077): a line that starts
 * with an `@`-mention followed by `review`. Other bot comments are ignored here, so CI bots'
 * chatter never reaches the queue. The conversation handler checks the repo's trusted bots.
 */
const BOT_REVIEW_REQUEST = /^[ \t]*@[A-Za-z0-9-]+[ \t]+review\b/im;

/** Whether the event is an edit of a PR that changed its base (NIC-2363). */
function changedBase(payload: Json): boolean {
  return payload.action === "edited" && record(record(payload.changes)?.base) !== undefined;
}

/** Whether a bot's event may be a trusted agent's review trigger (see `ReviewJob.botActor`). */
function botTrigger(kind: PullRequestJobKind, payload: Json): boolean {
  // A changed base is a fact about the PR, like CI: GitHub or a merge bot may retarget it.
  if (changedBase(payload)) return true;
  // CI runs as a bot: a check finishing is a fact about the head, nobody asking for anything.
  if (kind === "pr_labeled" || kind === "pr_checks") return true;
  if (kind !== "comment") return false;
  return BOT_REVIEW_REQUEST.test(str(record(payload.comment)?.body) ?? "");
}

/** What a bot in `autoReviewBots` starts a review with (NIC-2117), as a person does. */
const AUTO_REVIEW_KINDS: ReadonlySet<PullRequestJobKind> = new Set([
  "pr_opened",
  "pr_updated",
  "pr_ready",
]);

/**
 * Whether a bot's event starts an automatic review: GitHub says the sender is a bot, and the
 * deployment lists its login. Only the sender counts, not who opened the PR, as for a person.
 */
function autoReviewed(
  kind: PullRequestJobKind,
  sender: Json,
  bots: readonly string[] | undefined,
): boolean {
  return (
    AUTO_REVIEW_KINDS.has(kind) &&
    sender.type === "Bot" &&
    isAutoReviewBot(bots, str(sender.login) ?? "")
  );
}

/**
 * The PR a finished check suite is about: the first of its `pull_requests` whose head is the
 * commit it checked. GitHub leaves the list empty for a fork's PR; the reconciler catches
 * those. Shaped like a PR payload (its number and head), the rest left out.
 */
function checkedPullRequest(payload: Json): Json | undefined {
  const check = record(payload.check_suite);
  if (check === undefined) return undefined;
  const sha = str(check.head_sha);
  if (sha === undefined) return undefined;
  const pulls = Array.isArray(check.pull_requests) ? check.pull_requests : [];
  for (const candidate of pulls) {
    const pull = record(candidate);
    if (pull !== undefined && str(record(pull.head)?.sha) === sha) {
      const at = isoTime(check.completed_at) ?? isoTime(check.updated_at);
      return {
        number: pull.number,
        head: { sha },
        ...(at === undefined ? {} : { updated_at: at }),
      };
    }
  }
  return undefined;
}

/** The PR the event is about. issue_comment carries it as an issue with a `pull_request` key. */
function pullRequestOf(event: string, payload: Json): Json | undefined {
  if (event === "check_suite") return checkedPullRequest(payload);
  if (event !== "issue_comment") return record(payload.pull_request);
  const issue = record(payload.issue);
  return issue !== undefined && record(issue.pull_request) !== undefined ? issue : undefined;
}

/** The comment, review or thread that triggered the job, under the field the dispatcher reads. */
function trigger(
  kind: PullRequestJobKind,
  payload: Json,
): Pick<ReviewJob, "commentId" | "reviewId" | "threadNodeId"> {
  switch (kind) {
    case "comment":
    case "review_comment": {
      const id = positiveInt(record(payload.comment)?.id);
      return id === undefined ? {} : { commentId: id };
    }
    case "review": {
      const id = positiveInt(record(payload.review)?.id);
      return id === undefined ? {} : { reviewId: id };
    }
    case "thread_resolved":
    case "thread_unresolved": {
      // The thread's first comment is the one a finding records (`github_comment_id`), so the
      // dispatcher can follow the thread without asking GitHub.
      const thread = record(payload.thread);
      const id = str(thread?.node_id);
      const first = Array.isArray(thread?.comments) ? record(thread.comments[0]) : undefined;
      const commentId = positiveInt(first?.id);
      return {
        ...(id === undefined ? {} : { threadNodeId: id }),
        ...(commentId === undefined ? {} : { commentId }),
      };
    }
    default:
      return {};
  }
}

/**
 * Maps a delivery to a job, or says why it's ignored. The reason goes back to GitHub in the
 * response body, so it shows on the App's "Recent Deliveries" page when someone asks why a PR
 * wasn't reviewed.
 *
 * Closing is exempt from the draft, bot and skip-label rules: a merge bot closing a PR, or a PR
 * labelled after it was reviewed, still needs its runs cancelled and its state cleaned up.
 */
export function toReviewJob(
  event: string,
  payload: unknown,
  options: ToReviewJobOptions,
): ReviewJob | Ignored {
  const body = record(payload);
  if (body === undefined) return { ignored: "payload is not an object" };

  // A check run is one event per job. The check suite already wakes a wait, so a run is never
  // a job, including for an App that still subscribes to it.
  if (event === "check_run") return { ignored: "check runs are covered by the check suite" };

  const action = str(body.action);
  // Own-property lookups only: `event` comes from a header and `action` from the payload, and
  // plain indexing would resolve names like "constructor" or "__proto__" to inherited values.
  const kinds = Object.hasOwn(KINDS, event) ? KINDS[event] : undefined;
  if (kinds === undefined) return { ignored: `unsupported event: ${event}` };
  const kind = action !== undefined && Object.hasOwn(kinds, action) ? kinds[action] : undefined;
  if (!isPullRequestJobKind(kind)) {
    return { ignored: `unsupported action: ${event}.${action ?? "none"}` };
  }

  const baseChanged = changedBase(body);
  if (action === "edited" && !baseChanged) return { ignored: "edited without a new base" };

  const pr = pullRequestOf(event, body);
  if (pr === undefined) return { ignored: "not a pull request" };
  if (baseChanged && pr.state === "closed") return { ignored: "closed pull request" };

  const repository = record(body.repository);
  const repo = str(repository?.full_name);
  const githubRepoId = positiveInt(repository?.id);
  const owner = str(record(repository?.owner)?.login);
  const installationId = positiveInt(record(body.installation)?.id);
  const prNumber = positiveInt(pr.number);
  const sender = record(body.sender);
  const actor = str(sender?.login);
  if (
    repo === undefined ||
    owner === undefined ||
    installationId === undefined ||
    prNumber === undefined ||
    sender === undefined ||
    actor === undefined
  ) {
    return { ignored: "payload is missing the repository, installation, PR or sender" };
  }

  if (options.cloudInstallations !== true) {
    const allowed = options.allowedOrgs.some((org) => org.toLowerCase() === owner.toLowerCase());
    if (!allowed) return { ignored: `owner not allowed: ${owner}` };
  }

  const bot = isBot(sender);
  if (kind !== "pr_closed") {
    if (bot && !botTrigger(kind, body) && !autoReviewed(kind, sender, options.autoReviewBots)) {
      return { ignored: `bot sender: ${actor}` };
    }
    // ready_for_review arrives with draft already false, so it passes this check by itself.
    if (pr.draft === true && !ON_DRAFTS.has(kind)) return { ignored: "draft pull request" };
    if (labelNames(pr.labels).includes(SKIP_LABEL)) return { ignored: `labelled ${SKIP_LABEL}` };
  }

  // A submitted review matters only for the `@lgtmoose` commands in its body: an approval or
  // a "changes requested" with no text has nothing to read.
  if (kind === "review" && (str(record(body.review)?.body)?.trim() ?? "") === "") {
    return { ignored: "review has no body" };
  }

  const label = kind === "pr_labeled" ? str(record(body.label)?.name) : undefined;
  if (kind === "pr_labeled" && label === undefined) return { ignored: "labeled without a label" };

  const headSha = str(record(pr.head)?.sha);
  const eventAt = isoTime(pr.updated_at);
  return {
    kind,
    deliveryId: options.deliveryId,
    installationId,
    repo,
    ...(githubRepoId === undefined ? {} : { githubRepoId }),
    prNumber,
    ...(headSha === undefined ? {} : { headSha }),
    actor,
    ...trigger(kind, body),
    ...(label === undefined ? {} : { label }),
    ...(baseChanged ? { baseChanged: true as const } : {}),
    ...(bot && kind !== "pr_closed" && kind !== "pr_checks" ? { botActor: true as const } : {}),
    receivedAt: options.receivedAt.toISOString(),
    ...(eventAt === undefined ? {} : { eventAt }),
  };
}

/** A Git SHA, the 40-hex form or the 64-hex SHA-256 form GitHub also sends. */
const COMMIT_SHA = /^[0-9a-f]{40}([0-9a-f]{24})?$/;

/**
 * A verified `status` delivery: the repository, the commit and the installation. Statuses never
 * name a pull request. Every state is a job (`pending` included); the dispatcher drops it unless
 * some pull request waits on that commit. A status on a fork's repository is not the commit the
 * base repository waits on, so it stays the reconciler's.
 */
export function toCommitStatus(
  payload: unknown,
  options: ToReviewJobOptions,
): CommitStatusJob | Ignored {
  const body = record(payload);
  if (body === undefined) return { ignored: "payload is not an object" };

  const repository = record(body.repository);
  const repo = str(repository?.full_name);
  const githubRepoId = positiveInt(repository?.id);
  const owner = str(record(repository?.owner)?.login);
  const installationId = positiveInt(record(body.installation)?.id);
  const sha = str(body.sha)?.toLowerCase();
  if (
    repo === undefined ||
    owner === undefined ||
    installationId === undefined ||
    sha === undefined
  ) {
    return { ignored: "payload is missing the repository, installation or SHA" };
  }
  if (!COMMIT_SHA.test(sha)) return { ignored: "status SHA is not a commit" };

  if (options.cloudInstallations !== true) {
    const allowed = options.allowedOrgs.some((org) => org.toLowerCase() === owner.toLowerCase());
    if (!allowed) return { ignored: `owner not allowed: ${owner}` };
  }

  return {
    kind: "commit_status",
    deliveryId: options.deliveryId,
    installationId,
    repo,
    ...(githubRepoId === undefined ? {} : { githubRepoId }),
    sha,
    receivedAt: options.receivedAt.toISOString(),
  };
}

/**
 * Whether a delivery is a "Re-run" (NIC-2114). GitHub sends `rerequested` only to the App whose
 * check or suite it is.
 */
export function isCheckRerun(event: string, payload: unknown): boolean {
  return (
    (event === "check_run" || event === "check_suite") && record(payload)?.action === "rerequested"
  );
}

/** A verified `check_run` or `check_suite` delivery with the action `rerequested`. */
export function toCheckRerun(
  event: string,
  payload: unknown,
  options: ToReviewJobOptions,
): CheckRerunJob | Ignored {
  const body = record(payload);
  const check = record(body?.[event]);
  const repository = record(body?.repository);
  const repo = str(repository?.full_name);
  const githubRepoId = positiveInt(repository?.id);
  const owner = str(record(repository?.owner)?.login);
  const installationId = positiveInt(record(body?.installation)?.id);
  const sha = str(check?.head_sha)?.toLowerCase();
  const id = positiveInt(check?.id);
  const sender = record(body?.sender);
  const actor = str(sender?.login);
  if (
    repo === undefined ||
    owner === undefined ||
    installationId === undefined ||
    sha === undefined ||
    id === undefined ||
    sender === undefined ||
    actor === undefined
  ) {
    return { ignored: "payload is missing the repository, installation, check or sender" };
  }
  if (!COMMIT_SHA.test(sha)) return { ignored: "check SHA is not a commit" };
  if (options.cloudInstallations !== true) {
    const allowed = options.allowedOrgs.some((org) => org.toLowerCase() === owner.toLowerCase());
    if (!allowed) return { ignored: `owner not allowed: ${owner}` };
  }
  return {
    kind: "check_rerun",
    deliveryId: options.deliveryId,
    installationId,
    repo,
    ...(githubRepoId === undefined ? {} : { githubRepoId }),
    sha,
    ...(event === "check_run" ? { checkRunId: id } : { checkSuiteId: id }),
    actor,
    ...(isBot(sender) ? { botActor: true as const } : {}),
    receivedAt: options.receivedAt.toISOString(),
  };
}

export const INSTALLATION_LIFECYCLE_KINDS = ["installation", "installation_repositories"] as const;

export type InstallationLifecycleKind = (typeof INSTALLATION_LIFECYCLE_KINDS)[number];

export const INSTALLATION_ACTIONS = ["created", "deleted", "suspend", "unsuspend"] as const;
export const INSTALLATION_REPOSITORY_ACTIONS = ["added", "removed"] as const;
export const ALL_INSTALLATION_ACTIONS = [
  ...INSTALLATION_ACTIONS,
  ...INSTALLATION_REPOSITORY_ACTIONS,
] as const;

export type InstallationAction = (typeof ALL_INSTALLATION_ACTIONS)[number];

export interface InstallationRepositoryRef {
  id?: number;
  fullName: string;
  private?: boolean;
}

/**
 * A GitHub App installation or repository-selection lifecycle delivery (`installation` or
 * `installation_repositories`), queued for tenant provisioning and repository sync (NIC-1548).
 */
export interface InstallationLifecycleJob {
  kind: InstallationLifecycleKind;
  action: InstallationAction;
  deliveryId: string;
  installationId: number;
  accountId?: number;
  login: string;
  accountType: string;
  repositorySelection?: "all" | "selected";
  repositoriesAdded?: InstallationRepositoryRef[];
  repositoriesRemoved?: InstallationRepositoryRef[];
  receivedAt: string;
  eventAt?: string;
}

export interface ToInstallationJobOptions {
  deliveryId: string;
  receivedAt: Date;
  /**
   * GitHub orgs or users allowed to provision tenants. When `cloudInstallations` is true (or
   * `allowedOrgs` is omitted/empty), installations for any GitHub account are accepted so new
   * Cloud tenants can onboard.
   */
  allowedOrgs?: readonly string[];
  cloudInstallations?: boolean;
}

/** FIFO message group for installation lifecycle jobs: serializes events per installation. */
export function installationGroupId(installationId: number): string {
  return `installation#${installationId}`;
}

export function isInstallationLifecycleJob(job: { kind: string }): job is InstallationLifecycleJob {
  return job.kind === "installation" || job.kind === "installation_repositories";
}

const REPO_FULL_NAME = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

function parseInstallationRepos(value: unknown): InstallationRepositoryRef[] {
  if (!Array.isArray(value)) return [];
  const out: InstallationRepositoryRef[] = [];
  for (const entry of value) {
    const item = record(entry);
    const fullName = str(item?.full_name);
    if (fullName === undefined || !REPO_FULL_NAME.test(fullName)) continue;
    const id = positiveInt(item?.id);
    const isPrivate = typeof item?.private === "boolean" ? item.private : undefined;
    out.push({
      ...(id === undefined ? {} : { id }),
      fullName,
      ...(isPrivate === undefined ? {} : { private: isPrivate }),
    });
  }
  return out;
}

function installationActionOf(
  event: string,
  action: string | undefined,
): InstallationAction | undefined {
  if (action === undefined) return undefined;
  if (event === "installation" && (INSTALLATION_ACTIONS as readonly string[]).includes(action)) {
    return action as InstallationAction;
  }
  if (
    event === "installation_repositories" &&
    (INSTALLATION_REPOSITORY_ACTIONS as readonly string[]).includes(action)
  ) {
    return action as InstallationAction;
  }
  return undefined;
}

/**
 * Maps a verified GitHub `installation` or `installation_repositories` webhook delivery into a
 * normalized `InstallationLifecycleJob`, or returns `{ ignored }` when unsupported or missing
 * required account/installation metadata.
 */
export function toInstallationJob(
  event: string,
  payload: unknown,
  options: ToInstallationJobOptions,
): InstallationLifecycleJob | Ignored {
  const body = record(payload);
  if (body === undefined) return { ignored: "payload is not an object" };
  if (event !== "installation" && event !== "installation_repositories") {
    return { ignored: `unsupported event: ${event}` };
  }
  const rawAction = str(body.action);
  const action = installationActionOf(event, rawAction);
  if (action === undefined) {
    return { ignored: `unsupported action: ${event}.${rawAction ?? "none"}` };
  }

  const installation = record(body.installation);
  const installationId = positiveInt(installation?.id);
  const account = record(installation?.account);
  const login = str(account?.login);
  const accountType = str(account?.type);
  if (installationId === undefined || login === undefined || accountType === undefined) {
    return { ignored: "payload is missing the installation or account" };
  }

  const enforceAllowedOrgs =
    options.cloudInstallations !== true &&
    options.allowedOrgs !== undefined &&
    options.allowedOrgs.length > 0;
  if (
    enforceAllowedOrgs &&
    !(options.allowedOrgs ?? []).some((org) => org.toLowerCase() === login.toLowerCase())
  ) {
    return { ignored: `owner not allowed: ${login}` };
  }

  const accountId = positiveInt(account?.id);
  const rawSelection = str(body.repository_selection) ?? str(installation?.repository_selection);
  const repositorySelection =
    rawSelection === "all" || rawSelection === "selected" ? rawSelection : undefined;

  let added: InstallationRepositoryRef[] = [];
  let removed: InstallationRepositoryRef[] = [];
  if (event === "installation" && action === "created") {
    added = parseInstallationRepos(body.repositories);
  } else if (event === "installation_repositories") {
    added = parseInstallationRepos(body.repositories_added);
    removed = parseInstallationRepos(body.repositories_removed);
  }

  const eventAt = isoTime(installation?.updated_at) ?? isoTime(installation?.created_at);
  return {
    kind: event,
    action,
    deliveryId: options.deliveryId,
    installationId,
    ...(accountId === undefined ? {} : { accountId }),
    login,
    accountType,
    ...(repositorySelection === undefined ? {} : { repositorySelection }),
    ...(added.length === 0 ? {} : { repositoriesAdded: added }),
    ...(removed.length === 0 ? {} : { repositoriesRemoved: removed }),
    receivedAt: options.receivedAt.toISOString(),
    ...(eventAt === undefined ? {} : { eventAt }),
  };
}
