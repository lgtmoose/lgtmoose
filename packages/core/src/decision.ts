import { parseRepoConfig, type RepoConfig } from "@lgtmoose/config";
import { isSeverity, type Severity } from "./severity.js";

/** The review event posted to GitHub. */
export type ReviewEvent = "APPROVE" | "REQUEST_CHANGES" | "COMMENT";

/**
 * The check-run conclusions the decision uses. `action_required` asks a person to look (the
 * review didn't finish, something tried to steer it, or the PR's head moved). No decision gives
 * `skipped`: it passes a required check, and a force-push can go back to the commit (NIC-2099).
 */
export type CheckConclusion = "success" | "failure" | "neutral" | "action_required" | "skipped";

/** What the decision came to. `skipped` means the head moved during the run. */
export type DecisionOutcome = "approve" | "request_changes" | "comment" | "skipped";

/** What keeps a review from approving, apart from open findings. */
export type HoldReason =
  | "incomplete"
  | "prompt_injection"
  | "approve_disabled"
  | "draft"
  | "full_review_required"
  | "human_approval_required";

/**
 * A finding still open on the PR. Only the severity matters here; findings from other
 * reviewers (verified, from M5) can carry their own fields, such as a source, and are counted
 * the same way.
 */
export interface OpenFinding {
  severity: Severity;
  /**
   * A should-fix that only ever holds approval, whatever `gate.fail_on` says (NIC-2364): a
   * ticket's missing requirement, which nobody can decline, or a failed `warning` check, whose
   * mode says it doesn't block. Left out: false.
   */
  onlyHolds?: boolean;
}

/** The parts of `.lgtmoose.yaml` the decision reads. */
export type DecisionConfig = Pick<RepoConfig, "gate" | "labels">;

export interface DecisionContext {
  /** Every batch was reviewed. False when one failed or was left out, so nothing can approve. */
  complete: boolean;
  /** A prompt-injection attempt was flagged during the run. Never approve then. */
  injectionFlagged: boolean;
  /** The PR's head SHA moved while the run was going; its result is about an old commit. */
  headMoved: boolean;
  /**
   * The PR is a draft now (NIC-2113): a clean result comments instead of approving, until it's
   * marked ready and the decision is made again. Left out: false.
   */
  draft?: boolean;
  /**
   * A large PR whose head no full review has read (NIC-1643): a clean result comments instead
   * of approving, until a full review of the head decides. Left out: false.
   */
  fullReviewRequired?: boolean;
  /**
   * The PR matches `gate.human_approval` (NIC-1983): a clean result comments instead of
   * approving, and a person approves. Left out: false.
   */
  humanApprovalRequired?: boolean;
}

export interface FindingCounts {
  blocking: number;
  should_fix: number;
  nit: number;
}

export interface ReviewDecision {
  outcome: DecisionOutcome;
  /** The review event to post. */
  event: ReviewEvent;
  /**
   * The one status label to set (the other two are removed). Undefined when the decision was
   * skipped: labels are left alone, since they describe the newer head.
   */
  label: string | undefined;
  /** The check-run conclusion. Undefined when `gate.check_run` is `off`: post no check run. */
  conclusion: CheckConclusion | undefined;
  /**
   * What kept the review from approving, or would have: an incomplete run, a flagged
   * prompt-injection attempt, `gate.approve: false`. Listed whatever the findings, for the
   * summary. Empty when the decision was skipped.
   */
  holds: HoldReason[];
  counts: FindingCounts;
}

/** The gate and labels of an empty `.lgtmoose.yaml`, for callers without a repo config. */
export const DEFAULT_DECISION_CONFIG: DecisionConfig = (() => {
  const { gate, labels } = parseRepoConfig({});
  return { gate, labels };
})();

/**
 * Counts open findings by severity. A severity it doesn't know (a bad row, a new source) throws
 * rather than being left out, which could let the review approve.
 */
export function countFindings(findings: readonly OpenFinding[]): FindingCounts {
  const counts: FindingCounts = { blocking: 0, should_fix: 0, nit: 0 };
  for (const finding of findings) {
    const severity: unknown = finding.severity;
    if (!isSeverity(severity)) throw new TypeError(`Unknown finding severity: ${String(severity)}`);
    counts[severity] += 1;
  }
  return counts;
}

/**
 * What the check reports under the gate setting: an optional gate never fails or holds a
 * merge, so anything short of success becomes neutral; `off` posts no check.
 */
function forGate(
  conclusion: CheckConclusion,
  checkRun: DecisionConfig["gate"]["check_run"],
): CheckConclusion | undefined {
  if (checkRun === "off") return undefined;
  if (checkRun === "optional" && conclusion !== "success") return "neutral";
  return conclusion;
}

