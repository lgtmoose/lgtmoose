import { and, asc, desc, eq, inArray, isNotNull, isNull, ne, or, sql, type SQL } from "drizzle-orm";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import { pullRequestDispatches, pullRequests, tenantRepositories, tenants } from "./schema.js";
import { carryOverRename } from "./rename.js";
import { withTenant } from "./tenant.js";
import type { Database } from "./usage.js";

/** Any Drizzle Postgres database (`node-postgres` or `PGlite`), with or without schema types. */
type AnyPgDb = PgDatabase<PgQueryResultHKT, Record<string, unknown>>;

export interface InstallationRepositoryInput {
  id?: number;
  fullName: string;
  private?: boolean;
}

export type TenantRow = typeof tenants.$inferSelect;
export type TenantPlan = TenantRow["plan"];
export type TenantStatus = TenantRow["status"];
export type TenantRepositoryRow = typeof tenantRepositories.$inferSelect;

export interface UpsertTenantInstallationInput {
  githubInstallationId: number;
  githubAccountId?: number;
  login: string;
  accountType: string;
  initialStatus?: "trial" | "pending";
  plan?: TenantPlan;
  repositories?: readonly InstallationRepositoryInput[];
}

export interface UpdateTenantLifecycleInput {
  githubInstallationId: number;
  action: "deleted" | "suspend" | "unsuspend";
  restoreStatus?: "active" | "trial";
}

export interface SyncInstallationRepositoriesInput {
  githubInstallationId: number;
  added?: readonly InstallationRepositoryInput[];
  removed?: readonly (string | InstallationRepositoryInput)[];
}

export interface SyncInstallationRepositoriesResult {
  tenant: TenantRow;
  added: number;
  removed: number;
}

function assertPositiveInstallationId(id: number): void {
  if (!Number.isSafeInteger(id) || id <= 0) {
    throw new Error(`Invalid githubInstallationId: ${id}`);
  }
}

function normalizeRepo(name: string): string {
  return name.trim().toLowerCase();
}

function dedupeAddedRepos(
  repos: readonly InstallationRepositoryInput[],
): { repo: string; githubRepoId: number | null; private: boolean }[] {
  const byRepo = new Map<string, { repo: string; githubRepoId: number | null; private: boolean }>();
  for (const entry of repos) {
    const repo = normalizeRepo(entry.fullName);
    if (repo === "") continue;
    byRepo.set(repo, {
      repo,
      githubRepoId: entry.id ?? null,
      private: entry.private === true,
    });
  }
  return [...byRepo.values()];
}

