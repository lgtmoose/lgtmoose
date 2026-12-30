import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import type { DescribeExecutionCommand } from "@aws-sdk/client-sfn";
import { budgetsSchema } from "@lgtmoose/config";
import {
  DEFAULT_TENANT_ID,
  countGlobalActiveRuns,
  dispatchedExecutions,
  postgresSpend,
  priorityReviewQueue,
  pullRequests,
  reviewRuns,
  spendLedger,
  tenantPoolAllowances,
  tenants,
  upsertTenantPoolAllowance,
  type Database,
} from "@lgtmoose/db";
import { MIGRATIONS_FOLDER } from "@lgtmoose/db/migrate";
import { runKeys } from "@lgtmoose/pipeline";
import { GitHubClient, GitHubPoster, queuedCheckExternalId } from "@lgtmoose/poster";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { drizzleRunStore } from "./aws.js";
import type { Carried } from "./job.js";
import { drizzleReconcileStore } from "./reconcile-aws.js";
import { EXECUTION_STOPPED } from "./reviewed-base.js";
import {
  LOOKUPS_PER_PASS,
  drizzleStoppedRunStore,
  endStoppedRuns,
  stoppedExecutions,
} from "./stopped-runs.js";

const client = new PGlite({ extensions: { vector } });
const db = drizzle(client);

beforeAll(async () => {
  await migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });
}, 60_000);

afterAll(async () => {
  await client.close();
});

const MACHINE = "arn:aws:states:eu-west-1:123456789012:stateMachine:review";
const arnOf = (name: string) => `arn:aws:states:eu-west-1:123456789012:execution:review:${name}`;
const TENANT = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const HEAD = "a".repeat(40);
const BASE = "b".repeat(40);
const NOW = new Date("2026-12-15T12:00:00Z");
const minutesAgo = (minutes: number) => new Date(NOW.getTime() - minutes * 60_000);
/** What an execution was started with, which must never be kept or logged. */
const JOB = "the job it was started with";

interface Check {
  id: number;
  external_id: string;
  status: string;
  conclusion?: string;
  completed_at?: string;
  output?: { title: string; summary: string; text?: string };
}

let executions: Map<string, { status: string; stopDate?: Date } | string>;
let looked: string[];
let checks: Check[];
let reviews: { body: string; commit_id: string; user: { type: string } }[];
let githubDown: boolean;
let checkRunSetting: string;
let logs: { message: string; fields?: Record<string, unknown> }[];

beforeEach(async () => {
  await db.delete(spendLedger);
  await db.delete(pullRequests);
  await db.delete(dispatchedExecutions);
  await db.delete(priorityReviewQueue);
  executions = new Map();
  looked = [];
  checks = [];
  reviews = [];
  githubDown = false;
  checkRunSetting = "required";
  logs = [];
});

const log = (message: string, fields?: Record<string, unknown>) => {
  logs.push({ message, ...(fields === undefined ? {} : { fields }) });
};

/** Step Functions: a string is the name of the error a lookup fails with. */
const sfn = {
  async send(command: DescribeExecutionCommand) {
    const arn = command.input.executionArn ?? "";
    looked.push(arn);
    const found = executions.get(arn);
    if (found === undefined || typeof found === "string") {
      throw Object.assign(new Error(JOB), { name: found ?? "ExecutionDoesNotExist" });
    }
    return { ...found, input: JOB };
  },
} as unknown as Parameters<typeof stoppedExecutions>[0];

const github = new GitHubClient({
  token: async () => "t",
  fetch: (async (url: string | URL | Request, init?: RequestInit) => {
    if (githubDown) return new Response("{}", { status: 404 });
    const { pathname } = new URL(url as string);
    const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
    if (init?.method === "PATCH") {
      const check = checks.find(({ id }) => pathname.endsWith(`/check-runs/${id}`));
      Object.assign(check ?? {}, JSON.parse(init.body as string));
      return json(check);
    }
    if (pathname.endsWith("/check-runs")) {
      return json({ total_count: checks.length, check_runs: checks });
    }
    if (pathname.endsWith("/reviews")) return json(reviews);
    throw new Error(`Unexpected request: ${pathname}`);
  }) as typeof fetch,
});

const outputs = new Map<string, string>();

