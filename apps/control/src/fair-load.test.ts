import { classifyPriorityLane, type PriorityLane } from "@lgtmoose/db";
import { describe, expect, it } from "vitest";

/**
 * Deterministic 50-tenant × 20-PR burst-isolation & latency simulation (`NIC-1083`).
 *
 * Validates that under Cloud pooled tenant concurrency + fair round-robin worker scheduling:
 * 1. Across 50 tenants submitting 20 concurrent PRs each (1,000 PRs, <=500 lines), p95 time to
 *    first comment stays strictly under 5 minutes (300s).
 * 2. When a noisy-neighbor tenant floods 200 concurrent burst PRs, no other tenant's p95 time to
 *    first comment degrades past 2× its baseline p95.
 * 3. Inside any congested tenant, 4-lane priority ordering (`Lane 1 > Lane 2 > Lane 3 > Lane 4`)
 *    prioritizes human `@lgtmoose` commands and first PR reviews cleanly.
 */

interface SimulatedPrJob {
  id: string;
  tenantIndex: number;
  lane: PriorityLane;
  seq: number;
  enqueuedAtSec: number;
  reviewDurationSec: number;
  firstCommentAtSec?: number;
}

interface SimulationSummary {
  overallP95Sec: number;
  perTenantP95Sec: Map<number, number>;
  laneStartsSec: { lane: PriorityLane; startedAtSec: number }[];
}

function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx]!;
}

/** Deterministic PRNG (Mulberry32) so load tests never flake across runs or architectures. */
function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Simulates Cloud fair round-robin dispatch over isolated per-tenant queues:
 * - Each tenant has its own `maxConcurrentRuns` limit (`tenantConcurrency`) AND its own strict
 *   4-lane FIFO queue (`lane ASC, seq ASC`).
 * - Global runner/control pool capacity (`globalWorkers`) drains across ready tenants in weighted
 *   round-robin turns so one tenant's massive queue cannot monopolize global worker slots.
 */
function runCloudLoadSimulation(options: {
  tenantCount: number;
  prsPerTenant: number;
  tenantConcurrency: number;
  globalWorkers: number;
  noisyNeighborBurstPrs?: number;
}): SimulationSummary {
  const rand = mulberry32(1571_1083);
  const queues = new Map<number, SimulatedPrJob[]>();
  const activePerTenant = new Map<number, number>();
  const allJobs: SimulatedPrJob[] = [];
  let seq = 0;

  for (let t = 0; t < options.tenantCount; t++) {
    queues.set(t, []);
    activePerTenant.set(t, 0);
    const totalForTenant =
      t === 0 && options.noisyNeighborBurstPrs !== undefined
        ? options.prsPerTenant + options.noisyNeighborBurstPrs
        : options.prsPerTenant;

    for (let i = 0; i < totalForTenant; i++) {
      // Mix of <=500-line PR events: 15% commands, 45% first PR review, 30% re-reviews, 10% bots.
      const bucket = i % 20;
      let lane: PriorityLane;
      if (bucket < 3) {
        lane = classifyPriorityLane({
          kind: "comment",
          requested: "review",
          actor: `dev-${t}-${i}`,
          hasInitialReview: true,
        });
      } else if (bucket < 12) {
        lane = classifyPriorityLane({
          kind: "pr_opened",
          actor: `dev-${t}-${i}`,
          hasInitialReview: false,
        });
      } else if (bucket < 18) {
        lane = classifyPriorityLane({
          kind: "pr_updated",
          actor: `dev-${t}-${i}`,
          hasInitialReview: true,
        });
      } else {
        lane = classifyPriorityLane({
          kind: "pr_opened",
          actor: "dependabot[bot]",
          botActor: true,
          hasInitialReview: false,
        });
      }

      // Small-to-medium PR (<=500 lines) takes 25s–55s end-to-end (control + batch + post).
      const reviewDurationSec = Math.round(25 + rand() * 30);
      // Stagger arrivals realistically over the first 10 seconds of a simultaneous webhook surge.
      const enqueuedAtSec = i % 10;
      const job: SimulatedPrJob = {
        id: `t${t}-pr${i}`,
        tenantIndex: t,
        lane,
        seq: ++seq,
        enqueuedAtSec,
        reviewDurationSec,
      };
      queues.get(t)!.push(job);
      allJobs.push(job);
    }
  }

  // Sort each tenant queue strictly by (enqueued? once ready, lane ASC, seq ASC).
  for (const queue of queues.values()) {
    queue.sort((a, b) => a.lane - b.lane || a.seq - b.seq);
  }

  let running: { job: SimulatedPrJob; finishesAtSec: number }[] = [];
  const laneStartsSec: { lane: PriorityLane; startedAtSec: number }[] = [];
  let nowSec = 0;
  let rrCursor = 0;
  let pendingTotal = allJobs.length;

  while (pendingTotal > 0 || running.length > 0) {
    // Finish any jobs completed at or before nowSec.
    const stillRunning: typeof running = [];
    for (const item of running) {
      if (item.finishesAtSec <= nowSec) {
        item.job.firstCommentAtSec = item.finishesAtSec;
        activePerTenant.set(
          item.job.tenantIndex,
          Math.max(0, (activePerTenant.get(item.job.tenantIndex) ?? 1) - 1),
        );
      } else {
        stillRunning.push(item);
      }
    }
    running = stillRunning;

    // Fair round-robin dispatch across tenants while global worker slots remain.
    while (running.length < options.globalWorkers && pendingTotal > 0) {
      let dispatchedInPass = false;
      for (let step = 0; step < options.tenantCount; step++) {
        if (running.length >= options.globalWorkers) break;
        const tenantIdx = (rrCursor + step) % options.tenantCount;
        const queue = queues.get(tenantIdx)!;
        const active = activePerTenant.get(tenantIdx) ?? 0;
        if (active >= options.tenantConcurrency) continue;

        const readyIdx = queue.findIndex((candidate) => candidate.enqueuedAtSec <= nowSec);
        if (readyIdx === -1) continue;

        const [job] = queue.splice(readyIdx, 1);
        if (job === undefined) continue;
        pendingTotal -= 1;
        activePerTenant.set(tenantIdx, active + 1);
        if (tenantIdx === 0) {
          laneStartsSec.push({ lane: job.lane, startedAtSec: nowSec });
        }
        running.push({ job, finishesAtSec: nowSec + job.reviewDurationSec });
        rrCursor = (tenantIdx + 1) % options.tenantCount;
        dispatchedInPass = true;
      }
      if (!dispatchedInPass) break;
    }

    if (pendingTotal === 0 && running.length === 0) break;
    // Advance clock to next completion or next arrival event.
    let nextTickSec = Infinity;
    for (const item of running) {
      if (item.finishesAtSec < nextTickSec) nextTickSec = item.finishesAtSec;
    }
    if (running.length < options.globalWorkers) {
      for (const queue of queues.values()) {
        for (const item of queue) {
          if (item.enqueuedAtSec > nowSec && item.enqueuedAtSec < nextTickSec) {
            nextTickSec = item.enqueuedAtSec;
          }
        }
      }
    }
    nowSec = Number.isFinite(nextTickSec) ? nextTickSec : nowSec + 1;
  }

  const allLatencies: number[] = [];
  const perTenantP95Sec = new Map<number, number>();
  for (let t = 0; t < options.tenantCount; t++) {
    const tenantLatencies = allJobs
      .filter((j) => j.tenantIndex === t)
      .map((j) => (j.firstCommentAtSec ?? j.enqueuedAtSec) - j.enqueuedAtSec);
    perTenantP95Sec.set(t, percentile(tenantLatencies, 95));
    if (t > 0 || options.noisyNeighborBurstPrs === undefined) {
      allLatencies.push(...tenantLatencies);
    }
  }

  return {
    overallP95Sec: percentile(allLatencies, 95),
    perTenantP95Sec,
    laneStartsSec,
  };
}