async function syncRepositoriesInTx(
  tx: Database,
  tenantId: string,
  added: readonly InstallationRepositoryInput[],
  removed: readonly (string | InstallationRepositoryInput)[],
  at: Date,
): Promise<{ added: number; removed: number }> {
  let toAdd = dedupeAddedRepos(added);
  const removedNames = new Set<string>();
  const removedIds = new Set<number>();
  for (const entry of removed) {
    if (typeof entry === "string") {
      const repo = normalizeRepo(entry);
      if (repo !== "") removedNames.add(repo);
    } else {
      const repo = normalizeRepo(entry.fullName);
      if (repo !== "") removedNames.add(repo);
      if (entry.id !== undefined && Number.isSafeInteger(entry.id) && entry.id > 0) {
        removedIds.add(entry.id);
      }
    }
  }
  if (toAdd.length === 0 && removedNames.size === 0 && removedIds.size === 0) {
    return { added: 0, removed: 0 };
  }

  return withTenant(tx, tenantId, async (tenantTx) => {
    let removedCount = 0;
    const names = [...removedNames];
    const ids = [...removedIds];
    let match: SQL | undefined;
    if (names.length > 0 && ids.length > 0) {
      match = or(
        inArray(tenantRepositories.repo, names),
        inArray(tenantRepositories.githubRepoId, ids),
      );
    } else if (names.length > 0) {
      match = inArray(tenantRepositories.repo, names);
    } else if (ids.length > 0) {
      match = inArray(tenantRepositories.githubRepoId, ids);
    }
    if (match !== undefined) {
      const deleted = await tenantTx
        .delete(tenantRepositories)
        .where(and(eq(tenantRepositories.tenantId, tenantId), match))
        .returning({ repo: tenantRepositories.repo });
      removedCount = deleted.length;
    }

    // One listed already under another name was renamed. Its row stays as it is, off if it was
    // turned off, until a pull request's webhook moves it (`followRename`).
    const addedIds = toAdd.flatMap(({ githubRepoId }) => githubRepoId ?? []);
    if (addedIds.length > 0) {
      const listed = await tenantTx
        .select({ repo: tenantRepositories.repo, githubRepoId: tenantRepositories.githubRepoId })
        .from(tenantRepositories)
        .where(
          and(
            eq(tenantRepositories.tenantId, tenantId),
            inArray(tenantRepositories.githubRepoId, addedIds),
          ),
        );
      toAdd = toAdd.filter(
        (entry) =>
          entry.githubRepoId === null ||
          !listed.some((row) => row.githubRepoId === entry.githubRepoId && row.repo !== entry.repo),
      );
    }

    if (toAdd.length > 0) {
      await tenantTx
        .insert(tenantRepositories)
        .values(
          toAdd.map((row) => ({
            tenantId,
            repo: row.repo,
            githubRepoId: row.githubRepoId,
            private: row.private,
            enabled: true,
            updatedAt: at,
          })),
        )
        .onConflictDoUpdate({
          target: [tenantRepositories.tenantId, tenantRepositories.repo],
          set: {
            githubRepoId: sql`coalesce(excluded.github_repo_id, ${tenantRepositories.githubRepoId})`,
            private: sql`excluded.private`,
            updatedAt: at,
          },
        });
    }

    return { added: toAdd.length, removed: removedCount };
  });
}

function nextLifecycleStatus(
  existing: Pick<TenantRow, "status" | "plan">,
  action: UpdateTenantLifecycleInput["action"],
  restoreStatus?: "active" | "trial",
): TenantStatus {
  if (existing.status === "deleted") return "deleted";
  if (action === "deleted") return "deleted";
  if (action === "suspend") return "suspended";
  if (existing.status !== "suspended") return existing.status;
  if (restoreStatus !== undefined) return restoreStatus;
  return existing.plan === "trial" ? "trial" : "active";
}

/**
 * Provisions or refreshes a tenant from an `installation.created` webhook (NIC-1548).
 * Idempotent on `githubInstallationId`: existing status and plan are preserved on redelivery so a
 * retried `created` webhook never downgrades an active/paid tenant or resurrects a deleted one.
 */
export async function upsertTenantFromInstallation<
  TQueryResult extends PgQueryResultHKT,
  TSchema extends Record<string, unknown>,
>(
  db: PgDatabase<TQueryResult, TSchema>,
  input: UpsertTenantInstallationInput,
  now: () => Date = () => new Date(),
): Promise<TenantRow> {
  assertPositiveInstallationId(input.githubInstallationId);
  const client = db as unknown as AnyPgDb;
  const at = now();
  return client.transaction(async (tx) => {
    const [tenant] = await tx
      .insert(tenants)
      .values({
        githubInstallationId: input.githubInstallationId,
        githubAccountId: input.githubAccountId ?? null,
        login: input.login,
        accountType: input.accountType,
        plan: input.plan ?? "trial",
        status: input.initialStatus ?? "trial",
      })
      .onConflictDoUpdate({
        target: tenants.githubInstallationId,
        targetWhere: sql`${tenants.githubInstallationId} is not null`,
        set: {
          // The dashboard matches a tenant by it: an event without one never clears it.
          ...(input.githubAccountId === undefined
            ? {}
            : { githubAccountId: input.githubAccountId }),
          login: input.login,
          accountType: input.accountType,
          updatedAt: at,
        },
      })
      .returning();
    if (tenant === undefined) {
      throw new Error("Failed to upsert tenant from installation.");
    }
    if (tenant.status !== "deleted" && (input.repositories?.length ?? 0) > 0) {
      await syncRepositoriesInTx(
        tx as unknown as Database,
        tenant.id,
        input.repositories ?? [],
        [],
        at,
      );
    }
    return tenant;
  });
}

