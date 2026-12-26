import { forbiddenMembership, membershipRefusal } from "@lgtmoose/config";
import { commitShaSchema } from "@lgtmoose/core";
import { z } from "zod";

/**
 * GitHub as the dashboard's sign-in uses it (NIC-840): the App's OAuth (user authorization) with
 * PKCE, then the signed-in person's own token to read who they are, which allowed orgs they
 * belong to and which repositories they can see through the App. The token is used during the
 * callback and then dropped: it's never stored or sent to the browser.
 */

export interface UserInstallation {
  installationId: number;
  login: string;
  repos: string[];
  writeRepos: string[];
}

/** What GitHub says of a person and an account in one answer (`DashboardGitHub.accountRole`). */
export interface AccountRole {
  /** `unreadable` as in `membership`. */
  role: "admin" | "member" | "none" | "unreadable";
  /** GitHub's own reason when it answered `unreadable` with a 403; empty when it gave none. */
  refusal?: string;
  /** The account's numeric ID, which a rename doesn't change; only with a role GitHub gave. */
  accountId?: number;
}

export interface DashboardGitHub {
  /** Exchanges the callback's code for the person's token; undefined when GitHub refuses it. */
  exchangeCode(input: {
    clientId: string;
    clientSecret: string;
    code: string;
    redirectUri: string;
    verifier: string;
  }): Promise<{ token: string; expiresInSeconds: number | undefined } | undefined>;
  /** The token's own login. */
  login(token: string): Promise<string>;
  /**
   * The token's own login and numeric user ID (NIC-1231), for sign-in: a person's own Claude
   * token is stored under the ID, which a rename doesn't change.
   */
  identity(token: string): Promise<{ login: string; id: number }>;
  /**
   * The token's person's role in `org`, from their active membership: `admin` is an owner;
   * `none` when they aren't an active member.
   */
  orgRole(token: string, org: string): Promise<"admin" | "member" | "none">;
  /**
   * `orgRole` and `membership` in one call, with the organization's numeric ID from the same
   * answer (NIC-2499), for a deployment with several tenants. The ID is left out when the answer
   * has none that can be used.
   */
  accountRole(token: string, org: string): Promise<AccountRole>;
  /** `login`, with the numeric user ID from the same answer when it has one (NIC-2499). */
  tokenAccount(token: string): Promise<{ login: string; accountId?: number }>;
  /**
   * Lowercased owner/name of the repositories the person can see through installations of the
   * App on `owners` (lowercased), at most `limit`, and those of them where GitHub reports the
   * person's own permission as write or more (push, maintain or admin).
   */
  visibleRepos(
    token: string,
    owners: ReadonlySet<string>,
    limit: number,
  ): Promise<{ repos: string[]; writeRepos: string[] }>;
  /**
   * GitHub App installations accessible to this user token with scoped repositories (`NIC-1556`).
   */
  userInstallations?(token: string, limit?: number): Promise<UserInstallation[]>;
  /**
   * What the token may do on `repo` (owner/name) (NIC-1140): the person's own permission as
   * GitHub reports it, limited by what the token itself can do.
   *
   * - `write`: the person has push, maintain or admin, and the token is a classic or OAuth token
   *   whose scopes (`X-OAuth-Scopes`) include `repo`, or `public_repo` on a public repository.
   *   `gh auth token` is one.
   * - `token-read-only`: the person could write, but the token can't be shown to: a classic
   *   token without those scopes, or a fine-grained or App token, whose permissions GitHub
   *   doesn't report. Such a token can list, not answer.
   * - `read`: the person can see the repository and no more. `none`: GitHub answers 404.
   */
  repoAccess(token: string, repo: string): Promise<RepoAccess>;
  /**
   * Whether the token's person is an active member of `org` (NIC-1140), as sign-in asks:
   * `unreadable` when the token can't be shown membership: a classic token whose
   * `X-OAuth-Scopes` lack an org scope (GitHub answers 403 or 404). Any other 403 (a
   * fine-grained token without the Members permission, an IP allow list, an OAuth app
   * restriction) is thrown, with GitHub's message.
   */
  membership(token: string, org: string): Promise<"member" | "none" | "unreadable">;
  /**
   * Whether GitHub shows the token can administer orgs (NIC-1414), which changing a runtime
   * setting with a token needs: a classic or OAuth token whose scopes (`X-OAuth-Scopes` on
   * `/user`) include `admin:org` or `write:org`. A fine-grained or App token's permissions
   * aren't reported, so it can't be shown to. Optional: without it, no token changes a setting.
   */
  orgWriteScope?(token: string): Promise<boolean>;
  /**
   * The PR's base branch and the repository's default branch, read now with the person's token
   * (NIC-1203). Optional: without it, the author exception isn't available.
   */
  pullBase?(
    token: string,
    repo: string,
    number: number,
  ): Promise<{ baseRef: string; defaultBranch: string }>;
  /**
   * The PR's head commit now, read with the person's token (NIC-1244), so `findings --gate` can
   * tell whether the latest decision is at it, and whether it's open, from the same request. A
   * number that's no PR's, an issue's included, throws a 404. Optional: without it, neither is
   * given.
   */
  pullHead?(token: string, repo: string, number: number): Promise<PullHead>;
  /**
   * The PR's head and base commits now, read with the person's token, for `lgtmoose plan`
   * (NIC-1284): the plan is the head's, and whether the repo turned it on is read at the base.
   * `mergeBase` is theirs: the plan is for the diff from it (NIC-2369).
   * Optional: without it, no plan is given.
   */
  pullCommits?(
    token: string,
    repo: string,
    number: number,
  ): Promise<{ headSha: string; baseSha: string; mergeBase: string }>;
  /**
   * The commit `branch` points at now, from `git/ref/heads/<branch>` (never a tag of the same
   * name), with the person's token (NIC-1203).
   */
  branchTip?(token: string, repo: string, branch: string): Promise<string>;
  /**
   * The repo config at commit `sha`, with the person's token: undefined when there's none.
   * Parsed by the caller. Any other refusal throws a `DashboardGitHubError` with its status.
   */
  configAt?(token: string, repo: string, sha: string): Promise<string | undefined>;
}

