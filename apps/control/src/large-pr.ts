import type { FullBeforeApproval, RepoConfig } from "@lgtmoose/config";

type ReviewSettings = Pick<
  RepoConfig["review"],
  "full_before_approval" | "full_before_approval_lines"
>;

/** When a large PR of the repository needs a full review: its own setting, else the deployment's. */
export function fullBeforeApprovalOf(
  review: ReviewSettings,
  deployment: FullBeforeApproval | undefined,
): FullBeforeApproval {
  return review.full_before_approval ?? deployment ?? "always";
}

/** From how many changed lines a PR is large; 0 for never, also from an older manifest. */
export function largeLinesOf(
  review: ReviewSettings,
  deployment: FullBeforeApproval | undefined,
): number {
  if (fullBeforeApprovalOf(review, deployment) === "never") return 0;
  return review.full_before_approval_lines ?? 0;
}