/**
 * Applies `installation` lifecycle transitions (`deleted`, `suspend`, `unsuspend`).
 * Never resurrects a `deleted` tenant; returns `undefined` if no tenant matches the installation ID.
 */
export async function updateTenantLifecycleStatus<
  TQueryResult extends PgQueryResultHKT,
  TSchema extends Record<string, unknown>,
>(
  db: PgDatabase<TQueryResult, TSchema>,
  input: UpdateTenantLifecycleInput,
  now: () => Date = () => new Date(),
): Promise<TenantRow | undefined> {
  assertPositiveInstallationId(input.githubInstallationId);
  const client = db as unknown as AnyPgDb;
  return client.transaction(async (tx) => {
    const [existing] = await tx
      .select()
      .from(tenants)
      .where(eq(tenants.githubInstallationId, input.githubInstallationId))
      .for("update");
    if (existing === undefined) return undefined;
    const nextStatus = nextLifecycleStatus(existing, input.action, input.restoreStatus);
    if (nextStatus === existing.status) return existing;
    const [updated] = await tx
      .update(tenants)
      .set({ status: nextStatus, updatedAt: now() })
      .where(eq(tenants.id, existing.id))
      .returning();
    return updated ?? existing;
  });
}

/**
 * Syncs `tenant_repositories` from `installation_repositories` (`added` / `removed`) inside
 * `withTenant(db, tenant.id, ...)` with case-insensitive `owner/name` normalization.
 * Returns `undefined` when no tenant matches the installation ID, and skips mutations for `deleted`
 * tenants.
 */
export async function syncInstallationRepositories<
  TQueryResult extends PgQueryResultHKT,
  TSchema extends Record<string, unknown>,
>(
  db: PgDatabase<TQueryResult, TSchema>,
  input: SyncInstallationRepositoriesInput,
  now: () => Date = () => new Date(),
): Promise<SyncInstallationRepositoriesResult | undefined> {
  assertPositiveInstallationId(input.githubInstallationId);
  const client = db as unknown as AnyPgDb;
  const at = now();
  return client.transaction(async (tx) => {
    const [tenant] = await tx
      .select()
      .from(tenants)
      .where(eq(tenants.githubInstallationId, input.githubInstallationId))
      .for("update");
    if (tenant === undefined) return undefined;
    if (tenant.status === "deleted") {
      return { tenant, added: 0, removed: 0 };
    }
    const counts = await syncRepositoriesInTx(
      tx as unknown as Database,
      tenant.id,
      input.added ?? [],
      input.removed ?? [],
      at,
    );
    return { tenant, ...counts };
  });
}

/** Looks up a tenant row by GitHub App installation ID. */
export async function findTenantByInstallationId<
  TQueryResult extends PgQueryResultHKT,
  TSchema extends Record<string, unknown>,
>(
  db: PgDatabase<TQueryResult, TSchema>,
  githubInstallationId: number,
): Promise<TenantRow | undefined> {
  assertPositiveInstallationId(githubInstallationId);
  const client = db as unknown as AnyPgDb;
  const [row] = await client
    .select()
    .from(tenants)
    .where(eq(tenants.githubInstallationId, githubInstallationId))
    .limit(1);
  return row;
}

/** Looks up a tenant row by tenant UUID. Returns undefined when missing or unreadable by caller role. */
export async function findTenantById<
  TQueryResult extends PgQueryResultHKT,
  TSchema extends Record<string, unknown>,
>(db: PgDatabase<TQueryResult, TSchema>, tenantId: string): Promise<TenantRow | undefined> {
  const client = db as unknown as AnyPgDb;
  try {
    const [row] = await client.select().from(tenants).where(eq(tenants.id, tenantId)).limit(1);
    return row;
  } catch (error) {
    const err = error as { code?: string; cause?: { code?: string } };
    if ((err.code ?? err.cause?.code) === "42501") return undefined;
    throw error;
  }
}

