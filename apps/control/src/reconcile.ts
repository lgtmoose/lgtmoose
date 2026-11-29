import { createHash } from "node:crypto";
import type { RepoConfig } from "@lgtmoose/config";
import { SKIP_LABEL, reviewJobGroupId, type ReviewJob } from "@lgtmoose/core";
import { startBootstraps, type BootstrapStarter } from "./bootstrap-start.js";
import { backstopDeliveryId, executionName } from "./dispatch.js";
import type { PendingReview } from "./ports.js";

/**
 * The reconciler: a scheduled check that compares each installation's open PRs with what the
 * database recorded, and puts right what a missed webhook or a lost write left behind. It makes
 * no model calls itself: a PR that needs a review is put on the job queue, as the gateway would
 * have, and the dispatcher decides from there.
 *
 * For each open PR LGTMoose would review (not a draft, not labelled `skip-lgtmoose`, not opened
 * by a bot, its owner allowed):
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
 * - A review someone asked for still pending (NIC-1204) a while after it was asked for, with no
 *   run of the PR queued or running, nothing dispatched for it lately and its CI not being waited
 *   for: a job is queued as that request (its kind, origin and asker), once per request, head and
 *   failure. That's the backstop for any race that left it with no run to take it on: a push that
 *   superseded it before it prepared, a duplicate of a run for replies, a run that finished as a
 *   plain review of a full review asked for. After a run of it failed at the head (or the
 *   execution of such a job failed before it had a run), it's queued once more; after a second
 *   failure there, it's dropped.
 * - A human comment newer than the comments the PR's record has been through (`commentsThrough`)
 *   is queued as a comment job. Until comment handling arrives (M5) nothing records that time,
 *   so nothing is queued for comments.
 *
 * In shadow mode labels are never written to GitHub, so they aren't checked either.
 */

/** An open PR, as GitHub lists it. */
export interface OpenPull {
  number: number;
  headSha: string;
  baseSha: string;
  author: string;
  /** The author is a bot (an App, or a `[bot]` login). */
  authorIsBot: boolean;
  draft: boolean;
  labels: readonly string[];
  /** The PR's `updated_at`: the job's event time, which orders the PR's jobs. */
  updatedAt: string;
}

/** The newest human comment on a PR since a time. */
export interface HumanComment {
  id: number;
  kind: "comment" | "review_comment";
  author: string;
}

/** GitHub for one installation, as the reconciler uses it. `repo` is "owner/name". */
export interface InstallationGitHub {
  /** The repositories the installation can see. */
  repositories(): Promise<string[]>;
  openPulls(repo: string): Promise<OpenPull[]>;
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
  /** The newest comment by a person created after `since`, issue or review comment. */
  newestHumanComment(repo: string, number: number, since: Date): Promise<HumanComment | undefined>;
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
  commentsThrough: Date | undefined;
  /**
   * The recorded review and label came from a live run, so they're GitHub's (NIC-1141). Left out
   * for a shadow run's, or when it isn't known.
   */
  reviewLive?: boolean;
}

/** A run that wrote a PR's state (it posted, or it was covered and wrote the PR's outputs). */
export interface PostedRun {
  runId: string;
  headSha: string;
  statusLabel: string | undefined;
  reviewEvent: string | undefined;
  reviewId: number | undefined;
  /**
   * Whether that run was in shadow mode, so its review and label were never on GitHub
   * (NIC-1141). Undefined (a store that doesn't keep it) counts as shadow.
   */
  shadow?: boolean;
}

