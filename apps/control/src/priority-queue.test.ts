import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import {
  dispatchedExecutions,
  hasPendingPriorityQueueWork,
  listQueuedPriorityEntries,
  priorityReviewQueue,
  pullRequests,
  tenantPoolAllowances,
  tenantPoolSubUsage,
  tenantRepositories,
  tenants,
  tryAcquirePoolDispatchSlot,
  upsertTenantPoolAllowance,
  verifyRuns,
  withTenant,
  type Database,
} from "@lgtmoose/db";
import { MIGRATIONS_FOLDER } from "@lgtmoose/db/migrate";
import {
  GitHubClient,
  GitHubPoster,
  type CloseCheckRunInput,
  type Poster,
  type QueuedCheckRunInput,
} from "@lgtmoose/poster";
import { and, eq, inArray } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { drizzleRunStore } from "./aws.js";
import { drizzleConversationStore } from "./conversation-aws.js";
import { drizzleReconcileStore } from "./reconcile-aws.js";
import { endCheckRun } from "./check-run-lifecycle.js";
import { drizzleChecksWaits, drizzleDispatchStore } from "./dispatch-aws.js";
import { dispatch, type DispatchDeps, type DispatchJob } from "./dispatch.js";
import {
  drizzlePriorityQueuePort,
  formatQueueCheckRun,
  refreshAndDrainAllTenants,
  refreshAndDrainTenantQueue,
  type RefreshQueueDeps,
} from "./priority-queue.js";
import type { Db } from "./database.js";
import { workflowJobSchema, type Carried } from "./job.js";
import { drizzleVerifyFindingStore } from "./verify-runs-aws.js";

const TENANT_ID = "11111111-1111-4111-8111-111111111111";

function makeExecutions() {
  const started: { name: string; input: unknown }[] = [];
  const running = new Set<string>();
  // As Step Functions does, an ended execution keeps its name.
  const ended = new Set<string>();
  const arnOf = (name: string) => `arn:aws:states:us-east-1:123:execution:review:${name}`;
  return {
    started,
    executions: {
      arnOf,
      async start(name: string, input: unknown) {
        if (running.has(arnOf(name)) || ended.has(arnOf(name))) return { started: false };
        running.add(arnOf(name));
        started.push({ name, input });
        return { started: true };
      },
      async status(arn: string) {
        if (running.has(arn)) return "RUNNING";
        return ended.has(arn) ? "SUCCEEDED" : undefined;
      },
      async deliveryOf() {
        return undefined;
      },
      async stop(arn: string) {
        if (running.delete(arn)) ended.add(arn);
      },
    },
  };
}

function makeFakePoster() {
  let nextCheckRunId = 100;
  const queuedCalls: { pull: unknown; input: QueuedCheckRunInput }[] = [];
  const closedCalls: { pull: unknown; input: CloseCheckRunInput }[] = [];
  const poster: Pick<Poster, "upsertQueuedCheckRun" | "closeCheckRun"> = {
    async closeCheckRun(pull, input) {
      closedCalls.push({ pull, input });
      return undefined;
    },
    async upsertQueuedCheckRun(pull, input) {
      queuedCalls.push({ pull, input });
      return input.existingId ?? ++nextCheckRunId;
    },
  };
  return { poster, queuedCalls, closedCalls };
}

interface LiveCheckRun {
  id: number;
  status?: string;
  conclusion?: string;
  external_id?: string;
  output?: { title?: string; text?: string };
}

/** A real poster on GitHub's check-runs endpoints for one commit, with each request's method. */
function liveGitHub() {
  const runs: LiveCheckRun[] = [];
  const calls: string[] = [];
  const github = { runs, calls, down: false };
  const fetchFn = (async (url: string | URL | Request, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    calls.push(method);
    if (github.down) return new Response("{}", { status: 422 });
    if (method === "GET") return Response.json({ check_runs: runs });
    const id = Number(/check-runs\/(\d+)$/.exec(url as string)?.[1] ?? runs.length + 1);
    const run = runs.find((candidate) => candidate.id === id) ?? { id };
    if (!runs.includes(run)) runs.push(run);
    const { output, ...fields } = JSON.parse(init?.body as string) as LiveCheckRun;
    Object.assign(run, fields, { output: { ...run.output, ...output } });
    if (run.status !== "completed") delete run.conclusion;
    return Response.json(run);
  }) as typeof fetch;
  const poster = new GitHubPoster(new GitHubClient({ token: async () => "", fetch: fetchFn }));
  return Object.assign(github, { poster });
}

function makeJob(overrides: Partial<DispatchJob> = {}): DispatchJob {
  const prNumber = overrides.prNumber ?? 1;
  return {
    kind: "pr_opened",
    deliveryId: `del-${prNumber}-${Math.random().toString(16).slice(2, 8)}`,
    installationId: 777,
    repo: "acme/app",
    prNumber,
    headSha: `${String(prNumber).padStart(40, "a")}`,
    actor: "alice",
    receivedAt: "2026-12-11T15:00:00Z",
    eventAt: "2026-12-11T15:00:00Z",
    ...overrides,
  };
}

