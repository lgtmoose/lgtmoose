import { createHash } from "node:crypto";
import { isAutoReviewBot, type FullBeforeApproval, type RepoConfig } from "@lgtmoose/config";
import { SKIP_LABEL, reviewJobGroupId, type ReviewJob } from "@lgtmoose/core";
import type { AuthorCredentialLookup } from "./author-credentials.js";
import { startBootstraps, type BootstrapStarter } from "./bootstrap-start.js";
import { largeLinesOf } from "./large-pr.js";
import type { ListedRepository } from "./tenant-repositories.js";
import { settingsForTarget } from "./trigger.js";

/**
 * The reconciler: a scheduled check that compares each installation's open PRs with what the
 * database recorded, and puts right what a missed webhook or a lost write left behind. It makes
 * no model calls itself: a PR that needs a review is put on the job queue, as the gateway would
 * have, and the dispatcher decides from there.
 *
 * For each open PR LGTMoose would review (not a draft, not labelled `skip-lgtmoose`, not opened
 * by a bot unless `autoReviewBots` lists it, its owner allowed):
 *
 * - Not recorded, or its head is one no run has started for: a review job is queued (a missed
 *   push), but only for a PR updated within the lookback window (`lookbackMs`). An older one
 *   counts as `skippedStale`: a missed webhook is recent, and a first run after a deploy (or a
 *   newly added repository) mustn't review every old open PR. That also stops a PR the
 *   dispatcher drops without recording from being queued forever. The dispatcher dedupes a
 *   queued job against an execution already running for that head.
 * - Its head has a posted run, but the PR's record is another head's (a force-push back to a
 *   reviewed commit, which the dispatcher treats as a duplicate): the PR's record and status
 *   label are put back to that run's.
 * - Its head is the one last reviewed: a status label that drifted (removed, or another status
 *   label added) is synced back to the recorded one.
 * - A run started for its head but none posted (running, or failed): counted, nothing queued. A
 *   failed review isn't retried every interval; the next push or a reopen retries it.
 * - Its head's newest run was turned away because its author had no personal credential stored
 *   (`credentials_required`, the access gate), and they have one now: a review job is queued
 *   for it, as a push, once per turned-away run. Each author is looked up once, by describing
 *   their secrets, never reading them, and at most `MAX_CREDENTIAL_LOOKUPS` per reconcile,
 *   starting from a random author each time, so none waits behind the same first ones forever.
 * - Its head's newest run is a succeeded one whose only hold (`approve_disabled` aside) is
 *   `full_review_required` (a large PR whose head no full review has read, NIC-1643), with no
 *   first or full run at that head, of any status, and no execution recorded for the full review
 *   queued for that head before (NIC-1685): a full review of the head is queued
 *   (`fullForApproval`, NIC-1659), each sweep until the dispatcher records its execution, at
 *   most `MAX_FULL_REVIEWS_QUEUED` per reconcile, and only for a PR updated within the lookback
 *   window. Not on a paused PR. It
 *   isn't anyone asking: it lifts no spend cap and doesn't start the automatic-review count
 *   over. One turned away or failed isn't queued again for that head: a person comments
 *   `full review`.
 * - Its head was reviewed, and a full review of it waits for CI (NIC-1684): a check job is queued,
 *   as for a head not reviewed yet (`queueChecks`, NIC-1746).
 * - It isn't a draft, but its head's newest decision is held because it was one (`draft`, NIC-2113):
 *   it was marked ready as that decision was made, or the webhook was lost. A `pr_ready` job is
 *   queued, once an hour at most, and the dispatcher has the decision made again.
 *   The only one of these that a bot's PR gets when `autoReviewBots` doesn't list the bot: no webhook has it done when a bot marks it ready.
 * - It's a draft: only what someone asked for goes on (NIC-2113): a requested review waiting for
 *   CI, replies and missed comments.
 * - Human comments newer than the comments the PR's record has been through (`commentsThrough`)
 *   are queued as comment jobs, oldest first (`queueMissedComments`, NIC-2533). While none was
 *   handled, those are ones written since the PR was recorded and within the lookback window
 *   (`commentsSince`, NIC-2527).
 *
 * Of a repository someone turned off (`turnedOff`, NIC-2511) it only records which PRs are drafts,
 * skip-labelled or closed, since the dispatcher drops the webhooks that would say so. It queues
 * nothing there, writes no label and starts no bootstrap.
 *
 * In shadow mode labels are never written to GitHub, so they aren't checked either.
 */

/** An open PR, as GitHub lists it. */
export interface OpenPull {
  number: number;
  headSha: string;
  baseSha: string;
  baseRef: string;
  author: string;
  /** The author is a bot (an App, or a `[bot]` login). */
  authorIsBot: boolean;
  draft: boolean;
  labels: readonly string[];
  /** The PR's `updated_at`: the job's event time, which orders the PR's jobs. */
  updatedAt: string;
}

/** A person's comment on a PR that LGTMoose may have to act on. */
export interface HumanComment {
  id: number;
  kind: "comment" | "review_comment";
  author: string;
  /** When it was written, as GitHub says: in whole seconds. */
  createdAt: string;
}

/** GitHub for one installation, as the reconciler uses it. `repo` is "owner/name". */
export interface InstallationGitHub {
  /** The repositories the installation can see. */
  repositories(): Promise<ListedRepository[]>;
  openPulls(repo: string): Promise<OpenPull[]>;
  /** Whether the PR is open now, read on its own. A PR GitHub doesn't find counts as closed. */
  pullOpen(repo: string, number: number): Promise<boolean>;
  /**
   * The status labels of the repo config at `baseSha` (`.lgtmoose.yaml`, defaults without one),
   * as the post step reads them. Throws when the config can't be read or isn't valid.
   */
  statusLabels(repo: string, baseSha: string): Promise<readonly string[]>;
  /**
   * The `review` settings of the repo config at `baseSha`: whether a PR waits for a label.
   * Optional: without it, no missed label is looked for.
   */
  reviewSettings?(repo: string, baseSha: string): Promise<RepoConfig["review"]>;
  /**
   * The merge base of two commits (NIC-2363); undefined when GitHub no longer has one of them.
   * Optional: without it, no missed base change is looked for.
   */
  mergeBase?(repo: string, baseSha: string, headSha: string): Promise<string | undefined>;
  /**
   * The comments by people created after `since`, issue and review comments, oldest first. Only
   * those that may mention LGTMoose or reply in a review thread: it does nothing with the rest.
   */
  humanComments(repo: string, number: number, since: Date): Promise<HumanComment[]>;
  /** Sets `target` as the PR's one status label. */
  syncLabel(
    repo: string,
    number: number,
    target: string,
    statusLabels: readonly string[],
  ): Promise<{ ok: boolean; problem?: string }>;
}

export interface ReconcileGitHub {
  /** The App's installations, with the account each is on. */
  installations(): Promise<{ id: number; account: string }[]>;
  forInstallation(installationId: number): Promise<InstallationGitHub>;
}

/** A PR as the database recorded it (`pull_requests`). */
export interface RecordedPull {
  id: string;
  /** The head the newest run started for. */
  headSha: string;
  lastReviewedSha: string | undefined;
  statusLabel: string | undefined;
  /** When the newest comment handled was written; undefined while none was. */
  commentsThrough: Date | undefined;
  /** When the PR was first recorded. Without it, no comment is looked for until one was handled. */
  recordedAt?: Date;
  /**
   * The recorded review and label came from a live run, so they're GitHub's (NIC-1141). Left out
   * for a shadow run's, or when it isn't known.
   */
  reviewLive?: boolean;
  /** The last sweep saw it as a PR LGTMoose doesn't review (`outOfReview`), or closed. */
  outOfReview?: boolean;
}

/** A run that wrote a PR's state (it posted, or it was covered and wrote the PR's outputs). */
export interface PostedRun {
  runId: string;
  headSha: string;
  statusLabel: string | undefined;
  reviewEvent: string | undefined;
  reviewId: number | undefined;
  /** Its review's held sentence (NIC-1800); undefined with none, or when it wasn't kept. */
  reviewHeld?: string | undefined;
  /**
   * Whether that run was in shadow mode, so its review and label were never on GitHub
   * (NIC-1141). Undefined (a store that doesn't keep it) counts as shadow.
   */
  shadow?: boolean;
}