export interface ReconcileStore {
  /** The repository's recorded PRs, by number. */
  pullRequests(repo: string): Promise<Map<number, RecordedPull>>;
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
   * An `explain` waiting (`kind`) asks for a run for explains instead.
   */
  pendingReply?(
    pullRequestId: string,
  ): Promise<{ id: string; attempts: number; kind?: string } | undefined>;
  /**
   * The repository's PRs whose review waits for CI (NIC-1078), by number: the head, since when,
   * and what its check run last said. Optional: without it, no wait is checked again.
   */
  checksWaits?(repo: string): Promise<Map<number, ChecksWaitRow>>;
  /**
   * The repository's open, unpaused PRs, by number, whose request for a review (NIC-1204) has been
   * pending since before `before`, with no run of theirs queued or running, their dispatch row
   * untouched since `before` and no wait for CI: from the database, not the workflow's list of
   * executions, which lags. Optional: without it, none is queued.
   */
  stalePendingReviews?(repo: string, before: Date): Promise<Map<number, StalePendingReview>>;
  /** Drops the PR's pending request, if it's still the one asked for at `requestedAt`. */
  dropPendingReview?(repo: string, number: number, requestedAt: Date): Promise<void>;
  /**
   * Counts a failure at `head` against the PR's pending request, if it's still the one asked for
   * at `requestedAt`: its execution failed before it had a run to count it.
   */
  recordPendingFailure?(
    repo: string,
    number: number,
    requestedAt: Date,
    head: string,
  ): Promise<void>;
}

/** A pending request no run took on, with the runs of it that failed at `failedHead`. */
export type StalePendingReview = PendingReview & { failures: number; failedHead?: string };

/** A PR waiting for its CI (`pull_request_dispatches`). */
export interface ChecksWaitRow {
  headSha: string;
  since: Date;
  state: string | undefined;
}

/** Where jobs go: the gateway's FIFO queue, one message group per PR. */
export interface ReconcileQueue {
  send(job: ReviewJob, options: { groupId: string; dedupeId: string }): Promise<void>;
}

