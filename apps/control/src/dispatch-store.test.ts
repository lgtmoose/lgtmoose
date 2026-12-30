import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import {
  dispatchedExecutions,
  findingEvents,
  findings,
  listTenantRepositories,
  pullRequestDispatches,
  pullRequests,
  reviewRuns,
  tenants,
} from "@lgtmoose/db";
import { MIGRATIONS_FOLDER } from "@lgtmoose/db/migrate";
import { and, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  drizzleChecksWaits,
  drizzleDispatchStore,
  drizzleInstallationStore,
} from "./dispatch-aws.js";
import type { Carried } from "./job.js";
import { drizzleReconcileStore } from "./reconcile-aws.js";

// The migrations create the vector extension (for learnings).
const client = new PGlite({ extensions: { vector } });
const db = drizzle(client);
const store = drizzleDispatchStore(db);
const T1 = new Date("2026-11-14T00:00:01.000Z");
const T2 = new Date("2026-11-14T00:00:02.000Z");
const T3 = new Date("2026-11-14T00:00:03.000Z");

/** Rows as JSON, for an order-independent comparison. */
const byJson = (a: unknown, b: unknown) => JSON.stringify(a).localeCompare(JSON.stringify(b));

// PGlite starts slowly, and more slowly while turbo runs other packages alongside.
beforeAll(async () => {
  await migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });
}, 60_000);

afterAll(async () => {
  await client.close();
});

async function run(
  number: number,
  executionArn: string,
  headSha: string,
  status: "running" | "succeeded" | "covered" | "superseded" | "turned_away",
) {
  const [pull] = await db
    .insert(pullRequests)
    .values({ installationId: 1, repo: "Acme/Shop", number, author: "dev", headSha, baseSha: "b" })
    .returning({ id: pullRequests.id });
  if (pull === undefined) throw new Error("no pull request");
  const [row] = await db
    .insert(reviewRuns)
    .values({ pullRequestId: pull.id, headSha, kind: "first", status, executionArn })
    .returning({ id: reviewRuns.id });
  if (row === undefined) throw new Error("no run");
  return row.id;
}