export interface ReconcileStore {
  /**
   * The repository's recorded PRs, by number. With `numbers`, only those PRs: the reconciler
   * reads just the ones GitHub lists as open, not every PR the repository ever had.
   */
  pullRequests(repo: string, numbers?: readonly number[]): Promise<Map<number, RecordedPull>>;
  /** The PR's newest run at `headSha` that wrote its state, if any. */
  postedRunAt(pullRequestId: string, headSha: string): Promise<PostedRun | undefined>;
  /**
   * Puts the PR's record back to `run`'s: its head, the head last reviewed, the label (when the
   * run recorded one) and the review. Only while the record is still for `recordedHead`, so a
   * run that started meanwhile isn't overwritten. Returns whether it was.
   */
  restore(pullRequestId: string, recordedHead: string, run: PostedRun): Promise<boolean>;
  /**
   * The PR's oldest reply still waiting for the reply judge, and how many runs failed to judge
   * it: a run for replies is queued for it (one for each attempt, so a failed one is retried).
   * An `explain` waiting (`kind`) asks for a run for explains instead. `capped` when a spend cap
   * turned away the PR's newest run, but for those that only decided again with nothing reserved
   * (NIC-2407): a run is then asked for once a UTC day (NIC-2389).
   */
  pendingReply?(
    pullRequestId: string,
  ): Promise<{ id: string; attempts: number; kind?: string; capped?: boolean } | undefined>;
  /**
   * The repository's PRs whose review waits for CI (NIC-1078), by number: the head, since when,
   * and what its check run last said. Optional: without it, no wait is checked again.
   */
  checksWaits?(repo: string): Promise<Map<number, ChecksWaitRow>>;
  /**
   * Of the repository's PRs `numbers`, those waiting on their author's personal credentials, by
   * number: the run turned away, its head, the author's user ID as recorded, and when. A PR's
   * review waits (`review`) when its newest run that decides it was turned away
   * (`credentials_required`); only its replies wait (`replies`) when its newest run is one for
   * replies or `explain` the gate turned away (`conversation_credentials`). A run the
   * reconciler queued a run for (`credentialsRequeued`) waits no more. Optional: without it,
   * none is queued again.
   */
  waitingOnCredentials?(
    repo: string,
    numbers: readonly number[],
  ): Promise<Map<number, CredentialsWaitRow>>;
  /**
   * Of the repository's PRs `numbers`, those whose newest run that decides their wait the access
   * gate turned away as a bot's or a fork's (`bot_or_fork`), by number: that run's head. The gate
   * skips such a head on purpose, so the reconciler counts it as handled. Optional: without it,
   * none is.
   */
  skippedHeads?(repo: string, numbers: readonly number[]): Promise<Map<number, string>>;
  /**
   * Of the repository's PRs `numbers`, those whose approval waits only for a full review of their
   * head (NIC-1659), by number: that head. A PR is one when its newest run, of any status, is a
   * succeeded one whose decision's holds are exactly `full_review_required` (`approve_disabled`
   * aside, which `gate.approve: false` adds to every decision), no run at that head is a first or
   * full review (of any status: one that failed or a spend cap stopped counts), the dispatcher
   * recorded no execution for the full review queued for that head (`fullForApprovalDeliveryId`,
   * whatever became of it: one turned away or failed before it planned still counts, NIC-1685),
   * and automatic reviews aren't paused on it. Optional: without it, none is queued.
   */
  heldForFullReview?(repo: string, numbers: readonly number[]): Promise<Map<number, string>>;
  /**
   * Of `numbers`, the PRs whose newest decision is held because they were drafts (NIC-2113), each
   * with the head it was made at. Optional: without it, none is decided again.
   */
  heldAsDraft?(repo: string, numbers: readonly number[]): Promise<Map<number, string>>;
  /**
   * The latest posted review at `headSha` and the PR's base then (NIC-2363), when that isn't
   * `baseSha` and no later run has the change in hand (`baseInHand`). Undefined also when the
   * review's base wasn't kept. Optional: without it, no missed base change is looked for.
   */
  baseBefore?(
    pullRequestId: string,
    headSha: string,
    baseSha: string,
  ): Promise<{ runId: string; baseSha: string } | undefined>;
  /**
   * Records that a run was queued for the turned-away run `runId` once its author stored a
   * credential: one per turned-away run, whatever becomes of it.
   */
  credentialsRequeued?(runId: string): Promise<void>;
  /**
   * Records whether an open PR is one LGTMoose doesn't review (`outOfReview`), for the dashboard's
   * Waiting on credentials list, which leaves those out as the reconciler does. Closed PRs are
   * recorded by `markClosedOutOfReview`.
   */
  markOutOfReview?(pullRequestId: string, outOfReview: boolean): Promise<void>;
  /**
   * Up to `limit` of the repository's PRs that aren't among `openNumbers` and aren't yet marked as
   * out of review, by number, the most recently updated first: the PRs that may have closed.
   * Optional, with `markClosedOutOfReview`: without both, closed PRs aren't recorded.
   */
  closedCandidates?(repo: string, openNumbers: readonly number[], limit: number): Promise<number[]>;
  /**
   * Records the repository's PRs as closed on GitHub (out of review), in one write, those not yet
   * marked: the PRs `numbers`, or every PR not among `except`. Returns how many it marked.
   */
  markClosedOutOfReview?(
    repo: string,
    which: { numbers: readonly number[] } | { except: readonly number[] },
  ): Promise<number>;
  /**
   * Clears the dispatcher's `closed_at` for those of `open` (the repository's PRs GitHub lists as
   * open) it still has as closed, and returns how many. Only a PR GitHub updated after that close
   * (`updatedAt`), so a close since the list was read stays, and only one not waiting for CI.
   * Optional: without it, a PR whose reopening started nothing stays recorded closed.
   */
  clearClosed?(
    repo: string,
    open: readonly Pick<OpenPull, "number" | "updatedAt">[],
  ): Promise<number>;
}

/** A PR turned away for its author's credentials (the access gate). */
export interface CredentialsWaitRow {
  runId: string;
  headSha: string;
  /** The author's numeric GitHub user ID; undefined for a PR recorded before it was kept. */
  authorId: number | undefined;
  since: Date;
  /** What waits: a review of the head, or only replies and explains (see `waitingOnCredentials`). */
  waitsFor: "review" | "replies";
  /** The turned-away run's job kind and request, when kept: the review is queued as that job. */
  kind?: string;
  requested?: string;
  /** Who the turned-away run's job came from, when kept: the review queued again is theirs. */
  actor?: string;
  /**
   * The head of the PR's newest run, when that's a later run that decides nothing for the wait
   * (one its trigger turned away, one for replies turned away, a superseded one): the wait
   * carries to that head, so the review queued once the author stores a credential is of it.
   */
  carriedTo?: string;
}

/** The head a PR's credentials wait is on: the turned-away run's, or where a trigger carried it. */
function waitHead(wait: CredentialsWaitRow): string {
  return wait.carriedTo ?? wait.headSha;
}

/**
 * The most PRs missing from a repository's open list that one reconcile reads on their own before
 * recording them closed, the most recently updated first. Past it, the rest are recorded unread.
 */
export const MAX_CLOSED_CHECKS = 20;

/** How many of those reads run at once. */
const CLOSED_CHECK_CONCURRENCY = 5;

/**
 * The most full reviews one reconcile queues for PRs the approval gate holds (NIC-1659), across
 * installations: a full review reads the whole PR. The rest are queued by the next reconciles.
 */
export const MAX_FULL_REVIEWS_QUEUED = 10;

/** The most missed comments one reconcile queues for a PR (`queueMissedComments`). */
export const MAX_COMMENTS_QUEUED = 20;

/** The most authors whose credentials one reconcile looks up, across installations. */
export const MAX_CREDENTIAL_LOOKUPS = 25;

/** A PR waiting for its CI (`pull_request_dispatches`). */
export interface ChecksWaitRow {
  headSha: string;
  since: Date;
  state: string | undefined;
  /** It holds a `review` or `full review` someone asked for: resumed on a draft too (NIC-2113). */
  asked?: boolean;
  /** It holds a full review or a base change's (`waitsOnReviewedHead`): for a reviewed head too (NIC-1746). */
  full?: boolean;
}

/** Where jobs go: the gateway's FIFO queue, one message group per PR. */
export interface ReconcileQueue {
  send(job: ReviewJob, options: { groupId: string; dedupeId: string }): Promise<void>;
}

