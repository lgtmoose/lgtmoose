import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import { budgetsSchema } from "@lgtmoose/config";
import * as schema from "@lgtmoose/db";
import { batchUsageRows, replaceBatchUsage, runReviewUnits } from "@lgtmoose/db";
import { MIGRATIONS_FOLDER } from "@lgtmoose/db/migrate";
import type { BatchAttempt } from "@lgtmoose/pipeline";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ControlDeps } from "./ports.js";
import { settleSpend } from "./post.js";
import type { RunManifest } from "./prepare.js";
import {
  assignReviewUnits,
  reviewLinesRead,
  sumRecordedReviewUnits,
  zeroWorkReviewUnits,
} from "./review-units.js";

const AT = "2026-12-11T10:00:00.000Z";

function attempt(
  providerId: string,
  outcome: BatchAttempt["outcome"],
  reason = outcome === "reviewed" ? "reviewed" : "rate_limit",
  position = 0,
): BatchAttempt {
  return {
    position,
    credential: { kind: "provider", providerId },
    outcome,
    reason,
    at: AT,
  };
}

function makeManifest(options: {
  fromSha?: string;
  files: {
    path: string;
    changedLines: number;
    batchIndex: number;
    prompt?: string;
    done?: boolean;
  }[];
  donePaths?: string[];
  judgements?: number[];
  explanations?: number[];
  verifyPlan?: number;
  recheck?: number;
  conversationOnly?: boolean;
}): RunManifest {
  const byBatch = new Map<number, { files: string[]; prompt?: string; done?: true }>();
  for (const file of options.files) {
    const existing = byBatch.get(file.batchIndex) ?? { files: [] };
    existing.files.push(file.path);
    if (file.prompt !== undefined) existing.prompt = file.prompt;
    if (file.done === true) existing.done = true;
    byBatch.set(file.batchIndex, existing);
  }
  return {
    version: 1,
    installationId: 1,
    ...(options.fromSha === undefined ? {} : { fromSha: options.fromSha }),
    ...(options.conversationOnly ? { conversationOnly: true as const } : {}),
    review: {
      config: {},
      done: (options.donePaths ?? []).map((path) => ({ path, depth: "full" as const })),
      plan: {
        files: options.files.map((file, index) => ({
          index,
          depth: "full" as const,
          tier: 1 as const,
          changedLines: file.changedLines,
          file: { path: file.path, status: "modified" as const, hunks: [] },
        })),
        skipped: [],
        batches: [...byBatch.entries()].map(([index, info]) => ({
          index,
          changedLines: options.files
            .filter((f) => f.batchIndex === index)
            .reduce((sum, f) => sum + f.changedLines, 0),
          files: info.files.map((path, idx) => ({
            index: idx,
            depth: "full" as const,
            tier: 1 as const,
            changedLines: options.files.find((f) => f.path === path)?.changedLines ?? 0,
            file: { path, status: "modified" as const, hunks: [] },
          })),
        })),
        fingerprint: "fp",
      },
      jobs: [...byBatch.entries()].map(([index, info]) => ({
        index,
        files: info.files,
        ...(info.prompt === undefined ? {} : { prompt: info.prompt }),
        ...(info.done === true ? { done: true as const } : {}),
      })),
    },
    ...(options.judgements === undefined
      ? {}
      : { judgements: options.judgements.map((index) => ({ index })) }),
    ...(options.explanations === undefined
      ? {}
      : { explanations: options.explanations.map((index) => ({ index })) }),
    ...(options.verifyPlan === undefined ? {} : { verifyPlan: { index: options.verifyPlan } }),
    ...(options.recheck === undefined ? {} : { recheck: { index: options.recheck } }),
  } as unknown as RunManifest;
}

