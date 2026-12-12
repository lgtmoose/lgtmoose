import pg from "pg";
import { describe, expect, it, onTestFinished } from "vitest";

import { openDatabase, type DeployedDeps } from "./deployed.js";

/** Checks the pool's limits against a real Postgres (NIC-1651). */
const adminUrl = process.env.LGTMOOSE_TEST_DATABASE_URL;
if (adminUrl === undefined && process.env.CI === "true") {
  throw new Error("LGTMOOSE_TEST_DATABASE_URL must be set in CI");
}

describe.skipIf(adminUrl === undefined)("openDatabase on Postgres", () => {
  it("cancels a statement that runs past its limit, and the pool still works after", async () => {
    const url = new URL(adminUrl ?? "");
    const secret = JSON.stringify({
      host: url.hostname,
      port: Number(url.port || 5432),
      username: decodeURIComponent(url.username),
      password: decodeURIComponent(url.password),
    });
    const deps = {
      env: {},
      readSecret: async () => undefined,
      // The test server has no TLS; everything else is as deployed.
      makePool: (config: pg.PoolConfig) => new pg.Pool({ ...config, ssl: false }),
    } as unknown as DeployedDeps;
    const pool = openDatabase(deps, secret, url.pathname.slice(1) || "postgres", { queryMs: 200 });
    onTestFinished(() => pool.end());

    const started = Date.now();
    await expect(pool.query("select pg_sleep(5)")).rejects.toMatchObject({ code: "57014" });
    expect(Date.now() - started).toBeLessThan(3000);
    const { rows } = await pool.query<{ one: number }>("select 1 as one");
    expect(rows).toEqual([{ one: 1 }]);
  });
});
