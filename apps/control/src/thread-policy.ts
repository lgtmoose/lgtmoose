import { INJECTION_CATEGORY, isProtectedCategory, type Severity } from "@lgtmoose/core";

/**
 * Who may clear a finding by resolving its review thread. Resolving a thread takes its finding
 * out of the decision, so for findings that hold a merge it can't be self-service: a blocking
 * finding, or one in a protected category, counts as resolved only when someone other than
 * the PR's author, with write access or higher on the repository, resolved it. Anyone may
 * resolve a should_fix or nit finding, the author included.
 *
 * One exception (NIC-1203): a repository may name authors in `decline.blocking_by`, checked
 * live (`author-decline.ts`), who may then clear a blocking finding on their own PR, with write
 * access, when the PR is based on the default branch. Never a protected category or a
 * `prompt_injection` finding (`authorNeverClears`), whatever the list says.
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
export type HeldReason =
  | "author"
  | "unknown_resolver"
  | "no_write_access"
  /** The PR's author, without write access: both rules hold it. */
  | "author_without_write_access";

/**
 * Findings the PR's author can never clear, whatever `decline.blocking_by` says: a protected
 * category, and the injection detector's `prompt_injection` (NIC-1203).
 */
export function authorNeverClears(ruleCategory: string): boolean {
  return isProtectedCategory(ruleCategory) || ruleCategory === INJECTION_CATEGORY;
}

/**
 * What a refusal says when the PR's author has no write access (NIC-1203): both reasons, since
 * write access alone wouldn't be enough unless the repository lists them (never for a protected
 * or `prompt_injection` finding). `verb` is how they tried: "decline", "ignore".
 */
export function authorWithoutWriteAccess(ruleCategory: string, verb: string): string {
  const author = authorNeverClears(ruleCategory)
    ? "and in a protected category the pull request's author can't, even with it"
    : "and the pull request's author would also need the repository to list them in `decline.blocking_by`";
  return `Only someone with write access can ${verb} this finding, ${author}.`;
}

/**
 * Which rule held the PR's author's decline or resolution (NIC-1202), as the finding's
 * `needs_other_decline` detail: a protected or `prompt_injection` finding is never theirs, a
 * blocking one needs write access and `decline.blocking_by`. Undefined when it wasn't the author
 * that was held (someone without write access, or not known).
 */
export function authorDeclineDetail(
  ruleCategory: string,
  held: HeldReason,
): "blocking" | "protected" | "no_write_access" | undefined {
  if (held === "author") return authorNeverClears(ruleCategory) ? "protected" : "blocking";
  if (held === "author_without_write_access") {
    return authorNeverClears(ruleCategory) ? "protected" : "no_write_access";
  }
  return undefined;
}

/** `text`, then `hint` as a further sentence when there is one. */
export function withHint(text: string, hint: string | undefined): string {
  return hint === undefined ? text : `${text} ${hint}`;
}

/**
 * Whether a resolution by `resolver` counts for this finding: always for one that doesn't need
 * a trusted resolver; otherwise only for someone known with write access or higher, and other
 * than the PR's author, unless `authorAllowed` says the repository lets them clear a blocking
 * finding (`decline.blocking_by`, NIC-1203). One `authorNeverClears` is held for the author
 * before anything is read; then write access is checked, then the author list, so each is asked
 * for only when it could make the difference (GitHub logins are case-insensitive).
 */
export async function resolutionHeld(
  finding: { severity: Severity; ruleCategory: string },
  resolver: string | undefined,
  prAuthor: string,
  permission: (login: string) => Promise<Permission>,
  authorAllowed?: () => Promise<boolean>,
): Promise<HeldReason | undefined> {
  if (!needsTrustedResolver(finding)) return undefined;
  if (resolver === undefined || resolver === "") return "unknown_resolver";
  const isAuthor = resolver.toLowerCase() === prAuthor.toLowerCase();
  // Never the author's, whoever they are: no need to ask GitHub about them.
  if (isAuthor && authorNeverClears(finding.ruleCategory)) return "author";
  if (RANK[await permission(resolver)] < RANK.write) {
    return isAuthor ? "author_without_write_access" : "no_write_access";
  }
  if (!isAuthor) return undefined;
  return authorAllowed !== undefined && (await authorAllowed()) ? undefined : "author";
}
