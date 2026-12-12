import {
  getBillingPeriodKey,
  isBotUser,
  normalizeContributorLogin,
  type ContributorSourceKind,
} from "@lgtmoose/config";
import { and, count, desc, eq, inArray, sql } from "drizzle-orm";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import { DEFAULT_TENANT_ID, activeContributors } from "./schema.js";
import { assertTenantId, withTenant } from "./tenant.js";
import type { Database } from "./usage.js";

/** Any Drizzle Postgres database (`node-postgres` or `PGlite`), with or without schema types. */
type AnyPgDb = PgDatabase<PgQueryResultHKT, Record<string, unknown>>;

export interface ActiveContributorInput {
  login: string;
  userId?: number | undefined;
  type?: string | undefined;
  botActor?: boolean | undefined;
  repo: string;
  sourceKind: ContributorSourceKind;
}

export interface ActiveContributorRecord {
  billingPeriod: string;
  contributorKey: string;
  githubLogin: string;
  githubUserId: number | null;
  lastRepo: string;
  sourceKind: string;
  firstSeenAt: Date;
  lastSeenAt: Date;
}

function contributorKeyFor(login: string, userId?: number): string {
  return userId !== undefined && Number.isSafeInteger(userId) && userId > 0
    ? `id:${userId}`
    : `login:${normalizeContributorLogin(login)}`;
}

/**
 * Records eligible human contributors for `(tenantId, billingPeriod)` idempotently (`NIC-1553`).
 *
 * - Strictly excludes bots (`[bot]` case-insensitive, `type === "Bot"`, `botActor: true`, and
 *   known automation logins via `@lgtmoose/core`'s `isBotUser`).
 * - Deduplicates across PRs and repos in the same billing month, upgrading any login-only entry to
 *   `id:<githubUserId>` when a numeric GitHub user ID becomes available so a contributor is never
 *   double-counted.
 */
export async function recordActiveContributors<
  TQueryResult extends PgQueryResultHKT,
  TSchema extends Record<string, unknown>,
>(
  db: PgDatabase<TQueryResult, TSchema>,
  input: {
    tenantId?: string;
    at?: Date;
    contributors: readonly ActiveContributorInput[];
  },
): Promise<{ recorded: number; billingPeriod: string }> {
  const tenantId = input.tenantId ?? DEFAULT_TENANT_ID;
  assertTenantId(tenantId);
  const at = input.at ?? new Date();
  const billingPeriod = getBillingPeriodKey(at);

  // Filter out bots and deduplicate within the batch first.
  const human = new Map<
    string,
    {
      key: string;
      login: string;
      userId: number | null;
      repo: string;
      sourceKind: ContributorSourceKind;
    }
  >();
  const userIdByLogin = new Map<string, number>();

  const candidates = input.contributors.filter((entry) => !isBotUser(entry));
  for (const entry of candidates) {
    if (entry.userId !== undefined && Number.isSafeInteger(entry.userId) && entry.userId > 0) {
      const login = normalizeContributorLogin(entry.login);
      if (!userIdByLogin.has(login)) userIdByLogin.set(login, entry.userId);
    }
  }

  for (const entry of candidates) {
    const login = normalizeContributorLogin(entry.login);
    const resolvedId =
      entry.userId !== undefined && Number.isSafeInteger(entry.userId) && entry.userId > 0
        ? entry.userId
        : userIdByLogin.get(login);
    const key = contributorKeyFor(login, resolvedId);
    const repo = entry.repo.trim().toLowerCase();
    human.set(key, {
      key,
      login,
      userId: resolvedId ?? null,
      repo,
      sourceKind: entry.sourceKind,
    });
  }

  if (human.size === 0) return { recorded: 0, billingPeriod };

  const client = db as unknown as AnyPgDb;
  await withTenant(client as unknown as Database, tenantId, async (tx) => {
    const entries = [...human.values()];
    const logins = [...new Set(entries.map((entry) => entry.login))];
    const existingRows = await tx
      .select({
        contributorKey: activeContributors.contributorKey,
        githubLogin: activeContributors.githubLogin,
        githubUserId: activeContributors.githubUserId,
        firstSeenAt: activeContributors.firstSeenAt,
      })
      .from(activeContributors)
      .where(
        and(
          eq(activeContributors.tenantId, tenantId),
          eq(activeContributors.billingPeriod, billingPeriod),
          inArray(activeContributors.githubLogin, logins),
        ),
      );

    const existingIdKeyByLogin = new Map<string, string>();
    const legacyLoginRowByKey = new Map<string, { firstSeenAt: Date }>();
    for (const row of existingRows) {
      if (row.githubUserId !== null) {
        existingIdKeyByLogin.set(row.githubLogin, row.contributorKey);
      } else {
        legacyLoginRowByKey.set(row.contributorKey, { firstSeenAt: row.firstSeenAt });
      }
    }

    for (const entry of entries) {
      let targetKey = entry.key;
      let preservedFirstSeen = at;

      if (entry.userId !== null) {
        const legacyKey = `login:${entry.login}`;
        const legacy = legacyLoginRowByKey.get(legacyKey);
        if (legacy !== undefined) {
          preservedFirstSeen = legacy.firstSeenAt < at ? legacy.firstSeenAt : at;
          await tx
            .delete(activeContributors)
            .where(
              and(
                eq(activeContributors.tenantId, tenantId),
                eq(activeContributors.billingPeriod, billingPeriod),
                eq(activeContributors.contributorKey, legacyKey),
              ),
            );
        }
      } else {
        const matchedKey = existingIdKeyByLogin.get(entry.login);
        if (matchedKey !== undefined) {
          targetKey = matchedKey;
        }
      }

      await tx
        .insert(activeContributors)
        .values({
          tenantId,
          billingPeriod,
          contributorKey: targetKey,
          githubLogin: entry.login,
          githubUserId: entry.userId,
          lastRepo: entry.repo,
          sourceKind: entry.sourceKind,
          firstSeenAt: preservedFirstSeen,
          lastSeenAt: at,
        })
        .onConflictDoUpdate({
          target: [
            activeContributors.tenantId,
            activeContributors.billingPeriod,
            activeContributors.contributorKey,
          ],
          set: {
            githubLogin: entry.login,
            githubUserId: sql`coalesce(${activeContributors.githubUserId}, excluded.github_user_id)`,
            lastRepo: entry.repo,
            sourceKind: entry.sourceKind,
            firstSeenAt: sql`least(${activeContributors.firstSeenAt}, excluded.first_seen_at)`,
            lastSeenAt: sql`greatest(${activeContributors.lastSeenAt}, excluded.last_seen_at)`,
          },
        });
    }
  });

  return { recorded: human.size, billingPeriod };
}