describe("Cloud 4-lane priority queue and live check-run ETAs (NIC-1565)", () => {
  let pg: PGlite;
  let db: Db;

  beforeAll(async () => {
    pg = new PGlite({ extensions: { vector } });
    const pgliteDb = drizzle({ client: pg });
    await migrate(pgliteDb, { migrationsFolder: MIGRATIONS_FOLDER });
    db = pgliteDb as unknown as Db;

    await (db as unknown as Database).insert(tenants).values({
      id: TENANT_ID,
      githubInstallationId: 777,
      login: "acme",
      accountType: "Organization",
      plan: "pro",
    });

    // Seed PR #3 as already reviewed once so incremental pushes enter Lane 3 instead of Lane 2.
    await withTenant(db as unknown as Database, TENANT_ID, async (tx) => {
      await tx.insert(pullRequests).values({
        tenantId: TENANT_ID,
        installationId: 777,
        repo: "acme/app",
        number: 3,
        author: "alice",
        headSha: "0".repeat(40),
        baseSha: "1".repeat(40),
        lastReviewedSha: "0".repeat(40),
      });
    });
  }, 60_000);

  afterAll(async () => {
    await pg.close();
  });

  it("formats readable check-run title and summary with lane, position, and ETA", () => {
    const now = new Date("2026-12-11T15:00:00Z");
    const eta = new Date("2026-12-11T15:03:00Z");
    const formatted = formatQueueCheckRun({
      lane: 2,
      position: 3,
      queueLength: 5,
      estimatedStartAt: eta,
      reason: "burst_exhausted",
      now,
    });
    expect(formatted.title).toContain("Queued — Lane 2 (First PR review)");
    expect(formatted.title).toContain("#3 of 5");
    expect(formatted.title).toContain("~3m (15:03 UTC)");
    expect(formatted.summary).toContain("Lane 2 (First PR review)");
    expect(formatted.summary).toContain("#3 of 5");
    expect(formatted.summary).toContain("Daily working-day burst capacity");
  });

  it("queues excess work across 4 strict lanes instead of dropping, refreshes ETAs every minute, drains in priority order, and cancels closed PRs", async () => {
    let nowMs = Date.parse("2026-12-11T15:00:00Z");
    const now = () => new Date(nowMs);
    const { executions, started } = makeExecutions();
    const { poster, queuedCalls, closedCalls } = makeFakePoster();

    // Burst capacity starts at 1.0 -> first job admits immediately, excess jobs enter the 4-lane queue.
    await upsertTenantPoolAllowance(db as unknown as Database, {
      tenantId: TENANT_ID,
      now: now(),
      monthlyUnitsLimit: 50,
      burstBucketCapacity: 1,
      burstBucketAvailable: 1,
      maxConcurrentRuns: 2,
    });

    const priorityQueue = drizzlePriorityQueuePort(db, {
      now,
      log: () => undefined,
      onQueued: async (event) => {
        await refreshAndDrainTenantQueue(
          {
            db,
            executions,
            storeForTenant: (tenantId) => drizzleDispatchStore(db, now, tenantId),
            posterForInstallation: async () => poster,
            now,
            log: () => undefined,
          },
          event.tenantId,
        );
      },
    });

    const deps: DispatchDeps = {
      multiTenant: true,
      resolveTenant: async () => ({ allowed: true, tenantId: TENANT_ID, status: "active" }),
      executions,
      store: drizzleDispatchStore(db, now),
      storeForTenant: (tenantId) => drizzleDispatchStore(db, now, tenantId),
      priorityQueue,
      deadLetter: async () => undefined,
      now,
      log: () => undefined,
    };

    // 1. Immediate job consumes the 1.0 burst unit and starts right away.
    const admitted = await dispatch(deps, makeJob({ prNumber: 1 }));
    expect(admitted).toMatchObject({ action: "started" });
    expect(started).toHaveLength(1);

    // 2. Excess work is queued (NOT dropped or paused) across all 4 lanes:
    //    PR #4 (Lane 4 bot), PR #3 (Lane 3 re-review), PR #2 (Lane 2 first PR), PR #5 (Lane 1 human command).
    const qBot = await dispatch(
      deps,
      makeJob({ prNumber: 4, actor: "dependabot[bot]", botActor: true, deliveryId: "del-bot" }),
    );
    expect(qBot).toMatchObject({ action: "queued", lane: 4, position: 1, queueLength: 1 });

    const qReReview = await dispatch(
      deps,
      makeJob({
        kind: "pr_updated",
        prNumber: 3,
        actor: "alice",
        deliveryId: "del-rereview",
      }),
    );
    expect(qReReview).toMatchObject({ action: "queued", lane: 3, position: 1, queueLength: 2 });

    const qFirst = await dispatch(
      deps,
      makeJob({ kind: "pr_opened", prNumber: 2, actor: "bob", deliveryId: "del-first" }),
    );
    expect(qFirst).toMatchObject({ action: "queued", lane: 2, position: 1, queueLength: 3 });

    const qCommand = await dispatch(
      deps,
      makeJob({
        kind: "pr_updated",
        prNumber: 5,
        requested: "review",
        actor: "lead",
        deliveryId: "del-cmd",
      }),
    );
    expect(qCommand).toMatchObject({ action: "queued", lane: 1, position: 1, queueLength: 4 });

    // Live GitHub check runs were created in "queued" status showing live lane, position, and ETA.
    expect(
      queuedCalls.some((c) => c.input.status === "queued" && c.input.title.includes("Lane 1")),
    ).toBe(true);
    expect(
      queuedCalls.some((c) => c.input.status === "queued" && c.input.title.includes("Lane 2")),
    ).toBe(true);

    // 3. Advancing 61 seconds runs the 1-minute ETA refresh and updates queued check runs in place.
    const callsBeforeRefresh = queuedCalls.length;
    nowMs += 61_000;
    const refreshCounts = await refreshAndDrainAllTenants(
      {
        db,
        executions,
        storeForTenant: (tenantId) => drizzleDispatchStore(db, now, tenantId),
        posterForInstallation: async () => poster,
        now,
        log: () => undefined,
      },
      TENANT_ID,
    );
    expect(refreshCounts.checkRunsRefreshed).toBe(4);
    expect(queuedCalls.length).toBeGreaterThan(callsBeforeRefresh);
    expect(
      queuedCalls.slice(callsBeforeRefresh).every((c) => c.input.existingId !== undefined),
    ).toBe(true);

    // 4. Closing PR #4 cancels its queued bot entry.
    const closed = await dispatch(
      deps,
      makeJob({
        kind: "pr_closed",
        prNumber: 4,
        actor: "dependabot[bot]",
        deliveryId: "del-close-4",
      }),
    );
    expect(closed).toMatchObject({ action: "stopped" });

    // 5. Refilling burst capacity + running refresher drains strictly Lane 1 -> Lane 2 -> Lane 3
    //    and transitions dequeued check runs to `in_progress`, while closing canceled PR #4's check run.
    await upsertTenantPoolAllowance(db as unknown as Database, {
      tenantId: TENANT_ID,
      now: now(),
      monthlyUnitsLimit: 50,
      burstBucketCapacity: 10,
      burstBucketAvailable: 10,
      maxConcurrentRuns: 10,
    });
    const drained = await refreshAndDrainAllTenants(
      {
        db,
        executions,
        storeForTenant: (tenantId) => drizzleDispatchStore(db, now, tenantId),
        posterForInstallation: async () => poster,
        now,
        log: () => undefined,
      },
      TENANT_ID,
    );
    expect(drained.drained).toBe(3);
    expect(closedCalls.map((c) => [c.pull, c.input.conclusion])).toEqual([
      [{ owner: "acme", repo: "app", pull: 4 }, "action_required"],
    ]);

    // Verify exact priority execution dispatch sequence: PR #1 (initial) -> PR #5 (Lane 1) -> PR #2 (Lane 2) -> PR #3 (Lane 3).
    const dispatchedPrs = started.map((s) => (s.input as { prNumber: number }).prNumber);
    expect(dispatchedPrs).toEqual([1, 5, 2, 3]);
    expect(
      queuedCalls.filter((c) => c.input.status === "in_progress").length,
    ).toBeGreaterThanOrEqual(3);
  });

  // NIC-1659: the full review the approval gate waits for is of a reviewed head on purpose.
  it("starts the reconciler's full review of a reviewed head, which a plain push there doesn't", async () => {
    const TENANT_C = "44444444-4444-4444-8444-444444444444";
    const now = () => new Date("2026-12-11T18:00:00Z");
    await (db as unknown as Database).insert(tenants).values({
      id: TENANT_C,
      githubInstallationId: 444,
      login: "gamma",
      accountType: "Organization",
      plan: "pro",
    });
    await upsertTenantPoolAllowance(db as unknown as Database, {
      tenantId: TENANT_C,
      now: now(),
      monthlyUnitsLimit: 20,
      burstBucketCapacity: 5,
      burstBucketAvailable: 5,
      maxConcurrentRuns: 4,
    });
    const { executions, started } = makeExecutions();
    const deps: DispatchDeps = {
      multiTenant: true,
      resolveTenant: async () => ({ allowed: true, tenantId: TENANT_C, status: "active" }),
      executions,
      store: drizzleDispatchStore(db, now),
      storeForTenant: (tenantId) => drizzleDispatchStore(db, now, tenantId),
      priorityQueue: drizzlePriorityQueuePort(db, { now, log: () => undefined }),
      deadLetter: async () => undefined,
      now,
      log: () => undefined,
    };
    const head = "c".repeat(40);
    const pushed = makeJob({ prNumber: 30, installationId: 444, headSha: head, deliveryId: "p-1" });
    const first = await dispatch(deps, pushed);
    if (first.action !== "started") throw new Error("expected started");
    const runs = drizzleRunStore(db, now, TENANT_C);
    const run = await runs.startRun({
      installationId: 444,
      repo: "acme/app",
      number: 30,
      author: "alice",
      headSha: head,
      baseSha: "0".repeat(40),
      executionArn: first.executionArn,
    });
    await runs.succeedRun(run.runId, {
      filesDone: 1,
      costUsd: undefined,
      headSha: head,
      statusLabel: undefined,
      summaryCommentId: undefined,
    });
    await executions.stop(first.executionArn);

    const later = { kind: "pr_updated", eventAt: "2026-12-11T15:00:01Z" } as const;
    expect(await dispatch(deps, { ...pushed, deliveryId: "p-2" })).toMatchObject({
      action: "duplicate",
    });
    const gated = { ...pushed, ...later, deliveryId: "gate-1", fullForApproval: true as const };
    expect(await dispatch(deps, gated)).toMatchObject({ action: "retried" });
    expect(started.at(-1)?.input).toMatchObject({ fullForApproval: true, headSha: head });
  });

  describe("a full review and a decision-only job at capacity (NIC-2122)", () => {
    const TENANT_K = "99999999-9999-4999-8999-999999999999";
    const OTHER = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const now = () => new Date("2026-12-11T18:00:00Z");
    let prNumber = 400;
    let head = "";
    let deps: DispatchDeps;
    let started: { name: string; input: unknown }[];

    const capacity = (units: number) =>
      upsertTenantPoolAllowance(db as unknown as Database, {
        tenantId: TENANT_K,
        now: now(),
        monthlyUnitsLimit: 1000,
        burstBucketCapacity: 50,
        burstBucketAvailable: units,
        maxConcurrentRuns: 50,
      });
    const drain = (more: Partial<RefreshQueueDeps> = {}) =>
      refreshAndDrainTenantQueue(
        {
          db,
          executions: deps.executions,
          storeForTenant: (tenantId) => drizzleDispatchStore(db, now, tenantId),
          posterForInstallation: async () => makeFakePoster().poster,
          now,
          log: () => undefined,
          ...more,
        },
        TENANT_K,
      );
    const ran = () => started.map(({ input }) => (input as DispatchJob).deliveryId);

    beforeAll(async () => {
      await (db as unknown as Database).insert(tenants).values({
        id: TENANT_K,
        githubInstallationId: 990,
        login: "kilo",
        accountType: "Organization",
        plan: "pro",
      });
    });

    // Executions left running count toward the other tests' global cap, and entries left queued
    // would start in the next test.
    afterEach(async () => {
      for (const tenantId of [TENANT_K, OTHER]) {
        await withTenant(db as unknown as Database, tenantId, async (tx) => {
          await tx.delete(dispatchedExecutions).where(eq(dispatchedExecutions.tenantId, tenantId));
          await tx.delete(priorityReviewQueue).where(eq(priorityReviewQueue.tenantId, tenantId));
        });
      }
    });
    const setPaused = (by: string | undefined) =>
      drizzleConversationStore(db, now, TENANT_K).setPaused("acme/app", prNumber, by);

    // A PR whose head was reviewed, on a tenant with no capacity left.
    beforeEach(async () => {
      prNumber += 1;
      head = String(prNumber).padStart(40, "b");
      const made = makeExecutions();
      started = made.started;
      deps = {
        multiTenant: true,
        resolveTenant: async () => ({ allowed: true, tenantId: TENANT_K, status: "active" }),
        executions: made.executions,
        store: drizzleDispatchStore(db, now),
        storeForTenant: (tenantId) => drizzleDispatchStore(db, now, tenantId),
        priorityQueue: drizzlePriorityQueuePort(db, { now, log: () => undefined }),
        deadLetter: async () => undefined,
        now,
        log: () => undefined,
      };
      await capacity(10);
      const first = await dispatch(deps, job("push", {}));
      if (first.action !== "started") throw new Error("expected started");
      const runs = drizzleRunStore(db, now, TENANT_K);
      const run = await runs.startRun({
        installationId: 990,
        repo: "acme/app",
        number: prNumber,
        author: "alice",
        headSha: head,
        baseSha: "0".repeat(40),
        executionArn: first.executionArn,
      });
      await runs.succeedRun(run.runId, {
        filesDone: 1,
        costUsd: undefined,
        headSha: head,
        statusLabel: undefined,
        summaryCommentId: undefined,
      });
      await made.executions.stop(first.executionArn);
      started.length = 0;
      await capacity(0);
    });

    const job = (deliveryId: string, more: Partial<DispatchJob>) =>
      makeJob({
        kind: "pr_updated",
        prNumber,
        installationId: 990,
        headSha: head,
        eventAt: "2026-12-11T15:00:01Z",
        deliveryId: `${deliveryId}-${prNumber}`,
        ...more,
      });
    const fullReview = () => job("full", { requested: "full_review", actor: "bob" });
    const decisions: [string, () => DispatchJob][] = [
      [
        "a verify result",
        () =>
          job("decision", {
            requested: "review",
            claimsOnly: true,
            verifySettled: true,
            // As `decideAfterVerifyRun` queues it.
            eventAt: "1970-01-01T00:00:00Z",
          }),
      ],
      [
        "an override",
        () => job("decision", { requested: "review", claimsOnly: true, overrideDecision: true }),
      ],
      [
        "a review that only decides again",
        () => job("decision", { requested: "review", claimsOnly: true }),
      ],
      ["replies", () => job("decision", { requested: "replies" })],
    ];

    it.each(decisions)("runs the full review when %s is queued after it", async (_, decision) => {
      expect(await dispatch(deps, fullReview())).toMatchObject({ action: "queued" });
      expect(await dispatch(deps, decision())).toMatchObject({ action: "queued" });
      await capacity(10);
      await drain();
      expect(ran()).toEqual([`full-${prNumber}`]);
      expect(started[0]?.input).toMatchObject({ requested: "full_review", actor: "bob" });
    });

    // The `review` that runs has no `verifySettled`, so it must see the result itself.
    // On a bot's PR, the result's own job is in a later lane, and dropped.
    it.each([
      ["takes the place of", "alice", false],
      ["is kept over", "renovate[bot]", true],
    ])(
      "tells a review that %s a verify result's run of the result (NIC-2403)",
      async (_, actor, reviewFirst) => {
        const runs = drizzleRunStore(db, now, TENANT_K);
        const last = await runs.startRun({
          installationId: 990,
          repo: "acme/app",
          number: prNumber,
          author: "alice",
          headSha: head,
          baseSha: "0".repeat(40),
          executionArn: `decided-${prNumber}`,
        });
        await runs.recordShadow?.(last.runId, false);
        const counts = { blocking: 0, should_fix: 0, nit: 0 };
        await runs.succeedRun(last.runId, {
          filesDone: 1,
          costUsd: undefined,
          headSha: head,
          statusLabel: undefined,
          summaryCommentId: undefined,
          decision: { outcome: "approve", counts, holds: [] },
        });
        const [[, verifyResult] = [], , [, again] = []] = decisions;
        const review = () => dispatch(deps, { ...again!(), deliveryId: `again-${prNumber}` });
        const stale = async () => runs.decisionStale?.(last.pullRequestId, head, false);
        expect(await stale()).toBe(false);
        if (reviewFirst) await review();
        const [verify] = await withTenant(db as unknown as Database, TENANT_K, (tx) =>
          tx
            .insert(verifyRuns)
            .values({
              tenantId: TENANT_K,
              repo: "acme/app",
              prNumber,
              headSha: head,
              baseRef: "main",
              configSha: "0".repeat(40),
              requestedBy: "bob",
              requestKey: "1",
              environment: "staging",
              setup: {},
              blocking: true,
              status: "running",
            })
            .returning({ id: verifyRuns.id }),
        );
        await drizzleVerifyFindingStore(db, now, TENANT_K).raiseVerifyFindings(
          last.pullRequestId,
          verify?.id ?? "",
          head,
          [{ scenarioId: "cart", fingerprint: "verify:cart", title: "Cart", body: "Failed." }],
          "blocking",
        );
        // Its actor is the PR's author, as `decideAfterVerifyRun` queues it.
        await dispatch(deps, { ...verifyResult!(), actor, deliveryId: `verify-${prNumber}` });
        if (!reviewFirst) await review();
        await capacity(10);
        await drain();
        expect(ran()).toEqual([`again-${prNumber}`]);
        expect(started[0]?.input).not.toHaveProperty("verifySettled");
        expect(await stale()).toBe(true);
      },
    );

    it.each([10, 0])(
      "compares the base of a reviewed head, with %i units left (NIC-2363)",
      async (units) => {
        await capacity(units);
        const eventAt = "2026-12-11T15:00:02Z";
        await dispatch(deps, job("base", { baseChanged: true, eventAt }));
        await capacity(10);
        await drain();
        expect(started).toMatchObject([{ input: { baseChanged: true } }]);
        await deps.executions.stop(deps.executions.arnOf(started[0]!.name), "done");
        // As does a push back to it, a later event.
        await capacity(units);
        await dispatch(deps, job("back", { eventAt: "2026-12-11T15:00:03Z" }));
        await capacity(10);
        await drain();
        expect(started[1]).toMatchObject({ input: { baseChanged: true, headSha: head } });
      },
    );

    it.each([10, 0])(
      "holds a changed base on a paused PR through later sweeps, until `resume`, with %i units left (NIC-2373)",
      async (units) => {
        const NOW = "1".repeat(40);
        const runs = drizzleRunStore(db, now, TENANT_K);
        const inHand = (pullRequestId: string) =>
          drizzleReconcileStore(db, now, TENANT_K)
            .baseBefore?.(pullRequestId, head, NOW)
            .then((reviewed) => reviewed === undefined);
        const starts = async (jobToRun: DispatchJob) => {
          await capacity(units);
          const result = await dispatch(deps, jobToRun);
          await capacity(10);
          await drain();
          return result;
        };
        await setPaused("bob");
        await starts(job("base", { baseChanged: true, eventAt: "2026-12-11T15:00:02Z" }));
        expect(ran()).toEqual([`base-${prNumber}`]);
        // Its run waits (`workflow-recheck-claims.test.ts` has it).
        const executionArn = deps.executions.arnOf(started[0]!.name);
        const run = await runs.startRun({
          installationId: 990,
          repo: "acme/app",
          number: prNumber,
          author: "alice",
          headSha: head,
          baseSha: NOW,
          executionArn,
        });
        await runs.turnAwayRun(run.runId, "trigger");
        await deps.executions.stop(executionArn, "done");
        // Every sweep finds the change in hand. One that queued its job before starts nothing again.
        expect(await inHand(run.pullRequestId)).toBe(true);
        expect(await inHand(run.pullRequestId)).toBe(true);
        for (let sweep = 0; sweep < 2; sweep += 1) {
          await starts(job("base", { baseChanged: true, eventAt: "2026-12-11T15:00:02Z" }));
        }
        expect(started).toHaveLength(1);
        // The job `resume` queues starts the run that reviews it.
        const resumed = () =>
          job("resume", { kind: "pr_opened", eventAt: "2026-12-11T15:00:03Z", actor: "bob" });
        await setPaused(undefined);
        await starts(resumed());
        await starts(resumed());
        expect(ran()).toEqual([`base-${prNumber}`, `resume-${prNumber}`]);
        expect(started[1]?.input).toMatchObject({ baseChanged: true, headSha: head });
      },
    );

    // Its diff may be another: the head's review doesn't make it a duplicate (NIC-2363).
    it.each(decisions)("reviews for a changed base when %s is queued", async (_, decision) => {
      const edited = () => job("base", { baseChanged: true, eventAt: "2026-12-11T15:00:02Z" });
      expect(await dispatch(deps, decision())).toMatchObject({ action: "queued" });
      expect(await dispatch(deps, edited())).toMatchObject({ action: "queued" });
      // One that only decides again after it doesn't take its place.
      await dispatch(deps, { ...decision(), deliveryId: `later-${prNumber}` });
      await capacity(10);
      await drain();
      expect(ran()).toContain(`base-${prNumber}`);
      expect(started.map(({ input }) => input)).toContainEqual(
        expect.objectContaining({ baseChanged: true, headSha: head }),
      );
    });

    it.each(decisions)("runs the full review when %s starts at once", async (_, decision) => {
      expect(await dispatch(deps, fullReview())).toMatchObject({ action: "queued" });
      await capacity(10);
      expect(await dispatch(deps, decision())).toMatchObject({ action: "retried" });
      await drain();
      expect(ran()).toEqual([`decision-${prNumber}`, `full-${prNumber}`]);
    });

    it.each(decisions)("runs only the full review when it follows %s", async (_, decision) => {
      for (const units of [0, 10]) {
        await capacity(0);
        started.length = 0;
        const full = { ...fullReview(), deliveryId: `full-${units}-${prNumber}` };
        const earlier = decision();
        const queuedFirst = { ...earlier, deliveryId: `decision-${units}-${prNumber}` };
        expect(await dispatch(deps, queuedFirst)).toMatchObject({ action: "queued" });
        await capacity(units);
        await dispatch(deps, full);
        await capacity(10);
        await drain();
        expect(ran()).toEqual([full.deliveryId]);
        await deps.executions.stop(deps.executions.arnOf(started[0]!.name), "done");
      }
    });

    it("keeps a review that only decides again when an override follows, not the other way (NIC-2196)", async () => {
      const again = { requested: "review", claimsOnly: true } as const;
      const review = () => job("review", { ...again, actor: "bob" });
      const override = () => job("override", { ...again, overrideDecision: true });
      for (const order of [
        [review, override],
        [override, review],
      ]) {
        for (const one of order) await dispatch(deps, one());
        await capacity(10);
        await drain();
        expect(ran()).toEqual([`review-${prNumber}`]);
        // Started from the queue, a push that stops it carries it on.
        await dispatch(deps, push());
        expect(started[1]?.input).toMatchObject({ requested: "review", actor: "bob" });
        await deps.executions.stop(deps.executions.arnOf(started[1]!.name), "done");
        prNumber += 1000;
        started.length = 0;
        await capacity(0);
      }
    });

    it.each(["queued", "started from the queue"])(
      "carries nothing on from an override %s when a push comes (NIC-2196)",
      async (state) => {
        const more = { requested: "review", claimsOnly: true, overrideDecision: true } as const;
        await dispatch(deps, job("override", more));
        await capacity(10);
        if (state !== "queued") await drain();
        await dispatch(deps, push());
        expect(started.at(-1)?.input).toMatchObject({ headSha: next(), actor: "carol" });
        expect(started.at(-1)?.input).not.toHaveProperty("requested");
      },
    );

    const next = () => head.replace(/^b/, "c");
    const push = (more: Partial<DispatchJob> = {}) =>
      job("next", { headSha: next(), actor: "carol", eventAt: "2026-12-11T15:00:02Z", ...more });
    const inputs = () => started.map(({ input }) => input);
    const rows = () =>
      withTenant(db as unknown as Database, TENANT_K, (tx) =>
        tx
          .select()
          .from(priorityReviewQueue)
          .where(
            and(
              eq(priorityReviewQueue.tenantId, TENANT_K),
              eq(priorityReviewQueue.prNumber, prNumber),
              eq(priorityReviewQueue.status, "queued"),
            ),
          ),
      );

    describe("a push while a request is queued (NIC-2123)", () => {
      it.each([
        ["starts at once", 10],
        ["is queued", 0],
      ])("carries on the full review, once, when it %s", async (_, units) => {
        await dispatch(deps, fullReview());
        await capacity(units);
        await dispatch(deps, push());
        await dispatch(deps, push());
        if (units === 0) {
          // It counts toward who asked, not who pushed.
          expect(await rows()).toMatchObject([{ lane: 1, actor: "bob", headSha: next() }]);
        }
        await capacity(10);
        // Delivered again as there's capacity, before the queue drains.
        await dispatch(deps, push());
        await drain();
        expect(inputs()).toEqual([
          expect.objectContaining({ headSha: next(), requested: "full_review", actor: "bob" }),
        ]);
        // The command, delivered again.
        await dispatch(deps, fullReview());
        await drain();
        expect(started).toHaveLength(1);
      });

      it("carries on what a queued push carries: its command, labels and replies' duty", async () => {
        await dispatch(deps, job("replies", { requested: "replies" }));
        await dispatch(deps, push());
        const label = { kind: "pr_labeled", label: "ship", headSha: next() } as const;
        await dispatch(deps, job("label", { ...label, eventAt: "2026-12-11T15:00:03Z" }));
        await dispatch(deps, {
          ...job("bug", { ...label, label: "bug", eventAt: "2026-12-11T15:00:03Z" }),
          actor: "dave",
        });
        const third = head.replace(/^b/, "d");
        const later = { headSha: third, eventAt: "2026-12-11T15:00:04Z" };
        await dispatch(deps, { ...push(later), deliveryId: "third" });
        await capacity(10);
        await drain();
        expect(inputs()).toEqual([
          expect.objectContaining({ headSha: third, answersConversation: true }),
        ]);
        expect(started[0]?.input).toMatchObject({
          carriedLabels: [
            { label: "ship", actor: "alice" },
            { label: "bug", actor: "dave" },
          ],
        });
        expect(started[0]?.input).not.toHaveProperty("requested");
      });

      const again = () =>
        job("again", { requested: "review", claimsOnly: true, actor: "bob", commentId: 5 });

      it.each([
        ["starts at once", 10],
        ["is queued", 0],
      ])(
        "carries on a review that only decides again as from its running run, when it %s (NIC-2199)",
        async (_, units) => {
          const carried = [];
          for (const state of ["queued", "running"]) {
            await dispatch(deps, again());
            await capacity(10);
            if (state === "running") await drain();
            await capacity(units);
            await dispatch(deps, push());
            if (units === 0) {
              // It counts toward who asked, not who pushed.
              expect(await rows()).toMatchObject([{ lane: 1, actor: "bob", headSha: next() }]);
            }
            await capacity(10);
            await drain();
            expect(started).toHaveLength(state === "running" ? 2 : 1);
            const { input } = started.at(-1)!;
            expect(input).toMatchObject({ headSha: next(), requested: "review", actor: "bob" });
            expect(input).not.toHaveProperty("claimsOnly");
            carried.push({ ...(input as DispatchJob), prNumber: 0, deliveryId: "next" });
            prNumber += 1000;
            started.length = 0;
            await capacity(0);
          }
          expect(carried[0]).toEqual(carried[1]);
        },
      );

      const notAsked: [string, () => DispatchJob, object][] = [
        ...decisions
          .slice(0, 2)
          .map(([name, decision]): [string, () => DispatchJob, object] => [name, decision, {}]),
        [
          "a reviewed commit marked ready",
          () => job("ready", { kind: "pr_ready", actor: "bob" }),
          {},
        ],
        [
          "replies",
          () => job("replies", { requested: "replies", actor: "bob" }),
          { answersConversation: true },
        ],
        [
          "an explain",
          () => job("explain", { requested: "explain", actor: "bob" }),
          { answersConversation: true },
        ],
        [
          "the reconciler's full review for an approval",
          () => job("approval", { fullForApproval: true, actor: "bob" }),
          {},
        ],
      ];

      it.each(notAsked.flatMap((row) => [10, 0].map((units) => [...row, units] as const)))(
        "asks for no review for %s (NIC-2199)",
        async (_, queued, duty, units) => {
          expect(await dispatch(deps, queued())).toMatchObject({ action: "queued" });
          await capacity(units);
          await dispatch(deps, push());
          await capacity(10);
          await drain();
          expect(started).toHaveLength(1);
          expect(started[0]?.input).toMatchObject({ headSha: next(), actor: "carol", ...duty });
          for (const mark of ["requested", "claimsOnly", "fullForApproval"]) {
            expect(started[0]?.input).not.toHaveProperty(mark);
          }
        },
      );

      it.each([
        ["reopened", 10, { kind: "pr_opened" }],
        ["reopened", 0, { kind: "pr_opened" }],
        ["labelled", 10, { kind: "pr_labeled", label: "bug" }],
        ["labelled", 0, { kind: "pr_labeled", label: "bug" }],
      ] as const)(
        "gives a PR %s at its own commit no review that only decides again (NIC-2199)",
        async (_, units, other) => {
          // Reviewed by a draft's run that found it on GitHub: no execution has the commit's name.
          const reviewed = { headSha: next(), eventAt: "2026-12-11T15:00:02Z" };
          const runs = drizzleRunStore(db, now, TENANT_K);
          const run = await runs.startRun({
            installationId: 990,
            repo: "acme/app",
            number: prNumber,
            author: "alice",
            headSha: next(),
            baseSha: "0".repeat(40),
            executionArn: `draft-${prNumber}`,
          });
          await runs.succeedRun(run.runId, {
            filesDone: 1,
            costUsd: undefined,
            headSha: next(),
            statusLabel: undefined,
            summaryCommentId: undefined,
          });
          await dispatch(deps, { ...again(), ...reviewed });
          await capacity(units);
          await dispatch(deps, job("other", { ...reviewed, ...other, actor: "carol" }));
          await capacity(10);
          await drain();
          // A label's own run is gated as a label's: it isn't the review someone asked for.
          for (const input of inputs()) {
            const { requested, claimsOnly } = input as DispatchJob;
            expect(claimsOnly).toBe(requested === undefined ? undefined : true);
          }
        },
      );

      const settles: [string, () => DispatchJob][] = [
        ["a verify result", () => ({ ...decisions[0]![1](), actor: "alice" })],
        ["marking it ready", () => job("decision", { kind: "pr_ready" })],
      ];
      it.each(
        settles.flatMap(([name, settle]) => [
          [name, "", settle, false] as const,
          [name, " and a push follows", settle, true] as const,
        ]),
      )(
        "keeps a review that only decides again when %s starts at once%s (NIC-2354)",
        async (_name, _then, settle, pushed) => {
          await dispatch(deps, again());
          await capacity(10);
          await dispatch(deps, settle());
          expect(inputs()[0]).toMatchObject({ claimsOnly: true, verifySettled: true });
          expect(await rows()).toMatchObject([{ actor: "bob", deliveryId: again().deliveryId }]);
          if (pushed) await dispatch(deps, push());
          await drain();
          expect(ran()).toEqual([
            settle().deliveryId,
            pushed ? push().deliveryId : again().deliveryId,
          ]);
          expect(inputs()[1]).toMatchObject({ requested: "review", actor: "bob" });
        },
      );

      // The review may find nothing left to do, and then decides nothing.
      it.each(settles)(
        "still decides for %s that is queued after a review that only decides again (NIC-2354)",
        async (_, settle) => {
          await dispatch(deps, again());
          expect(await dispatch(deps, settle())).toMatchObject({ action: "queued" });
          await capacity(10);
          await drain();
          expect(ran()).toEqual([settle().deliveryId]);
          expect(inputs()[0]).toMatchObject({ claimsOnly: true, verifySettled: true });
        },
      );

      it.each([10, 0])(
        "carries on a review that only decides again past the reconciler's full review, with %i units left (NIC-2354)",
        async (units) => {
          await dispatch(deps, again());
          await capacity(units);
          await dispatch(deps, job("approval", { fullForApproval: true }));
          await capacity(10);
          await drain();
          // The full review does what was asked too: only one of them runs.
          expect(ran()).toEqual([units === 0 ? again().deliveryId : `approval-${prNumber}`]);
          await dispatch(deps, push());
          expect(inputs()).toHaveLength(2);
          expect(inputs()[1]).toMatchObject({
            headSha: next(),
            requested: "review",
            actor: "bob",
          });
        },
      );

      const at2 = { eventAt: "2026-12-11T15:00:02Z", actor: "carol" };
      const nextPush = () => push({ eventAt: "2026-12-11T15:00:04Z" });
      const replacing: [string, () => Promise<DispatchJob>][] = [
        ["a base change", async () => job("other", { ...at2, baseChanged: true })],
        [
          "`resume`, which queues a reopen's job",
          async () => {
            // The review was asked for while the PR was paused.
            await setPaused("bob");
            await setPaused(undefined);
            return job("other", { ...at2, kind: "pr_opened", commentId: 6 });
          },
        ],
        [
          "a push back to the commit",
          async () => {
            // The push off it came on a paused PR, and left the review queued.
            await setPaused("bob");
            expect(await dispatch(deps, push())).toEqual({ action: "paused" });
            await setPaused(undefined);
            return job("other", { ...at2, eventAt: "2026-12-11T15:00:03Z" });
          },
        ],
      ];

      it.each(replacing)(
        "carries on a review that only decides again past %s that starts at once (NIC-2406)",
        async (_, replace) => {
          await dispatch(deps, again());
          const other = await replace();
          await capacity(10);
          // Each delivered twice.
          for (let delivery = 0; delivery < 2; delivery += 1) await dispatch(deps, other);
          await drain();
          // It decides again itself: only one of them runs.
          expect(ran()).toEqual([other.deliveryId]);
          expect(inputs()[0]).toMatchObject({
            baseChanged: true,
            claimsOnly: true,
            verifySettled: true,
          });
          expect(await rows()).toEqual([]);
          for (let delivery = 0; delivery < 2; delivery += 1) await dispatch(deps, nextPush());
          await drain();
          expect(inputs()).toHaveLength(2);
          expect(inputs()[1]).toMatchObject({
            headSha: next(),
            requested: "review",
            actor: "bob",
          });
          expect(inputs()[1]).not.toHaveProperty("claimsOnly");
        },
      );

      it.each(replacing)(
        "carries on no review past %s when nobody asked for the queued decision (NIC-2406)",
        async (_, replace) => {
          await dispatch(deps, { ...decisions[0]![1](), actor: "alice" });
          const other = await replace();
          await capacity(10);
          await dispatch(deps, other);
          await dispatch(deps, nextPush());
          await drain();
          expect(ran()).toEqual([other.deliveryId, nextPush().deliveryId]);
          expect(inputs()[1]).not.toHaveProperty("requested");
        },
      );

      it.each(replacing)(
        "carries on nothing past %s that ended before the push (NIC-2406)",
        async (_, replace) => {
          await dispatch(deps, again());
          const other = await replace();
          await capacity(10);
          await dispatch(deps, other);
          await deps.executions.stop(deps.executions.arnOf(started[0]!.name), "done");
          await dispatch(deps, nextPush());
          await drain();
          expect(inputs()).toHaveLength(2);
          expect(inputs()[1]).not.toHaveProperty("requested");
        },
      );

      const waiting: [string, () => Promise<DispatchJob>][] = [
        ...replacing,
        ...settles.map(([name, settle]): [string, () => Promise<DispatchJob>] => [
          name,
          async () => settle(),
        ]),
      ];
      const bobs = { kind: "review", actor: "bob" };
      const carriesOn = () => {
        expect(inputs().at(-1)).toMatchObject({
          headSha: next(),
          requested: "review",
          actor: "bob",
        });
        expect(inputs().at(-1)).not.toHaveProperty("claimsOnly");
      };
      const store = (tenantId: string) => drizzleDispatchStore(db, now, tenantId);

      it.each(
        waiting.flatMap(([name, replace]) => [
          [name, "while it waits", replace, false] as const,
          [name, "once it started from the queue", replace, true] as const,
        ]),
      )(
        "carries on a review that only decides again past %s that is queued, for a push %s (NIC-2444)",
        async (_, _when, replace, starts) => {
          await dispatch(deps, again());
          const [before] = await rows();
          const other = await replace();
          // Each delivered twice.
          for (let delivery = 0; delivery < 2; delivery += 1) await dispatch(deps, other);
          // It keeps the place, and is its own job: nothing of it counts toward the review's asker.
          const { id, seq, lane } = before!;
          expect(await rows()).toMatchObject([
            { id, seq, lane, actor: other.actor, jobPayload: { __replaced: bobs } },
          ]);
          await capacity(10);
          if (starts) {
            await drain();
            expect(ran()).toEqual([other.deliveryId]);
            expect(inputs()[0]).toMatchObject({
              actor: other.actor,
              claimsOnly: true,
              verifySettled: true,
            });
            expect(inputs()[0]).not.toHaveProperty("__replaced");
            expect(inputs()[0]).not.toHaveProperty("replaced");
          }
          for (let delivery = 0; delivery < 2; delivery += 1) await dispatch(deps, nextPush());
          await drain();
          expect(inputs()).toHaveLength(starts ? 2 : 1);
          carriesOn();
        },
      );

      it.each(waiting)(
        "carries it on once past %s delivered again as there's capacity (NIC-2444)",
        async (_, replace) => {
          await dispatch(deps, again());
          const other = await replace();
          await dispatch(deps, other);
          await capacity(10);
          await dispatch(deps, other);
          await drain();
          expect(ran()).toEqual([other.deliveryId]);
          await dispatch(deps, nextPush());
          expect(inputs()).toHaveLength(2);
          carriesOn();
        },
      );

      it.each(waiting)(
        "carries it on past %s that a base change then replaces in the queue (NIC-2444)",
        async (_, replace) => {
          await dispatch(deps, again());
          await dispatch(deps, await replace());
          const base = { ...at2, eventAt: "2026-12-11T15:00:03Z", baseChanged: true } as const;
          await dispatch(deps, job("base", base));
          expect(await rows()).toMatchObject([
            { actor: "carol", jobPayload: { baseChanged: true, __replaced: bobs } },
          ]);
          await capacity(10);
          await drain();
          expect(ran()).toEqual([`base-${prNumber}`]);
          await dispatch(deps, nextPush());
          carriesOn();
        },
      );

      it("carries it on past two verify results, the second starting at once (NIC-2444)", async () => {
        await dispatch(deps, again());
        await dispatch(deps, settles[0]![1]());
        await capacity(10);
        await dispatch(deps, { ...settles[0]![1](), deliveryId: "second" });
        await drain();
        expect(ran()).toEqual(["second"]);
        await dispatch(deps, nextPush());
        carriesOn();
      });

      it("leaves it with a queued base change when a verify result starts at once (NIC-2444)", async () => {
        await dispatch(deps, again());
        const base = await replacing[0]![1]();
        await dispatch(deps, base);
        await capacity(10);
        await dispatch(deps, settles[0]![1]());
        expect(await rows()).toMatchObject([{ jobPayload: { __replaced: bobs } }]);
        await drain();
        await deps.executions.stop(deps.executions.arnOf(started[1]!.name), "done");
        expect(ran()).toEqual([settles[0]![1]().deliveryId, base.deliveryId]);
        // The base change's run did it.
        await dispatch(deps, nextPush());
        expect(inputs()[2]).not.toHaveProperty("requested");
      });

      it.each(settles)(
        "decides for %s as its own job when it stops a run that holds the review (NIC-2444)",
        async (_, settle) => {
          await dispatch(deps, again());
          await dispatch(deps, await replacing[0]![1]());
          await capacity(10);
          await drain();
          const decision = { ...settle(), actor: "alice" };
          if (decision.kind === "pr_ready") decision.eventAt = "2026-12-11T15:00:03Z";
          await dispatch(deps, decision);
          expect(inputs()[1]).toMatchObject({ actor: "alice", verifySettled: true });
          await dispatch(deps, nextPush());
          expect(inputs()).toHaveLength(3);
          carriesOn();
        },
      );

      it("holds nothing in someone's own review, which is carried on as theirs (NIC-2444)", async () => {
        await dispatch(deps, again());
        await dispatch(deps, settles[0]![1]());
        await dispatch(deps, { ...again(), actor: "zoe", deliveryId: "zoe" });
        const [row] = await rows();
        expect(row).toMatchObject({ actor: "zoe" });
        expect(row?.jobPayload).not.toHaveProperty("__replaced");
      });

      it.each(waiting)(
        "carries on nothing past %s that ended, or on a PR closed since (NIC-2444)",
        async (_, replace) => {
          for (const end of ["ended", "closed"]) {
            await dispatch(deps, again());
            await dispatch(deps, await replace());
            if (end === "closed") {
              await dispatch(deps, nextPush());
              await dispatch(deps, push({ kind: "pr_closed", eventAt: "2026-12-11T15:00:05Z" }));
              expect(await rows()).toEqual([]);
            }
            await capacity(10);
            await drain();
            if (end === "ended") {
              await deps.executions.stop(deps.executions.arnOf(started[0]!.name), "done");
            }
            await dispatch(deps, push({ kind: "pr_opened", eventAt: "2026-12-11T15:00:06Z" }));
            expect(inputs().at(-1)).toMatchObject({ headSha: next(), actor: "carol" });
            expect(inputs().at(-1)).not.toHaveProperty("requested");
            prNumber += 1000;
            started.length = 0;
            await capacity(0);
          }
        },
      );

      it.each([
        ["the first try to record it", 1, "started"],
        ["its start", 0, "not started"],
      ])("carries it on when %s fails in the drain (NIC-2444)", async (_, failures, state) => {
        await dispatch(deps, again());
        const other = await replacing[0]![1]();
        await dispatch(deps, other);
        await capacity(10);
        let left = failures;
        await drain({
          storeForTenant: (tenantId) => ({
            ...store(tenantId),
            async carry(...args) {
              left -= 1;
              if (left >= 0) throw new Error("the database is away");
              await store(tenantId).carry(...args);
            },
          }),
          ...(state === "started"
            ? {}
            : {
                executions: {
                  ...deps.executions,
                  start: () => Promise.reject(new Error("throttled")),
                },
              }),
        });
        expect(ran()).toEqual(state === "started" ? [other.deliveryId] : []);
        await dispatch(deps, nextPush());
        await dispatch(deps, nextPush());
        await drain();
        expect(inputs()).toHaveLength(state === "started" ? 2 : 1);
        carriesOn();
      });

      it("reads an entry with and without the field, in an older version and this one (NIC-2444)", async () => {
        // An older version passes the field on to the run, whose job parser drops it.
        const older = { ...again(), __replaced: bobs };
        expect(workflowJobSchema.parse(older)).toEqual(workflowJobSchema.parse(again()));
        await dispatch(deps, again());
        await dispatch(deps, await replacing[0]![1]());
        for (const stored of [undefined, { kind: "other" }]) {
          const [row] = await rows();
          const jobPayload = { ...row!.jobPayload, __replaced: stored };
          await withTenant(db as unknown as Database, TENANT_K, (tx) =>
            tx
              .update(priorityReviewQueue)
              .set({ jobPayload })
              .where(eq(priorityReviewQueue.id, row!.id)),
          );
          const pull = { tenantId: TENANT_K, repo: "acme/app", prNumber, actor: "carol" };
          const read = await deps.priorityQueue!.queuedForPr!(pull);
          expect(read.jobs).toMatchObject([{ baseChanged: true }]);
          expect(read.jobs[0]).not.toHaveProperty("replaced");
        }
        await capacity(10);
        await dispatch(deps, nextPush());
        expect(inputs()).toMatchObject([{ headSha: next(), actor: "carol" }]);
        expect(inputs()[0]).not.toHaveProperty("requested");
      });

      it("carries nothing on a paused PR, and leaves the request for the first push once resumed", async () => {
        await dispatch(deps, fullReview());
        await setPaused("bob");
        expect(await dispatch(deps, push())).toEqual({ action: "paused" });
        expect(await rows()).toMatchObject([{ headSha: head, actor: "bob" }]);
        await setPaused(undefined);
        const third = head.replace(/^b/, "d");
        const later = { headSha: third, eventAt: "2026-12-11T15:00:04Z" };
        await dispatch(deps, { ...push(later), deliveryId: "third" });
        expect(await rows()).toMatchObject([{ headSha: third, actor: "bob" }]);
      });

      it("asks for nothing when the PR was closed and opened again", async () => {
        await dispatch(deps, fullReview());
        await dispatch(deps, push({ kind: "pr_closed" }));
        await dispatch(deps, push({ kind: "pr_opened", eventAt: "2026-12-11T15:00:05Z" }));
        const [row] = await rows();
        expect(row?.jobPayload).not.toHaveProperty("requested");
      });

      it("takes nothing from another tenant's PR of the same name", async () => {
        await (db as unknown as Database)
          .insert(tenants)
          .values({
            id: OTHER,
            githubInstallationId: 991,
            login: "lima",
            accountType: "Organization",
            plan: "pro",
          })
          .onConflictDoNothing();
        await dispatch(deps, fullReview());
        const theirs: DispatchDeps = {
          ...deps,
          resolveTenant: async () => ({ allowed: true, tenantId: OTHER, status: "active" }),
        };
        await upsertTenantPoolAllowance(db as unknown as Database, {
          tenantId: OTHER,
          now: now(),
          monthlyUnitsLimit: 100,
          burstBucketCapacity: 50,
          burstBucketAvailable: 10,
          maxConcurrentRuns: 50,
        });
        await dispatch(theirs, push({ installationId: 991 }));
        expect(started).toHaveLength(1);
        expect(started[0]?.input).not.toHaveProperty("requested");
        expect(await rows()).toMatchObject([{ headSha: head, actor: "bob" }]);
      });
    });

    describe("a push while the queue starts the entry it took (NIC-2125)", () => {
      type Meanwhile = () => Promise<unknown>;
      const store = (tenantId: string) => drizzleDispatchStore(db, now, tenantId);
      /** A pass during which `meanwhile` happens once an entry is taken, before it's recorded. */
      const beforeRecord = (meanwhile: Meanwhile) =>
        drain({
          storeForTenant: (tenantId) => ({
            ...store(tenantId),
            async record(...args) {
              await meanwhile();
              await store(tenantId).record(...args);
            },
          }),
        });
      /** As it's recorded, before its execution starts. */
      const beforeStart = (meanwhile: Meanwhile) =>
        drain({
          async posterForInstallation() {
            await meanwhile();
            return makeFakePoster().poster;
          },
        });
      /** A pass that dies there: the entry stays taken, and no later pass takes it again. */
      const crashed = async (meanwhile: Meanwhile) => {
        await drain({
          storeForTenant: (tenantId) => ({
            ...store(tenantId),
            record: () => Promise.reject(new Error("the pass died")),
          }),
        });
        await meanwhile();
        await drain();
      };
      const third = () => head.replace(/^b/, "d");
      const later = (more: Partial<DispatchJob> = {}) => ({
        ...push({ headSha: third(), eventAt: "2026-12-11T15:00:04Z", ...more }),
        deliveryId: `third-${prNumber}`,
      });
      // A run for a head the PR moved on from ends as superseded in prepare, before any model call.
      const reviewed = () =>
        started
          .map(({ input }) => input as DispatchJob & { carriedLabels?: unknown })
          .filter(({ headSha }) => headSha !== head);
      const stopAllAsEnded = async () => {
        for (const { name } of started) {
          await deps.executions.stop(deps.executions.arnOf(name), "ended");
        }
      };
      const finish = async () => {
        const runs = drizzleRunStore(db, now, TENANT_K);
        for (const { name, input } of started) {
          const executionArn = deps.executions.arnOf(name);
          const { runId } = await runs.startRun({
            installationId: 990,
            repo: "acme/app",
            number: prNumber,
            author: "alice",
            headSha: (input as DispatchJob).headSha!,
            baseSha: "0".repeat(40),
            executionArn,
          });
          await runs.succeedRun(runId, {
            filesDone: 1,
            costUsd: undefined,
            headSha: (input as DispatchJob).headSha!,
            statusLabel: undefined,
            summaryCommentId: undefined,
          });
          await deps.executions.stop(executionArn, "ended");
        }
      };

      it.each([
        ["before it's recorded", beforeRecord, 1],
        ["before it's started", beforeStart, 1],
        ["after its pass crashed", crashed, 0],
      ])("carries its command on, once: %s", async (_, pass, old) => {
        await dispatch(deps, fullReview());
        await capacity(10);
        await pass(() => dispatch(deps, push()));
        expect(reviewed()).toMatchObject([
          { headSha: next(), requested: "full_review", actor: "bob" },
        ]);
        expect(started).toHaveLength(1 + old);
        // The push delivered again, and the next one once that review ended.
        await finish();
        await dispatch(deps, push());
        await dispatch(deps, later());
        await drain();
        expect(reviewed()).toHaveLength(2);
        expect(reviewed()[1]).toMatchObject({ headSha: third(), actor: "carol" });
        expect(reviewed()[1]).not.toHaveProperty("requested");
      });

      it.each([
        ["before the take", (at: Meanwhile) => at().then(() => drain()), 0],
        ["after the start", (at: Meanwhile) => drain().then(at), 1],
      ])("carries it once for a push %s, as before", async (_, pass, old) => {
        await dispatch(deps, fullReview());
        await capacity(10);
        await pass(() => dispatch(deps, push()));
        expect(reviewed()).toMatchObject([{ headSha: next(), requested: "full_review" }]);
        expect(started).toHaveLength(1 + old);
      });

      it("takes nothing on from an entry whose review has ended", async () => {
        await dispatch(deps, fullReview());
        await capacity(10);
        await drain();
        await finish();
        await dispatch(deps, push());
        expect(started).toHaveLength(2);
        expect(reviewed()).toMatchObject([{ headSha: next(), actor: "carol" }]);
        expect(reviewed()[0]).not.toHaveProperty("requested");
      });

      it("leaves it with that push when the entry's run then ends as superseded (NIC-2193)", async () => {
        await dispatch(deps, fullReview());
        await capacity(10);
        await beforeRecord(() => dispatch(deps, push()));
        const old = started.find(({ input }) => (input as DispatchJob).headSha === head)!;
        const executionArn = deps.executions.arnOf(old.name);
        const runs = drizzleRunStore(db, now, TENANT_K);
        const { runId } = await runs.startRun({
          installationId: 990,
          repo: "acme/app",
          number: prNumber,
          author: "alice",
          headSha: head,
          baseSha: "0".repeat(40),
          executionArn,
        });
        await runs.supersedeRun(runId);
        await stopAllAsEnded();
        expect(await store(TENANT_K).supersededUnplanned(executionArn)).toBe(true);
        await dispatch(deps, later());
        expect(reviewed().map(({ requested }) => requested)).toEqual(["full_review", undefined]);
      });

      it("hands it to the next push while the first one's review runs", async () => {
        await dispatch(deps, fullReview());
        await capacity(10);
        await beforeRecord(async () => {
          await dispatch(deps, push());
          await dispatch(deps, later());
        });
        expect(reviewed().map(({ headSha }) => headSha)).toEqual([next(), third()]);
        expect(reviewed()[1]).toMatchObject({ requested: "full_review", actor: "bob" });
        const first = deps.executions.arnOf(started[0]!.name);
        expect(await deps.executions.status(first)).toBe("SUCCEEDED");
      });

      it("carries on a label too", async () => {
        const label = {
          kind: "pr_labeled",
          label: "ship",
          actor: "dave",
          headSha: next(),
        } as const;
        await dispatch(deps, job("label", { ...label, eventAt: "2026-12-11T15:00:02Z" }));
        await capacity(10);
        await beforeRecord(() => dispatch(deps, later()));
        expect(reviewed().find(({ headSha }) => headSha === third())).toMatchObject({
          carriedLabels: [{ label: "ship", actor: "dave" }],
        });
      });

      it("takes nothing on for the entry's own commit, whose run reviews it", async () => {
        const at = { headSha: next(), eventAt: "2026-12-11T15:00:02Z" };
        await dispatch(deps, { ...fullReview(), ...at });
        await capacity(10);
        await beforeRecord(() => dispatch(deps, push({ kind: "pr_ready" })));
        const asked = reviewed().filter(({ requested }) => requested === "full_review");
        expect(asked).toMatchObject([{ deliveryId: `full-${prNumber}` }]);
      });

      it("takes nothing on once the PR was closed and opened again", async () => {
        await dispatch(deps, fullReview());
        await capacity(10);
        await crashed(async () => {
          await dispatch(deps, push({ kind: "pr_closed" }));
          await dispatch(deps, later({ kind: "pr_opened" }));
        });
        expect(reviewed()).toHaveLength(1);
        expect(reviewed()[0]).not.toHaveProperty("requested");
      });

      it("takes nothing on from an entry taken more than 5 minutes ago", async () => {
        await dispatch(deps, fullReview());
        await capacity(10);
        await crashed(async () => {
          const at = () => new Date(now().getTime() + 5 * 60_000 + 1);
          const priorityQueue = drizzlePriorityQueuePort(db, { now: at, log: () => undefined });
          await dispatch({ ...deps, priorityQueue }, push());
        });
        expect(reviewed()).toHaveLength(1);
        expect(reviewed()[0]).not.toHaveProperty("requested");
      });
    });

    describe("what a job for the same head does to a queued one (NIC-2124)", () => {
      it.each([
        ["starts at once", 10],
        ["is queued", 0],
      ])("runs the full review alone when a review that %s follows it", async (_, units) => {
        const at = { headSha: next(), eventAt: "2026-12-11T15:00:02Z" };
        await dispatch(deps, { ...fullReview(), ...at });
        await capacity(units);
        await dispatch(deps, job("review", { requested: "review", ...at }));
        await capacity(10);
        await drain();
        expect(inputs()).toEqual([
          expect.objectContaining({ requested: "full_review", actor: "bob" }),
        ]);
      });

      it("counts a replaced entry toward who asked last", async () => {
        await dispatch(deps, decisions[0]![1]());
        await dispatch(deps, fullReview());
        expect(await rows()).toMatchObject([{ actor: "bob" }]);
      });

      it.each(decisions.slice(0, 2))(
        "still decides again when replies follow %s",
        async (_, decision) => {
          await dispatch(deps, decision());
          await dispatch(deps, job("replies", { requested: "replies" }));
          await capacity(10);
          await drain();
          expect(ran()).toEqual([`decision-${prNumber}`]);
        },
      );

      it("still decides again when replies that start at once follow a verify result", async () => {
        await dispatch(deps, decisions[0]![1]());
        await capacity(10);
        await dispatch(deps, job("replies", { requested: "replies" }));
        await drain();
        expect(ran()).toEqual([`replies-${prNumber}`, `decision-${prNumber}`]);
      });

      const at = () => ({ headSha: next(), eventAt: "2026-12-11T15:00:02Z" });
      const label = (more: Partial<DispatchJob> = {}) =>
        job("label", { kind: "pr_labeled", label: "bug", actor: "dave", ...at(), ...more });
      const review = () => job("review", { requested: "review", ...at() });
      const bug = { carriedLabels: [{ label: "bug", actor: "dave" }] };
      const queuedBefore: [string, () => DispatchJob[], object][] = [
        ["a push", () => [push()], { kind: "pr_updated", actor: "carol" }],
        ["an opened PR", () => [push({ kind: "pr_opened" })], { kind: "pr_opened" }],
        ["a review", () => [review()], { requested: "review" }],
        ["a full review", () => [{ ...fullReview(), ...at() }], { requested: "full_review" }],
        [
          "a push that carries a full review",
          () => [fullReview(), push()],
          { requested: "full_review", actor: "bob" },
        ],
        [
          "replies",
          () => [job("replies", { requested: "replies", ...at() })],
          { requested: "replies" },
        ],
      ];

      it.each(queuedBefore.flatMap((row) => [10, 0].map((units) => [...row, units] as const)))(
        "adds a label to %s queued for the head, and runs that once",
        async (_, before, runs, units) => {
          for (const earlier of before()) await dispatch(deps, earlier);
          await capacity(units);
          await dispatch(deps, label());
          await dispatch(deps, label());
          await capacity(10);
          await drain();
          await dispatch(deps, label());
          await dispatch(deps, before().at(-1)!);
          await drain();
          expect(inputs()).toEqual([expect.objectContaining({ ...runs, ...bug })]);
        },
      );

      it("runs a label on a paused PR in place of a push queued before", async () => {
        await dispatch(deps, push());
        await setPaused("bob");
        await capacity(10);
        await dispatch(deps, label());
        await drain();
        expect(ran()).toEqual([`label-${prNumber}`]);
      });

      it("leaves a queued push alone when a bot adds a label", async () => {
        await dispatch(deps, push());
        await dispatch(deps, label({ actor: "some[bot]", botActor: true }));
        await capacity(10);
        await dispatch(deps, label({ actor: "some[bot]", botActor: true }));
        await drain();
        expect(inputs()).toEqual([expect.objectContaining({ kind: "pr_updated", actor: "carol" })]);
      });

      it.each([
        ["a push", () => push(), { kind: "pr_updated" }],
        [
          "replies",
          () => job("replies", { requested: "replies", ...at() }),
          { requested: "replies" },
        ],
      ])("adds a queued label to %s", async (_, later, runs) => {
        await dispatch(deps, label());
        await dispatch(deps, later());
        await capacity(10);
        await drain();
        expect(inputs()).toEqual([expect.objectContaining({ ...runs, ...bug })]);
      });
    });

    describe("a check job that starts while one for its head is queued (NIC-2140)", () => {
      const bob = { command: { kind: "full_review" as const, actor: "bob" }, labels: [] };
      const waits = () => drizzleChecksWaits(db, TENANT_K);
      const wait = (request?: Carried) =>
        waits().wait("acme/app", prNumber, head, "pending", now(), request);
      const check = (n: number) => job(`check-${n}`, { kind: "pr_checks", actor: "ci[bot]" });
      const label = () => job("label", { kind: "pr_labeled", label: "bug", actor: "dave" });
      beforeEach(() => {
        deps.checksWaitsForTenant = (tenantId) => drizzleChecksWaits(db, tenantId);
      });
      /** The started run read the passing checks (which clears the wait), and ended. */
      const finish = async () => {
        await waits().clear("acme/app", prNumber);
        await deps.executions.stop(deps.executions.arnOf(started.at(-1)!.name), "done");
      };

      it.each([
        ["someone asked for", bob, { requested: "full_review", actor: "bob" }],
        ["the approval gate waits for", { labels: [], fullForApproval: true }, {}],
      ] as const)("runs the full review %s once", async (_, request, runs) => {
        await wait({ ...request, labels: [] });
        expect(await dispatch(deps, check(1))).toMatchObject({ action: "queued" });
        await capacity(10);
        expect(await dispatch(deps, check(2))).toMatchObject({ action: "retried" });
        await finish();
        await drain();
        expect(ran()).toEqual([`check-2-${prNumber}`]);
        expect(inputs()).toMatchObject([runs]);
      });

      it.each([10, 0])("keeps a label added to the queued one", async (units) => {
        await wait(bob);
        await dispatch(deps, check(1));
        await dispatch(deps, label());
        await capacity(units);
        await dispatch(deps, check(2));
        await capacity(10);
        await drain();
        expect(inputs()).toEqual([
          expect.objectContaining({
            requested: "full_review",
            actor: "bob",
            carriedLabels: [{ label: "bug", actor: "dave" }],
          }),
        ]);
      });

      it("takes on a full review only the queued one still holds", async () => {
        await wait(bob);
        await dispatch(deps, check(1));
        await waits().clear("acme/app", prNumber);
        await wait({ labels: [], fullForApproval: true });
        await capacity(10);
        await dispatch(deps, check(2));
        await finish();
        await drain();
        expect(inputs()).toEqual([
          expect.objectContaining({ requested: "full_review", actor: "bob" }),
        ]);
      });

      it("resumes again when the run that started ended before it read the checks", async () => {
        await wait(bob);
        await dispatch(deps, check(1));
        await capacity(10);
        await dispatch(deps, check(2));
        await deps.executions.stop(deps.executions.arnOf(started[0]!.name), "failed");
        await dispatch(deps, check(3));
        expect(ran()).toEqual([`check-2-${prNumber}`, `check-3-${prNumber}`]);
        expect(inputs()[1]).toMatchObject({ requested: "full_review", actor: "bob" });
      });

      it("leaves a job queued for the head that isn't a check job, and another head's", async () => {
        for (const queued of [fullReview(), push()]) {
          await capacity(0);
          await dispatch(deps, queued);
          await wait({ labels: [], fullForApproval: true });
          const before = await rows();
          expect(before).toHaveLength(1);
          await capacity(10);
          const sent = { ...check(1), deliveryId: `beside-${queued.deliveryId}` };
          expect(await dispatch(deps, sent)).toMatchObject({ action: "retried" });
          expect(started.at(-1)?.input).not.toHaveProperty("requested");
          expect(await rows()).toEqual(before);
          await finish();
        }
      });
    });

    describe("a command whose asker is at their daily limit (NIC-2126)", () => {
      const at = () => ({ headSha: next(), eventAt: "2026-12-11T15:00:03Z" });
      const label = () =>
        job("label", { kind: "pr_labeled", label: "bug", actor: "dave", ...at() });
      const zoe = (more: Partial<DispatchJob> = {}) =>
        job("zoe", { requested: "review", actor: "zoe", ...at(), ...more });
      const full = () => ({ ...fullReview(), headSha: next(), eventAt: "2026-12-11T15:00:01Z" });
      const review = () => ({ ...full(), requested: "review" as const });
      const daily = (perPersonDailyLimit: number | null, burstBucketAvailable = 10) =>
        upsertTenantPoolAllowance(db as unknown as Database, {
          tenantId: TENANT_K,
          now: now(),
          monthlyUnitsLimit: 1000,
          burstBucketCapacity: 50,
          burstBucketAvailable,
          maxConcurrentRuns: 50,
          perPersonDailyLimit,
        });
      const spend = (actor: string) =>
        withTenant(db as unknown as Database, TENANT_K, (tx) =>
          tx.insert(tenantPoolSubUsage).values({
            tenantId: TENANT_K,
            usageDay: "2026-12-11",
            scopeKind: "person",
            scopeKey: actor,
            unitsUsed: "5.0000",
          }),
        );
      const clear = () =>
        withTenant(db as unknown as Database, TENANT_K, (tx) =>
          tx.delete(tenantPoolSubUsage).where(eq(tenantPoolSubUsage.tenantId, TENANT_K)),
        );
      // Bob has spent the day's units; everyone else has some left.
      beforeEach(async () => {
        await clear();
        await spend("bob");
        await daily(5, 0);
      });
      afterEach(async () => {
        await clear();
        await daily(null);
      });

      it.each(
        [
          ["push", fullReview, push, { actor: "carol" }] as const,
          ["review of the same commit", full, zoe, { actor: "zoe", requested: "review" }] as const,
        ].flatMap((row) => [5, 0].map((units) => [...row, units] as const)),
      )(
        "runs someone else's %s as theirs, and ends the command",
        async (_, command, other, theirs, units) => {
          await dispatch(deps, command());
          await daily(5, units);
          await dispatch(deps, other());
          await dispatch(deps, other());
          await daily(5);
          await drain();
          await daily(null);
          await dispatch(deps, command());
          await dispatch(deps, other());
          await drain();
          expect(inputs()).toEqual([expect.objectContaining({ headSha: next(), ...theirs })]);
          expect(inputs()[0]).not.toMatchObject({ requested: "full_review" });
        },
      );

      it.each([5, 0])(
        "runs someone else's push as theirs over a review that only decides again (NIC-2199)",
        async (units) => {
          const again = { requested: "review", claimsOnly: true, actor: "bob" } as const;
          await dispatch(deps, job("again", again));
          await daily(5, units);
          await dispatch(deps, push());
          await daily(5);
          await drain();
          expect(inputs()).toMatchObject([{ headSha: next(), actor: "carol" }]);
          expect(inputs()[0]).not.toHaveProperty("requested");
          await daily(null);
          await drain();
          expect(started).toHaveLength(1);
        },
      );

      it("leaves that review queued for a label on its own commit (NIC-2199)", async () => {
        const again = { requested: "review", claimsOnly: true, actor: "bob" } as const;
        await dispatch(deps, job("again", again));
        await daily(5);
        const other = { ...label(), headSha: head };
        expect(await dispatch(deps, other)).toMatchObject({ action: "duplicate" });
        await daily(null);
        await drain();
        expect(ran()).toEqual([`again-${prNumber}`]);
      });

      it("decides again with a push to its own commit, in its place (NIC-2199)", async () => {
        const again = { requested: "review", claimsOnly: true, actor: "bob" } as const;
        await dispatch(deps, job("again", again));
        await daily(5);
        // It compares the base (NIC-2363), and decides again when the diff is the same.
        const same = push({ kind: "pr_opened", headSha: head });
        expect(await dispatch(deps, same)).toMatchObject({ action: "retried" });
        await daily(null);
        await drain();
        expect(inputs()).toEqual([
          expect.objectContaining({ baseChanged: true, claimsOnly: true, verifySettled: true }),
        ]);
        // Its asker is at their daily limit: a push after it carries nothing on (NIC-2406).
        await dispatch(deps, push({ eventAt: "2026-12-11T15:00:04Z" }));
        expect(inputs()).toHaveLength(2);
        expect(inputs()[1]).not.toHaveProperty("requested");
      });

      it.each(["when it's replaced", "when the push comes", "when the run starts"])(
        "carries on no review a queued base change replaced, its asker at the limit %s (NIC-2444)",
        async (when) => {
          const again = { requested: "review", claimsOnly: true, actor: "bob" } as const;
          const base = { baseChanged: true, actor: "carol", eventAt: push().eventAt } as const;
          if (when !== "when it's replaced") await daily(null, 0);
          await dispatch(deps, job("again", again));
          await dispatch(deps, job("base", base));
          const [row] = await rows();
          const held = row?.jobPayload.__replaced;
          expect(held).toEqual(
            when === "when it's replaced" ? undefined : { kind: "review", actor: "bob" },
          );
          await daily(5);
          if (when === "when the run starts") await drain();
          await dispatch(deps, push({ eventAt: "2026-12-11T15:00:04Z" }));
          expect(inputs().at(-1)).toMatchObject({ headSha: next(), actor: "carol" });
          expect(inputs().at(-1)).not.toHaveProperty("requested");
        },
      );

      it.each([
        ["full review", full, 5],
        ["full review", full, 0],
        ["review", review, 5],
        ["review", review, 0],
      ])("runs someone else's label, and leaves the %s queued", async (_, command, units) => {
        await dispatch(deps, command());
        await daily(5, units);
        await dispatch(deps, label());
        await dispatch(deps, label());
        await daily(5);
        await drain();
        expect(ran()).toEqual([`label-${prNumber}`]);
        await daily(null);
        await drain();
        await dispatch(deps, label());
        await drain();
        expect(ran()).toEqual([`label-${prNumber}`, `full-${prNumber}`]);
      });

      it.each([
        ["push", 5, push],
        ["push", 0, push],
        ["review", 5, zoe],
        ["review", 0, zoe],
      ])("gives a %s the ended command's labels and replies' duty", async (_, units, other) => {
        await daily(null, 0);
        await dispatch(deps, job("replies", { requested: "replies", ...at() }));
        await dispatch(deps, { ...review(), eventAt: at().eventAt });
        await dispatch(deps, label());
        await daily(5, units);
        await dispatch(deps, other({ eventAt: at().eventAt }));
        await daily(5);
        await drain();
        expect(inputs()).toEqual([
          expect.objectContaining({
            actor: other().actor,
            carriedLabels: [{ label: "bug", actor: "dave" }],
            answersConversation: true,
          }),
        ]);
      });

      it.each([5, 0])("starts nothing for a label on a reviewed commit", async (units) => {
        await dispatch(deps, fullReview());
        await daily(5, units);
        const added = { ...label(), headSha: head };
        expect(await dispatch(deps, added)).toMatchObject({ action: "duplicate" });
        await daily(5);
        await drain();
        expect(ran()).toEqual([]);
        await daily(null);
        await drain();
        expect(ran()).toEqual([`full-${prNumber}`]);
      });

      it("runs someone else's push as theirs when the queue has just taken the command", async () => {
        await clear();
        await daily(1, 0);
        await dispatch(deps, fullReview());
        await daily(1);
        // Its start takes the day's last unit.
        await drain({
          async posterForInstallation() {
            await dispatch(deps, push());
            return makeFakePoster().poster;
          },
        });
        expect(inputs()).toMatchObject([{ actor: "carol", headSha: next() }, { headSha: head }]);
        expect(inputs()[0]).not.toHaveProperty("requested");
      });

      it("lets the next push go ahead when the asker reaches the limit after one took it on", async () => {
        await daily(null, 0);
        await dispatch(deps, fullReview());
        await dispatch(deps, push());
        await daily(5);
        await drain();
        expect(ran()).toEqual([]);
        const third = { headSha: head.replace(/^b/, "d"), eventAt: "2026-12-11T15:00:04Z" };
        await dispatch(deps, { ...push(third), deliveryId: "third" });
        await drain();
        expect(ran()).toEqual(["third"]);
        expect(inputs()).toMatchObject([{ actor: "carol", headSha: third.headSha }]);
        expect(inputs()[0]).not.toHaveProperty("requested");
      });
    });
  });

  describe("a dequeued review's check run (NIC-1758, NIC-1760)", () => {
    const TENANT_D = "55555555-5555-4555-8555-555555555555";
    const now = () => new Date("2026-12-11T18:00:00Z");
    let store: ReturnType<typeof drizzleDispatchStore>;
    let runs: ReturnType<typeof drizzleRunStore>;

    beforeAll(async () => {
      await (db as unknown as Database).insert(tenants).values({
        id: TENANT_D,
        githubInstallationId: 555,
        login: "delta",
        accountType: "Organization",
        plan: "pro",
      });
      await upsertTenantPoolAllowance(db as unknown as Database, {
        tenantId: TENANT_D,
        now: now(),
        monthlyUnitsLimit: 50,
        burstBucketCapacity: 20,
        burstBucketAvailable: 20,
        maxConcurrentRuns: 20,
      });
      store = drizzleDispatchStore(db, now, TENANT_D);
      runs = drizzleRunStore(db, now, TENANT_D);
    });

    // Nothing left for the other tests' passes over every tenant.
    afterAll(() =>
      withTenant(db as unknown as Database, TENANT_D, (tx) =>
        tx.delete(priorityReviewQueue).where(eq(priorityReviewQueue.tenantId, TENANT_D)),
      ),
    );

    const headOf = (prNumber: number) => String(prNumber).padStart(40, "d");
    const enqueue = (
      prNumber: number,
      lane = 3,
      status: "queued" | "dispatched" = "queued",
      headSha = headOf(prNumber),
    ) =>
      withTenant(db as unknown as Database, TENANT_D, (tx) =>
        tx.insert(priorityReviewQueue).values({
          tenantId: TENANT_D,
          lane,
          status,
          installationId: 555,
          repo: "acme/app",
          prNumber,
          headSha,
          actor: "alice",
          deliveryId: `d-${prNumber}`,
          jobPayload: {
            ...makeJob({ prNumber, installationId: 555, headSha }),
            __executionName: `run-${prNumber}`,
          },
        }),
      );
    const drain = (
      executions: ReturnType<typeof makeExecutions>["executions"],
      poster: ReturnType<typeof makeFakePoster>["poster"],
      onSignal: (signal?: AbortSignal) => void = () => undefined,
    ) =>
      refreshAndDrainTenantQueue(
        {
          db,
          executions,
          storeForTenant: () => store,
          posterForInstallation: async (_id, signal) => {
            if (signal !== undefined) onSignal(signal);
            return poster;
          },
          dequeueUpdateMs: 1000,
          now,
          log: () => undefined,
        },
        TENANT_D,
      );
    const run = (prNumber: number, executionArn: string, headSha = headOf(prNumber)) =>
      runs.startRun({
        installationId: 555,
        repo: "acme/app",
        number: prNumber,
        author: "alice",
        headSha,
        baseSha: "0".repeat(40),
        executionArn,
      });
    const record = (prNumber: number, executionArn: string, headSha = headOf(prNumber)) =>
      store.record("acme/app", prNumber, {
        executionArn,
        headSha,
        eventAt: now(),
      });

    it("sets it in progress before the execution starts, so nothing undoes the run's takeover", async () => {
      const { executions } = makeExecutions();
      const { poster, queuedCalls, closedCalls } = makeFakePoster();
      const start = executions.start.bind(executions);
      const before: number[] = [];
      executions.start = async (name, input) => {
        before.push(queuedCalls.length);
        return start(name, input);
      };
      await enqueue(50);
      expect(await drain(executions, poster)).toMatchObject({ drained: 1 });
      expect(before).toEqual([1]);
      expect(queuedCalls.map((call) => call.input.status)).toEqual(["in_progress"]);
      expect(closedCalls).toEqual([]);
    });

    it("starts the review when the check run can't be updated", async () => {
      const { executions, started } = makeExecutions();
      await enqueue(51);
      const poster = {
        ...makeFakePoster().poster,
        upsertQueuedCheckRun: async () => {
          throw new Error("GitHub 502");
        },
      };
      expect(await drain(executions, poster)).toMatchObject({ drained: 1, errors: 0 });
      expect(started).toHaveLength(1);
    });

    it("starts the review when the check run's update hangs, and stops that update", async () => {
      const { executions, started } = makeExecutions();
      await enqueue(56);
      let signal: AbortSignal | undefined;
      const poster = {
        ...makeFakePoster().poster,
        upsertQueuedCheckRun: () => new Promise<number>(() => undefined),
      };
      const counts = await drain(executions, poster, (given) => (signal = given));
      expect(counts).toMatchObject({ drained: 1, errors: 0 });
      expect(started).toHaveLength(1);
      // Aborted before the start: no request goes out after it.
      expect(signal?.aborted).toBe(true);
    });

    it("closes it when the execution doesn't start", async () => {
      const { executions } = makeExecutions();
      const { poster, closedCalls } = makeFakePoster();
      executions.start = async () => {
        throw new Error("throttled");
      };
      await enqueue(52);
      expect(await drain(executions, poster)).toMatchObject({ drained: 0, errors: 1 });
      // Started, though the call threw: its run closes the check run.
      executions.start = async (name) => {
        const status = executions.status.bind(executions);
        const arn = executions.arnOf(name);
        executions.status = async (asked) => (asked === arn ? "RUNNING" : status(asked));
        throw new Error("timed out");
      };
      await enqueue(55);
      await drain(executions, poster);
      executions.start = async () => ({ started: false });
      await enqueue(53);
      expect(await drain(executions, poster)).toMatchObject({ drained: 0 });
      expect(closedCalls.map((call) => call.input)).toMatchObject(
        [52, 53].map((pr) => ({
          headSha: headOf(pr),
          conclusion: "action_required",
          queued: true,
        })),
      );
      expect(JSON.stringify(closedCalls)).not.toContain("arn:");
    });

    it("names the head an ended run left only once no other review of it is running or queued", async () => {
      const left = { installationId: 555, repo: "acme/app", pull: 54, headSha: headOf(54) };
      const asked = async (executionArn: string) => runs.headLeftByQueue?.({ executionArn });
      await record(54, "arn:one");
      const one = await run(54, "arn:one");
      // The queue never had the head.
      expect(await asked("arn:one")).toBeUndefined();
      await enqueue(54, 3, "dispatched");
      expect(await asked("arn:one")).toEqual(left);
      expect(await runs.headLeftByQueue?.({ runId: one.runId })).toEqual(left);
      expect(await asked("arn:unknown")).toBeUndefined();
      // Still the commit the queue had it for once a retry reviews a newer one (NIC-2471).
      await run(54, "arn:one", headOf(59));
      expect(await runs.headLeftByQueue?.({ runId: one.runId })).toEqual(left);

      // Another execution for the head, before and once it has a run.
      await record(54, "arn:two");
      expect(await asked("arn:one")).toBeUndefined();
      const two = await run(54, "arn:two");
      expect(await asked("arn:one")).toBeUndefined();
      // The last one to end closes it.
      await runs.turnAwayRun(one.runId, "checks");
      expect(await asked("arn:two")).toEqual(left);
      await runs.turnAwayRun(two.runId, "checks");
      expect(await asked("arn:one")).toEqual(left);

      await enqueue(54, 1);
      expect(await asked("arn:one")).toBeUndefined();
    });

    it("counts a review of the same commit on another PR", async () => {
      const sha = headOf(57);
      const asked = async () => runs.headLeftByQueue?.({ executionArn: "arn:main" });
      await record(57, "arn:main");
      await enqueue(57, 3, "dispatched");
      expect(await asked()).toMatchObject({
        pull: 57,
      });
      await record(58, "arn:release", sha);
      expect(await asked()).toBeUndefined();
      await store.markStopped("arn:release");
      expect(await asked()).toMatchObject({
        pull: 57,
      });
      await enqueue(58, 3, "queued", sha);
      expect(await asked()).toBeUndefined();
    });
  });

  describe("a check run another review or a cancel reaches (NIC-2090, NIC-2091)", () => {
    const TENANT_G = "88888888-8888-4888-8888-888888888888";
    const now = () => new Date("2026-12-11T18:00:00Z");
    let store: ReturnType<typeof drizzleDispatchStore>;
    let runs: ReturnType<typeof drizzleRunStore>;
    let sha = "";
    let prNumber = 200;
    const pull = () => ({ owner: "acme", repo: "app", pull: prNumber });

    beforeAll(async () => {
      await (db as unknown as Database).insert(tenants).values({
        id: TENANT_G,
        githubInstallationId: 668,
        login: "golf",
        accountType: "Organization",
        plan: "pro",
      });
      await upsertTenantPoolAllowance(db as unknown as Database, {
        tenantId: TENANT_G,
        now: now(),
        monthlyUnitsLimit: 50,
        burstBucketCapacity: 20,
        burstBucketAvailable: 20,
        maxConcurrentRuns: 20,
      });
      store = drizzleDispatchStore(db, now, TENANT_G);
      runs = drizzleRunStore(db, now, TENANT_G);
    });
    const clear = () =>
      withTenant(db as unknown as Database, TENANT_G, (tx) =>
        tx.delete(priorityReviewQueue).where(eq(priorityReviewQueue.tenantId, TENANT_G)),
      );
    beforeEach(async () => {
      await clear();
      prNumber += 2;
      sha = String(prNumber).padStart(40, "e");
    });
    afterAll(clear);

    const enqueue = (onPull = prNumber, lane = 3, job: Partial<DispatchJob> = {}) =>
      withTenant(db as unknown as Database, TENANT_G, (tx) =>
        tx.insert(priorityReviewQueue).values({
          tenantId: TENANT_G,
          lane,
          installationId: 668,
          repo: "acme/app",
          prNumber: onPull,
          headSha: sha,
          actor: "alice",
          deliveryId: `e-${onPull}-${lane}`,
          jobPayload: {
            ...makeJob({ prNumber: onPull, installationId: 668, headSha: sha, ...job }),
            __executionName: `queued-${onPull}`,
          },
        }),
      );
    const cancel = (reason: string, onPull = prNumber, at = now()) =>
      drizzlePriorityQueuePort(db, { now: () => at }).cancelForPr?.({
        tenantId: TENANT_G,
        repo: "acme/app",
        prNumber: onPull,
        reason,
      });
    /** One queue pass; without `slots`, queued entries stay queued. Returns its requests. */
    const pass = async (
      github: Pick<ReturnType<typeof liveGitHub>, "calls"> & { poster: Poster },
      options: Partial<Parameters<typeof refreshAndDrainTenantQueue>[0]> & { slots?: number } = {},
    ) => {
      const { slots = 0, ...rest } = options;
      github.calls.length = 0;
      const counts = await refreshAndDrainTenantQueue(
        {
          db,
          executions: makeExecutions().executions,
          storeForTenant: () => store,
          posterForInstallation: async () => github.poster,
          now,
          log: () => undefined,
          refreshIntervalMs: 0,
          maxGlobalConcurrentRuns: slots,
          ...rest,
        },
        TENANT_G,
      );
      return { counts, calls: [...github.calls] };
    };
    /** Another execution for the commit, admitted directly, on this PR or another. */
    const dispatchDirectly = (onPull = prNumber) =>
      store.record("acme/app", onPull, {
        executionArn: `arn:direct-${onPull}`,
        headSha: sha,
        eventAt: now(),
      });
    const decide = async (github: ReturnType<typeof liveGitHub>) => {
      await github.poster.startCheckRun(pull(), {
        headSha: sha,
        externalId: "run-1",
        title: "Reviewing",
        summary: "…",
      });
      await github.poster.completeCheckRun(pull(), {
        headSha: sha,
        externalId: "run-1",
        conclusion: "success",
        title: "Approved",
        summary: "…",
        annotations: [],
      });
    };
    const DECIDED = { status: "completed", conclusion: "success", external_id: "run-1" };

    it("never passes while a command's review of the head runs, nor when that decides nothing", async () => {
      const github = liveGitHub();
      await enqueue();
      await pass(github);
      await dispatchDirectly();
      await cancel(`superseded by ${sha}`);
      expect((await pass(github)).calls).toEqual([]);
      expect(github.runs).toMatchObject([{ status: "queued" }]);

      // Its end closes it, by the gate at the base.
      const ended = { executionArn: `arn:direct-${prNumber}` };
      expect(await runs.headLeftByQueue?.(ended)).toMatchObject({ pull: prNumber, headSha: sha });
      // Stopped with no step left to run, the next pass does.
      await store.markStopped(ended.executionArn);
      expect((await pass(github)).calls).toEqual(["GET", "PATCH"]);
      expect(github.runs).toMatchObject([
        {
          status: "completed",
          conclusion: "action_required",
          output: { title: "Removed from priority queue" },
        },
      ]);
      // Closed once: later passes, and later runs on the head, have nothing left to close.
      expect((await pass(github)).calls).toEqual([]);
      expect(await runs.headLeftByQueue?.(ended)).toBeUndefined();
    });

    it("goes by the gate at the base for a PR closed on the head", async () => {
      for (const [gate, conclusion] of [
        ["required", "action_required"],
        ["optional", "neutral"],
        ["off", "neutral"],
      ] as const) {
        const github = liveGitHub();
        await enqueue();
        await pass(github);
        await cancel("pull_request_closed");
        const reader = {
          pull: async () => ({ baseSha: "0".repeat(40) }) as never,
          fileAt: async () => `gate:\n  check_run: ${gate}\n`,
        };
        await pass(github, { readerForInstallation: async () => reader });
        expect(github.runs, gate).toMatchObject([{ status: "completed", conclusion }]);
      }
    });

    it("keeps a decision when the entry that opened the check run is canceled", async () => {
      const github = liveGitHub();
      await enqueue();
      await pass(github);
      await dispatchDirectly();
      await decide(github);
      await cancel(`superseded by ${sha}`);
      await store.markStopped(`arn:direct-${prNumber}`);
      await pass(github);
      expect(github.runs).toHaveLength(1);
      expect(github.runs).toMatchObject([DECIDED]);
    });

    it("shows a canceled entry's commit's earlier pass, but not after a base change's (NIC-2363)", async () => {
      for (const [job, conclusion] of [
        [{}, "success"],
        [{ baseChanged: true }, "action_required"],
      ] as const) {
        const github = liveGitHub();
        await decide(github);
        await enqueue(prNumber, 3, job);
        await pass(github);
        await cancel("pull_request_paused");
        await pass(github);
        expect(github.runs.at(-1)).toMatchObject({ status: "completed", conclusion });
        await clear();
      }
    });

    it("leaves it to a queued review of the same commit on another PR", async () => {
      const github = liveGitHub();
      await enqueue();
      await enqueue(prNumber + 1);
      await pass(github);
      await cancel("pull_request_closed");
      await pass(github);
      expect(github.runs).toMatchObject([{ status: "queued" }]);
    });

    it("closes it in a later pass when GitHub fails or hangs, without failing the pass", async () => {
      const github = liveGitHub();
      await enqueue();
      await pass(github);
      await cancel("pull_request_closed");
      github.down = true;
      expect((await pass(github)).counts).toMatchObject({ errors: 0 });
      // A request that never ends, whatever the signal says (the installation token's): the pass
      // goes on, and stops before the next entry.
      github.down = false;
      await enqueue(prNumber + 1);
      await pass(github);
      await cancel("pull_request_closed", prNumber + 1);
      let asked = 0;
      const hung = () => {
        asked += 1;
        return new Promise<never>(() => undefined);
      };
      const late = await pass(github, { posterForInstallation: hung, dequeueUpdateMs: 50 });
      expect(late.counts).toMatchObject({ errors: 0 });
      expect(asked).toBe(1);
      expect(github.runs).toMatchObject([{ status: "queued" }]);
      await pass(github);
      expect(github.runs).toMatchObject([{ conclusion: "action_required" }]);
    });

    it("closes the newest first, and gives up on one a day after it was canceled", async () => {
      const github = liveGitHub();
      const hoursAgo = (hours: number) => new Date(now().getTime() - hours * 3_600_000);
      const shas: string[] = [];
      for (const index of [0, 1, 2]) {
        sha = String(index).padStart(40, "7");
        shas.push(sha);
        await enqueue(prNumber + index);
      }
      await pass(github);
      for (const [index, hours] of [25, 2, 1].entries()) {
        await cancel("pull_request_closed", prNumber + index, hoursAgo(hours));
      }
      const close = vi.spyOn(github.poster, "closeCheckRun");
      github.down = true;
      await pass(github);
      expect(close.mock.calls.map(([, input]) => input.headSha)).toEqual([shas[2], shas[1]]);

      // The failed try didn't make them any newer.
      const pending = (hours: number) =>
        hasPendingPriorityQueueWork(db as unknown as Database, TENANT_G, hoursAgo(-hours));
      expect([await pending(22.5), await pending(23.5)]).toEqual([true, false]);
      expect((await pass(github, { now: () => hoursAgo(-23.5) })).calls).toEqual([]);
      github.down = false;
      await pass(github);
      expect(github.runs.map((run) => run.status)).toEqual(["queued", "completed", "completed"]);
    });

    it("keeps another review's decision when it refreshes or dequeues an entry", async () => {
      for (const [slots, status] of [
        [0, "queued"],
        [20, "in_progress"],
      ] as const) {
        await clear();
        sha = String(slots).padStart(40, sha);
        const github = liveGitHub();
        await enqueue();
        expect((await pass(github)).calls).toEqual(["GET", "POST"]);
        // Nothing else reviewed the commit: updated by its ID, with no look-up.
        expect((await pass(github)).calls).toEqual(["PATCH"]);
        // On another PR with the same head.
        await store.record("acme/app", prNumber + 1, {
          executionArn: `arn:other-${sha}`,
          headSha: sha,
          eventAt: now(),
        });
        await decide(github);
        await pass(github, { slots });
        expect(github.runs).toHaveLength(2);
        expect(github.runs).toMatchObject([
          DECIDED,
          { status, external_id: `lgtmoose-queue-${sha}` },
        ]);
      }
    });

    it.each(["queued", "direct"])(
      "keeps the pass back once a %s base change's run failed before it compared (NIC-2363)",
      async (how) => {
        // Other tests' commits end in PR numbers too.
        sha = (how === "queued" ? "1" : "2").padStart(40, "b");
        const github = liveGitHub();
        await decide(github);
        const closed = { status: "completed", conclusion: "action_required" };
        const executions = makeExecutions();
        let executionArn = `arn:base-${prNumber}`;
        if (how === "queued") {
          await enqueue(prNumber, 3, { baseChanged: true });
          await pass(github, { slots: 20, executions: executions.executions });
          executionArn = executions.executions.arnOf(`queued-${prNumber}`);
        } else {
          // It took the place of a plain entry, whose check run it closes.
          await enqueue();
          await pass(github);
          await cancel(`superseded by ${sha}`);
          await store.record("acme/app", prNumber, {
            executionArn,
            headSha: sha,
            eventAt: now(),
            request: { labels: [], baseChanged: true },
          });
        }
        const ended = { executionArn };
        expect(await runs.headLeftByQueue?.(ended)).toMatchObject({ baseChanged: true });
        const deps = {
          log: () => undefined,
          store: { getText: async () => undefined },
          runs,
          github: async () => ({ poster: () => github.poster }),
        };
        expect(await endCheckRun(deps, ended, "failed")).toBe(true);
        expect(github.runs.at(-1)).toMatchObject(closed);
        await store.markStopped(executionArn);
        // A plain entry canceled later repeats that.
        const before = github.runs.length;
        await enqueue(prNumber, 1);
        await pass(github);
        await cancel("pull_request_closed");
        await pass(github);
        expect(github.runs.length).toBeGreaterThan(before);
        expect(github.runs.at(-1)).toMatchObject(closed);
        await clear();
      },
    );
  });

  describe("a queued review of a repository turned off since (NIC-2516)", () => {
    const TENANT_O = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const NEIGHBOR = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    const now = () => new Date("2026-12-11T18:00:00Z");
    const database = () => db as unknown as Database;
    let runner: ReturnType<typeof makeExecutions>;
    let fake: ReturnType<typeof makeFakePoster>;

    beforeAll(async () => {
      for (const [id, githubInstallationId] of [
        [TENANT_O, 670],
        [NEIGHBOR, 671],
      ] as const) {
        await database().insert(tenants).values({
          id,
          githubInstallationId,
          login: "acme",
          accountType: "Organization",
          plan: "pro",
        });
      }
      await withTenant(database(), TENANT_O, (tx) =>
        tx.insert(tenantRepositories).values([
          { tenantId: TENANT_O, repo: "acme/on" },
          { tenantId: TENANT_O, repo: "Acme/off" },
        ]),
      );
      // Another tenant's row says nothing about this one's repository.
      await withTenant(database(), NEIGHBOR, (tx) =>
        tx
          .insert(tenantRepositories)
          .values({ tenantId: NEIGHBOR, repo: "acme/on", enabled: false }),
      );
    });
    const clear = () =>
      withTenant(database(), TENANT_O, async (tx) => {
        await tx
          .delete(priorityReviewQueue)
          .where(inArray(priorityReviewQueue.tenantId, [TENANT_O, NEIGHBOR]));
        await tx.delete(dispatchedExecutions).where(eq(dispatchedExecutions.tenantId, TENANT_O));
        await tx.delete(tenantPoolSubUsage).where(eq(tenantPoolSubUsage.tenantId, TENANT_O));
        await tx.delete(tenantPoolAllowances).where(eq(tenantPoolAllowances.tenantId, TENANT_O));
      });
    beforeEach(async () => {
      await clear();
      await turn(true);
      await upsertTenantPoolAllowance(database(), {
        tenantId: TENANT_O,
        now: now(),
        monthlyUnitsLimit: 50,
        burstBucketCapacity: 20,
        burstBucketAvailable: 20,
        maxConcurrentRuns: 20,
      });
      runner = makeExecutions();
      fake = makeFakePoster();
    });
    afterAll(clear);

    const turn = (enabled: boolean) =>
      withTenant(database(), TENANT_O, (tx) =>
        tx
          .update(tenantRepositories)
          .set({ enabled })
          .where(
            and(eq(tenantRepositories.tenantId, TENANT_O), eq(tenantRepositories.repo, "Acme/off")),
          ),
      );
    const jobOf = (repo: string, prNumber: number) =>
      makeJob({
        repo,
        prNumber,
        installationId: 670,
        headSha: String(prNumber).padStart(40, "9"),
        deliveryId: `o-${prNumber}`,
      });
    const enqueue = (repo: string, prNumber: number, lane = 3, tenantId = TENANT_O) => {
      const job = jobOf(repo, prNumber);
      return withTenant(database(), tenantId, (tx) =>
        tx.insert(priorityReviewQueue).values({
          tenantId,
          lane,
          installationId: 670,
          repo,
          prNumber,
          headSha: job.headSha!,
          actor: "alice",
          deliveryId: job.deliveryId,
          jobPayload: { ...job, __executionName: `off-${prNumber}` },
        }),
      );
    };
    const refreshDeps = (): RefreshQueueDeps => ({
      db,
      executions: runner.executions,
      storeForTenant: (tenantId) => drizzleDispatchStore(db, now, tenantId),
      posterForInstallation: async () => fake.poster,
      now,
      log: () => undefined,
    });
    const startedPulls = () =>
      runner.started.map(({ input }) => (input as { prNumber: number }).prNumber);
    const entries = (tenantId = TENANT_O) =>
      withTenant(database(), tenantId, (tx) =>
        tx
          .select({
            prNumber: priorityReviewQueue.prNumber,
            status: priorityReviewQueue.status,
            reason: priorityReviewQueue.canceledReason,
          })
          .from(priorityReviewQueue)
          .where(eq(priorityReviewQueue.tenantId, tenantId))
          .orderBy(priorityReviewQueue.prNumber),
      );

    describe.each([
      ["one tenant's pass", refreshAndDrainTenantQueue],
      ["the pass over tenants", refreshAndDrainAllTenants],
    ] as const)("in %s", (_, pass) => {
      it("gives its place up while the pool is full, and never starts, unlike one with no row", async () => {
        await enqueue("ACME/off", 1, 1);
        await enqueue("acme/on", 2);
        await enqueue("acme/unlisted", 3);
        await enqueue("acme/off", 1, 1, NEIGHBOR);
        const full = { maxGlobalConcurrentRuns: 0 };
        await pass({ ...refreshDeps(), ...full }, TENANT_O);
        const titles = () =>
          fake.queuedCalls.map(({ input }) => /#\d of \d/.exec(input.title)?.[0]);
        expect(titles()).toEqual(["#1 of 3", "#2 of 3", "#3 of 3"]);

        await turn(false);
        fake.queuedCalls.length = 0;
        await pass({ ...refreshDeps(), ...full }, TENANT_O);
        expect(titles()).toEqual(["#1 of 2", "#2 of 2"]);
        expect(await entries()).toEqual([
          { prNumber: 1, status: "canceled", reason: "repository_disabled [check-closed]" },
          { prNumber: 2, status: "queued", reason: null },
          { prNumber: 3, status: "queued", reason: null },
        ]);
        expect(await entries(NEIGHBOR)).toMatchObject([{ status: "queued" }]);
        expect(fake.closedCalls).toMatchObject([
          {
            pull: { owner: "ACME", repo: "off", pull: 1 },
            input: { conclusion: "action_required", title: "Removed from priority queue" },
          },
        ]);

        await pass(refreshDeps(), TENANT_O);
        expect(startedPulls()).toEqual([2, 3]);
        const [pool, person] = await withTenant(database(), TENANT_O, async (tx) => [
          await tx
            .select({ units: tenantPoolAllowances.monthlyUnitsReserved })
            .from(tenantPoolAllowances)
            .where(eq(tenantPoolAllowances.tenantId, TENANT_O)),
          await tx
            .select({ units: tenantPoolSubUsage.unitsUsed })
            .from(tenantPoolSubUsage)
            .where(
              and(
                eq(tenantPoolSubUsage.tenantId, TENANT_O),
                eq(tenantPoolSubUsage.scopeKind, "person"),
              ),
            ),
        ]);
        expect([pool, person].map((rows) => rows.map(({ units }) => Number(units)))).toEqual([
          [2],
          [2],
        ]);
      });

      it("doesn't start one turned off while the pass closes check runs", async () => {
        await enqueue("acme/on", 4);
        await enqueue("ACME/off", 5);
        await pass({ ...refreshDeps(), maxGlobalConcurrentRuns: 0 }, TENANT_O);
        await drizzlePriorityQueuePort(db, { now }).cancelForPr?.({
          tenantId: TENANT_O,
          repo: "acme/on",
          prNumber: 4,
          reason: "pull_request_closed",
        });
        const closeCheckRun = fake.poster.closeCheckRun.bind(fake.poster);
        fake.poster.closeCheckRun = async (pull, input) => {
          await turn(false);
          return closeCheckRun(pull, input);
        };
        await pass(refreshDeps(), TENANT_O);
        expect(startedPulls()).toEqual([]);
        await pass(refreshDeps(), TENANT_O);
        expect(startedPulls()).toEqual([]);
        expect(fake.closedCalls.map(({ pull }) => pull)).toMatchObject([{ pull: 4 }, { pull: 5 }]);
      });
    });

    it("skips one it couldn't cancel, and starts the others", async () => {
      await enqueue("acme/off", 8);
      await enqueue("acme/on", 9);
      await turn(false);
      await pg.exec(`
        create function refuse_cancel() returns trigger language plpgsql as
          $$ begin raise exception 'refused'; end $$;
        create trigger refuse_cancel before update on priority_review_queue for each row
          when (new.status = 'canceled') execute function refuse_cancel();`);
      try {
        await refreshAndDrainTenantQueue(refreshDeps(), TENANT_O);
      } finally {
        await pg.exec("drop function refuse_cancel cascade");
      }
      expect(startedPulls()).toEqual([9]);
      expect(await entries()).toMatchObject([{ status: "queued" }, { status: "dispatched" }]);
    });

    it("starts one turned on again before a pass; after it, the next event on the PR starts one", async () => {
      await enqueue("acme/off", 6);
      await turn(false);
      await turn(true);
      await refreshAndDrainTenantQueue(refreshDeps(), TENANT_O);
      expect(startedPulls()).toEqual([6]);

      await enqueue("acme/off", 7);
      await turn(false);
      await refreshAndDrainTenantQueue(refreshDeps(), TENANT_O);
      // The one that started before stays as it was.
      expect(await entries()).toMatchObject([
        { prNumber: 6, status: "dispatched" },
        { prNumber: 7, status: "canceled" },
      ]);
      await turn(true);
      await refreshAndDrainTenantQueue(refreshDeps(), TENANT_O);
      expect(startedPulls()).toEqual([6]);

      const deps: DispatchDeps = {
        multiTenant: true,
        resolveTenant: async () => ({ allowed: true, tenantId: TENANT_O, status: "active" }),
        executions: runner.executions,
        store: drizzleDispatchStore(db, now),
        storeForTenant: (tenantId) => drizzleDispatchStore(db, now, tenantId),
        priorityQueue: drizzlePriorityQueuePort(db, { now }),
        deadLetter: async () => undefined,
        now,
        log: () => undefined,
      };
      // As the reconciler queues it: the same head, which no run started for.
      expect(await dispatch(deps, jobOf("acme/off", 7))).toMatchObject({ action: "started" });
      expect(startedPulls()).toEqual([6, 7]);
    });
  });

  describe("an execution that fails before it has a run (NIC-2092)", () => {
    const TENANT_E = "66666666-6666-4666-8666-666666666666";
    const TENANT_F = "77777777-7777-4777-8777-777777777777";
    const now = () => new Date("2026-12-11T18:00:00Z");
    const database = () => db as unknown as Database;
    const head = "e".repeat(40);

    beforeAll(async () => {
      for (const [id, githubInstallationId, login] of [
        [TENANT_E, 666, "echo"],
        [TENANT_F, 667, "foxtrot"],
      ] as const) {
        await database()
          .insert(tenants)
          .values({ id, githubInstallationId, login, accountType: "Organization", plan: "pro" });
        await upsertTenantPoolAllowance(database(), {
          tenantId: id,
          now: now(),
          monthlyUnitsLimit: 20,
          burstBucketCapacity: 10,
          burstBucketAvailable: 10,
          maxConcurrentRuns: 1,
        });
      }
    });

    /** Takes the tenant's slot and records the execution, or says why there's none. */
    const take = async (tenantId: string, executionArn: string, bypassPoolAllowance = false) => {
      const slot = await tryAcquirePoolDispatchSlot(database(), {
        tenantId,
        repo: "acme/app",
        actor: "alice",
        units: 1,
        now: now(),
        bypassPoolAllowance,
      });
      if (!slot.acquired) return slot.reason;
      await drizzleDispatchStore(db, now, tenantId).record("acme/app", 60, {
        executionArn,
        headSha: head,
        eventAt: now(),
        poolReservedUnits: slot.reservedUnits,
        poolOverageUnits: slot.overageReservedUnits,
        poolBillingPeriod: slot.snapshot.billingPeriod,
      });
      return "taken";
    };
    const allowance = (tenantId: string) =>
      withTenant(database(), tenantId, async (tx) => {
        const [row] = await tx
          .select()
          .from(tenantPoolAllowances)
          .where(eq(tenantPoolAllowances.tenantId, tenantId));
        return {
          reserved: Number(row?.monthlyUnitsReserved),
          burst: Number(row?.burstBucketAvailable),
        };
      });
    const startRun = (runs: ReturnType<typeof drizzleRunStore>, executionArn: string) =>
      runs.startRun({
        installationId: 666,
        repo: "acme/app",
        number: 60,
        author: "alice",
        headSha: head,
        baseSha: "0".repeat(40),
        executionArn,
      });

    it("frees its slot and its units once, however often it fails, in its tenant only", async () => {
      const runs = drizzleRunStore(db, now, TENANT_E);
      expect(await take(TENANT_E, "arn:early:1")).toBe("taken");
      expect(await take(TENANT_F, "arn:other:1")).toBe("taken");
      // Still preparing: it holds the only slot.
      expect(await take(TENANT_E, "arn:early:2")).toBe("concurrency_full");

      // Another tenant's failure path doesn't reach it.
      await drizzleRunStore(db, now, TENANT_F).failRun("arn:early:1", "States.TaskFailed");
      expect(await take(TENANT_E, "arn:early:2")).toBe("concurrency_full");

      await Promise.all([
        runs.failRun("arn:early:1", "States.TaskFailed"),
        runs.failRun("arn:early:1", "States.TaskFailed"),
      ]);
      expect(await allowance(TENANT_E)).toEqual({ reserved: 0, burst: 10 });
      expect(await take(TENANT_E, "arn:early:2")).toBe("taken");
      expect(await take(TENANT_F, "arn:other:2")).toBe("concurrency_full");

      // Late, once the next review has the slot: that one's units and slot stay its own.
      await runs.failRun("arn:early:1", "States.TaskFailed");
      expect(await allowance(TENANT_E)).toEqual({ reserved: 1, burst: 9 });
      expect(await take(TENANT_E, "arn:early:3")).toBe("concurrency_full");

      // The dispatcher still finds it until its execution ends, to take over what it was asked.
      const unstopped = await drizzleDispatchStore(db, now, TENANT_E).unstopped("acme/app", 60);
      expect(unstopped.map(({ executionArn }) => executionArn)).toContain("arn:early:1");
      await runs.failRun("arn:early:2", "States.TaskFailed");
    });

    it("keeps the slot of a run that settled its units and hasn't ended", async () => {
      const runs = drizzleRunStore(db, now, TENANT_E);
      expect(await take(TENANT_E, "arn:posting")).toBe("taken");
      const { runId } = await startRun(runs, "arn:posting");
      await runs.recordBatchCredentials!(runId, []);
      expect(await allowance(TENANT_E)).toMatchObject({ reserved: 0 });
      expect(await take(TENANT_E, "arn:next")).toBe("concurrency_full");
      await runs.failRun("arn:posting", "States.TaskFailed");
      expect(await take(TENANT_E, "arn:next")).toBe("taken");
      await runs.failRun("arn:next", "States.TaskFailed");
    });

    it("frees the slot of a review on the tenant's own keys, which reserves no units", async () => {
      const runs = drizzleRunStore(db, now, TENANT_E);
      expect(await take(TENANT_E, "arn:byo:1", true)).toBe("taken");
      expect(await take(TENANT_E, "arn:byo:2", true)).toBe("concurrency_full");
      await runs.failRun("arn:byo:1", "States.TaskFailed");
      expect(await take(TENANT_E, "arn:byo:2", true)).toBe("taken");
      await runs.failRun("arn:byo:2", "States.TaskFailed");
    });

    it("lets a later run on the head close the queue's check run", async () => {
      const runs = drizzleRunStore(db, now, TENANT_E);
      await withTenant(database(), TENANT_E, (tx) =>
        tx.insert(priorityReviewQueue).values({
          tenantId: TENANT_E,
          lane: 3,
          status: "dispatched",
          installationId: 666,
          repo: "acme/app",
          prNumber: 60,
          headSha: head,
          actor: "alice",
          deliveryId: "e-60",
          jobPayload: {},
        }),
      );
      expect(await take(TENANT_E, "arn:gone")).toBe("taken");
      await runs.failRun("arn:gone", "States.TaskFailed");
      expect(await take(TENANT_E, "arn:later")).toBe("taken");
      const { runId } = await startRun(runs, "arn:later");
      await runs.turnAwayRun(runId, "checks");
      expect(await runs.headLeftByQueue?.({ runId })).toMatchObject({ pull: 60, headSha: head });
    });
  });

  it("settles pool reservations on completion/BYO/failure/supersession without double-refunds and cancels stale same-head queue entries", async () => {
    const TENANT_B = "22222222-2222-4222-8222-222222222222";
    const TENANT_IDLE = "33333333-3333-4333-8333-333333333333";
    const now = () => new Date("2026-12-11T18:00:00Z");
    await (db as unknown as Database)
      .insert(tenants)
      .values([
        {
          id: TENANT_B,
          githubInstallationId: 888,
          login: "beta",
          accountType: "Organization",
          plan: "pro",
        },
        {
          id: TENANT_IDLE,
          githubInstallationId: 999,
          login: "idle-org",
          accountType: "Organization",
          plan: "pro",
        },
      ])
      .onConflictDoNothing();

    await upsertTenantPoolAllowance(db as unknown as Database, {
      tenantId: TENANT_B,
      now: now(),
      monthlyUnitsLimit: 20,
      burstBucketCapacity: 5,
      burstBucketAvailable: 5,
      maxConcurrentRuns: 4,
    });

    const { executions, started } = makeExecutions();
    const { poster, closedCalls } = makeFakePoster();
    const dispatchStore = drizzleDispatchStore(db, now, TENANT_B);
    const runStore = drizzleRunStore(db, now, TENANT_B);
    const deps: DispatchDeps = {
      multiTenant: true,
      resolveTenant: async () => ({ allowed: true, tenantId: TENANT_B, status: "active" }),
      executions,
      store: drizzleDispatchStore(db, now),
      storeForTenant: (tenantId) => drizzleDispatchStore(db, now, tenantId),
      priorityQueue: drizzlePriorityQueuePort(db, { now, log: () => undefined }),
      deadLetter: async () => undefined,
      now,
      log: () => undefined,
    };

    // 1. Start PR #10 (reserves 1.0 unit), record pooled usage = 0.40 units, then also call failRun & markStopped:
    //    only recordBatchCredentials settles (0.40 used, 0.60 refunded -> 4.60 burst left).
    const res1 = await dispatch(
      deps,
      makeJob({ prNumber: 10, installationId: 888, headSha: "a".repeat(40), deliveryId: "b-1" }),
    );
    expect(res1.action).toBe("started");
    if (res1.action !== "started") throw new Error("expected started");

    const runRec = await runStore.startRun({
      installationId: 888,
      repo: "acme/app",
      number: 10,
      author: "alice",
      headSha: "a".repeat(40),
      baseSha: "0".repeat(40),
      executionArn: res1.executionArn,
    });
    await runStore.recordBatchCredentials!(runRec.runId, [
      {
        index: 0,
        role: "reviewer",
        attempts: [
          {
            position: 0,
            credential: { kind: "provider", providerId: "bedrock" },
            outcome: "reviewed",
            reason: "ok",
            at: "2026-12-11T18:00:05Z",
            reviewUnits: 0.4,
          },
        ],
      },
    ]);
    await runStore.succeedRun(runRec.runId, {
      filesDone: 1,
      costUsd: 0.05,
      headSha: "a".repeat(40),
      statusLabel: "lgtmoose:clean",
      summaryCommentId: undefined,
    });
    await runStore.failRun(res1.executionArn, "late fail ignored");
    await dispatchStore.markStopped(res1.executionArn);

    const readAllowance = async () =>
      withTenant(db as unknown as Database, TENANT_B, async (tx) => {
        const [row] = await tx
          .select()
          .from(tenantPoolAllowances)
          .where(
            and(
              eq(tenantPoolAllowances.tenantId, TENANT_B),
              eq(tenantPoolAllowances.billingPeriod, "2026-12"),
            ),
          );
        return row;
      });
    const afterSettle = await readAllowance();
    expect(Number(afterSettle?.monthlyUnitsUsed)).toBeCloseTo(0.4, 4);
    expect(Number(afterSettle?.monthlyUnitsReserved)).toBeCloseTo(0, 4);
    expect(Number(afterSettle?.burstBucketAvailable)).toBeCloseTo(4.6, 4);

    // 2. Start PR #11 (reserves 1.0 unit), supersede via newer push (markStopped releases 1.0 back -> 4.6 burst).
    const res2 = await dispatch(
      deps,
      makeJob({
        prNumber: 11,
        installationId: 888,
        headSha: "b".repeat(40),
        deliveryId: "b-2",
        eventAt: "2026-12-11T18:00:00Z",
      }),
    );
    expect(res2.action).toBe("started");
    const res2Push = await dispatch(
      deps,
      makeJob({
        kind: "pr_updated",
        prNumber: 11,
        installationId: 888,
        headSha: "c".repeat(40),
        deliveryId: "b-3",
        eventAt: "2026-12-11T18:01:00Z",
      }),
    );
    expect(res2Push.action).toBe("started");
    // Superseding PR #11's old run released its 1.0 unit while PR #11's new push holds 1.0 unit reserved.
    const afterSupersede = await readAllowance();
    expect(Number(afterSupersede?.monthlyUnitsReserved)).toBeCloseTo(1, 4);
    expect(Number(afterSupersede?.burstBucketAvailable)).toBeCloseTo(3.6, 4);

    // Clean up PR #11's run via failRun (releases its 1.0 unit back -> 4.6 burst).
    if (res2Push.action === "started") {
      await runStore.failRun(res2Push.executionArn, "timeout");
      await dispatchStore.markStopped(res2Push.executionArn);
    }
    const afterFail = await readAllowance();
    expect(Number(afterFail?.monthlyUnitsReserved)).toBeCloseTo(0, 4);
    expect(Number(afterFail?.burstBucketAvailable)).toBeCloseTo(4.6, 4);

    // 3. Same-head escalation & direct admission cancellation:
    //    Drain burst to 0 on PR #12 so PR #13 queues in Lane 2 on sha13, then refill burst and
    //    send a human @lgtmoose review on the SAME sha13 -> directly starts and cancels Lane 2 row!
    await upsertTenantPoolAllowance(db as unknown as Database, {
      tenantId: TENANT_B,
      now: now(),
      monthlyUnitsLimit: 20,
      burstBucketCapacity: 5,
      burstBucketAvailable: 0,
      maxConcurrentRuns: 4,
    });
    const sha13 = "d".repeat(40);
    const queuedLane2 = await dispatch(
      deps,
      makeJob({ prNumber: 13, installationId: 888, headSha: sha13, deliveryId: "b-q13" }),
    );
    expect(queuedLane2).toMatchObject({ action: "queued", lane: 2 });

    await upsertTenantPoolAllowance(db as unknown as Database, {
      tenantId: TENANT_B,
      now: now(),
      monthlyUnitsLimit: 20,
      burstBucketCapacity: 5,
      burstBucketAvailable: 5,
      maxConcurrentRuns: 4,
    });
    const escalatedAdmitted = await dispatch(
      deps,
      makeJob({
        kind: "pr_updated",
        requested: "review",
        prNumber: 13,
        installationId: 888,
        headSha: sha13,
        deliveryId: "b-cmd13",
        eventAt: "2026-12-11T18:02:00Z",
      }),
    );
    expect(escalatedAdmitted.action).toBe("started");
    expect(
      await listQueuedPriorityEntries(db as unknown as Database, TENANT_B, now()),
    ).toHaveLength(0);

    // 4. Failure inside executions.start during drain cleans up dispatched_executions (stoppedAt != null)
    //    and releases pool reservation; refreshAndDrainAllTenants skips TENANT_IDLE cleanly.
    await upsertTenantPoolAllowance(db as unknown as Database, {
      tenantId: TENANT_B,
      now: now(),
      monthlyUnitsLimit: 20,
      burstBucketCapacity: 5,
      burstBucketAvailable: 0,
      maxConcurrentRuns: 4,
    });
    const sha14 = "e".repeat(40);
    const q14 = await dispatch(
      deps,
      makeJob({ prNumber: 14, installationId: 888, headSha: sha14, deliveryId: "b-q14" }),
    );
    expect(q14).toMatchObject({ action: "queued" });

    // Simulate a canceled row with checkRunId + custom reason, and verify check-closed outside tx.
    await withTenant(db as unknown as Database, TENANT_B, async (tx) => {
      await tx.insert(priorityReviewQueue).values({
        tenantId: TENANT_B,
        lane: 4,
        status: "canceled",
        installationId: 888,
        repo: "acme/app",
        prNumber: 99,
        headSha: "f".repeat(40),
        actor: "bot[bot]",
        botActor: true,
        deliveryId: "b-canceled-99",
        jobPayload: {},
        checkRunId: 999,
        canceledReason: "pr_99_closed_by_author",
        updatedAt: now(),
      });
    });

    await upsertTenantPoolAllowance(db as unknown as Database, {
      tenantId: TENANT_B,
      now: now(),
      monthlyUnitsLimit: 20,
      burstBucketCapacity: 5,
      burstBucketAvailable: 3,
      maxConcurrentRuns: 4,
    });
    const throwingExecutions = {
      ...executions,
      async start() {
        throw new Error("SFN unavailable");
      },
    };
    const refreshResult = await refreshAndDrainAllTenants({
      db,
      executions: throwingExecutions,
      storeForTenant: (tenantId) => drizzleDispatchStore(db, now, tenantId),
      posterForInstallation: async () => poster,
      now,
      log: () => undefined,
    });
    // TENANT_IDLE had no work so only tenants with pending work were processed;
    // canceled PR #99's check run is closed, short of passing a required check.
    expect(closedCalls.map((c) => c.input)).toContainEqual(
      expect.objectContaining({ headSha: "f".repeat(40), conclusion: "action_required" }),
    );
    expect(refreshResult.errors).toBe(1);

    const exec14Rows = await withTenant(db as unknown as Database, TENANT_B, (tx) =>
      tx
        .select()
        .from(dispatchedExecutions)
        .where(
          and(eq(dispatchedExecutions.tenantId, TENANT_B), eq(dispatchedExecutions.number, 14)),
        ),
    );
    expect(exec14Rows[0]?.stoppedAt).not.toBeNull();
    expect(exec14Rows[0]?.poolSettledAt).not.toBeNull();
    // Burst started at 3 (cap 5) and PR #13 still holds 1.0 reserved:
    // throwing after record refunded q14's 1.0 EXACTLY ONCE (burst = 3, reserved = 1 — never 0!).
    const afterThrowDrain = await readAllowance();
    expect(Number(afterThrowDrain?.burstBucketAvailable)).toBeCloseTo(3, 4);
    expect(Number(afterThrowDrain?.monthlyUnitsReserved)).toBeCloseTo(1, 4);

    // 5. Same single-refund guarantee inside direct dispatch() when executions.start throws,
    //    and preserve a live RUNNING execution's row & reservation when drain hits started:false.
    await expect(
      dispatch(
        { ...deps, executions: throwingExecutions },
        makeJob({
          prNumber: 15,
          installationId: 888,
          headSha: "1".repeat(40),
          deliveryId: "b-throw-15",
          eventAt: "2026-12-11T18:03:00Z",
        }),
      ),
    ).rejects.toThrow("SFN unavailable");
    const afterThrowDispatch = await readAllowance();
    expect(Number(afterThrowDispatch?.burstBucketAvailable)).toBeCloseTo(3, 4);
    expect(Number(afterThrowDispatch?.monthlyUnitsReserved)).toBeCloseTo(1, 4);

    // Start live PR #16 (reserves 1.0 -> burst 2.0, reserved 2.0 with PR #13 + PR #16), then force
    // PR #16 again via queue while status === "RUNNING" and start() returns { started: false }:
    // live PR #16's row stays unstopped & unsettled, and the duplicate refunds ONCE -> burst 2.0, reserved 2.0!
    const liveSha16 = "2".repeat(40);
    const live16 = await dispatch(
      deps,
      makeJob({
        prNumber: 16,
        installationId: 888,
        headSha: liveSha16,
        deliveryId: "b-live-16",
        eventAt: "2026-12-11T18:04:00Z",
      }),
    );
    expect(live16.action).toBe("started");
    const liveExecName = live16.action === "started" ? live16.executionArn.split(":").at(-1)! : "";
    await withTenant(db as unknown as Database, TENANT_B, async (tx) => {
      await tx.insert(priorityReviewQueue).values({
        tenantId: TENANT_B,
        lane: 1,
        status: "queued",
        installationId: 888,
        repo: "acme/app",
        prNumber: 16,
        headSha: liveSha16,
        actor: "alice",
        deliveryId: "b-live-16-dup",
        estimatedUnits: "1.0000",
        jobPayload: {
          ...makeJob({
            prNumber: 16,
            installationId: 888,
            headSha: liveSha16,
            deliveryId: "b-live-16",
          }),
          __executionName: liveExecName,
          __eventAt: "2026-12-11T18:04:30Z",
        },
      });
    });
    await upsertTenantPoolAllowance(db as unknown as Database, {
      tenantId: TENANT_B,
      now: now(),
      monthlyUnitsLimit: 20,
      burstBucketCapacity: 5,
      burstBucketAvailable: 2,
      maxConcurrentRuns: 4,
    });
    await refreshAndDrainAllTenants(
      {
        db,
        executions,
        storeForTenant: (tenantId) => drizzleDispatchStore(db, now, tenantId),
        posterForInstallation: async () => poster,
        now,
        log: () => undefined,
      },
      TENANT_B,
    );
    const afterDupDrain = await readAllowance();
    expect(Number(afterDupDrain?.burstBucketAvailable)).toBeCloseTo(2, 4);
    expect(Number(afterDupDrain?.monthlyUnitsReserved)).toBeCloseTo(2, 4);
    const exec16Rows = await withTenant(db as unknown as Database, TENANT_B, (tx) =>
      tx
        .select()
        .from(dispatchedExecutions)
        .where(
          and(eq(dispatchedExecutions.tenantId, TENANT_B), eq(dispatchedExecutions.number, 16)),
        ),
    );
    expect(exec16Rows[0]?.stoppedAt).toBeNull();
    expect(exec16Rows[0]?.poolSettledAt).toBeNull();
    expect(started.length).toBeGreaterThan(0);
  });
});
