import {
  CLI_COMMAND,
  FURTHER_PERSON_ACCOUNTS,
  LEGACY_PERSONAL_PROVIDER_ID,
  mineCommand as mineCommandFor,
  SECRET_NAMES,
  payerOf,
  personalProviders,
  type AuthMethod,
  type DeployConfig,
  type Harness,
  isClaudeOauthToken,
  isCloudModeEnv,
  personChainCooldownKey,
} from "@lgtmoose/config";
import {
  DEFAULT_TENANT_ID,
  PERSON_USAGE_PROVIDER,
  assertTenantId,
  countActiveContributors,
  listActiveContributors,
  providerCooldowns,
  providerUsage,
  pullRequests,
  reviewRuns,
  withTenant,
} from "@lgtmoose/db";
import {
  PERSON_RECOVERY_DAYS,
  PersonAccountError,
  PersonAddUnconfirmedError,
  accountLabel,
  canAddAccount,
  nextFreeAt,
  OldTokenMayBeLiveError,
  PersonStoreNoTimeError,
  PersonLegacyNotRemovedError,
  PersonTokenStateUnknownError,
  PersonTokenError,
  checkPersonCredential,
  personalTokenWarning,
  type AccountsOverview,
  type PersonAccount,
  type PersonAccountStore,
  type PersonCredential,
  type PersonCredentialInfo,
} from "@lgtmoose/person-credentials";
import { and, desc, eq, gt, inArray, isNotNull, sql } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "./database.js";
import { describerFor, LATE, untilDeadline, type TokenDescriber } from "./token-describer.js";
import { json, type DashboardResponse } from "./dashboard-http.js";
import type { DashboardSession, RunSummary, StoredRunSummary } from "./dashboard-store.js";

/**
 * The Contributors page and the token form (NIC-1231), on top of NIC-1230's per-person Claude
 * tokens.
 *
 * - **Who's listed:** everyone who opened a pull request a review run of LGTMoose's reviewed
 *   (`succeeded`), in the repositories the viewer could see at sign-in. An owner of an allowed
 *   org sees every such person in that org's repositories; anyone else sees only their own row.
 * - **What a row says:** whether that person's reviews run on their own token or the shared
 *   provider, when the token was stored and when it expires, when it was last used and whether
 *   that use was refused or hit a limit and fell back. Never the token: the store only
 *   describes it (`PersonAccountStore.overview`), and the dashboard can't read a value.
 * - **Several accounts** (NIC-2618): a row is a person's use of one provider, whatever accounts
 *   they have for it. Only their own page lists them (`own`), with the names they gave them:
 *   anyone else sees how many there are.
 * - **The token form:** a person adds, replaces or removes their own token, stored under the
 *   numeric user ID GitHub gave at sign-in, never one from the request. The token is never
 *   logged, echoed or put in an error.
 */

/** How long a `claude setup-token` token lasts. */
export const TOKEN_LIFETIME_DAYS = 365;
/** From this many days after it was stored, a token is flagged as expiring soon. */
export const TOKEN_WARNING_DAYS = 330;
/** The most contributors one page lists, most recently reviewed first. */
export const CONTRIBUTORS_LIMIT = 500;
const DAY_MS = 24 * 3600 * 1000;
/**
 * `details.reason` of a batch the broker moved to the provider chain because the token's slots
 * stayed busy (`skipPerson`, NIC-1230): the token was never sent, so it isn't a use.
 */
const PERSON_NOT_USED_REASON = "busy";

/** A person who opened a pull request LGTMoose reviewed. */
export interface Contributor {
  /** Their numeric GitHub user ID; undefined when only PRs from before it was recorded exist. */
  userId: number | undefined;
  /** Their login on the newest such pull request. */
  login: string;
  /** When a run last reviewed one of their pull requests. */
  lastReviewedAt: Date;
}

/** One account's cooldown, as post recorded it. */
export interface AccountCooldown {
  until: Date;
  reason: string;
  /** When it was recorded: one from before the credential was stored doesn't count. */
  since: Date | undefined;
}

/** The newest batch that ran on a person's own token, and their cooldown. */
export interface PersonUse {
  lastUsedAt: Date | undefined;
  limitHit: boolean;
  fellBackTo: string | undefined;
  /** The attempt failed (`details.outcome` `failed`): it didn't review, nor move on. */
  failed?: boolean;
  /**
   * NIC-1230's `details.personFallback` reason, or else the attempt's `details.reason`, when
   * it's a short code.
   */
  reason: string | undefined;
  coolingDownUntil: Date | undefined;
  coolingDownReason: string | undefined;
  /** When that cooldown was recorded: one from before the credential was stored doesn't count. */
  coolingDownSince?: Date | undefined;
  /** The cooldowns of their accounts past the first, whose own is above, by number (NIC-2618). */
  furtherCooldowns?: ReadonlyMap<number, AccountCooldown>;
}

export interface ActiveMonthlyContributor {
  login: string;
  userId?: number;
  lastRepo: string;
  sourceKind: string;
  firstSeenAt: string;
  lastSeenAt: string;
}

export interface ActiveMonthlySeatsSummary {
  billingPeriod: string;
  count: number;
  contributors: ActiveMonthlyContributor[];
}

export interface ContributorStore {
  /**
   * People who opened a pull request in `repos` (lowercased owner/name) that a run reviewed,
   * most recently reviewed first, at most `limit`. PRs of one user ID are one person, whatever
   * their login was.
   */
  contributors(repos: readonly string[], limit: number): Promise<Contributor[]>;
  /**
   * For each user ID, how the newest run on the person's own token went, and their cooldown at
   * `now`. A run's batches are written together, with one `created_at`, so the newest run counts
   * as a whole, by its worst outcome (`worstUse`). With `repos` (lowercased owner/name), only runs
   * in those repositories count, and the cooldowns, which can come from anywhere, are left out.
   */
  personUse(
    userIds: readonly number[],
    now: Date,
    repos?: readonly string[],
    /** The personal provider whose use and cooldown it is: the personal Claude one by default. */
    providerId?: string,
  ): Promise<Map<number, PersonUse>>;
  /**
   * The personal providers the person's own credentials were ever used on (`provider_usage`
   * rows with their ID), sorted: where to look for one the config no longer has. The rows from
   * before personal providers (`PERSON_USAGE_PROVIDER`) count for the personal Claude one.
   */
  personProviders?(userId: number): Promise<string[]>;
  /**
   * Deduplicated monthly active human contributors for the current billing period (`NIC-1553`).
   */
  activeMonthlySeats?(now: Date): Promise<ActiveMonthlySeatsSummary>;
}

/** One batch attempt on a person's own token, as `personUse` reads it. */
interface PersonUseRow {
  createdAt: Date;
  limitHit: boolean;
  fellBackTo: string | null;
  fallback: unknown;
  /** `details.outcome`: `reviewed`, `fell_back` or `failed`. */
  outcome?: unknown;
  /** `details.reason`: why it fell back or failed. */
  attemptReason?: unknown;
}

/** The attempt's reason code: `personFallback`, or else its own reason, when a short code. */
function rowReason(row: PersonUseRow): string | undefined {
  const fallback = reasonCode(row.fallback);
  if (fallback !== undefined || row.outcome === "reviewed") return fallback;
  return reasonCode(row.attemptReason);
}

/** A failed attempt that wasn't a limit: it didn't review, and it isn't a plan's limit. */
function rowFailed(row: PersonUseRow): boolean {
  return row.outcome === "failed" && !row.limitHit;
}

/**
 * How bad an attempt went: a refusal, then a failure, then a limit, then another fallback, then
 * none.
 */
function severityOf(row: PersonUseRow): number {
  if (rowReason(row) === "auth") return 4;
  if (rowFailed(row)) return 3;
  if (row.limitHit) return 2;
  if (row.fellBackTo !== null) return 1;
  return 0;
}

