import { forbiddenMembership, membershipRefusal } from "@lgtmoose/config";
import { z } from "zod";

/**
 * Who is storing or removing a personal token (NIC-1230): GitHub says, from the person's own
 * token, as for `lgtmoose findings`. The token must belong to a person (not an App or a bot). To
 * store, they must be an active member of one of the deploy config's `allowedOrgs`, or be one of
 * them (an allowed user account); to remove their own, they needn't be any more. The numeric user ID it returns is the only key a token is ever stored under: there
 * is no way to name someone else. The GitHub token is used for these calls and dropped.
 */

export interface GitHubIdentity {
  id: number;
  login: string;
}

/** Thrown for anything the person can fix; the message never holds the token. */
export class IdentityError extends Error {}

const userReply = z.object({
  id: z.number().int().positive(),
  login: z.string().min(1),
  type: z.string().optional(),
});
const membershipReply = z.object({ state: z.string() });

export const GITHUB_API = "https://api.github.com";

async function get(
  fetchFn: typeof fetch,
  token: string,
  path: string,
): Promise<{ status: number; body: unknown; headers: Headers }> {
  let response: Response;
  try {
    response = await fetchFn(`${GITHUB_API}${path}`, {
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${token}`,
        "x-github-api-version": "2022-11-28",
        "user-agent": "lgtmoose-cli",
      },
      // Never followed: a redirect would carry the token to another origin.
      redirect: "error",
    });
  } catch (error) {
    throw new IdentityError(
      `GitHub couldn't be reached (${error instanceof Error ? error.name : "error"}). Try again.`,
    );
  }
  return {
    status: response.status,
    body: await response.json().catch(() => undefined),
    headers: response.headers,
  };
}

/**
 * Who the token's person is. With `allowedOrgs`, they must also be an active member of one (or
 * be one): storing a token needs that. Without, only who they are is checked: removing their
 * own token doesn't need a membership they may have lost.
 */
export async function verifyGitHubIdentity(
  fetchFn: typeof fetch,
  token: string | undefined,
  allowedOrgs: readonly string[] | undefined,
): Promise<GitHubIdentity> {
  if (token === undefined || token.trim() === "") {
    throw new IdentityError(
      "No GitHub token: set GITHUB_TOKEN or GH_TOKEN, or sign in with `gh`. GitHub says who you are; the token isn't kept.",
    );
  }
  const user = await get(fetchFn, token.trim(), "/user");
  if (user.status === 401) throw new IdentityError("GitHub didn't accept your token (HTTP 401).");
  const parsed = userReply.safeParse(user.body);
  if (user.status !== 200 || !parsed.success) {
    throw new IdentityError(`GitHub couldn't say who you are (HTTP ${user.status}).`);
  }
  const { id, login, type } = parsed.data;
  if (type !== undefined && type !== "User") {
    throw new IdentityError(
      `${login} is a ${type}, not a person: only people store their own token.`,
    );
  }
  if (allowedOrgs === undefined) return { id, login };
  // Why no membership could be read, when GitHub refused rather than said "not a member".
  let refusal: { org: string; why: MembershipProblem } | undefined;
  for (const org of allowedOrgs) {
    if (org.toLowerCase() === login.toLowerCase()) return { id, login };
    const membership = await get(
      fetchFn,
      token.trim(),
      `/user/memberships/orgs/${encodeURIComponent(org)}`,
    );
    if (membership.status === 200) {
      const state = membershipReply.safeParse(membership.body);
      if (state.success && state.data.state === "active") return { id, login };
    } else {
      const why = membershipProblem(membership.status, membership.headers);
      if (why !== "none") refusal ??= { org, why };
    }
  }
  if (refusal !== undefined) throw new IdentityError(refusalMessage(refusal.org, refusal.why));
  throw new IdentityError(
    `${login} isn't an active member of ${allowedOrgs.join(", ")} (allowedOrgs in lgtmoose.config.ts).`,
  );
}

type MembershipProblem = ReturnType<typeof forbiddenMembership>;

/**
 * A membership answer that isn't 200, read as at the dashboard's sign-in: a 404 is "not a
 * member", or a classic token GitHub won't show memberships to (`membershipRefusal`); a 403 is
 * SSO, a rate limit, a classic token without an org scope, or GitHub refusing for another reason
 * (`forbiddenMembership`).
 */
function membershipProblem(status: number, headers: Headers): MembershipProblem | "none" {
  const scopes = headers.get("x-oauth-scopes");
  if (status === 404) return membershipRefusal(scopes);
  if (status !== 403 && status !== 429) return "refused";
  return forbiddenMembership({
    sso: headers.has("x-github-sso"),
    rateLimited: headers.get("x-ratelimit-remaining") === "0" || headers.has("retry-after"),
    scopes,
  });
}

/** What to tell someone whose org membership GitHub wouldn't show. */
function refusalMessage(org: string, why: MembershipProblem): string {
  switch (why) {
    case "sso":
      return `${org} uses SAML single sign-on: authorize your GitHub token for it (or run \`gh auth refresh\`), then try again.`;
    case "rate_limited":
      return "GitHub's rate limit refused the membership check. Try again later.";
    case "unreadable":
      return "Your GitHub token can't show your org memberships: it needs the read:org scope. Use `gh auth token`, or a classic token with read:org.";
    case "refused":
      return `GitHub refused to show your membership of ${org}: an IP allow list or an app restriction may block your token. Try another token, or ask an org owner.`;
  }
}
