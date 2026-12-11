import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { MIGRATIONS_FOLDER } from "./migrate.js";
import { DEFAULT_TENANT_ID } from "./schema.js";
import { TENANT_SETTING, isTenantId, withTenant } from "./tenant.js";

const TENANT_A = "11111111-1111-4111-8111-111111111111";
const TENANT_B = "22222222-2222-4222-8222-222222222222";

const client = new PGlite({ extensions: { vector } });
const db = drizzle(client);

beforeAll(async () => {
  await migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });
}, 60_000);

afterAll(async () => {
  await client.close();
});

async function readSetting(executor: { execute: typeof db.execute }): Promise<string | null> {
  const result = (await executor.execute(
    sql`select current_setting(${TENANT_SETTING}, true) as val`,
  )) as unknown as { rows: { val: string | null }[] };
  return result.rows[0]?.val ?? null;
}

describe("isTenantId", () => {
  it("accepts canonical UUIDs (including DEFAULT_TENANT_ID) and rejects malformed or injection inputs", () => {
    expect(isTenantId(DEFAULT_TENANT_ID)).toBe(true);
    expect(isTenantId(TENANT_A)).toBe(true);
    expect(isTenantId(TENANT_B.toUpperCase())).toBe(true);

    for (const bad of [
      "",
      "   ",
      "default",
      "11111111111141118111111111111111",
      "11111111-1111-4111-8111-11111111111",
      "11111111-1111-4111-8111-1111111111111",
      "11111111-1111-4111-8111-11111111111g",
      `${TENANT_A}'; drop table tenants; --`,
      ` ${TENANT_A}`,
      `${TENANT_A}\n`,
    ]) {
      expect(isTenantId(bad), bad).toBe(false);
    }
  });
});

describe("withTenant", () => {
  it("sets app.tenant_id inside the transaction and resets it after commit", async () => {
    const inside = await withTenant(db, TENANT_A, async (tx) => readSetting(tx));
    expect(inside).toBe(TENANT_A);

    const after = await readSetting(db);
    expect(after === null || after === "").toBe(true);
  });

  it("resets app.tenant_id after rollback", async () => {
    await expect(
      withTenant(db, TENANT_B, async (tx) => {
        expect(await readSetting(tx)).toBe(TENANT_B);
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");

    const after = await readSetting(db);
    expect(after === null || after === "").toBe(true);
  });

  it("reuses an active same-tenant transaction without creating a savepoint", async () => {
    await withTenant(db, TENANT_A, async (tx) => {
      const txSpy = vi.spyOn(tx, "transaction");
      const result = await withTenant(tx, TENANT_A, async (innerTx) => {
        expect(innerTx).toBe(tx);
        return readSetting(innerTx);
      });
      expect(result).toBe(TENANT_A);
      expect(txSpy).not.toHaveBeenCalled();
      txSpy.mockRestore();
    });
  });

  it("throws on switching tenant inside an active tenant transaction", async () => {
    await withTenant(db, TENANT_A, async (tx) => {
      await expect(withTenant(tx, TENANT_B, async () => "nope")).rejects.toThrow(
        "Cannot switch tenant inside an active tenant transaction",
      );
      expect(await readSetting(tx)).toBe(TENANT_A);
    });
  });

  it("rejects invalid tenant IDs", async () => {
    await expect(withTenant(db, "not-a-uuid", async () => "nope")).rejects.toThrow(
      /Invalid tenant ID/,
    );
    await expect(withTenant(db, "", async () => "nope")).rejects.toThrow(/Invalid tenant ID/);
    await expect(withTenant(db, `${TENANT_A}'; select 1; --`, async () => "nope")).rejects.toThrow(
      /Invalid tenant ID/,
    );
  });
});