/** Lists a tenant's repositories inside `withTenant(db, tenantId, ...)`, sorted by `repo`. */
export async function listTenantRepositories<
  TQueryResult extends PgQueryResultHKT,
  TSchema extends Record<string, unknown>,
>(db: PgDatabase<TQueryResult, TSchema>, tenantId: string): Promise<TenantRepositoryRow[]> {
  return withTenant(db as unknown as Database, tenantId, (tx) =>
    tx
      .select()
      .from(tenantRepositories)
      .where(eq(tenantRepositories.tenantId, tenantId))
      .orderBy(tenantRepositories.repo),
  );
}

/**
 * Updates `enabled` flags on existing `tenant_repositories` rows inside `withTenant(db, tenantId)`.
 * Never touches repositories that do not belong to `tenantId`. Returns the updated repository list.
 */
export async function setTenantRepositoriesEnabled<
  TQueryResult extends PgQueryResultHKT,
  TSchema extends Record<string, unknown>,
>(
  db: PgDatabase<TQueryResult, TSchema>,
  tenantId: string,
  updates: readonly { repo: string; enabled: boolean }[],
  now: Date = new Date(),
): Promise<TenantRepositoryRow[]> {
  return withTenant(db as unknown as Database, tenantId, async (tx) => {
    for (const update of updates) {
      const normalized = normalizeRepo(update.repo);
      if (normalized === "") continue;
      await tx
        .update(tenantRepositories)
        .set({ enabled: update.enabled, updatedAt: now })
        .where(
          and(eq(tenantRepositories.tenantId, tenantId), eq(tenantRepositories.repo, normalized)),
        );
    }
    return tx
      .select()
      .from(tenantRepositories)
      .where(eq(tenantRepositories.tenantId, tenantId))
      .orderBy(tenantRepositories.repo);
  });
}

export interface TenantOpenPullRequest {
  repo: string;
  prNumber: number;
  headSha: string;
  author: string;
  updatedAt: Date;
}

/**
 * Lists open (unclosed, reviewable) pull requests already tracked in `pull_requests` for
 * `tenantId` across `repos`, newest first.
 */
export async function listTenantOpenPullRequests<
  TQueryResult extends PgQueryResultHKT,
  TSchema extends Record<string, unknown>,
>(
  db: PgDatabase<TQueryResult, TSchema>,
  tenantId: string,
  repos: readonly string[],
  limit = 20,
): Promise<TenantOpenPullRequest[]> {
  const normalized = [...new Set(repos.map(normalizeRepo).filter(Boolean))];
  if (normalized.length === 0) return [];
  const cap = Math.max(1, Math.min(100, limit));
  try {
    return await withTenant(db as unknown as Database, tenantId, async (tx) => {
      const rows = await tx
        .select({
          repo: pullRequests.repo,
          prNumber: pullRequests.number,
          headSha: pullRequests.headSha,
          author: pullRequests.author,
          updatedAt: pullRequests.updatedAt,
        })
        .from(pullRequests)
        .leftJoin(
          pullRequestDispatches,
          and(
            eq(pullRequestDispatches.tenantId, tenantId),
            sql`lower(${pullRequestDispatches.repo}) = lower(${pullRequests.repo})`,
            eq(pullRequestDispatches.number, pullRequests.number),
          ),
        )
        .where(
          and(
            eq(pullRequests.tenantId, tenantId),
            inArray(sql`lower(${pullRequests.repo})`, normalized),
            eq(pullRequests.outOfReview, false),
            isNull(pullRequestDispatches.closedAt),
          ),
        )
        .orderBy(desc(pullRequests.updatedAt))
        .limit(cap);
      return rows.map((row) => ({
        repo: row.repo.toLowerCase(),
        prNumber: row.prNumber,
        headSha: row.headSha,
        author: row.author,
        updatedAt: row.updatedAt,
      }));
    });
  } catch (error) {
    // Self-hosted dashboard role has no SELECT on `pull_request_dispatches`: query `pull_requests` directly.
    const err = error as { code?: string; cause?: { code?: string } };
    if ((err.code ?? err.cause?.code) !== "42501") throw error;
    return withTenant(db as unknown as Database, tenantId, async (tx) => {
      const rows = await tx
        .select({
          repo: pullRequests.repo,
          prNumber: pullRequests.number,
          headSha: pullRequests.headSha,
          author: pullRequests.author,
          updatedAt: pullRequests.updatedAt,
        })
        .from(pullRequests)
        .where(
          and(
            eq(pullRequests.tenantId, tenantId),
            inArray(sql`lower(${pullRequests.repo})`, normalized),
            eq(pullRequests.outOfReview, false),
          ),
        )
        .orderBy(desc(pullRequests.updatedAt))
        .limit(cap);
      return rows.map((row) => ({
        repo: row.repo.toLowerCase(),
        prNumber: row.prNumber,
        headSha: row.headSha,
        author: row.author,
        updatedAt: row.updatedAt,
      }));
    });
  }
}

