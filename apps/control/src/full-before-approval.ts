import { createHash } from "node:crypto";
import { matchesGlob } from "node:path";
import type { RepoConfig } from "@lgtmoose/config";
import { SKIP_LABEL, isBotUser } from "@lgtmoose/core";
import type { Repo } from "@lgtmoose/git";
import {
  runKeys,
  type PreparedReview,
  type PullReader,
  type PullRequest,
  type PullTarget,
} from "@lgtmoose/pipeline";
import { fullReviewOfDiff } from "./base-change.js";
import type { WorkflowJob } from "./job.js";
import { largeLinesOf } from "./large-pr.js";
import type { ControlDeps, FullReviewFacts, RunRecord } from "./ports.js";
import { readManifest, type RunManifest } from "./prepare.js";

/**
 * A large PR is approved only after a full review of its head (NIC-1643). An incremental run
 * reads only what moved since the last review, so after a run of fixes on a large PR the rest
 * was last read before them. A run that would approve such a head comments instead, and says to
 * ask for `full review`; that review, or a later full one at the head, decides. An earlier full
 * review still counts while the PR's change is the same (NIC-2116, `earlierFullReview`).
 */

/** A PR changing at least `largeLines` lines is large; 0 turns it off, and unknown isn't. */
export function isLargePr(changedLines: number | undefined, largeLines: number): boolean {
  return largeLines > 0 && changedLines !== undefined && changedLines >= largeLines;
}

export interface FullReviewInput {
  /** The lines the PR changes (`PullRequest.changedLines`); undefined when GitHub didn't say. */
  changedLines: number | undefined;
  /** `largeLinesOf`. */
  largeLines: number;
  /**
   * This run read the whole PR at its head: a first or full review, not a claims-only run, or the
   * rest of one (`RestOf.root`, NIC-2568).
   */
  fullRun: boolean;
  /**
   * Whether an earlier posted full review (`RunStore.fullReviewsAt`) read this head
   * (`fullReviewOfDiff`). It counts only when it was complete (NIC-1733): every planned file was
   * read and nothing left the review incomplete. Undefined when the store can't tell.
   */
  readBefore: boolean | undefined;
}

/**
 * Whether the run's decision must hold approval for a full review: a large PR, a run that isn't
 * a full review, and no full review of this head on record. Anything it can't tell (no line
 * count, a store that can't say) leaves the decision as it was.
 */
export function fullReviewRequired(input: FullReviewInput): boolean {
  if (!isLargePr(input.changedLines, input.largeLines) || input.fullRun) return false;
  return input.readBefore === false;
}

/**
 * Whether the reconciler would queue this large PR's full review once nothing else holds approval
 * (`queueFullForApproval`), so the summary promises one only then (NIC-2607). `byHand`: not for this
 * PR. A bot's is one only when `autoReviewBots` lists the bot, which the post step can't see.
 * While reviews are paused, a spend cap stopped this run, or it can't be read, only `queues` is
 * false: that may be over by then.
 */
export async function fullReviewQueued(
  deps: Pick<ControlDeps, "runs" | "log">,
  {
    repo,
    number,
    pr,
    settings,
    capped,
  }: {
    repo: string;
    number: number;
    pr: Pick<PullRequest, "author" | "authorType" | "labels">;
    settings: RepoConfig["review"];
    capped: boolean;
  },
): Promise<{ queues: boolean; byHand?: true }> {
  const has = (label: string) =>
    (pr.labels ?? []).some((name) => name.toLowerCase() === label.toLowerCase());
  const unlabelled = settings.trigger === "label" && !settings.label_once && !has(settings.label);
  const bot = pr.authorType === "bot" || isBotUser({ login: pr.author });
  if (bot || has(SKIP_LABEL) || unlabelled) {
    return { queues: false, byHand: true };
  }
  if (capped) return { queues: false };
  try {
    return { queues: !(await deps.runs.paused(repo, number)) };
  } catch (error) {
    deps.log("the pause unread, no full review promised", {
      error: error instanceof Error ? error.message : String(error),
    });
    return { queues: false };
  }
}

/** `git diff-tree` with modes and whole IDs, whatever a `.gitmodules` in the checkout ignores. */
const TREE_DIFF = ["diff-tree", "-r", "-z", "--no-renames", "--ignore-submodules=none"] as const;

