import {
  DASHBOARD_LIST_LIMITS,
  GITHUB_LOGIN,
  payerOf,
  runtimeConfigSchema,
  type Budgets,
  type Payer,
} from "@lgtmoose/config";
import { feedbackReportSchema } from "@lgtmoose/core";
import { DEFAULT_TENANT_ID } from "@lgtmoose/db";
import {
  approveLearning,
  forgetLearning,
  summarizeLearning,
  type Learning,
  type LearningDeps,
  type LearningStatus,
  type LearningStore,
} from "@lgtmoose/learnings";
import { z } from "zod";
import { authorizeUrl, type AccountRole, type DashboardGitHub } from "./dashboard-github.js";
import { emitOnboardingFunnelEvent } from "./onboarding-telemetry.js";
import {
  ANSWER_PATH,
  TOKEN_HEADER,
  answerFinding,
  handleTokenRequest,
  membershipUnreadable,
  PR_FINDINGS_LIMIT,
  PR_RUNS_LIMIT,
  prParams,
  sessionAsker,
  type TokenAsker,
} from "./dashboard-findings.js";
import {
  SESSION_COOKIE,
  SIGN_IN_COOKIE,
  TENANT_COOKIE,
  TENANT_HEADER,
  clearCookie,
  empty,
  json,
  pkceChallenge,
  randomToken,
  redirect,
  safeEqual,
  setCookie,
  sha256Hex,
  sign,
  verify,
  type DashboardRequest,
  type DashboardResponse,
} from "./dashboard-http.js";
import { signInReturn } from "./dashboard-pages.js";
import type { DashboardRateLimiter } from "./dashboard-rate-limit.js";
import {
  decisionReply,
  isOurs,
  type DashboardSession,
  type DashboardStore,
  type ProviderUse,
  type PullRequestState,
} from "./dashboard-store.js";
import {
  arrangeOwnAccounts,
  changeOwnToken,
  listContributors,
  runForViewer,
  type ContributorsDeps,
} from "./dashboard-contributors.js";
import { listWaiting, type WaitingStore } from "./dashboard-waiting.js";
import {
  effectiveBudgets,
  effectivePriceWarnings,
  effectiveSpendWarnings,
  effectiveShadow,
  handleSettingsRequest,
  isSettingsRequest,
  settingsRefused,
  type SettingsStore,
} from "./dashboard-settings.js";
import { BOOTSTRAP_DEFAULTS } from "./bootstrap.js";
import type { Bootstrap, BootstrapStore } from "./bootstrap-store.js";
import {
  EXPORT_ITEM_PATH,
  EXPORT_PATH,
  getExportRoute,
  listExportsRoute,
  requestExport,
  type TenantExportService,
} from "./tenant-exports.js";
import {
  handleDeletionRoute,
  isDeletionStatusReadRoute,
  type DsarDeletionService,
} from "./dsar-deletion.js";
import { handleByoCredentialsRoute, type ByoCredentialsService } from "./dashboard-byo.js";
import { handleOnboardingRoute, type OnboardingService } from "./dashboard-onboarding.js";
import { handleOrgSettingsRoute, type OrgSettingsService } from "./dashboard-org-settings.js";
import {
  handleVerifyEnvironmentsRequest,
  isVerifyEnvironmentsRequest,
  type VerifyEnvironmentsDeps,
} from "./dashboard-verify-envs.js";

/**
 * The dashboard API (NIC-840), behind the dashboard's CloudFront distribution at `/api/*`, so the
 * browser only ever talks to one origin: no CORS, and cookies that are first-party.
 *
 * - **Sign-in:** the App's OAuth with `state` and PKCE, the code exchanged here with the client
 *   secret. Only members of an allowed org (or an authorized active Cloud tenant when
 *   `multiTenant` is enabled) get a session. The person's GitHub token is used to read who they
 *   are and what they can see, then dropped.
 * - **Session:** a random token in a `__Host-`, HttpOnly, Secure, SameSite=Lax cookie; the
 *   database keeps only its SHA-256. It ends after `SESSION_HOURS` (or when GitHub's token would
 *   have), and signing in again re-checks membership.
 * - **Scope:** every read is limited to the repositories the person could see through the App at
 *   sign-in, within the allowed orgs (or active tenant).
 * - **Writes:** a request that changes anything must come from the dashboard's own origin
 *   (`Origin`, and `Sec-Fetch-Site` when the browser sends it), on top of SameSite.
 * - **Findings (NIC-1140):** listed by pull request and answered (fixed or declined), with the
 *   session or, for the CLI, a GitHub token (`dashboard-findings.ts`).
 * - **Runtime settings (NIC-1408):** the deploy file's values with owners' overrides on top
 *   (`dashboard-settings.ts`), with the session or, for the CLI, a GitHub token.
 * - **Verify environments (NIC-1875):** set, listed by name and removed by an owner of a listed
 *   repository's org, with the session only (`dashboard-verify-envs.ts`).
 * - **Learnings:** approving and rejecting go through `approveLearning` and `forgetLearning`, with
 *   the session's login as the actor. Their permission checks read what GitHub said about the
 *   person at sign-in (write access per repository, owner per org), never the App's key, so a
 *   grant GitHub has since taken away lasts until the session ends, at most `SESSION_HOURS`.
 */

export type TenantRole = "owner" | "member";

export interface AuthorizedTenantGrant {
  tenantId: string;
  login: string;
  role: TenantRole;
}

export interface MultiTenantAuth {
  listActiveTenants(): Promise<
    readonly {
      tenantId: string;
      githubInstallationId: number;
      /** The GitHub account the tenant is; null when none was stored, which nobody matches. */
      githubAccountId: number | null;
      login: string;
      status: string;
    }[]
  >;
  isTenantActive?(tenantId: string): Promise<boolean>;
  /** Records verified org member login into `tenant_members` and returns effective `dashboardRole`. */
  syncMemberLogin?(input: {
    tenantId: string;
    githubUserId: number;
    login: string;
    githubRole: TenantRole;
    now: Date;
  }): Promise<TenantRole>;
  /** Looks up current live `dashboardRole` for `(tenantId, githubUserId)` so promotions/demotions apply immediately to active sessions. */
  effectiveMemberRole?(tenantId: string, githubUserId: number): Promise<TenantRole | undefined>;
}

export type TenantScopedDeps = Partial<
  Pick<
    DashboardDeps,
    | "store"
    | "learnings"
    | "bootstraps"
    | "waiting"
    | "contributors"
    | "feedbackReport"
    | "verifyPlan"
    | "settings"
    | "exports"
    | "deletions"
    | "byoCredentials"
    | "onboarding"
    | "orgSettings"
    | "activeTickets"
  >
>;