/** Tenant statuses allowed to run reviews, commands, and scheduled reconciliation. */
export const ACTIVE_TENANT_STATUSES = [
  "trial",
  "active",
] as const satisfies readonly TenantStatus[];

/** Returns true when a tenant's status permits reviews and commands. */
export function isTenantActive(status: TenantStatus): boolean {
  return status === "trial" || status === "active";
}

export type TenantGateDecision =
  | {
      allowed: true;
      tenantId: string;
      status: TenantStatus;
      /** The name the repository is stored under, when the delivery's is another. */
      repo?: string;
      /** GitHub's ID of the repository, when its row has one. */
      githubRepoId?: number;
    }
  | {
      allowed: false;
      reason:
        | "unknown_installation"
        | "inactive_tenant"
        /** Turned off by a person. */
        | "repository_disabled"
        /** No row has its name or its ID. */
        | "repository_not_listed";
      tenantId?: string;
      status?: TenantStatus;
    };

/** The repository a delivery is about, as `resolveTenantForInstallation` looks it up. */
export interface GatedRepository {
  repo: string;
  /** GitHub's ID, which a rename keeps. */
  githubRepoId?: number;
  /** When GitHub says the event happened. Without it, a rename isn't followed yet. */
  eventAt?: Date;
}

/**
 * The tenant's rows for a repository: those with its ID, and one with its name and no ID. With no
 * row for the ID (or no ID), the row with its name. `current` has the delivery's name, `earlier`
 * the names before, newest first.
 */
async function repositoryRows(
  tx: Database,
  tenantId: string,
  { repo, githubRepoId }: GatedRepository,
  lock = false,
): Promise<{
  current: TenantRepositoryRow | undefined;
  earlier: TenantRepositoryRow[];
  /** Another repository's row has the delivery's name. */
  nameTaken: boolean;
}> {
  const named = eq(tenantRepositories.repo, normalizeRepo(repo));
  const query = tx
    .select()
    .from(tenantRepositories)
    .where(
      and(
        eq(tenantRepositories.tenantId, tenantId),
        githubRepoId === undefined
          ? named
          : or(named, eq(tenantRepositories.githubRepoId, githubRepoId)),
      ),
    )
    .orderBy(desc(tenantRepositories.updatedAt));
  const rows = await (lock ? query.for("update") : query);
  const withName = rows.find((row) => row.repo === normalizeRepo(repo));
  const earlier = rows.filter((row) => row !== withName);
  const nameTaken =
    earlier.length > 0 &&
    withName !== undefined &&
    withName.githubRepoId !== null &&
    withName.githubRepoId !== githubRepoId;
  return { current: nameTaken ? undefined : withName, earlier, nameTaken };
}

/** A rename the gate followed. `carriedOver`: whether its pull requests' history moved with it. */
export interface RepositoryRenamed {
  tenantId: string;
  from: string;
  to: string;
  carriedOver: boolean;
}