/**
 * A run's batches on a person's token, summed up: when it ran (the newest row), and its worst
 * attempt, so one batch that hit a plan limit shows even if the others reviewed.
 */
export function worstUse(rows: readonly PersonUseRow[]): Omit<
  PersonUse,
  "coolingDownUntil" | "coolingDownReason" | "coolingDownSince"
> & {
  lastUsedAt: Date;
} {
  const [first, ...rest] = rows;
  if (first === undefined) throw new Error("worstUse needs a row");
  let worst = first;
  let lastUsedAt = first.createdAt;
  for (const row of rest) {
    if (severityOf(row) > severityOf(worst)) worst = row;
    if (row.createdAt > lastUsedAt) lastUsedAt = row.createdAt;
  }
  return {
    lastUsedAt,
    limitHit: worst.limitHit,
    fellBackTo: worst.fellBackTo ?? undefined,
    ...(rowFailed(worst) ? { failed: true } : {}),
    reason: rowReason(worst),
  };
}

/** A GitHub user ID as stored, to a number; undefined for none or anything odd. */
function toId(value: unknown): number | undefined {
  if (value === null || value === undefined) return undefined;
  const id = Number(value);
  return Number.isSafeInteger(id) && id > 0 ? id : undefined;
}

/**
 * NIC-1230's `details.personFallback`: `rate_limit`, `plan_limit` or `auth`. Only a short code is
 * passed on, never anything that could be an error message.
 */
function reasonCode(value: unknown): string | undefined {
  return typeof value === "string" && /^[a-z][a-z_-]{0,39}$/.test(value) ? value : undefined;
}

/** The Contributors page's database reads. */
export function drizzleContributorStore(
  db: Db,
  tenantId: string = DEFAULT_TENANT_ID,
): ContributorStore {
  assertTenantId(tenantId);
  return {
    async contributors(repos, limit) {
      if (repos.length === 0) return [];
      return withTenant(db, tenantId, async (tx) => {
        const rows = await tx
          .select({
            userId: pullRequests.authorId,
            login: pullRequests.author,
            lastReviewedAt: sql<Date | string>`max(${reviewRuns.createdAt})`,
          })
          .from(pullRequests)
          .innerJoin(
            reviewRuns,
            and(eq(reviewRuns.pullRequestId, pullRequests.id), eq(reviewRuns.status, "succeeded")),
          )
          .where(
            and(
              eq(pullRequests.tenantId, tenantId),
              eq(reviewRuns.tenantId, tenantId),
              inArray(sql`lower(${pullRequests.repo})`, [...repos]),
            ),
          )
          .groupBy(pullRequests.authorId, pullRequests.author)
          .orderBy(desc(sql`max(${reviewRuns.createdAt})`));
        // One person per user ID, under their newest login. A login with no ID recorded yet is
        // folded into the person whose newest login it is (a login names one account at a time),
        // with the later of their last reviews; a login someone had before renaming stays its own
        // row, since it may have been someone else's since.
        const byId = new Map<number, Contributor>();
        const loginsOnly = new Map<string, Contributor>();
        for (const row of rows) {
          const lastReviewedAt = new Date(row.lastReviewedAt);
          const userId = toId(row.userId);
          if (userId === undefined) {
            const key = row.login.toLowerCase();
            if (!loginsOnly.has(key)) {
              loginsOnly.set(key, { userId: undefined, login: row.login, lastReviewedAt });
            }
            continue;
          }
          if (!byId.has(userId)) byId.set(userId, { userId, login: row.login, lastReviewedAt });
        }
        // Each newest login and its person; `null` when two user IDs share one (a login renamed
        // away and taken by someone else): then which of them a login-only row was is unknown.
        const byNewestLogin = new Map<string, Contributor | null>();
        for (const person of byId.values()) {
          const key = person.login.toLowerCase();
          byNewestLogin.set(key, byNewestLogin.has(key) ? null : person);
        }
        const alone: Contributor[] = [];
        for (const [key, row] of loginsOnly) {
          const person = byNewestLogin.get(key);
          if (person === undefined || person === null) {
            alone.push(row);
          } else if (row.lastReviewedAt > person.lastReviewedAt) {
            person.lastReviewedAt = row.lastReviewedAt;
          }
        }
        return [...byId.values(), ...alone]
          .sort((a, b) => b.lastReviewedAt.getTime() - a.lastReviewedAt.getTime())
          .slice(0, limit);
      });
    },
    async activeMonthlySeats(now) {
      const [{ billingPeriod, count: total }, listed] = await Promise.all([
        countActiveContributors(db, { at: now, tenantId }),
        listActiveContributors(db, { at: now, tenantId }),
      ]);
      return {
        billingPeriod,
        count: total,
        contributors: listed.contributors.map((row) => ({
          login: row.githubLogin,
          ...(row.githubUserId === null ? {} : { userId: row.githubUserId }),
          lastRepo: row.lastRepo,
          sourceKind: row.sourceKind,
          firstSeenAt: row.firstSeenAt.toISOString(),
          lastSeenAt: row.lastSeenAt.toISOString(),
        })),
      };
    },
    async personProviders(userId) {
      return withTenant(db, tenantId, async (tx) => {
        const rows = await tx
          .selectDistinct({ providerId: providerUsage.providerId })
          .from(providerUsage)
          .where(and(eq(providerUsage.tenantId, tenantId), eq(providerUsage.personId, userId)));
        const ids = rows.map((row) =>
          row.providerId === PERSON_USAGE_PROVIDER ? LEGACY_PERSONAL_PROVIDER_ID : row.providerId,
        );
        return [...new Set(ids)].sort();
      });
    },
    async personUse(userIds, now, repos, providerId = LEGACY_PERSONAL_PROVIDER_ID) {
      const use = new Map<number, PersonUse>();
      if (userIds.length === 0 || repos?.length === 0) return use;
      const cooldownKey = (userId: number, account = 1) =>
        personChainCooldownKey(userId, providerId, account);
      // This provider's rows. The personal Claude one's include those recorded before personal
      // providers, as `person` (`PERSON_USAGE_PROVIDER`).
      const ids =
        providerId === LEGACY_PERSONAL_PROVIDER_ID
          ? [providerId, PERSON_USAGE_PROVIDER]
          : [providerId];
      // Attempts that used the token: not a batch the broker skipped because the token's slots
      // stayed busy (`skipPerson`, reason `busy`), which never sent it. A run whose attempts on
      // it were all busy isn't a use.
      const people = and(
        eq(providerUsage.tenantId, tenantId),
        isNotNull(providerUsage.personId),
        inArray(providerUsage.providerId, ids),
        inArray(providerUsage.personId, [...userIds]),
        sql`coalesce(${providerUsage.details} ->> 'reason', '') <> ${PERSON_NOT_USED_REASON}`,
      );
      const scope =
        repos === undefined
          ? and(people, eq(reviewRuns.tenantId, tenantId), eq(pullRequests.tenantId, tenantId))
          : and(
              people,
              eq(reviewRuns.tenantId, tenantId),
              eq(pullRequests.tenantId, tenantId),
              inArray(sql`lower(${pullRequests.repo})`, [...repos]),
            );
      return withTenant(db, tenantId, async (tx) => {
        // Each person's newest run on their token: by the run's start, then the rows' time, then
        // the run's ID, so a tie never picks one at random.
        const newest = await tx
          .selectDistinctOn([providerUsage.personId], {
            userId: providerUsage.personId,
            runId: providerUsage.runId,
          })
          .from(providerUsage)
          .innerJoin(reviewRuns, eq(providerUsage.runId, reviewRuns.id))
          .innerJoin(pullRequests, eq(reviewRuns.pullRequestId, pullRequests.id))
          .where(scope)
          .orderBy(
            providerUsage.personId,
            desc(reviewRuns.createdAt),
            desc(providerUsage.createdAt),
            desc(providerUsage.runId),
          );
        // All of that run's rows on the person's token: its batches share one `created_at`.
        const rows =
          newest.length === 0
            ? []
            : await tx
                .select({
                  userId: providerUsage.personId,
                  runId: providerUsage.runId,
                  createdAt: providerUsage.createdAt,
                  limitHit: providerUsage.limitHit,
                  fellBackTo: providerUsage.fellBackTo,
                  fallback: sql<unknown>`${providerUsage.details} -> 'personFallback'`,
                  outcome: sql<unknown>`${providerUsage.details} ->> 'outcome'`,
                  attemptReason: sql<unknown>`${providerUsage.details} ->> 'reason'`,
                })
                .from(providerUsage)
                .where(
                  and(
                    people,
                    inArray(
                      providerUsage.runId,
                      newest.map((entry) => entry.runId),
                    ),
                  ),
                );
        const keys = userIds.flatMap((userId) =>
          [1, ...FURTHER_PERSON_ACCOUNTS].map((account) => cooldownKey(userId, account)),
        );
        const cooldowns =
          repos !== undefined
            ? []
            : await tx
                .select()
                .from(providerCooldowns)
                .where(
                  and(
                    eq(providerCooldowns.tenantId, tenantId),
                    inArray(providerCooldowns.providerId, keys),
                    gt(providerCooldowns.until, now),
                  ),
                );
        for (const userId of userIds) {
          const run = newest.find((entry) => toId(entry.userId) === userId);
          const runRows = rows.filter(
            (row) => toId(row.userId) === userId && row.runId === run?.runId,
          );
          const cooldown = cooldowns.find((entry) => entry.providerId === cooldownKey(userId));
          const further = new Map(
            FURTHER_PERSON_ACCOUNTS.flatMap((account): [number, AccountCooldown][] => {
              const found = cooldowns.find(
                (entry) => entry.providerId === cooldownKey(userId, account),
              );
              if (found === undefined) return [];
              return [
                [account, { until: found.until, reason: found.reason, since: found.updatedAt }],
              ];
            }),
          );
          if (runRows.length === 0 && cooldown === undefined && further.size === 0) continue;
          use.set(userId, {
            ...(runRows.length === 0
              ? { lastUsedAt: undefined, limitHit: false, fellBackTo: undefined, reason: undefined }
              : worstUse(runRows)),
            coolingDownUntil: cooldown?.until,
            coolingDownReason: cooldown?.reason,
            coolingDownSince: cooldown?.updatedAt,
            ...(further.size === 0 ? {} : { furtherCooldowns: further }),
          });
        }
        return use;
      });
    },
  };
}

