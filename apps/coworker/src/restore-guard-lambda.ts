import { createHash } from "node:crypto";

import { CloudFormationClient, paginateListStackResources } from "@aws-sdk/client-cloudformation";
import type { CloudFormationCustomResourceEvent } from "aws-lambda";

/** The guard records nothing: it reads the stack each time, so its physical id never changes. */
export const GUARD_ID = "coworker-restore-guard";
/** The start of a restored database's logical id (`restoredDatabaseId` in the coworker stack). */
const RESTORED_PREFIX = "RestoredDatabase";

/** The logical id prefix of a database restored from `snapshot`, as the coworker stack names it. */
export type RestoredId = (snapshot: string) => string;

export interface RestoreGuardDeps {
  /** The logical ids of the database instances the stack holds now. */
  databases(stackId: string): Promise<string[]>;
  restoredId: RestoredId;
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined;
}

/**
 * Why a deploy must not go ahead (NIC-1730), or undefined when it may. `databases` are the logical
 * ids of the database instances the stack holds now, and `databaseId` the one this deploy wants.
 *
 * A deploy that wants a database the stack holds builds nothing: a later deploy of the same
 * restore, or a rollback, which goes back to the database it still holds. One that wants a new
 * database while the stack holds a restored one would replace it, with an empty database or
 * another restore, losing every row written since that restore. It goes ahead only when
 * `replaceRestoredDatabase` names the snapshot that database was restored from, exactly as written.
 */
export function refusal(
  props: Record<string, unknown>,
  databases: readonly string[],
  restoredId: RestoredId,
  stackName = "<the coworker stack>",
): string | undefined {
  const wanted = text(props.databaseId);
  if (wanted === undefined || databases.includes(wanted)) return undefined;
  const restored = databases.filter((id) => id.startsWith(RESTORED_PREFIX));
  if (restored.length === 0) return undefined;
  if (restored.length > 1) {
    // One confirmation can't name two snapshots: a rollback left both in the stack.
    return (
      `The coworker stack holds two databases restored from snapshots (${restored.join(" and ")}), ` +
      "so this deploy can't replace them. Follow the checks for both databases in step 4 of docs/coworker-restore.md before you deploy again."
    );
  }
  const confirmed = text(props.replaceRestoredDatabase);
  if (confirmed !== undefined && restored[0]!.startsWith(restoredId(confirmed))) return undefined;
  // Where to find the text it needs: the snapshot the restored database's template names.
  const findIt = `The text is the DBSnapshotIdentifier of ${restored.join(" and ")} in \`aws cloudformation get-template --stack-name ${stackName}\`.`;
  const mismatch =
    confirmed === undefined
      ? ""
      : ` coworker.replaceRestoredDatabase is "${confirmed}", but it must name the snapshot the current database was restored from (the one being replaced), not a new one.`;
  const snapshot = text(props.restoredFromSnapshot);
  const replacement =
    snapshot === undefined
      ? "an empty database"
      : `a database restored from the snapshot "${snapshot}"`;
  return (
    `The coworker's database was restored from a snapshot, and this deploy would replace it with ${replacement}, ` +
    "losing every row written since that restore (see docs/coworker-restore.md). " +
    "Put coworker.restoreFromSnapshot back exactly as it was at that restore, or, to replace that database, " +
    "set coworker.replaceRestoredDatabase to that text and deploy again." +
    mismatch +
    ` ${findIt}`
  );
}

/**
 * The restore guard (NIC-1730), a custom resource the coworker's database depends on. Before a
 * deploy builds a database, it reads which database instances the stack holds, and fails a deploy
 * that would replace a restored one unless `replaceRestoredDatabase` confirms it.
 */
export function createRestoreGuardHandler(deps: RestoreGuardDeps) {
  return async (
    event: CloudFormationCustomResourceEvent,
  ): Promise<{ PhysicalResourceId: string }> => {
    if (event.RequestType === "Delete") return { PhysicalResourceId: event.PhysicalResourceId };
    const reason = refusal(
      event.ResourceProperties,
      await deps.databases(event.StackId),
      deps.restoredId,
      stackNameOf(event.StackId),
    );
    if (reason !== undefined) throw new Error(reason);
    return { PhysicalResourceId: GUARD_ID };
  };
}

/**
 * The database instances in the stack now, whatever state they are in, except deleted ones. It
 * lists every page: DescribeStackResources would stop at 100 resources.
 */
export async function stackDatabases(
  client: CloudFormationClient,
  stackId: string,
): Promise<string[]> {
  const ids: string[] = [];
  for await (const page of paginateListStackResources({ client }, { StackName: stackId })) {
    for (const r of page.StackResourceSummaries ?? []) {
      if (r.ResourceType === "AWS::RDS::DBInstance" && r.ResourceStatus !== "DELETE_COMPLETE") {
        ids.push(r.LogicalResourceId ?? "");
      }
    }
  }
  return ids;
}

/**
 * The start of the logical id the coworker stack gives a database restored from `snapshot`; it
 * copies `restoredDatabaseId` in infra/cdk/lib/coworker-stack.ts, and both tests pin one value.
 */
export function restoredDatabaseId(snapshot: string): string {
  return `${RESTORED_PREFIX}${createHash("sha256").update(snapshot).digest("hex").slice(0, 8)}`;
}

/** The stack's name, from its id (`arn:aws:cloudformation:<region>:<account>:stack/<name>/<uuid>`). */
export function stackNameOf(stackId: string): string | undefined {
  return /:stack\/([^/]+)\//.exec(stackId)?.[1];
}

/** The Lambda entry point. */
export const handler = createRestoreGuardHandler({
  databases: (stackId) => stackDatabases(new CloudFormationClient({}), stackId),
  restoredId: restoredDatabaseId,
});