/**
 * A classic or OAuth token's scopes, from its `X-OAuth-Scopes` header. None for a fine-grained or
 * App token, which has no such header: GitHub doesn't report its permissions.
 */
function grantedScopes(header: string | null): Set<string> {
  return new Set(header === null ? [] : header.split(",").map((scope) => scope.trim()));
}

/** A PR's head commit, and whether it's open, closed or merged (see `DashboardGitHub.pullHead`). */
export interface PullHead {
  headSha: string;
  state: "open" | "closed" | "merged";
}

/** What a token may do on a repository (see `DashboardGitHub.repoAccess`). */
export type RepoAccess = "write" | "token-read-only" | "read" | "none";

/** The URL GitHub's sign-in starts at. */
export function authorizeUrl(input: {
  webUrl?: string;
  clientId: string;
  redirectUri: string;
  state: string;
  codeChallenge: string;
}): string {
  const url = new URL("/login/oauth/authorize", input.webUrl ?? "https://github.com");
  url.searchParams.set("client_id", input.clientId);
  url.searchParams.set("redirect_uri", input.redirectUri);
  url.searchParams.set("state", input.state);
  url.searchParams.set("code_challenge", input.codeChallenge);
  url.searchParams.set("code_challenge_method", "S256");
  // A GitHub App's user token carries the App's permissions, not scopes; none are asked for.
  url.searchParams.set("allow_signup", "false");
  return url.toString();
}

const tokenReply = z.union([
  z.object({
    access_token: z.string().min(1),
    expires_in: z.coerce.number().int().positive().optional(),
  }),
  z.object({ error: z.string() }),
]);