/** What the Contributors page needs; left out of `DashboardDeps`, the page lists no one. */
export interface ContributorsDeps {
  store: ContributorStore;
  /**
   * Where people's own Claude tokens are (NIC-1230), on AWS: Secrets Manager, which this role
   * may describe and write, never read. Undefined under docker compose, where the dashboard
   * never mounts the tokens (a file it could write is one it could read): people manage theirs
   * with the CLI on the host (`CLI_TOKEN_COMMAND`), and the page shows no token status.
   */
  credentials: PersonAccountStore | undefined;
  /** Whether the deployment uses people's own tokens (`personalCredentials`). */
  enabled: boolean;
  /**
   * The deployment's personal providers (NIC-1230), in config order: a row and a form each.
   * Left out, the personal Claude provider of the deprecated `personalCredentials`.
   */
  providers?: readonly PersonalProviderView[];
  /**
   * How long one page may spend describing tokens, in all (`DESCRIBE_BUDGET_MS` by default).
   * Rows not described in time say "Couldn't check" rather than failing the page.
   */
  describeBudgetMs?: number;
  /** Cloud mode flag (`MULTI_TENANT` / `CLOUD_INSTALLATIONS` / `LGTMOOSE_PROFILE=cloud`). */
  cloud?: boolean;
}

/** A personal provider, as the Contributors page shows it: never a credential. */
export interface PersonalProviderView {
  providerId: string;
  harness: Harness;
  /** Every auth method a person may store for it (`authMethods`). */
  authMethods: readonly AuthMethod[];
}

/**
 * The auth methods the dashboard's form takes: a single line to paste. A ChatGPT sign-in
 * (`chatgpt-login`) is Codex's whole `auth.json`, refresh token and all, which `codex login`
 * writes: the CLI uploads it (`lgtmoose auth codex --mine`), and the page says so.
 */
export const DASHBOARD_AUTHS: readonly AuthMethod[] = ["oauth-token", "api-key", "access-token"];

/** The personal Claude provider the deprecated `personalCredentials.claude` stands for. */
const LEGACY_CLAUDE: PersonalProviderView = {
  providerId: LEGACY_PERSONAL_PROVIDER_ID,
  harness: "claude-code",
  authMethods: ["oauth-token"],
};

/** The config's personal providers, as the page shows them (`personalProviders`). */
export function providerViews(
  config: Pick<DeployConfig, "providers" | "personalCredentials">,
): PersonalProviderView[] {
  return personalProviders(config).map((provider) => ({
    providerId: provider.id,
    harness: provider.harness,
    authMethods: provider.authMethods,
  }));
}

/** The providers the page shows: the deployment's, or the personal Claude one. */
function providersOf(contributors: ContributorsDeps): readonly PersonalProviderView[] {
  return contributors.providers ?? [LEGACY_CLAUDE];
}

/** Whether a stored credential expires a year after it was stored: a `claude setup-token` one. */
function expires(harness: Harness, auth: AuthMethod | undefined): boolean {
  return harness === "claude-code" && (auth === undefined || auth === "oauth-token");
}

/** The CLI's command for a provider's credential, by auth method (`mineCommand` in @lgtmoose/config). */
export function mineCommand(provider: PersonalProviderView, auth: AuthMethod): string {
  return mineCommandFor({ id: provider.providerId, harness: provider.harness }, auth);
}

/** How long one Contributors page may spend describing tokens: well inside the Lambda's 20 s. */
export const DESCRIBE_BUDGET_MS = 8000;
/**
 * How long one request may take, all told: the dashboard Lambda's 20 s (`dashboard-stack.ts`),
 * less what it spends before and after the handler.
 */
export const REQUEST_BUDGET_MS = 18_000;
/** Left unused at the end of a request, so it answers before the Lambda's timeout. */
export const REQUEST_MARGIN_MS = 1000;
/** The most the describe after a store may take: it only adds when the token was stored. */
export const AFTER_STORE_DESCRIBE_MS = 2000;
/** Less time than this left after a store: the describe is skipped. */
export const MIN_AFTER_STORE_DESCRIBE_MS = 250;

interface Deps {
  contributors?: ContributorsDeps;
  now(): Date;
  log(message: string, fields?: Record<string, unknown>): void;
}

/** How a token's age stands: `soon` from `TOKEN_WARNING_DAYS`, `expired` from a year. */
export function tokenExpiry(
  storedAt: Date,
  now: Date,
): {
  expiresAt: Date;
  expiry: "ok" | "soon" | "expired";
} {
  const age = now.getTime() - storedAt.getTime();
  const expiresAt = new Date(storedAt.getTime() + TOKEN_LIFETIME_DAYS * DAY_MS);
  if (age >= TOKEN_LIFETIME_DAYS * DAY_MS) return { expiresAt, expiry: "expired" };
  if (age >= TOKEN_WARNING_DAYS * DAY_MS) return { expiresAt, expiry: "soon" };
  return { expiresAt, expiry: "ok" };
}