describe("assignReviewUnits and reviewLinesRead (NIC-1555)", () => {
  it("computes ordinary 500-line multi-batch review as 1.0 unit without double-counting base cost", () => {
    const manifest = makeManifest({
      files: [
        { path: "a.ts", changedLines: 200, batchIndex: 0, prompt: "p0" },
        { path: "b.ts", changedLines: 300, batchIndex: 1, prompt: "p1" },
      ],
    });
    const assigned = assignReviewUnits(manifest, [
      {
        index: 0,
        role: "reviewer",
        attempts: [
          attempt("claude", "fell_back", "rate_limit", 0),
          attempt("bedrock", "reviewed", "reviewed", 1),
        ],
      },
      {
        index: 1,
        role: "reviewer",
        attempts: [attempt("bedrock", "reviewed", "reviewed", 0)],
      },
    ]);

    expect(assigned[0]?.attempts.map((a) => a.reviewUnits)).toEqual([0, 0.4]);
    expect(assigned[1]?.attempts.map((a) => a.reviewUnits)).toEqual([0.6]);
    expect(sumRecordedReviewUnits(assigned)).toBe(1);
  });

  it("records 0 units for the walkthrough, beside the review's batches or alone (NIC-1641)", () => {
    const manifest = makeManifest({
      files: [{ path: "a.ts", changedLines: 500, batchIndex: 0, prompt: "p0" }],
    });
    const assigned = assignReviewUnits(manifest, [
      { index: 0, role: "reviewer", attempts: [attempt("bedrock", "reviewed")] },
      { index: 1, role: "walkthrough", attempts: [attempt("bedrock", "reviewed")] },
    ]);
    expect(assigned[1]?.attempts[0]?.reviewUnits).toBe(0);
    expect(sumRecordedReviewUnits(assigned)).toBe(1);
    // Nor alone, when every reviewer batch failed.
    const alone = assignReviewUnits(manifest, [
      { index: 0, role: "reviewer", attempts: [attempt("bedrock", "failed")] },
      { index: 1, role: "walkthrough", attempts: [attempt("bedrock", "reviewed")] },
    ]);
    expect(sumRecordedReviewUnits(alone)).toBe(0);
  });

  it("charges small incremental pushes as a fraction of a unit and excludes already-done files", () => {
    const manifest = makeManifest({
      fromSha: "0".repeat(40),
      donePaths: ["already.ts"],
      files: [
        { path: "already.ts", changedLines: 400, batchIndex: 0, done: true },
        { path: "fix.ts", changedLines: 20, batchIndex: 1, prompt: "p1" },
      ],
    });
    expect(reviewLinesRead(manifest, new Set([0, 1])).totalLines).toBe(20);
    const assigned = assignReviewUnits(manifest, [
      { index: 1, role: "reviewer", attempts: [attempt("bedrock", "reviewed")] },
    ]);
    expect(sumRecordedReviewUnits(assigned)).toBe(0.136);
  });

  it("charges lightweight units for commands, explain, reply judgements, and standalone recheck", () => {
    const manifest = makeManifest({
      conversationOnly: true,
      files: [],
      judgements: [0],
      explanations: [1],
      verifyPlan: 2,
    });
    const assigned = assignReviewUnits(manifest, [
      { index: 0, role: "replyJudge", attempts: [attempt("claude", "reviewed")] },
      { index: 1, role: "explainer", attempts: [attempt("claude", "reviewed")] },
      { index: 2, role: "verifyPlanner", attempts: [attempt("bedrock", "reviewed")] },
    ]);
    expect(assigned.map((b) => b.attempts[0]?.reviewUnits)).toEqual([0.05, 0.1, 0.1]);
    expect(sumRecordedReviewUnits(assigned)).toBe(0.25);

    const recheckManifest = makeManifest({ files: [], recheck: 0 });
    const recheckAssigned = assignReviewUnits(recheckManifest, [
      { index: 0, role: "recheck", attempts: [attempt("bedrock", "reviewed")] },
    ]);
    expect(sumRecordedReviewUnits(recheckAssigned)).toBe(0.1);
  });

  it("assigns exact 0 units for non-executed, failed, fallback, or empty-diff runs", () => {
    for (const outcome of [
      "skipped",
      "paused",
      "waiting_for_trigger",
      "waiting_for_checks",
      "deduped",
      "empty_diff",
    ] as const) {
      expect(zeroWorkReviewUnits(outcome)).toBe(0);
    }

    const emptyDiff = makeManifest({
      files: [{ path: "moved.ts", changedLines: 0, batchIndex: 0, prompt: "p0" }],
    });
    expect(
      sumRecordedReviewUnits(
        assignReviewUnits(emptyDiff, [
          { index: 0, role: "reviewer", attempts: [attempt("bedrock", "reviewed")] },
        ]),
      ),
    ).toBe(0);

    const failedBatch = makeManifest({
      files: [{ path: "a.ts", changedLines: 500, batchIndex: 0, prompt: "p0" }],
    });
    expect(
      sumRecordedReviewUnits(
        assignReviewUnits(failedBatch, [
          { index: 0, role: "reviewer", attempts: [attempt("bedrock", "failed", "auth")] },
        ]),
      ),
    ).toBe(0);
  });
});