export interface DashboardDeps {
  store: DashboardStore;
  learnings: LearningStore;
  /** The feedback report (`FEEDBACK_REPORT_KEY`) as stored, or undefined when there's none yet. */
  feedbackReport(): Promise<unknown>;
  /**
   * The text stored at a head's verification plan key (`headKeys().verifyPlan`, NIC-1284), or
   * undefined when there's none. It may read those keys and nothing else. Left out, `lgtmoose
   * plan` is refused.
   */
  verifyPlan?(key: string): Promise<string | undefined>;
  github: DashboardGitHub;
  /** The App's OAuth client; undefined until setup or deploy has stored it. */
  oauthClient(): Promise<{ clientId: string; clientSecret: string } | undefined>;
  /** The key that signs the sign-in cookie. */
  signingKey(): Promise<Buffer>;
  /** The dashboard's origin, `https://<host>`, where the browser is. */
  origin(): Promise<string>;
  /** The deploy config's `allowedOrgs`. */
  allowedOrgs: readonly string[];
  /**
   * The deploy config's `budgets` (NIC-1079), as the file sets them, for spend against the caps.
   * Left out: none.
   */
  budgets?: Budgets;
  /**
   * The deploy config's other runtime sections (`runtimeFileOf`, NIC-1408), as the file sets
   * them: what the Settings page shows without an override. Left out, the schema's defaults.
   */
  runtimeFile?: Record<string, unknown>;
  /**
   * The store for shadow mode as it is now (`live`: out of it), and optionally scoped to
   * `tenantId`, when shadow mode or tenant context can vary per request.
   */
  storeFor?(options: { live: boolean; tenantId?: string }): DashboardStore;
  /**
   * Returns per-request RLS-scoped stores for `activeTenantId` in multi-tenant Cloud mode (`NIC-1556`).
   */
  tenantDeps?(tenantId: string): TenantScopedDeps;
  /** Multi-tenant Cloud OAuth tenant resolution and active-status verification (`NIC-1556`). */
  multiTenantAuth?: MultiTenantAuth;
  /** Optional per-tenant dashboard API rate limiter returning `429` + `Retry-After` (`NIC-1556`). */
  rateLimiter?: DashboardRateLimiter;
  /**
   * Runtime setting overrides (NIC-1408), put over the file's values when a request reads them.
   * Left out, the file's values apply and the settings routes answer 404.
   */
  settings?: SettingsStore;
  /**
   * Verify environments (NIC-1875): the store, the record of changes and `verify.repos`. Left
   * out (docker compose), the routes answer with the CLI's command instead.
   */
  verifyEnvironments?: VerifyEnvironmentsDeps;
  /** Async tenant JSON data and Business audit-log export service (`NIC-1558`). */
  exports?: TenantExportService;
  /** DSAR tenant deletion lifecycle & 5-store purge service (`NIC-1559`). */
  deletions?: DsarDeletionService;
  /** Owner-only Cloud BYO model credential management service (`NIC-1564`). */
  byoCredentials?: ByoCredentialsService;
  /** Self-serve onboarding wizard API service (`NIC-1557`). */
  onboarding?: OnboardingService;
  /** Owner-only Cloud Organization Settings API service (`NIC-1566`). */
  orgSettings?: OrgSettingsService;
  /** Optional active tenant Linear ticket metadata lookup so Settings exposes `tickets.*` overrides. */
  activeTickets?: () => Promise<{ teamKeys: string[] } | undefined>;
  /** GitHub's web URL, for sign-in; github.com by default. */
  webUrl?: string;
  /**
   * Learning from review history (NIC-1080): the bootstraps, and what a request asks for by
   * default. Left out, the dashboard shows none and can't start one.
   */
  bootstraps?: {
    store: BootstrapStore;
    /** Merged PRs a request reads unless it says otherwise. */
    maxPrs: number;
    /**
     * Why none can start here (`bootstrapRefusal`: only personal providers, so nothing to run its
     * batches on). The page says so, and a request is refused with it.
     */
    refusal?: string;
  };
  /**
   * The Contributors page and people's own Claude tokens (NIC-1231). Left out, the page lists no
   * one and the token form isn't offered.
   */
  contributors?: ContributorsDeps;
  /**
   * PRs turned away for their author's credentials (the access gate), for owners' "Waiting on
   * credentials" list. Left out, the list is empty.
   */
  waiting?: WaitingStore;
  /** Multi-tenant Cloud mode (`MULTI_TENANT=true`). */
  multiTenant?: boolean;
  /** Tenant UUID scoping this dashboard session/deployment (`DEFAULT_TENANT_ID` when self-hosted). */
  tenantId?: string;
  /**
   * The GitHub account ID of a token request's tenant (NIC-2499), null when none is stored: a role
   * counts only in that account, whatever its login. Left out: no tenant was chosen.
   */
  tenantAccountId?: number | null;
  /** Optional downstream extension route handlers mounted after auth and built-in routes. */
  extensions?: readonly DashboardRouteExtension[];
  now(): Date;
  log(message: string, fields?: Record<string, unknown>): void;
}

/** Route descriptor matching an extension's API endpoints (`NIC-1568`). */
export interface DashboardExtensionRoute {
  method: string;
  path: string;
  ownerOnly: boolean;
}

/** Authenticated HTTP route extension hook for downstream dashboard servers (`NIC-1568`). */
export interface DashboardRouteExtension {
  routes?: readonly DashboardExtensionRoute[];
  handle(context: {
    deps: DashboardDeps;
    session: DashboardSession;
    request: DashboardRequest;
    tenantId?: string;
    activeRole?: TenantRole;
  }): Promise<DashboardResponse | undefined>;
}

/**
 * Each provider's use with who pays for it (NIC-1499), from the deploy file's providers
 * (`runtimeFile`). A provider the file no longer has, or a personal one (each person's own
 * credential decides), gets no `payer`: the page shows it as unknown.
 */
function withPayers(
  rows: readonly ProviderUse[],
  runtimeFile: Record<string, unknown> | undefined,
): (ProviderUse & { payer?: Payer })[] {
  const parsed = runtimeConfigSchema.shape.providers.safeParse(runtimeFile?.providers);
  const providers = parsed.success ? parsed.data : {};
  return rows.map((row) => {
    const provider = Object.hasOwn(providers, row.providerId)
      ? providers[row.providerId]
      : undefined;
    return provider === undefined || provider.credentials === "personal"
      ? row
      : { ...row, payer: payerOf(provider) };
  });
}

/**
 * This month's estimated spend against the deploy config's caps (NIC-1079): each of the
 * person's repositories, and the whole deployment's only for an owner of one of its orgs, since
 * it adds up repositories they may not see. A repository's own `.lgtmoose.yaml` can lower its
 * caps further; those aren't shown here.
 */
async function spendView(deps: DashboardDeps, session: DashboardSession, now: Date) {
  const totals = await deps.store.spendThisMonth(session.repos, now);
  const { budgets, tenantBounds } = await effectiveBudgets(deps);
  const [tenantBudget, activeContributors] = await Promise.all([
    deps.store.tenantUsageBudget === undefined
      ? undefined
      : deps.store.tenantUsageBudget(now, tenantBounds),
    deps.store.activeContributorCount === undefined
      ? undefined
      : deps.store.activeContributorCount(now),
  ]);
  const showTenantBudget =
    tenantBudget !== undefined &&
    (deps.multiTenant === true ||
      tenantBudget.daily.capUsd !== undefined ||
      tenantBudget.monthly.capUsd !== undefined ||
      tenantBudget.daily.capReviewUnits !== undefined ||
      tenantBudget.monthly.capReviewUnits !== undefined);
  // The total shown is the organization's own with several tenants, so its cap is too: the
  // deployment's counts what the others spent (NIC-2435).
  const monthlyUsdCap =
    deps.multiTenant === true ? tenantBudget?.monthly.capUsd : budgets.monthlyUsd;
  // The lower of the two is the one a review is held to (`capsFor`, NIC-2420).
  const perRepoCaps = [
    budgets.perRepoMonthlyUsd,
    deps.multiTenant === true ? tenantBudget?.monthly.perRepoCapUsd : undefined,
  ].filter((cap) => cap !== undefined);
  const perRepoMonthlyUsdCap = perRepoCaps.length === 0 ? undefined : Math.min(...perRepoCaps);
  const overageCapUsd = deps.multiTenant === true ? tenantBudget?.monthly.overageCapUsd : undefined;
  return {
    month: now.toISOString().slice(0, 7),
    // Tiers whose spend is priced for another model (NIC-1501).
    priceWarnings: await effectivePriceWarnings(deps),
    caps: {
      ...(monthlyUsdCap === undefined ? {} : { monthlyUsd: monthlyUsdCap }),
      ...(perRepoMonthlyUsdCap === undefined ? {} : { perRepoMonthlyUsd: perRepoMonthlyUsdCap }),
      ...(overageCapUsd === undefined ? {} : { overageCapUsd }),
      ...(budgets.perPullRequest.costPerDayUsd === undefined
        ? {}
        : { prCostPerDayUsd: budgets.perPullRequest.costPerDayUsd }),
      ...(budgets.perPullRequest.runsPerDay === undefined
        ? {}
        : { prRunsPerDay: budgets.perPullRequest.runsPerDay }),
    },
    ...(session.ownerOrgs.length === 0
      ? {}
      : { deploymentUsd: totals.monthUsd, spendWarnings: await effectiveSpendWarnings(deps) }),
    repos: totals.repos,
    ...(showTenantBudget
      ? {
          tenantBudget: {
            ...tenantBudget,
            ...(activeContributors === undefined ? {} : { activeContributors }),
          },
        }
      : {}),
  };
}

/** How long a session lasts before signing in again. */
export const SESSION_HOURS = 8;
/** How long the trip to GitHub and back may take. */
const SIGN_IN_SECONDS = 10 * 60;
/** Repositories kept per session; an org with more shows the first ones by name. */
export const REPO_LIMIT = 2000;
const FINDINGS_LIMIT = DASHBOARD_LIST_LIMITS.findings;
const RUNS_LIMIT = DASHBOARD_LIST_LIMITS.runs;
/** How far back provider usage is summed. */
export const USAGE_DAYS = 30;

/** Why sign-in didn't finish, as the page is told in `/signed-out?error=…`: codes only. */
export type SignInError = "denied" | "expired" | "github" | "not-configured" | "not-member";

export const CALLBACK_PATH = "/api/auth/callback";

const signInSchema = z.object({
  state: z.string().min(16),
  verifier: z.string().min(43),
  expiresAt: z.number(),
  /** The page to return to (`signInReturn`). */
  next: z.string().optional(),
});

const REPO_PARAM = /^[a-z0-9_.-]+\/[a-z0-9_.-]+$/;

function signedOut(error: SignInError, cookies: string[] = []): DashboardResponse {
  return redirect(`/signed-out?error=${error}`, cookies);
}