/** One reconciler pass over `tenantIds`, with one set of lookups. */
async function pass(tenantIds = [DEFAULT_TENANT_ID], shadow = false) {
  const stoppedAt = stoppedExecutions(sfn, log);
  for (const tenantId of tenantIds) {
    await endStoppedRuns(
      {
        store: drizzleStoppedRunStore(db, MACHINE, () => NOW, tenantId),
        stoppedAt,
        runs: drizzleRunStore(db, () => NOW, tenantId),
        now: () => NOW,
        github: async () => ({
          reader: {
            pull: async () => ({ headSha: HEAD, baseSha: BASE }) as never,
            fileAt: async () => `gate:\n  check_run: ${checkRunSetting}\n`,
          },
          poster: () => new GitHubPoster(github, { log }),
        }),
      },
      {
        spend: { store: postgresSpend(db, tenantId), budgets: budgetsSchema.parse({}) },
        runOutputs: { getText: async (key) => outputs.get(key) },
        shadow,
        log,
      },
    );
  }
}

/** A review's execution and, unless `run` is false, the run its prepare step recorded. */
async function review(
  name: string,
  options: {
    tenantId?: string;
    number?: number;
    started?: number;
    run?: boolean;
    pool?: boolean;
    eventAt?: Date;
    request?: Carried;
  } = {},
) {
  const { tenantId = DEFAULT_TENANT_ID, number = 1, started = 60 } = options;
  const executionArn = arnOf(name);
  const eventAt = options.eventAt ?? minutesAgo(started);
  await db.insert(dispatchedExecutions).values({
    executionArn,
    tenantId,
    repo: "acme/shop",
    number,
    headSha: HEAD,
    eventAt,
    createdAt: minutesAgo(started),
    request: options.request ?? null,
    ...(options.pool === true ? { poolReservedUnits: "1.0000", poolBillingPeriod: "2026-12" } : {}),
  });
  if (options.run === false) return "";
  const { runId } = await start(name, options);
  checks.push({ id: checks.length + 1, external_id: runId, status: "in_progress" });
  return runId;
}

const start = (name: string, options: { tenantId?: string; number?: number; eventAt?: Date }) =>
  drizzleRunStore(db, () => NOW, options.tenantId).startRun({
    installationId: 5,
    repo: "Acme/Shop",
    number: options.number ?? 1,
    author: "dev",
    headSha: HEAD,
    baseSha: BASE,
    executionArn: arnOf(name),
    eventAt: options.eventAt ?? minutesAgo(60),
  });

const stopped = (name: string, minutes = 31) =>
  executions.set(arnOf(name), { status: "ABORTED", stopDate: minutesAgo(minutes) });

const statusOf = async (runId: string) =>
  (await db.select().from(reviewRuns).where(eq(reviewRuns.id, runId)))[0];

const ledgerOf = async (runId: string) =>
  (await db.select().from(spendLedger).where(eq(spendLedger.runId, runId)))[0];

/** Reserves two batches, and stores the output of the first: $0.30 of output tokens. */
async function reserve(runId: string, tenantId = DEFAULT_TENANT_ID) {
  const spend = postgresSpend(db, tenantId);
  const dispatched = [0, 1].map((index) => ({ index, tier: "standard" }));
  await spend.reserve(runId, { repo: "acme/shop", prNumber: 1 }, NOW, () => ({
    costUsd: 1.2,
    batches: 2,
    dispatched,
  }));
  await spend.recordFacts(runId, dispatched, undefined);
  // The ledger's clock is the database's.
  await db
    .update(spendLedger)
    .set({ createdAt: minutesAgo(50) })
    .where(eq(spendLedger.runId, runId));
  outputs.set(
    runKeys(runId).batchOutput(0),
    JSON.stringify({
      version: 1,
      index: 0,
      transcriptKeys: [],
      error: "x",
      usage: { inputTokens: 0, outputTokens: 20_000, costUsd: 0 },
    }),
  );
}

