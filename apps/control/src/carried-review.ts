import type { CarriedReview } from "./ports.js";

/**
 * How a review someone asked for is kept on `pull_request_dispatches` (NIC-1204), so a push that
 * supersedes its run doesn't lose it. The run store and the dispatcher both write it; these keep
 * the columns and the type the same in both.
 */

/** A carried review dropped: every column of it, as one `set`. */
export const NO_CARRIED_REVIEW = {
  carriedReview: null,
  carriedReviewOrigin: null,
  carriedReviewLabel: null,
  carriedReviewActor: null,
  carriedReviewExecution: null,
} as const;

/** The columns that hold `request` for the execution `holder`. */
export function carriedColumns(request: CarriedReview, holder: string) {
  return {
    carriedReview: request.kind,
    carriedReviewOrigin: request.origin,
    carriedReviewLabel: request.origin === "label" ? request.label : null,
    carriedReviewActor: request.actor ?? null,
    carriedReviewExecution: holder,
  };
}

/** The carried review a row holds, or undefined for none or one this version can't read. */
export function carriedFrom(row: {
  kind: string | null;
  origin: string | null;
  label: string | null;
  actor: string | null;
}): CarriedReview | undefined {
  const actor = row.actor === null ? {} : { actor: row.actor };
  if (row.origin === "command" && (row.kind === "review" || row.kind === "full_review")) {
    return { origin: "command", kind: row.kind, ...actor };
  }
  if (row.origin === "label" && row.kind === "review" && row.label !== null) {
    return { origin: "label", kind: "review", label: row.label, ...actor };
  }
  return undefined;
}
