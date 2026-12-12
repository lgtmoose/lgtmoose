import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import { parseRepoConfig } from "@lgtmoose/config";
import { eligibleActiveContributors } from "@lgtmoose/core";
import {
  countActiveContributors,
  listActiveContributors,
  recordActiveContributors,
  tenants,
} from "@lgtmoose/db";
import { MIGRATIONS_FOLDER } from "@lgtmoose/db/migrate";
import { runKeys } from "@lgtmoose/pipeline";
import { ShadowPoster } from "@lgtmoose/poster";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { drizzleContributorStore } from "./dashboard-contributors.js";
import { drizzleDashboardStore } from "./dashboard-store.js";
import type { ControlDeps } from "./ports.js";
import { post } from "./post.js";
import { MANIFEST_VERSION, type RunManifest } from "./prepare.js";

const SHA_HEAD = "a".repeat(40);
const SHA_BASE = "0".repeat(40);
const DEC = new Date("2026-12-11T15:00:00Z");

describe("active-contributor control wiring and dashboard stores (NIC-1553)", () => {
  const client = new PGlite({ extensions: { vector } });
  const db = drizzle(client);
  let tenantAId = "";
  let tenantBId = "";

  beforeAll(async () => {
    await migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });
    const [a] = await db
      .insert(tenants)
      .values({
        githubInstallationId: 6101,
        login: "tenant-a",
        accountType: "Organization",
        plan: "pro",
        status: "active",
      })
      .returning();
    const [b] = await db
      .insert(tenants)
      .values({
        githubInstallationId: 6102,
        login: "tenant-b",
        accountType: "Organization",
        plan: "pro",
        status: "active",
      })
      .returning();
    tenantAId = a?.id ?? "";
    tenantBId = b?.id ?? "";
  }, 60_000);

  afterAll(async () => {
    await client.close();
  });

  function postFixture(options: {
    manifest: RunManifest;
    reviewedOutcome: "reviewed" | "failed";
    runId?: string;
  }) {
    const runId = options.runId ?? "33333333-3333-4333-8333-333333333333";
    const objects = new Map<string, string>();
    const etags = new Map<string, string>();
    let version = 0;
    const keys = runKeys(runId);
    objects.set(keys.prepared, JSON.stringify(options.manifest));
    objects.set(
      keys.batchOutput(0),
      JSON.stringify({
        version: 1,
        runId,
        index: 0,
        findings: [],
        transcriptKeys: [],
      }),
    );
    objects.set(
      keys.batchAttempt(0, 0),
      JSON.stringify({
        position: 0,
        credential: { kind: "provider", providerId: "claude" },
        outcome: options.reviewedOutcome,
        reason: options.reviewedOutcome === "reviewed" ? "reviewed" : "auth",
        at: DEC.toISOString(),
      }),
    );

    const tagged = (key: string, body: string) => {
      version += 1;
      objects.set(key, body);
      const etag = `"v${version}"`;
      etags.set(key, etag);
      return etag;
    };

    const deps = {
      shadow: true,
      store: {
        getText: async (key: string) => objects.get(key),
        putText: async (key: string, body: string) => void objects.set(key, body),
        putFile: async () => undefined,
        createText: async (key: string, body: string) => {
          if (objects.has(key)) return objects.get(key) === body ? etags.get(key) : undefined;
          return tagged(key, body);
        },
        replaceText: async (key: string, body: string, etag: string) => {
          if (etags.get(key) === etag && objects.has(key)) return tagged(key, body);
          return objects.get(key) === body ? etags.get(key) : undefined;
        },
        getTagged: async (key: string) => {
          const text = objects.get(key);
          if (text === undefined) return undefined;
          if (!etags.has(key)) etags.set(key, `"set-${key}"`);
          return { text, etag: etags.get(key) ?? "" };
        },
        deleteIfMatch: async (key: string, etag: string) => {
          if (etags.get(key) === etag) {
            objects.delete(key);
            etags.delete(key);
          }
        },
        delete: async (key: string) => {
          objects.delete(key);
          etags.delete(key);
        },
      },
      workDir: async () => ({ dir: "/tmp/test", remove: async () => undefined }),
      cloneUrl: (owner: string, repo: string) => `https://github.com/${owner}/${repo}.git`,
      clone: async () => ({
        pathAt: async () => undefined,
        git: async () => "",
      }),
      github: async () => ({
        token: async () => "tok",
        reader: {
          pull: async () => ({
            title: "Feature",
            body: "",
            author: "alice",
            authorId: 42,
            authorType: "human" as const,
            headSha: SHA_HEAD,
            headRef: "feat",
            baseSha: SHA_BASE,
            baseRef: "main",
            state: "open",
          }),
          comments: async () => [],
        },
        poster: () => new ShadowPoster({ store: { put: async () => undefined }, runId }),
        threads: { open: async () => [] },
      }),
      findings: {
        trackedFindings: async () => [],
        closedFindings: async () => [],
        saveFindings: async () => undefined,
        syncThreads: async () => ({ resolved: 0, unresolved: 0 }),
        markOutdated: async () => undefined,
        reopen: async () => undefined,
        escalate: async () => undefined,
      },
      runs: {
        getRun: async () => ({
          runId,
          pullRequestId: "pr-1",
          summaryCommentId: undefined,
          lastReviewedSha: undefined,
          statusLabel: undefined,
          lastReviewEvent: undefined,
          lastReviewId: undefined,
          headSha: SHA_HEAD,
          executionArn: "exec-1",
        }),
        reviewedFiles: async () => [],
        recordFiles: async () => undefined,
        unpostedRuns: async () => [],
        newerRunPosted: async () => false,
        succeedRun: async () => undefined,
        coverRun: async () => undefined,
        supersedeRun: async () => undefined,
        recordBatchCredentials: async () => undefined,
        recordActiveContributors: async (
          targetRepo: string,
          contributors: Parameters<typeof recordActiveContributors>[1]["contributors"],
        ) => {
          await recordActiveContributors(db, {
            tenantId: tenantAId,
            at: DEC,
            contributors: contributors.map((c) => ({ ...c, repo: targetRepo })),
          });
        },
      },
      log: () => undefined,
    } as unknown as ControlDeps;

    return { deps, runId };
  }

  function reviewManifest(
    activeContributors: NonNullable<RunManifest["activeContributors"]>,
    extra: Partial<RunManifest> = {},
  ): RunManifest {
    return {
      version: MANIFEST_VERSION,
      installationId: 6101,
      review: {
        kind: "full",
        config: parseRepoConfig({}),
        mergeBase: SHA_BASE,
        baseBranch: "main",
        target: { owner: "tenant-a", repo: "web", number: 7 },
        pr: {
          title: "Feature",
          body: "",
          author: "alice",
          authorId: 42,
          authorType: "human",
          headSha: SHA_HEAD,
          headRef: "feat",
          baseSha: SHA_BASE,
          baseRef: "main",
          state: "open",
        },
        diff: [],
        comments: [],
        conventionFilesOmitted: [],
        done: [],
        carried: [],
        unchanged: [],
        noLongerChanged: [],
        files: [{ path: "a.ts", status: "modified", binary: false, submodule: false, hunks: [] }],
        plan: { files: [], skipped: [], batches: [], fingerprint: "fp" },
        jobs: [{ index: 0, files: ["a.ts"], prompt: "review" }],
      },
      findingsReadAt: DEC.toISOString(),
      activeContributors,
      ...extra,
    } as unknown as RunManifest;
  }

  it("records only on succeeded code reviews, excluding comment-only runs, failed runs, and bots", async () => {
    // 1. Conversation-only run (comment/explain/replies) never records contributors.
    const convo = postFixture({
      manifest: reviewManifest([{ login: "commenter", userId: 777, sourceKind: "pr_opened" }], {
        conversationOnly: true,
      }),
      reviewedOutcome: "reviewed",
    });
    await post(convo.deps, convo.runId);
    expect(await countActiveContributors(db, { tenantId: tenantAId, at: DEC })).toMatchObject({
      count: 0,
    });

    // 2. Failed code review (no batch succeeded) never records contributors.
    const failed = postFixture({
      manifest: reviewManifest([{ login: "alice", userId: 42, sourceKind: "pr_opened" }]),
      reviewedOutcome: "failed",
    });
    await post(failed.deps, failed.runId);
    expect(await countActiveContributors(db, { tenantId: tenantAId, at: DEC })).toMatchObject({
      count: 0,
    });

    // 3. Executed code review on PR opened by Alice + pushed by Bob with dependabot bot & comment requester Charlie.
    const contributors = eligibleActiveContributors({
      executedReview: true,
      prAuthor: { login: "alice", userId: 42, type: "User" },
      job: { kind: "comment", actor: "charlie" },
      commitAuthors: [
        { login: "bob", userId: 99, type: "User" },
        { login: "dependabot[bot]", userId: 49699333, type: "Bot" },
        { login: "web-flow", userId: 19864447, type: "User" },
      ],
    });
    expect(contributors.map((c) => c.login)).toEqual(["alice", "bob"]);

    const ok = postFixture({
      manifest: reviewManifest(contributors),
      reviewedOutcome: "reviewed",
    });
    await post(ok.deps, ok.runId);
    // Repeated post retry stays idempotent.
    await post(ok.deps, ok.runId);

    expect(await countActiveContributors(db, { tenantId: tenantAId, at: DEC })).toEqual({
      billingPeriod: "2026-12",
      count: 2,
    });
    // Tenant B remains strictly isolated at 0.
    expect(await countActiveContributors(db, { tenantId: tenantBId, at: DEC })).toEqual({
      billingPeriod: "2026-12",
      count: 0,
    });

    const dashStore = drizzleDashboardStore(
      db as unknown as Parameters<typeof drizzleDashboardStore>[0],
      { tenantId: tenantAId },
    );
    expect(await dashStore.activeContributorCount?.(DEC)).toEqual({
      billingPeriod: "2026-12",
      count: 2,
    });

    const contribStore = drizzleContributorStore(
      db as unknown as Parameters<typeof drizzleContributorStore>[0],
      tenantAId,
    );
    const seats = await contribStore.activeMonthlySeats?.(DEC);
    expect(seats).toMatchObject({ billingPeriod: "2026-12", count: 2 });
    expect(seats?.contributors.map((c) => c.login)).toEqual(["alice", "bob"]);

    const direct = await listActiveContributors(db, { tenantId: tenantAId, at: DEC });
    expect(direct.contributors.map((c) => c.githubLogin)).toEqual(["alice", "bob"]);
  });
});