/** Whether a request that changes state came from the dashboard's own pages. */
function fromDashboard(request: DashboardRequest, origin: string): boolean {
  const site = request.headers["sec-fetch-site"];
  if (site !== undefined && site !== "same-origin") return false;
  return request.headers.origin === origin;
}

async function currentSession(
  deps: DashboardDeps,
  request: DashboardRequest,
): Promise<{ hash: string; session: DashboardSession } | undefined> {
  const token = request.cookies[SESSION_COOKIE];
  if (token === undefined || token === "") return undefined;
  const hash = sha256Hex(token);
  const session = await deps.store.session(hash, deps.now());
  return session === undefined ? undefined : { hash, session };
}

async function login(deps: DashboardDeps, request?: DashboardRequest): Promise<DashboardResponse> {
  const client = await deps.oauthClient();
  if (client === undefined) return signedOut("not-configured");
  const origin = await deps.origin();
  const state = randomToken();
  const verifier = randomToken(48);
  const next = signInReturn(request?.query.next);
  const cookie = sign(await deps.signingKey(), {
    state,
    verifier,
    expiresAt: deps.now().getTime() + SIGN_IN_SECONDS * 1000,
    ...(next === undefined ? {} : { next }),
  });
  return redirect(
    authorizeUrl({
      ...(deps.webUrl === undefined ? {} : { webUrl: deps.webUrl }),
      clientId: client.clientId,
      redirectUri: `${origin}${CALLBACK_PATH}`,
      state,
      codeChallenge: pkceChallenge(verifier),
    }),
    [setCookie(SIGN_IN_COOKIE, cookie, SIGN_IN_SECONDS)],
  );
}

const tenantCookieSchema = z.object({
  s: z.string().min(16),
  a: z.string().min(1),
  t: z
    .array(
      z.object({
        id: z.string().min(1),
        l: z.string().min(1),
        r: z.enum(["owner", "member"]),
      }),
    )
    .min(1),
});

type TenantCookiePayload = z.infer<typeof tenantCookieSchema>;

interface ActiveTenantContext {
  activeTenant: AuthorizedTenantGrant;
  tenants: AuthorizedTenantGrant[];
  cookie: TenantCookiePayload;
}

const tenantSwitchSchema = z.object({
  tenantId: z.string().trim().min(1).max(128),
});

function scopeSessionToTenant(
  session: DashboardSession,
  grant: { login: string; role: TenantRole },
): DashboardSession {
  const org = grant.login.toLowerCase();
  const prefix = `${org}/`;
  return {
    ...session,
    orgs: [org],
    ownerOrgs: grant.role === "owner" ? [org] : [],
    repos: session.repos.filter((repo) => repo.toLowerCase().startsWith(prefix)),
    writeRepos: session.writeRepos.filter((repo) => repo.toLowerCase().startsWith(prefix)),
  };
}

async function resolveMultiTenantLogin(
  deps: DashboardDeps,
  token: string,
  user: string,
  userId?: number,
): Promise<{
  tenants: AuthorizedTenantGrant[];
  orgs: string[];
  ownerOrgs: string[];
  repos: string[];
  writeRepos: string[];
}> {
  const activeTenants = (await deps.multiTenantAuth?.listActiveTenants()) ?? [];
  const installs = await deps.github.userInstallations?.(token, REPO_LIMIT);
  const byInstallId = new Map(installs?.map((entry) => [entry.installationId, entry]) ?? []);

  const tenants: AuthorizedTenantGrant[] = [];
  const seenTenants = new Set<string>();
  const orgs: string[] = [];
  const ownerOrgs: string[] = [];
  const reposSet = new Set<string>();
  const writeReposSet = new Set<string>();
  const now = deps.now();

  for (const tenant of activeTenants) {
    if (seenTenants.has(tenant.tenantId)) continue;
    const matchedInstall = byInstallId.get(tenant.githubInstallationId);
    // When userInstallations is supported by GitHub, require an exact githubInstallationId match.
    if (installs !== undefined && matchedInstall === undefined) {
      continue;
    }
    if (tenant.githubAccountId === null) {
      logNoAccountId(deps, tenant.tenantId);
      continue;
    }
    // The account's login now, which a rename changes; the stored one is from the installation.
    const lowerLogin = (matchedInstall?.login ?? tenant.login).toLowerCase();
    const { role: ghRole, accountId }: AccountRole =
      lowerLogin === user.toLowerCase()
        ? { role: "admin", ...(userId === undefined ? {} : { accountId: userId }) }
        : await deps.github.accountRole(token, lowerLogin);
    if (ghRole === "none" || ghRole === "unreadable") continue;
    // The tenant is the account with its ID, not whichever has its login.
    if (accountId !== tenant.githubAccountId) continue;
    const githubRole: TenantRole = ghRole === "admin" ? "owner" : "member";
    let role: TenantRole = githubRole;
    if (userId !== undefined && deps.multiTenantAuth?.syncMemberLogin !== undefined) {
      role = await deps.multiTenantAuth.syncMemberLogin({
        tenantId: tenant.tenantId,
        githubUserId: userId,
        login: user,
        githubRole,
        now,
      });
    }
    seenTenants.add(tenant.tenantId);
    tenants.push({ tenantId: tenant.tenantId, login: lowerLogin, role });
    if (!orgs.includes(lowerLogin)) orgs.push(lowerLogin);
    if (role === "owner" && !ownerOrgs.includes(lowerLogin)) ownerOrgs.push(lowerLogin);
    if (matchedInstall !== undefined) {
      for (const repo of matchedInstall.repos) reposSet.add(repo);
      for (const repo of matchedInstall.writeRepos) writeReposSet.add(repo);
    }
  }

  if (installs === undefined && orgs.length > 0) {
    const visible = await deps.github.visibleRepos(token, new Set(orgs), REPO_LIMIT);
    return {
      tenants,
      orgs,
      ownerOrgs,
      repos: visible.repos,
      writeRepos: visible.writeRepos,
    };
  }

  return {
    tenants,
    orgs,
    ownerOrgs,
    repos: [...reposSet].sort().slice(0, REPO_LIMIT),
    writeRepos: [...writeReposSet].sort().slice(0, REPO_LIMIT),
  };
}

function checkTenantRateLimit(
  deps: DashboardDeps,
  tenantId: string,
): DashboardResponse | undefined {
  if (deps.rateLimiter === undefined) return undefined;
  const limit = deps.rateLimiter.check(tenantId, deps.now().getTime());
  if (limit.allowed) return undefined;
  const retryAfterSeconds = limit.retryAfterSeconds ?? 1;
  return {
    status: 429,
    headers: {
      "cache-control": "no-store",
      "content-type": "application/json; charset=utf-8",
      "retry-after": String(retryAfterSeconds),
    },
    cookies: [],
    body: JSON.stringify({ error: "rate_limited", retryAfterSeconds }),
  };
}

/** What an owner in `?repo=` may look like to be asked about: old logins break `GITHUB_LOGIN`. */
const ACCOUNT_NAME = /^[a-z0-9_-]+$/;

/** What someone with no role in the organization `?org=` names is told, whether it's here or not. */
const ANSWER_REFUSED =
  "only a member of the organization may answer its findings (a token must be able to read your org membership: `gh auth token` can)";

/** A tenant with no GitHub account ID is refused to everyone until its installation gives one. */
function logNoAccountId(deps: DashboardDeps, tenantId: string): void {
  deps.log("tenant refused: no GitHub account ID is stored for it", { tenantId });
}

/**
 * The dependencies for a token request's tenant. A settings request (NIC-2496) or an
 * answer to a finding (NIC-2498) may name it by its login, `?org=`: that only chooses the tenant,
 * and what the person may do in it is checked after, as with the tenant header.
 *
 * A login, `?org=` or the owner in `?repo=`, chooses the tenant whose stored GitHub account ID is
 * the one GitHub gives for that login (NIC-2499), never the tenant stored with that login. When
 * two active tenants have one account ID, it's the newest: GitHub allows one installation of the
 * App per account, so the older one is gone and its `deleted` event never came.
 *
 * An owner in `?repo=` that chooses no tenant is refused, in the same words to everyone (NIC-2498).
 * The deployment's own settings and findings, from before it had tenants, are given to no one.
 */