/**
 * The review decision, a pure function of the findings still open on the PR (ours and verified
 * ones from other reviewers) and how the run went. The model never decides this.
 *
 * - Any open blocking finding: REQUEST_CHANGES, the changes label, a failing check.
 * - Otherwise any open should-fix finding: COMMENT, the pending label, a neutral check (a real
 *   problem, but not one that blocks the merge). The label follows the decision: a comment never
 *   sets the changes label, which says the merge is held.
 * - Otherwise APPROVE, the approved label and a passing check. Nits never block.
 *
 * With `gate.fail_on: should_fix` (NIC-2364) an open should-fix finding is decided as a blocking
 * one is, so there's one way to fail: the review, the label and the check all say it. It's still
 * counted as should-fix. One marked `onlyHolds` is decided as without the setting.
 *
 * It never approves when the review is incomplete or a prompt-injection attempt was flagged.
 * Without blocking findings those post COMMENT with the pending label and a check that asks a
 * person to look (`action_required`). With `gate.approve: false` a clean review posts COMMENT
 * instead of APPROVE but keeps the approved label and a passing check. When the head moved
 * during the run, the decision is skipped: the post is a COMMENT, labels are left alone and the
 * check asks a person to look (`action_required`), never passing the old commit.
 *
 * `fullReviewRequired` (NIC-1643): a clean result that would approve posts COMMENT with the
 * pending label and a check that asks a person to look (`action_required`) instead, holding
 * `full_review_required`, so a required check holds the merge until a full review of the head
 * decides. With `gate.approve: false` too, the hold wins: not the approved label and a passing
 * check. It's listed only then: it changes nothing that findings or another hold already keep
 * from approving.
 *
 * `humanApprovalRequired` (NIC-1983): a clean result that would approve posts COMMENT with the
 * pending label instead, holding `human_approval_required`. Its check is neutral, not
 * `action_required`: a person's approval starts no run, so a required check would stay blocked
 * after it. The branch's required approvals hold the merge. It wins over `gate.approve: false`
 * and is listed as `full_review_required` is, only when it's what keeps the run from approving.
 * When both apply, `full_review_required` alone is listed and keeps its `action_required`: the
 * full review comes first, and its decision then holds for a person.
 *
 * `draft` (NIC-2113): a clean result that would approve is held as `fullReviewRequired` holds it,
 * with the same label and check, holding `draft`. It comes before the two above and is listed
 * without them: once the PR is ready, the decision is made again and says which still applies.
 *
 * `gate.check_run: optional` turns failing and held checks into neutral ones; `off` posts no
 * check run. `gate.nit_cap` limits how many nits are posted; it doesn't affect the decision.
 */
export function decide(
  openFindings: readonly OpenFinding[],
  context: DecisionContext,
  config: DecisionConfig = DEFAULT_DECISION_CONFIG,
): ReviewDecision {
  const counts = countFindings(openFindings);
  const { gate, labels } = config;
  const result = (
    outcome: DecisionOutcome,
    event: ReviewEvent,
    label: string | undefined,
    conclusion: CheckConclusion,
    holds: HoldReason[],
  ): ReviewDecision => ({
    outcome,
    event,
    label,
    conclusion: forGate(conclusion, gate.check_run),
    holds,
    counts,
  });

  if (context.headMoved) return result("skipped", "COMMENT", undefined, "action_required", []);

  const holds: HoldReason[] = [];
  if (!context.complete) holds.push("incomplete");
  if (context.injectionFlagged) holds.push("prompt_injection");
  const held = holds.length > 0;
  if (!gate.approve) holds.push("approve_disabled");

  const shouldFixFails =
    gate.fail_on === "should_fix" &&
    openFindings.some(({ severity, onlyHolds }) => severity === "should_fix" && onlyHolds !== true);
  if (counts.blocking > 0 || shouldFixFails) {
    return result("request_changes", "REQUEST_CHANGES", labels.changes, "failure", holds);
  }
  if (counts.should_fix > 0) {
    const conclusion = held ? "action_required" : "neutral";
    return result("comment", "COMMENT", labels.pending, conclusion, holds);
  }
  if (held) return result("comment", "COMMENT", labels.pending, "action_required", holds);
  if (context.draft === true || context.fullReviewRequired === true) {
    return result("comment", "COMMENT", labels.pending, "action_required", [
      ...holds,
      context.draft === true ? "draft" : "full_review_required",
    ]);
  }
  if (context.humanApprovalRequired === true) {
    return result("comment", "COMMENT", labels.pending, "neutral", [
      ...holds,
      "human_approval_required",
    ]);
  }
  const event = gate.approve ? "APPROVE" : "COMMENT";
  return result("approve", event, labels.approved, "success", holds);
}
