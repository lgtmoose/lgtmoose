import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import { parseRepoConfig } from "@lgtmoose/config";
import { DEFAULT_TENANT_ID, tenants } from "@lgtmoose/db";
import { MIGRATIONS_FOLDER } from "@lgtmoose/db/migrate";
import { runKeys } from "@lgtmoose/pipeline";
import { ShadowPoster } from "@lgtmoose/poster";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { describe, expect, it } from "vitest";
import { drizzleRunStore } from "./aws.js";
import { CALLBACK_PATH, handleDashboardRequest, type DashboardDeps } from "./dashboard.js";
import { SESSION_COOKIE, SIGN_IN_COOKIE, pkceChallenge, sign } from "./dashboard-http.js";
import type { DashboardStore } from "./dashboard-store.js";
import { dispatch, type DispatchDeps } from "./dispatch.js";
import { collectFeedback } from "./feedback.js";
import {
  ONBOARDING_FUNNEL_METRIC,
  ONBOARDING_FUNNEL_STAGES,
  TIME_TO_FIRST_REVIEW_METRIC,
  buildOnboardingFunnelLogFields,
  computeTimeToFirstReviewMs,
  emitOnboardingFunnelEvent,
} from "./onboarding-telemetry.js";
import type { ControlDeps } from "./ports.js";
import { post } from "./post.js";
import { MANIFEST_VERSION, type RunManifest } from "./prepare.js";

const KEY = Buffer.from("k".repeat(64));
const ORIGIN = "https://d123.cloudfront.net";
const SHA_HEAD = "a".repeat(40);
const SHA_BASE = "0".repeat(40);
const TENANT_ID = "44444444-4444-4444-8444-444444444444";

