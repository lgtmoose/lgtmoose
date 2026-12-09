import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import { asc } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MIGRATIONS_FOLDER } from "./migrate.js";
import { settingEvents } from "./schema.js";
import { postgresSettings, readSettingOverrides } from "./settings.js";

const client = new PGlite({ extensions: { vector } });
const db = drizzle(client);
const store = postgresSettings(db);
const DANA = { login: "dana", source: "session" } as const;
const LEE = { login: "lee", source: "token" } as const;

const events = () =>
  db
    .select({
      key: settingEvents.key,
      oldValue: settingEvents.oldValue,
      newValue: settingEvents.newValue,
      changedBy: settingEvents.changedBy,
      source: settingEvents.source,
    })
    .from(settingEvents)
    .orderBy(asc(settingEvents.createdAt));

beforeAll(async () => {
  await migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });
}, 60_000);

afterAll(async () => {
  await client.close();
});

describe("postgresSettings", () => {
  it("stores, replaces and removes an override, returning the one before", async () => {
    const pass = () => undefined;
    expect(await store.change("budgets.monthlyUsd", 250, DANA, pass)).toEqual({
      before: undefined,
    });
    expect(await readSettingOverrides(db)).toEqual({ "budgets.monthlyUsd": 250 });

    const replaced = await store.change("budgets.monthlyUsd", 300, LEE, pass);
    expect("before" in replaced && replaced.before?.value).toBe(250);
    expect("before" in replaced && replaced.before?.updatedBy).toBe("dana");
    const [row] = await store.list();
    expect(row).toMatchObject({ key: "budgets.monthlyUsd", value: 300, updatedBy: "lee" });

    const removed = await store.change("budgets.monthlyUsd", undefined, LEE, pass);
    expect("before" in removed && removed.before?.value).toBe(300);
    expect(await readSettingOverrides(db)).toEqual({});

    // Each change is recorded, with the override before and after: null for none.
    expect(await events()).toEqual([
      {
        key: "budgets.monthlyUsd",
        oldValue: null,
        newValue: 250,
        changedBy: "dana",
        source: "session",
      },
      {
        key: "budgets.monthlyUsd",
        oldValue: 250,
        newValue: 300,
        changedBy: "lee",
        source: "token",
      },
      {
        key: "budgets.monthlyUsd",
        oldValue: 300,
        newValue: null,
        changedBy: "lee",
        source: "token",
      },
    ]);
  });

  it("checks every override as it would be after the change, and stores nothing on a refusal", async () => {
    await store.change("budgets.perRepoMonthlyUsd", 50, DANA, () => undefined);
    let seen: Record<string, unknown> | undefined;
    const refused = await store.change("budgets.monthlyUsd", -1, DANA, (overrides) => {
      seen = overrides;
      return "too low";
    });
    expect(refused).toEqual({ refused: "too low" });
    expect(seen).toEqual({ "budgets.perRepoMonthlyUsd": 50, "budgets.monthlyUsd": -1 });
    expect(await readSettingOverrides(db)).toEqual({ "budgets.perRepoMonthlyUsd": 50 });
    // A refused change leaves no record.
    expect((await events()).filter((event) => event.key === "budgets.monthlyUsd")).toHaveLength(3);

    await store.change("budgets.perRepoMonthlyUsd", undefined, DANA, (overrides) => {
      seen = overrides;
      return undefined;
    });
    expect(seen).toEqual({});
  });
});