async function resolveTokenDeps(
  given: DashboardDeps,
  request: DashboardRequest,
  asker: TokenAsker,
): Promise<{ ok: true; deps: DashboardDeps } | { ok: false; response: DashboardResponse }> {
  const scopeWithShadow = async (base: DashboardDeps, tenantId?: string): Promise<DashboardDeps> =>
    base.storeFor === undefined
      ? base
      : {
          ...base,
          store: base.storeFor({
            live: !(await effectiveShadow(base)),
            ...(tenantId === undefined ? {} : { tenantId }),
          }),
        };

  const settings = isSettingsRequest(request);
  const answering = request.method === "POST" && ANSWER_PATH.test(request.path);
  const org = settings || answering ? request.query.org?.toLowerCase() : undefined;
  if (given.multiTenant !== true || given.multiTenantAuth === undefined) {
    if (org !== undefined) {
      const shared = answering
        ? "keeps all its organizations' findings together"
        : "has one set of settings, for all its organizations";
      const error = `this deployment ${shared}: leave out --org (\`org\`)`;
      return { ok: false, response: json(400, { error }) };
    }
    return { ok: true, deps: await scopeWithShadow(given) };
  }

  const isTokenRoute =
    answering ||
    (request.method === "GET" &&
      (request.path === "/api/findings" ||
        request.path === "/api/runs" ||
        request.path === "/api/verify-plan")) ||
    settings;
  if (!isTokenRoute) {
    return { ok: true, deps: given };
  }

  const headerTenantId = request.headers[TENANT_HEADER]?.trim();
  const repoParam = request.query.repo?.trim().toLowerCase();
  if (org !== undefined) {
    if (!GITHUB_LOGIN.test(org)) {
      return { ok: false, response: json(400, { error: "--org (`org`) isn't a GitHub login" }) };
    }
  }
  const byHeader = org === undefined && headerTenantId !== undefined && headerTenantId !== "";
  const named = org ?? (byHeader ? undefined : repoParam?.split("/")[0]);
  // Before the tenants are read, so a stranger can't tell which organizations are here.
  const account: AccountRole =
    named !== undefined && ACCOUNT_NAME.test(named) ? await asker.account(named) : { role: "none" };
  if (org !== undefined && account.role === "none") {
    return {
      ok: false,
      response: settings ? settingsRefused(request.method) : json(403, { error: ANSWER_REFUSED }),
    };
  }
  if (account.role === "unreadable") {
    const error = membershipUnreadable(settings ? "settings need" : "seeing findings needs");
    return { ok: false, response: json(403, { error }) };
  }
  const activeTenants = await given.multiTenantAuth.listActiveTenants();

  const stored = activeTenants.filter((tenant) => tenant.login.toLowerCase() === named);
  for (const tenant of stored) {
    if (tenant.githubAccountId === null) logNoAccountId(given, tenant.tenantId);
  }
  // Oldest first, so the last is the newest.
  let targetTenant =
    account.accountId === undefined
      ? undefined
      : activeTenants.findLast((tenant) => tenant.githubAccountId === account.accountId);
  if (org !== undefined) {
    if (targetTenant === undefined) {
      const error = `${org} isn't an active organization on this deployment`;
      return { ok: false, response: json(403, { error }) };
    }
    if (
      (headerTenantId && headerTenantId !== targetTenant.tenantId) ||
      (repoParam && repoParam.split("/")[0] !== org)
    ) {
      return { ok: false, response: json(403, { error: "forbidden tenant" }) };
    }
  } else if (byHeader) {
    targetTenant = activeTenants.find((tenant) => tenant.tenantId === headerTenantId);
    if (targetTenant === undefined) {
      return { ok: false, response: json(403, { error: "forbidden tenant" }) };
    }
    if (targetTenant.githubAccountId === null) logNoAccountId(given, targetTenant.tenantId);
    if (repoParam !== undefined && repoParam !== "") {
      const repoOwner = repoParam.split("/")[0] ?? "";
      if (repoOwner !== targetTenant.login.toLowerCase()) {
        return { ok: false, response: json(403, { error: "forbidden tenant" }) };
      }
    }
  } else if (repoParam !== undefined && repoParam !== "") {
    if (targetTenant === undefined) {
      // Without an allowed org, the findings, runs and plan answer as for a repository the person
      // can't see, and an answer as for a finding that isn't there.
      return settings
        ? { ok: false, response: settingsRefused(request.method) }
        : { ok: true, deps: { ...given, allowedOrgs: [] } };
    }
  } else {
    const error =
      settings || answering
        ? "this deployment has several organizations: name yours with --org <login> (`org`, or the x-lgtmoose-tenant header)"
        : "give x-lgtmoose-tenant header in multi-tenant mode";
    return { ok: false, response: json(400, { error }) };
  }

  if (given.multiTenantAuth.isTenantActive !== undefined) {
    const active = await given.multiTenantAuth.isTenantActive(targetTenant.tenantId);
    if (!active) {
      return { ok: false, response: json(403, { error: "tenant inactive" }) };
    }
  }

  const limited = checkTenantRateLimit(given, targetTenant.tenantId);
  if (limited !== undefined) return { ok: false, response: limited };

  const scopedBase: DashboardDeps = {
    ...given,
    ...given.tenantDeps?.(targetTenant.tenantId),
    tenantId: targetTenant.tenantId,
    tenantAccountId: targetTenant.githubAccountId,
    allowedOrgs: [named ?? targetTenant.login.toLowerCase()],
  };
  return { ok: true, deps: await scopeWithShadow(scopedBase, targetTenant.tenantId) };
}

async function resolveActiveTenant(
  deps: DashboardDeps,
  sessionHash: string,
  session: DashboardSession,
  request: DashboardRequest,
): Promise<
  | { ok: true; session: DashboardSession; tenantId: string; context?: ActiveTenantContext }
  | { ok: false; response: DashboardResponse }
> {
  const rawTenantCookie = request.cookies[TENANT_COOKIE];
  const headerTenantId = request.headers[TENANT_HEADER]?.trim();

  if (rawTenantCookie === undefined) {
    if (deps.multiTenant === true && deps.multiTenantAuth !== undefined) {
      return {
        ok: false,
        response: json(401, { error: "signed-out" }, [
          clearCookie(SESSION_COOKIE),
          clearCookie(TENANT_COOKIE),
        ]),
      };
    }
    const fallbackTenantId = deps.tenantId ?? DEFAULT_TENANT_ID;
    if (
      headerTenantId !== undefined &&
      headerTenantId !== "" &&
      headerTenantId !== fallbackTenantId
    ) {
      return { ok: false, response: json(403, { error: "forbidden tenant" }) };
    }
    return { ok: true, session, tenantId: fallbackTenantId };
  }

  const parsed = tenantCookieSchema.safeParse(verify(await deps.signingKey(), rawTenantCookie));
  if (!parsed.success || !safeEqual(parsed.data.s, sessionHash.slice(0, 16))) {
    return {
      ok: false,
      response: json(401, { error: "signed-out" }, [
        clearCookie(SESSION_COOKIE),
        clearCookie(TENANT_COOKIE),
      ]),
    };
  }

  const requestedTenantId =
    headerTenantId !== undefined && headerTenantId !== "" ? headerTenantId : parsed.data.a;
  const grant = parsed.data.t.find((entry) => entry.id === requestedTenantId);
  if (grant === undefined) {
    return { ok: false, response: json(403, { error: "forbidden tenant" }) };
  }

  let resolvedRole: TenantRole = grant.r;
  if (session.userId !== undefined && deps.multiTenantAuth?.effectiveMemberRole !== undefined) {
    const liveRole = await deps.multiTenantAuth.effectiveMemberRole(grant.id, session.userId);
    if (liveRole !== undefined) resolvedRole = liveRole;
  }

  if (deps.multiTenantAuth?.isTenantActive !== undefined) {
    const active = await deps.multiTenantAuth.isTenantActive(grant.id);
    if (!active) {
      const canReadPurged =
        resolvedRole === "owner" &&
        isDeletionStatusReadRoute(request.method, request.path) &&
        (await (deps.tenantDeps?.(grant.id).deletions ?? deps.deletions)?.getDeletion())?.status ===
          "purged";
      if (!canReadPurged) {
        return { ok: false, response: json(403, { error: "tenant inactive" }) };
      }
    }
  }

  const activeTenant: AuthorizedTenantGrant = {
    tenantId: grant.id,
    login: grant.l,
    role: resolvedRole,
  };
  const tenants = parsed.data.t.map((entry) => ({
    tenantId: entry.id,
    login: entry.l,
    role: entry.id === grant.id ? resolvedRole : entry.r,
  }));
  return {
    ok: true,
    session: scopeSessionToTenant(session, activeTenant),
    tenantId: grant.id,
    context: { activeTenant, tenants, cookie: parsed.data },
  };
}