/** Files that can hold rules for reviewers, besides the config's `conventions`. */
const RULE_FILES = /(?:^|\/)(?:REVIEW|AGENTS|CLAUDE)\.md$|^rules\/[^/]+\.md$/;

/**
 * A SHA-256 of a repository's config, as JSON keeps it: without keys that are undefined, and
 * whatever order its keys are in. A key a later version adds changes it, but not
 * `review.full_before_approval` (NIC-2610): it changes no review, only which ones count.
 */
export function configSha256(config: RepoConfig): string {
  const review = { ...config.review, full_before_approval: undefined };
  const json = JSON.stringify({ ...config, review }, (_key, value: unknown) =>
    typeof value === "object" && value !== null && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1)))
      : value,
  );
  return createHash("sha256").update(json).digest("hex");
}

/** Whether a file that can hold rules for reviewers changed between two commits of the base. */
async function rulesChanged(
  repo: Repo,
  from: string,
  to: string,
  config: RepoConfig,
): Promise<boolean> {
  const paths = await repo.git([...TREE_DIFF, "--name-only", from, to]);
  return paths
    .split("\0")
    .some(
      (path) => RULE_FILES.test(path) || config.conventions.some((glob) => matchesGlob(path, glob)),
    );
}

/** What a review went by at its base: the branch, and the commit whose config and rules it read. */
export type ReviewRules = Pick<FullReviewFacts, "baseRef" | "baseSha" | "configSha256">;

/**
 * Why what an earlier run read, by `then`, doesn't count for a run at `pr`'s base with `config`, or
 * undefined when it does: another base branch, another config, or a file there that can hold rules
 * for reviewers changed. A fact that wasn't recorded differs. Throws when the commits can't be
 * compared: the caller must take that as a difference too. The one place these are compared:
 * for the last full review (`earlierFullReview`), for a review to finish (`restDiffers`) and for
 * work that never posted (`sameRules`).
 */
export async function rulesDiffer(
  repo: Repo,
  then: Partial<ReviewRules>,
  { pr, config }: { pr: Pick<PullRequest, "baseRef" | "baseSha">; config: RepoConfig },
): Promise<string | undefined> {
  if (then.baseRef !== pr.baseRef) return "the base branch is another one";
  if (then.configSha256 !== configSha256(config)) return "the repository's config changed";
  if (then.baseSha === undefined) return "the last review didn't record its base";
  // One the remote no longer has is skipped, and comparing with it throws.
  await repo.fetchCommits([then.baseSha]);
  return (await rulesChanged(repo, then.baseSha, pr.baseSha, config))
    ? "rules for reviewers changed on the base branch"
    : undefined;
}

/** A review's facts from its manifest, as `lastFullReview` gives them once it expired. */
export function factsOf({ pr, mergeBase, config }: PreparedReview): FullReviewFacts {
  const { headSha, baseSha, baseRef } = pr;
  return { headSha, baseSha, mergeBase, baseRef, configSha256: configSha256(config) };
}

/**
 * The PR's last complete full review, while it still counts at this run's head (NIC-2116), such as
 * after "Update branch": every file the PR changes has the same mode and content now as then, at
 * the head and at the merge base. It's always compared with that review itself, never with a run
 * between the two. Undefined, so the approval waits for a full review as before, when anything
 * differs or can't be told:
 *
 * - the review's manifest can't be read, or its commits are gone. One that expired is stood in for
 *   by what the database kept of it (NIC-2418), if it kept everything compared here;
 * - the PR has another base branch: it's a change to other code;
 * - the repository's config at the base changed (named checks, skipped paths, tiers, rule packs),
 *   or a file there that can hold rules for reviewers: that review went by the old ones.
 *
 * Other base changes don't count: a problem only they cause, in files the PR doesn't change, is
 * missed. A file the review skipped and this run wouldn't has no record as read: this run reads it.
 *
 * Whether a finding stopped counting since is left to the post step, which can close one itself
 * (`FindingStore.closedSinceFullReview`).
 */