/** How the last use of a person's token went. */
export function lastUseOutcome(
  use: PersonUse,
): "ok" | "refused" | "failed" | "limit" | "fell-back" {
  if (use.reason === "auth") return "refused";
  if (use.failed === true) return "failed";
  if (use.limitHit) return "limit";
  if (use.fellBackTo !== undefined) return "fell-back";
  return "ok";
}

/** The repositories whose contributors the viewer may see: those of the orgs they own. */
export function ownedRepos(session: Pick<DashboardSession, "repos" | "ownerOrgs">): string[] {
  return session.repos.filter((repo) => session.ownerOrgs.includes(repo.split("/")[0] ?? ""));
}

/**
 * A run as `viewer` may see it (NIC-1335). Which personal providers ran it says which
 * credentials its PR author stored, so it follows the Contributors page's rule: an owner of the
 * repository's org (`ownedRepos`) and the author themselves (by user ID) see them; anyone else,
 * and a viewer we can't place (a CLI token), sees only that the author's credential ran it.
 */
export function runForViewer(
  run: StoredRunSummary,
  viewer: Pick<DashboardSession, "userId" | "repos" | "ownerOrgs"> | undefined,
): RunSummary {
  const { authorIds, legacyAuthorRow, ...rest } = run;
  // A legacy row names no provider, so everyone is told only that the author's credential ran it.
  const summary: RunSummary = { ...rest, authorCredential: legacyAuthorRow };
  if (summary.personalProviders.length === 0) return summary;
  const owner =
    viewer !== undefined &&
    ownedRepos(viewer).some((repo) => repo.toLowerCase() === summary.repo.toLowerCase());
  const userId = viewer?.userId;
  // Only when every credential that ran it was the viewer's: a run on two people's credentials
  // would otherwise tell one of them which providers the other stored.
  const author =
    userId !== undefined && authorIds.length > 0 && authorIds.every((id) => id === userId);
  if (owner || author) return summary;
  return { ...summary, personalProviders: [], authorCredential: true };
}

const isBot = (login: string) => login.toLowerCase().endsWith("[bot]");

/**
 * `unavailable`: the dashboard can't see tokens here (docker compose). `unknown`: no user ID
 * recorded for them yet, or the store couldn't say.
 */
function tokenState(
  userId: number | undefined,
  described: unknown,
  token: unknown,
): "unavailable" | "unknown" | "stored" | "none" {
  if (described === "unavailable") return "unavailable";
  if (userId === undefined || described === "unknown") return "unknown";
  return token === undefined ? "none" : "stored";
}

/** Whose credential a person's reviews run on, as far as the dashboard can tell. */
function runsOn(
  login: string,
  userId: number | undefined,
  described: unknown,
  enabled: boolean,
  expiry?: "ok" | "soon" | "expired",
): "own" | "shared" | "unknown" | "expired" {
  if (isBot(login) || !enabled) return "shared";
  // No user ID recorded for them yet: their next PR may well run on their own token.
  if (userId === undefined) return "unknown";
  // Where tokens can't be seen (compose), or the store couldn't say just now: not "shared".
  if (described === "unavailable" || described === "unknown") return "unknown";
  if (typeof described !== "object" || described === null) return "shared";
  // A year old: Anthropic refuses it, so their reviews fall back to the shared provider.
  return expiry === "expired" ? "expired" : "own";
}

/** How people manage their own token under docker compose: the CLI, on the host. */
export const CLI_TOKEN_COMMAND = `${CLI_COMMAND} auth claude --mine --secrets-dir deploy/compose/secrets/person`;

export const CLI_REMOVE_COMMAND = `${CLI_COMMAND} auth remove --mine --secrets-dir deploy/compose/secrets/person`;

/** What the token endpoints say under docker compose, where the dashboard can't reach tokens. */
const USE_THE_CLI = `Under docker compose the dashboard can't store or remove tokens. Manage yours with the CLI on the host: ${CLI_TOKEN_COMMAND} stores it, and ${CLI_REMOVE_COMMAND} removes it.`;

/**
 * Whether an account of the person's is sitting out a limit or a refusal, by what's recorded:
 *
 * - `resting`: until `until`.
 * - `unsure`: a wait is recorded, but not whether it's for the credential stored now.
 * - `ready`: none is, or it was stored since (NIC-2576): the broker then uses it.
 */
type Rest = { state: "ready" } | ({ state: "resting" | "unsure" } & AccountCooldown);

function restOf(one: PersonAccount, use: PersonUse | undefined): Rest {
  const first: AccountCooldown | undefined =
    use?.coolingDownUntil === undefined
      ? undefined
      : {
          until: use.coolingDownUntil,
          reason: use.coolingDownReason ?? "limit",
          since: use.coolingDownSince,
        };
  const cooldown = one.account === 1 ? first : use?.furtherCooldowns?.get(one.account);
  if (cooldown === undefined) return { state: "ready" };
  if (one.lastStoredAt === undefined || cooldown.since === undefined) {
    return { state: "unsure", ...cooldown };
  }
  return one.lastStoredAt > cooldown.since ? { state: "ready" } : { state: "resting", ...cooldown };
}

/** One account, with what the page works out about it: its age, and whether it's resting. */
interface AccountView {
  one: PersonAccount;
  age: ReturnType<typeof tokenExpiry> | undefined;
  rest: Rest;
}

function accountViews(
  accounts: readonly PersonAccount[],
  harness: Harness,
  use: PersonUse | undefined,
  now: Date,
): AccountView[] {
  return accounts.map((one) => ({
    one,
    // Only a `claude setup-token` token expires; one whose version date the store couldn't give
    // has no expiry to show.
    age:
      one.storedAt === undefined || !expires(harness, one.auth)
        ? undefined
        : tokenExpiry(one.storedAt, now),
    rest: restOf(one, use),
  }));
}

/**
 * The account a person's row speaks for: the first, in their order, that reviews can use now.
 * With none, the one that rests least long, or else the first.
 */
function accountInUse(views: readonly AccountView[]): AccountView | undefined {
  const live = views.filter(({ age }) => age?.expiry !== "expired");
  const [soonest] = live.toSorted((a, b) => restEnds(a) - restEnds(b));
  return live.find(({ rest }) => rest.state === "ready") ?? soonest ?? views[0];
}

/** The cooldown a person's row shows: only while no account of theirs can be used. */
function rowCooldown(
  used: AccountView | undefined,
  described: unknown,
  use: PersonUse | undefined,
): Pick<AccountCooldown, "until" | "reason"> | undefined {
  if (used !== undefined) return used.rest.state === "ready" ? undefined : used.rest;
  // Where accounts can't be seen (compose), the first one's, as the database has it.
  if (typeof described !== "string" || use?.coolingDownUntil === undefined) return undefined;
  return { until: use.coolingDownUntil, reason: use.coolingDownReason ?? "limit" };
}

const restEnds = ({ rest }: AccountView) => (rest.state === "ready" ? 0 : rest.until.getTime());

/** When a credential was stored and expires, and by which method, for a reply. */
function storedReply({ one, age }: AccountView) {
  return {
    ...(one.auth === undefined ? {} : { auth: one.auth }),
    ...(one.storedAt === undefined ? {} : { storedAt: one.storedAt.toISOString() }),
    ...(age === undefined ? {} : { expiresAt: age.expiresAt.toISOString(), expiry: age.expiry }),
  };
}

/**
 * The viewer's own accounts for one provider, for their page alone: the names they gave them are
 * theirs (NIC-2618).
 */
function ownAccounts(
  providerId: string,
  overview: AccountsOverview,
  views: readonly AccountView[],
) {
  const freeAt = nextFreeAt(overview);
  return {
    providerId,
    accounts: views.map((view) => ({
      account: view.one.account,
      label: accountLabel(view.one),
      ...storedReply(view),
      state: view.rest.state,
      ...(view.rest.state === "ready"
        ? {}
        : { restingUntil: view.rest.until.toISOString(), restingReason: view.rest.reason }),
    })),
    canAdd: canAddAccount(overview),
    // Removed ones hold their numbers until their secrets are deleted.
    removed: overview.removed.length,
    ...(freeAt === undefined ? {} : { freeAt: freeAt.toISOString() }),
  };
}