const userReply = z.object({ login: z.string().min(1) });
const accountId = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const identityReply = z.object({ login: z.string().min(1), id: accountId });
/** An account's ID in a reply, or undefined when it has none that can be used. */
const accountIdReply = z.object({ id: accountId.optional().catch(undefined) }).catch({});
const membershipOrgReply = z.object({ organization: accountIdReply }).catch({ organization: {} });
const membershipReply = z.object({ state: z.string(), role: z.string().optional() });
const installationsReply = z.object({
  installations: z.array(
    z.object({ id: z.number().int(), account: z.object({ login: z.string() }).nullable() }),
  ),
});
const repositoriesReply = z.object({
  total_count: z.number().int(),
  repositories: z.array(
    z.object({
      full_name: z.string(),
      /** The person's own permission on it, as their token sees it. */
      permissions: z
        .object({
          admin: z.boolean().optional(),
          maintain: z.boolean().optional(),
          push: z.boolean().optional(),
        })
        .optional(),
    }),
  ),
});

type Fetch = (url: string, init: RequestInit) => Promise<Response>;

/**
 * Raised when a GitHub call fails; its message never holds a token or the reply body. `status`
 * is 0 when GitHub couldn't be reached. `sso` is set when GitHub asks for the token to be
 * authorized for an organization's SAML single sign-on (`X-GitHub-SSO`).
 */
export class DashboardGitHubError extends Error {
  readonly status: number;
  readonly sso: boolean;
  /**
   * GitHub's rate limit, not a refusal: a 403 or 429 with no requests left, a Retry-After, or a
   * message that says so (a secondary limit can have neither header).
   */
  readonly rateLimited: boolean;
  /** The token's scopes from `X-OAuth-Scopes`, for a classic or OAuth token; null otherwise. */
  readonly oauthScopes: string | null;
  /**
   * GitHub's own `message` for a refusal (an IP allow list, an OAuth app restriction), at most
   * 200 characters: for the person to read, kept out of the error's message.
   */
  readonly githubMessage: string | undefined;
  constructor(
    what: string,
    status: number,
    sso = false,
    rateLimited = false,
    details: { oauthScopes?: string | null; githubMessage?: string } = {},
  ) {
    super(
      status === 0
        ? `GitHub couldn't be reached for ${what}.`
        : `GitHub refused ${what} (HTTP ${status}).`,
    );
    this.name = "DashboardGitHubError";
    this.status = status;
    this.sso = sso;
    this.rateLimited = rateLimited;
    this.oauthScopes = details.oauthScopes ?? null;
    this.githubMessage = details.githubMessage;
  }
}

const messageReply = z.object({ message: z.string() });
/** A pull request's base, and its repository's default branch (NIC-1203). */
const pullBaseReply = z.object({
  base: z.object({ ref: z.string(), repo: z.object({ default_branch: z.string() }) }),
});
/** A pull request's head commit, hex only, and its state. */
const pullHeadReply = z.object({
  head: z.object({ sha: commitShaSchema }),
  state: z.enum(["open", "closed"]),
  merged: z.boolean(),
});
/** A pull request's head and base commits: hex only. */
const pullCommitsReply = z.object({
  head: z.object({ sha: commitShaSchema }),
  base: z.object({ sha: commitShaSchema }),
});
/** Two commits compared: only their merge base. */
const compareReply = z.object({ merge_base_commit: z.object({ sha: commitShaSchema }) });
/** A git ref: the commit it points at. */
const refReply = z.object({ object: z.object({ sha: z.string() }) });
/** One file from the contents API. */
const contentReply = z.object({ content: z.string(), encoding: z.string() });

const PAGE = 100;

const repoReply = z.object({
  private: z.boolean().optional(),
  permissions: z
    .object({
      admin: z.boolean().optional(),
      maintain: z.boolean().optional(),
      push: z.boolean().optional(),
      pull: z.boolean().optional(),
    })
    .optional(),
});