interface Followed {
  enabled: boolean;
  repo?: string;
  githubRepoId?: number;
  renamed?: RepositoryRenamed[];
}

/**
 * Whether a repository is on, and the name it's stored under. The first event after a rename moves
 * its row to the new name, on only if every row it had was. An event from before the row last
 * changed doesn't move it back, nor does one that takes another repository's name: those are
 * handled under the stored name. What's stored under the old name moves too (`carryOverRename`).
 */
async function followRename(
  tx: Database,
  tenantId: string,
  repository: GatedRepository,
): Promise<Followed | undefined> {
  let rows = await repositoryRows(tx, tenantId, repository);
  const { eventAt } = repository;
  const movable = () =>
    eventAt !== undefined &&
    !rows.nameTaken &&
    rows.earlier.length > 0 &&
    rows.earlier.every((row) => row.updatedAt < eventAt);
  // Another delivery may be moving it: read again once it has.
  if (movable()) rows = await repositoryRows(tx, tenantId, repository, true);
  const { current, earlier } = rows;
  const [row] = current === undefined ? earlier : [current];
  if (row === undefined) return undefined;
  const enabled = [...(current === undefined ? [] : [current]), ...earlier].every(
    (entry) => entry.enabled,
  );
  const id = row.githubRepoId === null ? {} : { githubRepoId: row.githubRepoId };
  if (!movable()) return { enabled, ...id, ...(current === undefined ? { repo: row.repo } : {}) };
  const repo = normalizeRepo(repository.repo);
  const own = and(
    eq(tenantRepositories.tenantId, tenantId),
    eq(tenantRepositories.githubRepoId, repository.githubRepoId ?? 0),
  );
  await tx.delete(tenantRepositories).where(and(own, ne(tenantRepositories.repo, row.repo)));
  await tx
    .update(tenantRepositories)
    .set({
      repo,
      enabled,
      githubRepoId: repository.githubRepoId ?? null,
      ...(eventAt === undefined ? {} : { updatedAt: eventAt }),
    })
    .where(and(eq(tenantRepositories.tenantId, tenantId), eq(tenantRepositories.repo, row.repo)));
  const renamed: RepositoryRenamed[] = [];
  for (const { repo: from } of earlier) {
    const to = repository.repo.trim();
    const carriedOver = await carryOverRename(tx, tenantId, from, to);
    renamed.push({ tenantId, from, to, carriedOver });
  }
  return { enabled, ...id, renamed };
}

/**
 * Resolves a GitHub App installation ID to its tenant and checks active-tenant + repository
 * enablement gates (`NIC-1561`). When `repo` is provided and `tenant_repositories` has synced
 * rows for the tenant, `repo` must match (case-insensitively) an enabled row, by GitHub's ID when
 * the repository was renamed (`followRename`). The ID counts only among the tenant's own rows.
 */
export async function resolveTenantForInstallation<
  TQueryResult extends PgQueryResultHKT,
  TSchema extends Record<string, unknown>,
>(
  db: PgDatabase<TQueryResult, TSchema>,
  input: {
    githubInstallationId: number;
    /** Told of each rename it followed, once that's stored. */
    onRenamed?: (renamed: RepositoryRenamed) => void;
  } & Partial<GatedRepository>,
): Promise<TenantGateDecision> {
  const tenant = await findTenantByInstallationId(db, input.githubInstallationId);
  if (tenant === undefined) {
    return { allowed: false, reason: "unknown_installation" };
  }
  if (!isTenantActive(tenant.status)) {
    return {
      allowed: false,
      reason: "inactive_tenant",
      tenantId: tenant.id,
      status: tenant.status,
    };
  }
  const { repo } = input;
  if (repo !== undefined) {
    const found = await withTenant<Followed | undefined>(
      db as unknown as Database,
      tenant.id,
      async (tx) => {
        const [anyRepo] = await tx
          .select({ repo: tenantRepositories.repo })
          .from(tenantRepositories)
          .where(eq(tenantRepositories.tenantId, tenant.id))
          .limit(1);
        if (anyRepo === undefined) return { enabled: true };
        return followRename(tx, tenant.id, { ...input, repo });
      },
    );
    for (const renamed of found?.renamed ?? []) input.onRenamed?.(renamed);
    if (found?.enabled !== true) {
      return {
        allowed: false,
        reason: found === undefined ? "repository_not_listed" : "repository_disabled",
        tenantId: tenant.id,
        status: tenant.status,
      };
    }
    return {
      allowed: true,
      tenantId: tenant.id,
      status: tenant.status,
      ...(found.repo === undefined ? {} : { repo: found.repo }),
      ...(found.githubRepoId === undefined ? {} : { githubRepoId: found.githubRepoId }),
    };
  }
  return { allowed: true, tenantId: tenant.id, status: tenant.status };
}

