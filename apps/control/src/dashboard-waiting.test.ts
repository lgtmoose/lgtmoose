import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import { pullRequestDispatches, reviewRuns } from "@lgtmoose/db";
import { MIGRATIONS_FOLDER } from "@lgtmoose/db/migrate";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { drizzleRunStore } from "./aws.js";
import type { DashboardSession } from "./dashboard-store.js";
import { drizzleWaitingStore, listWaiting } from "./dashboard-waiting.js";
import { drizzleReconcileStore } from "./reconcile-aws.js";

const client = new PGlite({ extensions: { vector } });
const db = drizzle(client);
const runs = drizzleRunStore(db);
const store = drizzleWaitingStore(db);

beforeAll(async () => {
  await migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });
}, 60_000);

afterAll(async () => {
  await client.close();
});

const X = "1".repeat(40);
const Y = "2".repeat(40);

let executions = 0;
async function turnedAway(
  repo: string,
  number: number,
  head: string,
  at: string,
  reason: Parameters<typeof runs.turnAwayRun>[1] = "credentials_required",
) {
  executions += 1;
  const run = await runs.startRun({
    installationId: 5,
    repo,
    number,
    author: `dev${number}`,
    authorId: 1000 + number,
    headSha: head,
    baseSha: "b".repeat(40),
    executionArn: `arn:waiting-${executions}`,
    eventAt: new Date(at),
  });
  await runs.turnAwayRun(run.runId, reason);
  return run;
}

function session(overrides: Partial<DashboardSession> = {}): DashboardSession {
  return {
    login: "lead",
    orgs: ["acme"],
    repos: ["acme/app", "other/lib"],
    writeRepos: [],
    ownerOrgs: ["acme"],
    expiresAt: new Date("2026-12-31T00:00:00Z"),
    ...overrides,
  };
}

describe("waiting on credentials", () => {
  beforeAll(async () => {
    // #1 waits since its first turned-away run.
    await turnedAway("Acme/App", 1, X, "2026-11-14T10:00:00Z");
    await turnedAway("Acme/App", 1, Y, "2026-11-14T11:00:00Z");
    // #2 waited, then waits for CI instead: not listed.
    await turnedAway("Acme/App", 2, X, "2026-11-14T10:00:00Z");
    await turnedAway("Acme/App", 2, Y, "2026-11-14T11:00:00Z", "checks");
    // #10 waits; a push its trigger then turned away (`label_once` used the label up) leaves it
    // waiting, since the first.
    await turnedAway("Acme/App", 10, X, "2026-11-14T10:30:00Z");
    await turnedAway("Acme/App", 10, Y, "2026-11-14T11:00:00Z", "trigger");
    // #5 waits; a later run for replies the gate turned away leaves it waiting, since the first.
    await turnedAway("Acme/App", 5, X, "2026-11-14T09:00:00Z");
    await turnedAway("Acme/App", 5, X, "2026-11-14T09:30:00Z", "conversation_credentials");
    await turnedAway("Acme/App", 5, X, "2026-11-14T12:00:00Z");
    await turnedAway("Acme/App", 5, X, "2026-11-14T13:00:00Z", "conversation_credentials");
    // A superseded run and a label that isn't a trigger decide nothing either: still since 09:00.
    const stale = await runs.startRun({
      installationId: 5,
      repo: "Acme/App",
      number: 5,
      author: "dev5",
      authorId: 1005,
      headSha: Y,
      baseSha: "b".repeat(40),
      executionArn: "arn:waiting-stale",
      eventAt: new Date("2026-11-14T10:00:00Z"),
    });
    await runs.supersedeRun(stale.runId);
    await turnedAway("Acme/App", 5, X, "2026-11-14T11:00:00Z", "not_a_trigger");
    await turnedAway("Acme/App", 5, X, "2026-11-14T11:30:00Z", "credentials_reviewed_head");
    // #7 was reviewed; a review command on its head then turned away isn't a wait.
    await turnedAway("Acme/App", 7, X, "2026-11-14T10:00:00Z", "trigger");
    await turnedAway("Acme/App", 7, X, "2026-11-14T11:00:00Z", "credentials_reviewed_head");
    // #6 waits for a trigger (a run that didn't wait on credentials); a reply then turned away
    // doesn't make it wait.
    await turnedAway("Acme/App", 6, X, "2026-11-14T10:00:00Z", "trigger");
    await turnedAway("Acme/App", 6, X, "2026-11-14T11:00:00Z", "conversation_credentials");
    // #3 waits, but it's closed.
    await turnedAway("Acme/App", 3, X, "2026-11-14T10:00:00Z");
    await db
      .insert(pullRequestDispatches)
      .values({ repo: "acme/app", number: 3, lastEventAt: new Date(), closedAt: new Date() });
    // #8 waited, but the reconciler queued its review once the author stored a credential: as
    // the reconciler, the list goes by that.
    const requeued = await turnedAway("Acme/App", 8, X, "2026-11-14T10:00:00Z");
    const reconciler = drizzleReconcileStore(db);
    await reconciler.credentialsRequeued?.(requeued.runId);
    // #9 waits, but the reconciler last saw it as a draft (or skip-labelled): left out, as the
    // reconciler leaves it.
    const draft = await turnedAway("Acme/App", 9, X, "2026-11-14T10:00:00Z");
    await reconciler.markOutOfReview?.(draft.pullRequestId, true);
    // In a repository of an org the viewer doesn't own.
    await turnedAway("other/lib", 4, X, "2026-11-14T10:00:00Z");
  });

  it("lists open PRs whose newest run waits on credentials, with since when", async () => {
    const pulls = await store.waitingOnCredentials(["acme/app"], 10);
    // Since its first turned-away run's event, as the runs are ordered, not when it was written.
    expect(pulls).toEqual([
      {
        repo: "Acme/App",
        number: 5,
        author: "dev5",
        authorId: 1005,
        since: new Date("2026-11-14T09:00:00Z"),
      },
      {
        repo: "Acme/App",
        number: 1,
        author: "dev1",
        authorId: 1001,
        since: new Date("2026-11-14T10:00:00Z"),
      },
      {
        repo: "Acme/App",
        number: 10,
        author: "dev10",
        authorId: 1010,
        since: new Date("2026-11-14T10:30:00Z"),
      },
    ]);
  });

  it("shows owners their orgs' repositories only, and nobody else anything", async () => {
    const owner = JSON.parse((await listWaiting({ waiting: store }, session())).body) as {
      scope: string;
      pulls: { number: number; since: string }[];
    };
    expect(owner.scope).toBe("owner");
    expect(owner.pulls.map((pull) => pull.number)).toEqual([5, 1, 10]);
    const member = JSON.parse(
      (await listWaiting({ waiting: store }, session({ ownerOrgs: [] }))).body,
    ) as { scope: string; pulls: unknown[] };
    expect(member).toEqual({ scope: "self", available: true, pulls: [] });
  });
});

