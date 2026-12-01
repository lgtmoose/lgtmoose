/**
 * Reading a person's org membership with their own GitHub token, as the dashboard's sign-in and
 * `lgtmoose auth claude --mine` both do. GitHub answers `/user/memberships/orgs/{org}` with a 404
 * both for someone who isn't a member and for a classic token that can't be shown memberships
 * (one whose scopes lack an org scope); the token's `X-OAuth-Scopes` tells them apart.
 */

/** The classic token scopes that let GitHub show org memberships (`user` includes them). */
export const ORG_SCOPES = ["read:org", "write:org", "admin:org", "user"] as const;

/** Whether `X-OAuth-Scopes` (a classic or OAuth token's) has an org scope. */
export function hasOrgScope(scopes: string): boolean {
  const granted = new Set(scopes.split(",").map((scope) => scope.trim()));
  return ORG_SCOPES.some((scope) => granted.has(scope));
}

/**
 * What a membership answer that isn't an active membership means: `unreadable` when the token is
 * a classic one without an org scope (it can't be shown memberships), else `none`. A token with
 * no `X-OAuth-Scopes` (a fine-grained or App token) is taken at its word.
 */
export function membershipRefusal(scopes: string | null): "none" | "unreadable" {
  if (scopes === null) return "none";
  return hasOrgScope(scopes) ? "none" : "unreadable";
}

/**
 * What a 403 from `/user/memberships/orgs/{org}` means. GitHub sends one when the token needs
 * SAML single sign-on authorized for the org (`X-GitHub-SSO`), when a rate limit ran out, when an
 * IP allow list or an OAuth app restriction refuses it, and for a classic token without an org
 * scope. Only the last is `unreadable`: the others are GitHub refusing, for a reason of its own.
 */
export function forbiddenMembership(answer: {
  sso: boolean;
  rateLimited: boolean;
  scopes: string | null;
}): "sso" | "rate_limited" | "unreadable" | "refused" {
  if (answer.sso) return "sso";
  if (answer.rateLimited) return "rate_limited";
  if (answer.scopes !== null && !hasOrgScope(answer.scopes)) return "unreadable";
  return "refused";
}