describe("onboarding funnel telemetry (NIC-1569)", () => {
  it("computes non-negative timeToFirstReviewMs and formats PII-free CloudWatch EMF payloads", () => {
    expect(ONBOARDING_FUNNEL_STAGES).toEqual([
      "install",
      "dashboard_sign_in",
      "first_review",
      "first_accepted_finding",
    ]);
    expect(computeTimeToFirstReviewMs(undefined, "2026-12-12T00:00:00Z")).toBeUndefined();
    expect(computeTimeToFirstReviewMs("2026-12-11T23:50:00Z", "2026-12-12T00:02:00Z")).toBe(
      12 * 60 * 1000,
    );
    // Clock skew clamps cleanly at 0ms.
    expect(computeTimeToFirstReviewMs("2026-12-12T00:05:00Z", "2026-12-12T00:00:00Z")).toBe(0);

    const emitted: { message: string; fields: Record<string, unknown> }[] = [];
    emitOnboardingFunnelEvent((message, fields = {}) => emitted.push({ message, fields }), {
      tenantId: TENANT_ID,
      stage: "first_review",
      eventId: `first_review:${TENANT_ID}:run-1`,
      source: "post.review",
      occurredAt: "2026-12-12T00:02:00Z",
      timeToFirstReviewMs: 720_000,
    });

    expect(emitted).toHaveLength(1);
    const entry = emitted[0];
    expect(entry?.message).toBe("onboarding funnel event");
    expect(entry?.fields).toMatchObject({
      _aws: {
        Timestamp: Date.parse("2026-12-12T00:02:00Z"),
        CloudWatchMetrics: [
          {
            Namespace: "LGTMoose",
            Dimensions: [["Stage", "Source"]],
            Metrics: [
              { Name: ONBOARDING_FUNNEL_METRIC, Unit: "Count" },
              { Name: TIME_TO_FIRST_REVIEW_METRIC, Unit: "Milliseconds" },
            ],
          },
        ],
      },
      Stage: "first_review",
      Source: "post.review",
      OnboardingFunnelEvent: 1,
      TimeToFirstReviewMs: 720_000,
      stage: "first_review",
      tenantId: TENANT_ID,
      occurredAt: "2026-12-12T00:02:00.000Z",
      eventId: `first_review:${TENANT_ID}:run-1`,
      source: "post.review",
      timeToFirstReviewMs: 720_000,
    });
    const serialized = JSON.stringify(
      buildOnboardingFunnelLogFields({
        tenantId: TENANT_ID,
        stage: "install",
        eventId: "e-1",
        source: "dispatch.installation",
        occurredAt: "2026-12-12T00:00:00Z",
      }),
    );
    expect(serialized).not.toMatch(/login|email|token|repo/i);
  });

  it("emits install on dispatch installation.created only in multi-tenant mode", async () => {
    const logs: { message: string; fields: Record<string, unknown> | undefined }[] = [];
    const baseDeps = (multiTenant: boolean) =>
      ({
        multiTenant,
        log: (message: string, fields?: Record<string, unknown>) => logs.push({ message, fields }),
        store: {
          recordDelivery: async () => false,
          recordStale: async () => undefined,
          startRun: async () => undefined,
          recordStart: async () => undefined,
        },
        executions: {
          start: async () => undefined,
          stop: async () => undefined,
          status: async () => "RUNNING",
        },
        installations: {
          upsertFromInstallation: async () => ({ tenantId: TENANT_ID, status: "trial" }),
          updateLifecycleStatus: async () => undefined,
          syncRepositories: async () => undefined,
        },
      }) as unknown as DispatchDeps;

    const job = {
      kind: "installation" as const,
      action: "created" as const,
      installationId: 777,
      accountId: 888,
      login: "acme",
      accountType: "Organization",
      deliveryId: "d-1",
      receivedAt: "2026-12-12T00:00:00Z",
      eventAt: "2026-12-12T00:00:00Z",
    };

    await dispatch(baseDeps(false), job);
    expect(logs.filter((l) => l.message === "onboarding funnel event")).toEqual([]);

    await dispatch(baseDeps(true), job);
    const events = logs.filter((l) => l.message === "onboarding funnel event");
    expect(events).toHaveLength(1);
    expect(events[0]?.fields).toMatchObject({
      stage: "install",
      tenantId: TENANT_ID,
      source: "dispatch.installation",
      eventId: `install:${TENANT_ID}:777`,
      occurredAt: "2026-12-12T00:00:00.000Z",
    });
    expect(JSON.stringify(events[0]?.fields)).not.toContain("acme");
  });

  it("emits dashboard_sign_in on OAuth callback and first_accepted_finding on claimFix only in multi-tenant mode", async () => {
    const logs: { message: string; fields: Record<string, unknown> | undefined }[] = [];
    const now = new Date("2026-12-12T00:05:00Z");
    const store = {
      createSession: async () => undefined,
      session: async () => ({
        login: "Alice",
        repos: ["acme/web"],
        writeRepos: ["acme/web"],
        orgs: ["acme"],
        ownerOrgs: ["acme"],
        expiresAt: new Date(now.getTime() + 60_000),
      }),
      deleteExpired: async () => 0,
      answerTarget: async () => ({
        id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        repo: "acme/web",
        number: 7,
        severity: "should_fix" as const,
        ruleCategory: "correctness",
        author: "alice",
        status: "open" as const,
        source: "self" as const,
        recheckable: true,
      }),
      claimFix: async () => true,
    } as unknown as DashboardStore;

    const makeDeps = (multiTenant: boolean): DashboardDeps => ({
      store,
      learnings: {} as DashboardDeps["learnings"],
      feedbackReport: async () => undefined,
      allowedOrgs: ["acme"],
      multiTenant,
      tenantId: TENANT_ID,
      oauthClient: async () => ({ clientId: "cid", clientSecret: "csec" }),
      signingKey: async () => KEY,
      origin: async () => ORIGIN,
      now: () => now,
      log: (message, fields) => logs.push({ message, fields }),
      github: {
        exchangeCode: async () => ({ token: "gho_secret", expiresInSeconds: 3600 }),
        identity: async () => ({ id: 42, login: "Alice" }),
        orgRole: async () => "admin",
        visibleRepos: async () => ({ repos: ["acme/web"], writeRepos: ["acme/web"] }),
      } as unknown as DashboardDeps["github"],
    });

    const verifier = "v".repeat(43);
    const state = "state-123456789012";
    const signInCookie = sign(KEY, {
      state,
      verifier,
      expiresAt: now.getTime() + 60_000,
    });
    expect(pkceChallenge(verifier).length).toBeGreaterThan(10);

    // Self-hosted: zero onboarding funnel telemetry emitted.
    await handleDashboardRequest(makeDeps(false), {
      method: "GET",
      path: CALLBACK_PATH,
      headers: {},
      cookies: { [SIGN_IN_COOKIE]: signInCookie },
      query: { code: "abc", state },
      body: "",
    });
    expect(logs.filter((l) => l.message === "onboarding funnel event")).toEqual([]);

    // Cloud multi-tenant: dashboard_sign_in + first_accepted_finding (claimFix) emitted cleanly.
    const cbRes = await handleDashboardRequest(makeDeps(true), {
      method: "GET",
      path: CALLBACK_PATH,
      headers: {},
      cookies: { [SIGN_IN_COOKIE]: signInCookie },
      query: { code: "abc", state },
      body: "",
    });
    expect(cbRes.status).toBe(302);
    const signInEvents = logs.filter(
      (l) => l.message === "onboarding funnel event" && l.fields?.stage === "dashboard_sign_in",
    );
    expect(signInEvents).toHaveLength(1);
    expect(signInEvents[0]?.fields).toMatchObject({
      stage: "dashboard_sign_in",
      tenantId: TENANT_ID,
      source: "dashboard.oauth_callback",
      occurredAt: "2026-12-12T00:05:00.000Z",
    });
    expect(JSON.stringify(signInEvents[0]?.fields)).not.toContain("Alice");

    const fixRes = await handleDashboardRequest(makeDeps(true), {
      method: "POST",
      path: "/api/findings/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/ack",
      headers: {
        origin: ORIGIN,
        "sec-fetch-site": "same-origin",
      },
      cookies: { [SESSION_COOKIE]: "sess-tok" },
      query: {},
      body: JSON.stringify({ outcome: "fixed" }),
    });
    expect(fixRes.status).toBe(200);
    const fixEvents = logs.filter(
      (l) =>
        l.message === "onboarding funnel event" && l.fields?.stage === "first_accepted_finding",
    );
    expect(fixEvents).toHaveLength(1);
    expect(fixEvents[0]?.fields).toMatchObject({
      stage: "first_accepted_finding",
      tenantId: TENANT_ID,
      source: "dashboard.claim_fix",
      eventId: `first_accepted_finding:${TENANT_ID}:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa:fixed`,
    });
    expect(JSON.stringify(fixEvents[0]?.fields)).not.toContain("acme/web");
  });

  it("emits first_accepted_finding on positive feedback reaction and first_review with timeToFirstReviewMs", async () => {
    // 1. Feedback +1 reaction -> first_accepted_finding
    const feedbackLogs: { message: string; fields: Record<string, unknown> | undefined }[] = [];
    await collectFeedback({
      multiTenant: true,
      tenantId: TENANT_ID,
      now: () => new Date("2026-12-12T00:10:00Z"),
      log: (message, fields) => feedbackLogs.push({ message, fields }),
      putReport: async () => undefined,
      github: {
        reactions: async () => [
          { content: "+1", user: "alice", userIsBot: false, createdAt: "2026-12-12T00:09:00Z" },
        ],
      },
      store: {
        commentsToRead: async () => [
          {
            findingId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
            installationId: 777,
            repo: "acme/web",
            commentId: 55,
          },
        ],
        replaceReactions: async () => undefined,
        categoryCounts: async () => [],
        declinedFindings: async () => [],
      },
    });
    const reactionEvents = feedbackLogs.filter((l) => l.message === "onboarding funnel event");
    expect(reactionEvents).toHaveLength(1);
    expect(reactionEvents[0]?.fields).toMatchObject({
      stage: "first_accepted_finding",
      tenantId: TENANT_ID,
      source: "reconcile.feedback_reaction",
      eventId: `first_accepted_finding:${TENANT_ID}:bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb:reaction`,
    });

    // 2. Real PGlite tenantCreatedAt + post() -> first_review with non-negative timeToFirstReviewMs
    const client = new PGlite({ extensions: { vector } });
    const db = drizzle(client);
    await migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });
    const installAt = new Date(Date.now() - 120_000);
    const [inserted] = await db
      .insert(tenants)
      .values({
        githubInstallationId: 9123,
        login: "acme-cloud",
        accountType: "Organization",
        plan: "trial",
        status: "trial",
        createdAt: installAt,
      })
      .returning();
    const tenantId = inserted?.id ?? DEFAULT_TENANT_ID;
    const runStore = drizzleRunStore(
      db as unknown as Parameters<typeof drizzleRunStore>[0],
      undefined,
      tenantId,
    );
    expect((await runStore.tenantCreatedAt?.())?.getTime()).toBe(installAt.getTime());

    const runId = "55555555-5555-4555-8555-555555555555";
    const keys = runKeys(runId);
    const objects = new Map<string, string>();
    const etags = new Map<string, string>();
    let ver = 0;
    const tagged = (k: string, body: string) => {
      ver += 1;
      objects.set(k, body);
      const tag = `"v${ver}"`;
      etags.set(k, tag);
      return tag;
    };
    const manifest: RunManifest = {
      version: MANIFEST_VERSION,
      installationId: 9123,
      review: {
        kind: "full",
        config: parseRepoConfig({}),
        mergeBase: SHA_BASE,
        baseBranch: "main",
        target: { owner: "acme-cloud", repo: "web", number: 7 },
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
      findingsReadAt: new Date().toISOString(),
    } as unknown as RunManifest;
    objects.set(keys.prepared, JSON.stringify(manifest));
    objects.set(
      keys.batchOutput(0),
      JSON.stringify({ version: 1, runId, index: 0, findings: [], transcriptKeys: [] }),
    );
    objects.set(
      keys.batchAttempt(0, 0),
      JSON.stringify({
        position: 0,
        credential: { kind: "provider", providerId: "claude" },
        outcome: "reviewed",
        reason: "reviewed",
        at: new Date().toISOString(),
      }),
    );

    const postLogs: { message: string; fields: Record<string, unknown> | undefined }[] = [];
    const postDeps = {
      shadow: true,
      multiTenant: true,
      tenantId,
      store: {
        getText: async (k: string) => objects.get(k),
        putText: async (k: string, body: string) => void objects.set(k, body),
        putFile: async () => undefined,
        createText: async (k: string, body: string) => {
          if (objects.has(k)) return objects.get(k) === body ? etags.get(k) : undefined;
          return tagged(k, body);
        },
        replaceText: async (k: string, body: string, tag: string) => {
          if (etags.get(k) === tag && objects.has(k)) return tagged(k, body);
          return objects.get(k) === body ? etags.get(k) : undefined;
        },
        getTagged: async (k: string) => {
          const text = objects.get(k);
          if (text === undefined) return undefined;
          if (!etags.has(k)) etags.set(k, `"s-${k}"`);
          return { text, etag: etags.get(k) ?? "" };
        },
        deleteIfMatch: async (k: string, tag: string) => {
          if (etags.get(k) === tag) {
            objects.delete(k);
            etags.delete(k);
          }
        },
        delete: async (k: string) => {
          objects.delete(k);
          etags.delete(k);
        },
      },
      workDir: async () => ({ dir: "/tmp/test", remove: async () => undefined }),
      cloneUrl: (o: string, r: string) => `https://github.com/${o}/${r}.git`,
      clone: async () => ({ pathAt: async () => undefined, git: async () => "" }),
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
          startedAt: new Date(Date.now() - 45_000).toISOString(),
          eventAt: new Date(Date.now() - 60_000).toISOString(),
        }),
        reviewedFiles: async () => [],
        recordFiles: async () => undefined,
        unpostedRuns: async () => [],
        newerRunPosted: async () => false,
        succeedRun: async () => undefined,
        coverRun: async () => undefined,
        supersedeRun: async () => undefined,
        recordBatchCredentials: async () => undefined,
        tenantCreatedAt: () => runStore.tenantCreatedAt?.() ?? Promise.resolve(undefined),
      },
      log: (message: string, fields?: Record<string, unknown>) =>
        postLogs.push({ message, fields }),
    } as unknown as ControlDeps;

    await post(postDeps, runId);
    await client.close();

    const reviewEvents = postLogs.filter((l) => l.message === "onboarding funnel event");
    expect(reviewEvents).toHaveLength(1);
    expect(reviewEvents[0]?.fields).toMatchObject({
      stage: "first_review",
      tenantId,
      source: "post.review",
      eventId: `first_review:${tenantId}:${runId}`,
    });
    expect(Number(reviewEvents[0]?.fields?.timeToFirstReviewMs)).toBeGreaterThanOrEqual(110_000);

    const timingEvents = postLogs.filter((l) => l.message === "scheduler run timing metric");
    expect(timingEvents).toHaveLength(1);
    expect(timingEvents[0]?.fields).toMatchObject({
      Scope: "fair_scheduler",
      tenantId,
      runId,
    });
    expect(Number(timingEvents[0]?.fields?.TenantRunDurationMs)).toBeGreaterThanOrEqual(40_000);
    expect(Number(timingEvents[0]?.fields?.TimeToFirstCommentMs)).toBeGreaterThanOrEqual(55_000);
  }, 60_000);
});
