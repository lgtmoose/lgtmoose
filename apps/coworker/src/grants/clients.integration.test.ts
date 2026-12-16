import { randomBytes } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { runMigrations } from "../queue/index.js";
import { dropTestDatabase } from "../testing/database.js";
import {
  createSourceClientStore,
  GRANT_KEY_BYTES,
  type SourceClient,
  type SourceClientStore,
} from "./index.js";

/** Runs the source client store against a real Postgres, as the grant store's test does. */
const adminUrl = process.env.LGTMOOSE_TEST_DATABASE_URL;
if (adminUrl === undefined && process.env.CI === "true") {
  throw new Error("LGTMOOSE_TEST_DATABASE_URL must be set in CI");
}

const crm = "https://crm.example.test/mcp";
const registration: SourceClient = {
  authorizationServerUrl: "https://auth.example.test",
  metadata: {
    issuer: "https://auth.example.test",
    authorization_endpoint: "https://auth.example.test/authorize",
    token_endpoint: "https://auth.example.test/token",
    response_types_supported: ["code"],
  },
  client: { client_id: "cid-1", client_secret: "secret-1", redirect_uris: ["https://x.test/cb"] },
  resource: crm,
};

describe.skipIf(adminUrl === undefined)("the source client store on Postgres", () => {
  const database = `coworker_test_${randomBytes(4).toString("hex")}`;
  const key = randomBytes(GRANT_KEY_BYTES);
  let pool: pg.Pool;
  let clients: SourceClientStore;

  beforeAll(async () => {
    const admin = new pg.Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(`create database ${database}`);
    await admin.end();
    const url = new URL(adminUrl ?? "");
    url.pathname = `/${database}`;
    await runMigrations({ connectionString: url.toString() });
    pool = new pg.Pool({ connectionString: url.toString() });
    clients = createSourceClientStore(pool, key);
  });

  beforeEach(async () => {
    await pool.query("truncate coworker_source_clients");
  });

  afterAll(async () => {
    await pool?.end();
    await dropTestDatabase(adminUrl ?? "", database);
  });

  it("keeps a source's registration, sealed", async () => {
    await clients.put("crm", crm, registration);
    expect(await clients.get("crm", crm)).toEqual(registration);
    const rows = await pool.query<{ sealed: Buffer }>("select sealed from coworker_source_clients");
    expect(rows.rows[0]?.sealed.toString("latin1")).not.toContain("secret-1");
  });

  it("has none for a source pointed at another server, until it registers again", async () => {
    await clients.put("crm", crm, registration);
    const moved = "https://crm-new.example.test/mcp";
    expect(await clients.get("crm", moved)).toBeUndefined();
    await clients.put("crm", moved, { ...registration, resource: moved });
    expect(await clients.get("crm", moved)).toMatchObject({ resource: moved });
    expect(await clients.get("crm", crm)).toBeUndefined();
  });

  it("treats a registration moved to another source as missing", async () => {
    await clients.put("crm", crm, registration);
    await pool.query("update coworker_source_clients set source = 'billing'");
    expect(await clients.get("billing", crm)).toBeUndefined();
  });
});