async function handleTenantSwitch(
  deps: DashboardDeps,
  session: DashboardSession,
  activeTenantId: string,
  tenantContext: ActiveTenantContext | undefined,
  body: string | undefined,
): Promise<DashboardResponse> {
  if (body === undefined || body.length > 4096) return json(400, { error: "bad body" });
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(body);
  } catch {
    return json(400, { error: "bad body" });
  }
  const parsed = tenantSwitchSchema.safeParse(parsedJson);
  if (!parsed.success) return json(400, { error: "bad body" });

  if (tenantContext === undefined) {
    if (parsed.data.tenantId === activeTenantId) {
      return json(200, {
        activeTenantId,
        activeRole: session.ownerOrgs.length > 0 ? "owner" : "member",
      });
    }
    return json(403, { error: "forbidden tenant" });
  }

  const nextGrant = tenantContext.cookie.t.find((entry) => entry.id === parsed.data.tenantId);
  if (nextGrant === undefined) {
    return json(403, { error: "forbidden tenant" });
  }

  if (deps.multiTenantAuth?.isTenantActive !== undefined) {
    const active = await deps.multiTenantAuth.isTenantActive(nextGrant.id);
    if (!active) {
      return json(403, { error: "tenant inactive" });
    }
  }

  let resolvedRole: TenantRole = nextGrant.r;
  if (session.userId !== undefined && deps.multiTenantAuth?.effectiveMemberRole !== undefined) {
    const liveRole = await deps.multiTenantAuth.effectiveMemberRole(nextGrant.id, session.userId);
    if (liveRole !== undefined) resolvedRole = liveRole;
  }

  const nextCookiePayload: TenantCookiePayload = {
    ...tenantContext.cookie,
    a: nextGrant.id,
    t: tenantContext.cookie.t.map((entry) =>
      entry.id === nextGrant.id ? { ...entry, r: resolvedRole } : entry,
    ),
  };
  const signedCookie = sign(await deps.signingKey(), nextCookiePayload);
  const maxAge = Math.max(
    1,
    Math.floor((session.expiresAt.getTime() - deps.now().getTime()) / 1000),
  );
  const tenant: AuthorizedTenantGrant = {
    tenantId: nextGrant.id,
    login: nextGrant.l,
    role: resolvedRole,
  };
  const nextTenants = tenantContext.tenants.map((entry) =>
    entry.tenantId === nextGrant.id ? { ...entry, role: resolvedRole } : entry,
  );
  return json(
    200,
    {
      activeTenantId: nextGrant.id,
      activeRole: resolvedRole,
      tenant,
      tenants: nextTenants,
    },
    [setCookie(TENANT_COOKIE, signedCookie, maxAge)],
  );
}

async function callback(
  deps: DashboardDeps,
  request: DashboardRequest,
): Promise<DashboardResponse> {
  // The sign-in cookie is single use: cleared whatever happens next.
  const clear = [clearCookie(SIGN_IN_COOKIE)];
  if (request.query.error !== undefined) return signedOut("denied", clear);
  const signIn = signInSchema.safeParse(
    verify(await deps.signingKey(), request.cookies[SIGN_IN_COOKIE]),
  );
  const state = request.query.state;
  const code = request.query.code;
  if (
    !signIn.success ||
    signIn.data.expiresAt <= deps.now().getTime() ||
    state === undefined ||
    code === undefined ||
    !safeEqual(state, signIn.data.state)
  ) {
    return signedOut("expired", clear);
  }
  const client = await deps.oauthClient();
  if (client === undefined) return signedOut("not-configured", clear);
  try {
    const origin = await deps.origin();
    const exchanged = await deps.github.exchangeCode({
      clientId: client.clientId,
      clientSecret: client.clientSecret,
      code,
      redirectUri: `${origin}${CALLBACK_PATH}`,
      verifier: signIn.data.verifier,
    });
    if (exchanged === undefined) return signedOut("expired", clear);
    const { token } = exchanged;
    // The numeric ID too (NIC-1231): the person's own Claude token is stored under it.
    const { login: user, id: userId } = await deps.github.identity(token);
    let orgs: string[] = [];
    let ownerOrgs: string[] = [];
    let repos: string[] = [];
    let writeRepos: string[] = [];
    let authorizedTenants: AuthorizedTenantGrant[] = [];

    if (deps.multiTenant === true && deps.multiTenantAuth !== undefined) {
      const resolved = await resolveMultiTenantLogin(deps, token, user, userId);
      orgs = resolved.orgs;
      ownerOrgs = resolved.ownerOrgs;
      repos = resolved.repos;
      writeRepos = resolved.writeRepos;
      authorizedTenants = resolved.tenants;
      if (authorizedTenants.length === 0) {
        deps.log("dashboard sign-in refused: no authorized active Cloud tenant", { login: user });
        return signedOut("not-member", clear);
      }
    } else {
      for (const org of deps.allowedOrgs) {
        const name = org.toLowerCase();
        // A user account in allowedOrgs has one member, who owns it: its own login.
        const role = name === user.toLowerCase() ? "admin" : await deps.github.orgRole(token, org);
        if (role === "none") continue;
        orgs.push(name);
        if (role === "admin") ownerOrgs.push(name);
      }
      if (orgs.length === 0) {
        deps.log("dashboard sign-in refused: not a member of an allowed org", { login: user });
        return signedOut("not-member", clear);
      }
      const visible = await deps.github.visibleRepos(token, new Set(orgs), REPO_LIMIT);
      repos = visible.repos;
      writeRepos = visible.writeRepos;
    }

    const now = deps.now();
    const hours = SESSION_HOURS * 3600;
    const seconds = Math.min(hours, exchanged.expiresInSeconds ?? hours);
    const session = randomToken();
    const sessionHash = sha256Hex(session);
    await deps.store.createSession(sessionHash, {
      login: user,
      userId,
      orgs,
      repos,
      writeRepos,
      ownerOrgs,
      expiresAt: new Date(now.getTime() + seconds * 1000),
    });
    await deps.store.deleteExpired(now);
    deps.log("dashboard sign-in", { login: user, orgs, repos: repos.length });

    const responseCookies = [...clear, setCookie(SESSION_COOKIE, session, seconds)];
    const initialTenant = authorizedTenants[0];
    if (initialTenant !== undefined) {
      const tenantPayload: TenantCookiePayload = {
        s: sessionHash.slice(0, 16),
        a: initialTenant.tenantId,
        t: authorizedTenants.map((entry) => ({
          id: entry.tenantId,
          l: entry.login,
          r: entry.role,
        })),
      };
      responseCookies.push(
        setCookie(TENANT_COOKIE, sign(await deps.signingKey(), tenantPayload), seconds),
      );
    }

    if (deps.multiTenant === true) {
      const tenantId = initialTenant?.tenantId ?? deps.tenantId ?? DEFAULT_TENANT_ID;
      emitOnboardingFunnelEvent((message, fields) => deps.log(message, fields), {
        tenantId,
        stage: "dashboard_sign_in",
        source: "dashboard.oauth_callback",
        eventId: `dashboard_sign_in:${tenantId}:${sessionHash.slice(0, 16)}`,
        occurredAt: now,
      });
    }
    return redirect(signInReturn(signIn.data.next) ?? "/", responseCookies);
  } catch (error) {
    deps.log("dashboard sign-in failed", {
      error: error instanceof Error ? error.message : String(error),
    });
    return signedOut("github", clear);
  }
}

/** The repositories a read covers: one the person can see, or all of them. */
function scope(session: DashboardSession, repo: string | undefined): string[] | undefined {
  if (repo === undefined || repo === "") return session.repos;
  const name = repo.toLowerCase();
  if (!REPO_PARAM.test(name) || !session.repos.includes(name)) return undefined;
  return [name];
}

/**
 * What's known of the pull requests a list is about: those of its `rows`, or the one asked for,
 * which may have none (NIC-2717). When it can't be read the list is sent without it, so nothing is
 * taken as closed.
 */
async function pullStates(
  deps: DashboardDeps,
  session: DashboardSession,
  repos: readonly string[],
  number: number | undefined,
  rows: readonly { repo: string; number: number }[],
): Promise<{ pullRequests?: PullRequestState[] }> {
  const pulls = number === undefined ? rows : repos.map((repo) => ({ repo, number }));
  try {
    return { pullRequests: await deps.store.pullRequestStates(pulls, session.userId) };
  } catch (error) {
    deps.log("dashboard pull request states unreadable", {
      level: "error",
      error: error instanceof Error ? error.message : String(error),
    });
    return {};
  }
}

const LEARNING_STATUSES: readonly LearningStatus[] = ["pending", "active", "retired"];
/** The most learnings one list shows, newest first. */
const LEARNINGS_LIMIT = DASHBOARD_LIST_LIMITS.learnings;
const LEARNING_ACTION = /^\/api\/learnings\/([0-9a-f-]{36})\/(approve|reject)$/;

/** Whether the person may see a learning: one of their repositories', or an org-wide one of theirs. */
function canSee(session: DashboardSession, learning: Learning): boolean {
  return learning.repo === undefined
    ? session.orgs.includes(learning.org.toLowerCase())
    : session.repos.includes(learning.repo.toLowerCase());
}

/** A learning as the dashboard shows it: its text is untrusted, and the page shows it as text. */
function learningView(learning: Learning) {
  return {
    id: learning.id,
    status: learning.status,
    kind: learning.kind,
    category: learning.category,
    scope: summarizeLearning(learning).scope,
    org: learning.org,
    repo: learning.repo,
    text: learning.text,
    author: learning.author,
    sourceRepo: learning.sourceRepo,
    sourcePr: learning.sourcePr,
    hits: learning.hits,
    createdAt: learning.createdAt.toISOString(),
    lastUsedAt: learning.lastUsedAt?.toISOString(),
    retiredAt: learning.retiredAt?.toISOString(),
  };
}

