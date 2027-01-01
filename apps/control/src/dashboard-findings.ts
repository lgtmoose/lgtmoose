import {
  ConfigError,
  DASHBOARD_LIST_LIMITS,
  DASHBOARD_TOKEN_HEADER,
  parseDeclineList,
  parseRepoConfigYaml,
} from "@lgtmoose/config";
import { answerRequestSchema, orgOption, plainLine, type PrState } from "@lgtmoose/core";
import { DEFAULT_TENANT_ID } from "@lgtmoose/db";
import { headKeys } from "@lgtmoose/pipeline";
import { emitOnboardingFunnelEvent } from "./onboarding-telemetry.js";
import {
  DashboardGitHubError,
  type AccountRole,
  type PullHead,
  type RepoAccess,
} from "./dashboard-github.js";
import {
  json,
  sha256Hex,
  type DashboardRequest,
  type DashboardResponse,
} from "./dashboard-http.js";
import type { DashboardDeps } from "./dashboard.js";
import { AnswerRefusedError, decisionReply, isOurs, type AnswerTarget } from "./dashboard-store.js";
import { runForViewer } from "./dashboard-contributors.js";
import {
  authorMayDeclineBlocking,
  declineListCache,
  declineRefusal,
  type AuthorDecline,
  type DeclineSource,
} from "./author-decline.js";
import { authorNeverClears, resolutionHeld, withHint } from "./thread-policy.js";
import { VERIFY_PLAN_OFF, parseStoredPlan, planOfOtherDiff } from "./verify-plan.js";
import { handleSettingsRequest, isSettingsRequest } from "./dashboard-settings.js";

/**
 * Listing a pull request's findings and answering them (NIC-1140), for the CLI with the person's
 * GitHub token and for the dashboard with its session.
 *
 * - **Token:** the CLI sends a GitHub token in `TOKEN_HEADER` (not `Authorization`, which
 *   CloudFront drops from a GET). GitHub says whose it is and what they can do on the
 *   repository; nothing else about it is kept, and it's never logged. Only these endpoints
 *   (and the head's verification plan, NIC-1284, and the runtime settings, NIC-1408) take one, and a request with one never reads the session cookie, so a page can't use a
 *   token to get around the dashboard's origin check.
 * - **Who may see:** as at sign-in, only an active member of the allowed org that owns the
 *   repository (or that account itself), so a public repository's `pull` for everyone lists
 *   nothing. Reading membership needs `read:org` on a classic token, or the organization's
 *   Members permission (read) on a fine-grained one. A classic token without it is told so;
 *   for any other refusal, GitHub's own message is passed on.
 * - **Who may answer:** write access (push, maintain or admin) **and** a token GitHub shows can
 *   write: a classic or OAuth token with the `repo` scope (`public_repo` on a public repository),
 *   such as `gh auth token`. GitHub doesn't report a fine-grained token's permissions, so one
 *   (with Members read) can list, never answer.
 * - **Abuse:** a token that isn't shaped like one, or is an installation token (`ghs_`), is
 *   refused without asking GitHub. By the token's hash, a token GitHub refused is remembered
 *   for ten minutes, and a verified login for an hour after it was last used; membership and
 *   permissions for a minute. These caches are per Lambda instance and nothing caps lookups
 *   across instances: API Gateway's throttle is the limit. What's left is that a flood of
 *   distinct bad tokens, within that throttle, makes as many `/user` calls to GitHub from the
 *   dashboard's address.
 * - **Answers:** `fixed` marks the finding for the next run's recheck, which alone closes it;
 *   only a finding the recheck can take (on a line of the PR's new code) can be marked.
 *   `declined` closes it at once with the reason, as an accepted decline on its thread would,
 *   under the same rule: a blocking or protected finding can't be declined by the pull
 *   request's author. Nothing is posted to GitHub either way.
 */

/** The header the CLI's GitHub token comes in. */
export const TOKEN_HEADER = DASHBOARD_TOKEN_HEADER;

