import { randomBytes } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { createPersonStore, type PersonStore } from "../identity/index.js";
import { runMigrations } from "../queue/index.js";
import { dropTestDatabase } from "../testing/database.js";
import {
  createGrantStore,
  deleteSlackUserGrant,
  deleteSlackUserGrants,
  createSourceClientStore,
  freshGrants,
  GRANT_KEY_BYTES,
  type GrantStore,
  type Grant,
  type SourceClient,
} from "./index.js";

/** Runs the grant store against a real Postgres, as the person list's integration test does. */
const adminUrl = process.env.LGTMOOSE_TEST_DATABASE_URL;
if (adminUrl === undefined && process.env.CI === "true") {
  throw new Error("LGTMOOSE_TEST_DATABASE_URL must be set in CI");
}

describe.skipIf(adminUrl === undefined)("the grant store on Postgres", () => {
  const database = `coworker_test_${randomBytes(4).toString("hex")}`;
  const key = randomBytes(GRANT_KEY_BYTES);
  /** The custom sources' MCP servers, as the deploy config names them. */
  const servers = new Map([
    ["crm", new URL("https://crm.example.test/mcp")],
    ["billing", new URL("https://billing.example.test/mcp")],
  ]);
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
    grants = createGrantStore(pool, key, servers);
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
    await grants.put(ana.id, "crm", "U0ANA", { accessToken: "at-ana" });
    await grants.put(ana.id, "billing", "U0ANA", { accessToken: "at-ana-billing" });
    expect(await grants.get(ana.id, "crm", "U0ANA")).toEqual({ accessToken: "at-ana" });
    expect(await grants.get(ben.id, "crm", "U0BEN")).toBeUndefined();
    expect(await grants.sources(ana.id)).toEqual(["billing", "crm"]);
  });

  it("stores the grant sealed, never as plain text", async () => {
    const ana = await people.add({ email: "ana@example.com" });
    await grants.put(ana.id, "crm", "U0ANA", { accessToken: "at-plain", refreshToken: "rt-plain" });
    const rows = await pool.query<{ sealed: Buffer }>("select sealed from coworker_source_grants");
    expect(rows.rows[0]?.sealed.toString("latin1")).not.toMatch(/at-plain|rt-plain/);
  });

  it("replaces a grant when the person connects again", async () => {
    const ana = await people.add({ email: "ana@example.com" });
    await grants.put(ana.id, "crm", "U0ANA", { accessToken: "old" });
    await grants.put(ana.id, "crm", "U0ANA", { accessToken: "new" });
    expect(await grants.get(ana.id, "crm", "U0ANA")).toEqual({ accessToken: "new" });
  });

  it("treats a row moved to another person as missing", async () => {
    const ana = await people.add({ email: "ana@example.com" });
    const ben = await people.add({ email: "ben@example.com" });
    await grants.put(ana.id, "crm", "U0ANA", { accessToken: "at-ana" });
    await pool.query("update coworker_source_grants set person_id = $1::uuid", [ben.id]);
    // The account matches, so only the seal refuses it.
    expect(await grants.get(ben.id, "crm", "U0ANA")).toBeUndefined();
  });

  it("gives a sign-in only to the Slack account that made it, not to one that took over the person's email (NIC-2534)", async () => {
    const sales = await people.add({ email: "sales@example.com" });
    const expired = {
      accessToken: "at-ana",
      refreshToken: "rt-ana",
      expiresAt: "2020-01-01T00:00:00.000Z",
    };
    await grants.put(sales.id, "crm", "U0ANA", expired);
    expect(await grants.get(sales.id, "crm", "U0BEN")).toBeUndefined();
    const fresh = freshGrants({
      grants,
      clients: createSourceClientStore(pool, key),
      servers: new Map([["crm", new URL("https://crm.example.test/mcp")]]),
      refresh: async () => {
        throw new Error("nothing may be refreshed for another account");
      },
      now: () => new Date("2026-12-16T12:00:00.000Z"),
    });
    expect(await fresh.get(sales.id, "crm", "U0BEN")).toBeUndefined();
    expect(await grants.get(sales.id, "crm", "U0ANA")).toEqual(expired);
    // Once Ben connects, the sign-in is theirs and no longer Ana's.
    await grants.put(sales.id, "crm", "U0BEN", { accessToken: "at-ben" });
    expect(await grants.get(sales.id, "crm", "U0BEN")).toEqual({ accessToken: "at-ben" });
    expect(await grants.get(sales.id, "crm", "U0ANA")).toBeUndefined();
  });

  it("deletes a grant on disconnect", async () => {
    const ana = await people.add({ email: "ana@example.com" });
    await grants.put(ana.id, "crm", "U0ANA", { accessToken: "at-ana" });
    expect(await grants.take("crm", "U0ANA", ana.id)).toEqual([{ accessToken: "at-ana" }]);
    expect(await grants.get(ana.id, "crm", "U0ANA")).toBeUndefined();
    expect(await grants.take("crm", "U0ANA", ana.id)).toEqual([]);
    // One that doesn't open is still deleted, with nothing to revoke.
    await grants.put(ana.id, "crm", "U0ANA", { accessToken: "at-ana" });
    await pool.query("update coworker_source_grants set sealed = '\\x00'");
    expect(await grants.take("crm", "U0ANA", ana.id)).toEqual([undefined]);
    expect((await pool.query("select 1 from coworker_source_grants")).rowCount).toBe(0);
  });

  it("never opens a grant for a source pointed at another server, or no longer set up", async () => {
    const ana = await people.add({ email: "ana@example.com" });
    await grants.put(ana.id, "crm", "U0ANA", { accessToken: "at-ana", refreshToken: "rt-ana" });
    // The admin points crm at another server: its old tokens must not be sent there.
    const moved = createGrantStore(
      pool,
      key,
      new Map([["crm", new URL("https://crm.other.example.test/mcp")]]),
    );
    expect(await moved.get(ana.id, "crm", "U0ANA")).toBeUndefined();
    expect(
      await moved.replace(ana.id, "crm", { accessToken: "at-ana" }, { accessToken: "x" }),
    ).toBe(false);
    // A source no longer in the config opens nothing, and can't be stored.
    const gone = createGrantStore(pool, key, new Map());
    expect(await gone.get(ana.id, "crm", "U0ANA")).toBeUndefined();
    await expect(gone.put(ana.id, "crm", "U0ANA", { accessToken: "x" })).rejects.toThrow(
      RangeError,
    );
    // Connecting again stores a grant for the new server; a disconnect deletes the old one.
    expect(await moved.take("crm", "U0ANA", ana.id)).toEqual([undefined]);
    await moved.put(ana.id, "crm", "U0ANA", { accessToken: "at-new" });
    expect(await moved.get(ana.id, "crm", "U0ANA")).toEqual({ accessToken: "at-new" });
    expect(await grants.get(ana.id, "crm", "U0ANA")).toBeUndefined();
  });

  it("deletes one Slack account's sign-in to a source no longer set up (NIC-2149)", async () => {
    const ana = await people.add({ email: "ana@example.com" });
    const ben = await people.add({ email: "ben@example.com" });
    await grants.put(ana.id, "crm", "U0ANA", { accessToken: "at-ana" });
    await grants.put(ana.id, "billing", "U0ANA", { accessToken: "at-ana-billing" });
    await grants.put(ben.id, "crm", "U0BEN", { accessToken: "at-ben" });
    expect(await deleteSlackUserGrant(pool, "U0ANA", "crm")).toBe(true);
    expect(await deleteSlackUserGrant(pool, "U0ANA", "crm")).toBe(false);
    expect(await deleteSlackUserGrant(pool, "", "crm")).toBe(false);
    expect(await grants.get(ana.id, "crm", "U0ANA")).toBeUndefined();
    expect(await grants.get(ana.id, "billing", "U0ANA")).toEqual({ accessToken: "at-ana-billing" });
    expect(await grants.get(ben.id, "crm", "U0BEN")).toEqual({ accessToken: "at-ben" });
  });

  it("deletes every sign-in a deactivated Slack account connected, and no one else's (NIC-1871)", async () => {
    const ana = await people.add({ email: "ana@example.com" });
    const ben = await people.add({ email: "ben@example.com" });
    await grants.put(ana.id, "crm", "U0ANA", { accessToken: "at-ana" });
    await grants.put(ana.id, "billing", "U0ANA", { accessToken: "at-ana-billing" });
    await grants.put(ben.id, "crm", "U0BEN", { accessToken: "at-ben" });
    expect(await deleteSlackUserGrants(pool, "U0ANA")).toBe(2);
    expect(await grants.get(ana.id, "crm", "U0ANA")).toBeUndefined();
    expect(await grants.get(ana.id, "billing", "U0ANA")).toBeUndefined();
    expect(await grants.get(ben.id, "crm", "U0BEN")).toEqual({ accessToken: "at-ben" });
    // Slack sends the event again on a retry: nothing is left to delete.
    expect(await deleteSlackUserGrants(pool, "U0ANA")).toBe(0);
    expect(await deleteSlackUserGrants(pool, "")).toBe(0);
    expect(await grants.get(ben.id, "crm", "U0BEN")).toEqual({ accessToken: "at-ben" });
  });

  it("takes every sign-in a deactivated Slack account connected, opened for revoking, and no one else's (NIC-1919)", async () => {
    const ana = await people.add({ email: "ana@example.com" });
    const ben = await people.add({ email: "ben@example.com" });
    await grants.put(ana.id, "crm", "U0ANA", { accessToken: "at-ana", refreshToken: "rt-ana" });
    await grants.put(ana.id, "billing", "U0ANA", { accessToken: "at-ana-billing" });
    await grants.put(ben.id, "crm", "U0BEN", { accessToken: "at-ben" });
    // billing is no longer configured: its sign-in is deleted, but not opened.
    const crmOnly = createGrantStore(pool, key, new Map([["crm", servers.get("crm")!]]));
    const taken = await crmOnly.takeSlackUser("U0ANA");
    expect(taken.sort((a, b) => a.source.localeCompare(b.source))).toEqual([
      { source: "billing", grant: undefined },
      { source: "crm", grant: { accessToken: "at-ana", refreshToken: "rt-ana" } },
    ]);
    expect(await grants.get(ana.id, "crm", "U0ANA")).toBeUndefined();
    expect(await grants.get(ana.id, "billing", "U0ANA")).toBeUndefined();
    expect(await grants.get(ben.id, "crm", "U0BEN")).toEqual({ accessToken: "at-ben" });
    // Slack sends the event again on a retry: nothing is left to take.
    expect(await grants.takeSlackUser("U0ANA")).toEqual([]);
    expect(await grants.takeSlackUser("")).toEqual([]);
    expect(await grants.get(ben.id, "crm", "U0BEN")).toEqual({ accessToken: "at-ben" });
  });

  it("takes one Slack account's sign-in to one source, under any person entry (NIC-2166)", async () => {
    const before = await people.add({ email: "ana@old.example.com" });
    const after = await people.add({ email: "ana@example.com" });
    const ben = await people.add({ email: "ben@example.com" });
    await grants.put(before.id, "crm", "U0ANA", { accessToken: "at-old" });
    await grants.put(after.id, "billing", "U0ANA", { accessToken: "at-billing" });
    await grants.put(ben.id, "crm", "U0BEN", { accessToken: "at-ben" });
    // Their entry now has a sign-in another of their Slack accounts connected: both go.
    await grants.put(after.id, "crm", "U0ANA2", { accessToken: "at-new" });
    const taken = await grants.take("crm", "U0ANA", after.id);
    expect(new Set(taken.map((grant) => grant?.accessToken))).toEqual(
      new Set(["at-new", "at-old"]),
    );
    // Without a person entry, only what the Slack account connected.
    await grants.put(before.id, "crm", "U0ANA", { accessToken: "at-old" });
    await grants.put(after.id, "crm", "U0ANA2", { accessToken: "at-new" });
    expect(await grants.take("crm", "U0ANA", undefined)).toEqual([{ accessToken: "at-old" }]);
    expect(await grants.take("crm", "", after.id)).toEqual([]);
    expect(await grants.get(after.id, "crm", "U0ANA2")).toEqual({ accessToken: "at-new" });
    expect(await grants.get(after.id, "billing", "U0ANA")).toEqual({ accessToken: "at-billing" });
    expect(await grants.get(ben.id, "crm", "U0BEN")).toEqual({ accessToken: "at-ben" });
  });

  it("names the Slack account that connected a grant, and the latest one when it is replaced", async () => {
    const ana = await people.add({ email: "ana@example.com" });
    await grants.put(ana.id, "crm", "U0OLD", { accessToken: "old" });
    await grants.put(ana.id, "crm", "U0ANA", { accessToken: "new" });
    const rows = await pool.query<{ slack_user_id: string }>(
      "select slack_user_id from coworker_source_grants",
    );
    expect(rows.rows).toEqual([{ slack_user_id: "U0ANA" }]);
    await expect(grants.put(ana.id, "crm", "", { accessToken: "x" })).rejects.toThrow(RangeError);
  });

  it("deletes a person's grants when the person is removed", async () => {
    const ana = await people.add({ email: "ana@example.com" });
    await grants.put(ana.id, "crm", "U0ANA", { accessToken: "at-ana" });
    await people.remove(ana.id);
    const rows = await pool.query("select 1 from coworker_source_grants");
    expect(rows.rowCount).toBe(0);
  });

  it("answers nothing for an id that isn't a person id", async () => {
    expect(await grants.get("not-a-uuid", "crm", "U0ANA")).toBeUndefined();
    expect(await grants.sources("not-a-uuid")).toEqual([]);
    expect(await grants.take("crm", "U0NOBODY", "not-a-uuid")).toEqual([]);
    await expect(grants.put("not-a-uuid", "crm", "U0ANA", { accessToken: "x" })).rejects.toThrow(
      RangeError,
    );
  });

  it("stores a refreshed grant, sealed, where the next read finds it (NIC-1871)", async () => {
    const ana = await people.add({ email: "ana@example.com" });
    const crm = new URL("https://crm.example.test/mcp");
    const client = {
      authorizationServerUrl: "https://auth.example.test",
      metadata: {
        issuer: "https://auth.example.test",
        authorization_endpoint: "https://auth.example.test/authorize",
        token_endpoint: "https://auth.example.test/token",
        response_types_supported: ["code"],
      },
      client: { client_id: "cid-1", redirect_uris: ["https://x.test/cb"] },
    } satisfies SourceClient;
    await createSourceClientStore(pool, key).put("crm", crm.href, client);
    const now = new Date("2026-12-16T12:00:00.000Z");
    await grants.put(ana.id, "crm", "U0ANA", {
      accessToken: "at-old",
      refreshToken: "rt-old",
      expiresAt: "2026-12-16T11:59:00.000Z",
    });
    const sent: string[] = [];
    const fresh = freshGrants({
      grants,
      clients: createSourceClientStore(pool, key),
      servers: new Map([["crm", crm]]),
      refresh: async (registered, grant) => {
        sent.push(`${registered.client.client_id} ${grant.refreshToken ?? ""}`);
        return { accessToken: "at-new", refreshToken: "rt-new", expiresAt: "2026-12-16T13:00:00Z" };
      },
      now: () => now,
    });
    expect(await fresh.get(ana.id, "crm", "U0ANA")).toMatchObject({ accessToken: "at-new" });
    expect(sent).toEqual(["cid-1 rt-old"]);
    expect(await grants.get(ana.id, "crm", "U0ANA")).toEqual({
      accessToken: "at-new",
      refreshToken: "rt-new",
      expiresAt: "2026-12-16T13:00:00Z",
    });
    // Fresh now, so the next read refreshes nothing.
    expect(await fresh.get(ana.id, "crm", "U0ANA")).toMatchObject({ accessToken: "at-new" });
    expect(sent).toHaveLength(1);
  });

  it("sends one refresh when two workers need the same grant at once (NIC-2356)", async () => {
    const ana = await people.add({ email: "ana@example.com" });
    const now = new Date("2026-12-16T12:00:00.000Z");
    const old = {
      accessToken: "at-old",
      refreshToken: "rt-old",
      expiresAt: "2026-12-16T12:00:10.000Z",
    };
    await grants.put(ana.id, "crm", "U0ANA", old);
    const sent: string[] = [];
    const worker = () =>
      freshGrants({
        grants,
        clients: {
          get: async () => ({ client: { client_id: "cid-1" } }) as SourceClient,
          put: async () => undefined,
        },
        servers: new Map([["crm", new URL("https://crm.example.test/mcp")]]),
        refresh: async (_client, grant) => {
          sent.push(grant.refreshToken ?? "");
          await new Promise((done) => setTimeout(done, 100));
          return {
            accessToken: "at-new",
            refreshToken: "rt-new",
            expiresAt: "2026-12-16T13:00:00Z",
          };
        },
        now: () => now,
      });
    const got = await Promise.all(
      [worker(), worker()].map((fresh) => fresh.get(ana.id, "crm", "U0ANA")),
    );
    expect(got.map((grant) => grant?.accessToken)).toEqual(["at-new", "at-new"]);
    expect(sent).toEqual(["rt-old"]);
  });

  it("gives a refresh to one worker until it ends or runs out, and a new sign-in ends it (NIC-2356)", async () => {
    const ana = await people.add({ email: "ana@example.com" });
    const old = { accessToken: "at-old", refreshToken: "rt-old" };
    const claim = (grant: Grant, seconds = 60) =>
      grants.claimRefresh(ana.id, "crm", grant, seconds);
    const release = (held: string | undefined) =>
      grants.releaseRefresh(ana.id, "crm", held ?? "never claimed");
    expect(await claim(old)).toBeUndefined();
    await grants.put(ana.id, "crm", "U0ANA", old);
    const first = await claim(old);
    expect(first).toBeDefined();
    expect(await claim(old)).toBeUndefined();
    await release(first);
    const lapsed = await claim(old, 0);
    expect(lapsed).toBeDefined();
    // That one ran out at once, as a crashed worker's does after its time.
    expect(await claim(old)).toBeDefined();
    // Its late release leaves the claim that came after it.
    await release(lapsed);
    expect(await claim(old)).toBeUndefined();
    const again = { accessToken: "at-again", refreshToken: "rt-again" };
    await grants.put(ana.id, "crm", "U0ANA", again);
    expect(await claim(old)).toBeUndefined();
    expect(await claim(again)).toBeDefined();
  });

  it("replaces a grant only while it is still the one read (NIC-1871)", async () => {
    const ana = await people.add({ email: "ana@example.com" });
    const old = { accessToken: "at-old", refreshToken: "rt-old" };
    await grants.put(ana.id, "crm", "U0ANA", old);
    expect(await grants.replace(ana.id, "crm", old, { accessToken: "at-new" })).toBe(true);
    expect(await grants.get(ana.id, "crm", "U0ANA")).toEqual({ accessToken: "at-new" });
    // The stored grant is no longer `old`, so a second refresh of it stores nothing.
    expect(await grants.replace(ana.id, "crm", old, { accessToken: "at-late" })).toBe(false);
    expect(await grants.get(ana.id, "crm", "U0ANA")).toEqual({ accessToken: "at-new" });
    // A grant deleted meanwhile (a disconnect) isn't created again.
    await grants.take("crm", "U0ANA", ana.id);
    expect(await grants.replace(ana.id, "crm", { accessToken: "at-new" }, old)).toBe(false);
    expect(await grants.get(ana.id, "crm", "U0ANA")).toBeUndefined();
  });
});