/**
 * The learnings policy's permission readers, answered from the session: what GitHub said about
 * the signed-in person at sign-in. Anyone else has no access.
 */
function sessionAccess(session: DashboardSession): Omit<LearningDeps, "store"> {
  const isSelf = (login: string) => login.toLowerCase() === session.login.toLowerCase();
  return {
    async permissions(repo, login) {
      const name = repo.toLowerCase();
      if (!isSelf(login) || !session.repos.includes(name)) return "none";
      return session.writeRepos.includes(name) ? "write" : "read";
    },
    async orgRoles(org, login) {
      const name = org.toLowerCase();
      if (!isSelf(login) || !session.orgs.includes(name)) return "none";
      return session.ownerOrgs.includes(name) ? "admin" : "member";
    },
  };
}

async function listLearnings(
  deps: DashboardDeps,
  session: DashboardSession,
  status: string | undefined,
): Promise<DashboardResponse> {
  const wanted = status ?? "pending";
  if (!(LEARNING_STATUSES as readonly string[]).includes(wanted)) {
    return json(400, { error: "unknown status" });
  }
  const lists = await Promise.all(
    session.orgs.map((org) => deps.learnings.list({ org, status: wanted as LearningStatus })),
  );
  const learnings = lists
    .flat()
    .filter((learning) => canSee(session, learning))
    .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
    .slice(0, LEARNINGS_LIMIT)
    .map(learningView);
  return json(200, { learnings });
}

/** How far back "learned this week" and "not followed" look. */
const ACTIVITY_DAYS = 7;

/**
 * What LGTMoose learned lately (NIC-1081): learnings proposed in the last week, pending or
 * active, and active learnings a declined finding showed weren't followed, for a person to
 * sharpen or retire. Only the person's repositories' and orgs' learnings.
 */
async function learningActivity(
  deps: DashboardDeps,
  session: DashboardSession,
): Promise<DashboardResponse> {
  const since = new Date(deps.now().getTime() - ACTIVITY_DAYS * 24 * 3600 * 1000);
  const perOrg = await Promise.all(
    session.orgs.map(async (org) => ({
      learnings: (await deps.learnings.list({ org })).filter((learning) =>
        canSee(session, learning),
      ),
      notFollowed: await deps.learnings.notFollowedSince(org, since),
    })),
  );
  const all = perOrg.flatMap((entry) => entry.learnings);
  const learned = all
    .filter((learning) => learning.status !== "retired" && learning.createdAt >= since)
    .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
    .slice(0, LEARNINGS_LIMIT)
    .map(learningView);
  const counts = new Map(perOrg.flatMap((entry) => [...entry.notFollowed]));
  const notFollowed = all
    .filter((learning) => learning.status === "active" && (counts.get(learning.id) ?? 0) > 0)
    .map((learning) => ({ ...learningView(learning), notFollowed: counts.get(learning.id) ?? 0 }))
    .sort((a, b) => b.notFollowed - a.notFollowed)
    .slice(0, LEARNINGS_LIMIT);
  return json(200, { days: ACTIVITY_DAYS, learned, notFollowed });
}

async function changeLearning(
  deps: DashboardDeps,
  session: DashboardSession,
  id: string,
  action: "approve" | "reject",
): Promise<DashboardResponse> {
  const learning = await deps.learnings.get(id);
  // One the person can't see doesn't exist, as far as they can tell.
  if (learning === undefined || !canSee(session, learning)) {
    return json(404, { error: "no such learning" });
  }
  const policy: LearningDeps = { store: deps.learnings, ...sessionAccess(session) };
  const actor = { login: session.login };
  const result =
    action === "approve"
      ? await approveLearning(policy, id, actor)
      : await forgetLearning(policy, id, actor);
  if (result.outcome === "refused") return json(403, { error: result.reason });
  deps.log("dashboard learning changed", {
    id,
    action,
    outcome: result.outcome,
    login: session.login,
  });
  return json(200, {
    outcome: result.outcome,
    learning: result.learning === undefined ? undefined : learningView(result.learning),
  });
}

/**
 * `POST /api/me/credentials/<provider id>[/remove]`: the person's own credential for one personal
 * provider (NIC-1230). A store is only for one of the deployment's personal providers; a removal
 * also for one the config no longer has, when the person has something stored under it.
 */
const CREDENTIAL_ACTION = /^\/api\/me\/credentials\/([a-z0-9][a-z0-9-]{0,62})(\/remove)?$/;
/**
 * `POST /api/me/credentials/<provider id>/accounts…` (NIC-2618), of the person's several accounts
 * for one: add one, put them in `order`, or by number replace, `name` or `remove` one. Their own
 * path, not a field on the ones above, so that an API from before them answers 404 rather than
 * act on the first account.
 */
const ACCOUNT_ACTION =
  /^\/api\/me\/credentials\/([a-z0-9][a-z0-9-]{0,62})\/accounts(?:\/(order)|\/([1-5])(?:\/(name|remove))?)?$/;
const BOOTSTRAP_ACTION = /^\/api\/bootstraps\/([0-9a-f-]{36})\/(approve|reject)$/;
/** Bootstraps listed, newest first, and their items read for pending learnings. */
const BOOTSTRAPS_LIMIT = 20;
const BOOTSTRAP_ITEMS_LIMIT = 500;

/** A bootstrap as the dashboard shows it. */
function bootstrapView(bootstrap: Bootstrap) {
  return {
    id: bootstrap.id,
    repo: bootstrap.repo,
    status: bootstrap.status,
    requestedBy: bootstrap.requestedBy,
    prsRead: bootstrap.prsRead,
    commentsRead: bootstrap.commentsRead,
    proposed: bootstrap.proposed,
    costUsd: bootstrap.costUsd,
    capped: bootstrap.capped,
    error: bootstrap.error,
    createdAt: bootstrap.createdAt.toISOString(),
    finishedAt: bootstrap.finishedAt?.toISOString(),
  };
}

/**
 * Learning from review history (NIC-1080): the person's repositories' bootstraps, and the
 * learnings they proposed that are still pending, each with the comments it rests on, for the
 * Bootstrap queue. `writeRepos` says where they may start one.
 */
async function listBootstraps(
  deps: DashboardDeps,
  session: DashboardSession,
): Promise<DashboardResponse> {
  const bootstraps = deps.bootstraps;
  if (bootstraps === undefined) return json(200, { enabled: false, bootstraps: [], items: [] });
  const recent = await bootstraps.store.recent(session.repos, BOOTSTRAPS_LIMIT);
  const items = (await bootstraps.store.items({ repos: session.repos })).slice(
    -BOOTSTRAP_ITEMS_LIMIT,
  );
  const pending = [];
  for (const item of items) {
    const learning = await deps.learnings.get(item.learningId);
    if (learning === undefined || learning.status !== "pending" || !canSee(session, learning)) {
      continue;
    }
    pending.push({
      bootstrapId: item.bootstrapId,
      learning: learningView(learning),
      sources: item.sources,
    });
    if (pending.length >= LEARNINGS_LIMIT) break;
  }
  return json(200, {
    enabled: true,
    bootstraps: recent.map(bootstrapView),
    items: pending,
    writeRepos: session.writeRepos,
    defaults: { maxPrs: bootstraps.maxPrs },
    ...(bootstraps.refusal === undefined ? {} : { refusal: bootstraps.refusal }),
  });
}

/**
 * Asks for a bootstrap of `repo`: only someone GitHub said at sign-in has write access there,
 * since it spends model time. The reconciler starts it on its next run.
 */
async function requestBootstrap(
  deps: DashboardDeps,
  session: DashboardSession,
  query: DashboardRequest["query"],
): Promise<DashboardResponse> {
  const bootstraps = deps.bootstraps;
  if (bootstraps === undefined) return json(404, { error: "not found" });
  const repo = (query.repo ?? "").trim().toLowerCase();
  if (!session.repos.includes(repo)) return json(404, { error: "no such repository" });
  if (!session.writeRepos.includes(repo)) {
    return json(403, { error: `needs write access on ${repo}` });
  }
  if (bootstraps.refusal !== undefined) return json(409, { error: bootstraps.refusal });
  const prs = query.prs === undefined ? bootstraps.maxPrs : Number(query.prs);
  if (!Number.isSafeInteger(prs) || prs < 1 || prs > BOOTSTRAP_DEFAULTS.maxPrsLimit) {
    return json(400, {
      error: `prs is a whole number from 1 to ${BOOTSTRAP_DEFAULTS.maxPrsLimit}`,
    });
  }
  const result = await bootstraps.store.request({
    repo,
    requestedBy: session.login,
    maxPrs: prs,
    // The deployment's cap (`learnings.bootstrapMaxCostUsd`) applies: the prepare step takes the
    // lower of the two.
    maxCostUsd: BOOTSTRAP_DEFAULTS.maxCostUsdLimit,
    resume: query.resume === "1",
  });
  deps.log("dashboard bootstrap requested", {
    repo,
    login: session.login,
    created: result.created,
  });
  return result.created
    ? json(202, { bootstrap: bootstrapView(result.bootstrap) })
    : json(409, { error: "already-requested", bootstrap: bootstrapView(result.active) });
}

