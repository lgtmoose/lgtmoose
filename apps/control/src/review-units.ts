import {
  allocateReviewUnits,
  computeReviewUnits,
  roundReviewUnits,
  type ZeroWorkOutcome,
} from "@lgtmoose/core";
import type { BatchAttempt } from "@lgtmoose/pipeline";
import type { RunManifest } from "./prepare.js";

/** Batch attempt record as passed to `runs.recordBatchCredentials`. */
export interface RecordedUsageBatch {
  index: number;
  role: string;
  attempts: (BatchAttempt & { reviewUnits?: number | undefined })[];
}

/**
 * Counts diff lines actually read across `batchIndices` (`changedLines` on planned files whose
 * batch ran a prompt and wasn't already covered in `prepared.done`).
 */
export function reviewLinesRead(
  manifest: Pick<RunManifest, "review">,
  batchIndices: ReadonlySet<number>,
): { totalLines: number; perBatch: Map<number, number> } {
  const done = new Set((manifest.review.done ?? []).map((entry) => entry.path));
  const plannedFiles = manifest.review.plan?.files ?? [];
  const fileLines = new Map(plannedFiles.map((entry) => [entry.file.path, entry.changedLines]));
  const perBatch = new Map<number, number>();
  let totalLines = 0;

  for (const job of manifest.review.jobs) {
    if (!batchIndices.has(job.index)) continue;
    if (job.prompt === undefined || job.skipped === true || job.done === true) {
      perBatch.set(job.index, 0);
      continue;
    }
    let lines = 0;
    for (const path of job.files ?? []) {
      if (!done.has(path)) lines += fileLines.get(path) ?? 0;
    }
    perBatch.set(job.index, lines);
    totalLines += lines;
  }

  return { totalLines, perBatch };
}

/**
 * Assigns normalized `reviewUnits` (`@lgtmoose/core`) across a run's recorded batches without
 * double-counting fixed run base overhead across multiple batches or across retry/fallback attempts.
 *
 * - Only the winning `reviewed` attempt in a batch receives units; `fell_back`, `failed`, and
 *   `busy` attempts always receive `0`.
 * - Executed `reviewer` batches share a single code-review calculation (`computeReviewUnits` over
 *   total `linesRead` for the run) distributed proportionally by each batch's `linesRead`.
 * - Auxiliary code-review batches (`verifier`, `recheck`, `ticketChecker`, `namedChecks`) add `0`
 *   when `reviewer` batches already consumed code-review units in the same run; when run
 *   standalone without `reviewer` batches (e.g., claims-only `recheck`), they share one
 *   lightweight `command` unit budget (`0.1`).
 * - The `walkthrough` (NIC-1641) always records `0`: it's part of a full review.
 * - Lightweight conversation batches (`replyJudge` = `0.05`, `explainer` = `0.1`,
 *   `verifyPlanner` = `0.1`) receive their fixed lightweight unit cost on their `reviewed` attempt.
 */
export function assignReviewUnits(
  manifest: Pick<RunManifest, "review" | "fromSha"> | undefined,
  batches: readonly RecordedUsageBatch[],
): RecordedUsageBatch[] {
  if (batches.length === 0) return [];

  const ownerByBatch = batches.map((batch) =>
    batch.attempts.findIndex((attempt) => attempt.outcome === "reviewed"),
  );

  const reviewerBatchIndices = new Set<number>();
  const reviewerPositions: number[] = [];
  const auxPositions: number[] = [];

  batches.forEach((batch, pos) => {
    if ((ownerByBatch[pos] ?? -1) === -1) return;
    if (batch.role === "reviewer") {
      reviewerBatchIndices.add(batch.index);
      reviewerPositions.push(pos);
    } else if (
      batch.role === "verifier" ||
      batch.role === "recheck" ||
      batch.role === "ticketChecker" ||
      batch.role === "namedChecks"
    ) {
      auxPositions.push(pos);
    }
  });

  const assignedByPos = new Map<number, number>();

  let codeUnits = 0;
  if (manifest !== undefined && reviewerPositions.length > 0) {
    const lines = reviewLinesRead(manifest, reviewerBatchIndices);
    codeUnits = computeReviewUnits({
      kind: manifest.fromSha !== undefined ? "incremental" : "full",
      linesRead: lines.totalLines,
    });
    const weights = reviewerPositions.map((pos) => {
      const batch = batches[pos];
      return batch === undefined ? 0 : (lines.perBatch.get(batch.index) ?? 0);
    });
    const shares = allocateReviewUnits(codeUnits, weights);
    reviewerPositions.forEach((pos, idx) => {
      assignedByPos.set(pos, shares[idx] ?? 0);
    });
  }

  if (codeUnits === 0 && auxPositions.length > 0) {
    const standaloneAuxUnits = computeReviewUnits({ kind: "command" });
    const shares = allocateReviewUnits(
      standaloneAuxUnits,
      auxPositions.map(() => 1),
    );
    auxPositions.forEach((pos, idx) => {
      assignedByPos.set(pos, shares[idx] ?? 0);
    });
  }

  batches.forEach((batch, pos) => {
    if ((ownerByBatch[pos] ?? -1) === -1) return;
    if (batch.role === "replyJudge") {
      assignedByPos.set(pos, computeReviewUnits({ kind: "reply_judgement" }));
    } else if (batch.role === "explainer") {
      assignedByPos.set(pos, computeReviewUnits({ kind: "explain" }));
    } else if (batch.role === "verifyPlanner") {
      assignedByPos.set(pos, computeReviewUnits({ kind: "command" }));
    }
  });

  return batches.map((batch, pos) => {
    const owner = ownerByBatch[pos] ?? -1;
    const units = assignedByPos.get(pos) ?? 0;
    return {
      index: batch.index,
      role: batch.role,
      attempts: batch.attempts.map((attempt, idx) => ({
        ...attempt,
        reviewUnits: idx === owner ? units : 0,
      })),
    };
  });
}

/** Explicit `0`-unit helper for non-executed / zero-work outcomes (`skipped`, `paused`, etc.). */
export function zeroWorkReviewUnits(outcome: ZeroWorkOutcome): number {
  return computeReviewUnits({ kind: outcome });
}

/** Sums `reviewUnits` across recorded batches rounded to 4 decimal places. */
export function sumRecordedReviewUnits(batches: readonly RecordedUsageBatch[]): number {
  let total = 0;
  for (const batch of batches) {
    for (const attempt of batch.attempts) {
      total += attempt.reviewUnits ?? 0;
    }
  }
  return roundReviewUnits(total);
}
