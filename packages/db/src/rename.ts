import { getTableName, sql } from "drizzle-orm";
import {
  dispatchedExecutions,
  learnings,
  namedCheckDecisions,
  namedCheckOverrides,
  priorityReviewQueue,
  pullRequestDispatches,
  pullRequests,
  spendLedger,
  verifyRuns,
} from "./schema.js";
import type { Database } from "./usage.js";

/**
 * What goes by a repository's name and a pull request's number, with the columns that make a row
 * unique beside the name. The names in them are lower case.
 */
const PER_PULL_REQUEST = [
  { table: pullRequestDispatches, unique: ["number"] },
  { table: dispatchedExecutions, unique: [] },
  { table: priorityReviewQueue, unique: ["pr_number", "head_sha", "lane"] },
  { table: namedCheckOverrides, unique: ["pr_number", "name"] },
  { table: namedCheckDecisions, unique: ["pr_number", "name"] },
  { table: verifyRuns, unique: ["pr_number", "request_key", "app"] },
];

const ownerOf = (repo: string) => repo.split("/")[0] ?? "";

/**
 * Moves what a tenant has stored under a repository's old name to its new one (NIC-2510), in the
 * transaction that moves its `tenant_repositories` row. That row is locked meanwhile, and the
 * prepare step locks it before it records a pull request.
 *
 * The pull requests' history (findings and runs hang off `pull_requests.id`) stays where it is
 * when the new name has pull requests already: they may be another repository's. Returns whether it
 * moved. Learnings and spend always move: they add up, and nothing under the new name changes.
 *
 * `to` is spelled as GitHub spells it, as `pull_requests` keeps it.
 */
export async function carryOverRename(
  tx: Database,
  tenantId: string,
  from: string,
  to: string,
): Promise<boolean> {
  const oldName = from.toLowerCase();
  const newName = to.toLowerCase();
  const taken = await tx
    .select({ id: pullRequests.id })
    .from(pullRequests)
    .where(sql`${pullRequests.tenantId} = ${tenantId} and lower(${pullRequests.repo}) = ${newName}`)
    .limit(1);
  const moves = taken.length === 0;
  if (moves) {
    // One row for each pull request, its record (`recordFirst`): an old bug left some with two.
    await tx.execute(sql`
      update pull_requests set repo = ${to} where id in (
        select distinct on (number) id from pull_requests
        where tenant_id = ${tenantId} and lower(repo) = ${oldName}
        order by number, last_reviewed_sha is null, repo = lower(repo), updated_at desc, id
      )`);
    // A queued job starts with the name in its payload.
    await tx.execute(sql`
      update priority_review_queue set job_payload = job_payload || jsonb_build_object('repo', ${to}::text)
      where tenant_id = ${tenantId} and repo = ${oldName} and status = 'queued'`);
    for (const { table, unique } of PER_PULL_REQUEST) {
      await rename(tx, tenantId, getTableName(table), unique, oldName, newName);
    }
  }
  await rename(tx, tenantId, getTableName(spendLedger), [], oldName, newName);
  // A tenant is one GitHub account's installation, so another owner is that account's new name: a
  // repository moved to another account comes with that account's installation, or none.
  const oldOwner = ownerOf(oldName);
  const newOwner = ownerOf(newName);
  await tx.execute(sql`
    update ${learnings} as l set
      org = case when l.org = ${oldOwner} then ${newOwner} else l.org end,
      repo = case when l.repo = ${oldName} then ${newName} else l.repo end,
      source_repo = case when l.source_repo = ${oldName} then ${newName} else l.source_repo end
    where l.tenant_id = ${tenantId}
      and (l.repo = ${oldName} or l.source_repo = ${oldName}
        or (l.repo is null and l.org = ${oldOwner} and l.org <> ${newOwner}))
      and not exists (
        select 1 from ${learnings} as n
        where n.tenant_id = l.tenant_id and n.source_repo = ${newName}
          and n.source_comment_id = l.source_comment_id and n.id <> l.id
      )`);
  return moves;
}

/** Renames a table's rows, but one whose place under the new name is taken. */
async function rename(
  tx: Database,
  tenantId: string,
  tableName: string,
  unique: readonly string[],
  from: string,
  to: string,
): Promise<void> {
  const table = sql.identifier(tableName);
  const same = unique.map(
    (name) => sql` and n.${sql.identifier(name)} = t.${sql.identifier(name)}`,
  );
  const free = sql` and not exists (select 1 from ${table} as n
    where n.tenant_id = t.tenant_id and n.repo = ${to}${sql.join(same)})`;
  await tx.execute(sql`
    update ${table} as t set repo = ${to}
    where t.tenant_id = ${tenantId} and t.repo = ${from}${unique.length === 0 ? sql`` : free}`);
}