/** Counts distinct human active contributors for `(tenantId, billingPeriod)`. */
export async function countActiveContributors<
  TQueryResult extends PgQueryResultHKT,
  TSchema extends Record<string, unknown>,
>(
  db: PgDatabase<TQueryResult, TSchema>,
  options: { billingPeriod?: string; at?: Date; tenantId?: string } = {},
): Promise<{ billingPeriod: string; count: number }> {
  const tenantId = options.tenantId ?? DEFAULT_TENANT_ID;
  assertTenantId(tenantId);
  const billingPeriod = options.billingPeriod ?? getBillingPeriodKey(options.at ?? new Date());
  const client = db as unknown as AnyPgDb;
  const total = await withTenant(client as unknown as Database, tenantId, async (tx) => {
    const [row] = await tx
      .select({ count: count() })
      .from(activeContributors)
      .where(
        and(
          eq(activeContributors.tenantId, tenantId),
          eq(activeContributors.billingPeriod, billingPeriod),
        ),
      );
    return Number(row?.count ?? 0);
  });
  return { billingPeriod, count: total };
}

/** Lists active human contributors for `(tenantId, billingPeriod)`, most recently active first. */
export async function listActiveContributors<
  TQueryResult extends PgQueryResultHKT,
  TSchema extends Record<string, unknown>,
>(
  db: PgDatabase<TQueryResult, TSchema>,
  options: { billingPeriod?: string; at?: Date; tenantId?: string; limit?: number } = {},
): Promise<{ billingPeriod: string; contributors: ActiveContributorRecord[] }> {
  const tenantId = options.tenantId ?? DEFAULT_TENANT_ID;
  assertTenantId(tenantId);
  const billingPeriod = options.billingPeriod ?? getBillingPeriodKey(options.at ?? new Date());
  const limit = options.limit ?? 500;
  const client = db as unknown as AnyPgDb;
  const rows = await withTenant(client as unknown as Database, tenantId, (tx) =>
    tx
      .select({
        billingPeriod: activeContributors.billingPeriod,
        contributorKey: activeContributors.contributorKey,
        githubLogin: activeContributors.githubLogin,
        githubUserId: activeContributors.githubUserId,
        lastRepo: activeContributors.lastRepo,
        sourceKind: activeContributors.sourceKind,
        firstSeenAt: activeContributors.firstSeenAt,
        lastSeenAt: activeContributors.lastSeenAt,
      })
      .from(activeContributors)
      .where(
        and(
          eq(activeContributors.tenantId, tenantId),
          eq(activeContributors.billingPeriod, billingPeriod),
        ),
      )
      .orderBy(desc(activeContributors.lastSeenAt), activeContributors.githubLogin)
      .limit(limit),
  );
  return { billingPeriod, contributors: rows };
}
