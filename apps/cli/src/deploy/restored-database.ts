import { createHash } from "node:crypto";

/**
 * The start of every restored coworker database's construct id. A copy of
 * `RESTORED_DATABASE_PREFIX` in infra/cdk/lib/coworker-stack.ts.
 */
export const RESTORED_DATABASE_PREFIX = "RestoredDatabase";

/**
 * The construct id of a coworker database restored from `snapshot`, which starts its logical id.
 * A copy of `restoredDatabaseId` in infra/cdk/lib/coworker-stack.ts: both tests pin the same id.
 */
export function restoredDatabaseId(snapshot: string): string {
  return `${RESTORED_DATABASE_PREFIX}${createHash("sha256").update(snapshot).digest("hex").slice(0, 8)}`;
}

/**
 * Why a deploy of the coworker's stack from this config would build a database other than the
 * one it holds, or undefined when it builds the same one. `held` is the logical ids of the
 * database instances the stack holds now. The restore guard tells them apart the same way, by
 * prefix (apps/coworker/src/restore-guard-lambda.ts).
 */
export function databaseMismatch(
  held: readonly string[],
  restoreFromSnapshot: string | undefined,
): string | undefined {
  if (held.length === 0) return undefined;
  const restored = held.some((id) => id.startsWith(RESTORED_DATABASE_PREFIX));
  if (restoreFromSnapshot === undefined) {
    return restored
      ? "the stack holds a database restored from a snapshot, but coworker.restoreFromSnapshot is unset"
      : undefined;
  }
  const wanted = restoredDatabaseId(restoreFromSnapshot);
  if (held.some((id) => id.startsWith(wanted))) return undefined;
  return restored
    ? `the stack holds a database restored from a snapshot other than coworker.restoreFromSnapshot ("${restoreFromSnapshot}")`
    : `coworker.restoreFromSnapshot names "${restoreFromSnapshot}", but the stack holds a database that wasn't restored from it`;
}
