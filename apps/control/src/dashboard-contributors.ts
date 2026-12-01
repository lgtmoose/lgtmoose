import { CLI_COMMAND, isClaudeOauthToken, personCooldownKey } from "@lgtmoose/config";
import { providerCooldowns, providerUsage, pullRequests, reviewRuns } from "@lgtmoose/db";
import {
  PERSON_RECOVERY_DAYS,
  PersonTokenError,
  checkPersonToken,
  personalTokenWarning,
  type PersonCredentialInfo,
  type PersonCredentialStore,
} from "@lgtmoose/person-credentials";
import { and, desc, eq, gt, inArray, isNotNull, sql } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "./database.js";
import { json, type DashboardResponse } from "./dashboard-http.js";
import type { DashboardSession } from "./dashboard-store.js";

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
 *   describes it (`PersonCredentialStore.describe`), and the dashboard can't read a value.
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
/** Token descriptions read at once: each is a Secrets Manager call on AWS. */
const DESCRIBE_CONCURRENCY = 8;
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

/** The newest batch that ran on a person's own token, and their cooldown. */
export interface PersonUse {
  lastUsedAt: Date | undefined;
  limitHit: boolean;
  fellBackTo: string | undefined;
  /** NIC-1230's `details.personFallback` reason, when it's a short code. */
  reason: string | undefined;
  coolingDownUntil: Date | undefined;
  coolingDownReason: string | undefined;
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
   * in those repositories count, and the cooldown, which can come from anywhere, is left out.
   */
  personUse(
    userIds: readonly number[],
    now: Date,
    repos?: readonly string[],
  ): Promise<Map<number, PersonUse>>;
}

/** One batch attempt on a person's own token, as `personUse` reads it. */
interface PersonUseRow {
  createdAt: Date;
  limitHit: boolean;
  fellBackTo: string | null;
  fallback: unknown;
}

/** How bad an attempt went: a refusal, then a limit, then another fallback, then none. */
function severityOf(row: PersonUseRow): number {
  const reason = reasonCode(row.fallback);
  if (reason === "auth") return 3;
  if (row.limitHit) return 2;
  if (row.fellBackTo !== null) return 1;
  return 0;
}

/**
 * A run's batches on a person's token, summed up: when it ran (the newest row), and its worst
 * attempt, so one batch that hit a plan limit shows even if the others reviewed.
 */
