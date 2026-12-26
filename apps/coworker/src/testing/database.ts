import pg from "pg";

/**
 * Drops an integration test's database once its pool has ended (NIC-1653).
 *
 * `pool.end()` resolves before its clients' sockets have closed. Dropping `with (force)` then
 * terminated a client that was still closing; its 57P01 error was re-emitted on the ended pool,
 * which has no `error` listener, so Vitest failed the run. A drop without `force` never terminates
 * a connection: Postgres waits up to 5 s for the closing ones to go, then fails with 55006.
 */
export async function dropTestDatabase(adminUrl: string, database: string): Promise<void> {
  const admin = new pg.Client({ connectionString: adminUrl });
  await admin.connect();
  try {
    await admin.query(`drop database if exists ${database}`);
  } finally {
    await admin.end();
  }
}

/**
 * `pool`, running `before` ahead of each statement on a client it connects. A test uses it to act
 * between two statements of one transaction, or to make one of them fail.
 */
export function interruptedPool(
  pool: pg.Pool,
  before: (statement: string) => Promise<void>,
): pg.Pool {
  const connect = async () => {
    const client = await pool.connect();
    return {
      query: async (statement: string, values?: unknown[]) => {
        await before(statement);
        return client.query(statement, values);
      },
      release: (error?: Error) => client.release(error),
    };
  };
  return { connect } as unknown as pg.Pool;
}