describe("post settleSpend persists reviewUnits into provider_usage (NIC-1555)", () => {
  const client = new PGlite({ extensions: { vector } });
  const db = drizzle(client, { schema });

  beforeAll(async () => {
    await migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });
  }, 60_000);

  afterAll(async () => {
    await client.close();
  });

  it("writes multi-batch, incremental, lightweight, and 0-unit runs cleanly via settleSpend", async () => {
    const [pr] = await db
      .insert(schema.pullRequests)
      .values({
        installationId: 9,
        repo: "lgtmoose/post-units",
        number: 11,
        author: "alice",
        headSha: "aaa",
        baseSha: "000",
      })
      .returning();

    const makeRun = async (kind: "first" | "incremental", headSha: string) => {
      const [row] = await db
        .insert(schema.reviewRuns)
        .values({ pullRequestId: pr?.id ?? "", headSha, kind })
        .returning();
      return row?.id ?? "";
    };

    const fullId = await makeRun("first", "aaa");
    const incId = await makeRun("incremental", "bbb");
    const cmdId = await makeRun("incremental", "ccc");
    const skippedId = await makeRun("incremental", "ddd");

    const recordRun = async (
      runId: string,
      manifest: RunManifest,
      outputs: Record<number, { attempts: BatchAttempt[]; costUsd?: number }>,
    ) => {
      const objects = new Map<string, string>();
      const { runKeys } = await import("@lgtmoose/pipeline");
      for (const [indexStr, data] of Object.entries(outputs)) {
        const index = Number(indexStr);
        for (const entry of data.attempts) {
          objects.set(runKeys(runId).batchAttempt(index, entry.position), JSON.stringify(entry));
        }
        objects.set(
          runKeys(runId).batchOutput(index),
          JSON.stringify({
            version: 1,
            runId,
            index,
            findings: [],
            transcriptKeys: [],
            ...(data.costUsd === undefined ? {} : { usage: { costUsd: data.costUsd } }),
          }),
        );
      }
      const deps = {
        store: { getText: async (key: string) => objects.get(key) },
        runs: {
          recordBatchCredentials: async (
            id: string,
            batches: Parameters<typeof batchUsageRows>[1],
          ) =>
            replaceBatchUsage(
              db as unknown as Parameters<typeof replaceBatchUsage>[0],
              id,
              batchUsageRows(id, batches),
            ),
        },
        spend: {
          budgets: budgetsSchema.parse({}),
          store: { settle: async () => ({ reservedUsd: 1, wasSettled: true }) },
        },
        log: () => undefined,
      } as unknown as ControlDeps;
      await settleSpend(deps, runId, manifest, "lgtmoose/post-units");
    };

    await recordRun(
      fullId,
      makeManifest({
        files: [
          { path: "a.ts", changedLines: 200, batchIndex: 0, prompt: "p0" },
          { path: "b.ts", changedLines: 300, batchIndex: 1, prompt: "p1" },
        ],
      }),
      {
        0: {
          attempts: [
            attempt("claude", "fell_back", "rate_limit", 0),
            attempt("bedrock", "reviewed", "reviewed", 1),
          ],
          costUsd: 0.2,
        },
        1: { attempts: [attempt("bedrock", "reviewed", "reviewed", 0)], costUsd: 0.3 },
      },
    );

    await recordRun(
      incId,
      makeManifest({
        fromSha: "aaa",
        files: [{ path: "c.ts", changedLines: 20, batchIndex: 0, prompt: "p0" }],
      }),
      { 0: { attempts: [attempt("bedrock", "reviewed", "reviewed", 0)], costUsd: 0.05 } },
    );

    await recordRun(
      cmdId,
      makeManifest({ conversationOnly: true, files: [], judgements: [0], explanations: [1] }),
      {
        0: { attempts: [attempt("claude", "reviewed", "reviewed", 0)], costUsd: 0.01 },
        1: { attempts: [attempt("claude", "reviewed", "reviewed", 0)], costUsd: 0.02 },
      },
    );

    await recordRun(skippedId, makeManifest({ files: [] }), {});

    expect(
      await runReviewUnits(db as unknown as Parameters<typeof runReviewUnits>[0], fullId),
    ).toBe(1);
    expect(await runReviewUnits(db as unknown as Parameters<typeof runReviewUnits>[0], incId)).toBe(
      0.136,
    );
    expect(await runReviewUnits(db as unknown as Parameters<typeof runReviewUnits>[0], cmdId)).toBe(
      0.15,
    );
    expect(
      await runReviewUnits(db as unknown as Parameters<typeof runReviewUnits>[0], skippedId),
    ).toBe(0);
  });
});
