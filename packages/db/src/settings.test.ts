import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MIGRATIONS_FOLDER } from "./migrate.js";
import { postgresSettings, readSettingOverrides } from "./settings.js";

const client = new PGlite({ extensions: { vector } });
const db = drizzle(client);
const store = postgresSettings(db);

beforeAll(async () => {
  await migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });
}, 60_000);

afterAll(async () => {
  await client.close();
});

describe("postgresSettings", () => {
  it("stores, replaces and removes an override, returning the one before", async () => {
    const pass = () => undefined;
    expect(await store.change("budgets.monthlyUsd", 250, "dana", pass)).toEqual({
      before: undefined,
    });
    expect(await readSettingOverrides(db)).toEqual({ "budgets.monthlyUsd": 250 });

    const replaced = await store.change("budgets.monthlyUsd", 300, "lee", pass);
    expect("before" in replaced && replaced.before?.value).toBe(250);
    expect("before" in replaced && replaced.before?.updatedBy).toBe("dana");
    const [row] = await store.list();
    expect(row).toMatchObject({ key: "budgets.monthlyUsd", value: 300, updatedBy: "lee" });

    const removed = await store.change("budgets.monthlyUsd", undefined, "lee", pass);
    expect("before" in removed && removed.before?.value).toBe(300);
    expect(await readSettingOverrides(db)).toEqual({});
  });

  it("checks every override as it would be after the change, and stores nothing on a refusal", async () => {
    await store.change("budgets.perRepoMonthlyUsd", 50, "dana", () => undefined);
    let seen: Record<string, unknown> | undefined;
    const refused = await store.change("budgets.monthlyUsd", -1, "dana", (overrides) => {
      seen = overrides;
      return "too low";
    });
    expect(refused).toEqual({ refused: "too low" });
    expect(seen).toEqual({ "budgets.perRepoMonthlyUsd": 50, "budgets.monthlyUsd": -1 });
    expect(await readSettingOverrides(db)).toEqual({ "budgets.perRepoMonthlyUsd": 50 });

    await store.change("budgets.perRepoMonthlyUsd", undefined, "dana", (overrides) => {
      seen = overrides;
      return undefined;
    });
    expect(seen).toEqual({});
  });
});
