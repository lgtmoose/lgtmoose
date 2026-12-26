import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import { and, eq, getTableName, type SQL, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MIGRATIONS_FOLDER } from "./migrate.js";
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
import {
  type RepositoryRenamed,
  resolveTenantForInstallation,
  upsertTenantFromInstallation,
} from "./tenants.js";

const client = new PGlite({ extensions: { vector } });
const db = drizzle(client);

beforeAll(async () => {
  await migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });
}, 60_000);

afterAll(async () => {
  await client.close();
});

const LISTED = new Date("2026-12-20T10:00:00Z");
const RENAMED = new Date("2026-12-20T11:00:00Z");
const PER_PULL_REQUEST = [
  pullRequestDispatches,
  dispatchedExecutions,
  priorityReviewQueue,
  namedCheckOverrides,
  namedCheckDecisions,
  verifyRuns,
] as const;
let installation = 7600;

async function install(...repositories: { id: number; fullName: string }[]) {
  installation += 1;
  const githubInstallationId = installation;
  const { id: tenantId } = await upsertTenantFromInstallation(
    db,
    { githubInstallationId, login: "old", accountType: "Organization", repositories },
    () => LISTED,
  );
  const renamed: RepositoryRenamed[] = [];
  const rename = async (repo: string, githubRepoId: number) => {
    const decision = await resolveTenantForInstallation(db, {
      githubInstallationId,
      repo,
      githubRepoId,
      eventAt: RENAMED,
      onRenamed: (one) => renamed.push(one),
    });
    expect(decision.allowed).toBe(true);
  };
  return { tenantId, rename, renamed };
}

/** A row in every table that goes by a repository's name, for one pull request of `repo`. */
async function seed(tenantId: string, repo: string, number = 1) {
  const lower = repo.toLowerCase();
  const pr = { tenantId, repo: lower, prNumber: number };
  const check = { ...pr, name: "docs", instruction: "Docs?", mode: "error" };
  const [pull] = await db
    .insert(pullRequests)
    .values({
      tenantId,
      installationId: 1,
      repo,
      number,
      author: "dev",
      headSha: "h",
      baseSha: "b",
    })
    .returning({ id: pullRequests.id });
  await db
    .insert(pullRequestDispatches)
    .values({ tenantId, repo: lower, number, lastEventAt: LISTED });
  await db.insert(dispatchedExecutions).values({
    executionArn: `arn:${tenantId}:${lower}:${number}`,
    tenantId,
    repo: lower,
    number,
    headSha: "h",
    eventAt: LISTED,
  });
  await db.insert(priorityReviewQueue).values({
    ...pr,
    lane: 1,
    installationId: 1,
    headSha: "h",
    actor: "dev",
    deliveryId: "d",
    jobPayload: { repo, prNumber: number },
  });
  await db.insert(namedCheckOverrides).values({ ...check, login: "dev" });
  await db
    .insert(namedCheckDecisions)
    .values({ ...check, headSha: "h", base: "b", result: "fail", overridden: true });
  await db.insert(verifyRuns).values({
    ...pr,
    headSha: "h",
    baseRef: "main",
    configSha: "c",
    requestedBy: "dev",
    requestKey: "1",
    environment: "staging",
    setup: {},
    blocking: true,
    status: "queued",
  });
  await db.insert(spendLedger).values({
    ...pr,
    runId: crypto.randomUUID(),
    month: "2026-12",
    day: "2026-12-20",
    costUsd: "1",
    batches: 1,
  });
  return pull?.id;
}

async function learn(tenantId: string, scope: string, sourceRepo: string, comment: number) {
  const [org = "", name] = scope.split("/");
  await db.insert(learnings).values({
    tenantId,
    org,
    repo: name === undefined ? null : scope,
    kind: "convention",
    text: `${comment}`,
    sourceRepo,
    sourceCommentId: comment,
    author: "dev",
    authorPermission: "write",
  });
}

