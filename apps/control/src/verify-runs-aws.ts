import type { VerifyRunSetup } from "@lgtmoose/config";
import { verifyRuns } from "@lgtmoose/db";
import { and, eq, inArray } from "drizzle-orm";
import type { Db } from "./database.js";
import type { VerifyRunStore } from "./verify-run-task.js";

/** `verify_runs` with drizzle, for the verify workflow (NIC-1357). */
export function drizzleVerifyRunStore(db: Db, now: () => Date = () => new Date()): VerifyRunStore {
  return {
    async get(id) {
      const [row] = await db.select().from(verifyRuns).where(eq(verifyRuns.id, id));
      if (row === undefined) return undefined;
      return {
        id: row.id,
        repo: row.repo,
        prNumber: row.prNumber,
        headSha: row.headSha,
        // Written from `verifyRunSetup` when the run was accepted.
        setup: row.setup as VerifyRunSetup,
        status: row.status,
      };
    },
    async settle(id, status, reason) {
      await db
        .update(verifyRuns)
        .set({ status, reason: reason ?? null, updatedAt: now() })
        .where(and(eq(verifyRuns.id, id), inArray(verifyRuns.status, ["queued", "running"])));
    },
  };
}