/** `GET /api/contributors`. */
export async function listContributors(
  deps: Deps,
  session: DashboardSession,
  request: { deadline?: number | undefined } = {},
): Promise<DashboardResponse> {
  const contributors = deps.contributors;
  const now = deps.now();
  const owner = session.ownerOrgs.length > 0;
  const base = {
    scope: owner ? "owner" : "self",
    ownerOrgs: session.ownerOrgs,
    lifetimeDays: TOKEN_LIFETIME_DAYS,
    warningDays: TOKEN_WARNING_DAYS,
    // How long a removed token can be restored (AWS), for the page's Remove confirmation.
    recoveryDays: PERSON_RECOVERY_DAYS,
  };
  if (contributors === undefined) {
    return json(200, { ...base, available: false, enabled: false, canChange: false, rows: [] });
  }
  // An owner's view: every contributor in their orgs' repositories. Anyone else's: themselves.
  const listed = owner
    ? await contributors.store.contributors(ownedRepos(session), CONTRIBUTORS_LIMIT)
    : [];
  // The viewer's own entries in the list: by user ID, and by login only for a row without an ID
  // (PRs from before IDs were recorded). A login match that carries an ID is that ID's person,
  // even for a session from before IDs were kept: a login can be renamed and taken by someone
  // else, so such a session never adopts one. Its own row says "sign in again", and rows with
  // an ID stay their own, shown as anyone else's.
  const login = session.login.toLowerCase();
  const selfId = session.userId;
  const mine = listed.filter(
    (person) =>
      (selfId !== undefined && person.userId === selfId) ||
      (person.userId === undefined && person.login.toLowerCase() === login),
  );
  const reviewed = mine.map((person) => person.lastReviewedAt.getTime());
  // The viewer first, as one row, whether or not a pull request of theirs was reviewed yet.
  const people: (Omit<Contributor, "lastReviewedAt"> & { lastReviewedAt?: Date })[] = [
    {
      userId: selfId,
      login: session.login,
      ...(reviewed.length === 0 ? {} : { lastReviewedAt: new Date(Math.max(...reviewed)) }),
    },
    ...listed.filter((person) => !mine.includes(person)),
  ];
  // The viewer's own row shows all their use. Others' rows, on an owner's view, only use in the
  // owner's repositories: not their reviews in another org, nor a cooldown that may come from one.
  const othersIds = people
    .slice(1)
    .flatMap((person) => (person.userId === undefined ? [] : [person.userId]));
  const providers = providersOf(contributors);
  const useByProvider = await Promise.all(
    providers.map(
      async (provider) =>
        new Map([
          ...(othersIds.length === 0
            ? []
            : await contributors.store.personUse(
                othersIds,
                now,
                ownedRepos(session),
                provider.providerId,
              )),
          ...(selfId === undefined
            ? []
            : await contributors.store.personUse([selfId], now, undefined, provider.providerId)),
        ]),
    ),
  );
  const credentials = contributors.credentials;
  // One deadline for the page: lookups go through this instance's describer (at most 8 at
  // once, shared calls, a short cache; `token-describer.ts`). Rows not answered by the deadline
  // say "Couldn't check", and ones still queued for a call by then never start.
  // Never past the request's own deadline (the Lambda's remaining time, less the margin): slow
  // database reads before this leave the lookups less time, or none.
  const deadline = Math.min(
    Date.now() + (contributors.describeBudgetMs ?? DESCRIBE_BUDGET_MS),
    (request.deadline ?? Infinity) - REQUEST_MARGIN_MS,
  );
  const tooLate = deadline <= Date.now();
  const describer = credentials === undefined ? undefined : describerFor(credentials);
  let late = 0;
  // One lookup per person per provider: the viewer's first, so their own row is answered first.
  const describe = async (
    person: { login: string; userId?: number | undefined },
    providerId: string,
    options: { fresh?: boolean },
  ): Promise<AccountsOverview | "unavailable" | "unknown"> => {
    // Under docker compose the dashboard can't see credentials, a bot's included.
    if (describer === undefined) return "unavailable";
    if (isBot(person.login)) return NO_ACCOUNTS;
    if (person.userId === undefined) return NO_ACCOUNTS;
    const userId = person.userId;
    // No time left for lookups: "Couldn't check", without a call.
    if (tooLate) {
      late += 1;
      return "unknown";
    }
    try {
      const answer = await untilDeadline(
        describer.overview(userId, providerId, deadline, options),
        deadline,
      );
      if (answer !== LATE) return answer;
      late += 1;
      return "unknown";
    } catch (error) {
      deps.log("dashboard person credential undescribed", {
        userId: person.userId,
        providerId,
        error: error instanceof Error ? error.name : "error",
      });
      return "unknown";
    }
  };
  const described = await Promise.all(
    people.map((person, index) =>
      // The viewer's own as they are now: they may have just changed one, through another
      // instance than this. And only theirs can show a cooldown (`personUse`), which needs
      // `lastStoredAt`.
      Promise.all(
        providers.map((provider) => describe(person, provider.providerId, { fresh: index === 0 })),
      ),
    ),
  );
  if (late > 0) {
    deps.log("dashboard person credentials not described in time", {
      late,
      of: people.length * providers.length,
    });
  }
  const own: ReturnType<typeof ownAccounts>[] = [];
  const rows = people.map((person, index) => {
    const statuses = providers.map((provider, at) => {
      const stored = described[index]?.[at] ?? "unknown";
      // A row without an ID (the viewer's own, from an old session) has no use to show.
      const personUse =
        person.userId === undefined ? undefined : useByProvider[at]?.get(person.userId);
      const views = accountViews(
        typeof stored === "string" ? [] : stored.accounts,
        provider.harness,
        personUse,
        now,
      );
      if (index === 0 && person.userId !== undefined && typeof stored !== "string") {
        own.push(ownAccounts(provider.providerId, stored, views));
      }
      const used = accountInUse(views);
      const auth = used?.one.auth;
      const resting = rowCooldown(used, stored, personUse);
      return {
        providerId: provider.providerId,
        token: tokenState(person.userId, stored, used),
        // Whether their reviews run on this credential now: `unknown` where it can't be seen.
        // Without a user ID (an old session's own row, or PRs from before IDs were recorded)
        // it's unknown, unless the deployment doesn't use people's credentials at all.
        runsOn: runsOn(
          person.login,
          person.userId,
          typeof stored === "string" ? stored : used,
          contributors.enabled,
          used?.age?.expiry,
        ),
        // Who pays for reviews on it (NIC-1499): the stored credential's auth method decides.
        ...(auth === undefined ? {} : { payer: payerOf({ harness: provider.harness, auth }) }),
        ...(used === undefined ? {} : storedReply(used)),
        ...(views.length > 1 ? { accounts: views.length } : {}),
        ...(personUse?.lastUsedAt === undefined
          ? {}
          : {
              lastUsedAt: personUse.lastUsedAt.toISOString(),
              lastUse: {
                outcome: lastUseOutcome(personUse),
                ...(personUse.fellBackTo === undefined ? {} : { fellBackTo: personUse.fellBackTo }),
                ...(personUse.reason === undefined ? {} : { reason: personUse.reason }),
              },
            }),
        ...(resting === undefined
          ? {}
          : {
              coolingDownUntil: resting.until.toISOString(),
              coolingDownReason: resting.reason,
            }),
      };
    });
    return {
      login: person.login,
      ...(person.userId === undefined ? {} : { userId: person.userId }),
      you: index === 0,
      bot: isBot(person.login),
      ...(person.lastReviewedAt === undefined
        ? {}
        : { lastReviewedAt: person.lastReviewedAt.toISOString() }),
      // The person's summary over their providers: any credential stored, and whether any of
      // their reviews run on one of theirs.
      token: summaryToken(statuses.map((status) => status.token)),
      runsOn: summaryRunsOn(statuses.map((status) => status.runsOn)),
      credentials: statuses,
    };
  });
  const orphaned =
    describer === undefined || selfId === undefined || tooLate
      ? []
      : await orphanedCredentials(deps, contributors.store, describer, selfId, providers, deadline);
  return json(200, {
    ...base,
    available: true,
    enabled: contributors.enabled,
    // Where people manage their credentials: here, or under docker compose with the CLI on the
    // host.
    ...(credentials === undefined
      ? { manage: "cli", cliCommand: CLI_TOKEN_COMMAND, cliRemoveCommand: CLI_REMOVE_COMMAND }
      : { manage: "dashboard" }),
    // The form needs the user ID GitHub gave at sign-in: an older session signs in again first.
    canChange: credentials !== undefined && session.userId !== undefined,
    providers: providers.map((provider) => providerForm(provider, credentials === undefined)),
    rows,
    // The viewer's own accounts, per provider; one that couldn't be looked up is left out.
    own,
    // The viewer's own credentials for providers the config no longer has, to remove.
    orphaned,
  });
}

