import { randomBytes } from "node:crypto";
import { link, readFile, rm, writeFile } from "node:fs/promises";
import {
  DASHBOARD_REPORT_VIEW,
  DASHBOARD_VERIFY_PLAN_VIEW,
  DEFAULT_TENANT_ID,
  TENANT_SETTING,
  assertTenantId,
  postgresSettings,
  withTenant,
} from "@lgtmoose/db";
import { drizzleLearningStore } from "@lgtmoose/learnings";
import { sql } from "drizzle-orm";
import { drizzleBootstrapStore } from "../bootstrap-store.js";
import { drizzleContributorStore } from "../dashboard-contributors.js";
import { drizzleDashboardStore } from "../dashboard-store.js";
import { drizzleWaitingStore } from "../dashboard-waiting.js";
import type { Db } from "../database.js";
import { readSecretFile, secretFile } from "./secrets.js";

/** The compose dashboard's settings (NIC-1056), apart from its entrypoint so they're tested. */

/** The signing key's file in the dashboard's secrets directory, generated on first start. */
export const SIGNING_KEY_SECRET = "lgtmoose/dashboard-signing-key";

/** An https origin with no path: what the browser sends as `Origin`. */
export function parseOrigin(value: string): string {
  const origin = value.trim().replace(/\/+$/, "");
  if (!/^https:\/\/[a-z0-9.-]+(:[0-9]{1,5})?$/i.test(origin)) {
    throw new Error(
      "DASHBOARD_ORIGIN must be an https origin, such as https://lgtmoose.example.com.",
    );
  }
  return origin.toLowerCase();
}

/** What `link` fails with where the filesystem has no hard links. */
const NO_HARD_LINKS = new Set(["EPERM", "ENOTSUP", "EOPNOTSUPP", "ENOSYS", "EXDEV"]);

/**
 * The signing key: read from the secrets directory, or generated and stored there once. Two
 * starts at once keep one key between them: each writes its key to a file of its own, then links
 * it into place, which only one link does. A link creates the file with its whole content, so the
 * other start never reads a key that is still being written (an exclusive create, then a write,
 * would let it read an empty file). On a filesystem without hard links, it falls back to that
 * exclusive create.
 */
export async function signingKey(dir: string): Promise<Buffer> {
  const file = secretFile(dir, SIGNING_KEY_SECRET);
  let value = await readSecretFile(dir, SIGNING_KEY_SECRET);
  if (value === undefined) {
    const key = randomBytes(48).toString("base64url");
    const draft = `${file}.${randomBytes(8).toString("hex")}.tmp`;
    try {
      await writeFile(draft, key, { mode: 0o600, flag: "wx" });
      try {
        await link(draft, file);
      } catch (error) {
        if (!NO_HARD_LINKS.has((error as NodeJS.ErrnoException).code ?? "")) throw error;
        await writeFile(file, key, { mode: 0o600, flag: "wx" });
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    } finally {
      await rm(draft, { force: true });
    }
    value = (await readFile(file, "utf8")).trim();
  }
  if (value.length < 32) throw new Error("The dashboard signing key is too short.");
  return Buffer.from(value, "utf8");
}

interface PoolClientLike {
  query(text: string, values?: unknown[]): Promise<{ rows: { body: Buffer }[] }>;
  release(destroy?: boolean): void;
}
type ReportPool = {
  query(text: string): Promise<{ rows: { body: Buffer }[] }>;
  connect?: () => Promise<PoolClientLike>;
};
type PlanPool = {
  query(text: string, values: unknown[]): Promise<{ rows: { body: Buffer }[] }>;
  connect?: () => Promise<PoolClientLike>;
};

async function queryPoolWithTenant(
  pool: ReportPool | PlanPool,
  tenantId: string,
  text: string,
  values?: unknown[],
): Promise<{ body: Buffer }[]> {
  if (typeof pool.connect !== "function") {
    return (await pool.query(text, values ?? [])).rows;
  }
  const client = await pool.connect();
  let broken = false;
  try {
    await client.query("begin");
    await client.query("select set_config($1, $2, true)", [TENANT_SETTING, tenantId]);
    const result = await client.query(text, values);
    await client.query("commit");
    return result.rows;
  } catch (error) {
    try {
      await client.query("rollback");
    } catch {
      broken = true;
    }
    throw error;
  } finally {
    client.release(broken);
  }
}

/**
 * The feedback report, read through the view of that one artifact the dashboard's login may
 * read (`DASHBOARD_REPORT_VIEW`), not the `artifacts` table. Undefined until the reconciler has
 * written one.
 */
export function viewFeedbackReport(
  source: Db | ReportPool,
  tenantId: string = DEFAULT_TENANT_ID,
): () => Promise<unknown> {
  assertTenantId(tenantId);
  return async () => {
    const rows =
      "execute" in source
        ? await withTenant(source, tenantId, async (tx) => {
            const result = (await tx.execute(
              sql`select body from ${sql.raw(DASHBOARD_REPORT_VIEW)}`,
            )) as unknown as { rows: { body: Buffer }[] };
            return result.rows;
          })
        : await queryPoolWithTenant(source, tenantId, `select body from ${DASHBOARD_REPORT_VIEW}`);
    const row = rows[0];
    return row === undefined ? undefined : (JSON.parse(row.body.toString("utf8")) as unknown);
  };
}

/**
 * A head's verification plan as stored (NIC-1284), read through the view of those artifacts the
 * dashboard's login may read (`DASHBOARD_VERIFY_PLAN_VIEW`). Undefined when there's none.
 */
export function viewVerifyPlan(
  source: Db | PlanPool,
  tenantId: string = DEFAULT_TENANT_ID,
): (key: string) => Promise<string | undefined> {
  assertTenantId(tenantId);
  return async (key) => {
    const rows =
      "execute" in source
        ? await withTenant(source, tenantId, async (tx) => {
            const result = (await tx.execute(
              sql`select body from ${sql.raw(DASHBOARD_VERIFY_PLAN_VIEW)} where key = ${key}`,
            )) as unknown as { rows: { body: Buffer }[] };
            return result.rows;
          })
        : await queryPoolWithTenant(
            source,
            tenantId,
            `select body from ${DASHBOARD_VERIFY_PLAN_VIEW} where key = $1`,
            [key],
          );
    return rows[0]?.body.toString("utf8");
  };
}

/**
 * Everything the compose dashboard reads and writes the database through, on its own login
 * (`ensureDashboardRole`). The integration test runs each of these as that login, so a query on
 * something it has no grant for fails there and not on a page (NIC-2558).
 */
export function composeStores(db: Db) {
  return {
    store: drizzleDashboardStore(db),
    storeFor: (options: { live: boolean; tenantId?: string }) => drizzleDashboardStore(db, options),
    learnings: drizzleLearningStore(db),
    bootstraps: drizzleBootstrapStore(db),
    waiting: drizzleWaitingStore(db),
    contributors: drizzleContributorStore(db),
    feedbackReport: viewFeedbackReport(db),
    verifyPlan: viewVerifyPlan(db),
    settings: postgresSettings(db),
  };
}