/** `scope from source`, in the order they were made. */
const learned = async (tenantId: string) =>
  (await db.select().from(learnings).where(eq(learnings.tenantId, tenantId)))
    .toSorted((a, b) => (a.sourceCommentId ?? 0) - (b.sourceCommentId ?? 0))
    .map((row) => `${row.org} ${row.repo ?? "all"} from ${row.sourceRepo ?? "none"}`);

const reposIn = async (table: { tenantId: unknown }, tenantId: string) => {
  const name = sql.identifier(getTableName(table as never));
  const query: SQL = sql`select repo from ${name} where tenant_id = ${tenantId} order by repo`;
  return (await db.execute<{ repo: string }>(query)).rows.map((row) => row.repo);
};

describe("what's stored under a renamed repository's old name (NIC-2510)", () => {
  it("moves with it, for that repository of that tenant only", async () => {
    const t = await install({ id: 1, fullName: "Old/A" }, { id: 2, fullName: "Old/B" });
    const other = await install({ id: 1, fullName: "Old/A" });
    const pull = await seed(t.tenantId, "Old/A");
    await seed(t.tenantId, "Old/B");
    await seed(other.tenantId, "Old/A");

    await t.rename("Old/New-A", 1);

    expect(t.renamed).toEqual([
      { tenantId: t.tenantId, from: "old/a", to: "Old/New-A", carriedOver: true },
    ]);
    // Its findings and runs hang off this row, which is the same one.
    const [moved] = await db
      .select({ repo: pullRequests.repo })
      .from(pullRequests)
      .where(eq(pullRequests.id, pull ?? ""));
    expect(moved?.repo).toBe("Old/New-A");
    expect(await reposIn(pullRequests, t.tenantId)).toEqual(["Old/B", "Old/New-A"]);
    expect(await reposIn(pullRequests, other.tenantId)).toEqual(["Old/A"]);
    for (const table of [...PER_PULL_REQUEST, spendLedger]) {
      expect([getTableName(table), await reposIn(table, t.tenantId)]).toEqual([
        getTableName(table),
        ["old/b", "old/new-a"],
      ]);
      expect(await reposIn(table, other.tenantId)).toEqual(["old/a"]);
    }
    const queued = await db
      .select({ payload: priorityReviewQueue.jobPayload })
      .from(priorityReviewQueue)
      .where(eq(priorityReviewQueue.tenantId, t.tenantId))
      .orderBy(priorityReviewQueue.repo);
    expect(queued.map(({ payload }) => payload.repo)).toEqual(["Old/B", "Old/New-A"]);
  });

  it("leaves pull requests where they are when the new name has some, and says so", async () => {
    const t = await install({ id: 1, fullName: "old/a" });
    await seed(t.tenantId, "old/a");
    await seed(t.tenantId, "old/used", 7);

    await t.rename("old/used", 1);

    expect(t.renamed).toEqual([expect.objectContaining({ carriedOver: false })]);
    for (const table of [pullRequests, ...PER_PULL_REQUEST]) {
      expect(await reposIn(table, t.tenantId)).toEqual(["old/a", "old/used"]);
    }
    // Spend only adds up.
    expect(await reposIn(spendLedger, t.tenantId)).toEqual(["old/used", "old/used"]);
  });

  it("moves one record of a pull request that has two, and a row whose place is taken not", async () => {
    const t = await install({ id: 1, fullName: "old/a" });
    await seed(t.tenantId, "Old/A");
    const values = { tenantId: t.tenantId, installationId: 1, number: 1, author: "dev" };
    await db.insert(pullRequests).values({ ...values, repo: "old/a", headSha: "h", baseSha: "b" });
    await db
      .insert(pullRequestDispatches)
      .values({ tenantId: t.tenantId, repo: "old/z", number: 1, lastEventAt: RENAMED });

    await t.rename("Old/Z", 1);

    expect(await reposIn(pullRequests, t.tenantId)).toEqual(["Old/Z", "old/a"]);
    expect(await reposIn(pullRequestDispatches, t.tenantId)).toEqual(["old/a", "old/z"]);
    expect(await reposIn(namedCheckOverrides, t.tenantId)).toEqual(["old/z"]);
  });

  it("moves the record a run would use: the reviewed one, GitHub's spelling, the newest", async () => {
    const t = await install({ id: 1, fullName: "old/a" });
    const values = { tenantId: t.tenantId, installationId: 1, headSha: "h", baseSha: "b" };
    const id = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
    // Of each pull request's two, the one to move is second, with the higher ID but for the last.
    await db.insert(pullRequests).values([
      { ...values, number: 1, id: id(1), repo: "Old/A", author: "newer", updatedAt: RENAMED },
      {
        ...values,
        number: 1,
        id: id(2),
        repo: "old/a",
        author: "reviewed",
        lastReviewedSha: "h",
        updatedAt: LISTED,
      },
      { ...values, number: 2, id: id(3), repo: "old/a", author: "newer", updatedAt: RENAMED },
      { ...values, number: 2, id: id(4), repo: "Old/A", author: "capitals", updatedAt: LISTED },
      { ...values, number: 3, id: id(5), repo: "Old/A", author: "older", updatedAt: LISTED },
      { ...values, number: 3, id: id(6), repo: "OLD/a", author: "newer", updatedAt: RENAMED },
      { ...values, number: 4, id: id(8), repo: "Old/A", author: "higher ID", updatedAt: LISTED },
      { ...values, number: 4, id: id(7), repo: "OLD/a", author: "lower ID", updatedAt: LISTED },
    ]);

    await t.rename("Old/Z", 1);

    const moved = await db
      .select({ author: pullRequests.author })
      .from(pullRequests)
      .where(and(eq(pullRequests.tenantId, t.tenantId), eq(pullRequests.repo, "Old/Z")))
      .orderBy(pullRequests.number);
    expect(moved.map(({ author }) => author)).toEqual([
      "reviewed",
      "capitals",
      "newer",
      "lower ID",
    ]);
  });

  it("rewrites the job of a queued review only", async () => {
    const t = await install({ id: 1, fullName: "old/a" });
    await seed(t.tenantId, "old/a", 1);
    await seed(t.tenantId, "old/a", 2);
    const ofTenant = eq(priorityReviewQueue.tenantId, t.tenantId);
    await db
      .update(priorityReviewQueue)
      .set({ status: "dispatched" })
      .where(and(ofTenant, eq(priorityReviewQueue.prNumber, 2)));

    await t.rename("Old/Z", 1);

    const jobs = await db
      .select({ repo: priorityReviewQueue.repo, payload: priorityReviewQueue.jobPayload })
      .from(priorityReviewQueue)
      .where(ofTenant)
      .orderBy(priorityReviewQueue.prNumber);
    // One sent already stays as it was sent.
    expect(jobs.map(({ repo, payload }) => [repo, payload.repo])).toEqual([
      ["old/z", "Old/Z"],
      ["old/z", "old/a"],
    ]);
  });

  it("moves the repository's learnings, and the organization's only when it was renamed", async () => {
    const t = await install({ id: 1, fullName: "old/a" }, { id: 2, fullName: "old/b" });
    await learn(t.tenantId, "old/a", "old/a", 1);
    await learn(t.tenantId, "old", "old/a", 2);
    await learn(t.tenantId, "old", "old/b", 3);
    await learn(t.tenantId, "old/b", "old/b", 4);

    await t.rename("old/z", 1);
    expect(await learned(t.tenantId)).toEqual([
      "old old/z from old/z",
      "old all from old/z",
      "old all from old/b",
      "old old/b from old/b",
    ]);

    await t.rename("new/b", 2);
    expect(await learned(t.tenantId)).toEqual([
      "old old/z from old/z",
      "new all from old/z",
      "new all from new/b",
      "new new/b from new/b",
    ]);
  });

  it("leaves a learning whose comment is stored under the new name too", async () => {
    const t = await install({ id: 1, fullName: "old/a" });
    await learn(t.tenantId, "old/a", "old/a", 1);
    await learn(t.tenantId, "old/z", "old/z", 1);
    await t.rename("old/z", 1);
    expect((await learned(t.tenantId)).toSorted()).toEqual([
      "old old/a from old/a",
      "old old/z from old/z",
    ]);
  });
});
