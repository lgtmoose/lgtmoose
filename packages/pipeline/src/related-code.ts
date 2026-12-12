import type { RepoConfig } from "@lgtmoose/config";
import { hasTextAtHead, relatedFunctions, type FileDiff, type Repo } from "@lgtmoose/git";
import type { Plan } from "@lgtmoose/planner";
import type { RelatedCode } from "@lgtmoose/roles";

/** The head lines a file's diff adds. */
const addedLines = (file: FileDiff) =>
  file.hunks.flatMap((hunk) =>
    hunk.lines.flatMap((line) =>
      line.kind === "add" && line.newLine !== undefined ? [line.newLine] : [],
    ),
  );

/**
 * Where the push deleted lines: the head lines just before and just after each run of them in a
 * hunk (none on a side at the file's start or end). Only runs with a line `deletedSinceLastReview`
 * lists count, or every run when the file has no such list (it's read whole).
 */
function deletedAt(file: FileDiff): { before?: number; after?: number }[] {
  const wanted = file.deletedSinceLastReview;
  const gaps: { before?: number; after?: number }[] = [];
  for (const hunk of file.hunks) {
    let before: number | undefined;
    let pending = false;
    for (const line of hunk.lines) {
      if (line.kind === "del") {
        pending ||= wanted === undefined || wanted.includes(line.oldLine ?? 0);
        continue;
      }
      if (pending) {
        gaps.push({
          ...(before === undefined ? {} : { before }),
          ...(line.newLine === undefined ? {} : { after: line.newLine }),
        });
      }
      pending = false;
      before = line.newLine;
    }
    if (pending) gaps.push(before === undefined ? {} : { before });
  }
  return gaps;
}

/**
 * Related code (NIC-1657) for each batch, by batch index: on an incremental review
 * with `review.related_code` on, the functions in the reviewed files that the lines changed since
 * the last review call, or that call the functions they changed or deleted lines from
 * (`relatedFunctions`), each in
 * the batch that has its file. A file reviewed whole on an incremental run (never reviewed, or
 * its earlier commit is gone) counts all its added lines as changed. Only files read in full
 * take part. Empty on a full review or with the setting off, and when finding it throws: `log`
 * gets one line, and the review goes on as without the setting.
 */
export async function relatedCodeByBatch(
  repo: Repo,
  review: RelatedReview,
  log: (line: string) => void,
): Promise<Map<number, RelatedCode[]>> {
  try {
    return await findRelatedCode(repo, review);
  } catch (error) {
    log(`Related code skipped: ${error instanceof Error ? error.message : String(error)}`);
    return new Map();
  }
}

interface RelatedReview {
  kind: "full" | "incremental";
  config: Pick<RepoConfig, "review">;
  plan: Pick<Plan, "batches">;
  /** Files an earlier run reviewed: they're in no prompt. */
  done: ReadonlySet<string>;
}

async function findRelatedCode(
  repo: Repo,
  review: RelatedReview,
): Promise<Map<number, RelatedCode[]>> {
  const byBatch = new Map<number, RelatedCode[]>();
  if (review.kind !== "incremental" || !review.config.review.related_code) return byBatch;
  const batchOf = new Map<string, number>();
  const files: FileDiff[] = [];
  for (const batch of review.plan.batches) {
    for (const { file, depth } of batch.files) {
      if (depth !== "full" || !hasTextAtHead(file) || file.newBlob === undefined) continue;
      if (review.done.has(file.path)) continue;
      batchOf.set(file.path, batch.index);
      files.push(file);
    }
  }
  if (files.length === 0) return byBatch;
  const blobs = await repo.readBlobs(files.flatMap((file) => file.newBlob ?? []));
  const textOf = new Map(
    files.map((file) => [
      file.path,
      (blobs.get(file.newBlob ?? "")?.toString("utf8") ?? "").split("\n"),
    ]),
  );
  const related = relatedFunctions(
    files.map((file) => ({
      path: file.path,
      lines: textOf.get(file.path) ?? [],
      changed: file.changedSinceLastReview ?? addedLines(file),
      deleted: deletedAt(file),
    })),
  );
  for (const fn of related) {
    const index = batchOf.get(fn.path);
    if (index === undefined) continue;
    const text = (textOf.get(fn.path) ?? []).slice(fn.start - 1, fn.end);
    byBatch.set(index, [...(byBatch.get(index) ?? []), { ...fn, text }]);
  }
  return byBatch;
}