export async function earlierFullReview(
  deps: Pick<ControlDeps, "runs" | "store" | "log" | "fullBeforeApproval">,
  repo: Repo,
  run: Pick<RunRecord, "runId" | "pullRequestId">,
  planned: PreparedReview,
): Promise<RunManifest["fullReviewOf"]> {
  const { pr, config, mergeBase } = planned;
  const largeLines = largeLinesOf(config.review, deps.fullBeforeApproval);
  if (!isLargePr(pr.changedLines, largeLines)) return undefined;
  const differs = (reason: string) => {
    deps.log("the last full review doesn't count at this head", { runId: run.runId, reason });
    return undefined;
  };
  try {
    const full = await deps.runs.lastFullReview?.(run.pullRequestId);
    if (full === undefined) return undefined;
    // Undefined only when the file is gone: a failed read throws.
    const text = await deps.store.getText(runKeys(full.runId).prepared);
    const then = text === undefined ? full.kept : factsOf(readManifest(text).review);
    if (then === undefined) return differs("its manifest is gone");
    const rules = await rulesDiffer(repo, then, planned);
    if (rules !== undefined) return differs(rules);
    // One the remote no longer has is skipped, and comparing with it throws.
    await repo.fetchCommits([then.headSha, then.mergeBase]);
    const change = (from: string, to: string) =>
      repo.git([...TREE_DIFF, "--raw", "--no-abbrev", from, to]);
    if ((await change(then.mergeBase, then.headSha)) !== (await change(mergeBase, pr.headSha))) {
      return differs("the PR's change isn't the same");
    }
    // Measured from where its reading started, when it only finished another review (NIC-2568).
    return { runId: full.restOf ?? full.runId, headSha: then.headSha };
  } catch (error) {
    return differs(error instanceof Error ? error.message : String(error));
  }
}

/**
 * Whether the approval we posted last still stands for this head: GitHub still has it as
 * APPROVED (it can be dismissed without a push) and it was submitted on this very commit, so a
 * repo that wants the latest push approved has it. Without a review ID (shadow mode) or a way
 * to read it, only a run at the same head counts; a failed read counts as not standing.
 */
export async function approvalStands(
  reader: PullReader,
  target: PullTarget,
  run: RunRecord,
  headSha: string,
): Promise<boolean> {
  if (run.lastReviewEvent !== "APPROVE") return false;
  if (run.lastReviewId === undefined || reader.review === undefined) {
    return run.lastReviewedSha === headSha;
  }
  try {
    const review = await reader.review(target, run.lastReviewId);
    return review.state === "APPROVED" && review.commitId === headSha;
  } catch {
    return false;
  }
}

/** Whether the job is only the approval gate's own: no command or label asks for a review in it. */
export function onlyForApproval(job: WorkflowJob): boolean {
  return (
    job.fullForApproval === true &&
    job.requested === undefined &&
    (job.carriedLabels ?? []).length === 0
  );
}

/**
 * Whether the approval gate's own full review (`WorkflowJob.fullForApproval`) has nothing left to
 * do (NIC-1738): a complete full review of its head was posted since it was queued, such as one
 * someone asked for. False, so the run reviews, when:
 *
 * - it also carries a review someone asked for: a command, or a label;
 * - the PR's last review isn't on GitHub (a shadow run's) or isn't known to be of this head;
 * - that review was an approval that no longer stands, or can't be read: dismissed since, ending
 *   the run would leave the PR unapproved. Any other review decided on the whole PR already.
 */
export async function gateReviewDone(
  deps: Pick<ControlDeps, "runs" | "store" | "log" | "shadow">,
  reader: PullReader,
  target: PullTarget,
  job: WorkflowJob,
  run: RunRecord,
  pr: Pick<PullRequest, "headSha" | "baseSha">,
): Promise<boolean> {
  const { headSha } = pr;
  if (!onlyForApproval(job)) return false;
  if ((await fullReviewOfDiff(deps, reader, target, run.pullRequestId, pr)) !== true) return false;
  if (run.lastReviewedSha !== headSha || run.lastReviewEvent === undefined) return false;
  if (deps.shadow !== true && run.reviewLive !== true) return false;
  if (run.lastReviewEvent !== "APPROVE") return true;
  // Live, an approval with no ID can't be looked up: it may have been dismissed.
  if (deps.shadow !== true && run.lastReviewId === undefined) return false;
  return approvalStands(reader, target, run, headSha);
}