describe("drizzleDispatchStore", () => {
  it("keeps the newest event per PR, case-insensitively, and whether it closed the PR", async () => {
    expect(await store.latest("acme/shop", 1)).toBeUndefined();
    await store.advance("Acme/Shop", 1, T1, false);
    expect(await store.latest("acme/shop", 1)).toEqual({ eventAt: T1, closed: false });
    await store.advance("acme/shop", 1, T2, true);
    expect(await store.latest("ACME/shop", 1)).toEqual({ eventAt: T2, closed: true });
    expect(await store.latest("acme/shop", 2)).toBeUndefined();
  });

  it("keeps the head of the PR's newest event, and the request a later record adds (NIC-1204)", async () => {
    await store.advance("acme/shop", 7, T1, false, "a");
    await store.advance("acme/shop", 7, T2, false);
    expect(await store.latest("acme/shop", 7)).toEqual({
      eventAt: T2,
      closed: false,
      headSha: "a",
    });
    await store.advance("acme/shop", 7, T3, false, "b");
    expect((await store.latest("acme/shop", 7))?.headSha).toBe("b");
    // An execution recorded again is left as it is: what a duplicate asks for is merged apart.
    const request: Carried = { command: { kind: "review", actor: "lead" }, labels: [] };
    await store.record("acme/shop", 7, {
      executionArn: "arn:q",
      headSha: "b",
      eventAt: T3,
      request,
    });
    await store.record("acme/shop", 7, { executionArn: "arn:q", headSha: "b", eventAt: T3 });
    expect(await store.unstopped("acme/shop", 7)).toEqual([
      { executionArn: "arn:q", headSha: "b", eventAt: T3, request },
    ]);
  });

  it("merges what duplicates ask for: the stronger command, every label (NIC-1204)", async () => {
    await store.record("acme/shop", 8, { executionArn: "arn:eb", headSha: "b", eventAt: T1 });
    const mergedOf = async () =>
      (await store.unstopped("acme/shop", 8)).find((e) => e.executionArn === "arn:eb")?.merged;
    const command: Carried = { command: { kind: "review", actor: "lead" }, labels: [] };
    await store.carry("arn:eb", command);
    // A label doesn't take the command's place, and is kept beside it.
    await store.carry("arn:eb", { labels: [{ label: "lgtmoose:review", actor: "dev" }] });
    // Another command as strong: the stored one stays. Then bug, after the review label.
    await store.carry("arn:eb", { command: { kind: "review", actor: "other" }, labels: [] });
    await store.carry("arn:eb", { labels: [{ label: "bug", actor: "dev" }] });
    expect(await mergedOf()).toEqual({
      command: { kind: "review", actor: "lead" },
      // The stored first, then the new.
      labels: [
        { label: "lgtmoose:review", actor: "dev" },
        { label: "bug", actor: "dev" },
      ],
    });
    // A full review is stronger.
    await store.carry("arn:eb", { command: { kind: "full_review", actor: "dev" }, labels: [] });
    expect((await mergedOf())?.command).toEqual({ kind: "full_review", actor: "dev" });
  });

  it("remembers every command delivery it handled (NIC-1204)", async () => {
    await store.advance("acme/shop", 10, T1, false, "a");
    expect(await store.startedFor("acme/shop", 10, "c-1")).toBe(false);
    await store.noteDelivery("acme/shop", 10, "c-1");
    expect(await store.startedFor("acme/shop", 10, "c-1")).toBe(true);
    for (let n = 0; n < 60; n += 1) await store.noteDelivery("acme/shop", 10, `c-many-${n}`);
    // The newest ones are kept.
    expect(await store.startedFor("acme/shop", 10, "c-many-59")).toBe(true);
    expect(await store.startedFor("acme/shop", 10, "c-1")).toBe(false);
  });

  it("lists executions by event time, when recorded, then ARN (NIC-1204)", async () => {
    for (const executionArn of ["arn:o3", "arn:o1", "arn:o2"]) {
      await store.record("acme/shop", 13, { executionArn, headSha: "a", eventAt: T1 });
    }
    // Recorded in one instant: the ARN decides.
    await db
      .update(dispatchedExecutions)
      .set({ createdAt: T1 })
      .where(eq(dispatchedExecutions.number, 13));
    expect((await store.unstopped("acme/shop", 13)).map((e) => e.executionArn)).toEqual([
      "arn:o1",
      "arn:o2",
      "arn:o3",
    ]);
  });

  it("warns, then replaces, a merged request it can't read (NIC-1204)", async () => {
    await store.record("acme/shop", 14, { executionArn: "arn:bad", headSha: "a", eventAt: T1 });
    await db
      .update(dispatchedExecutions)
      .set({ mergedRequest: { labels: "not a list" } })
      .where(eq(dispatchedExecutions.executionArn, "arn:bad"));
    const lines: string[] = [];
    const write = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
      lines.push(String(chunk));
      return true;
    });
    const label: Carried = { labels: [{ label: "lgtmoose:review", actor: "dev" }] };
    try {
      await store.carry("arn:bad", label);
    } finally {
      write.mockRestore();
    }
    expect(
      lines.some((line) => line.includes("merged request unreadable") && line.includes("warn")),
    ).toBe(true);
    expect((await store.unstopped("acme/shop", 14))[0]?.merged).toEqual(label);
  });

  it("keeps the request an execution's job is (NIC-1204)", async () => {
    const request: Carried = { labels: [{ label: "lgtmoose:review", actor: "lead" }] };
    await store.record("acme/shop", 6, {
      executionArn: "arn:r",
      headSha: "a",
      eventAt: T1,
      request,
    });
    await store.record("acme/shop", 6, { executionArn: "arn:p", headSha: "b", eventAt: T2 });
    expect(await store.unstopped("acme/shop", 6)).toEqual(
      expect.arrayContaining([
        { executionArn: "arn:r", headSha: "a", eventAt: T1, request },
        { executionArn: "arn:p", headSha: "b", eventAt: T2 },
      ]),
    );
  });

  it("tells a run reviewing the head from one only answering the conversation (NIC-1204)", async () => {
    // Not recorded yet: queued, or waiting out its debounce (NIC-1209).
    expect(await store.runState("arn:none")).toBe("preparing");
    await run(11, "arn:u1", "h1", "running");
    const plan = (values: { filesTotal: number; reviewsCode: boolean | null }) =>
      db.update(reviewRuns).set(values).where(eq(reviewRuns.executionArn, "arn:u1"));
    // Still preparing: its trigger may yet turn it away, or keep it from the code.
    await plan({ filesTotal: 0, reviewsCode: null });
    expect(await store.runState("arn:u1")).toBe("preparing");
    // Past its take of the PR's replies, not planned yet: it takes no more (NIC-1288).
    await db
      .update(reviewRuns)
      .set({ repliesTakenAt: new Date() })
      .where(eq(reviewRuns.executionArn, "arn:u1"));
    expect(await store.runState("arn:u1")).toBe("taken");
    // Only judging replies or answering explains, past its prepare: it reviews no code.
    await plan({ filesTotal: 0, reviewsCode: false });
    expect(await store.runState("arn:u1")).toBe("conversation");
    // A review, even of an empty plan (nothing of the diff left to review).
    await plan({ filesTotal: 0, reviewsCode: true });
    expect(await store.runState("arn:u1")).toBe("reviewing");
    await run(91, "arn:u2", "h1", "succeeded");
    expect(await store.runState("arn:u2")).toBe("reviewing");
    // Its post done, a conversation-only run ends superseded: it reviews nothing.
    await run(92, "arn:u3", "h1", "superseded");
    expect(await store.runState("arn:u3")).toBe("waiting");
    // Turned away by its gate (NIC-1221): waiting, as a superseded run is.
    await run(93, "arn:u4", "h1", "turned_away");
    expect(await store.runState("arn:u4")).toBe("waiting");
  });

  it("lists a PR's executions until they're marked stopped; recording twice is a no-op", async () => {
    const one = { executionArn: "arn:e1", headSha: "a", eventAt: T1 };
    await store.record("Acme/Shop", 3, one);
    await store.record("acme/shop", 3, { ...one, headSha: "changed" });
    await store.record("acme/shop", 4, { executionArn: "arn:e2", headSha: "b", eventAt: T2 });
    expect(await store.unstopped("acme/shop", 3)).toEqual([one]);
    await store.markStopped("arn:e1");
    expect(await store.unstopped("acme/shop", 3)).toEqual([]);
  });

  it("supersedes only an unfinished run, and knows which heads were reviewed", async () => {
    const running = await run(5, "arn:r1", "h1", "running");
    const done = await run(6, "arn:r2", "h2", "succeeded");
    await store.supersedeRun("arn:r1");
    await store.supersedeRun("arn:r2");
    await store.supersedeRun("arn:none");
    const status = async (id: string) =>
      (await db.select().from(reviewRuns).where(eq(reviewRuns.id, id)))[0]?.status;
    expect(await status(running)).toBe("superseded");
    expect(await status(done)).toBe("succeeded");
    expect(await store.reviewed("Acme/Shop", 6, "h2")).toBe(true);
    // Whatever the job's spelling (NIC-2132).
    expect(await store.reviewed("acme/shop", 6, "h2")).toBe(true);
    expect(await store.reviewed("Acme/Shop", 5, "h1")).toBe(false);
    expect(await store.reviewed("Acme/Shop", 6, "other")).toBe(false);
  });

  it("knows which heads a trigger turned away, not another gate", async () => {
    const waits = await run(930, "arn:t1", "h30", "turned_away");
    const why = (turnedAway: "trigger" | "checks") =>
      db.update(reviewRuns).set({ turnedAway }).where(eq(reviewRuns.id, waits));
    await why("checks");
    expect(await store.waitedForTrigger("Acme/Shop", 930, "h30")).toBe(false);
    await why("trigger");
    expect(await store.waitedForTrigger("acme/shop", 930, "h30")).toBe(true);
    expect(await store.waitedForTrigger("Acme/Shop", 930, "other")).toBe(false);
    expect(await store.waitedForTrigger("Acme/Shop", 931, "h30")).toBe(false);
  });

  it("counts a covered run's head as reviewed: another run's review is on it", async () => {
    await run(20, "arn:c1", "h20", "covered");
    expect(await store.reviewed("Acme/Shop", 20, "h20")).toBe(true);
  });

  it("counts a head by the run that reviewed it, not one that only decided again", async () => {
    const first = await run(21, "arn:d1", "h21", "succeeded");
    const [row] = await db.select().from(reviewRuns).where(eq(reviewRuns.id, first));
    if (row === undefined) throw new Error("no run");
    await db.insert(reviewRuns).values({
      pullRequestId: row.pullRequestId,
      headSha: "h21",
      kind: "incremental",
      status: "succeeded",
      executionArn: "arn:d2",
      reviewsCode: false,
    });
    expect(await store.reviewed("Acme/Shop", 21, "h21")).toBe(true);
    // A spend cap cut its review short: deciding again doesn't finish it.
    await db.update(reviewRuns).set({ spendCap: "monthly" }).where(eq(reviewRuns.id, first));
    expect(await store.reviewed("Acme/Shop", 21, "h21")).toBe(false);
  });

  async function threadPr(number: number) {
    const [pull] = await db
      .insert(pullRequests)
      .values({
        installationId: 1,
        repo: "Acme/Shop",
        number,
        author: "dev",
        headSha: "h",
        baseSha: "b",
      })
      .returning({ id: pullRequests.id });
    if (pull === undefined) throw new Error("no pull request");
    const add = async (
      commentId: number,
      severity: "blocking" | "should_fix" | "nit",
      options: { source?: "self" | "bot"; ruleCategory?: string } = {},
    ) => {
      const [row] = await db
        .insert(findings)
        .values({
          pullRequestId: pull.id,
          fingerprint: `f${commentId}`,
          ruleCategory: options.ruleCategory ?? "correctness",
          severity,
          path: "a.ts",
          line: 1,
          side: "RIGHT",
          title: "t",
          body: "b",
          raisedAtSha: "h",
          source: options.source ?? "self",
          githubCommentId: commentId,
        })
        .returning({ id: findings.id });
      if (row === undefined) throw new Error("no finding");
      return row.id;
    };
    const status = async (id: string) =>
      (await db.select().from(findings).where(eq(findings.id, id)))[0]?.status;
    const events = (id: string) =>
      db.select().from(findingEvents).where(eq(findingEvents.findingId, id));
    return { add, status, events };
  }

  it("follows a should_fix finding's thread resolved by anyone, the author included", async () => {
    const { add, status, events } = await threadPr(30);
    const id = await add(3_000_000_001, "should_fix");
    await add(3_000_000_002, "should_fix", { source: "bot" });

    expect(await store.followThread("acme/shop", 30, 3_000_000_001, true, "dev")).toEqual({
      changed: 1,
      held: 0,
    });
    expect(await status(id)).toBe("resolved_by_human");
    // Already resolved: nothing to do.
    expect(await store.followThread("acme/shop", 30, 3_000_000_001, true, "dev")).toEqual({
      changed: 0,
      held: 0,
    });
    await db
      .update(findings)
      .set({ recheckReason: { sha: "a".repeat(40), text: "Still there." } })
      .where(eq(findings.id, id));
    expect(await store.followThread("acme/shop", 30, 3_000_000_001, false, "dev")).toEqual({
      changed: 1,
      held: 0,
    });
    expect(await status(id)).toBe("open");
    // Reopened: what a recheck said before is spent (NIC-2353).
    const [row] = await db.select().from(findings).where(eq(findings.id, id));
    expect(row?.recheckReason).toBeNull();
    // Not ours, another PR's: left alone.
    expect(await store.followThread("acme/shop", 30, 3_000_000_002, true, "dev")).toEqual({
      changed: 0,
      held: 0,
    });
    expect(await store.followThread("acme/shop", 31, 3_000_000_001, true, "dev")).toEqual({
      changed: 0,
      held: 0,
    });
    const recorded = await events(id);
    expect(
      recorded.map((event) => [event.type, event.actorLogin, event.counted]).sort(byJson),
    ).toEqual([
      ["resolved", "dev", true],
      ["unresolved", "dev", null],
    ]);
  });

  // GitHub may refuse our resolve, so a person resolves a fixed finding's thread (NIC-2654).
  it("changes nothing when a person resolves the thread of a finding that's fixed already", async () => {
    const { add, status, events } = await threadPr(33);
    for (const [commentId, severity] of [
      [3_000_000_021, "blocking"],
      [3_000_000_022, "should_fix"],
    ] as const) {
      const id = await add(commentId, severity);
      await db.update(findings).set({ status: "fixed" }).where(eq(findings.id, id));
      expect(await store.followThread("acme/shop", 33, commentId, true, "dev")).toEqual({
        changed: 0,
        held: 0,
      });
      expect(await status(id)).toBe("fixed");
      expect(await events(id)).toEqual([]);
    }
  });

  it("holds a blocking or protected finding's resolution: it stays open, recorded as not counted", async () => {
    const { add, status, events } = await threadPr(32);
    const blocking = await add(3_000_000_011, "blocking");
    const protectedOne = await add(3_000_000_012, "nit", { ruleCategory: "authz" });

    // The PR's author, and anyone else too: the dispatcher can't check write access, so the
    // next run's thread sync decides.
    for (const actor of ["dev", "maintainer"]) {
      expect(await store.followThread("acme/shop", 32, 3_000_000_011, true, actor)).toEqual({
        changed: 0,
        held: 1,
      });
    }
    expect(await store.followThread("acme/shop", 32, 3_000_000_012, true, "dev")).toEqual({
      changed: 0,
      held: 1,
    });
    expect(await status(blocking)).toBe("open");
    expect(await status(protectedOne)).toBe("open");
    const recorded = await events(blocking);
    expect(
      recorded.map((event) => [event.type, event.actorLogin, event.counted]).sort(byJson),
    ).toEqual([
      ["resolved", "dev", false],
      ["resolved", "maintainer", false],
    ]);
  });
});

