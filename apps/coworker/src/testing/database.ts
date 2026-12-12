import pg from "pg";

/** How long `dropTestDatabase` waits for the ended pool's connections to close. */
const DROP_WAIT_MS = 5000;

/**
 * Drops an integration test's database once its pool has ended (NIC-1653).
 *
 * `pool.end()` resolves before its clients' sockets have closed. Dropping `with (force)` then
 * terminates a client that is still closing, and its 57P01 error has no listener, so Vitest fails
 * the run. This drops without `force`, retrying while the database still has connections (55006).
 */
export async function dropTestDatabase(adminUrl: string, database: string): Promise<void> {
  const admin = new pg.Client({ connectionString: adminUrl });
  await admin.connect();
  try {
    const deadline = Date.now() + DROP_WAIT_MS;
    for (;;) {
      try {
        await admin.query(`drop database if exists ${database}`);
        return;
      } catch (error) {
        const inUse = (error as { code?: unknown }).code === "55006";
        if (!inUse || Date.now() > deadline) throw error;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    }
  } finally {
    await admin.end();
  }
}