export interface ActiveInstallationTenant {
  tenantId: string;
  githubInstallationId: number;
  /** Null when no installation event gave one (`upsertTenantFromInstallation`). */
  githubAccountId: number | null;
  login: string;
  status: TenantStatus;
  plan: TenantPlan;
}

/** Lists all active (`trial` or `active`) Cloud tenants with a GitHub App installation ID, oldest first. */
export async function listActiveInstallationTenants<
  TQueryResult extends PgQueryResultHKT,
  TSchema extends Record<string, unknown>,
>(db: PgDatabase<TQueryResult, TSchema>): Promise<ActiveInstallationTenant[]> {
  const client = db as unknown as AnyPgDb;
  const rows = await client
    .select({
      tenantId: tenants.id,
      githubInstallationId: tenants.githubInstallationId,
      githubAccountId: tenants.githubAccountId,
      login: tenants.login,
      status: tenants.status,
      plan: tenants.plan,
    })
    .from(tenants)
    .where(
      and(
        isNotNull(tenants.githubInstallationId),
        inArray(tenants.status, [...ACTIVE_TENANT_STATUSES]),
      ),
    )
    .orderBy(asc(tenants.createdAt));
  return rows.flatMap((row) =>
    row.githubInstallationId === null
      ? []
      : [
          {
            tenantId: row.tenantId,
            githubInstallationId: row.githubInstallationId,
            githubAccountId: row.githubAccountId,
            login: row.login,
            status: row.status,
            plan: row.plan,
          },
        ],
  );
}

/** Per-tenant daily, monthly, per-repo, and overage budget caps (`NIC-1552`, `NIC-1566`). */
export interface TenantBudgetCaps {
  dailyUsd?: number | undefined;
  monthlyUsd?: number | undefined;
  perRepoMonthlyUsd?: number | undefined;
  overageEnabled?: boolean | undefined;
  overageCapUsd?: number | undefined;
  dailyReviewUnits?: number | undefined;
  monthlyReviewUnits?: number | undefined;
}

/** Default per-tenant daily/monthly caps per plan. `self_hosted` & `enterprise` default uncapped. */
export const DEFAULT_TENANT_PLAN_BUDGETS: Readonly<Record<TenantPlan, TenantBudgetCaps>> = {
  trial: { dailyUsd: 5, monthlyUsd: 25 },
  open_source: { dailyUsd: 5, monthlyUsd: 50 },
  pro: { dailyUsd: 25, monthlyUsd: 150 },
  business: { dailyUsd: 100, monthlyUsd: 600 },
  enterprise: {},
  self_hosted: {},
};

function validNonNegative(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function minDefined(a: number | undefined, b: number | undefined): number | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  return Math.min(a, b);
}

/** What bounds a tenant's budgets from outside its plan and `limits`. */
export interface TenantBudgetBounds {
  dailyUsd?: number | undefined;
  /** Lowers the tenant's monthly budget. A tenant with none stays without one. */
  monthlyUsd?: number | undefined;
  /** A monthly cap the tenant set for itself: its budget when it has no other, or a lower one. */
  ownMonthlyUsd?: number | undefined;
}