/** A verified token's login is kept this long by its hash after it was last used. */
const LOGIN_TTL_MS = 60 * 60_000;
/** Permission and membership answers are read again after this long. */
const ACCESS_TTL_MS = 60_000;
/** A token GitHub refused is refused again without asking for this long. */
const REFUSED_TTL_MS = 10 * 60_000;
/** Cache entries kept, oldest dropped first: a warm Lambda serves few people. */
const ACCESS_ENTRIES = 500;
/** The most findings one pull request's list returns. */
const PR_FINDINGS_LIMIT = DASHBOARD_LIST_LIMITS.prFindings;
/**
 * The longest body an answer may have, in characters of the JSON sent. A 2,000-character reason
 * of control characters is up to 12,000 once JSON-encoded (each one is a 6-character `\uXXXX`), so
 * this allows that with room to spare, the same 16 KiB the compose server reads.
 */
const MAX_BODY = 16 * 1024;

const ANSWER_PATH =
  /^\/api\/findings\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/ack$/;
const REPO_PARAM = /^[a-z0-9_.-]+\/[a-z0-9_.-]+$/;
/**
 * What a GitHub token looks like: no spaces, nothing a header can't carry, a sane length. GitHub's
 * newer installation tokens (`ghs_<app id>_<JWT>`) are about 520 characters and vary, so the limit
 * leaves room; it stays well under API Gateway's 10,240 bytes for a request's headers.
 */
const TOKEN_SHAPE = /^[A-Za-z0-9_.-]{20,2048}$/;
/** What the cache keeps for a token GitHub refused. */
const REFUSED = "\u0000refused";

/**
 * What an asker may do on a repository: `membership-unreadable` when the token can't be shown
 * the person's org membership, which seeing anything needs.
 */
export type AskerAccess = RepoAccess | "membership-unreadable";

/** Who's asking, and what they can do on a repository. */
export interface Asker {
  login: string;
  access(repo: string): Promise<AskerAccess>;
  /**
   * Reads `decline.blocking_by` live with the person's own token (NIC-1203): the CLI's. A
   * dashboard session has no GitHub token, so it has none, and the author exception isn't
   * offered there.
   */
  declineSource?: DeclineSource;
  /**
   * The PR's head commit and state now, read with the person's own token (NIC-1244): the CLI's. A dashboard
   * session has no GitHub token, so it has none.
   */
  pullHead?: (repo: string, number: number) => Promise<PullHead>;
  /**
   * The PR's head and base commits now, and the repo config at a commit, read with the person's
   * own token, for `lgtmoose plan` (NIC-1284): the CLI's. A dashboard session has neither.
   */
  pullCommits?: (
    repo: string,
    number: number,
  ) => Promise<{ headSha: string; baseSha: string; mergeBase: string }>;
  repoConfig?: (repo: string, sha: string) => Promise<string | undefined>;
  /** The person's role in an allowed org (or `admin` for their own account), for settings. */
  orgRole(org: string): Promise<"admin" | "member" | "none">;
  /**
   * Whether GitHub shows the person's token can administer orgs (NIC-1414), which changing a
   * setting with a token needs: the CLI's. A dashboard session has no GitHub token, so it has none.
   */
  orgWriteScope?: () => Promise<boolean>;
}

/** The asker behind a token, which also knows which GitHub account a login is. */
export interface TokenAsker extends Asker {
  /**
   * The person's role in the account named `login`, with the account's ID from the same GitHub
   * answer (NIC-2499): their own account's, or an organization's.
   */
  account(login: string): Promise<AccountRole>;
}

/** An asker from what GitHub said about the session's person at sign-in. */
export function sessionAsker(session: {
  login: string;
  repos: readonly string[];
  writeRepos: readonly string[];
  orgs: readonly string[];
  ownerOrgs: readonly string[];
}): Asker {
  return {
    login: session.login,
    async orgRole(org) {
      const name = org.toLowerCase();
      if (session.ownerOrgs.includes(name)) return "admin";
      return session.orgs.includes(name) ? "member" : "none";
    },
    async access(repo) {
      if (session.writeRepos.includes(repo)) return "write";
      return session.repos.includes(repo) ? "read" : "none";
    },
  };
}

