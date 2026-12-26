import { runKeys, type PullReader, type PullRequest, type PullTarget } from "@lgtmoose/pipeline";
import type { ControlDeps, HeadRun } from "./ports.js";
import { readManifest } from "./prepare.js";

/**
 * Whether the PR's diff is still the one an earlier run at this head saw (NIC-2363): at the same
 * head it depends only on the merge base with the PR's base. So a push to the base alone never
 * changes it. False when that can't be told, such as for a commit GitHub no longer has: an earlier
 * result never stands on a guess.
 */
export async function sameDiff(
  deps: Pick<ControlDeps, "log"> & { store: Pick<ControlDeps["store"], "getText"> },
  reader: Pick<PullReader, "mergeBase">,
  target: PullTarget,
  earlier: HeadRun,
  pr: Pick<PullRequest, "headSha" | "baseSha">,
): Promise<boolean> {
  try {
    const then = earlier.baseSha ?? (await baseInManifest(deps, earlier.runId));
    if (then === pr.baseSha) return true;
    if (then === undefined || reader.mergeBase === undefined) return false;
    const [before, now] = await Promise.all([
      reader.mergeBase(target, then, pr.headSha),
      reader.mergeBase(target, pr.baseSha, pr.headSha),
    ]);
    return before === now;
  } catch (error) {
    deps.log("the diff can't be compared with an earlier run's: taken as changed", {
      earlier: earlier.runId,
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}

/** The base of a run from before `review_runs.base_sha`, while its manifest is kept. */
async function baseInManifest(
  deps: { store: Pick<ControlDeps["store"], "getText"> },
  runId: string,
): Promise<string | undefined> {
  const text = await deps.store.getText(runKeys(runId).prepared);
  return text === undefined ? undefined : readManifest(text).review.pr.baseSha;
}

/**
 * Whether a complete full review at this head read the diff the PR has now (NIC-1643, NIC-2363).
 * Config and rule files that changed on the base since don't count, unlike for a review of an
 * earlier head (`earlierFullReview`): they apply from the next review (NIC-2602). Comparing them
 * would hold a PR that's already approved, at its next decision, until someone asks for a full
 * review.
 * Undefined without a store that can tell.
 */
export async function fullReviewOfDiff(
  deps: Pick<ControlDeps, "runs" | "store" | "log">,
  reader: Pick<PullReader, "mergeBase">,
  target: PullTarget,
  pullRequestId: string,
  pr: Pick<PullRequest, "headSha" | "baseSha">,
): Promise<boolean | undefined> {
  const runs = await deps.runs.fullReviewsAt?.(pullRequestId, pr.headSha);
  if (runs === undefined) return undefined;
  for (const run of runs) if (await sameDiff(deps, reader, target, run, pr)) return true;
  return false;
}