export function worstUse(
  rows: readonly PersonUseRow[],
): Omit<PersonUse, "coolingDownUntil" | "coolingDownReason"> & { lastUsedAt: Date } {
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
    reason: reasonCode(worst.fallback),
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

export function drizzleContributorStore(db: Db): ContributorStore {
  return {
    async contributors(repos, limit) {
      if (repos.length === 0) return [];
      const rows = await db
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
        .where(inArray(sql`lower(${pullRequests.repo})`, [...repos]))
        .groupBy(pullRequests.authorId, pullRequests.author)
        .orderBy(desc(sql`max(${reviewRuns.createdAt})`));
      // One person per user ID, under their newest login; a login with no ID recorded yet joins
      // the person who has that login now, or stands alone.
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
      const known = new Set([...byId.values()].map((person) => person.login.toLowerCase()));
      return [
        ...byId.values(),
        ...[...loginsOnly.values()].filter((person) => !known.has(person.login.toLowerCase())),
      ]
        .sort((a, b) => b.lastReviewedAt.getTime() - a.lastReviewedAt.getTime())
        .slice(0, limit);
    },
    async personUse(userIds, now, repos) {
      const use = new Map<number, PersonUse>();
      if (userIds.length === 0 || repos?.length === 0) return use;
      // Attempts that used the token: not a batch the broker skipped because the token's slots
      // stayed busy (`skipPerson`, reason `busy`), which never sent it. A run whose attempts on
      // it were all busy isn't a use.
      const people = and(
        isNotNull(providerUsage.personId),
        inArray(providerUsage.personId, [...userIds]),
        sql`coalesce(${providerUsage.details} ->> 'reason', '') <> ${PERSON_NOT_USED_REASON}`,
      );
      const scope =
        repos === undefined
          ? people
          : and(people, inArray(sql`lower(${pullRequests.repo})`, [...repos]));
      // Each person's newest run on their token: by the run's start, then the rows' time, then
      // the run's ID, so a tie never picks one at random.
      const newest = await db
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
          : await db
              .select({
                userId: providerUsage.personId,
                runId: providerUsage.runId,
                createdAt: providerUsage.createdAt,
                limitHit: providerUsage.limitHit,
                fellBackTo: providerUsage.fellBackTo,
                fallback: sql<unknown>`${providerUsage.details} -> 'personFallback'`,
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
      const keys = userIds.map(personCooldownKey);
      const cooldowns =
        repos !== undefined
          ? []
          : await db
              .select()
              .from(providerCooldowns)
              .where(
                and(inArray(providerCooldowns.providerId, keys), gt(providerCooldowns.until, now)),
              );
      for (const userId of userIds) {
        const run = newest.find((entry) => toId(entry.userId) === userId);
        const runRows = rows.filter(
          (row) => toId(row.userId) === userId && row.runId === run?.runId,
        );
        const cooldown = cooldowns.find((entry) => entry.providerId === personCooldownKey(userId));
        if (runRows.length === 0 && cooldown === undefined) continue;
        use.set(userId, {
          ...(runRows.length === 0
            ? { lastUsedAt: undefined, limitHit: false, fellBackTo: undefined, reason: undefined }
            : worstUse(runRows)),
          coolingDownUntil: cooldown?.until,
          coolingDownReason: cooldown?.reason,
        });
      }
      return use;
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
  credentials: PersonCredentialStore | undefined;
  /** Whether the deployment uses people's own tokens (`personalCredentials`). */
  enabled: boolean;
  /**
   * How long one page may spend describing tokens, in all (`DESCRIBE_BUDGET_MS` by default).
   * Rows not described in time say "Couldn't check" rather than failing the page.
   */
  describeBudgetMs?: number;
}

/** How long one Contributors page may spend describing tokens: well inside the Lambda's 20 s. */
export const DESCRIBE_BUDGET_MS = 8000;
/** How long a token's description is reused (`cachedDescriptions`). */
export const DESCRIBE_CACHE_MS = 90_000;

/**
 * A person credential store whose `describe` answers are kept for `ttlMs` per user ID, so an
 * owner's page doesn't describe every contributor's token on every load. Only what `describe`
 * returns is kept (when it was stored, and the login), never a token: the store has none to give.
 * Storing or removing a token forgets that person's entry, so the change shows at once. A failed
 * describe isn't kept.
 */
export function cachedDescriptions(
  store: PersonCredentialStore,
  options: { ttlMs?: number; now?: () => number } = {},
): PersonCredentialStore {
  const ttlMs = options.ttlMs ?? DESCRIBE_CACHE_MS;
  const now = options.now ?? Date.now;
  const kept = new Map<
    number,
    { at: number; info: Awaited<ReturnType<PersonCredentialStore["describe"]>> }
  >();
  // Bumped by each store and remove of a person's token: a describe that was running across one
  // may have read the old state, so its answer isn't kept.
  const generations = new Map<number, number>();
  const generation = (userId: number) => generations.get(userId) ?? 0;
  const changed = (userId: number) => {
    generations.set(userId, generation(userId) + 1);
    kept.delete(userId);
  };
  return {
    async store(userId, login, token) {
      changed(userId);
      try {
        return await store.store(userId, login, token);
      } finally {
        changed(userId);
      }
    },
    async remove(userId) {
      changed(userId);
      try {
        return await store.remove(userId);
      } finally {
        changed(userId);
      }
    },
    async describe(userId) {
      const entry = kept.get(userId);
      if (entry !== undefined && now() - entry.at < ttlMs) return entry.info;
      const started = generation(userId);
      const described = await store.describe(userId);
      // Only the fields the page reads: never anything else a store might return.
      const info =
        described === undefined
          ? undefined
          : { storedAt: described.storedAt, login: described.login };
      if (generation(userId) === started) kept.set(userId, { at: now(), info });
      return info;
    },
  };
}

/** `read(item)`, or `timedOut` if it doesn't answer by `deadline` (ms since the epoch). */
async function byDeadline<R>(read: Promise<R>, deadline: number, timedOut: R): Promise<R> {
  // An answer that comes after the deadline is dropped, never left to reject unhandled.
  read.catch(() => undefined);
  const left = deadline - Date.now();
  if (left <= 0) return timedOut;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      read,
      new Promise<R>((resolve) => {
        timer = setTimeout(() => resolve(timedOut), left);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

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
export function lastUseOutcome(use: PersonUse): "ok" | "refused" | "limit" | "fell-back" {
  if (use.reason === "auth") return "refused";
  if (use.limitHit) return "limit";
  if (use.fellBackTo !== undefined) return "fell-back";
  return "ok";
}

/** The repositories whose contributors the viewer may see: those of the orgs they own. */
export function ownedRepos(session: DashboardSession): string[] {
  return session.repos.filter((repo) => session.ownerOrgs.includes(repo.split("/")[0] ?? ""));
}

/** Reads `items` through `read`, at most `DESCRIBE_CONCURRENCY` at a time. */
async function mapLimited<T, R>(items: readonly T[], read: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = Array.from({ length: items.length });
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next;
      next += 1;
      results[index] = await read(items[index] as T);
    }
  };
  await Promise.all(Array.from({ length: Math.min(DESCRIBE_CONCURRENCY, items.length) }, worker));
  return results;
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
): "own" | "shared" | "unknown" {
  if (isBot(login) || !enabled) return "shared";
  // No user ID recorded for them yet: their next PR may well run on their own token.
  if (userId === undefined) return "unknown";
  // Where tokens can't be seen (compose), or the store couldn't say just now: not "shared".
  if (described === "unavailable" || described === "unknown") return "unknown";
  return typeof described === "object" && described !== null ? "own" : "shared";
}

/** How people manage their own token under docker compose: the CLI, on the host. */
export const CLI_TOKEN_COMMAND = `${CLI_COMMAND} auth claude --mine --secrets-dir deploy/compose/secrets/person`;

export const CLI_REMOVE_COMMAND = `${CLI_COMMAND} auth remove --mine --secrets-dir deploy/compose/secrets/person`;

/** What the token endpoints say under docker compose, where the dashboard can't reach tokens. */
const USE_THE_CLI = `Under docker compose the dashboard can't store or remove tokens. Manage yours with the CLI on the host: ${CLI_TOKEN_COMMAND} stores it, and ${CLI_REMOVE_COMMAND} removes it.`;

/** `GET /api/contributors`. */
export async function listContributors(
  deps: Deps,
  session: DashboardSession,
): Promise<DashboardResponse> {
  const contributors = deps.contributors;
  const now = deps.now();
  const owner = session.ownerOrgs.length > 0;
  const base = {
    scope: owner ? "owner" : "self",
    ownerOrgs: session.ownerOrgs,
    lifetimeDays: TOKEN_LIFETIME_DAYS,
    warningDays: TOKEN_WARNING_DAYS,
  };
  if (contributors === undefined) {
    return json(200, { ...base, available: false, enabled: false, canChange: false, rows: [] });
  }
  // An owner's view: every contributor in their orgs' repositories. Anyone else's: themselves.
  const listed = owner
    ? await contributors.store.contributors(ownedRepos(session), CONTRIBUTORS_LIMIT)
    : [];
  // The viewer's own entries in the list: by user ID, and by login for one without an ID on
  // either side (PRs from before IDs were recorded, or a session from before they were kept).
  // A login match with a different ID is someone else who had that login.
  const login = session.login.toLowerCase();
  const mine = listed.filter(
    (person) =>
      (session.userId !== undefined && person.userId === session.userId) ||
      (person.login.toLowerCase() === login &&
        (person.userId === undefined || session.userId === undefined)),
  );
  const reviewed = mine.map((person) => person.lastReviewedAt.getTime());
  // Only the session's own ID is the viewer's. A session from before IDs were kept never adopts
  // one from a login match: a login can be renamed and taken by someone else. Its row says
  // "sign in again", and the matched rows' use is shown as anyone else's would be.
  const selfId = session.userId;
  const matchedIds =
    selfId !== undefined
      ? []
      : mine.flatMap((person) => (person.userId === undefined ? [] : [person.userId]));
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
  // So do rows matched only by login.
  const othersIds = [
    ...people.slice(1).flatMap((person) => (person.userId === undefined ? [] : [person.userId])),
    ...matchedIds,
  ];
  const use = new Map([
    ...(othersIds.length === 0
      ? []
      : await contributors.store.personUse(othersIds, now, ownedRepos(session))),
    ...(selfId === undefined ? [] : await contributors.store.personUse([selfId], now)),
  ]);
  // A login-matched row's use, scoped as above, on the viewer's own row: the newest of them.
  const matchedUse = matchedIds
    .flatMap((id) => {
      const entry = use.get(id);
      return entry?.lastUsedAt === undefined ? [] : [entry];
    })
    .sort((a, b) => (b.lastUsedAt?.getTime() ?? 0) - (a.lastUsedAt?.getTime() ?? 0))[0];
  const credentials = contributors.credentials;
  // One time budget for all of them: a slow or throttled store makes rows "Couldn't check", never
  // the whole page fail or outlast the Lambda.
  const deadline = Date.now() + (contributors.describeBudgetMs ?? DESCRIBE_BUDGET_MS);
  let late = 0;
  const described = await mapLimited(people, async (person) => {
    if (isBot(person.login)) return "none" as const;
    if (credentials === undefined) return "unavailable" as const;
    if (person.userId === undefined) return "none" as const;
    const userId = person.userId;
    // Past the deadline, no more calls start: the rest are "Couldn't check". So no more than
    // `DESCRIBE_CONCURRENCY` are ever in flight, counting those abandoned at the deadline.
    if (Date.now() >= deadline) {
      late += 1;
      return "unknown" as const;
    }
    try {
      // One that answers after the deadline still fills the cache (`cachedDescriptions`); its
      // answer, or its failure, is otherwise dropped (`byDeadline` handles it).
      const answer = await byDeadline<PersonCredentialInfo | "none" | "late">(
        credentials.describe(userId).then((info) => info ?? "none"),
        deadline,
        "late",
      );
      if (answer !== "late") return answer;
      late += 1;
      return "unknown" as const;
    } catch (error) {
      deps.log("dashboard person credential undescribed", {
        userId: person.userId,
        error: error instanceof Error ? error.name : "error",
      });
      return "unknown" as const;
    }
  });
  if (late > 0) {
    deps.log("dashboard person credentials not described in time", { late, of: people.length });
  }
  const rows = people.map((person, index) => {
    const stored = described[index];
    // The viewer's own row without an ID: only what its login matched, scoped.
    let personUse = index === 0 ? matchedUse : undefined;
    if (person.userId !== undefined) personUse = use.get(person.userId);
    const token = typeof stored === "string" ? undefined : stored;
    // A stored token whose version date the store couldn't give has no expiry to show.
    const age =
      token?.storedAt === undefined
        ? undefined
        : { storedAt: token.storedAt, ...tokenExpiry(token.storedAt, now) };
    return {
      login: person.login,
      ...(person.userId === undefined ? {} : { userId: person.userId }),
      you: index === 0,
      bot: isBot(person.login),
      ...(person.lastReviewedAt === undefined
        ? {}
        : { lastReviewedAt: person.lastReviewedAt.toISOString() }),
      token: tokenState(person.userId, stored, token),
      // Whose credential their reviews run on now: `unknown` where tokens can't be seen.
      // Without a user ID (an old session's own row, or PRs from before IDs were recorded) it's
      // unknown, unless the deployment doesn't use people's tokens at all.
      runsOn: runsOn(person.login, person.userId, stored, contributors.enabled),
      ...(age === undefined
        ? {}
        : {
            storedAt: age.storedAt.toISOString(),
            expiresAt: age.expiresAt.toISOString(),
            expiry: age.expiry,
          }),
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
      ...(personUse?.coolingDownUntil === undefined
        ? {}
        : {
            coolingDownUntil: personUse.coolingDownUntil.toISOString(),
            coolingDownReason: personUse.coolingDownReason,
          }),
    };
  });
  return json(200, {
    ...base,
    available: true,
    enabled: contributors.enabled,
    // Where people manage their token: here, or under docker compose with the CLI on the host.
    ...(credentials === undefined
      ? { manage: "cli", cliCommand: CLI_TOKEN_COMMAND, cliRemoveCommand: CLI_REMOVE_COMMAND }
      : { manage: "dashboard" }),
    // The form needs the user ID GitHub gave at sign-in: an older session signs in again first.
    canChange: credentials !== undefined && session.userId !== undefined,
    // The same words `lgtmoose auth claude --mine` shows (NIC-1230's `personalTokenWarning`).
    warning: personalTokenWarning(CLI_COMMAND).trim(),
    rows,
  });
}

/** The longest body the token form sends, in characters: a token is about 110. */
const MAX_TOKEN_BODY = 4096;

const storeBody = z.object({ token: z.string(), confirm: z.literal(true) }).strict();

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
 * `POST /api/me/claude-token` (store or replace) and `POST /api/me/claude-token/remove`: the
 * signed-in person's own token, under the user ID from their session. The caller has checked the
 * request came from the dashboard's own origin. Nothing in a reply, a log line or an error holds
 * the token.
 */
export async function changeOwnToken(
  deps: Deps,
  session: DashboardSession,
  action: "store" | "remove",
  body: string | undefined,
): Promise<DashboardResponse> {
  const contributors = deps.contributors;
  if (contributors === undefined) return json(404, { error: "not found" });
  // Docker compose: the dashboard can't reach tokens at all; the CLI on the host does it.
  const credentials = contributors.credentials;
  if (credentials === undefined) return json(409, { error: "use-the-cli", reason: USE_THE_CLI });
  const userId = session.userId;
  if (userId === undefined) return json(409, { error: "sign-in-again" });
  if (action === "remove") {
    let removed;
    try {
      removed = await credentials.remove(userId);
    } catch (error) {
      deps.log("dashboard claude token not removed", {
        userId,
        error: error instanceof Error ? redactToken(error.name) : "error",
      });
      return json(502, { error: "store-failed" });
    }
    deps.log("dashboard claude token removed", {
      login: session.login,
      userId,
      status: removed.status,
    });
    // On AWS it can be restored for `PERSON_RECOVERY_DAYS` (storing it again restores it); the
    // compose secrets directory deletes it at once.
    return json(200, {
      status: removed.status,
      ...(removed.status === "removed" && removed.deletionDate !== undefined
        ? {
            recoverableDays: PERSON_RECOVERY_DAYS,
            recoverableUntil: removed.deletionDate.toISOString(),
          }
        : {}),
    });
  }
  let token: string;
  try {
    if (body === undefined || body.length > MAX_TOKEN_BODY) return json(400, { error: "bad-body" });
    // A parse error's message can quote the body: never passed on.
    const parsed = storeBody.safeParse(JSON.parse(body));
    if (!parsed.success) {
      const confirmMissing = parsed.error.issues.some((issue) => issue.path[0] === "confirm");
      return json(400, { error: confirmMissing ? "confirm-terms" : "bad-body" });
    }
    token = parsed.data.token.trim();
  } catch {
    return json(400, { error: "bad-body" });
  }
  // NIC-1230's check, as the CLI's; the store checks again. Its words are the terminal's, so the
  // page gets its own (`tokenProblem`), which never quote the value either.
  if (checkPersonToken(token) !== true) {
    return json(400, { error: "not-a-claude-token", reason: tokenProblem(token) });
  }
  let outcome;
  try {
    ({ outcome } = await credentials.store(userId, session.login, token));
  } catch (error) {
    // The token passed the same check above, so the store refused something else, such as the
    // login: its message says what, and never quotes the token (redacted all the same).
    if (error instanceof PersonTokenError) {
      return json(400, { error: "refused", reason: redactToken(error.message, token) });
    }
    // Only the error's name, redacted, in case a store ever quotes what it was given.
    deps.log("dashboard claude token not stored", {
      userId,
      error: error instanceof Error ? redactToken(error.name, token) : "error",
    });
    return json(502, { error: "store-failed" });
  }
  deps.log("dashboard claude token stored", { login: session.login, userId, outcome });
  const described = await credentials.describe(userId).catch(() => undefined);
  return json(200, {
    stored: true,
    outcome,
    ...(described?.storedAt === undefined ? {} : { storedAt: described.storedAt.toISOString() }),
  });
}
