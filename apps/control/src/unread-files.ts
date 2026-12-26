import {
  reviewedBlobOf,
  runKeys,
  type PreparedReview,
  type ReviewedBlob,
} from "@lgtmoose/pipeline";
import type { ControlDeps, RunRecord } from "./ports.js";
import { readManifest } from "./prepare.js";

/** A file's version on both sides of the PR's diff. */
interface Version {
  path: string;
  oldBlob: string | undefined;
  newBlob: string | undefined;
}

const versionOf = (file: Version) =>
  JSON.stringify([file.path, reviewedBlobOf(file) ?? null, file.oldBlob ?? null]);
const recorded = (file: Pick<ReviewedBlob, "path" | "blobSha" | "baseBlobSha">) =>
  JSON.stringify([file.path, file.blobSha, file.baseBlobSha ?? null]);

/** What the reviews of a commit say of the files this run plans (`skippedUnread`). */
export interface UnreadFiles {
  /** Planned now, skipped by an earlier review of the commit, and read by none. */
  files: string[];
  /**
   * The commit's newest review is incomplete only for files like these, and none is left: the
   * complete review before it stands.
   */
  settled: boolean;
}

/**
 * The files of the commit nobody read because its review skipped them, and this plan doesn't: the
 * config, `.gitattributes`, the default skips or what the base's `package.json` scripts write
 * changed since (NIC-2604). Only those a complete
 * review of this very commit skipped count. Not one some review of it read, by its record or, for a
 * complete review, by its plan: a file whose findings went past the limit has no record, though
 * it was read. A moved file isn't read by any reviewer.
 *
 * None when a complete review's manifest is gone or unreadable, since what it skipped can't be told.
 */
export async function skippedUnread(
  deps: Pick<ControlDeps, "runs" | "store" | "log">,
  run: Pick<RunRecord, "runId" | "pullRequestId">,
  planned: Pick<PreparedReview, "pr" | "plan" | "done" | "mergeBase">,
  reviewed: readonly ReviewedBlob[],
): Promise<UnreadFiles> {
  const none: UnreadFiles = { files: [], settled: false };
  const done = new Set(planned.done.map((entry) => entry.path));
  const read = new Set(reviewed.map(recorded));
  const left = planned.plan.files.filter(
    ({ file, depth }) => depth !== "move" && !done.has(file.path) && !read.has(versionOf(file)),
  );
  const reviews = (await deps.runs.reviewsAt?.(run.pullRequestId, planned.pr.headSha)) ?? [];
  const newest = reviews[0];
  // Nothing to look for: the usual case.
  if (newest === undefined || (left.length === 0 && newest.skippedUnread !== true)) return none;
  const skipped = new Set<string>();
  let base: string | undefined;
  for (const { runId, complete } of reviews) {
    for (const file of (await deps.runs.filesOf?.(runId)) ?? []) read.add(recorded(file));
    if (!complete) continue;
    let review: PreparedReview;
    try {
      const text = await deps.store.getText(runKeys(runId).prepared);
      if (text === undefined) throw new Error("its manifest is gone");
      ({ review } = readManifest(text));
    } catch (error) {
      deps.log("can't tell which files an earlier review skipped", {
        runId: run.runId,
        earlier: runId,
        error: error instanceof Error ? error.message : String(error),
      });
      return none;
    }
    const { plan, mergeBase } = review;
    base ??= mergeBase;
    for (const { file } of plan.files) read.add(versionOf(file));
    for (const { file } of plan.skipped) skipped.add(versionOf(file));
  }
  const files = left
    .map(({ file }) => ({ path: file.path, version: versionOf(file) }))
    .filter(({ version }) => skipped.has(version) && !read.has(version))
    .map(({ path }) => path);
  return {
    files,
    settled: files.length === 0 && newest.skippedUnread === true && base === planned.mergeBase,
  };
}