describe("runs that share an event time (NIC-2155)", () => {
  const AT = "2026-11-14T10:00:00Z";
  const reconciler = drizzleReconcileStore(db);
  const recordedAt = (run: { runId: string }, at: string) =>
    db
      .update(reviewRuns)
      .set({ createdAt: new Date(at) })
      .where(eq(reviewRuns.id, run.runId));

  it("doesn't list a PR reviewed, or skipped, by the run recorded last", async () => {
    for (const number of [1, 2]) {
      const waits = await turnedAway("Acme/Done", number, X, AT);
      await recordedAt(waits, "2026-11-14T10:00:05Z");
    }
    const reviewed = await runs.startRun({
      installationId: 5,
      repo: "Acme/Done",
      number: 1,
      author: "dev1",
      authorId: 1001,
      headSha: X,
      baseSha: "b".repeat(40),
      executionArn: "arn:waiting-reviewed",
      eventAt: new Date(AT),
    });
    await runs.succeedRun(reviewed.runId, {
      filesDone: 1,
      costUsd: undefined,
      headSha: X,
      statusLabel: "LGTM",
      summaryCommentId: 10,
      review: { event: "APPROVE", id: 100 },
    });
    await recordedAt(reviewed, "2026-11-14T10:20:00Z");
    const skipped = await turnedAway("Acme/Done", 2, X, AT, "bot_or_fork");
    await recordedAt(skipped, "2026-11-14T10:20:00Z");

    expect(await store.waitingOnCredentials(["acme/done"], 10)).toEqual([]);
    expect(await reconciler.waitingOnCredentials?.("acme/done", [1, 2])).toEqual(new Map());
    expect(await reconciler.skippedHeads?.("acme/done", [1, 2])).toEqual(new Map([[2, X]]));
  });

  it("still lists a PR the run recorded last leaves waiting, since that run", async () => {
    await turnedAway("Acme/Waits", 1, X, "2026-11-14T08:00:00Z");
    const checks = await turnedAway("Acme/Waits", 1, X, AT, "checks");
    await recordedAt(checks, "2026-11-14T10:00:05Z");
    const waits = await turnedAway("Acme/Waits", 1, X, AT);
    await recordedAt(waits, "2026-11-14T10:20:00Z");

    const pulls = await store.waitingOnCredentials(["acme/waits"], 10);
    expect(pulls).toMatchObject([{ number: 1, since: new Date(AT) }]);
    const queued = await reconciler.waitingOnCredentials?.("acme/waits", [1]);
    expect(queued?.get(1)).toMatchObject({ runId: waits.runId, waitsFor: "review" });
  });
});