/**
 * Resolves effective per-tenant daily & monthly budgets from plan defaults, `tenants.limits`
 * overrides, and optional deployment-wide budget bounds.
 */
export function resolveTenantBudgets(input: {
  plan: TenantPlan;
  limits?: Readonly<Record<string, unknown>>;
  deployBudgets?: TenantBudgetBounds;
}): TenantBudgetCaps {
  const base = DEFAULT_TENANT_PLAN_BUDGETS[input.plan];
  const limits = input.limits ?? {};
  const tenantDaily = validNonNegative(limits.dailyUsd) ?? base.dailyUsd;
  const tenantMonthly = minDefined(
    validNonNegative(limits.monthlyUsd) ?? base.monthlyUsd,
    validNonNegative(input.deployBudgets?.ownMonthlyUsd),
  );
  const dailyUsd =
    tenantDaily === undefined
      ? undefined
      : minDefined(tenantDaily, validNonNegative(input.deployBudgets?.dailyUsd));
  const monthlyUsd =
    tenantMonthly === undefined
      ? undefined
      : minDefined(tenantMonthly, validNonNegative(input.deployBudgets?.monthlyUsd));
  const perRepoMonthlyUsd = validNonNegative(limits.perRepoMonthlyUsd) ?? base.perRepoMonthlyUsd;
  const overageEnabled =
    typeof limits.overageEnabled === "boolean" ? limits.overageEnabled : undefined;
  const overageCapUsd = validNonNegative(limits.overageCapUsd) ?? base.overageCapUsd;
  const dailyReviewUnits = validNonNegative(limits.dailyReviewUnits) ?? base.dailyReviewUnits;
  const monthlyReviewUnits = validNonNegative(limits.monthlyReviewUnits) ?? base.monthlyReviewUnits;
  return {
    ...(dailyUsd === undefined ? {} : { dailyUsd }),
    ...(monthlyUsd === undefined ? {} : { monthlyUsd }),
    ...(perRepoMonthlyUsd === undefined ? {} : { perRepoMonthlyUsd }),
    ...(overageEnabled === undefined ? {} : { overageEnabled }),
    ...(overageCapUsd === undefined ? {} : { overageCapUsd }),
    ...(dailyReviewUnits === undefined ? {} : { dailyReviewUnits }),
    ...(monthlyReviewUnits === undefined ? {} : { monthlyReviewUnits }),
  };
}

export interface TenantBudgetConfig extends TenantBudgetCaps {
  tenantId: string;
  plan: TenantPlan;
}

/**
 * Reads a tenant's plan and custom `limits` to compute its effective daily & monthly budgets.
 * When `tenantId` does not exist (or the caller role lacks `SELECT` on `tenants` in self-hosted
 * dashboard mode), falls back safely to `self_hosted` + `deployBudgets`.
 */
export async function getTenantBudgetConfig<
  TQueryResult extends PgQueryResultHKT,
  TSchema extends Record<string, unknown>,
>(
  db: PgDatabase<TQueryResult, TSchema>,
  tenantId: string,
  deployBudgets?: TenantBudgetBounds,
): Promise<TenantBudgetConfig> {
  const client = db as unknown as AnyPgDb;
  let plan: TenantPlan = "self_hosted";
  let limits: Record<string, unknown> = {};
  try {
    const [row] = await client
      .select({ plan: tenants.plan, limits: tenants.limits })
      .from(tenants)
      .where(eq(tenants.id, tenantId))
      .limit(1);
    if (row !== undefined) {
      plan = row.plan;
      limits = row.limits;
    }
  } catch (error) {
    // Self-hosted `lgtmoose_dashboard` role has no SELECT grant on `tenants` (NIC-1056); Drizzle wraps pg errors in `.cause`.
    const err = error as { code?: string; cause?: { code?: string } };
    if ((err.code ?? err.cause?.code) !== "42501") throw error;
  }
  return {
    tenantId,
    plan,
    ...resolveTenantBudgets({
      plan,
      limits,
      ...(deployBudgets === undefined ? {} : { deployBudgets }),
    }),
  };
}