describe("the wait for CI (NIC-1078)", () => {
  const waits = drizzleChecksWaits(db);
  const A = "a".repeat(40);
  const B = "b".repeat(40);

  it("merges a second request waiting on the same head into the first (NIC-1204)", async () => {
    await store.advance("acme/shop", 173, T1, false);
    const full: Carried = { command: { kind: "full_review", actor: "lead" }, labels: [] };
    const label: Carried = { labels: [{ label: "lgtmoose:review", actor: "dev" }] };
    await waits.wait("acme/shop", 173, A, "pending", T1, full);
    await waits.wait("acme/shop", 173, A, "pending", T2, label);
    expect((await waits.get("acme/shop", 173))?.request).toEqual({
      command: { kind: "full_review", actor: "lead" },
      labels: [{ label: "lgtmoose:review", actor: "dev" }],
    });
    // On another head, the wait starts afresh with its own request.
    await waits.wait("acme/shop", 173, B, "pending", T2, label);
    expect((await waits.get("acme/shop", 173))?.request).toEqual(label);
    await waits.clear("acme/shop", 173);
  });

  it("keeps a stored wait request it can't read, unless the run waiting asks for one (NIC-1204)", async () => {
    await store.advance("acme/shop", 174, T1, false);
    const future = { version: 9, something: "else" };
    await db
      .update(pullRequestDispatches)
      .set({
        checksWaitSha: A,
        checksWaitSince: T1,
        checksWaitState: "pending",
        checksWaitRequest: future,
      })
      .where(eq(pullRequestDispatches.number, 174));
    const raw = async () =>
      (
        await db
          .select({ request: pullRequestDispatches.checksWaitRequest })
          .from(pullRequestDispatches)
          .where(eq(pullRequestDispatches.number, 174))
      )[0]?.request;
    await waits.wait("acme/shop", 174, A, "failed:test", T2);
    expect(await raw()).toEqual(future);
    const label: Carried = { labels: [{ label: "lgtmoose:review", actor: "dev" }] };
    await waits.wait("acme/shop", 174, A, "pending", T2, label);
    expect(await raw()).toEqual(label);
    await waits.clear("acme/shop", 174);
  });

  it("keeps the stored command on a tie and the stored labels past the cap (NIC-1204)", async () => {
    await store.advance("acme/shop", 175, T1, false);
    const stored: Carried = {
      command: { kind: "review", actor: "lead" },
      labels: [
        { label: "lgtmoose:review", actor: "lead" },
        { label: "a", actor: "dev" },
      ],
    };
    await waits.wait("acme/shop", 175, A, "pending", T1, stored);
    await waits.wait("acme/shop", 175, A, "pending", T2, {
      command: { kind: "review", actor: "other" },
      labels: ["b", "c", "d", "e"].map((label) => ({ label, actor: "dev" })),
    });
    const kept = (await waits.get("acme/shop", 175))?.request;
    expect(kept?.command).toEqual({ kind: "review", actor: "lead" });
    expect(kept?.labels.map((request) => request.label)).toEqual([
      "lgtmoose:review",
      "a",
      "b",
      "c",
      "d",
    ]);
    await waits.clear("acme/shop", 175);

    // On an execution, what duplicates ask for the same way.
    await store.record("acme/shop", 175, { executionArn: "arn:cap", headSha: "b", eventAt: T1 });
    await store.carry("arn:cap", stored);
    await store.carry("arn:cap", {
      command: { kind: "review", actor: "other" },
      labels: ["b", "c", "d", "e"].map((label) => ({ label, actor: "dev" })),
    });
    const merged = (await store.unstopped("acme/shop", 175)).find(
      (execution) => execution.executionArn === "arn:cap",
    )?.merged;
    expect(merged?.command).toEqual({ kind: "review", actor: "lead" });
    expect(merged?.labels.map((request) => request.label)).toEqual([
      "lgtmoose:review",
      "a",
      "b",
      "c",
      "d",
    ]);
  });

  it("keeps a base change with the wait, and past a second request (NIC-2363)", async () => {
    await store.advance("acme/shop", 2363, T1, false);
    const based: Carried = { labels: [], baseChanged: true };
    await waits.wait("acme/shop", 2363, A, "pending", T1, based);
    expect((await waits.get("acme/shop", 2363))?.request).toEqual(based);
    const label: Carried = { labels: [{ label: "bug", actor: "dev" }] };
    await waits.wait("acme/shop", 2363, A, "pending", T2, label);
    expect((await waits.get("acme/shop", 2363))?.request).toEqual({ ...label, baseChanged: true });
    // The reconciler resumes it on a reviewed head too.
    const seen = await drizzleReconcileStore(db).checksWaits?.("acme/shop");
    expect(seen?.get(2363)).toMatchObject({ full: true });
    await waits.clear("acme/shop", 2363);
  });

  it("keeps the approval gate's full review with the wait, and past a second request (NIC-1684)", async () => {
    await store.advance("acme/shop", 176, T1, false);
    const gated: Carried = { labels: [], fullForApproval: true };
    await waits.wait("acme/shop", 176, A, "pending", T1, gated);
    expect((await waits.get("acme/shop", 176))?.request).toEqual(gated);
    // The reconciler sees a full review waits, which nobody asked for (NIC-1746).
    const seen = async () => (await drizzleReconcileStore(db).checksWaits?.("acme/shop"))?.get(176);
    const row = { headSha: A, since: T1, state: "pending" };
    expect(await seen()).toEqual({ ...row, full: true });
    // A `review` from the author waits on the same head: the flag stays beside it.
    const review: Carried = { command: { kind: "review", actor: "dev" }, labels: [] };
    await waits.wait("acme/shop", 176, A, "pending", T2, review);
    expect((await waits.get("acme/shop", 176))?.request).toEqual({
      command: { kind: "review", actor: "dev" },
      labels: [],
      fullForApproval: true,
    });
    await waits.clear("acme/shop", 176);
    await waits.wait("acme/shop", 176, A, "pending", T1, review);
    expect(await seen()).toEqual({ ...row, asked: true });
    const full: Carried = { command: { kind: "full_review", actor: "dev" }, labels: [] };
    await waits.wait("acme/shop", 176, A, "pending", T1, full);
    expect(await seen()).toEqual({ ...row, asked: true, full: true });
    await waits.clear("acme/shop", 176);
  });

  it("keeps the request waiting on a head when a run without one waits there too (NIC-1204)", async () => {
    await store.advance("acme/shop", 172, T1, false);
    const request: Carried = { command: { kind: "full_review", actor: "lead" }, labels: [] };
    await waits.wait("acme/shop", 172, A, "pending", T1, request);
    // A run for replies on the same head waits, asking for nothing itself.
    await waits.wait("acme/shop", 172, A, "failed:test", T2);
    expect((await waits.get("acme/shop", 172))?.request).toEqual(request);
    await waits.clear("acme/shop", 172);
  });

  it("keeps the request that waits, until the wait is cleared (NIC-1204)", async () => {
    await store.advance("acme/shop", 171, T1, false);
    const request: Carried = { command: { kind: "full_review", actor: "lead" }, labels: [] };
    await waits.wait("acme/shop", 171, A, "pending", T1, request);
    expect(await waits.get("acme/shop", 171)).toEqual({
      headSha: A,
      since: T1,
      state: "pending",
      request,
    });
    // A wait recorded without one has none.
    await waits.wait("acme/shop", 171, B, "pending", T2);
    expect((await waits.get("acme/shop", 171))?.request).toBeUndefined();
    await waits.wait("acme/shop", 171, B, "pending", T2, request);
    await waits.clear("acme/shop", 171);
    await waits.wait("acme/shop", 171, B, "pending", T2);
    expect((await waits.get("acme/shop", 171))?.request).toBeUndefined();
  });

  it("keeps when a head’s wait began, starts it again for a new head, and clears it", async () => {
    await store.advance("Acme/Shop", 70, T1, false);
    expect(await waits.get("acme/shop", 70)).toBeUndefined();

    expect(await waits.wait("Acme/Shop", 70, A, "pending", T1)).toBeUndefined();
    expect(await waits.wait("acme/shop", 70, A, "failed:test", T2)).toEqual({
      headSha: A,
      since: T1,
      state: "pending",
    });
    expect(await waits.get("acme/shop", 70)).toEqual({
      headSha: A,
      since: T1,
      state: "failed:test",
    });

    expect(await waits.wait("acme/shop", 70, B, "pending", T3)).toBeUndefined();
    expect(await waits.get("acme/shop", 70)).toMatchObject({ headSha: B, since: T3 });

    const reconciled = await drizzleReconcileStore(db).checksWaits?.("ACME/shop");
    expect(reconciled?.get(70)).toEqual({ headSha: B, since: T3, state: "pending" });
    // One that holds a command says so (NIC-2113).
    const request = { command: { kind: "review" as const, actor: "lead" }, labels: [] };
    await waits.wait("acme/shop", 70, B, "pending", T3, request);
    expect((await drizzleReconcileStore(db).checksWaits?.("acme/shop"))?.get(70)).toMatchObject({
      asked: true,
    });

    await waits.clear("acme/shop", 70);
    expect(await waits.get("acme/shop", 70)).toBeUndefined();
    expect((await drizzleReconcileStore(db).checksWaits?.("acme/shop"))?.has(70)).toBe(false);
    // The dispatcher’s record itself stays.
    expect(await store.latest("acme/shop", 70)).toEqual({ eventAt: T1, closed: false });
  });

  it("finds every pull request waiting on a commit, and none after the wait is cleared", async () => {
    const other = "c".repeat(40);
    await store.advance("Acme/Shop", 70, T1, false);
    await store.advance("Acme/Shop", 71, T1, false);
    await store.advance("elsewhere/shop", 3, T1, false);
    await waits.wait("acme/shop", 71, A, "pending", T1);
    await waits.wait("ACME/shop", 70, A, "success", T2);
    await waits.wait("elsewhere/shop", 3, A, "pending", T1);
    await store.advance("acme/shop", 80, T1, false);
    await waits.wait("acme/shop", 80, other, "pending", T1);
    expect(await waits.byHead("ACME/shop", A)).toEqual([70, 71]);
    expect(await waits.byHead("acme/shop", other)).toEqual([80]);

    await waits.clear("acme/shop", 71);
    expect(await waits.byHead("acme/shop", A)).toEqual([70]);
    // A SHA without the moment the wait started is not a wait `get` would return.
    await db
      .update(pullRequestDispatches)
      .set({ checksWaitSince: null })
      .where(
        and(eq(pullRequestDispatches.repo, "acme/shop"), eq(pullRequestDispatches.number, 70)),
      );
    expect(await waits.get("acme/shop", 70)).toBeUndefined();
    expect(await waits.byHead("acme/shop", A)).toEqual([]);
  });
});

