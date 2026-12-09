import { asc, eq, sql } from "drizzle-orm";
import { settings } from "./schema.js";
import type { Database } from "./usage.js";

/**
 * Runtime setting overrides (NIC-1408). Read once when a task starts, with one query; no cache.
 * A change is checked against every override at once and stored under a transaction-scoped
 * advisory lock, so two changes made together can't each pass against a merge without the other.
 */

/** One stored override. */
export interface StoredSetting {
  key: string;
  value: unknown;
  updatedBy: string;
  updatedAt: Date;
}

/** One lock for every change: they're rare. */
const LOCK_KEY = "lgtmoose:settings";

export function postgresSettings(db: Database) {
  return {
    /** Every override, by key. */
    async list(): Promise<StoredSetting[]> {
      return db.select().from(settings).orderBy(asc(settings.key));
    },
    /**
     * Sets (`value` given) or removes (`value` undefined) the override for `key`, if `check`,
     * given every override as it would be after the change, returns no refusal. Returns the
     * override before the change, or the refusal, and stores nothing then.
     */
    async change(
      key: string,
      value: unknown,
      login: string,
      check: (overrides: Record<string, unknown>) => string | undefined,
    ): Promise<{ refused: string } | { before: StoredSetting | undefined }> {
      return db.transaction(async (tx) => {
        await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${LOCK_KEY}, 0))`);
        const rows = await tx.select().from(settings);
        const overrides: Record<string, unknown> = Object.fromEntries(
          rows.filter((row) => row.key !== key).map((row) => [row.key, row.value]),
        );
        if (value !== undefined) overrides[key] = value;
        const refused = check(overrides);
        if (refused !== undefined) return { refused };
        if (value === undefined) {
          await tx.delete(settings).where(eq(settings.key, key));
        } else {
          await tx
            .insert(settings)
            .values({ key, value, updatedBy: login })
            .onConflictDoUpdate({
              target: settings.key,
              set: { value, updatedBy: login, updatedAt: new Date() },
            });
        }
        return { before: rows.find((row) => row.key === key) };
      });
    },
  };
}

export type PostgresSettings = ReturnType<typeof postgresSettings>;

/** Every override as `{ key: value }`, for `applyRuntimeSettings`. */
export async function readSettingOverrides(db: Database): Promise<Record<string, unknown>> {
  const rows = await postgresSettings(db).list();
  return Object.fromEntries(rows.map((row) => [row.key, row.value]));
}