describe("stopped reviews (NIC-2608)", () => {
  it("fails the run, settles its batches and ends its check, once", async () => {
    const runId = await review("one");
    await reserve(runId);
    stopped("one");
    await pass();

    expect(await statusOf(runId)).toMatchObject({ status: "failed", error: EXECUTION_STOPPED });
    // The finished batch at what it cost, and the one with no output at the run's average.
    expect(await ledgerOf(runId)).toMatchObject({ settled: true, costUsd: "0.9000" });
    expect(checks[0]).toMatchObject({
      status: "completed",
      conclusion: "action_required",
      output: { title: "Stopped", summary: expect.stringContaining("comment `@lgtmoose review`") },
    });
    expect(logs.map(({ message }) => message)).toEqual([
      "spend settled without a post",
      "stopped review ended",
    ]);

    // The next pass has nothing left to look up.
    await pass();
    expect(looked).toEqual([arnOf("one")]);
    expect(JSON.stringify([logs, await statusOf(runId), checks])).not.toContain(JOB);
  });

  it("drops the reservation of a run stopped in its prepare step", async () => {
    const runId = await review("preparing");
    const spend = postgresSpend(db);
    await spend.reserve(runId, { repo: "acme/shop", prNumber: 1 }, NOW, () => ({
      costUsd: 1,
      batches: 1,
    }));
    await db.update(spendLedger).set({ createdAt: minutesAgo(50) });
    stopped("preparing");
    await pass();
    expect(await ledgerOf(runId)).toBeUndefined();
  });

  it("ends the check neutral when the repository made it optional", async () => {
    checkRunSetting = "optional";
    await review("optional");
    stopped("optional");
    await pass();
    expect(checks[0]).toMatchObject({ conclusion: "neutral", output: { title: "Stopped" } });
  });

  it.each([
    ["running", { status: "RUNNING" }],
    // A redriven execution runs again, and may still have the time it was stopped.
    ["redriven", { status: "RUNNING", stopDate: minutesAgo(90) }],
    ["waiting to be redriven", { status: "PENDING_REDRIVE", stopDate: minutesAgo(90) }],
    ["succeeded", { status: "SUCCEEDED", stopDate: minutesAgo(90) }],
    ["failed", { status: "FAILED", stopDate: minutesAgo(90) }],
    ["timed out", { status: "TIMED_OUT", stopDate: minutesAgo(90) }],
    ["just stopped", { status: "ABORTED", stopDate: minutesAgo(29) }],
    ["stopped at an unknown time", { status: "ABORTED" }],
    ["gone", "ExecutionDoesNotExist"],
    ["unreadable", "InternalServerError"],
    ["throttled", "ThrottlingException"],
  ])("changes nothing when the execution is %s", async (_, execution) => {
    const runId = await review("left");
    await reserve(runId);
    executions.set(arnOf("left"), execution);
    await pass();
    expect(looked).toEqual([arnOf("left")]);
    expect((await statusOf(runId))?.status).toBe("running");
    expect((await ledgerOf(runId))?.settled).toBe(false);
    expect(checks[0]?.status).toBe("in_progress");
    expect(JSON.stringify(logs)).not.toContain(JOB);
  });

  it("logs a role without the permission once per pass, and looks up no more", async () => {
    await db
      .insert(tenants)
      .values([{ id: TENANT, githubInstallationId: 5, login: "acme", accountType: "User" }])
      .onConflictDoNothing();
    for (const name of ["a", "b"]) {
      await review(name);
      executions.set(arnOf(name), "AccessDeniedException");
    }
    await review("c", { tenantId: TENANT });
    await pass([DEFAULT_TENANT_ID, TENANT]);
    expect(looked).toHaveLength(1);
    expect(logs).toEqual([
      { message: "stopped reviews not looked up", fields: { error: "AccessDeniedException" } },
    ]);
  });

  it("looks up a limited number per pass, and only this workflow's recent ones", async () => {
    for (let i = 0; i <= LOOKUPS_PER_PASS; i += 1) await review(`many-${i}`, { number: i + 1 });
    await pass();
    expect(looked).toHaveLength(LOOKUPS_PER_PASS);

    await db.delete(pullRequests);
    await db.delete(dispatchedExecutions);
    looked = [];
    await review("old", { started: 15 * 24 * 60 });
    await review("new", { started: 29 });
    const runId = await review("elsewhere");
    const elsewhere = arnOf("elsewhere").replace(":review:", ":another:");
    await db
      .update(dispatchedExecutions)
      .set({ executionArn: elsewhere })
      .where(eq(dispatchedExecutions.executionArn, arnOf("elsewhere")));
    await db.update(reviewRuns).set({ executionArn: elsewhere }).where(eq(reviewRuns.id, runId));
    await pass();
    expect(looked).toEqual([]);
  });

  it("leaves a newer run of the pull request alone", async () => {
    const older = await review("older");
    const newer = await review("newer", { eventAt: minutesAgo(40) });
    await reserve(older);
    await reserve(newer);
    stopped("older");
    executions.set(arnOf("newer"), { status: "RUNNING" });
    await pass();
    expect((await statusOf(older))?.status).toBe("failed");
    expect((await statusOf(newer))?.status).toBe("running");
    expect(await ledgerOf(newer)).toMatchObject({ settled: false, costUsd: "1.2000" });
    expect(checks.map(({ status }) => status)).toEqual(["completed", "in_progress"]);
  });

  it("never passes the check on an approval from before it", async () => {
    checks.push({
      id: 1,
      external_id: "an-earlier-run",
      status: "completed",
      conclusion: "success",
      completed_at: minutesAgo(300).toISOString(),
      output: { title: "Approved", summary: "" },
    });
    await review("again");
    stopped("again");
    await pass();
    expect(checks[1]).toMatchObject({
      conclusion: "action_required",
      output: { title: "Stopped" },
    });
    expect(checks[0]?.conclusion).toBe("success");
  });

  it("doesn't call a review that is out stopped", async () => {
    const runId = await review("posted");
    const body = `<!-- lgtmoose-run:${runId}:complete -->`;
    reviews.push({ body, commit_id: HEAD, user: { type: "Bot" } });
    stopped("posted");
    await pass();
    expect(checks[0]).toMatchObject({
      conclusion: "action_required",
      output: { title: "Review result not known" },
    });
  });

  it("waits for GitHub, but no longer than the reservation would have counted", async () => {
    const runId = await review("unreachable");
    githubDown = true;
    stopped("unreachable", 5 * 60);
    await pass();
    expect((await statusOf(runId))?.status).toBe("running");
    stopped("unreachable", 6 * 60);
    await pass();
    expect((await statusOf(runId))?.status).toBe("failed");
  });

  it("writes nothing to GitHub in shadow mode", async () => {
    const runId = await review("shadow");
    githubDown = true;
    stopped("shadow");
    await pass([DEFAULT_TENANT_ID], true);
    expect((await statusOf(runId))?.status).toBe("failed");
  });

  describe("at a base the head wasn't reviewed at", () => {
    /** Stops a run there, and says whether the reconciler then queues the base change. */
    async function leavesBaseChange(request: Carried | undefined, reviewsCode?: boolean) {
      const runs = drizzleRunStore(db);
      const reviewed = await review("reviewed", { started: 120 });
      await runs.succeedRun(reviewed, {
        filesDone: 1,
        costUsd: undefined,
        headSha: HEAD,
        statusLabel: undefined,
        summaryCommentId: undefined,
      });
      await db.update(reviewRuns).set({ createdAt: minutesAgo(120), baseSha: "c".repeat(40) });
      const runId = await review("later", request === undefined ? {} : { request });
      if (reviewsCode !== undefined) {
        await runs.setPlan(runId, { reviewsCode, filesTotal: 0, kind: "full", fromSha: undefined });
      }
      stopped("later");
      await pass();
      const row = await statusOf(runId);
      expect(row?.status).toBe("failed");
      const store = drizzleReconcileStore(db);
      const pullRequestId = row?.pullRequestId ?? "";
      // Another base is always another change.
      expect(await store.baseBefore?.(pullRequestId, HEAD, "d".repeat(40))).toBeDefined();
      return (await store.baseBefore?.(pullRequestId, HEAD, BASE)) !== undefined;
    }

    const baseChange: Carried = { labels: [], baseChanged: true };
    const command: Carried = { labels: [], command: { kind: "review", actor: "dev" } };
    const answers: Carried = { labels: [], conversation: true };

    it.each<[string, Carried | undefined, boolean | undefined]>([
      ["the base change's review", baseChange, true],
      ["the base change's review, before its plan", baseChange, undefined],
      ["the base change's run that only decides again", baseChange, false],
      ["a review command's", command, true],
      ["a review nobody asked for", undefined, true],
    ])("doesn't queue the base change again for %s", async (_, request, reviewsCode) => {
      expect(await leavesBaseChange(request, reviewsCode)).toBe(false);
    });

    it.each<[string, Carried | undefined, boolean | undefined]>([
      ["replies or an explain", answers, true],
      ["replies or an explain, before its plan", answers, undefined],
      ["replies or an explain, beside another run", { ...answers, answersOnly: true }, false],
      ["a verification plan", undefined, false],
    ])("leaves it to be queued for a run for %s", async (_, request, reviewsCode) => {
      expect(await leavesBaseChange(request, reviewsCode)).toBe(true);
    });
  });

  describe("a later redrive", () => {
    it("settles the cost again at the same row, and holds no slot", async () => {
      const runId = await review("redriven", { pool: true });
      await reserve(runId);
      stopped("redriven");
      await pass();
      executions.set(arnOf("redriven"), { status: "RUNNING" });

      // Its prepare step finds its run, which stays failed until it posts.
      expect((await start("redriven", {})).runId).toBe(runId);
      expect((await statusOf(runId))?.status).toBe("failed");
      expect(await countGlobalActiveRuns(database, NOW, [DEFAULT_TENANT_ID])).toBe(0);
      // Neither its prepare step nor its post step adds to the settled row.
      const spend = postgresSpend(db);
      await spend.reserve(runId, { repo: "acme/shop", prNumber: 1 }, NOW, () => ({
        costUsd: 1.2,
        batches: 2,
      }));
      expect(await spend.settle(runId, 0.7)).toMatchObject({ wasSettled: true });
      expect((await db.select().from(spendLedger)).map(({ costUsd }) => costUsd)).toEqual([
        "0.7000",
      ]);
    });

    it("holds no slot either when it never had a run", async () => {
      await review("early", { run: false, pool: true });
      expect(await countGlobalActiveRuns(database, NOW, [DEFAULT_TENANT_ID])).toBe(1);
      stopped("early");
      await pass();
      expect(await countGlobalActiveRuns(database, NOW, [DEFAULT_TENANT_ID])).toBe(0);
      await start("early", {});
      expect(await countGlobalActiveRuns(database, NOW, [DEFAULT_TENANT_ID])).toBe(0);
    });
  });

  const database = db as unknown as Database;

  it("frees each tenant's own slot and units, and closes the queue's check", async () => {
    await db
      .insert(tenants)
      .values([
        { id: TENANT, githubInstallationId: 5, login: "acme", accountType: "User" },
        { id: OTHER, githubInstallationId: 6, login: "other", accountType: "User" },
      ])
      .onConflictDoNothing();
    for (const tenantId of [TENANT, OTHER]) {
      await upsertTenantPoolAllowance(database, {
        tenantId,
        now: NOW,
        monthlyUnitsLimit: 50,
        burstBucketCapacity: 10,
        maxConcurrentRuns: 1,
      });
    }
    await db.update(tenantPoolAllowances).set({ monthlyUnitsReserved: "1.0000" });
    const mine = await review("mine", { tenantId: TENANT, pool: true });
    const early = { number: 2, run: false, pool: true };
    await review("theirs", { tenantId: OTHER, ...early });
    await db.insert(priorityReviewQueue).values({
      tenantId: OTHER,
      lane: 1,
      status: "dispatched",
      installationId: 6,
      repo: "acme/shop",
      prNumber: 2,
      headSha: HEAD,
      actor: "dev",
      deliveryId: "d",
      jobPayload: {},
    });
    checks.push({ id: 9, external_id: queuedCheckExternalId(HEAD), status: "queued" });
    const reserved = async () =>
      Object.fromEntries(
        (await db.select().from(tenantPoolAllowances)).map((row) => [
          row.tenantId,
          Number(row.monthlyUnitsReserved),
        ]),
      );
    stopped("mine");
    stopped("theirs");

    await pass([TENANT]);
    expect((await statusOf(mine))?.status).toBe("failed");
    expect(await reserved()).toEqual({ [TENANT]: 0, [OTHER]: 1 });
    expect(await countGlobalActiveRuns(database, NOW, [TENANT])).toBe(0);
    expect(await countGlobalActiveRuns(database, NOW, [OTHER])).toBe(1);
    expect(checks.at(-1)?.status).toBe("queued");

    await pass([TENANT, OTHER]);
    expect(await reserved()).toEqual({ [TENANT]: 0, [OTHER]: 0 });
    expect(await countGlobalActiveRuns(database, NOW, [OTHER])).toBe(0);
    expect(checks.at(-1)).toMatchObject({ status: "completed", conclusion: "action_required" });
  });
});