/**
 * The viewer's stored credentials for providers no longer in the config, so the page can offer
 * to remove them. The dashboard may not list secrets (SECURITY.md rows 17 and 21), so the
 * candidates are the providers their own credentials were used on (`personProviders`), each
 * described. None when that fails or is late: the page still loads.
 */
async function orphanedCredentials(
  deps: Deps,
  store: ContributorStore,
  describer: TokenDescriber,
  userId: number,
  providers: readonly PersonalProviderView[],
  deadline: number,
): Promise<
  {
    providerId: string;
    account: number;
    /** What they call it, when they have several there. */
    label?: string;
    auth?: AuthMethod;
    storedAt?: string;
    removeCommand: string;
  }[]
> {
  if (store.personProviders === undefined) return [];
  const configured = new Set(providers.map((provider) => provider.providerId));
  try {
    const candidates = (await store.personProviders(userId)).filter(
      (providerId) => !configured.has(providerId) && validProviderId(userId, providerId),
    );
    const found = await Promise.all(
      candidates.map(async (providerId) => {
        const found = await untilDeadline(
          describer.overview(userId, providerId, deadline, { fresh: true }),
          deadline,
        );
        return { providerId, accounts: found === LATE ? [] : found.accounts };
      }),
    );
    return found.flatMap(({ providerId, accounts }) =>
      accounts.map((one) => ({
        providerId,
        account: one.account,
        ...(accounts.length === 1 ? {} : { label: accountLabel(one) }),
        ...(one.auth === undefined ? {} : { auth: one.auth }),
        ...(one.storedAt === undefined ? {} : { storedAt: one.storedAt.toISOString() }),
        removeCommand: `${CLI_COMMAND} auth remove --mine --id ${providerId}${accounts.length === 1 ? "" : ` --account 'Account ${one.account}'`}`,
      })),
    );
  } catch (error) {
    deps.log("dashboard orphaned credentials not listed", {
      userId,
      error: error instanceof Error ? error.name : "error",
    });
    return [];
  }
}

const NO_ACCOUNTS: AccountsOverview = { accounts: [], removed: [] };

/** Whether `providerId` can name a person's secret (`SECRET_NAMES.personProvider`). */
function validProviderId(userId: number, providerId: string): boolean {
  try {
    SECRET_NAMES.personProvider(userId, providerId);
    return true;
  } catch {
    return false;
  }
}

/**
 * What the page offers for one personal provider: a form per auth method the dashboard takes,
 * each with the warning `lgtmoose auth --mine` shows for it (NIC-1230's `personalTokenWarning`),
 * and the CLI's command for the rest (all of them under docker compose).
 */
function providerForm(provider: PersonalProviderView, cliOnly: boolean) {
  const here = cliOnly ? [] : provider.authMethods.filter((auth) => DASHBOARD_AUTHS.includes(auth));
  const elsewhere = provider.authMethods.filter((auth) => !here.includes(auth));
  return {
    providerId: provider.providerId,
    harness: provider.harness,
    authMethods: provider.authMethods,
    forms: here.map((auth) => ({
      auth,
      warning: personalTokenWarning(CLI_COMMAND, {
        harness: provider.harness,
        auth,
        providerId: provider.providerId,
      }).trim(),
    })),
    cli: elsewhere.map((auth) => ({
      auth,
      command: `${mineCommand(provider, auth)}${cliOnly ? " --secrets-dir deploy/compose/secrets/person" : ""}`,
    })),
    removeCommand: `${CLI_COMMAND} auth remove --mine --id ${provider.providerId}${cliOnly ? " --secrets-dir deploy/compose/secrets/person" : ""}`,
  };
}

/** A person's credential state over their providers: stored if any is. */
function summaryToken(
  states: readonly ("unavailable" | "unknown" | "stored" | "none")[],
): "unavailable" | "unknown" | "stored" | "none" {
  for (const state of ["stored", "unavailable", "unknown"] as const) {
    if (states.includes(state)) return state;
  }
  return "none";
}

/** Whose credential a person's reviews run on, over their providers: their own if any is. */
function summaryRunsOn(
  states: readonly ("own" | "shared" | "unknown" | "expired")[],
): "own" | "shared" | "unknown" | "expired" {
  for (const state of ["own", "unknown", "expired"] as const) {
    if (states.includes(state)) return state;
  }
  return "shared";
}

/** The longest body the token form sends, in characters: a token is about 110. */
const MAX_TOKEN_BODY = 4096;

const storeBody = z
  .object({
    token: z.string(),
    confirm: z.literal(true),
    /** Which of the provider's auth methods it is; left out, its OAuth token if it takes one. */
    auth: z.string().max(32).optional(),
  })
  .strict();

/** A further account's: `name` is what the person calls it, checked by the store. */
const addBody = storeBody.extend({ name: z.string().max(200).optional() }).strict();
const renameBody = z.object({ name: z.string().max(200) }).strict();
const orderBody = z
  .object({ order: z.array(z.number().int().min(1).max(5)).min(1).max(5) })
  .strict();

/** Why a pasted value isn't a token the form takes, in the page's words. Never quotes it. */
export function tokenProblem(token: string): string {
  const value = token.trim();
  if (value === "") return "Paste the token that claude setup-token printed.";
  if (/\s/.test(value)) return "Paste just the token, on one line, with no spaces.";
  if (value.startsWith("sk-ant-api")) {
    return "That's an Anthropic API key. Paste the token from claude setup-token instead: it starts with sk-ant-oat.";
  }
  // Starts right, but fails the same check the store makes (`isClaudeOauthToken`): too short,
  // too long, or a character a token can't have, such as a "…" from a copy cut short.
  if (value.startsWith("sk-ant-oat") && !isClaudeOauthToken(value)) {
    return "This looks like a token from claude setup-token, but it's cut short or has characters a token can't have. Copy it again.";
  }
  return "That isn't a token from claude setup-token: it starts with sk-ant-oat.";
}

/** Anything that looks like a Claude token in `text`, replaced: for messages that might carry one. */
export function redactToken(text: string, token?: string): string {
  const named = token === undefined || token === "" ? text : text.replaceAll(token, "[redacted]");
  return named.replace(/sk-ant-[A-Za-z0-9_-]+/g, "[redacted]");
}

/**
 * The reply when a store or remove failed. Never the token: the log gets the error's name, and
 * the reply a code and, where the person must act, a reason.
 */
