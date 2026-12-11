import { sql } from "drizzle-orm";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import type { Database } from "./usage.js";

/** Postgres transaction-local GUC holding the active tenant UUID for RLS (NIC-1570). */
export const TENANT_SETTING = "app.tenant_id";

const TENANT_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Active tenant-scoped Drizzle transactions, keyed by transaction object identity. */
const activeTenants = new WeakMap<object, string>();

/** Returns whether `value` is a canonical UUID string suitable for `tenant_id`. */
export function isTenantId(value: string): boolean {
  return typeof value === "string" && TENANT_ID_RE.test(value);
}

/** Validates `tenantId` as a canonical UUID, throwing a clear Error when invalid. */
export function assertTenantId(tenantId: string): void {
  if (!isTenantId(tenantId)) {
    throw new Error("Invalid tenant ID: expected a canonical UUID.");
  }
}

/**
 * Runs `fn` inside a transaction with `LOCAL app.tenant_id` set to `tenantId`.
 * Reuses an already-active tenant transaction for the same `tenantId` without creating a
 * savepoint, and rejects switching to a different tenant inside an active tenant transaction.
 */
export async function withTenant<
  T,
  TQueryResult extends PgQueryResultHKT = PgQueryResultHKT,
  TSchema extends Record<string, unknown> = Record<string, unknown>,
>(
  db: PgDatabase<TQueryResult, TSchema>,
  tenantId: string,
  fn: (tx: PgDatabase<TQueryResult, TSchema>) => Promise<T>,
): Promise<T>;
export async function withTenant<T>(
  db: Database,
  tenantId: string,
  fn: (tx: Database) => Promise<T>,
): Promise<T> {
  assertTenantId(tenantId);
  const key = db as unknown as object;
  const active = activeTenants.get(key);
  if (active !== undefined) {
    if (active.toLowerCase() !== tenantId.toLowerCase()) {
      throw new Error("Cannot switch tenant inside an active tenant transaction");
    }
    return fn(db);
  }
  return db.transaction(async (tx) => {
    await tx.execute(sql`select set_config(${TENANT_SETTING}, ${tenantId}, true)`);
    const txKey = tx as unknown as object;
    activeTenants.set(txKey, tenantId);
    try {
      return await fn(tx as unknown as Database);
    } finally {
      activeTenants.delete(txKey);
    }
  });
}
