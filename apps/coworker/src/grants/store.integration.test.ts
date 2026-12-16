import { randomBytes } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { createPersonStore, type PersonStore } from "../identity/index.js";
import { runMigrations } from "../queue/index.js";
import { dropTestDatabase } from "../testing/database.js";
import { createGrantStore, GRANT_KEY_BYTES, type GrantStore } from "./index.js";

/** Runs the grant store against a real Postgres, as the person list's integration test does. */
const adminUrl = process.env.LGTMOOSE_TEST_DATABASE_URL;
if (adminUrl === undefined && process.env.CI === "true") {
  throw new Error("LGTMOOSE_TEST_DATABASE_URL must be set in CI");
}

describe.skipIf(adminUrl === undefined)("the grant store on Postgres", () => {
  const database = `coworker_test_${randomBytes(4).toString("hex")}`;
  const key = randomBytes(GRANT_KEY_BYTES);
  let pool: pg.Pool;
  let people: PersonStore;
  let grants: GrantStore;

  beforeAll(async () => {
    const admin = new pg.Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(`create database ${database}`);
    await admin.end();
    const url = new URL(adminUrl ?? "");
    url.pathname = `/${database}`;
    await runMigrations({ connectionString: url.toString() });
    pool = new pg.Pool({ connectionString: url.toString() });
    people = createPersonStore(pool);
    grants = createGrantStore(pool, key);
  });

  beforeEach(async () => {
    await pool.query("truncate coworker_people cascade");
  });

  afterAll(async () => {
    await pool?.end();
    await dropTestDatabase(adminUrl ?? "", database);
  });

  it("keeps each person's grant for each source apart", async () => {
    const ana = await people.add({ email: "ana@example.com" });
    const ben = await people.add({ email: "ben@example.com" });
    await grants.put(ana.id, "crm", { accessToken: "at-ana" });
    await grants.put(ana.id, "billing", { accessToken: "at-ana-billing" });
    expect(await grants.get(ana.id, "crm")).toEqual({ accessToken: "at-ana" });
    expect(await grants.get(ben.id, "crm")).toBeUndefined();
    expect(await grants.sources(ana.id)).toEqual(["billing", "crm"]);
  });

  it("stores the grant sealed, never as plain text", async () => {
    const ana = await people.add({ email: "ana@example.com" });
    await grants.put(ana.id, "crm", { accessToken: "at-plain", refreshToken: "rt-plain" });
    const rows = await pool.query<{ sealed: Buffer }>("select sealed from coworker_source_grants");
    expect(rows.rows[0]?.sealed.toString("latin1")).not.toMatch(/at-plain|rt-plain/);
  });

  it("replaces a grant when the person connects again", async () => {
    const ana = await people.add({ email: "ana@example.com" });
    await grants.put(ana.id, "crm", { accessToken: "old" });
    await grants.put(ana.id, "crm", { accessToken: "new" });
    expect(await grants.get(ana.id, "crm")).toEqual({ accessToken: "new" });
  });

  it("treats a row moved to another person as missing", async () => {
    const ana = await people.add({ email: "ana@example.com" });
    const ben = await people.add({ email: "ben@example.com" });
    await grants.put(ana.id, "crm", { accessToken: "at-ana" });
    await pool.query("update coworker_source_grants set person_id = $1::uuid", [ben.id]);
    expect(await grants.get(ben.id, "crm")).toBeUndefined();
  });

  it("deletes a grant on disconnect", async () => {
    const ana = await people.add({ email: "ana@example.com" });
    await grants.put(ana.id, "crm", { accessToken: "at-ana" });
    expect(await grants.remove(ana.id, "crm")).toBe(true);
    expect(await grants.get(ana.id, "crm")).toBeUndefined();
    expect(await grants.remove(ana.id, "crm")).toBe(false);
  });

  it("deletes a person's grants when the person is removed", async () => {
    const ana = await people.add({ email: "ana@example.com" });
    await grants.put(ana.id, "crm", { accessToken: "at-ana" });
    await people.remove(ana.id);
    const rows = await pool.query("select 1 from coworker_source_grants");
    expect(rows.rowCount).toBe(0);
  });

  it("answers nothing for an id that isn't a person id", async () => {
    expect(await grants.get("not-a-uuid", "crm")).toBeUndefined();
    expect(await grants.sources("not-a-uuid")).toEqual([]);
    expect(await grants.remove("not-a-uuid", "crm")).toBe(false);
    await expect(grants.put("not-a-uuid", "crm", { accessToken: "x" })).rejects.toThrow(RangeError);
  });
});
