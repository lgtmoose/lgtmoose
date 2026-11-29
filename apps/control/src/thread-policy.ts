import { INJECTION_CATEGORY, isProtectedCategory, type Severity } from "@lgtmoose/core";

/**
 * Who may clear a finding by resolving its review thread. Resolving a thread takes its finding
 * out of the decision, so for findings that hold a merge it can't be self-service: a blocking
 * finding, or one in a protected category, counts as resolved only when someone other than
 * the PR's author, with write access or higher on the repository, resolved it. Anyone may
 * resolve a should_fix or nit finding, the author included.
 */

/** A login's permission on a repository, as GitHub's collaborators API reports it. */
export type Permission = "admin" | "maintain" | "write" | "triage" | "read" | "none";

const RANK: Record<Permission, number> = {
  admin: 5,
  maintain: 4,
  write: 3,
  triage: 2,
  read: 1,
  none: 0,
};

/** GitHub's permission text as a `Permission`; anything else is `none`. */
export function toPermission(value: string | undefined): Permission {
  return value !== undefined && Object.hasOwn(RANK, value) ? (value as Permission) : "none";
}

/** Whether resolving this finding's thread needs a trusted resolver. */
export function needsTrustedResolver(finding: {
  severity: Severity;
  ruleCategory: string;
}): boolean {
  return finding.severity === "blocking" || isProtectedCategory(finding.ruleCategory);
}

/** Why a resolution doesn't count, or undefined when it does. */
export type HeldReason = "author" | "unknown_resolver" | "no_write_access";

/**
 * Findings the PR's author can never clear, whatever `decline.blocking_by` says: a protected
 * category, and the injection detector's `prompt_injection` (NIC-1203).
 */
export function authorNeverClears(ruleCategory: string): boolean {
  return isProtectedCategory(ruleCategory) || ruleCategory === INJECTION_CATEGORY;
}

/**
 * Whether the PR's author may clear this finding: never for one `authorNeverClears`, and for a
 * blocking one only when the repository lists them in `decline.blocking_by` (NIC-1203), read at
 * the default branch's tip, for a PR based on it. `declineBlockingBy` is lowercased, as the repo
 * config stores it; callers pass nothing (nobody) for a PR based elsewhere.
 */
export function authorMayClear(
  finding: { ruleCategory: string },
  prAuthor: string,
  declineBlockingBy: readonly string[],
): boolean {
  if (authorNeverClears(finding.ruleCategory)) return false;
  return declineBlockingBy.includes(prAuthor.toLowerCase());
}

/**
 * Where the PR's author stands with `decline.blocking_by`, for what a refusal says (NIC-1203):
 * listed, unlisted, on a PR not based on the default branch, on one whose base isn't known yet,
 * or with the list unread.
 */
export type DeclineStanding = "listed" | "unlisted" | "other_base" | "unknown_base" | "unread";

export function declineStanding(
  prAuthor: string,
  baseIsDefault: boolean | null | undefined,
  declineBlockingBy: readonly string[] | undefined,
): DeclineStanding {
  if (baseIsDefault === false) return "other_base";
  if (baseIsDefault !== true) return "unknown_base";
  if (declineBlockingBy === undefined) return "unread";
  return declineBlockingBy.includes(prAuthor.toLowerCase()) ? "listed" : "unlisted";
}

/**
 * The sentence a refusal adds about `decline.blocking_by`, or undefined where it has nothing to
 * add: the author is listed already, or the list couldn't be read (said separately).
 */
export function declineHint(standing: DeclineStanding): string | undefined {
  switch (standing) {
    case "unlisted":
      return "The repository can also name its author in `decline.blocking_by` in `.lgtmoose.yaml` on its default branch.";
    case "other_base":
      return "`decline.blocking_by` applies only to pull requests based on the default branch, and this one isn't.";
    case "unknown_base":
      return "This pull request's base isn't known yet, so `decline.blocking_by` can't apply; it is after its next review.";
    case "listed":
    case "unread":
      return undefined;
  }
}

/** `text`, then `hint` as a further sentence when there is one. */
export function withHint(text: string, hint: string | undefined): string {
  return hint === undefined ? text : `${text} ${hint}`;
}

/**
 * Whether a resolution by `resolver` counts for this finding: always for one that doesn't need
 * a trusted resolver; otherwise only for someone known with write access or higher, and other
 * than the PR's author unless `authorMayClear` lets them. `permission` is read only when it's
 * needed (GitHub logins are case-insensitive).
 */
export async function resolutionHeld(
  finding: { severity: Severity; ruleCategory: string },
  resolver: string | undefined,
  prAuthor: string,
  permission: (login: string) => Promise<Permission>,
  declineBlockingBy: readonly string[] = [],
): Promise<HeldReason | undefined> {
  if (!needsTrustedResolver(finding)) return undefined;
  if (resolver === undefined || resolver === "") return "unknown_resolver";
  if (
    resolver.toLowerCase() === prAuthor.toLowerCase() &&
    !authorMayClear(finding, prAuthor, declineBlockingBy)
  ) {
    return "author";
  }
  return RANK[await permission(resolver)] >= RANK.write ? undefined : "no_write_access";
}