/**
 * A login, an access level or `REFUSED`, by the token's hash (and repository or org). Per
 * Lambda instance (or compose server), and at most `ACCESS_ENTRIES`.
 */
const cache = new Map<string, { value: string; at: number; ttl: number }>();

/** Clears the token cache (tests). */
export function clearTokenCache(): void {
  cache.clear();
  declineLists = declineListCache();
}

/** `decline.blocking_by` by repository, kept a minute at most (NIC-1203). */
let declineLists = declineListCache();

/** `decline.blocking_by` read live with the person's token, when the GitHub port can. */
function tokenDeclineSource(deps: DashboardDeps, token: string): DeclineSource | undefined {
  const { github } = deps;
  if (
    github.pullBase === undefined ||
    github.branchTip === undefined ||
    github.configAt === undefined
  ) {
    return undefined;
  }
  return {
    pullBase: async (repo, number) => {
      if (github.pullBase === undefined) throw new Error("The pull request can't be read.");
      return github.pullBase(token, repo, number);
    },
    branchTip: async (repo, branch) => {
      if (github.branchTip === undefined) throw new Error("The branch can't be resolved.");
      return github.branchTip(token, repo, branch);
    },
    declineList: (repo, sha) =>
      declineLists(repo, sha, async () => {
        if (github.configAt === undefined) throw new Error("The repo config can't be read.");
        return parseDeclineList(await github.configAt(token, repo, sha));
      }),
  };
}