function changeFailed(
  deps: Deps,
  userId: number,
  verb: "stored" | "removed" | "renamed" | "ordered",
  error: unknown,
  token?: string,
): DashboardResponse {
  const name = error instanceof Error ? redactToken(error.name, token) : "error";
  if (error instanceof PersonAccountError) {
    // Its message says why, and never has a name in it. A bad name is the person's to fix in the
    // form; anything else means the page shows accounts as they no longer are.
    const theirs = error.refusal === "name" || error.refusal === "name-taken";
    // The page always sends every account it shows, so a wrong order is an out-of-date list.
    const reason =
      error.refusal === "order"
        ? "Your accounts changed since this page loaded, so their order wasn't changed."
        : error.message;
    return json(theirs ? 400 : 409, { error: `account-${error.refusal}`, reason });
  }
  if (error instanceof PersonAddUnconfirmedError) {
    deps.log("dashboard person account: not confirmed as stored", { userId, error: name });
    return json(503, {
      error: "account-unconfirmed",
      reason:
        "We couldn't confirm that the account was stored. Your other accounts are as they were. If the list doesn't show it in a minute, it's safe to add it again.",
    });
  }
  if (error instanceof PersonStoreNoTimeError) {
    deps.log(`dashboard claude token not ${verb}: no time left`, { userId });
    return json(503, {
      error: "try-again",
      reason: "There wasn't time to change your token safely just now. Nothing changed: try again.",
    });
  }
  if (error instanceof PersonLegacyNotRemovedError) {
    // The provider's own secret went, the old Claude-only one didn't: read again once the
    // provider's own is deleted, so the person removes it again.
    deps.log("dashboard claude token: old secret not removed", { userId, error: name });
    return json(502, {
      error: "old-token-not-removed",
      reason:
        "Your token was removed, but your old Claude token couldn't be, and reviews could use it again later. Remove your token again.",
    });
  }
  if (error instanceof PersonTokenStateUnknownError) {
    // A store: restored, then neither updated nor deleted again, and Secrets Manager didn't say
    // what it holds now (no token, or an old one removed before tombstones). A remove: the
    // tombstone's write timed out, and whether it landed couldn't be told.
    deps.log(
      `dashboard claude token: state unknown after a failed ${verb === "stored" ? "store" : "remove"}`,
      {
        userId,
        error: name,
      },
    );
    return json(503, {
      error: "token-state-unknown",
      reason:
        verb === "stored"
          ? "Your new token wasn't stored, and we couldn't confirm what's stored for you now. Reload the page to check your token's state, and remove it if in doubt."
          : "We couldn't confirm your token was removed, so it may still be in use. Reload the page to check your token's state, and remove it again.",
    });
  }
  if (error instanceof OldTokenMayBeLiveError) {
    // Its own line, to find: a store restored a secret removed before removals left a tombstone,
    // couldn't put the new token in, and couldn't delete it again.
    deps.log("dashboard claude token: OLD TOKEN MAY BE LIVE", { userId, error: name });
    return json(500, {
      error: "old-token-may-be-live",
      reason:
        "Your new token wasn't stored, and your old token may be in use again. Remove your token (Remove token below), then store the new one.",
    });
  }
  deps.log(`dashboard claude token not ${verb}`, { userId, error: name });
  return json(502, { error: "store-failed" });
}

/**
 * The provider a change is for: the one named, or for the old Claude token routes the first
 * personal claude-code provider that takes an OAuth token.
 */
function providerFor(
  contributors: ContributorsDeps,
  providerId: string | undefined,
): PersonalProviderView | undefined {
  const providers = providersOf(contributors);
  return providerId === undefined
    ? providers.find(
        (provider) =>
          provider.harness === "claude-code" && provider.authMethods.includes("oauth-token"),
      )
    : providers.find((provider) => provider.providerId === providerId);
}

/** What a change is to: the provider, and which of the person's accounts for it. */
interface ChangeTarget {
  deadline?: number | undefined;
  providerId?: string | undefined;
  /** The first by default. */
  account?: number | undefined;
}

/** Whose accounts a change is to, or why it can't be made here. */
function changer(
  deps: Deps,
  session: DashboardSession,
):
  | { contributors: ContributorsDeps; credentials: PersonAccountStore; userId: number }
  | { refused: DashboardResponse } {
  const contributors = deps.contributors;
  if (contributors === undefined) return { refused: json(404, { error: "not found" }) };
  if (contributors.cloud === true || isCloudModeEnv(process.env)) {
    const reason = "Personal credentials are disabled in Cloud mode.";
    return { refused: json(403, { error: "cloud-disallowed", reason }) };
  }
  // Docker compose: the dashboard can't reach tokens at all; the CLI on the host does it.
  const credentials = contributors.credentials;
  if (credentials === undefined) {
    return { refused: json(409, { error: "use-the-cli", reason: USE_THE_CLI }) };
  }
  const userId = session.userId;
  if (userId === undefined) return { refused: json(409, { error: "sign-in-again" }) };
  return { contributors, credentials, userId };
}

/** When a change must have answered: the Lambda's remaining time, or our budget, less a margin. */
const changeDeadline = (deadline: number | undefined) =>
  (deadline ?? Date.now() + REQUEST_BUDGET_MS) - REQUEST_MARGIN_MS;

/**
 * `POST /api/me/credentials/<provider>/accounts/order`, and `…/accounts/<n>/name` (NIC-2618): the
 * signed-in person's order for their accounts for one provider, by number, or what they call one.
 * No credential is touched. The name is never logged, nor in a reply to anyone else.
 */
export async function arrangeOwnAccounts(
  deps: Deps,
  session: DashboardSession,
  action: "order" | "name",
  body: string | undefined,
  request: ChangeTarget & { providerId: string },
): Promise<DashboardResponse> {
  const deadline = changeDeadline(request.deadline);
  const who = changer(deps, session);
  if ("refused" in who) return who.refused;
  const { contributors, credentials, userId } = who;
  const providerId = providerFor(contributors, request.providerId)?.providerId;
  if (providerId === undefined) return json(404, { error: "unknown-provider" });
  const describer = describerFor(credentials);
  let parsed: unknown;
  try {
    if (body === undefined || body.length > MAX_TOKEN_BODY) return json(400, { error: "bad-body" });
    parsed = JSON.parse(body);
  } catch {
    return json(400, { error: "bad-body" });
  }
  const fields = { login: session.login, userId, providerId };
  if (action === "name") {
    const { data } = renameBody.safeParse(parsed);
    if (data === undefined) return json(400, { error: "bad-name" });
    const account = request.account ?? 1;
    try {
      await describer.rename(userId, providerId, account, data.name, { deadline });
    } catch (error) {
      return changeFailed(deps, userId, "renamed", error);
    }
    deps.log("dashboard person account renamed", { ...fields, account });
    return json(200, { renamed: true });
  }
  const { data } = orderBody.safeParse(parsed);
  if (data === undefined) return json(400, { error: "bad-body" });
  let result;
  try {
    result = await describer.reorder(userId, providerId, data.order, { deadline });
  } catch (error) {
    return changeFailed(deps, userId, "ordered", error);
  }
  const { accounts, failed } = result;
  deps.log("dashboard person accounts ordered", {
    ...fields,
    order: accounts.map(({ account }) => account),
    ...(failed === undefined ? {} : { failed: failed instanceof Error ? failed.name : "error" }),
  });
  // Partly written: still a valid order, which the page then shows.
  return json(200, { ordered: failed === undefined });
}

