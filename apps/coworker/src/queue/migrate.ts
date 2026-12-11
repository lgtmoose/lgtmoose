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
 * coworker's own, not the reviewer's.
 */
export async function runMigrations(
  connection: pg.ClientConfig,
  migrationsFolder: string = MIGRATIONS_FOLDER,
): Promise<void> {
  const client = new pg.Client(connection);
  await client.connect();
  try {
    await migrate(drizzle(client), { migrationsFolder });
  } finally {
    await client.end();
  }
}
