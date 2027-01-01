import { and, asc, eq, sql } from "drizzle-orm";
import { DEFAULT_TENANT_ID, settingEvents, settings } from "./schema.js";
import { assertTenantId, withTenant } from "./tenant.js";
import type { Database } from "./usage.js";

/**
 * Runtime setting overrides (NIC-1408). Read once when a task starts, with one query; no cache.
 * A change is checked against every override at once and stored under a transaction-scoped
 * advisory lock, so two changes made together can't each pass against a merge without the other.
 * Each change is recorded in `setting_events` in the same transaction.
 */

/** Who changes a setting, and how they were signed in. */
export interface SettingChanger {
  login: string;
  source: "session" | "token";
}

/** One stored override. */
export interface StoredSetting {
  key: string;
  value: unknown;
  updatedBy: string;
  updatedAt: Date;
}

/** One lock for every change: they're rare. */
const LOCK_KEY = "lgtmoose:settings";

export function postgresSettings(db: Database, tenantId: string = DEFAULT_TENANT_ID) {
  assertTenantId(tenantId);
  const lockKey = `${LOCK_KEY}:${tenantId}`;
  return {
    /** Every override, by key. */
    async list(): Promise<StoredSetting[]> {
      return withTenant(db, tenantId, (tx) =>
        tx
          .select({
            key: settings.key,
            value: settings.value,
            updatedBy: settings.updatedBy,
            updatedAt: settings.updatedAt,
          })
          .from(settings)
          .where(eq(settings.tenantId, tenantId))
          .orderBy(asc(settings.key)),
      );
    },
    /**
     * Sets (`value` given) or removes (`value` undefined) the override for `key`, if `check`,
     * given every override as it would be after the change, whether `key` has one before it and that
     * one's value, returns no refusal, and records the change in `setting_events`. Returns the
     * override before the change, or the refusal, and stores nothing then. One change of a tenant
     * runs at a time, so nothing changes between `check` and the write.
     */
    async change(
      key: string,
      value: unknown,
      who: SettingChanger,
      check: (
        overrides: Record<string, unknown>,
        stored: boolean,
        before: unknown,
      ) => string | undefined,
    ): Promise<{ refused: string } | { before: StoredSetting | undefined }> {
      return withTenant(db, tenantId, async (tx) => {
        await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`);
        const rows = await tx
          .select({
            key: settings.key,
            value: settings.value,
            updatedBy: settings.updatedBy,
            updatedAt: settings.updatedAt,
          })
          .from(settings)
          .where(eq(settings.tenantId, tenantId));
        const overrides: Record<string, unknown> = Object.fromEntries(
          rows.filter((row) => row.key !== key).map((row) => [row.key, row.value]),
        );
        if (value !== undefined) overrides[key] = value;
        const before = rows.find((row) => row.key === key);
        const refused = check(overrides, before !== undefined, before?.value);
        if (refused !== undefined) return { refused };
        const login = who.login;
        if (value === undefined) {
          await tx
            .delete(settings)
            .where(and(eq(settings.tenantId, tenantId), eq(settings.key, key)));
        } else {
          await tx
            .insert(settings)
            .values({ tenantId, key, value, updatedBy: login })
            .onConflictDoUpdate({
              target: [settings.tenantId, settings.key],
              set: { value, updatedBy: login, updatedAt: new Date() },
            });
        }
        await tx.insert(settingEvents).values({
          tenantId,
          key,
          oldValue: before?.value ?? null,
          newValue: value ?? null,
          changedBy: login,
          source: who.source,
        });
        return { before };
      });
    },
  };
}

export type PostgresSettings = ReturnType<typeof postgresSettings>;

/** Every override as `{ key: value }`, for `applyRuntimeSettings`. */
export async function readSettingOverrides(
  db: Database,
  tenantId: string = DEFAULT_TENANT_ID,
): Promise<Record<string, unknown>> {
  const rows = await postgresSettings(db, tenantId).list();
  return Object.fromEntries(rows.map((row) => [row.key, row.value]));
}