export interface ReconcileDeps {
  github: ReconcileGitHub;
  store: ReconcileStore;
  queue: ReconcileQueue;
  /** GitHub orgs or users whose repositories may be reviewed (empty when `multiTenant`). */
  allowedOrgs: readonly string[];
  /** Multi-tenant Cloud mode (`MULTI_TENANT=true`): skips `allowedOrgs` allowlist filtering. */
  multiTenant?: boolean;
  /** Repositories (lower case) someone turned off: nothing is started there (NIC-2511). */
  turnedOff?: ReadonlySet<string>;
  /**
   * The deploy config's `autoReviewBots` (NIC-2117): PRs these bots opened are looked after as a
   * person's are. Any other bot's PR gets only `queueReadyDecisions`.
   */
  autoReviewBots?: readonly string[];
  /** Tenant ID attached to queued review/check/comment jobs in multi-tenant mode. */
  tenantId?: string;
  /** Labels are left alone in shadow mode: runs don't write them either. */
  shadow: boolean;
  /** Reviews are queued only for PRs updated this recently (milliseconds). */
  lookbackMs: number;
  /** The deployment's `fullBeforeApproval` (NIC-2610). Left out: always. */
  fullBeforeApproval?: FullBeforeApproval;
  /**
   * Queues nothing for a PR: neither a run nor a comment (NIC-1457). For when every run would fail
   * as it starts: a head whose run failed isn't queued again.
   */
  holdJobs?: boolean;
  log(message: string, fields?: Record<string, unknown>): void;
  now?: () => Date;
  /**
   * Bootstraps from review history (NIC-1080): requested ones are started on the repository's
   * installation, which the reconcile loop finds. Left out, none are started.
   */
  bootstraps?: BootstrapStarter;
  /**
   * The access gate: which personal providers a PR's author has stored (described, never read),
   * and the ids of the deployment's personal providers. Left out (no personal provider), no PR
   * turned away for its credentials is queued again.
   */
  credentials?: { lookup: AuthorCredentialLookup; personalIds: readonly string[] };
  /** In [0, 1): where this reconcile starts among the waiting authors. Defaults to Math.random. */
  random?: () => number;
}

/** What one reconcile found and did, reported as metrics. */
export interface ReconcileCounts {
  /** Open PRs LGTMoose reviews, across installations. */
  openPullRequests: number;
  /** Review jobs queued for heads no run had started for. */
  missedHeads: number;
  /**
   * Label jobs queued for PRs that carry their repo's review label (`review.trigger: label`)
   * while their head's run waited or failed: a missed `labeled` webhook (NIC-1077).
   */
  missedLabels: number;
  /** Comment jobs queued for human comments newer than the record. */
  missedComments: number;
  /**
   * Check jobs queued for PRs whose review waits for CI (NIC-1078): a missed check webhook (a
   * fork's PR gets none, nor does CI that only sets commit statuses), or a wait that timed out.
   */
  checksRechecked: number;
  /** Runs for replies queued: replies waiting for the reply judge that no run took. */
  pendingReplies: number;
  /**
   * Review jobs queued for PRs turned away for their author's credentials (the access gate),
   * whose author has stored one since.
   */
  credentialsAdded: number;
  /**
   * Runs for replies or explains queued for PRs whose only wait on their author's credentials was
   * those (no review waited), once the author stored one.
   */
  credentialsRepliesQueued: number;
  /**
   * Full reviews queued for PRs whose approval waits only for a full review of their head
   * (NIC-1659).
   */
  fullReviewsQueued: number;
  /**
   * Jobs queued for a missed base change (NIC-2363): a reviewed head whose diff changed with its
   * PR's base. Counted each sweep until a review of it posts or waits.
   */
  missedBases: number;
  /** Status labels synced back to the recorded one. */
  labelsResynced: number;
  /** PRs whose record was put back to their head's posted run. */
  statesResynced: number;
  /** PRs whose head has a run that hasn't posted (running or failed). */
  unreviewed: number;
  /** Unrecorded PRs and missed heads left alone: not updated within the lookback window. */
  skippedStale: number;
  /** Active learnings retired for going unused 90 days (`retireUnusedLearnings`). */
  learningsRetired: number;
  /** Our inline comments whose reactions were read into `feedback` (NIC-841). */
  feedbackCommentsRead: number;
  /** Rule categories below the feedback acceptance threshold, for a person to look at. */
  categoriesFlagged: number;
  /** Bootstraps from review history started (NIC-1080). */
  bootstrapsStarted: number;
  /** Installations, repositories, PRs or a PR's checks that failed, and failed label syncs. */
  errors: number;
}

function emptyCounts(): ReconcileCounts {
  return {
    openPullRequests: 0,
    missedHeads: 0,
    missedLabels: 0,
    missedComments: 0,
    checksRechecked: 0,
    pendingReplies: 0,
    credentialsAdded: 0,
    credentialsRepliesQueued: 0,
    fullReviewsQueued: 0,
    missedBases: 0,
    labelsResynced: 0,
    statesResynced: 0,
    unreviewed: 0,
    skippedStale: 0,
    learningsRetired: 0,
    feedbackCommentsRead: 0,
    categoriesFlagged: 0,
    bootstrapsStarted: 0,
    errors: 0,
  };
}

