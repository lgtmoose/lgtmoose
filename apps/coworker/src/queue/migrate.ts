import { fileURLToPath } from "node:url";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";

/**
 * The coworker's migrations folder, for callers that run from the source tree (tests, local
 * scripts). A bundled caller passes its own path. Copied from `@lgtmoose/db`'s runner, as
 * `apps/coworker/AGENTS.md` asks.
 */
export const MIGRATIONS_FOLDER = fileURLToPath(new URL("../../migrations", import.meta.url));

/**
 * Applies every pending migration, forward only. Safe to run repeatedly: applied migrations are
 * skipped. drizzle keeps its own record in the `drizzle` schema, so this database must be the
 * coworker's own, not the reviewer's. A failure's message starts with Postgres's own reason
 * (NIC-2645): only its code when that is about a value (class 22), as its message quotes the value.
 */
export async function runMigrations(
  connection: pg.ClientConfig,
  migrationsFolder: string = MIGRATIONS_FOLDER,
): Promise<void> {
  const client = new pg.Client(connection);
  await client.connect();
  try {
    await migrate(drizzle(client), { migrationsFolder });
  } catch (error) {
    // drizzle's message is only the SQL; Postgres's error is its cause.
    if (!(error instanceof Error && error.cause instanceof pg.DatabaseError)) throw error;
    const { code, message } = error.cause;
    const reason = code?.startsWith("22") ? code : `${code ?? "no code"}: ${message}`;
    throw new Error(`A database migration failed (${reason}). ${error.message}`, { cause: error });
  } finally {
    await client.end();
  }
}
