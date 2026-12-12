import type { FindingRecord, RunDecisionRecord } from "./ports.js";

/** The most runs `RunStore.reviewHistory` reads: far more than one approval cycle has. */
export const REVIEW_HISTORY_LIMIT = 50;

/** One of a PR's posted runs that reviewed code, as `RunStore.reviewHistory` gives it. */
export interface ReviewHistoryEntry {
  kind: "first" | "incremental" | "full";
  /** What it decided; undefined for a run from before decisions were kept. */
  decision: RunDecisionRecord["outcome"] | undefined;
}

export interface FullBeforeApprovalInput {
  /** The lines the PR changes (`PullRequest.changedLines`); undefined when GitHub didn't say. */
  changedLines: number | undefined;
  /** `review.full_before_approval_lines`: a PR changing this many lines is large. 0: off. */
  largeLines: number;
  /** The PR's posted code runs, newest first; undefined when the store can't tell. */
  history: readonly ReviewHistoryEntry[] | undefined;
  /** The PR's open and outdated findings, as prepare reads them. */
  findings: readonly Pick<FindingRecord, "id" | "severity" | "path" | "status">[];
  /** Findings this run may close whatever its review reads: recheck targets and replied ones. */
  closable: ReadonlySet<string>;
  /** Files whose PR change hasn't moved since their last review (`PreparedReview.unchanged`). */
  unchanged: ReadonlySet<string>;
}

/** A PR changing at least `largeLines` lines is large; 0 turns it off, and unknown isn't. */
export function isLargePr(changedLines: number | undefined, largeLines: number): boolean {
  return largeLines > 0 && changedLines !== undefined && changedLines >= largeLines;
}

/**
 * Whether a run that would review a large PR incrementally reviews the whole PR instead
 * (NIC-1643), so it never approves on reads of code that moved on since. All of these hold:
 *
 * - the PR changes at least `largeLines` lines;
 * - its last posted code run was incremental, so code it last read in full has moved on;
 * - that run didn't approve: a PR approved already isn't upgraded again on each push;
 * - no full review (`full review`, or one made full here) ran since the PR's last approval, so
 *   it happens at most once between approvals;
 * - the run could approve: no open blocking or should-fix finding is stuck, that is, on a file
 *   whose change hasn't moved since its last review, with no recheck or reply to close it. Such
 *   a finding stays open (its line can't go, nothing reads it), so the run can't approve.
 *
 * Anything it can't tell (no line count, no history) leaves the run as it was.
 */
export function fullBeforeApproval(input: FullBeforeApprovalInput): boolean {
  const { history } = input;
  if (!isLargePr(input.changedLines, input.largeLines)) return false;
  const last = history?.[0];
  if (history === undefined || last === undefined) return false;
  if (last.kind !== "incremental" || last.decision === "approve") return false;
  const approved = history.findIndex((entry) => entry.decision === "approve");
  const cycle = approved === -1 ? history : history.slice(0, approved);
  if (cycle.some((entry) => entry.kind === "full")) return false;
  return !input.findings.some(
    (finding) =>
      finding.status === "open" &&
      finding.severity !== "nit" &&
      input.unchanged.has(finding.path) &&
      !input.closable.has(finding.id),
  );
}