export interface ReconcileDeps {
  github: ReconcileGitHub;
  store: ReconcileStore;
  queue: ReconcileQueue;
  /** GitHub orgs or users whose repositories may be reviewed. */
  allowedOrgs: readonly string[];
  /**
   * The status of the review workflow's execution by that name (RUNNING, FAILED, TIMED_OUT…), if
   * there is one: a pending request's job whose execution failed before it had a run (NIC-1204).
   * Left out, only failures runs recorded count.
   */
  executionStatus?(name: string): Promise<string | undefined>;
  /** Labels are left alone in shadow mode: runs don't write them either. */
  shadow: boolean;
  /** Reviews are queued only for PRs updated this recently (milliseconds). */
  lookbackMs: number;
  log(message: string, fields?: Record<string, unknown>): void;
  now?: () => Date;
  /**
   * Bootstraps from review history (NIC-1080): requested ones are started on the repository's
   * installation, which the reconcile loop finds. Left out, none are started.
   */
  bootstraps?: BootstrapStarter;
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
  /** Reviews someone asked for that no run took on, queued again (NIC-1204). */
  pendingReviewsQueued: number;
  /** Reviews someone asked for that failed twice at the head, dropped (NIC-1204). */
  pendingReviewsDropped: number;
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
  /** Installations, repositories or PRs that couldn't be checked, and failed label syncs. */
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
    pendingReviewsQueued: 0,
    pendingReviewsDropped: 0,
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

/**
 * A delivery ID for a job the reconciler queues: the same for the same PR and head (or comment),
 * so the queue drops a copy within its five-minute window and the dispatcher's retry name, made
 * from it, stays the same across intervals.
 */
export function reconcileDeliveryId(key: string): string {
  return `reconcile-${createHash("sha256").update(key).digest("hex").slice(0, 32)}`;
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
  const allowed = (owner: string) => deps.allowedOrgs.some((org) => sameLabel(org, owner));
  const installations = await deps.github.installations();
  // Each checked repository's installation, for the bootstraps (NIC-1080).
  const installed = new Map<string, number>();
  const errorsBefore = counts.errors;
  for (const installation of installations) {
    if (!allowed(installation.account)) continue;
    try {
      const github = await deps.github.forInstallation(installation.id);
      for (const repo of await github.repositories()) {
        const [owner = ""] = repo.split("/");
        if (!allowed(owner)) continue;
        installed.set(repo.toLowerCase(), installation.id);
        try {
          await reconcileRepo(deps, github, installation.id, repo, counts);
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
  if (deps.bootstraps !== undefined) {
    try {
      counts.bootstrapsStarted = await startBootstraps(
        deps.bootstraps,
        installed,
        counts.errors === errorsBefore,
        deps.now?.() ?? new Date(),
        (message, fields) => deps.log(message, fields),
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
): Promise<void> {
  const pulls = (await github.openPulls(repo)).filter(
    (pull) => !pull.draft && !pull.authorIsBot && !pull.labels.includes(SKIP_LABEL),
  );
  if (pulls.length === 0) return;
  const recorded = await deps.store.pullRequests(repo);
  const waits = (await deps.store.checksWaits?.(repo)) ?? new Map<number, ChecksWaitRow>();
  const before = new Date((deps.now?.() ?? new Date()).getTime() - PENDING_GRACE_MS);
  const stale =
    (await deps.store.stalePendingReviews?.(repo, before)) ?? new Map<number, StalePendingReview>();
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
  const context = { deps, github, installationId, repo, counts, statusLabels };
  for (const pull of pulls) {
    counts.openPullRequests += 1;
    try {
      await reconcilePull(
        context,
        pull,
        recorded.get(pull.number),
        waits.get(pull.number),
        stale.get(pull.number),
      );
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

interface RepoContext {
  deps: ReconcileDeps;
  github: InstallationGitHub;
  installationId: number;
  repo: string;
  counts: ReconcileCounts;
  statusLabels(baseSha: string): Promise<readonly string[]>;
}

async function reconcilePull(
  context: RepoContext,
  pull: OpenPull,
  record: RecordedPull | undefined,
  checksWait?: ChecksWaitRow,
  pending?: StalePendingReview,
): Promise<void> {
  const { deps, counts, repo } = context;
  const fields = { repo, prNumber: pull.number, headSha: pull.headSha };
  if (record === undefined) {
    if (await queueReview(context, pull, "pr_opened")) {
      deps.log("reconcile: queued a review for a PR never recorded", fields);
    }
    return;
  }
  if (record.lastReviewedSha === pull.headSha) {
    // A shadow run's label was never on GitHub (NIC-1141): once live, it isn't put there.
    if (record.statusLabel !== undefined && record.reviewLive === true) {
      await resyncLabel(context, pull, record.statusLabel);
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
      // webhook).
      if (checksWait?.headSha === pull.headSha) {
        if (await queueChecks(context, pull, checksWait)) {
          deps.log("reconcile: queued a check of a PR waiting for CI", fields);
        } else {
          counts.unreviewed += 1;
        }
      } else if (await queueMissedLabel(context, pull)) {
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
  // A reply a run never judged (one was running when it came in, say): ask for a run again.
  const waiting = await deps.store.pendingReply?.(record.id);
  if (waiting !== undefined) {
    const requested =
      waiting.kind === "explain" || waiting.kind === "explain_pr" ? "explain" : "replies";
    const deliveryId = reconcileDeliveryId(
      `${repo.toLowerCase()}#${pull.number}:${requested}:${waiting.id}:${waiting.attempts}`,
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
  if (pending !== undefined) await queuePending(context, pull, pending);
  if (record.commentsThrough !== undefined) {
    const comment = await context.github.newestHumanComment(
      repo,
      pull.number,
      record.commentsThrough,
    );
    if (comment !== undefined) {
      await context.deps.queue.send(
        {
          ...jobBase(context, pull),
          kind: comment.kind,
          deliveryId: reconcileDeliveryId(`${repo.toLowerCase()}#comment:${comment.id}`),
          actor: comment.author,
          commentId: comment.id,
        },
        {
          groupId: reviewJobGroupId({ repo, prNumber: pull.number }),
          dedupeId: reconcileDeliveryId(`${repo.toLowerCase()}#comment:${comment.id}`),
        },
      );
      counts.missedComments += 1;
    }
  }
}

function jobBase(context: RepoContext, pull: OpenPull) {
  return {
    installationId: context.installationId,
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
    { ...jobBase(context, pull), kind, deliveryId, actor: pull.author },
    {
      groupId: reviewJobGroupId({ repo: context.repo, prNumber: pull.number }),
      dedupeId: deliveryId,
    },
  );
  context.counts.missedHeads += 1;
  return true;
}

/**
 * A PR whose head waits for its repo's review label (`review.trigger: label`, from the config at
 * its base) and carries it: the `labeled` webhook was missed, so a label job is queued as the
 * gateway would have. Once per head: the dispatcher dedupes a head reviewed or being reviewed, and
 * the prepare step reads the labels again. Only within the lookback window, like a missed head.
 */
async function queueMissedLabel(context: RepoContext, pull: OpenPull): Promise<boolean> {
  const { github, repo } = context;
  if (github.reviewSettings === undefined) return false;
  const settings = await github.reviewSettings(repo, pull.baseSha);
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

/** How long a request may be pending before the reconciler queues it: a run takes most on. */
const PENDING_GRACE_MS = 2 * 60_000;

/**
 * A review someone asked for that no run took on (NIC-1204): queued as that request, by its
 * asker, never the PR's author, so a command keeps its asker's access and a label run a label
 * run's. One without an asker isn't queued: the PR's next run takes it on. The delivery ID, and
 * the dispatcher's execution name made from it, are the same for the same request, head and
 * failures there, so a sweep that runs twice can't start two runs. After a run of it failed at
 * the head, it's queued once more; after a second failure there, it's dropped and logged.
 */
async function queuePending(
  context: RepoContext,
  pull: OpenPull,
  pending: StalePendingReview,
): Promise<void> {
  const { deps, repo } = context;
  const idFor = (failures: number) =>
    backstopDeliveryId(
      `${repo.toLowerCase()}#${pull.number}@${pull.headSha}:pending:${pending.kind}:${pending.requestedAt.toISOString()}:${failures}`,
    );
  let failures = pending.failedHead === pull.headSha ? pending.failures : 0;
  if (failures < 2 && deps.executionStatus !== undefined) {
    // The execution the last of these jobs started (its name is made from the job's delivery
    // ID), if it failed or timed out before it had a run to count that: counted here.
    const status = await deps.executionStatus(
      executionName(repo, pull.number, pull.headSha, idFor(failures)),
    );
    if (status === "RUNNING") return;
    if (status === "FAILED" || status === "TIMED_OUT") {
      await deps.store.recordPendingFailure?.(repo, pull.number, pending.requestedAt, pull.headSha);
      failures += 1;
    }
  }
  if (failures >= 2) {
    await deps.store.dropPendingReview?.(repo, pull.number, pending.requestedAt);
    context.counts.pendingReviewsDropped += 1;
    deps.log("reconcile: dropped a review someone asked for that failed twice", {
      repo,
      prNumber: pull.number,
      headSha: pull.headSha,
      kind: pending.kind,
      origin: pending.origin,
    });
    return;
  }
  if (pending.actor === undefined) return;
  const deliveryId = idFor(failures);
  const job: ReviewJob =
    pending.origin === "command"
      ? {
          ...jobBase(context, pull),
          kind: "pr_updated",
          requested: pending.kind,
          deliveryId,
          actor: pending.actor,
        }
      : {
          ...jobBase(context, pull),
          kind: "pr_labeled",
          label: pending.label,
          deliveryId,
          actor: pending.actor,
        };
  await deps.queue.send(job, {
    groupId: reviewJobGroupId({ repo, prNumber: pull.number }),
    dedupeId: deliveryId,
  });
  context.counts.pendingReviewsQueued += 1;
  deps.log("reconcile: queued a review someone asked for that no run took on", {
    repo,
    prNumber: pull.number,
    kind: pending.kind,
    origin: pending.origin,
  });
}

/** How often a wait for CI is checked again, at most: the reconcile interval is usually longer. */
const CHECKS_RECHECK_MS = 5 * 60_000;

/**
 * A PR whose review waits for CI on its head (NIC-1078): a check job is queued, as the gateway
 * queues one when a check finishes, so the prepare step reads the checks again. That catches a
 * missed webhook, a fork's PR (GitHub names no PR in its check events), CI that only sets commit
 * statuses, and a wait that timed out. One per head per five minutes: the delivery ID, and the
 * dispatcher's execution name made from it, repeat within that time. A wait on a failed check is
 * checked again only within the lookback window: its re-run's webhook is what ends it, and an
 * old failing PR isn't read every interval.
 */
async function queueChecks(
  context: RepoContext,
  pull: OpenPull,
  waiting: ChecksWaitRow,
): Promise<boolean> {
  const now = (context.deps.now?.() ?? new Date()).getTime();
  if (waiting.state !== "pending" && now - waiting.since.getTime() > context.deps.lookbackMs) {
    return false;
  }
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
    pendingReviewsQueued: "PendingReviewsQueued",
    pendingReviewsDropped: "PendingReviewsDropped",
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