/**
 * Approves or rejects every pending learning a bootstrap proposed, each through the learnings
 * policy with the session's access, as one at a time would.
 */
async function changeBootstrap(
  deps: DashboardDeps,
  session: DashboardSession,
  id: string,
  action: "approve" | "reject",
): Promise<DashboardResponse> {
  const bootstraps = deps.bootstraps;
  const bootstrap = await bootstraps?.store.get(id);
  if (
    bootstraps === undefined ||
    bootstrap === undefined ||
    !session.repos.includes(bootstrap.repo)
  ) {
    return json(404, { error: "no such bootstrap" });
  }
  const policy: LearningDeps = { store: deps.learnings, ...sessionAccess(session) };
  const actor = { login: session.login };
  let done = 0;
  let refused = 0;
  for (const item of await bootstraps.store.items({ bootstrapId: id })) {
    const learning = await deps.learnings.get(item.learningId);
    if (learning === undefined || learning.status !== "pending" || !canSee(session, learning)) {
      continue;
    }
    const result =
      action === "approve"
        ? await approveLearning(policy, learning.id, actor)
        : await forgetLearning(policy, learning.id, actor);
    if (result.outcome === "done") done += 1;
    if (result.outcome === "refused") refused += 1;
  }
  deps.log("dashboard bootstrap changed", { id, action, done, refused, login: session.login });
  return json(200, { done, refused });
}

/** The feedback report's categories, and its declined findings in the person's repositories. */
async function acceptance(
  deps: DashboardDeps,
  session: DashboardSession,
): Promise<DashboardResponse> {
  const stored = await deps.feedbackReport();
  if (stored === undefined) return json(200, { report: null });
  const report = feedbackReportSchema.safeParse(stored);
  if (!report.success) {
    deps.log("dashboard feedback report unreadable");
    return json(200, { report: null });
  }
  return json(200, {
    report: {
      ...report.data,
      declined: report.data.declined.filter((entry) =>
        session.repos.includes(entry.repo.toLowerCase()),
      ),
    },
  });
}

export interface DashboardHandlerOptions {
  extensions?: readonly DashboardRouteExtension[];
  onExportScheduled?: (task: Promise<void>) => void;
}

