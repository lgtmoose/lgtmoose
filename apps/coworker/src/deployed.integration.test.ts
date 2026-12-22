import pg from "pg";
import { describe, expect, it, onTestFinished } from "vitest";

import { openDatabase, type DeployedDeps } from "./deployed.js";

/** Checks the pool's limits against a real Postgres (NIC-1651, NIC-1656). */
const adminUrl = process.env.LGTMOOSE_TEST_DATABASE_URL;
if (adminUrl === undefined && process.env.CI === "true") {
  throw new Error("LGTMOOSE_TEST_DATABASE_URL must be set in CI");
}

/** Deps whose pool reaches the test server, which has no TLS; everything else is as deployed. */
function testDeps(): DeployedDeps {
  return {
    env: {},
    readSecret: async () => undefined,
    makePool: (config: pg.PoolConfig) => new pg.Pool({ ...config, ssl: false }),
  } as unknown as DeployedDeps;
}

/** The database secret's value for the test server. */
function testSecret(url: URL): string {
  return JSON.stringify({
    host: url.hostname,
    port: Number(url.port || 5432),
    username: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
  });
}

describe.skipIf(adminUrl === undefined)("openDatabase on Postgres", () => {
  it("frees the locks of a client that vanished mid-transaction within the idle limit (NIC-1656)", async () => {
    const url = new URL(adminUrl ?? "");
    const database = url.pathname.slice(1) || "postgres";
    const pool = openDatabase(testDeps(), testSecret(url), database, { idleInTransactionMs: 300 });
    let gone: pg.PoolClient | undefined;
    // The pool ends only once every client is released, so a failed assertion must not leave `gone`
    // checked out.
    onTestFinished(async () => {
      gone?.release(true);
      await pool.end();
    });
    const other = new pg.Client({ connectionString: adminUrl });
    await other.connect();
    onTestFinished(() => other.end());
    const lock = 16_560_001;

    // The vanished client: it takes the lock inside a transaction, then never sends another word.
    gone = await pool.connect();
    const ended = new Promise<Error>((resolve) => gone.on("error", resolve));
    await gone.query("begin");
    await gone.query("select pg_advisory_xact_lock($1)", [lock]);
    const taken = await other.query<{ got: boolean }>("select pg_try_advisory_lock($1) as got", [
      lock,
    ]);
    expect(taken.rows[0]?.got).toBe(false);

    const started = Date.now();
    let got = false;
    while (!got && Date.now() - started < 3000) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      const { rows } = await other.query<{ got: boolean }>(
        "select pg_try_advisory_lock($1) as got",
        [lock],
      );
      got = rows[0]?.got ?? false;
    }
    expect(got).toBe(true);
    expect(Date.now() - started).toBeLessThan(2000);
    expect(await ended).toMatchObject({ code: "25P03" });
    await other.query("select pg_advisory_unlock($1)", [lock]);
  });

  it("rejects a transaction whose connection drops, and doesn't crash the process (NIC-1992)", async () => {
    const url = new URL(adminUrl ?? "");
    const pool = openDatabase(testDeps(), testSecret(url), url.pathname.slice(1) || "postgres");
    onTestFinished(() => pool.end());
    const client = await pool.connect();
    await client.query("begin");
    const { rows } = await client.query<{ pid: number }>("select pg_backend_pid() as pid");
    const query = client.query("select pg_sleep(5)");
    // An error event with no listener throws where it is raised, which Vitest reports as a failure.
    expect(client.listenerCount("error")).toBeGreaterThan(0);
    const [rejected] = await Promise.allSettled([
      query,
      pool.query("select pg_terminate_backend($1)", [rows[0]?.pid]),
    ]);
    expect(rejected.status).toBe("rejected");
    client.release(true);
    // The pool opens a new connection for the next query.
    expect((await pool.query<{ one: number }>("select 1 as one")).rows).toEqual([{ one: 1 }]);
  });

  it("cancels a statement that runs past its limit, and the pool still works after", async () => {
    const url = new URL(adminUrl ?? "");
    const pool = openDatabase(testDeps(), testSecret(url), url.pathname.slice(1) || "postgres", {
      queryMs: 200,
    });
    onTestFinished(() => pool.end());

    const started = Date.now();
    await expect(pool.query("select pg_sleep(5)")).rejects.toMatchObject({ code: "57014" });
    expect(Date.now() - started).toBeLessThan(3000);
    const { rows } = await pool.query<{ one: number }>("select 1 as one");
    expect(rows).toEqual([{ one: 1 }]);
  });
});