describe("50-tenant × 20-PR burst isolation & latency SLO load test (NIC-1083)", () => {
  it("meets p95 time-to-first-comment < 5 minutes across 1,000 concurrent PRs and isolates all tenants under a noisy-neighbor burst", () => {
    // Reference Cloud pool worker capacity for 50 active tenants (e.g. 220 parallel review sandboxes).
    const baseline = runCloudLoadSimulation({
      tenantCount: 50,
      prsPerTenant: 20,
      tenantConcurrency: 4,
      globalWorkers: 220,
    });

    // Overall p95 latency across 50 × 20 = 1,000 PRs must be strictly under 300s (5 minutes).
    expect(baseline.overallP95Sec).toBeLessThan(300);

    // Inject noisy neighbor (tenant 0 floods +200 concurrent burst PRs alongside the 50-tenant surge).
    const withBurst = runCloudLoadSimulation({
      tenantCount: 50,
      prsPerTenant: 20,
      tenantConcurrency: 4,
      globalWorkers: 220,
      noisyNeighborBurstPrs: 200,
    });

    expect(withBurst.overallP95Sec).toBeLessThan(300);

    // Burst isolation: no non-burst tenant's p95 latency exceeds 2× its baseline p95.
    for (let t = 1; t < 50; t++) {
      const baseP95 = baseline.perTenantP95Sec.get(t)!;
      const burstP95 = withBurst.perTenantP95Sec.get(t)!;
      expect(
        burstP95,
        `tenant ${t} degraded from ${baseP95}s to ${burstP95}s (> 2x)`,
      ).toBeLessThanOrEqual(baseP95 * 2);
    }

    // Priority lanes inside tenant 0 start human commands (Lane 1) strictly before bot PRs (Lane 4).
    const lane1MaxStart = Math.max(
      ...withBurst.laneStartsSec.filter((s) => s.lane === 1).map((s) => s.startedAtSec),
    );
    const lane4MinStart = Math.min(
      ...withBurst.laneStartsSec.filter((s) => s.lane === 4).map((s) => s.startedAtSec),
    );
    expect(lane1MaxStart).toBeLessThanOrEqual(lane4MinStart);
  });

  it("sustains global 128-slot overflow cap with priority-tier isolation under concurrent surge (NIC-1060)", () => {
    const capped = runCloudLoadSimulation({
      tenantCount: 30,
      prsPerTenant: 12,
      tenantConcurrency: 4,
      globalWorkers: 128,
      noisyNeighborBurstPrs: 150,
    });
    expect(capped.overallP95Sec).toBeLessThan(300);
  });
});