/**
 * `POST /api/me/credentials/<provider>` (store or replace) and
 * `POST /api/me/credentials/<provider>/remove`, and the personal Claude token's own
 * `POST /api/me/claude-token` and `/remove`: the first account. Then, of several (NIC-2618),
 * `POST …/<provider>/accounts` (`add`, which never replaces one), `…/accounts/<n>` (`replace`,
 * refused when it isn't stored any more) and `…/accounts/<n>/remove`. Each is the signed-in
 * person's own credential for one personal provider, under the user ID from their session. The caller has checked the request
 * came from the dashboard's own origin. Nothing in a reply, a log line or an error holds the
 * credential.
 */
export async function changeOwnToken(
  deps: Deps,
  session: DashboardSession,
  action: "store" | "add" | "replace" | "remove",
  body: string | undefined,
  request: ChangeTarget = {},
): Promise<DashboardResponse> {
  const deadline = changeDeadline(request.deadline);
  const who = changer(deps, session);
  if ("refused" in who) return who.refused;
  const { contributors, credentials, userId } = who;
  const { account = 1 } = request;
  const which = account === 1 ? {} : { account };
  const view = providerFor(contributors, request.providerId);
  if (action === "remove") {
    // A provider the config no longer has can still be removed, when the person has one stored.
    let providerId: string;
    if (view !== undefined) {
      providerId = view.providerId;
    } else {
      const asked = request.providerId;
      if (asked === undefined || !validProviderId(userId, asked)) {
        return json(404, { error: "unknown-provider" });
      }
      let stored;
      try {
        stored = await describerFor(credentials).describe(userId, asked, deadline, account);
      } catch (error) {
        return changeFailed(deps, userId, "removed", error);
      }
      if (stored === undefined || stored === LATE) return json(404, { error: "unknown-provider" });
      providerId = asked;
    }
    let removed;
    try {
      removed = await describerFor(credentials).remove(userId, providerId, { deadline, ...which });
    } catch (error) {
      return changeFailed(deps, userId, "removed", error);
    }
    // The tombstone landed but the delete didn't: no longer used, not yet scheduled.
    const unscheduled = removed.status === "removed" && removed.scheduled === false;
    deps.log("dashboard claude token removed", {
      login: session.login,
      userId,
      providerId,
      ...which,
      status: removed.status,
      ...(unscheduled ? { scheduled: false } : {}),
    });
    // On AWS its secret is deleted after `PERSON_RECOVERY_DAYS` (storing a token before then
    // reuses it); the compose secrets directory deletes it at once.
    return json(200, {
      status: removed.status,
      ...(unscheduled ? { scheduled: false } : {}),
      ...(removed.status === "removed" && removed.deletionDate !== undefined
        ? {
            recoverableDays: PERSON_RECOVERY_DAYS,
            recoverableUntil: removed.deletionDate.toISOString(),
          }
        : {}),
    });
  }
  if (view === undefined) return json(404, { error: "unknown-provider" });
  const providerId = view.providerId;
  let token: string;
  let auth: AuthMethod;
  let label: string | undefined;
  try {
    if (body === undefined || body.length > MAX_TOKEN_BODY) return json(400, { error: "bad-body" });
    // A parse error's message can quote the body: never passed on.
    const parsed = (action === "add" ? addBody : storeBody).safeParse(JSON.parse(body));
    if (!parsed.success) {
      const confirmMissing = parsed.error.issues.some((issue) => issue.path[0] === "confirm");
      return json(400, { error: confirmMissing ? "confirm-terms" : "bad-body" });
    }
    token = parsed.data.token.trim();
    // Left empty: "Account <n>".
    const { name } = parsed.data as z.infer<typeof addBody>;
    if (name !== undefined && name.trim() !== "") label = name;
    const asked = parsed.data.auth;
    const chosen =
      asked ?? (view.authMethods.includes("oauth-token") ? "oauth-token" : view.authMethods[0]);
    // Only a method the provider allows, and one the form takes: the rest go through the CLI.
    const allowed = view.authMethods.find((method) => method === chosen);
    if (allowed === undefined) return json(400, { error: "bad-auth" });
    if (!DASHBOARD_AUTHS.includes(allowed)) {
      return json(400, {
        error: "use-the-cli",
        reason: `Store this one with the CLI: ${mineCommand(view, allowed)}.`,
      });
    }
    auth = allowed;
  } catch {
    return json(400, { error: "bad-body" });
  }
  // NIC-1230's check, as the CLI's; the store checks again. A Claude token's words are the
  // terminal's, so the page gets its own (`tokenProblem`); neither ever quotes the value.
  const check = checkPersonCredential(view.harness, auth, token);
  if (check !== true) {
    return view.harness === "claude-code" && auth === "oauth-token"
      ? json(400, { error: "not-a-claude-token", reason: tokenProblem(token) })
      : json(400, { error: "not-a-credential", reason: redactToken(check, token) });
  }
  const provider: PersonCredential = { providerId, harness: view.harness, auth };
  let outcome;
  let storedAs = account;
  let tagged = true;
  let dateTagged = true;
  let keptFirst: Date | undefined;
  try {
    const describer = describerFor(credentials);
    let stored;
    if (action === "add") {
      const options = { deadline, name: label };
      const added = await describer.add(userId, session.login, provider, token, options);
      storedAs = added.account;
      stored = added;
    } else {
      stored = await describer.store(userId, session.login, provider, token, {
        deadline,
        ...which,
        ...(action === "replace" ? { replace: true } : {}),
      });
    }
    outcome = stored.outcome;
    if (stored.tagged === false) {
      // Stored all the same, but its tags weren't updated: the login on them may be old, and
      // its expiry counts from now, not from when this token was first stored.
      tagged = false;
      deps.log("dashboard claude token stored, but its tags weren't updated", { userId });
    } else if (stored.dateTagged === false) {
      // Only when it was first stored couldn't be read: its expiry counts from now.
      dateTagged = false;
      deps.log("dashboard claude token stored, but its first-stored date wasn't read", {
        userId,
      });
    }
    keptFirst = stored.firstStoredAt;
  } catch (error) {
    // The token passed the same check above, so the store refused something else, such as the
    // login: its message says what, and never quotes the token (redacted all the same).
    if (error instanceof PersonTokenError && !(error instanceof PersonAccountError)) {
      return json(400, { error: "refused", reason: redactToken(error.message, token) });
    }
    return changeFailed(deps, userId, "stored", error, token);
  }
  deps.log("dashboard claude token stored", {
    login: session.login,
    userId,
    providerId,
    ...(storedAs === 1 ? {} : { account: storedAs }),
    auth,
    outcome,
  });
  // When it was stored, through the same permits as the page, but only in the time this request
  // has left: a slow store may have used most of it. Too little left: skipped, and the page's
  // re-render shows it.
  const describeMs = Math.min(AFTER_STORE_DESCRIBE_MS, deadline - Date.now());
  let described: PersonCredentialInfo | undefined;
  if (describeMs >= MIN_AFTER_STORE_DESCRIBE_MS) {
    const deadline = Date.now() + describeMs;
    const answer = await untilDeadline(
      describerFor(credentials).describe(userId, providerId, deadline, storedAs),
      deadline,
    ).catch(() => undefined);
    described = answer === LATE ? undefined : answer;
  }
  return json(200, {
    stored: true,
    outcome,
    ...(tagged ? {} : { tagged: false }),
    ...(dateTagged ? {} : { dateTagged: false }),
    ...storedAtReply(keptFirst, described),
  });
}

/**
 * When the stored token was stored, for the reply: the same token stored again keeps when it was
 * first stored (`firstStoredKept`); otherwise this store's date, when it was looked up.
 */
function storedAtReply(
  keptFirst: Date | undefined,
  described: PersonCredentialInfo | undefined,
): { storedAt?: string; firstStoredKept?: true } {
  if (keptFirst !== undefined) {
    return { storedAt: keptFirst.toISOString(), firstStoredKept: true };
  }
  return described?.storedAt === undefined ? {} : { storedAt: described.storedAt.toISOString() };
}