export function githubDashboard(
  options: { apiUrl?: string; webUrl?: string; timeoutMs?: number; fetch?: Fetch } = {},
): DashboardGitHub {
  const api = options.apiUrl ?? "https://api.github.com";
  const web = options.webUrl ?? "https://github.com";
  const fetchFn: Fetch = options.fetch ?? ((url, init) => fetch(url, init));
  const timeout = options.timeoutMs ?? 10_000;
  const get = async (token: string, path: string, what: string): Promise<Response> => {
    let response: Response;
    try {
      response = await fetchFn(`${api}${path}`, {
        headers: {
          accept: "application/vnd.github+json",
          authorization: `Bearer ${token}`,
          "x-github-api-version": "2022-11-28",
          "user-agent": "lgtmoose-dashboard",
        },
        // Never followed, so the token never goes on; a redirect is answered below.
        redirect: "manual",
        signal: AbortSignal.timeout(timeout),
      });
    } catch {
      // A timeout or the network: GitHub couldn't be reached.
      throw new DashboardGitHubError(what, 0);
    }
    // GitHub redirects a renamed or transferred repository (301): it has moved.
    if (response.status >= 300 && response.status < 400) {
      throw new DashboardGitHubError(what, response.status);
    }
    if (!response.ok && response.status !== 404) {
      const message = messageReply.safeParse(await response.json().catch(() => undefined));
      const limited =
        (response.status === 403 || response.status === 429) &&
        (response.headers.get("x-ratelimit-remaining") === "0" ||
          response.headers.has("retry-after") ||
          /rate limit/i.test(message.data?.message ?? ""));
      throw new DashboardGitHubError(
        what,
        response.status,
        response.headers.has("x-github-sso"),
        limited,
        {
          oauthScopes: response.headers.get("x-oauth-scopes"),
          ...(message.success ? { githubMessage: message.data.message.slice(0, 200) } : {}),
        },
      );
    }
    return response;
  };
  /** A pull request as GitHub gives it, with the person's token; an error for one it won't. */
  const readPull = async (token: string, repo: string, number: number): Promise<unknown> => {
    const [owner = "", name = ""] = repo.split("/");
    const what = "reading a pull request";
    const response = await get(
      token,
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/pulls/${number}`,
      what,
    );
    if (!response.ok) throw new DashboardGitHubError(what, response.status);
    return response.json();
  };
  /** The person's membership of `org`, or why there's none to read (see `membership`). */
  const readMembership = async (
    token: string,
    org: string,
  ): Promise<{ body: unknown } | { role: "none" | "unreadable"; refusal?: string }> => {
    let response: Response;
    try {
      response = await get(
        token,
        `/user/memberships/orgs/${encodeURIComponent(org)}`,
        "reading an org membership",
      );
    } catch (error) {
      // A classic token whose scopes lack an org scope: it can't be shown memberships. Any
      // other 403 (an IP allow list, an OAuth app restriction) is GitHub refusing: passed on.
      if (
        error instanceof DashboardGitHubError &&
        error.status === 403 &&
        forbiddenMembership({
          sso: error.sso,
          rateLimited: error.rateLimited,
          scopes: error.oauthScopes,
        }) === "unreadable"
      ) {
        return { role: "unreadable", refusal: error.githubMessage ?? "" };
      }
      throw error;
    }
    if (response.status === 404) {
      // Not a member, or a classic token GitHub won't show it to: its scopes say which.
      return { role: membershipRefusal(response.headers.get("x-oauth-scopes")) };
    }
    return { body: await response.json() };
  };
  return {
    async exchangeCode(input) {
      const response = await fetchFn(`${web}/login/oauth/access_token`, {
        method: "POST",
        headers: {
          accept: "application/json",
          "content-type": "application/json",
          "user-agent": "lgtmoose-dashboard",
        },
        body: JSON.stringify({
          client_id: input.clientId,
          client_secret: input.clientSecret,
          code: input.code,
          redirect_uri: input.redirectUri,
          code_verifier: input.verifier,
        }),
        signal: AbortSignal.timeout(timeout),
      });
      if (!response.ok) throw new DashboardGitHubError("the sign-in code", response.status);
      const reply = tokenReply.safeParse(await response.json());
      if (!reply.success || "error" in reply.data) return undefined;
      return { token: reply.data.access_token, expiresInSeconds: reply.data.expires_in };
    },
    async login(token) {
      const response = await get(token, "/user", "reading the signed-in user");
      if (!response.ok)
        throw new DashboardGitHubError("reading the signed-in user", response.status);
      return userReply.parse(await response.json()).login;
    },
    async identity(token) {
      const response = await get(token, "/user", "reading the signed-in user");
      if (!response.ok)
        throw new DashboardGitHubError("reading the signed-in user", response.status);
      const { login, id } = identityReply.parse(await response.json());
      return { login, id };
    },
    async orgRole(token, org) {
      const response = await get(
        token,
        `/user/memberships/orgs/${encodeURIComponent(org)}`,
        "reading an org membership",
      );
      if (!response.ok) return "none";
      const reply = membershipReply.safeParse(await response.json());
      if (!reply.success || reply.data.state !== "active") return "none";
      return reply.data.role === "admin" ? "admin" : "member";
    },
    async membership(token, org) {
      const read = await readMembership(token, org);
      if ("role" in read) return read.role;
      const reply = membershipReply.safeParse(read.body);
      return reply.success && reply.data.state === "active" ? "member" : "none";
    },
    async accountRole(token, org) {
      const read = await readMembership(token, org);
      if ("role" in read) return read;
      const reply = membershipReply.safeParse(read.body);
      if (!reply.success || reply.data.state !== "active") return { role: "none" };
      const { id } = membershipOrgReply.parse(read.body).organization;
      return {
        role: reply.data.role === "admin" ? "admin" : "member",
        ...(id === undefined ? {} : { accountId: id }),
      };
    },
    async tokenAccount(token) {
      const response = await get(token, "/user", "reading the signed-in user");
      if (!response.ok)
        throw new DashboardGitHubError("reading the signed-in user", response.status);
      const body: unknown = await response.json();
      const { id } = accountIdReply.parse(body);
      return { login: userReply.parse(body).login, ...(id === undefined ? {} : { accountId: id }) };
    },
    async pullBase(token, repo, number) {
      const pull = pullBaseReply.parse(await readPull(token, repo, number));
      return { baseRef: pull.base.ref, defaultBranch: pull.base.repo.default_branch };
    },
    async pullHead(token, repo, number) {
      const { head, state, merged } = pullHeadReply.parse(await readPull(token, repo, number));
      return { headSha: head.sha, state: merged ? "merged" : state };
    },
    async pullCommits(token, repo, number) {
      const pull = pullCommitsReply.parse(await readPull(token, repo, number));
      const [headSha, baseSha] = [pull.head.sha, pull.base.sha];
      const path = repo.split("/").map(encodeURIComponent).join("/");
      const what = "comparing the pull request's commits";
      const response = await get(
        token,
        `/repos/${path}/compare/${baseSha}...${headSha}?per_page=1`,
        what,
      );
      if (!response.ok) throw new DashboardGitHubError(what, response.status);
      const mergeBase = compareReply.parse(await response.json()).merge_base_commit.sha;
      return { headSha, baseSha, mergeBase };
    },
    async branchTip(token, repo, branch) {
      const [owner = "", name = ""] = repo.split("/");
      const what = "reading the default branch";
      const encoded = branch.split("/").map(encodeURIComponent).join("/");
      const response = await get(
        token,
        `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/git/ref/heads/${encoded}`,
        what,
      );
      if (!response.ok) throw new DashboardGitHubError(what, response.status);
      return refReply.parse(await response.json()).object.sha;
    },
    async configAt(token, repo, sha) {
      const [owner = "", name = ""] = repo.split("/");
      const what = "reading the repo config";
      const response = await get(
        token,
        `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/contents/.lgtmoose.yaml?ref=${encodeURIComponent(sha)}`,
        what,
      );
      if (response.status === 404) return undefined;
      // Any other refusal says why, by its status, before anything is parsed.
      if (!response.ok) throw new DashboardGitHubError(what, response.status);
      const file = contentReply.parse(await response.json());
      if (file.encoding !== "base64") throw new Error("The repo config isn't base64-encoded.");
      return Buffer.from(file.content, "base64").toString("utf8");
    },
    async repoAccess(token, repo) {
      const [owner = "", name = ""] = repo.split("/");
      const response = await get(
        token,
        `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`,
        "reading a repository",
      );
      if (!response.ok) return "none";
      const can = repoReply.safeParse(await response.json());
      if (!can.success) return "none";
      const permissions = can.data.permissions;
      // A public repository answers anyone; only a token GitHub says can pull it reads it.
      if (permissions?.pull !== true) return "none";
      if (
        permissions.push !== true &&
        permissions.maintain !== true &&
        permissions.admin !== true
      ) {
        return "read";
      }
      // The person may write; may the token? Only a classic or OAuth token says (its scopes).
      // A fine-grained or App token's permissions aren't reported, so it can't be shown to.
      const granted = grantedScopes(response.headers.get("x-oauth-scopes"));
      if (granted.has("repo") || (can.data.private === false && granted.has("public_repo"))) {
        return "write";
      }
      return "token-read-only";
    },
    async orgWriteScope(token) {
      const response = await get(token, "/user", "reading the signed-in user");
      if (!response.ok)
        throw new DashboardGitHubError("reading the signed-in user", response.status);
      const granted = grantedScopes(response.headers.get("x-oauth-scopes"));
      return granted.has("admin:org") || granted.has("write:org");
    },
    async visibleRepos(token, owners, limit) {
      const installs = await collectInstallations(token, limit, owners);
      const repos = new Set<string>();
      const writeRepos = new Set<string>();
      for (const installation of installs) {
        for (const repo of installation.repos) {
          if (repos.size >= limit) break;
          repos.add(repo);
        }
        for (const repo of installation.writeRepos) {
          if (writeRepos.size >= limit) break;
          writeRepos.add(repo);
        }
      }
      return { repos: [...repos].sort(), writeRepos: [...writeRepos].sort() };
    },
    async userInstallations(token, limit = 2000) {
      return collectInstallations(token, limit);
    },
  };

  async function collectInstallations(
    token: string,
    limit: number,
    owners?: ReadonlySet<string>,
  ): Promise<UserInstallation[]> {
    const installations = installationsReply.parse(
      await (
        await get(token, `/user/installations?per_page=${PAGE}`, "listing installations")
      ).json(),
    ).installations;
    const out: UserInstallation[] = [];
    for (const installation of installations) {
      const owner = installation.account?.login.toLowerCase();
      if (owner === undefined) continue;
      if (owners !== undefined && !owners.has(owner)) continue;
      const repos = new Set<string>();
      const writeRepos = new Set<string>();
      for (let page = 1; repos.size < limit; page += 1) {
        const response = await get(
          token,
          `/user/installations/${installation.id}/repositories?per_page=${PAGE}&page=${page}`,
          "listing repositories",
        );
        if (!response.ok) break;
        const reply = repositoriesReply.parse(await response.json());
        for (const repo of reply.repositories) {
          const name = repo.full_name.toLowerCase();
          if ((name.split("/")[0] ?? "") !== owner) continue;
          repos.add(name);
          const can = repo.permissions;
          if (can?.push === true || can?.maintain === true || can?.admin === true) {
            writeRepos.add(name);
          }
          if (repos.size >= limit) break;
        }
        if (reply.repositories.length < PAGE) break;
      }
      out.push({
        installationId: installation.id,
        login: owner,
        repos: [...repos].sort(),
        writeRepos: [...writeRepos].sort(),
      });
    }
    return out;
  }
}
