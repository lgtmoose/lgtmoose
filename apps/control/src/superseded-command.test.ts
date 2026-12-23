import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import { reviewRuns } from "@lgtmoose/db";
import { MIGRATIONS_FOLDER } from "@lgtmoose/db/migrate";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { drizzleRunStore } from "./aws.js";
import { drizzleConversationStore } from "./conversation-aws.js";
import { drizzleDispatchStore } from "./dispatch-aws.js";
import { dispatch, type DispatchDeps, type DispatchJob, type WorkflowInput } from "./dispatch.js";

// The migrations create the vector extension (for learnings).
const client = new PGlite({ extensions: { vector } });
const db = drizzle(client);
const REPO = "acme/shop";
const [A, B, C] = ["a".repeat(40), "b".repeat(40), "c".repeat(40)] as const;

beforeAll(async () => {
  await migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });
}, 60_000);

afterAll(async () => {
  await client.close();
});

describe("a command whose run finds a newer commit before its push is handled (NIC-2193)", () => {
  let prNumber = 0;
  let at = new Date();
  const now = () => at;
  const store = drizzleDispatchStore(db, now);
  const runs = drizzleRunStore(db, now);
  let started: { arn: string; input: WorkflowInput }[] = [];
  let statuses = new Map<string, string>();
  /** Runs once as the dispatcher reads an execution's status. */
  let whileReading: (() => Promise<void>) | undefined;
  const deps: DispatchDeps = {
    store,
    executions: {
      arnOf: (name) => `arn:execution:${name}`,
      async start(name, input) {
        const arn = `arn:execution:${name}`;
        if (statuses.has(arn)) return { started: false };
        statuses.set(arn, "RUNNING");
        started.push({ arn, input });
        return { started: true };
      },
      async status(arn) {
        const hook = whileReading;
        whileReading = undefined;
        await hook?.();
        return statuses.get(arn);
      },
      deliveryOf: async () => undefined,
      async stop(arn) {
        if (statuses.get(arn) === "RUNNING") statuses.set(arn, "ABORTED");
      },
    },
    deadLetter: async () => undefined,
    now,
    log: () => undefined,
  };

  const second = (n: number) => `2026-12-11T15:00:0${n}Z`;
  const job = (deliveryId: string, more: Partial<DispatchJob>): DispatchJob => ({
    kind: "pr_updated",
    deliveryId: `${deliveryId}-${prNumber}`,
    installationId: 1,
    repo: REPO,
    prNumber,
    actor: "carol",
    receivedAt: second(1),
    eventAt: second(1),
    ...more,
  });
  const full = (more: Partial<DispatchJob> = {}) =>
    job("full", { headSha: A, requested: "full_review", actor: "bob", ...more });
  const push = (more: Partial<DispatchJob> = {}) =>
    job("push", { headSha: B, eventAt: second(2), ...more });
  const next = () => job("next", { headSha: C, eventAt: second(4) });

  const run = async (headSha: string) => {
    const { arn } = started.find(({ input }) => input.headSha === headSha)!;
    const { runId } = await runs.startRun({
      installationId: 1,
      repo: REPO,
      number: prNumber,
      author: "alice",
      headSha,
      baseSha: "0".repeat(40),
      executionArn: arn,
    });
    return { arn, runId, end: () => statuses.set(arn, "SUCCEEDED") };
  };
  /** What prepare does once it sees GitHub's newer commit: the run ends, then its execution. */
  const supersede = async (headSha: string) => {
    const { runId, end } = await run(headSha);
    await runs.supersedeRun(runId);
    end();
  };
  const review = async (headSha: string) => {
    const { runId, end } = await run(headSha);
    await runs.succeedRun(runId, {
      filesDone: 1,
      costUsd: undefined,
      headSha,
      statusLabel: undefined,
      summaryCommentId: undefined,
    });
    end();
  };
  /** The commits a full review was started for. */
  const fulls = () =>
    started.filter(({ input }) => input.requested === "full_review").map((s) => s.input.headSha);

  beforeEach(() => {
    prNumber += 1;
    at = new Date("2026-12-11T15:00:10Z");
    started = [];
    statuses = new Map();
    whileReading = undefined;
  });

  it("carries it on, once", async () => {
    await dispatch(deps, full());
    await supersede(A);
    const other = drizzleDispatchStore(db, now, "22222222-2222-4222-8222-222222222222");
    expect(await other.supersededUnplanned(started[0]!.arn)).toBe(false);
    await dispatch(deps, push());
    expect(started[1]?.input).toMatchObject({
      headSha: B,
      requested: "full_review",
      actor: "bob",
    });
    // Delivered again while its review runs, and after; then the next push.
    await dispatch(deps, push());
    await review(B);
    await dispatch(deps, push());
    await dispatch(deps, next());
    expect(fulls()).toEqual([A, B]);
    expect(started).toHaveLength(3);
  });

  it("carries on a label and a duplicate's command too", async () => {
    await dispatch(deps, job("label", { kind: "pr_labeled", label: "ship", headSha: A }));
    const { arn } = started[0]!;
    await store.carry(arn, { command: { kind: "review", actor: "bob" }, labels: [] });
    await supersede(A);
    await dispatch(deps, push());
    expect(started[1]?.input).toMatchObject({
      requested: "review",
      actor: "bob",
      carriedLabels: [{ label: "ship", actor: "carol" }],
    });
  });

  it("carries it on when the run ends as the push looks at it", async () => {
    await dispatch(deps, full());
    whileReading = () => supersede(A);
    // The first status read is the old execution's.
    await dispatch(deps, push());
    expect(fulls()).toEqual([A, B]);
  });

  it("carries it once when the push comes before prepare, or while it runs", async () => {
    for (const preparing of [false, true]) {
      prNumber += 1;
      started = [];
      await dispatch(deps, full());
      const old = preparing ? await run(A) : undefined;
      await dispatch(deps, push());
      expect(statuses.get(started[0]!.arn)).toBe("ABORTED");
      // Its prepare got as far as ending its run all the same.
      await runs.supersedeRun((old ?? (await run(A))).runId);
      await review(B);
      await dispatch(deps, next());
      expect(fulls()).toEqual([A, B]);
    }
  });

  it("hands it to a second push while the first one's review runs", async () => {
    await dispatch(deps, full());
    await supersede(A);
    await dispatch(deps, push());
    await dispatch(deps, next());
    expect(fulls()).toEqual([A, B, C]);
    expect(statuses.get(started[1]!.arn)).toBe("ABORTED");
  });

  it("carries it again for a push after the first one's run was superseded too", async () => {
    await dispatch(deps, full());
    await supersede(A);
    await dispatch(deps, push());
    await supersede(B);
    await dispatch(deps, next());
    expect(fulls()).toEqual([A, B, C]);
  });

  it("carries nothing on from a run that reviewed, planned a review, failed or was turned away", async () => {
    const ends: ((runId: string, arn: string) => Promise<unknown>)[] = [
      (runId) =>
        runs.succeedRun(runId, {
          filesDone: 1,
          costUsd: undefined,
          headSha: A,
          statusLabel: undefined,
          summaryCommentId: undefined,
        }),
      // Its post found the newer commit, after the models ran.
      async (runId, arn) => {
        await db.update(reviewRuns).set({ reviewsCode: true }).where(eq(reviewRuns.id, runId));
        await runs.supersedeRun(runId);
        expect(await store.supersededUnplanned(arn)).toBe(false);
      },
      (_, arn) => runs.failRun(arn, "States.TaskFailed"),
      (runId) => runs.turnAwayRun(runId, "spend_cap"),
    ];
    for (const finish of ends) {
      prNumber += 1;
      started = [];
      await dispatch(deps, full());
      const { runId, arn, end } = await run(A);
      await finish(runId, arn);
      end();
      await dispatch(deps, push());
      expect(started).toHaveLength(2);
      expect(fulls()).toEqual([A]);
    }
  });

  it("carries nothing on past an hour", async () => {
    for (const [ms, carried] of [
      [60 * 60_000, [A, B]],
      [60 * 60_000 + 1, [A]],
    ] as const) {
      prNumber += 1;
      started = [];
      await dispatch(deps, full());
      await supersede(A);
      at = new Date(at.getTime() + ms);
      await dispatch(deps, push());
      expect(fulls()).toEqual(carried);
    }
  });

  it("carries nothing on past a newer command, a closed PR or a pause", async () => {
    // Someone asked on the newer commit first: theirs is what runs.
    await dispatch(deps, full());
    await supersede(A);
    await dispatch(deps, job("zoe", { headSha: B, requested: "review", eventAt: second(2) }));
    await dispatch(deps, push({ eventAt: second(3) }));
    expect(fulls()).toEqual([A]);

    prNumber += 1;
    started = [];
    await dispatch(deps, full());
    await supersede(A);
    await dispatch(deps, push({ kind: "pr_closed", headSha: A }));
    await dispatch(deps, push({ kind: "pr_opened", eventAt: second(3) }));
    expect(fulls()).toEqual([A]);

    prNumber += 1;
    started = [];
    await dispatch(deps, full());
    await supersede(A);
    const conversation = drizzleConversationStore(db, now);
    await conversation.setPaused(REPO, prNumber, "bob");
    expect(await dispatch(deps, push())).toEqual({ action: "paused" });
    await conversation.setPaused(REPO, prNumber, undefined);
    await dispatch(deps, next());
    expect(started).toHaveLength(2);
    expect(fulls()).toEqual([A]);
  });
});
