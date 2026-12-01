import { membershipRefusal } from "@lgtmoose/config";
import { z } from "zod";

/**
 * Who is storing a personal token (NIC-1230): GitHub says, from the person's own token, as for
 * `lgtmoose findings`. The token must belong to a person (not an App or a bot) who is an active
 * member of one of the deploy config's `allowedOrgs`, or is one of them (an allowed user
 * account). The numeric user ID it returns is the only key a token is ever stored under: there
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
): Promise<{ status: number; body: unknown; scopes: string | null }> {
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
    scopes: response.headers.get("x-oauth-scopes"),
  };
}

export async function verifyGitHubIdentity(
  fetchFn: typeof fetch,
  token: string | undefined,
  allowedOrgs: readonly string[],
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
  let unreadable = false;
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
    } else if (membership.status === 403 || membership.status === 404) {
      // A 404 is "not a member", or a classic token GitHub won't show memberships to: its
      // scopes say which, as at the dashboard's sign-in (`membershipRefusal`).
      if (membership.status === 403 || membershipRefusal(membership.scopes) === "unreadable") {
        unreadable = true;
      }
    }
  }
  throw new IdentityError(
    unreadable
      ? `Your GitHub token can't show your org memberships: it needs the read:org scope. Use \`gh auth token\`, or a classic token with read:org.`
      : `${login} isn't an active member of ${allowedOrgs.join(", ")} (allowedOrgs in lgtmoose.config.ts).`,
  );
}
