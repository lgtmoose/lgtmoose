import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import { reviewRuns } from "@lgtmoose/db";
import { MIGRATIONS_FOLDER } from "@lgtmoose/db/migrate";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { drizzleRunStore } from "./aws.js";
import { drizzleDispatchStore } from "./dispatch-aws.js";
import {
  dispatch,
  reviewJobSchema,
  type DispatchDeps,
  type DispatchJob,
  type WorkflowInput,
} from "./dispatch.js";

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

describe("an override's decision that a push cuts short (NIC-2196)", () => {
  let prNumber = 0;
  const store = drizzleDispatchStore(db);
  const runs = drizzleRunStore(db);
  let started: { arn: string; input: WorkflowInput }[] = [];
  let statuses = new Map<string, string>();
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
      status: async (arn) => statuses.get(arn),
      deliveryOf: async () => undefined,
      async stop(arn) {
        if (statuses.get(arn) === "RUNNING") statuses.set(arn, "ABORTED");
      },
    },
    deadLetter: async () => undefined,
    log: () => undefined,
  };

  const second = (n: number) => `2026-12-11T15:00:0${n}Z`;
  /** Dispatches a job as the queue delivers it: through its schema. */
  const send = (deliveryId: string, more: Partial<DispatchJob>) =>
    dispatch(
      deps,
      reviewJobSchema.parse({
        kind: "pr_updated",
        deliveryId: `${deliveryId}-${prNumber}`,
        installationId: 1,
        repo: REPO,
        prNumber,
        headSha: A,
        actor: "carol",
        receivedAt: second(1),
        eventAt: second(1),
        ...more,
      }) as DispatchJob,
    );
  const override = (more: Partial<DispatchJob> = {}) =>
    send("override", {
      requested: "review",
      claimsOnly: true,
      overrideDecision: true,
      actor: "lead",
      eventAt: second(2),
      ...more,
    });
  const review = (more: Partial<DispatchJob> = {}) =>
    send("review", { requested: "review", actor: "bob", eventAt: second(2), ...more });
  const push = (more: Partial<DispatchJob> = {}) =>
    send("push", { headSha: B, eventAt: second(4), ...more });
  const last = () => started.at(-1)!;

  /** The newest execution's run, as prepare records it. */
  const startRun = async () => {
    const { arn, input } = last();
    const { runId } = await runs.startRun({
      installationId: 1,
      repo: REPO,
      number: prNumber,
      author: "alice",
      headSha: input.headSha!,
      baseSha: "0".repeat(40),
      executionArn: arn,
    });
    return runId;
  };
  const finish = async (runId: string) => {
    await runs.succeedRun(runId, {
      filesDone: 1,
      costUsd: undefined,
      headSha: last().input.headSha!,
      statusLabel: undefined,
      summaryCommentId: undefined,
    });
  };
  /** The newest execution's run, planned to review no code. */
  const planned = async () => {
    const runId = await startRun();
    await db.update(reviewRuns).set({ reviewsCode: false }).where(eq(reviewRuns.id, runId));
  };

  // A pull request whose head, A, was reviewed.
  beforeEach(async () => {
    prNumber += 1;
    started = [];
    statuses = new Map();
    await send("open", { kind: "pr_opened" });
    await finish(await startRun());
    statuses.set(last().arn, "SUCCEEDED");
  });

  it("isn't carried: the push's run is a plain push's", async () => {
    await override();
    const { arn, input } = last();
    expect(input).toMatchObject({ claimsOnly: true, overrideDecision: true });
    await push();
    expect(statuses.get(arn)).toBe("ABORTED");
    expect(last().input).toMatchObject({ headSha: B, actor: "carol" });
    expect(last().input).not.toHaveProperty("requested");
    expect(last().input).not.toHaveProperty("overrideDecision");
  });

  it("carries on a `review` that only decides again", async () => {
    await review({ claimsOnly: true });
    await push();
    expect(last().input).toMatchObject({ headSha: B, requested: "review", actor: "bob" });
  });

  it("carries on a command or a label that came while it ran", async () => {
    // Its decision is posted and its execution is ending: what comes now is kept with it.
    await override();
    await finish(await startRun());
    await send("label", { kind: "pr_labeled", label: "ship", eventAt: second(2) });
    await send("full", { requested: "full_review", actor: "bob", eventAt: second(3) });
    expect(started).toHaveLength(2);
    await push();
    expect(last().input).toMatchObject({
      headSha: B,
      requested: "full_review",
      actor: "bob",
      carriedLabels: [{ label: "ship", actor: "carol" }],
    });
  });

  it.each(["review", "full_review"] as const)(
    "lets a %s run in its place or beside it, and carries that on",
    async (requested) => {
      for (const preparing of [true, false]) {
        prNumber += 1;
        started = [];
        await send("open", { kind: "pr_opened" });
        await finish(await startRun());
        statuses.set(last().arn, "SUCCEEDED");
        await override();
        const { arn } = last();
        if (!preparing) await planned();
        const only = requested === "review" ? { claimsOnly: true as const } : {};
        await review({ requested, ...only, eventAt: second(3) });
        expect(last().input).toMatchObject({ headSha: A, requested, actor: "bob" });
        expect(statuses.get(arn)).toBe(preparing ? "ABORTED" : "RUNNING");
        await push();
        expect(last().input).toMatchObject({ headSha: B, requested, actor: "bob" });
      }
    },
  );

  it("takes nothing from a review under way, and adds no request to it", async () => {
    await review({ requested: "full_review" });
    expect(await override({ eventAt: second(3) })).toMatchObject({ action: "duplicate" });
    await push();
    expect(last().input).toMatchObject({ headSha: B, requested: "full_review", actor: "bob" });

    // The push's own review of the next head: still a plain push once the next one stops it.
    prNumber += 1;
    await push();
    await db
      .update(reviewRuns)
      .set({ reviewsCode: true })
      .where(eq(reviewRuns.id, await startRun()));
    expect(await override({ headSha: B, eventAt: second(5) })).toMatchObject({
      action: "duplicate",
    });
    await push({ deliveryId: `next-${prNumber}`, headSha: C, eventAt: second(6) });
    expect(last().input.headSha).toBe(C);
    expect(last().input).not.toHaveProperty("requested");
  });

  it("is the command it takes over", async () => {
    // A run for replies, still preparing, with a command kept on it.
    await send("replies", { requested: "replies", eventAt: second(2) });
    const { arn } = last();
    await store.carry(arn, { command: { kind: "full_review", actor: "bob" }, labels: [] });
    await override({ eventAt: second(3) });
    expect(statuses.get(arn)).toBe("ABORTED");
    expect(last().input).toMatchObject({ headSha: A, requested: "full_review", actor: "bob" });
    await push();
    expect(last().input).toMatchObject({ headSha: B, requested: "full_review", actor: "bob" });
  });

  it("starts nothing on a commit pushed before it was handled", async () => {
    await push();
    expect(await override()).toMatchObject({ action: "stale" });
    expect(started).toHaveLength(2);
    // A `review` that only decides again is for the pull request: it runs on the new commit.
    await review({ claimsOnly: true });
    expect(last().input).toMatchObject({ headSha: B, requested: "review", actor: "bob" });
    expect(last().input).not.toHaveProperty("claimsOnly");
  });
});
