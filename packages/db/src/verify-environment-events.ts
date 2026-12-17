import { DEFAULT_TENANT_ID, verifyEnvironmentEvents } from "./schema.js";
import { assertTenantId, withTenant } from "./tenant.js";
import type { Database } from "./usage.js";

/**
 * The record of verify environments changed from the dashboard (NIC-1875). Secrets Manager isn't
 * transactional, so the dashboard records a change after the store's call succeeded, and nothing
 * when it failed. Names only: a value never reaches the database.
 */

export type VerifyEnvironmentAction = (typeof verifyEnvironmentEvents.$inferInsert)["action"];

export interface VerifyEnvironmentEvent {
  login: string;
  source: "session" | "token";
  /** owner/name, lower case. */
  repo: string;
  environment: string;
  /**
   * `set` and `remove` change a whole environment; the others one setting or secret variable
   * (NIC-1910), whose name is the only one in `names`.
   */
  action: VerifyEnvironmentAction;
  /**
   * The variables' names: those set, or, for a removal, those its keys tag held, which keeps only
   * as many whole names as fit in 256 characters, so it can be fewer than it had. For one
   * variable's change, its name alone.
   */
  names: readonly string[];
}

export function postgresVerifyEnvironmentEvents(
  db: Database,
  tenantId: string = DEFAULT_TENANT_ID,
) {
  assertTenantId(tenantId);
  return {
    async record(event: VerifyEnvironmentEvent): Promise<void> {
      await withTenant(db, tenantId, async (tx) => {
        await tx.insert(verifyEnvironmentEvents).values({
          tenantId,
          login: event.login,
          source: event.source,
          repo: event.repo.toLowerCase(),
          environment: event.environment,
          action: event.action,
          names: [...event.names],
        });
      });
    },
  };
}

export type PostgresVerifyEnvironmentEvents = ReturnType<typeof postgresVerifyEnvironmentEvents>;