/** Handles one request to `/api/*`. */
export async function handleDashboardRequest(
  given: DashboardDeps,
  request: DashboardRequest,
  options?: DashboardHandlerOptions,
): Promise<DashboardResponse> {
  const route = `${request.method} ${request.path}`;
  if (route === "GET /api/auth/login") return login(given, request);
  if (route === `GET ${CALLBACK_PATH}`) return callback(given, request);
  // The CLI's GitHub token (NIC-1140): only the findings list and answers, never the session.
  // Authenticate the token via GitHub BEFORE tenant lookup and per-tenant rate limiting.
  if (request.headers[TOKEN_HEADER] !== undefined) {
    const viaToken = await handleTokenRequest(given, request, resolveTokenDeps);
    if (viaToken !== undefined) return viaToken;
  }
  if (request.method !== "GET" && !fromDashboard(request, await given.origin())) {
    return json(403, { error: "cross-origin" });
  }
  const current = await currentSession(given, request);
  if (route === "POST /api/auth/logout") {
    if (current !== undefined) await given.store.deleteSession(current.hash);
    const cleared = [clearCookie(SESSION_COOKIE)];
    if (request.cookies[TENANT_COOKIE] !== undefined) cleared.push(clearCookie(TENANT_COOKIE));
    return empty(204, cleared);
  }
  if (current === undefined) {
    const cookies: string[] = [];
    if (request.cookies[SESSION_COOKIE] !== undefined) cookies.push(clearCookie(SESSION_COOKIE));
    if (request.cookies[TENANT_COOKIE] !== undefined) cookies.push(clearCookie(TENANT_COOKIE));
    return json(401, { error: "signed-out" }, cookies);
  }

  const resolved = await resolveActiveTenant(given, current.hash, current.session, request);
  if (!resolved.ok) return resolved.response;

  const { session, tenantId, context: tenantContext } = resolved;
  const limited = checkTenantRateLimit(given, tenantId);
  if (limited !== undefined) return limited;

  // Per-request tenant RLS scoping (NIC-1556) and shadow mode runtime setting (NIC-1408).
  const activeOrgs =
    tenantContext === undefined ? {} : { allowedOrgs: [tenantContext.activeTenant.login] };
  const scopedBase: DashboardDeps =
    given.tenantDeps === undefined
      ? { ...given, ...activeOrgs, tenantId }
      : { ...given, ...given.tenantDeps(tenantId), ...activeOrgs, tenantId };
  let cachedShadow: boolean | undefined;
  const getShadow = async () => {
    cachedShadow ??= await effectiveShadow(scopedBase);
    return cachedShadow;
  };
  const deps: DashboardDeps =
    scopedBase.storeFor === undefined
      ? scopedBase
      : {
          ...scopedBase,
          store: scopedBase.storeFor({ live: !(await getShadow()), tenantId }),
        };

  if (route === "POST /api/tenant") {
    return handleTenantSwitch(deps, session, tenantId, tenantContext, request.body);
  }
  if (route === `POST ${EXPORT_PATH}`) {
    return requestExport(deps, session, request.body, options?.onExportScheduled);
  }
  if (route === `GET ${EXPORT_PATH}`) {
    return listExportsRoute(deps, session);
  }
  const exportItem = request.method === "GET" ? EXPORT_ITEM_PATH.exec(request.path) : null;
  if (exportItem?.[1] !== undefined) {
    return getExportRoute(deps, session, exportItem[1]);
  }
  const deletionReply = await handleDeletionRoute(
    deps,
    session,
    request.method,
    request.path,
    request.body,
  );
  if (deletionReply !== undefined) return deletionReply;

  const byoReply = await handleByoCredentialsRoute(
    deps,
    session,
    tenantContext?.activeTenant.role,
    request.method,
    request.path,
    request.body,
  );
  if (byoReply !== undefined) return byoReply;

  if (request.path === "/api/onboarding" || request.path.startsWith("/api/onboarding/")) {
    const onboardingReply = await handleOnboardingRoute(
      deps.onboarding,
      {
        session,
        activeRole: tenantContext?.activeTenant.role,
        shadow: await getShadow(),
        body: request.body,
      },
      request.method,
      request.path,
    );
    if (onboardingReply !== undefined) return onboardingReply;
  }

  if (request.path === "/api/org/settings" || request.path.startsWith("/api/org/settings/")) {
    const orgReply = await handleOrgSettingsRoute(
      deps.orgSettings,
      {
        session,
        activeRole: tenantContext?.activeTenant.role,
        body: request.body,
      },
      request.method,
      request.path,
    );
    if (orgReply !== undefined) return orgReply;
  }

  // Runtime settings (NIC-1408): read by members, changed by owners, as GitHub said at sign-in.
  if (isSettingsRequest(request)) {
    return handleSettingsRequest(deps, sessionAsker(session), "session", request);
  }
  // Verify environments (NIC-1875): owners of a listed repository's org, as GitHub said at sign-in.
  if (isVerifyEnvironmentsRequest(request)) {
    return handleVerifyEnvironmentsRequest(deps, session, request);
  }
  const action = request.method === "POST" ? LEARNING_ACTION.exec(request.path) : null;
  if (action?.[1] !== undefined && (action[2] === "approve" || action[2] === "reject")) {
    return changeLearning(deps, session, action[1], action[2]);
  }
  const answer = request.method === "POST" ? ANSWER_PATH.exec(request.path) : null;
  if (answer?.[1] !== undefined) {
    // What GitHub said about the person at sign-in, as for learnings: the session keeps no
    // GitHub token to ask again, so access taken away counts until the session ends (8 hours at
    // most). The CLI's token path asks GitHub each time (`tokenAsker`). Documented in
    // docs/dashboard.md and SECURITY.md row 20.
    return answerFinding(deps, sessionAsker(session), answer[1], request.body);
  }
  const bulk = request.method === "POST" ? BOOTSTRAP_ACTION.exec(request.path) : null;
  if (bulk?.[1] !== undefined && (bulk[2] === "approve" || bulk[2] === "reject")) {
    return changeBootstrap(deps, session, bulk[1], bulk[2]);
  }
  const credential = request.method === "POST" ? CREDENTIAL_ACTION.exec(request.path) : null;
  if (credential?.[1] !== undefined) {
    // Stored under the session's user ID, never one the request names, as below.
    return changeOwnToken(
      deps,
      session,
      credential[2] === undefined ? "store" : "remove",
      request.body,
      { ...request, providerId: credential[1] },
    );
  }
  const own = request.method === "POST" ? ACCOUNT_ACTION.exec(request.path) : null;
  if (own?.[1] !== undefined) {
    const account = own[3] === undefined ? undefined : Number(own[3]);
    const target = { ...request, providerId: own[1], account };
    const action = own[2] ?? own[4];
    if (action === "order" || action === "name") {
      return arrangeOwnAccounts(deps, session, action, request.body, target);
    }
    if (action === "remove") return changeOwnToken(deps, session, action, request.body, target);
    const change = account === undefined ? "add" : "replace";
    return changeOwnToken(deps, session, change, request.body, target);
  }
  switch (route) {
    case "GET /api/bootstraps":
      return listBootstraps(deps, session);
    case "POST /api/bootstraps":
      return requestBootstrap(deps, session, request.query);
    case "GET /api/contributors":
      return listContributors(deps, session, request);
    case "GET /api/contributors/waiting":
      return listWaiting(deps, session);
    case "GET /api/contributors/active": {
      const now = deps.now();
      if (deps.contributors?.store.activeMonthlySeats !== undefined) {
        const summary = await deps.contributors.store.activeMonthlySeats(now);
        const visibleContributors =
          session.ownerOrgs.length > 0
            ? summary.contributors
            : summary.contributors.filter((entry) => entry.login === session.login.toLowerCase());
        return json(200, {
          billingPeriod: summary.billingPeriod,
          count: summary.count,
          contributors: visibleContributors,
        });
      }
      if (deps.store.activeContributorCount !== undefined) {
        const summary = await deps.store.activeContributorCount(now);
        return json(200, { ...summary, contributors: [] });
      }
      return json(200, {
        billingPeriod: now.toISOString().slice(0, 7),
        count: 0,
        contributors: [],
      });
    }
    // The person's own Claude token (NIC-1231): stored under the session's user ID, never one
    // the request names. A POST from the dashboard's own origin, checked above.
    case "POST /api/me/claude-token":
      return changeOwnToken(deps, session, "store", request.body, request);
    case "POST /api/me/claude-token/remove":
      return changeOwnToken(deps, session, "remove", request.body, request);
    case "GET /api/me": {
      const byoAlerts =
        deps.byoCredentials === undefined ? [] : await deps.byoCredentials.listAlerts();
      return json(200, {
        login: session.login,
        orgs: session.orgs,
        repos: session.repos.length,
        writeRepos: session.writeRepos.length,
        ownerOrgs: session.ownerOrgs,
        expiresAt: session.expiresAt.toISOString(),
        ...(tenantContext === undefined
          ? {}
          : {
              multiTenant: true,
              activeTenantId: tenantContext.activeTenant.tenantId,
              activeRole: tenantContext.activeTenant.role,
              tenants: tenantContext.tenants,
            }),
        ...(byoAlerts.length === 0 ? {} : { byoAlerts }),
      });
    }
    case "GET /api/repos":
      return json(200, { repos: await deps.store.repoSummaries(session.repos) });
    case "GET /api/findings": {
      const repos = scope(session, request.query.repo);
      if (repos === undefined) return json(404, { error: "no such repository" });
      // One pull request's (NIC-1140): `pr` needs `repo`.
      let number: number | undefined;
      if (request.query.pr !== undefined) {
        number = prParams(request.query)?.number;
        if (number === undefined) {
          return json(400, { error: "give repo=owner/name and pr=<number>" });
        }
      }
      // One PR's list is capped as the CLI's is, so Copy for agent gives what the CLI would.
      const findings = await deps.store.openFindings(
        repos,
        number === undefined ? FINDINGS_LIMIT : PR_FINDINGS_LIMIT,
        number,
      );
      // One PR's comes with its latest decision (NIC-1145), as the CLI's does.
      const decision =
        number === undefined || repos[0] === undefined
          ? undefined
          : decisionReply(await deps.store.latestDecision(repos[0], number));
      // Whether the page shows Fixed and Decline (NIC-1142): LGTMoose's own, in a repository the
      // person could write to at sign-in. Only a hint for the buttons; the answer route checks.
      return json(200, {
        findings: findings.map((finding) => ({
          ...finding,
          canAnswer: isOurs(finding.source) && session.writeRepos.includes(finding.repo),
        })),
        ...decision,
        ...(await pullStates(deps, session, repos, number, findings)),
      });
    }
    case "GET /api/runs": {
      const repos = scope(session, request.query.repo);
      if (repos === undefined) return json(404, { error: "no such repository" });
      // One pull request's (NIC-1145): `pr` needs `repo`, as for findings.
      let number: number | undefined;
      if (request.query.pr !== undefined) {
        number = prParams(request.query)?.number;
        if (number === undefined) {
          return json(400, { error: "give repo=owner/name and pr=<number>" });
        }
      }
      const runs = await deps.store.recentRuns(
        repos,
        number === undefined ? RUNS_LIMIT : PR_RUNS_LIMIT,
        number,
      );
      // Personal providers only for those the Contributors page shows them to (`runForViewer`,
      // NIC-1335).
      return json(200, {
        runs: runs.map((run) => runForViewer(run, session)),
        ...(await pullStates(deps, session, repos, number, runs)),
      });
    }
    case "GET /api/learnings":
      return listLearnings(deps, session, request.query.status);
    case "GET /api/learnings/activity":
      return learningActivity(deps, session);
    case "GET /api/usage": {
      const now = deps.now();
      const since = new Date(now.getTime() - USAGE_DAYS * 24 * 3600 * 1000);
      const [providers, cooldowns, spend, cloud] = await Promise.all([
        deps.store.providerUse(session.repos, since),
        deps.store.cooldowns(now),
        spendView(deps, session, now),
        deps.multiTenant === true && deps.store.usageHeadroom !== undefined
          ? deps.store.usageHeadroom(now)
          : undefined,
      ]);
      return json(200, {
        days: USAGE_DAYS,
        providers: withPayers(providers, deps.runtimeFile),
        cooldowns,
        spend,
        ...(cloud === undefined ? {} : { cloud }),
      });
    }
    case "GET /api/usage/budget": {
      const now = deps.now();
      const { tenantBounds } = await effectiveBudgets(deps);
      const activeContributors =
        deps.store.activeContributorCount === undefined
          ? undefined
          : await deps.store.activeContributorCount(now);
      if (deps.store.tenantUsageBudget !== undefined) {
        return json(200, {
          ...(await deps.store.tenantUsageBudget(now, tenantBounds)),
          ...(activeContributors === undefined ? {} : { activeContributors }),
        });
      }
      const totals = await deps.store.spendThisMonth(session.repos, now);
      const capUsd = tenantBounds.ownMonthlyUsd ?? tenantBounds.monthlyUsd;
      return json(200, {
        plan: deps.multiTenant === true ? "trial" : "self_hosted",
        day: now.toISOString().slice(0, 10),
        month: now.toISOString().slice(0, 7),
        daily: {
          costUsd: 0,
          reviewUnits: 0,
          resetsAt: new Date(
            Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1),
          ).toISOString(),
          reached: false,
        },
        monthly: {
          costUsd: totals.monthUsd,
          ...(capUsd === undefined ? {} : { capUsd }),
          reviewUnits: 0,
          resetsAt: new Date(
            Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1),
          ).toISOString(),
          reached: capUsd !== undefined && totals.monthUsd >= capUsd,
        },
        ...(activeContributors === undefined ? {} : { activeContributors }),
      });
    }
    case "GET /api/acceptance":
      return acceptance(deps, session);
    default: {
      const extensions = [...(deps.extensions ?? []), ...(options?.extensions ?? [])];
      for (const extension of extensions) {
        const declared = extension.routes?.find(
          (candidate) =>
            candidate.method.toUpperCase() === request.method && candidate.path === request.path,
        );
        if (declared !== undefined && declared.ownerOnly && session.ownerOrgs.length === 0) {
          return json(403, { error: "forbidden" });
        }
        const response = await extension.handle({
          deps,
          session,
          request,
          ...(tenantContext === undefined
            ? {}
            : { tenantId, activeRole: tenantContext.activeTenant.role }),
        });
        if (response !== undefined) return response;
      }
      return json(404, { error: "not found" });
    }
  }
}

/**
 * Creates a request handler bound to `deps` and optional downstream extension routes (`NIC-1568`).
 */
export function dashboardHandler(
  deps: DashboardDeps,
  options?: DashboardHandlerOptions,
): (request: DashboardRequest) => Promise<DashboardResponse> {
  return (request) => handleDashboardRequest(deps, request, options);
}
