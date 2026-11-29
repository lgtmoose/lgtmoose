import { pullRequestDispatches } from "@lgtmoose/db";
import { sql, type SQL } from "drizzle-orm";
import type { CarriedReview } from "./ports.js";

/**
 * How a review someone asked for is kept on `pull_request_dispatches` (NIC-1204), so a push that
 * supersedes its run doesn't lose it. The run store and the dispatcher both write it, by the one
 * rule here, each write a single guarded statement (compare-and-set), never a read then a write:
 *
 * - **What's held:** a real request only: `@lgtmoose review` or `full review` (`command`), or a
 *   person adding the repo's review label (`label`). The dispatcher can't read the repo's config,
 *   so it holds commands only; the prepare step holds the label once its gate let it through.
 * - **What replaces it** (`replaces`): a command replaces a command at least as strong
 *   (`full_review` over `review`, never the other way), newest winning a tie, and a label's
 *   request only when stronger (a full review). A label's request replaces only the same label's.
 * - **Who holds it:** one execution at a time. A new request (the dispatcher's) holds it for the
 *   execution about to run it. Any other write states the holder it expects (`heldBy`): the
 *   prepare step re-holds only what nothing, it, or the holder it read holds, so a late,
 *   superseded execution can't take it back. A run that reviews the head as asked (a full review
 *   for a full review) takes it over from the holder it read as it starts, so its finish
 *   releases it, whatever started that run.
 * - **Release:** by its holder only, and only for a run whose own finish changed its row.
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

const strength = (kind: CarriedReview["kind"]) => (kind === "full_review" ? 2 : 1);

/**
 * Whether `next` replaces what's held (the rule above), whoever holds it. Undefined `held`
 * (nothing held, or nothing this version reads) is replaced.
 */
export function replaces(held: CarriedReview | undefined, next: CarriedReview): boolean {
  if (held === undefined) return true;
  if (next.origin === "label") {
    return held.origin === "label" && held.label.toLowerCase() === next.label.toLowerCase();
  }
  if (held.origin === "command") return strength(next.kind) >= strength(held.kind);
  return strength(next.kind) > strength(held.kind);
}

/** `replaces`, as a condition on the pull request's `pull_request_dispatches` row. */
export function replacesCondition(next: CarriedReview): SQL {
  const table = pullRequestDispatches;
  const held = sql`(case ${table.carriedReview} when 'full_review' then 2 else 1 end)`;
  const wanted = strength(next.kind);
  const byOrigin =
    next.origin === "label"
      ? sql`(${table.carriedReviewOrigin} = 'label' and lower(${table.carriedReviewLabel}) = ${next.label.toLowerCase()})`
      : sql`((${table.carriedReviewOrigin} = 'command' and ${held} <= ${wanted}) or (${table.carriedReviewOrigin} = 'label' and ${held} < ${wanted}))`;
  return sql`(${table.carriedReview} is null or ${table.carriedReviewOrigin} is null or ${byOrigin})`;
}

/**
 * The compare-and-set a re-hold writes under: nothing is held, or what's held is held by `holder`
 * itself or by `heldBy`, the holder it read; and `next` replaces it.
 */
export function rehold(
  held: (CarriedReview & { holder: string }) | undefined,
  next: CarriedReview,
  holder: string,
  heldBy?: string,
): boolean {
  if (held === undefined) return true;
  if (held.holder !== holder && held.holder !== heldBy) return false;
  return replaces(held, next);
}

/** `rehold`, as a condition on the pull request's `pull_request_dispatches` row. */
export function reholdCondition(next: CarriedReview, holder: string, heldBy?: string): SQL {
  const table = pullRequestDispatches;
  const holders =
    heldBy === undefined
      ? sql`${table.carriedReviewExecution} = ${holder}`
      : sql`${table.carriedReviewExecution} in (${holder}, ${heldBy})`;
  return sql`(${table.carriedReview} is null or (${holders} and ${replacesCondition(next)}))`;
}

/**
 * Whether a run of `full` kind does what `held` asked: a full review does anything; any other
 * run only a plain review.
 */
export function fulfils(held: CarriedReview["kind"], full: boolean): boolean {
  return full || held === "review";
}