function remember(key: string, value: string, now: number, ttl: number): void {
  cache.delete(key);
  cache.set(key, { value, at: now, ttl });
  while (cache.size > ACCESS_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

/** A live entry's value; with `slide`, its time starts again, so one in use doesn't expire. */
function cached(key: string, now: number, slide = false): string | undefined {
  const hit = cache.get(key);
  if (hit === undefined || now - hit.at >= hit.ttl) return undefined;
  if (slide) remember(key, hit.value, now, hit.ttl);
  return hit.value;
}

/** Whether each organization is a tenant of its own here. */
function hasTenants(deps: DashboardDeps): boolean {
  return deps.multiTenant === true && deps.multiTenantAuth !== undefined;
}

function ownerAllowed(deps: DashboardDeps, repo: string): boolean {
  const owner = repo.split("/")[0] ?? "";
  return deps.allowedOrgs.some((org) => org.toLowerCase() === owner);
}

/** A GitHub failure as the CLI is told it, or undefined when it isn't one. */
function githubFailure(error: unknown): DashboardResponse | undefined {
  if (!(error instanceof DashboardGitHubError)) return undefined;
  // GitHub's rate limit, whether it answers 403 or 429: for now, not a refusal.
  if (error.rateLimited) {
    return json(503, { error: "GitHub's rate limit was reached: try again in a few minutes" });
  }
  if (error.status === 401) return json(401, { error: "bad-token" });
  // A renamed or transferred repository: GitHub redirects, and the token isn't sent on.
  if (error.status >= 300 && error.status < 400) {
    return json(404, {
      error: "the repository has moved (renamed or transferred): ask for it by its new owner/name",
    });
  }
  if (error.status === 403 && error.sso) {
    return json(403, {
      error:
        "GitHub wants this token authorized for the organization's SAML single sign-on: authorize it on GitHub (Settings, then Tokens, then Configure SSO) and try again",
    });
  }
  if (error.status === 403) {
    // GitHub's own reason (an IP allow list, an OAuth app restriction), as plain text.
    const why = error.githubMessage === undefined ? "" : `: ${plainLine(error.githubMessage)}`;
    return json(403, { error: `GitHub refused this token${why}` });
  }
  // 0 (unreachable), 429 or 5xx: for now.
  return json(503, { error: "GitHub couldn't be asked about your access just now" });
}

/** What a token that can't read org membership is told. */
export const membershipUnreadable = (needing: string) =>
  `this token can't read your organization membership, which ${needing}: a classic token needs the read:org scope (\`gh auth token\` has it), a fine-grained token the organization's Members permission (read)`;
const MEMBERSHIP_UNREADABLE = membershipUnreadable("seeing findings needs");

/** The asker behind a token, or a response saying why there isn't one. */
async function tokenAsker(
  deps: DashboardDeps,
  token: string,
): Promise<TokenAsker | DashboardResponse> {
  const at = deps.now().getTime();
  // Refused without asking GitHub, and counted nowhere.
  if (!TOKEN_SHAPE.test(token)) return json(401, { error: "bad-token" });
  if (token.startsWith("ghs_")) {
    return json(401, {
      error:
        "this is an installation token, not a person's: use `gh auth token`, or a personal token",
    });
  }
  // Keyed by the token's hash: the token itself is never kept.
  const key = sha256Hex(token);
  // A verified login slides: each use keeps it another hour. A refusal doesn't.
  // With several tenants the entry is the login and account ID GitHub gave together, as JSON.
  const byAccount = hasTenants(deps);
  const loginKey = `${byAccount ? "person" : "login"}:${key}`;
  const known = cached(loginKey, at);
  if (known === REFUSED) return json(401, { error: "bad-token" });
  let person = known === undefined ? undefined : cached(loginKey, at, true);
  if (person === undefined) {
    try {
      person = byAccount
        ? JSON.stringify(await deps.github.tokenAccount(token))
        : await deps.github.login(token);
    } catch (error) {
      if (error instanceof DashboardGitHubError && error.status === 401) {
        remember(loginKey, REFUSED, at, REFUSED_TTL_MS);
      }
      const failure = githubFailure(error);
      if (failure !== undefined) return failure;
      throw error;
    }
    remember(loginKey, person, at, LOGIN_TTL_MS);
  }
  const { login, accountId }: { login: string; accountId?: number } = byAccount
    ? (JSON.parse(person) as { login: string; accountId?: number })
    : { login: person };
  const self = login.toLowerCase();
  const lookup = async (cacheKey: string, read: () => Promise<string>): Promise<string> => {
    const now = deps.now().getTime();
    const hit = cached(cacheKey, now);
    if (hit !== undefined) return hit;
    const value = await read();
    remember(cacheKey, value, now, ACCESS_TTL_MS);
    return value;
  };
  const account = async (name: string): Promise<AccountRole> => {
    const org = name.toLowerCase();
    if (org === self) return { role: "admin", ...(accountId === undefined ? {} : { accountId }) };
    // The role and the ID are one entry, so neither is ever used with another answer's.
    const entry = await lookup(`account:${key}:${org}`, async () =>
      JSON.stringify(await deps.github.accountRole(token, org)),
    );
    return JSON.parse(entry) as AccountRole;
  };
  /** The role in `org`; with a tenant, only when `org` is the tenant's own GitHub account. */
  const tenantRole = async (org: string): Promise<AccountRole> => {
    const found = await account(org);
    if (found.role === "none" || found.role === "unreadable") return found;
    const tenant = deps.tenantAccountId;
    return tenant === undefined || tenant === found.accountId ? found : { role: "none" };
  };
  const declineSource = tokenDeclineSource(deps, token);
  const { github } = deps;
  return {
    login,
    account,
    async orgRole(org) {
      if (byAccount) {
        const { role, refusal } = await tenantRole(org);
        // GitHub's refusal is told as one, as `github.orgRole` does.
        if (refusal !== undefined) {
          const details = refusal === "" ? {} : { githubMessage: refusal };
          throw new DashboardGitHubError("reading an org membership", 403, false, false, details);
        }
        return role === "unreadable" ? "none" : role;
      }
      // A user account in allowedOrgs has one member, who owns it, as at sign-in.
      if (org.toLowerCase() === self) return "admin";
      return (await lookup(`role:${key}:${org.toLowerCase()}`, () =>
        deps.github.orgRole(token, org),
      )) as "admin" | "member" | "none";
    },
    ...(github.orgWriteScope === undefined
      ? {}
      : {
          orgWriteScope: async () => {
            const granted = await lookup(`orgscope:${key}`, async () => {
              if (github.orgWriteScope === undefined) return "no";
              return (await github.orgWriteScope(token)) ? "yes" : "no";
            });
            return granted === "yes";
          },
        }),
    ...(declineSource === undefined ? {} : { declineSource }),
    ...(github.pullHead === undefined
      ? {}
      : {
          pullHead: async (repo: string, number: number) => {
            if (github.pullHead === undefined) throw new Error("The pull request can't be read.");
            return github.pullHead(token, repo, number);
          },
        }),
    ...(github.pullCommits === undefined
      ? {}
      : {
          pullCommits: async (repo: string, number: number) => {
            if (github.pullCommits === undefined)
              throw new Error("The pull request can't be read.");
            return github.pullCommits(token, repo, number);
          },
        }),
    ...(github.configAt === undefined
      ? {}
      : {
          repoConfig: async (repo: string, sha: string) => {
            if (github.configAt === undefined) throw new Error("The repo config can't be read.");
            return github.configAt(token, repo, sha);
          },
        }),
    async access(repo) {
      if (!ownerAllowed(deps, repo)) return "none";
      // What sign-in asks for: an active member of the allowed org that owns the repository (or
      // the account itself). A public repository shows anyone `pull`, so that alone isn't enough.
      const owner = repo.split("/")[0] ?? "";
      if (byAccount) {
        const { role } = await tenantRole(owner);
        if (role === "unreadable") return "membership-unreadable";
        if (role === "none") return "none";
      } else if (owner !== self) {
        const member = await lookup(`member:${key}:${owner}`, () =>
          deps.github.membership(token, owner),
        );
        if (member === "unreadable") return "membership-unreadable";
        if (member !== "member") return "none";
      }
      return (await lookup(`access:${key}:${repo}`, () =>
        deps.github.repoAccess(token, repo),
      )) as RepoAccess;
    },
  };
}

function prParams(
  query: DashboardRequest["query"],
): { repo: string; number: number | undefined } | undefined {
  const repo = (query.repo ?? "").trim().toLowerCase();
  if (!REPO_PARAM.test(repo)) return undefined;
  if (query.pr === undefined || query.pr === "") return { repo, number: undefined };
  const number = Number(query.pr);
  // At most Postgres's integer: a bigger one is a bad request, not a failed query.
  if (!Number.isSafeInteger(number) || number < 1 || number > MAX_PR_NUMBER) return undefined;
  return { repo, number };
}

/** The largest pull request number the database holds (`int4`). */
export const MAX_PR_NUMBER = 2_147_483_647;

/** The most runs one pull request's list returns (NIC-1145). */
const PR_RUNS_LIMIT = DASHBOARD_LIST_LIMITS.prRuns;

/**
 * The pull request a token request asks about, once `asker` may read its repository: the same
 * checks for findings and runs. Otherwise the reply that says why not.
 */
async function readablePr(
  asker: Asker,
  query: DashboardRequest["query"],
): Promise<{ repo: string; number: number } | DashboardResponse> {
  const params = prParams(query);
  if (params?.number === undefined) {
    return json(400, { error: "give repo=owner/name and pr=<number>" });
  }
  const access = await asker.access(params.repo);
  if (access === "membership-unreadable") return json(403, { error: MEMBERSHIP_UNREADABLE });
  // One the person can't see doesn't exist, as far as they can tell.
  if (access === "none") {
    return json(404, {
      error: `no such repository, or you're not a member of ${params.repo.split("/")[0] ?? ""} that this token can show`,
    });
  }
  return { repo: params.repo, number: params.number };
}

/**
 * `GET /api/findings?repo=owner/name&pr=N` with a token: one PR's open and outdated findings, its
 * latest decision (NIC-1145), null when none is recorded, and the PR's head on GitHub now
 * (`headSha`, NIC-1244), so `findings --gate` can tell whether the decision is at it. The head is
 * left out when GitHub can't give it: then the gate never passes. `prState` says whether the PR is
 * `open`, `closed` or `merged`, or why there's no head: `not_found` (GitHub's 404 for that number,
 * once the repository was seen: an issue's number gives it too),
 * `no_permission` (the token may not read pull requests) or `unreadable` (anything else).
 */
async function listForToken(
  deps: DashboardDeps,
  asker: Asker,
  query: DashboardRequest["query"],
): Promise<DashboardResponse> {
  const pr = await readablePr(asker, query);
  if ("status" in pr) return pr;
  // GitHub's head alongside the store's reads, so a slow GitHub costs no more than it must.
  const [head, findings, decision] = await Promise.all([
    currentHead(deps, asker, pr),
    deps.store.openFindings([pr.repo], PR_FINDINGS_LIMIT, pr.number),
    deps.store.latestDecision(pr.repo, pr.number),
  ]);
  return json(200, {
    findings,
    ...decisionReply(decision),
    ...head,
    // As `/api/me` says it (NIC-2509): the `ack` commands the CLI suggests then name the org.
    ...(deps.multiTenant === true ? { multiTenant: true } : {}),
  });
}

/**
 * Whether GitHub refused because the token lacks a permission, which it says only in its message.
 * Not a rate limit, single sign-on or an IP allow list: the access check says those once its
 * minute's cache is over.
 */
function lacksPermission(error: DashboardGitHubError): boolean {
  return (
    error.status === 403 &&
    !error.rateLimited &&
    !error.sso &&
    /^Resource not accessible by /i.test(error.githubMessage ?? "")
  );
}

/** The PR's head on GitHub now (NIC-1244) and its state, or why there's no head. */
async function currentHead(
  deps: DashboardDeps,
  asker: Asker,
  pr: { repo: string; number: number },
): Promise<{ headSha?: string; prState?: PrState }> {
  if (asker.pullHead === undefined) return {};
  try {
    const { headSha, state } = await asker.pullHead(pr.repo, pr.number);
    return { headSha, prState: state };
  } catch (error) {
    if (error instanceof DashboardGitHubError && error.status === 404) {
      return { prState: "not_found" };
    }
    deps.log("findings request: the PR's head couldn't be read", {
      status: error instanceof DashboardGitHubError ? error.status : undefined,
    });
    const denied = error instanceof DashboardGitHubError && lacksPermission(error);
    return { prState: denied ? "no_permission" : "unreadable" };
  }
}

/** `GET /api/runs?repo=owner/name&pr=N` with a token: one PR's recent runs (NIC-1145). */
async function runsForToken(
  deps: DashboardDeps,
  asker: Asker,
  query: DashboardRequest["query"],
): Promise<DashboardResponse> {
  const pr = await readablePr(asker, query);
  if ("status" in pr) return pr;
  const runs = await deps.store.recentRuns([pr.repo], PR_RUNS_LIMIT, pr.number);
  // A token says who's asking, not whether they own the org or which user ID they are: never the
  // author's personal providers (NIC-1335), only that their credential ran it.
  return json(200, { runs: runs.map((run) => runForViewer(run, undefined)) });
}

/**
 * `GET /api/verify-plan?repo=owner/name&pr=N` with a token (NIC-1284), for `lgtmoose plan`: the
 * verification plan stored for the PR's head on GitHub now (`headSha`), null when there's none
 * yet for its diff now (NIC-2369). Who may see it is checked as for the findings list
 * (`readablePr`). It's refused (409) where the repo config at the PR's base doesn't turn the plan
 * on. It never starts a run. The plan is model output, validated as stored (`parseStoredPlan`); the CLI renders it escaped.
 */
async function planForToken(
  deps: DashboardDeps,
  asker: Asker,
  query: DashboardRequest["query"],
): Promise<DashboardResponse> {
  const pr = await readablePr(asker, query);
  if ("status" in pr) return pr;
  if (
    asker.pullCommits === undefined ||
    asker.repoConfig === undefined ||
    deps.verifyPlan === undefined
  ) {
    return json(501, { error: "this dashboard can't read verification plans" });
  }
  const { headSha, baseSha, mergeBase } = await asker.pullCommits(pr.repo, pr.number);
  let enabled: boolean;
  try {
    enabled = parseRepoConfigYaml(await asker.repoConfig(pr.repo, baseSha)).verify_plan.enabled;
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    return json(409, {
      error: "the repo config at the pull request's base is invalid, so it has no plan",
    });
  }
  if (!enabled) return json(409, { error: VERIFY_PLAN_OFF });
  const stored = await deps.verifyPlan(headKeys(pr.repo, pr.number, headSha).verifyPlan);
  const otherDiff = await planOfOtherDiff(stored, async () => mergeBase);
  return json(200, { headSha, plan: otherDiff ? null : (parseStoredPlan(stored) ?? null) });
}

/**
 * Why the PR's author can't decline this finding (NIC-1203), saying what `decline.blocking_by`
 * could do only where it could. A dashboard session has no GitHub token to check it with, so it
 * points to the CLI and GitHub, where it's checked.
 */
function authorRefusal(
  deps: Pick<AnswerDeps, "multiTenant">,
  target: AnswerTarget,
  asker: Answerer,
  check: AuthorDecline | undefined,
): string {
  if (authorNeverClears(target.ruleCategory)) {
    return "a protected finding can't be declined by the pull request's author; someone else with write access can";
  }
  const base =
    "a blocking finding can't be declined by the pull request's author; someone else with write access can.";
  if (asker.declineSource === undefined) {
    const org = deps.multiTenant === true ? target.repo.split("/")[0] : undefined;
    return `${base} If the repository lists the author in \`decline.blocking_by\`, they can decline it with \`lgtmoose findings ack ${target.id} declined --reason "…"${orgOption(org)}\`, or with \`@lgtmoose ignore\` in its thread on GitHub.`;
  }
  return withHint(base, check === undefined ? undefined : declineRefusal(check));
}

/** What answering needs of the dashboard: also what `@lgtmoose decline` gives it (NIC-1397). */
export type AnswerDeps = Pick<DashboardDeps, "log" | "now" | "multiTenant" | "tenantId"> & {
  store: Pick<DashboardDeps["store"], "answerTarget" | "claimFix" | "declineFinding">;
};

type Answerer = Pick<Asker, "login" | "access" | "declineSource">;

/** `POST /api/findings/:id/ack`: answers one of our findings for `asker`. */
export async function answerFinding(
  deps: AnswerDeps,
  asker: Answerer,
  id: string,
  body: string | undefined,
): Promise<DashboardResponse> {
  const target = await deps.store.answerTarget(id);
  const access = target === undefined ? "none" : await asker.access(target.repo);
  if (target === undefined || access === "none") return json(404, { error: "no such finding" });
  if (access === "membership-unreadable") return json(403, { error: MEMBERSHIP_UNREADABLE });
  if (!isOurs(target.source)) {
    return json(409, { error: "only LGTMoose's own findings are answered here" });
  }
  if (access === "token-read-only") {
    return json(403, {
      error: `this token can't write to ${target.repo}: use \`gh auth token\`, or a classic token with the repo and read:org scopes (GitHub doesn't report a fine-grained token's permissions)`,
    });
  }
  if (access !== "write") return json(403, { error: `needs write access on ${target.repo}` });
  if (body === undefined || body.length > MAX_BODY) return json(400, { error: "bad body" });
  let parsed;
  try {
    parsed = answerRequestSchema.safeParse(JSON.parse(body));
  } catch {
    return json(400, { error: "bad body" });
  }
  if (!parsed.success) {
    return json(400, { error: parsed.error.issues[0]?.message ?? "bad body" });
  }
  const answer = parsed.data;
  if (target.status !== "open" && target.status !== "outdated") {
    return json(409, { error: `already ${target.status.replaceAll("_", " ")}` });
  }
  if (answer.outcome === "fixed" && !target.recheckable) {
    return json(409, {
      error:
        "a recheck can't check this finding (it isn't on a line of a file in the pull request's diff): decline it with a reason, or leave it for a review to raise again",
    });
  }
  // Whether the PR's author may decline it anyway (`decline.blocking_by`, NIC-1203): checked
  // live, with the person's own token, and only when it could make the difference.
  let check: AuthorDecline | undefined;
  if (answer.outcome === "declined") {
    // The rule a resolved thread or `ignore` follows: one that holds a merge isn't self-service.
    const source = asker.declineSource;
    const held = await resolutionHeld(
      target,
      asker.login,
      target.prAuthor,
      async () => "write",
      source === undefined
        ? undefined
        : async () => {
            check = await authorMayDeclineBlocking(
              source,
              target.repo,
              target.number,
              target.prAuthor,
              (message, fields) => deps.log(message, fields),
            );
            return check.allowed;
          },
    );
    if (held !== undefined) {
      // GitHub couldn't be read just now (not a refusal): worth trying again, so 503, not 403.
      const transient =
        check !== undefined &&
        !check.allowed &&
        check.reason === "unread" &&
        check.cause === undefined;
      return json(transient ? 503 : 403, { error: authorRefusal(deps, target, asker, check) });
    }
  }
  let done: boolean;
  try {
    done =
      answer.outcome === "fixed"
        ? await deps.store.claimFix(target.id, asker.login)
        : await deps.store.declineFinding(
            target.id,
            asker.login,
            answer.reason,
            check?.allowed === true,
          );
  } catch (error) {
    // The database's own checks refused it: the request was invalid, not the server.
    if (error instanceof AnswerRefusedError) return json(400, { error: error.message });
    throw error;
  }
  if (!done) return json(409, { error: "already closed" });
  if (answer.outcome === "fixed" && deps.multiTenant === true) {
    const tenantId = deps.tenantId ?? DEFAULT_TENANT_ID;
    emitOnboardingFunnelEvent((message, fields) => deps.log(message, fields), {
      tenantId,
      stage: "first_accepted_finding",
      source: "dashboard.claim_fix",
      eventId: `first_accepted_finding:${tenantId}:${target.id}:fixed`,
      occurredAt: deps.now(),
    });
  }
  // Who answered what; never the reason's text or a token.
  deps.log("finding answered", {
    findingId: target.id,
    repo: target.repo,
    number: target.number,
    outcome: answer.outcome,
    login: asker.login,
  });
  return json(200, { id: target.id, outcome: answer.outcome });
}

/**
 * A request carrying `TOKEN_HEADER`: the findings list or an answer, for the CLI. Undefined when
 * there's no token, so the session handles the request as before.
 */
export async function handleTokenRequest(
  deps: DashboardDeps,
  request: DashboardRequest,
  scopeDeps?: (
    deps: DashboardDeps,
    request: DashboardRequest,
    asker: TokenAsker,
  ) => Promise<{ ok: true; deps: DashboardDeps } | { ok: false; response: DashboardResponse }>,
): Promise<DashboardResponse | undefined> {
  const token = request.headers[TOKEN_HEADER];
  if (token === undefined) return undefined;
  const answer = request.method === "POST" ? ANSWER_PATH.exec(request.path) : null;
  const listing = request.method === "GET" && request.path === "/api/findings";
  const runs = request.method === "GET" && request.path === "/api/runs";
  const plan = request.method === "GET" && request.path === "/api/verify-plan";
  const settings = isSettingsRequest(request);
  if (answer === null && !listing && !runs && !plan && !settings) {
    return json(404, { error: "not found" });
  }
  try {
    const asker = await tokenAsker(deps, token.trim());
    if ("status" in asker) return asker;
    let scoped = deps;
    let scopedAsker = asker;
    if (scopeDeps !== undefined) {
      const resolved = await scopeDeps(deps, request, asker);
      if (!resolved.ok) return resolved.response;
      scoped = resolved.deps;
      const rebound = await tokenAsker(scoped, token.trim());
      if ("status" in rebound) return rebound;
      scopedAsker = rebound;
    }
    if (settings) return await handleSettingsRequest(scoped, scopedAsker, "token", request);
    if (answer?.[1] !== undefined)
      return await answerFinding(scoped, scopedAsker, answer[1], request.body);
    if (runs) return await runsForToken(scoped, scopedAsker, request.query);
    if (plan) return await planForToken(scoped, scopedAsker, request.query);
    return await listForToken(scoped, scopedAsker, request.query);
  } catch (error) {
    const failure = githubFailure(error);
    if (failure === undefined) throw error;
    deps.log("findings request: GitHub refused or unreachable", {
      status: error instanceof DashboardGitHubError ? error.status : undefined,
    });
    return failure;
  }
}

export { ANSWER_PATH, PR_FINDINGS_LIMIT, PR_RUNS_LIMIT, prParams };
