import { randomBytes } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { peopleCommand, type SlackUser } from "../chat/slack/index.js";
import { runMigrations } from "../queue/index.js";
import { createPersonStore, type PersonStore } from "./people.js";
import { resolvePrincipal } from "./principal.js";
import { dropTestDatabase } from "../testing/database.js";

/** Runs the person list against a real Postgres, as the queue's integration test does. */
const adminUrl = process.env.LGTMOOSE_TEST_DATABASE_URL;
if (adminUrl === undefined && process.env.CI === "true") {
  throw new Error("LGTMOOSE_TEST_DATABASE_URL must be set in CI");
}

describe.skipIf(adminUrl === undefined)("the person list on Postgres", () => {
  const database = `coworker_test_${randomBytes(4).toString("hex")}`;
  let pool: pg.Pool;
  let store: PersonStore;

  beforeAll(async () => {
    const admin = new pg.Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(`create database ${database}`);
    await admin.end();
    const url = new URL(adminUrl ?? "");
    url.pathname = `/${database}`;
    await runMigrations({ connectionString: url.toString() });
    pool = new pg.Pool({ connectionString: url.toString() });
    store = createPersonStore(pool);
  });

  beforeEach(async () => {
    await pool.query("truncate coworker_people cascade");
  });

  afterAll(async () => {
    await pool?.end();
    await dropTestDatabase(adminUrl ?? "", database);
  });

  it("answers a person only once an admin adds them, from an empty list (NIC-2056)", async () => {
    const slackUser = (id: string, email: string | undefined): SlackUser => ({
      id,
      teamId: "T1",
      stranger: false,
      deleted: false,
      isBot: id === "UBOT",
      isGuest: false,
      email,
      emailConfirmed: email !== undefined,
    });
    const known = [slackUser("UBOT", undefined), slackUser("UANA", "Ana@Partake.Test")];
    const users = { get: async (id: string) => known.find((user) => user.id === id) };
    const say = (text: string) =>
      peopleCommand(
        { users, store, botUserId: "UBOT", admins: new Set() },
        text.split(" "),
        "UANA",
      );
    const asks = () =>
      resolvePrincipal(
        {
          profile: async () => ({
            email: "Ana@Partake.Test",
            emailConfirmed: true,
            deactivated: false,
          }),
          personByEmail: (email) => store.personByEmail(email),
        },
        { platform: "slack", workspaceId: "T1", userId: "UANA" },
      );

    expect(await asks()).toMatchObject({ ok: false, reason: "unmapped" });
    expect(await say("add <@UANA|ana>")).toContain("Added");
    expect(await asks()).toMatchObject({ ok: true });
    expect(await say("list")).toContain("ana@partake.test");
    expect(await say("remove ana@partake.test")).toContain("Removed");
    expect(await asks()).toMatchObject({ ok: false, reason: "unmapped" });
  });

  it("finds a person by email in any case and spacing", async () => {
    const ana = await store.add({ email: " Ana@Partake.Test", name: "Ana" });
    expect(ana).toMatchObject({ email: "ana@partake.test", name: "Ana" });
    expect(await store.personByEmail("ANA@partake.test ")).toBe(ana.id);
    expect(await store.personByEmail("ben@partake.test")).toBeUndefined();
    expect(await store.personByEmail("not an email")).toBeUndefined();
  });

  it("keeps one person per email, renaming on a second add", async () => {
    const first = await store.add({ email: "ana@partake.test" });
    const second = await store.add({ email: "ANA@partake.test", name: " Ana Lopez " });
    expect(second).toEqual({ id: first.id, email: "ana@partake.test", name: "Ana Lopez" });
    expect(await store.list()).toEqual([second]);
    // A later add without a name keeps the name.
    expect(await store.add({ email: "ana@partake.test", name: " " })).toEqual(second);
  });

  it("refuses an add that isn't an email, and a row that isn't normal", async () => {
    await expect(store.add({ email: "ana" })).rejects.toThrow(RangeError);
    await expect(
      pool.query("insert into coworker_people (email) values ('Ana@Partake.test')"),
    ).rejects.toThrow(/coworker_people_email_normal/);
  });

  it("removes a person, after which they are refused", async () => {
    const ana = await store.add({ email: "ana@partake.test" });
    const identity = {
      profile: async () => ({
        email: "ana@partake.test",
        emailConfirmed: true,
        deactivated: false,
      }),
      personByEmail: (email: string) => store.personByEmail(email),
    };
    const account = { platform: "slack", workspaceId: "T1", userId: "U1" } as const;
    expect((await resolvePrincipal(identity, account)).ok).toBe(true);

    expect(await store.remove(ana.id.toUpperCase())).toBe(true);
    expect(await store.remove(ana.id)).toBe(false);
    expect(await store.remove("not-a-uuid")).toBe(false);
    expect(await resolvePrincipal(identity, account)).toMatchObject({
      ok: false,
      reason: "unmapped",
    });
  });
});
