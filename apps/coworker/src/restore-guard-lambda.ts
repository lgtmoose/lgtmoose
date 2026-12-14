import type { CloudFormationCustomResourceEvent } from "aws-lambda";

/** The prefix of the guard's physical id; the rest is the snapshot it accepted, or `none`. */
const ID_PREFIX = "coworker-restore-guard:";
const NONE = "none";

/** The physical id that records `snapshot` as the one the stack's database was restored from. */
export function guardId(snapshot: string | undefined): string {
  return `${ID_PREFIX}${snapshot === undefined || snapshot === "" ? NONE : snapshot}`;
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined;
}

/**
 * Why a deploy must not go ahead (NIC-1730), or undefined when it may. The stack's database was
 * restored from the snapshot the guard last accepted, which its physical id records. A deploy that
 * names another snapshot, or none, would replace that database with another restore or an empty
 * one, losing every row written since the restore. It goes ahead only when
 * `replaceRestoredDatabase` names the snapshot being replaced.
 *
 * A rollback sends the guard the properties it had before, so going back to the snapshot the
 * previous properties confirmed replacing is allowed: the database it names is the one the
 * rollback keeps. A failed update leaves the physical id as it was, so its rollback matches it.
 */
export function refusal(event: CloudFormationCustomResourceEvent): string | undefined {
  if (event.RequestType !== "Update") return undefined;
  const accepted = event.PhysicalResourceId.startsWith(ID_PREFIX)
    ? event.PhysicalResourceId.slice(ID_PREFIX.length)
    : NONE;
  const wanted = text(event.ResourceProperties.restoredFromSnapshot);
  if (accepted === NONE || wanted === accepted) return undefined;
  if (text(event.ResourceProperties.replaceRestoredDatabase) === accepted) return undefined;
  if (
    wanted !== undefined &&
    text(event.OldResourceProperties.replaceRestoredDatabase) === wanted
  ) {
    return undefined;
  }
  const replacement =
    wanted === undefined
      ? "an empty database"
      : `the database restored from the snapshot "${wanted}"`;
  return (
    `The coworker's database was restored from the snapshot "${accepted}", and this deploy would replace it with ${replacement}, ` +
    "losing every row written since that restore (see docs/coworker-restore.md). " +
    `Put coworker.restoreFromSnapshot back to "${accepted}", or, to replace that database, set coworker.replaceRestoredDatabase to "${accepted}" and deploy again.`
  );
}

/**
 * The restore guard (NIC-1730), a custom resource the coworker's database depends on. It fails a
 * deploy that would replace a restored database, before CloudFormation builds the new one.
 */
export async function handler(
  event: CloudFormationCustomResourceEvent,
): Promise<{ PhysicalResourceId: string }> {
  if (event.RequestType === "Delete") return { PhysicalResourceId: event.PhysicalResourceId };
  const reason = refusal(event);
  if (reason !== undefined) throw new Error(reason);
  return { PhysicalResourceId: guardId(text(event.ResourceProperties.restoredFromSnapshot)) };
}