function reason(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const sameLabel = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** A `lookbackMs` that isn't known (NIC-1457): no PR counts as updated within it. */
export const LOOKBACK_UNKNOWN = -Infinity;

/**
 * A delivery ID for a job the reconciler queues: the same for the same PR and head (or comment),
 * so the queue drops a copy within its five-minute window and the dispatcher's retry name, made
 * from it, stays the same across intervals.
 */
export function reconcileDeliveryId(key: string): string {
  return `reconcile-${createHash("sha256").update(key).digest("hex").slice(0, 32)}`;
}

/**
 * The delivery ID of the full review the reconciler queues for a head the approval gate holds
 * (`fullForApproval`, NIC-1659): the same for every sweep, so the dispatcher names its execution
 * after the head, and the reconciler finds it there (`heldForFullReview`).
 */
export function fullForApprovalDeliveryId(repo: string, number: number, headSha: string): string {
  return reconcileDeliveryId(`${repo.toLowerCase()}#${number}@${headSha}:full_for_approval`);
}

/** Whether the PR's status labels are anything but exactly `target` (by name, ignoring case). */
export function labelDrifted(
  labels: readonly string[],
  target: string,
  statusLabels: readonly string[],
): boolean {
  const status = labels.filter((label) => statusLabels.some((name) => sameLabel(name, label)));
  return status.length !== 1 || !sameLabel(status[0] ?? "", target);
}

/** Checks every installation the App has. Errors are counted and logged, never thrown. */
export async function reconcile(deps: ReconcileDeps): Promise<ReconcileCounts> {
  const counts = emptyCounts();
  const allowed = (owner: string) =>
    deps.multiTenant === true || deps.allowedOrgs.some((org) => sameLabel(org, owner));
  const installations = await deps.github.installations();
  // Each checked repository's installation, for the bootstraps (NIC-1080).
  const installed = new Map<string, number>();
  const errorsBefore = counts.errors;
  // PRs turned away for their author's credentials, looked up once every repo is walked.
  const waiting: CredentialsCandidate[] = [];
  for (const installation of installations) {
    if (!allowed(installation.account)) continue;
    try {
      const github = await deps.github.forInstallation(installation.id);
      for (const { repo } of await github.repositories()) {
        const [owner = ""] = repo.split("/");
        if (!allowed(owner)) continue;
        installed.set(repo.toLowerCase(), installation.id);
        try {
          await reconcileRepo(deps, github, installation.id, repo, counts, waiting);
        } catch (error) {
          counts.errors += 1;
          deps.log("reconcile: repository not checked", { repo, error: reason(error) });
        }
      }
    } catch (error) {
      counts.errors += 1;
      deps.log("reconcile: installation not checked", {
        installationId: installation.id,
        error: reason(error),
      });
    }
  }
  await queueCredentialsAdded(deps, counts, waiting);
  if (deps.bootstraps !== undefined) {
    try {
      counts.bootstrapsStarted = await startBootstraps(
        deps.bootstraps,
        installed,
        counts.errors === errorsBefore,
        deps.now?.() ?? new Date(),
        (message, fields) => deps.log(message, fields),
        deps.turnedOff,
      );
    } catch (error) {
      counts.errors += 1;
      deps.log("reconcile: bootstraps not started", { error: reason(error) });
    }
  }
  return counts;
}

async function reconcileRepo(
  deps: ReconcileDeps,
  github: InstallationGitHub,
  installationId: number,
  repo: string,
  counts: ReconcileCounts,
  waiting: CredentialsCandidate[],
): Promise<void> {
  const open = await github.openPulls(repo);
  // Closed PRs are found in one read and recorded in one write, so a repository's history isn't
  // read or written row by row.
  await recordClosedOutOfReview(deps, github, counts, repo, open);
  if (open.length === 0) return;
  await recordReopened(deps, counts, repo, open);
  // Only the open ones, the drafts and skip-labelled ones included, to record them.
  const recorded = await deps.store.pullRequests(
    repo,
    open.map((pull) => pull.number),
  );
  await recordOutOfReview(deps, counts, repo, open, recorded);
  if (deps.turnedOff?.has(repo.toLowerCase()) === true) return;
  await queueReadyDecisions({ deps, installationId, repo, counts }, open);
  // A draft with no record has had no command.
  const pulls = open.filter(
    (pull) =>
      (!pull.authorIsBot || isAutoReviewBot(deps.autoReviewBots, pull.author)) &&
      (!outOfReview(pull) ||
        (pull.draft && !pull.labels.includes(SKIP_LABEL) && recorded.has(pull.number))),
  );
  if (pulls.length === 0) return;
  const waits = (await deps.store.checksWaits?.(repo)) ?? new Map<number, ChecksWaitRow>();
  const credentials =
    deps.credentials === undefined
      ? new Map<number, CredentialsWaitRow>()
      : ((await deps.store.waitingOnCredentials?.(
          repo,
          pulls.map((pull) => pull.number),
        )) ?? new Map<number, CredentialsWaitRow>());
  const skipped =
    deps.credentials === undefined
      ? new Map<number, string>()
      : ((await deps.store.skippedHeads?.(
          repo,
          pulls.map((pull) => pull.number),
        )) ?? new Map<number, string>());
  const held =
    (await deps.store.heldForFullReview?.(
      repo,
      pulls.map((pull) => pull.number),
    )) ?? new Map<number, string>();
  // One config read per base commit: most of a repository's PRs share one.
  const configs = new Map<string, Promise<readonly string[]>>();
  const statusLabels = (baseSha: string) => {
    let labels = configs.get(baseSha);
    if (labels === undefined) {
      labels = github.statusLabels(repo, baseSha);
      configs.set(baseSha, labels);
    }
    return labels;
  };
  const context = { deps, github, installationId, repo, counts, statusLabels, waiting };
  for (const pull of pulls) {
    if (!pull.draft) counts.openPullRequests += 1;
    try {
      await reconcilePull(
        context,
        pull,
        recorded.get(pull.number),
        waits.get(pull.number),
        credentials.get(pull.number),
        skipped.get(pull.number),
      );
      if (pull.draft) continue;
      if (held.get(pull.number) === pull.headSha) await queueFullForApproval(context, pull);
    } catch (error) {
      counts.errors += 1;
      deps.log("reconcile: pull request not checked", {
        repo,
        prNumber: pull.number,
        error: reason(error),
      });
    }
  }
}

/** Whether an open PR is one LGTMoose doesn't review: a draft, or labelled `skip-lgtmoose`. */
export function outOfReview(pull: Pick<OpenPull, "draft" | "labels">): boolean {
  return pull.draft || pull.labels.includes(SKIP_LABEL);
}

/**
 * Records, for each open PR with a record whose state changed, whether it's out of review (a draft
 * or skip-labelled), so the dashboard's Waiting on credentials list leaves the same PRs out. A
 * write that fails is counted and logged; the next sweep tries again.
 */
async function recordOutOfReview(
  deps: ReconcileDeps,
  counts: ReconcileCounts,
  repo: string,
  open: readonly OpenPull[],
  recorded: Map<number, RecordedPull>,
): Promise<void> {
  if (deps.store.markOutOfReview === undefined) return;
  for (const pull of open) {
    const record = recorded.get(pull.number);
    if (record === undefined) continue;
    const out = outOfReview(pull);
    if ((record.outOfReview === true) === out) continue;
    try {
      await deps.store.markOutOfReview(record.id, out);
    } catch (error) {
      counts.errors += 1;
      deps.log("reconcile: out of review not recorded", {
        repo,
        prNumber: pull.number,
        error: reason(error),
      });
    }
  }
}

/**
 * Records a recorded PR GitHub no longer lists as open as out of review: it's closed, so the
 * Waiting on credentials list leaves it out even when its close webhook was lost or it has no
 * dispatch row. A PR missing from `open` isn't always closed: it may have opened after the list
 * was read, or been skipped when another PR closed between two of its pages. So each one is read
 * on its own first, and only those still closed are marked, in one write.
 *
 * Past `MAX_CLOSED_CHECKS` (a backlog, such as the first sweep after a deploy), only the most
 * recently updated ones are read, since a PR opened mid-sweep is among them, and every other one is
 * marked unread, in one write. An open PR that paging skipped and that isn't read is marked wrongly,
 * until the next sweep lists it and `recordOutOfReview` puts it back in review.
 *
 * Reads stop at the first that fails (a rate limit, say): it's counted and logged once, and the PRs
 * in the read set not read aren't marked. A write that fails is counted and logged. The next sweep
 * tries again.
 */
async function recordClosedOutOfReview(
  deps: ReconcileDeps,
  github: InstallationGitHub,
  counts: ReconcileCounts,
  repo: string,
  open: readonly OpenPull[],
): Promise<void> {
  const { store } = deps;
  if (store.closedCandidates === undefined || store.markClosedOutOfReview === undefined) return;
  try {
    const openNumbers = open.map((pull) => pull.number);
    const candidates = await store.closedCandidates(repo, openNumbers, MAX_CLOSED_CHECKS + 1);
    if (candidates.length === 0) return;
    const toRead = candidates.slice(0, MAX_CLOSED_CHECKS);
    const { closed, error } = await readClosed(github, repo, toRead);
    if (error !== undefined) {
      counts.errors += 1;
      deps.log("reconcile: pull request states not read", { repo, error: reason(error) });
    }
    const backlog = candidates.length > MAX_CLOSED_CHECKS;
    if (!backlog && closed.size === 0) return;
    const marked = await store.markClosedOutOfReview(
      repo,
      backlog
        ? { except: [...openNumbers, ...toRead.filter((number) => !closed.has(number))] }
        : { numbers: [...closed] },
    );
    if (marked > 0) deps.log("reconcile: closed PRs recorded out of review", { repo, marked });
  } catch (error) {
    counts.errors += 1;
    deps.log("reconcile: closed PRs not recorded out of review", { repo, error: reason(error) });
  }
}

/**
 * Clears the close recorded for a PR GitHub lists as open. The dispatcher clears it on the PR's next
 * event that starts something, and a draft's or a skip-labelled PR's reopening is none, nor is one
 * whose webhook was lost. Nothing else of the dispatcher's record changes, its event time included,
 * and nothing is queued. The PRs that aren't listed are left as they are, so a list cut short clears
 * too few, never too many. A write that fails is counted and logged; the next sweep tries again.
 */
async function recordReopened(
  deps: ReconcileDeps,
  counts: ReconcileCounts,
  repo: string,
  open: readonly OpenPull[],
): Promise<void> {
  try {
    const cleared = (await deps.store.clearClosed?.(repo, open)) ?? 0;
    if (cleared > 0)
      deps.log("reconcile: reopened PRs no longer recorded closed", { repo, cleared });
  } catch (error) {
    counts.errors += 1;
    deps.log("reconcile: reopened PRs still recorded closed", { repo, error: reason(error) });
  }
}

/**
 * Of the PRs `numbers`, those GitHub reads as closed, a few reads at a time. Stops at the first read
 * that fails, and returns its error: the PRs not read by then aren't in `closed`.
 */
async function readClosed(
  github: InstallationGitHub,
  repo: string,
  numbers: readonly number[],
): Promise<{ closed: Set<number>; error?: unknown }> {
  const closed = new Set<number>();
  let failure: { error: unknown } | undefined;
  let next = 0;
  const worker = async () => {
    while (failure === undefined) {
      const number = numbers[next];
      next += 1;
      if (number === undefined) return;
      try {
        if (!(await github.pullOpen(repo, number))) closed.add(number);
      } catch (error) {
        failure ??= { error };
      }
    }
  };
  await Promise.all(Array.from({ length: CLOSED_CHECK_CONCURRENCY }, worker));
  return failure === undefined ? { closed } : { closed, error: failure.error };
}

/**
 * One of a PR's checks that reads GitHub. When it throws, that's counted and logged, and the PR's
 * other checks go on (NIC-2378); the next sweep tries it again.
 */
async function attempt<T>(
  { deps, counts, repo }: RepoContext,
  pull: OpenPull,
  check: string,
  run: () => Promise<T>,
): Promise<T | undefined> {
  try {
    return await run();
  } catch (error) {
    counts.errors += 1;
    deps.log("reconcile: pull request check failed", {
      repo,
      prNumber: pull.number,
      check,
      error: reason(error),
    });
    return undefined;
  }
}

interface RepoContext {
  deps: ReconcileDeps;
  github: InstallationGitHub;
  installationId: number;
  repo: string;
  counts: ReconcileCounts;
  statusLabels(baseSha: string): Promise<readonly string[]>;
  /** PRs waiting on their author's credentials, for `queueCredentialsAdded` after the walk. */
  waiting: CredentialsCandidate[];
}

/** A PR whose head's run was turned away for its author's credentials. */
interface CredentialsCandidate {
  context: RepoContext;
  pull: OpenPull;
  wait: CredentialsWaitRow & { authorId: number };
  /** Only its replies or explains wait: a run for them is queued, not a review. */
  requested?: "replies" | "explain";
}

async function reconcilePull(
  context: RepoContext,
  pull: OpenPull,
  record: RecordedPull | undefined,
  checksWait?: ChecksWaitRow,
  credentialsWait?: CredentialsWaitRow,
  /** The head whose newest deciding run the gate turned away as a bot's or a fork's. */
  skippedHead?: string,
): Promise<void> {
  const { deps, counts, repo } = context;
  const fields = { repo, prNumber: pull.number, headSha: pull.headSha };
  // A review is queued for this PR once its author stores a credential (`queueCredentialsAdded`).
  let reviewWaits = false;
  // Whether the reviewed head's base may have changed: comparing it failed.
  let baseUnread = false;
  if (record === undefined) {
    if (await queueReview(context, pull, "pr_opened")) {
      deps.log("reconcile: queued a review for a PR never recorded", fields);
    }
    return;
  }
  if (pull.draft) {
    // Nothing on a draft starts a review but one someone asked for, waiting for CI.
    if (checksWait?.asked === true && checksWait.headSha === pull.headSha) {
      await queueChecks(context, pull, checksWait);
    }
  } else if (record.lastReviewedSha === pull.headSha) {
    // A shadow run's label was never on GitHub (NIC-1141): once live, it isn't put there.
    if (record.statusLabel !== undefined && record.reviewLive === true) {
      await resyncLabel(context, pull, record.statusLabel);
    }
    // A base change's review of this head waits for them too (NIC-2363).
    if (
      credentialsWait?.waitsFor === "review" &&
      waitHead(credentialsWait) === pull.headSha &&
      credentialsWait.authorId !== undefined &&
      deps.credentials !== undefined
    ) {
      reviewWaits = true;
      context.waiting.push({
        context,
        pull,
        wait: { ...credentialsWait, authorId: credentialsWait.authorId },
      });
    }
    if (checksWait?.full === true && checksWait.headSha === pull.headSha) {
      if (await queueChecks(context, pull, checksWait, MAX_WAIT_TIMEOUT_MS + deps.lookbackMs)) {
        deps.log("reconcile: queued a check of a full review waiting for CI", fields);
      }
    } else {
      const queued = await attempt(context, pull, "missed base", () =>
        queueMissedBase(context, pull, record),
      );
      baseUnread = queued === undefined || deps.lookbackMs === LOOKBACK_UNKNOWN;
      if (queued === true) {
        deps.log("reconcile: queued a review for a missed base change", fields);
      }
    }
  } else {
    const posted = await deps.store.postedRunAt(record.id, pull.headSha);
    if (posted !== undefined) {
      if (await deps.store.restore(record.id, record.headSha, posted)) {
        counts.statesResynced += 1;
        deps.log("reconcile: restored the PR's record to its head's posted run", {
          ...fields,
          runId: posted.runId,
        });
        // Only the run's own label: the record's is the later head's. A run recorded before runs
        // kept their label leaves the PR's label to the next review, and a shadow run's was never
        // on GitHub (NIC-1141).
        if (posted.statusLabel !== undefined && posted.shadow === false) {
          await resyncLabel(context, pull, posted.statusLabel);
        }
      }
    } else if (record.headSha === pull.headSha) {
      // A run started for this head and hasn't posted: running, failed, waiting for its CI, or
      // waiting for its repo's review label, which the PR now carries (a missed `labeled`
      // webhook). One the gate turned away as a bot's or a fork's was skipped on purpose: it's
      // handled, not unreviewed, and its label doesn't queue it again.
      if (skippedHead === pull.headSha) {
        // Nothing to do.
      } else if (
        credentialsWait?.waitsFor === "review" &&
        waitHead(credentialsWait) === pull.headSha &&
        credentialsWait.authorId !== undefined &&
        deps.credentials !== undefined
      ) {
        // Looked up after the walk, with the other waiting authors (`queueCredentialsAdded`).
        reviewWaits = true;
        context.waiting.push({
          context,
          pull,
          wait: { ...credentialsWait, authorId: credentialsWait.authorId },
        });
      } else if (checksWait?.headSha === pull.headSha) {
        if (await queueChecks(context, pull, checksWait)) {
          deps.log("reconcile: queued a check of a PR waiting for CI", fields);
        } else {
          counts.unreviewed += 1;
        }
      } else if (
        await attempt(context, pull, "missed label", () => queueMissedLabel(context, pull))
      ) {
        deps.log("reconcile: queued a review for a PR with its review label", fields);
      } else {
        counts.unreviewed += 1;
      }
    } else if (await queueReview(context, pull, "pr_updated")) {
      deps.log("reconcile: queued a review for a missed head", {
        ...fields,
        recordedHead: record.headSha,
      });
    }
  }
  if (deps.holdJobs === true) return;
  // A reply a run never judged (one was running when it came in, say): ask for a run again. Not
  // while the base couldn't be compared: a run on the new base may have the change in hand
  // (`baseInHand`), so the change's own review is queued first, once it can be.
  const waiting = await deps.store.pendingReply?.(record.id);
  if (
    waiting !== undefined &&
    deps.credentials !== undefined &&
    credentialsWait?.authorId !== undefined &&
    waitHead(credentialsWait) === pull.headSha
  ) {
    // The PR's newest run on its head was turned away for its author's credentials: a run for
    // the replies now would be turned away too, every reconcile. They're answered once the
    // author stores one: by the review queued then, or else a run for them. That's also so when
    // the run was a review the head no longer waits for (it was reviewed since, or the run was
    // a review command on a reviewed head). With no author ID to look up, they're asked for as
    // before.
    const requested =
      waiting.kind === "explain" || waiting.kind === "explain_pr" ? "explain" : "replies";
    if (!reviewWaits) {
      context.waiting.push({
        context,
        pull,
        wait: { ...credentialsWait, authorId: credentialsWait.authorId },
        requested,
      });
    }
  } else if (waiting !== undefined && !baseUnread) {
    const requested =
      waiting.kind === "explain" || waiting.kind === "explain_pr" ? "explain" : "replies";
    // A run a spend cap turned away judged nothing, so `attempts` is the same: the day makes the ID
    // new, for one run a day until one has room. Every cap resets at 00:00 UTC, monthly ones too.
    const day =
      waiting.capped === true ? `:${(deps.now?.() ?? new Date()).toISOString().slice(0, 10)}` : "";
    const deliveryId = reconcileDeliveryId(
      `${repo.toLowerCase()}#${pull.number}:${requested}:${waiting.id}:${waiting.attempts}${day}`,
    );
    await deps.queue.send(
      {
        ...jobBase(context, pull),
        kind: "pr_updated",
        requested,
        deliveryId,
        actor: pull.author,
      },
      { groupId: reviewJobGroupId({ repo, prNumber: pull.number }), dedupeId: deliveryId },
    );
    counts.pendingReplies += 1;
  }
  await queueMissedComments(context, pull, record);
}

/**
 * Queues the PR's missed comments, oldest first (NIC-2533). Handling one moves `commentsThrough` up
 * to it, so none may be queued before an older one: a send that fails ends it, and past
 * `MAX_COMMENTS_QUEUED` the newest wait for the next sweep. Those written in the same second as the
 * last one queued go with it, since `commentsThrough` can't tell them apart.
 */
async function queueMissedComments(
  context: RepoContext,
  pull: OpenPull,
  record: RecordedPull,
): Promise<void> {
  const { deps, github, repo, counts } = context;
  const since = commentsSince(deps, pull, record);
  if (since === undefined) return;
  const missed =
    (await attempt(context, pull, "missed comment", () =>
      github.humanComments(repo, pull.number, since),
    )) ?? [];
  const last = missed[MAX_COMMENTS_QUEUED - 1];
  for (const [index, comment] of missed.entries()) {
    if (index >= MAX_COMMENTS_QUEUED && comment.createdAt !== last?.createdAt) break;
    const deliveryId = reconcileDeliveryId(`${repo.toLowerCase()}#comment:${comment.id}`);
    await deps.queue.send(
      {
        ...jobBase(context, pull),
        kind: comment.kind,
        deliveryId,
        actor: comment.author,
        commentId: comment.id,
      },
      { groupId: reviewJobGroupId({ repo, prNumber: pull.number }), dedupeId: deliveryId },
    );
    counts.missedComments += 1;
  }
}

/**
 * The time after which a human comment on the PR is a missed one; undefined when none needs
 * looking for. Once a comment was handled, that's the time comments were handled through. Before
 * (NIC-2527), it's when the PR was recorded. It's no further back than the lookback window: one
 * whose job always fails never moves that time, so it would be queued for ever (NIC-2542). A
 * comment handled before there was a record left no time on it, so an older one may have been
 * answered; and an upgrade mustn't answer the old comments of every PR recorded before it. A
 * comment updates its PR, so one not updated since costs no request.
 */
function commentsSince(
  deps: ReconcileDeps,
  pull: OpenPull,
  record: RecordedPull,
): Date | undefined {
  if (deps.lookbackMs === LOOKBACK_UNKNOWN) return undefined;
  const windowStart = (deps.now?.() ?? new Date()).getTime() - deps.lookbackMs;
  if (record.commentsThrough !== undefined) {
    return new Date(Math.max(record.commentsThrough.getTime(), windowStart));
  }
  if (record.recordedAt === undefined) return undefined;
  const since = Math.max(record.recordedAt.getTime(), windowStart);
  return Date.parse(pull.updatedAt) > since ? new Date(since) : undefined;
}

/**
 * Has the decisions of ready PRs that were held as drafts made again (NIC-2113), as the
 * `ready_for_review` webhook does. Of a bot's PR too: the gateway drops the webhook when a bot marks
 * its own PR ready. The delivery ID names the hour, so one that failed is tried again.
 */
async function queueReadyDecisions(
  context: Pick<RepoContext, "deps" | "installationId" | "repo" | "counts">,
  open: readonly OpenPull[],
): Promise<void> {
  const { deps, repo } = context;
  const now = (deps.now?.() ?? new Date()).getTime();
  const ready = open.filter(
    (pull) => !outOfReview(pull) && now - Date.parse(pull.updatedAt) <= deps.lookbackMs,
  );
  if (deps.store.heldAsDraft === undefined || ready.length === 0) return;
  try {
    const held = await deps.store.heldAsDraft(
      repo,
      ready.map((pull) => pull.number),
    );
    for (const pull of ready) {
      const { number: prNumber, headSha } = pull;
      if (held.get(prNumber) !== headSha) continue;
      const deliveryId = reconcileDeliveryId(
        `${repo.toLowerCase()}#${prNumber}@${headSha}:ready:${Math.floor(now / 3_600_000)}`,
      );
      await deps.queue.send(
        { ...jobBase(context, pull), kind: "pr_ready", deliveryId, actor: pull.author },
        { groupId: reviewJobGroupId({ repo, prNumber }), dedupeId: deliveryId },
      );
      deps.log("reconcile: queued a decision held while the PR was a draft", {
        repo,
        prNumber,
        headSha,
      });
    }
  } catch (error) {
    context.counts.errors += 1;
    deps.log("reconcile: decisions held on drafts not queued", { repo, error: reason(error) });
  }
}

function jobBase(context: Pick<RepoContext, "deps" | "installationId" | "repo">, pull: OpenPull) {
  return {
    installationId: context.installationId,
    ...(context.deps.tenantId === undefined ? {} : { tenantId: context.deps.tenantId }),
    repo: context.repo,
    prNumber: pull.number,
    headSha: pull.headSha,
    receivedAt: (context.deps.now?.() ?? new Date()).toISOString(),
    eventAt: new Date(pull.updatedAt).toISOString(),
  };
}

async function queueReview(
  context: RepoContext,
  pull: OpenPull,
  kind: "pr_opened" | "pr_updated",
): Promise<boolean> {
  // Only a PR updated within the lookback window: older ones weren't missed just now. An
  // unreadable time counts as old.
  const now = (context.deps.now?.() ?? new Date()).getTime();
  const updated = Date.parse(pull.updatedAt);
  if (!(now - updated <= context.deps.lookbackMs)) {
    context.counts.skippedStale += 1;
    return false;
  }
  const deliveryId = reconcileDeliveryId(
    `${context.repo.toLowerCase()}#${pull.number}@${pull.headSha}`,
  );
  await context.deps.queue.send(
    {
      ...jobBase(context, pull),
      kind,
      deliveryId,
      actor: pull.author,
      // Marked as the gateway marks it, so the prepare step can turn away LGTMoose's own bot.
      ...(pull.authorIsBot ? { botActor: true as const } : {}),
    },
    {
      groupId: reviewJobGroupId({ repo: context.repo, prNumber: pull.number }),
      dedupeId: deliveryId,
    },
  );
  context.counts.missedHeads += 1;
  return true;
}

/**
 * A PR whose approval waits only for a full review of its head (NIC-1643, NIC-1659): its head's
 * newest run held approval for that alone (`heldForFullReview`). A full review of the head is
 * queued (`fullForApproval`), as a push by the PR's author: it isn't anyone asking, so it lifts no
 * spend cap, doesn't start the automatic-review count over and doesn't run on a paused PR. It
 * waits for CI as a push does, and the run started once CI passes is this full review (its wait
 * keeps `fullForApproval`, NIC-1684). One turned away or failed isn't queued again. Its
 * delivery ID names the head, so the queue drops a copy within its window and the dispatcher
 * names its execution after it: one full review per head, whatever becomes of it. Prepare may make
 * it a review of only some files (`filesForApproval`, NIC-2610), which is that one too. Once
 * the dispatcher records its execution, the head isn't queued one again, even when its run ends
 * before it plans (turned away, or failed while cloning) and a later run at the head is held
 * (NIC-1685). Until then (deferred by the pooled queue, or `blocked` behind a review running at
 * the head) it's queued again each sweep, and each copy starts no second review: the queued entry
 * absorbs it; or it's admitted and starts the one review itself, and the queued entry then starts
 * nothing; or the dispatcher drops it as a duplicate (`blocked`). Not when the repo's setting is
 * 0 or `never` now (at the PR's base), and only within the lookback window, like a missed head.
 * At most `MAX_FULL_REVIEWS_QUEUED` per reconcile; the rest wait for the next.
 */
async function queueFullForApproval(context: RepoContext, pull: OpenPull): Promise<void> {
  const { deps, github, repo, counts } = context;
  if (counts.fullReviewsQueued >= MAX_FULL_REVIEWS_QUEUED) return;
  const now = (deps.now?.() ?? new Date()).getTime();
  if (!(now - Date.parse(pull.updatedAt) <= deps.lookbackMs)) return;
  if (github.reviewSettings !== undefined) {
    const settings = await github.reviewSettings(repo, pull.baseSha);
    if (largeLinesOf(settings, deps.fullBeforeApproval) === 0) return;
  }
  const deliveryId = fullForApprovalDeliveryId(repo, pull.number, pull.headSha);
  await deps.queue.send(
    {
      ...jobBase(context, pull),
      kind: "pr_updated",
      fullForApproval: true,
      deliveryId,
      actor: pull.author,
    },
    { groupId: reviewJobGroupId({ repo, prNumber: pull.number }), dedupeId: deliveryId },
  );
  counts.fullReviewsQueued += 1;
  deps.log("reconcile: queued a full review for a PR whose approval waits for one", {
    repo,
    prNumber: pull.number,
    headSha: pull.headSha,
  });
}

/**
 * A PR whose base changed at a reviewed head with no `edited` webhook seen (NIC-2363): a job is
 * queued as the gateway would have, by the PR's author. Only within the lookback window, like a
 * missed head: changing the base updates the PR. A push to the base never counts: a base that only
 * moved forward from the reviewed one isn't a change here, whatever it holds, and neither is one
 * with the same merge base. The delivery ID names the review and the new merge base, so the
 * dispatcher starts one run for them. A comparison that fails is counted, the PR's other checks go
 * on but for a run for its replies, and the next sweep tries again.
 */
async function queueMissedBase(
  context: RepoContext,
  pull: OpenPull,
  record: RecordedPull,
): Promise<boolean> {
  const { deps, github, repo, counts } = context;
  if (deps.store.baseBefore === undefined || github.mergeBase === undefined) return false;
  const now = (deps.now?.() ?? new Date()).getTime();
  if (!(now - Date.parse(pull.updatedAt) <= deps.lookbackMs)) return false;
  const reviewed = await deps.store.baseBefore(record.id, pull.headSha, pull.baseSha);
  if (reviewed === undefined) return false;
  if ((await github.mergeBase(repo, reviewed.baseSha, pull.baseSha)) === reviewed.baseSha) {
    return false;
  }
  const [before, after] = await Promise.all([
    github.mergeBase(repo, reviewed.baseSha, pull.headSha),
    github.mergeBase(repo, pull.baseSha, pull.headSha),
  ]);
  if (before !== undefined && before === after) return false;
  const deliveryId = reconcileDeliveryId(
    `${repo.toLowerCase()}#${pull.number}@${pull.headSha}:base:${reviewed.runId}:${after ?? pull.baseSha}`,
  );
  await deps.queue.send(
    {
      ...jobBase(context, pull),
      kind: "pr_updated",
      baseChanged: true,
      deliveryId,
      actor: pull.author,
      ...(pull.authorIsBot ? { botActor: true as const } : {}),
    },
    { groupId: reviewJobGroupId({ repo, prNumber: pull.number }), dedupeId: deliveryId },
  );
  counts.missedBases += 1;
  return true;
}

/**
 * A PR whose head waits for its repo's review label (`review.trigger: label`, from the config at
 * its base) and carries it: the `labeled` webhook was missed, so a label job is queued as the
 * gateway would have. Once per head: the dispatcher dedupes a head reviewed or being reviewed, and
 * the prepare step reads the labels again. Only within the lookback window, like a missed head.
 * Not on a bot's PR: who added the label isn't known here, and a bot may label its own PR without
 * the repository trusting it to (`review.trusted_bots`), nor into a branch
 * `review.skip_target_branches` matches, where a label starts nothing.
 */
async function queueMissedLabel(context: RepoContext, pull: OpenPull): Promise<boolean> {
  const { github, repo } = context;
  if (github.reviewSettings === undefined || pull.authorIsBot) return false;
  const settings = settingsForTarget(await github.reviewSettings(repo, pull.baseSha), pull.baseRef);
  if (
    settings.trigger !== "label" ||
    !pull.labels.some((name) => sameLabel(name, settings.label))
  ) {
    return false;
  }
  const now = (context.deps.now?.() ?? new Date()).getTime();
  if (!(now - Date.parse(pull.updatedAt) <= context.deps.lookbackMs)) return false;
  const deliveryId = reconcileDeliveryId(
    `${repo.toLowerCase()}#${pull.number}@${pull.headSha}:label`,
  );
  await context.deps.queue.send(
    {
      ...jobBase(context, pull),
      kind: "pr_labeled",
      label: settings.label,
      deliveryId,
      actor: pull.author,
    },
    { groupId: reviewJobGroupId({ repo, prNumber: pull.number }), dedupeId: deliveryId },
  );
  context.counts.missedLabels += 1;
  return true;
}

/**
 * PRs whose head's run was turned away for their author's credentials (the access gate): when
 * the author has stored one since, a review job is queued, as a push, once per turned-away run
 * (its delivery ID names the run). Each author is looked up once, however many PRs they have
 * waiting, and at most `MAX_CREDENTIAL_LOOKUPS` of them per reconcile. The authors are taken in
 * turn from a random place (`random`), so with more than that waiting, each is reached in a few
 * reconciles rather than the same first ones every time. A lookup that fails is logged and
 * counted; its PRs, and those past the budget, are left for the next reconcile.
 */
async function queueCredentialsAdded(
  deps: ReconcileDeps,
  counts: ReconcileCounts,
  waiting: readonly CredentialsCandidate[],
): Promise<void> {
  const credentials = deps.credentials;
  if (credentials === undefined || waiting.length === 0) return;
  const byAuthor = new Map<number, CredentialsCandidate[]>();
  for (const candidate of waiting) {
    const pulls = byAuthor.get(candidate.wait.authorId) ?? [];
    pulls.push(candidate);
    byAuthor.set(candidate.wait.authorId, pulls);
  }
  const authors = [...byAuthor.keys()];
  const first = Math.min(
    authors.length - 1,
    Math.max(0, Math.floor((deps.random ?? Math.random)() * authors.length)),
  );
  const order = [...authors.slice(first), ...authors.slice(0, first)];
  for (const [n, authorId] of order.entries()) {
    const pulls = byAuthor.get(authorId) ?? [];
    let stored: string[] = [];
    // Past the lookup budget, an author isn't looked up this time: like one whose lookup failed,
    // it isn't known to wait.
    let notLookedUp = n >= MAX_CREDENTIAL_LOOKUPS;
    if (!notLookedUp) {
      try {
        stored = await credentials.lookup.stored(authorId, credentials.personalIds);
      } catch (error) {
        notLookedUp = true;
        counts.errors += 1;
        deps.log("reconcile: author credentials not looked up", {
          pulls: pulls.map(({ context, pull }) => ({ repo: context.repo, prNumber: pull.number })),
          error: reason(error),
        });
      }
    }
    for (const { context, pull, wait, requested } of pulls) {
      const { repo } = context;
      const fields = { repo, prNumber: pull.number, headSha: pull.headSha, runId: wait.runId };
      // Whether or not the author has stored one: a review whose label came off waits on the
      // label now, not on credentials.
      let gone = false;
      try {
        gone = requested === undefined && (await labelGone(context, pull, wait));
      } catch (error) {
        // Left waiting for the next reconcile. With nothing stored, or not looked up, nothing
        // would be queued anyway: it waits as before (below), not an error.
        if (stored.length > 0) {
          counts.errors += 1;
          deps.log("reconcile: pull request not checked", { ...fields, error: reason(error) });
          continue;
        }
      }
      if (!gone && stored.length === 0) {
        // Only a review waiting is an unreviewed PR: replies alone aren't. Nor is one whose
        // author couldn't be looked up, or wasn't (past the budget): it isn't known to wait.
        if (requested === undefined && !notLookedUp) counts.unreviewed += 1;
        continue;
      }
      // One per turned-away run, whatever the head: a job sent again for it (its record below
      // not written, say) carries the same delivery ID, and the dispatcher names a retry's
      // execution after it (`executionName`), so no second run starts on that head. One sent
      // again after a newer push is that head's run, as it should be.
      const deliveryId = reconcileDeliveryId(
        `${repo.toLowerCase()}#${pull.number}:credentials:${wait.runId}${
          requested === undefined ? "" : `:${requested}`
        }`,
      );
      try {
        await deps.queue.send(
          {
            ...jobBase(context, pull),
            ...requeuedAs(wait, requested, gone),
            deliveryId,
            // The review is still whoever's job was turned away (who commented `review`, say), so
            // it lifts the PR's caps only when they may.
            actor: requested === undefined ? (wait.actor ?? pull.author) : pull.author,
          },
          { groupId: reviewJobGroupId({ repo, prNumber: pull.number }), dedupeId: deliveryId },
        );
      } catch (error) {
        counts.errors += 1;
        deps.log("reconcile: pull request not checked", {
          repo,
          prNumber: pull.number,
          error: reason(error),
        });
        continue;
      }
      // Once per turned-away run: a job the dispatcher drops isn't queued every reconcile.
      // Unrecorded, the PR still waits, and the next reconcile sends it again with the same
      // delivery ID (above), which the dispatcher starts no second run for.
      await stampRequeued(deps, counts, fields);
      if (gone) {
        // Queued all the same, as a label job (`reviewGate`): while the trigger is still a label
        // without `label_once`, turned away, its check run saying the PR waits for the label in
        // place of the one asking for credentials. Else gated as the push it stands for, never
        // as credentials added: on a paused PR (`pausedPr`) turned away, its check run saying
        // the PR is paused, and let through it goes on as that push. The wait ends with it.
        deps.log("reconcile: queued a credentials wait whose review label is gone", fields);
      } else if (requested === undefined) {
        counts.credentialsAdded += 1;
        deps.log("reconcile: queued a review for a PR whose author added credentials", fields);
      } else {
        counts.credentialsRepliesQueued += 1;
        deps.log("reconcile: queued a run for replies whose author added credentials", {
          ...fields,
          requested,
        });
      }
    }
  }
}

/** Records a turned-away run as queued again (`credentialsRequeued`); a failure is logged. */
async function stampRequeued(
  deps: ReconcileDeps,
  counts: ReconcileCounts,
  fields: { repo: string; prNumber: number; headSha: string; runId: string },
): Promise<void> {
  try {
    await deps.store.credentialsRequeued?.(fields.runId);
  } catch (error) {
    counts.errors += 1;
    deps.log("reconcile: queued run not recorded", { ...fields, error: reason(error) });
  }
}

/**
 * Whether a turned-away review that a label started, or that ran while the PR carried it
 * (`review.trigger: label`, from the config at its base), has lost it: someone took it off since.
 * Not under `label_once`, which took it off when that run passed its trigger, nor for a `review`
 * command, which needs no label. Without the repo's settings, not known: the job's trigger gate
 * checks again (`reviewGate`).
 */
async function labelGone(
  context: RepoContext,
  pull: OpenPull,
  wait: Pick<CredentialsWaitRow, "kind" | "requested">,
): Promise<boolean> {
  if (asTurnedAway(wait).requested !== undefined) return false;
  const { github, repo } = context;
  if (github.reviewSettings === undefined) return false;
  const settings = await github.reviewSettings(repo, pull.baseSha);
  if (settings.trigger !== "label" || settings.label_once) return false;
  return !pull.labels.some((name) => sameLabel(name, settings.label));
}

/**
 * What a credentials wait is queued again as. Its label came off (`gone`): a label job, which the
 * dispatcher starts also on a paused PR (`runsWhenPaused`, marking it `pausedPr`), never as a
 * review that passed its gate (`credentialsAdded`). Its trigger gate turns it away while the
 * trigger is still a label without `label_once`, and on a paused PR (a check run saying so); else
 * it gates it as the push it stands for, by the turned-away run's actor, and a push it stays if
 * let through. Only replies or explains waited: a run for them, gated as any. Else the review the
 * turned-away run was (`asTurnedAway`).
 */
function requeuedAs(
  wait: Pick<CredentialsWaitRow, "kind" | "requested">,
  requested: "replies" | "explain" | undefined,
  gone: boolean,
): Pick<ReviewJob, "kind" | "requested" | "credentialsAdded" | "labelGone"> {
  if (gone) return { kind: "pr_labeled", labelGone: true };
  if (requested !== undefined) return { kind: "pr_updated", requested };
  return asTurnedAway(wait);
}

/**
 * The review queued for a run turned away for its author's credentials, once they stored one: as
 * that run's job was, so it behaves as the original would have. A `review` or `full review`
 * command stays one (a full review stays full, and runs on a paused PR), and a label stays a
 * label (which also runs on a paused PR). Anything else is a push. `credentialsAdded` passes the
 * trigger gate, which the turned-away run already passed.
 */
function asTurnedAway(wait: Pick<CredentialsWaitRow, "kind" | "requested">): {
  kind: "pr_updated" | "pr_labeled";
  credentialsAdded: true;
  requested?: "review" | "full_review";
} {
  const requested =
    wait.requested === "review" || wait.requested === "full_review" ? wait.requested : undefined;
  return {
    kind: wait.kind === "pr_labeled" && requested === undefined ? "pr_labeled" : "pr_updated",
    credentialsAdded: true,
    ...(requested === undefined ? {} : { requested }),
  };
}

/** How often a wait for CI is checked again, at most: the reconcile interval is usually longer. */
const CHECKS_RECHECK_MS = 5 * 60_000;

/** The longest `review.wait_timeout_minutes` a repo can set. */
const MAX_WAIT_TIMEOUT_MS = 24 * 3_600_000;

/**
 * A PR whose review waits for CI on its head (NIC-1078): a check job is queued, as the gateway
 * queues one when a check finishes, so the prepare step reads the checks again. That catches a
 * missed webhook, a fork's PR (GitHub names no PR in its check events), CI that only sets commit
 * statuses, and a wait that timed out. One per head per five minutes: the delivery ID, and the
 * dispatcher's execution name made from it, repeat within that time. A wait on a failed check is
 * checked again only within the lookback window: its re-run's webhook is what ends it, and an
 * old failing PR isn't read every interval. A pending one is checked again for `pendingMs`, when
 * given: past its timeout, only runs that end before they read the checks leave it (a label that
 * came off, say), and a reviewed head doesn't get one of those every interval for good.
 */
async function queueChecks(
  context: RepoContext,
  pull: OpenPull,
  waiting: ChecksWaitRow,
  pendingMs = Infinity,
): Promise<boolean> {
  if (context.deps.holdJobs === true) return false;
  const now = (context.deps.now?.() ?? new Date()).getTime();
  const within = waiting.state === "pending" ? pendingMs : context.deps.lookbackMs;
  if (now - waiting.since.getTime() > within) return false;
  const { repo } = context;
  const deliveryId = reconcileDeliveryId(
    `${repo.toLowerCase()}#${pull.number}@${pull.headSha}:checks:${Math.floor(now / CHECKS_RECHECK_MS)}`,
  );
  await context.deps.queue.send(
    { ...jobBase(context, pull), kind: "pr_checks", deliveryId, actor: pull.author },
    { groupId: reviewJobGroupId({ repo, prNumber: pull.number }), dedupeId: deliveryId },
  );
  context.counts.checksRechecked += 1;
  return true;
}

async function resyncLabel(context: RepoContext, pull: OpenPull, target: string): Promise<void> {
  await attempt(context, pull, "status label", () => syncDrifted(context, pull, target));
}

async function syncDrifted(context: RepoContext, pull: OpenPull, target: string): Promise<void> {
  if (context.deps.shadow) return;
  const statusLabels = await context.statusLabels(pull.baseSha);
  // A label that isn't one of this config's status labels (the config changed since) can't
  // be synced to; the next review sets the right one.
  if (!statusLabels.some((name) => sameLabel(name, target))) return;
  if (!labelDrifted(pull.labels, target, statusLabels)) return;
  const result = await context.github.syncLabel(context.repo, pull.number, target, statusLabels);
  if (result.ok) {
    context.counts.labelsResynced += 1;
    context.deps.log("reconcile: status label synced", {
      repo: context.repo,
      prNumber: pull.number,
      label: target,
    });
  } else {
    context.counts.errors += 1;
    context.deps.log("reconcile: status label not synced", {
      repo: context.repo,
      prNumber: pull.number,
      problem: result.problem,
    });
  }
}

/** The counts as one CloudWatch embedded-metric-format log line (namespace LGTMoose). */
export function metricsLine(counts: ReconcileCounts, at: Date): string {
  const names: Record<keyof ReconcileCounts, string> = {
    openPullRequests: "OpenPullRequests",
    missedHeads: "MissedHeads",
    missedLabels: "MissedLabels",
    missedComments: "MissedComments",
    checksRechecked: "ChecksRechecked",
    pendingReplies: "PendingReplies",
    credentialsAdded: "CredentialsAdded",
    credentialsRepliesQueued: "CredentialsRepliesQueued",
    fullReviewsQueued: "FullReviewsQueued",
    missedBases: "MissedBases",
    labelsResynced: "LabelsResynced",
    statesResynced: "StatesResynced",
    unreviewed: "Unreviewed",
    skippedStale: "SkippedStale",
    learningsRetired: "LearningsRetired",
    feedbackCommentsRead: "FeedbackCommentsRead",
    categoriesFlagged: "CategoriesFlagged",
    bootstrapsStarted: "BootstrapsStarted",
    errors: "ReconcileErrors",
  };
  const entries = Object.entries(names) as [keyof ReconcileCounts, string][];
  return JSON.stringify({
    _aws: {
      Timestamp: at.getTime(),
      CloudWatchMetrics: [
        {
          Namespace: "LGTMoose",
          Dimensions: [["Component"]],
          Metrics: entries.map(([, name]) => ({ Name: name, Unit: "Count" })),
        },
      ],
    },
    Component: "reconciler",
    message: "reconciled",
    ...Object.fromEntries(entries.map(([key, name]) => [name, counts[key]])),
  });
}