describe("drizzleInstallationStore (NIC-1548)", () => {
  it("provisions tenants, syncs repositories, and transitions lifecycle statuses", async () => {
    const installations = drizzleInstallationStore(db);

    const provisioned = await installations.upsertFromInstallation({
      githubInstallationId: 8801,
      githubAccountId: 4401,
      login: "Store-Org",
      accountType: "Organization",
      repositories: [
        { id: 101, fullName: "Store-Org/One", private: true },
        { id: 102, fullName: "Store-Org/Two", private: false },
      ],
    });
    expect(provisioned.status).toBe("trial");
    expect((await listTenantRepositories(db, provisioned.tenantId)).map((r) => r.repo)).toEqual([
      "store-org/one",
      "store-org/two",
    ]);

    const synced = await installations.syncRepositories({
      githubInstallationId: 8801,
      added: [{ id: 103, fullName: "Store-Org/Three", private: false }],
      removed: [{ id: 101, fullName: "STORE-ORG/ONE" }],
    });
    expect(synced).toEqual({ tenantId: provisioned.tenantId, added: 1, removed: 1 });
    expect((await listTenantRepositories(db, provisioned.tenantId)).map((r) => r.repo)).toEqual([
      "store-org/three",
      "store-org/two",
    ]);

    expect(
      await installations.updateLifecycleStatus({
        githubInstallationId: 8801,
        action: "suspend",
      }),
    ).toEqual({ tenantId: provisioned.tenantId, status: "suspended" });
    expect(
      await installations.updateLifecycleStatus({
        githubInstallationId: 8801,
        action: "unsuspend",
      }),
    ).toEqual({ tenantId: provisioned.tenantId, status: "trial" });
    expect(
      await installations.updateLifecycleStatus({
        githubInstallationId: 8801,
        action: "deleted",
      }),
    ).toEqual({ tenantId: provisioned.tenantId, status: "deleted" });
    expect(
      await installations.updateLifecycleStatus({
        githubInstallationId: 8801,
        action: "unsuspend",
      }),
    ).toEqual({ tenantId: provisioned.tenantId, status: "deleted" });

    const [row] = await db.select().from(tenants).where(eq(tenants.id, provisioned.tenantId));
    expect(row?.status).toBe("deleted");
    expect(
      await installations.updateLifecycleStatus({
        githubInstallationId: 999_888,
        action: "suspend",
      }),
    ).toBeUndefined();
    expect(
      await installations.syncRepositories({
        githubInstallationId: 999_888,
        added: [{ fullName: "unknown/repo" }],
      }),
    ).toBeUndefined();
  });
});
