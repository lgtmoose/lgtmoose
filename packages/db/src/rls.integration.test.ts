import { randomBytes, randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ensureAppRole } from "./app-role.js";
import {
  DASHBOARD_REPORT_VIEW,
  DASHBOARD_VERIFY_PLAN_VIEW,
  ensureDashboardRole,
} from "./dashboard-role.js";
import { ensureGatewayRole } from "./gateway-role.js";
import { PostgresQueue } from "./local.js";
import { MIGRATIONS_FOLDER, runMigrations } from "./migrate.js";
import {
  activeContributors,
  artifacts,
  dashboardSessions,
  dispatchedExecutions,
  feedback,
  filesReviewed,
  findingEvents,
  findings,
  jobQueue,
  learningBootstrapItems,
  learningBootstraps,
  learningEvents,
  learningSyncChecks,
  learningSyncs,
  learnings,
  localExecutions,
  localRunners,
  localSchedules,
  namedCheckDecisions,
  namedCheckOverrides,
  pendingReplies,
  priorityReviewQueue,
  providerCooldowns,
  providerUsage,
  pullRequestDispatches,
  pullRequests,
  reviewRuns,
  settingEvents,
  settings,
  spendLedger,
  tenantByoCredentials,
  tenantDeletions,
  tenantExports,
  tenantMembers,
  tenantPoolAllowances,
  tenantPoolSubUsage,
  tenantRepositories,
  tenantTicketCredentials,
  tenants,
  verifyEnvironmentEvents,
  verifyRuns,
} from "./schema.js";
import { TENANT_SETTING, withTenant } from "./tenant.js";
import { postgresSpend } from "./spend.js";
import {
  listTenantRepositories,
  resolveTenantForInstallation,
  syncInstallationRepositories,
  updateTenantLifecycleStatus,
  upsertTenantFromInstallation,
} from "./tenants.js";
import type { Database } from "./usage.js";

const adminUrl = process.env.LGTMOOSE_TEST_DATABASE_URL;
if (adminUrl === undefined && process.env.CI === "true") {
  throw new Error("LGTMOOSE_TEST_DATABASE_URL must be set in CI");
}

function onError(error: Error & { code?: string }): void {
  if (error.code === "57P01") return;
  throw error;
}

const TENANT_TABLES = [
  "active_contributors",
  "artifacts",
  "dashboard_sessions",
  "dispatched_executions",
  "feedback",
  "files_reviewed",
  "finding_events",
  "findings",
  "job_queue",
  "learning_bootstrap_items",
  "learning_bootstraps",
  "learning_events",
  "learning_sync_checks",
  "learning_syncs",
  "learnings",
  "local_executions",
  "named_check_decisions",
  "named_check_overrides",
  "pending_replies",
  "priority_review_queue",
  "provider_cooldowns",
  "provider_usage",
  "pull_request_dispatches",
  "pull_requests",
  "review_runs",
  "setting_events",
  "settings",
  "spend_ledger",
  "tenant_byo_credentials",
  "tenant_deletions",
  "tenant_exports",
  "tenant_members",
  "tenant_pool_allowances",
  "tenant_pool_sub_usage",
  "tenant_repositories",
  "tenant_ticket_credentials",
  "verify_environment_events",
  "verify_runs",
] as const;

const REPORT_KEY = "feedback/report.json";
const PLAN_KEY = `runs/heads/acme/shop/1/${"a".repeat(40)}/verify-plan.json`;
const TENANT_A = "11111111-1111-4111-8111-111111111111";
const TENANT_B = "22222222-2222-4222-8222-222222222222";

interface SeededIds {
  pullRequestId: string;
  reviewRunId: string;
  fileReviewedId: string;
  verifyRunId: string;
  findingId: string;
  claimableFindingId: string;
  findingEventId: string;
  pendingReplyId: string;
  namedCheckOverrideId: string;
  namedCheckDecisionId: string;
  learningId: string;
  learningEventId: string;
  providerUsageId: string;
  feedbackId: string;
  jobQueueId: number;
  bootstrapId: string;
  learningSyncId: string;
  settingEventId: string;
  tenantByoCredentialId: string;
  tenantPoolAllowanceId: string;
  tenantPoolSubUsageId: string;
  priorityReviewQueueId: string;
  tenantDeletionId: string;
  tenantExportId: string;
  spendRunId: string;
  sessionHash: string;
  dispatchArn: string;
  executionArn: string;
  artifactKey: string;
  cooldownId: string;
  settingKey: string;
  repo: string;
  prNumber: number;
  commentId: number;
}

async function seedTenantData(db: Database, tenantId: string, tag: "a" | "b"): Promise<SeededIds> {
  const num = tag === "a" ? 1 : 2;
  const commentId = tag === "a" ? 1001 : 2002;
  const sha = tag.repeat(40);
  const spendRunId =
    tag === "a" ? "aaaaaaaa-0000-4000-8000-000000000001" : "bbbbbbbb-0000-4000-8000-000000000002";
  const repo = "shared/repo";
  const sessionHash = `session-${tag}`;
  const dispatchArn = `arn:exec:${tag}`;
  const executionArn = `local:execution:${tenantId}:exec-${tag}`;
  const artifactKey = "shared/artifact.txt";
  const cooldownId = "claude";
  const settingKey = "shadow";

  return withTenant(db, tenantId, async (tx) => {
    const [pr] = await tx
      .insert(pullRequests)
      .values({
        tenantId,
        installationId: num,
        repo,
        number: 42,
        author: "dev",
        headSha: sha,
        baseSha: "0".repeat(40),
      })
      .returning({ id: pullRequests.id });
    if (pr === undefined) throw new Error("missing pull_requests row");

    const [run] = await tx
      .insert(reviewRuns)
      .values({ tenantId, pullRequestId: pr.id, headSha: sha, kind: "first", status: "succeeded" })
      .returning({ id: reviewRuns.id });
    if (run === undefined) throw new Error("missing review_runs row");

    const [fileRow] = await tx
      .insert(filesReviewed)
      .values({ tenantId, runId: run.id, path: "src/index.ts", blobSha: sha, depth: "full" })
      .returning({ id: filesReviewed.id });
    if (fileRow === undefined) throw new Error("missing files_reviewed row");

    const [verifyRun] = await tx
      .insert(verifyRuns)
      .values({
        tenantId,
        repo,
        prNumber: 42,
        headSha: sha,
        baseRef: "main",
        configSha: sha,
        requestedBy: "dev",
        requestKey: "req-1",
        environment: "staging",
        setup: {},
        blocking: true,
        status: "queued",
      })
      .returning({ id: verifyRuns.id });
    if (verifyRun === undefined) throw new Error("missing verify_runs row");

    const [finding] = await tx
      .insert(findings)
      .values({
        tenantId,
        pullRequestId: pr.id,
        runId: run.id,
        verifyRunId: verifyRun.id,
        fingerprint: "fp-1",
        ruleCategory: "correctness",
        severity: "should_fix",
        path: "src/index.ts",
        line: 10,
        side: "RIGHT",
        title: `Finding ${tag}`,
        body: `Body ${tag}`,
        raisedAtSha: sha,
        source: "self",
        status: "open",
      })
      .returning({ id: findings.id });
    if (finding === undefined) throw new Error("missing findings row");

    const [claimableFinding] = await tx
      .insert(findings)
      .values({
        tenantId,
        pullRequestId: pr.id,
        runId: run.id,
        fingerprint: "fp-claimable",
        ruleCategory: "style",
        severity: "nit",
        path: "src/index.ts",
        line: 20,
        side: "RIGHT",
        title: `Claimable ${tag}`,
        body: `Claimable body ${tag}`,
        raisedAtSha: sha,
        source: "self",
        status: "open",
      })
      .returning({ id: findings.id });
    if (claimableFinding === undefined) throw new Error("missing claimable finding");

    const [fEvent] = await tx
      .insert(findingEvents)
      .values({ tenantId, findingId: finding.id, type: "raised", actor: "self", sha })
      .returning({ id: findingEvents.id });
    if (fEvent === undefined) throw new Error("missing finding_events row");

    const [reply] = await tx
      .insert(pendingReplies)
      .values({
        tenantId,
        pullRequestId: pr.id,
        findingId: finding.id,
        githubCommentId: commentId,
        author: "reviewer",
        body: `Reply ${tag}`,
        claimedBy: run.id,
      })
      .returning({ id: pendingReplies.id });
    if (reply === undefined) throw new Error("missing pending_replies row");

    const [override] = await tx
      .insert(namedCheckOverrides)
      .values({
        tenantId,
        repo,
        prNumber: 42,
        name: "lint",
        instruction: "check",
        mode: "error",
        login: "lead",
      })
      .returning({ id: namedCheckOverrides.id });
    if (override === undefined) throw new Error("missing named_check_overrides row");

    const [decision] = await tx
      .insert(namedCheckDecisions)
      .values({
        tenantId,
        repo,
        prNumber: 42,
        headSha: sha,
        base: "main",
        runId: run.id,
        name: "lint",
        instruction: "check",
        mode: "error",
        result: "pass",
        overridden: false,
      })
      .returning({ id: namedCheckDecisions.id });
    if (decision === undefined) throw new Error("missing named_check_decisions row");

    const [learning] = await tx
      .insert(learnings)
      .values({
        tenantId,
        org: "shared",
        repo,
        kind: "convention",
        text: `Convention ${tag}`,
        status: "active",
        sourceRepo: repo,
        sourceCommentId: commentId,
        author: "lead",
        authorPermission: "write",
      })
      .returning({ id: learnings.id });
    if (learning === undefined) throw new Error("missing learnings row");

    const [lEvent] = await tx
      .insert(learningEvents)
      .values({
        tenantId,
        learningId: learning.id,
        type: "proposed",
        actor: "lead",
        actorPermission: "write",
        findingId: finding.id,
      })
      .returning({ id: learningEvents.id });
    if (lEvent === undefined) throw new Error("missing learning_events row");

    const [usageRow] = await tx
      .insert(providerUsage)
      .values({ tenantId, runId: run.id, providerId: "claude", role: "reviewer" })
      .returning({ id: providerUsage.id });
    if (usageRow === undefined) throw new Error("missing provider_usage row");

    await tx.insert(providerCooldowns).values({
      tenantId,
      providerId: cooldownId,
      until: new Date("2030-01-01T00:00:00Z"),
      reason: "rate_limit",
    });

    const [fb] = await tx
      .insert(feedback)
      .values({ tenantId, findingId: finding.id, reaction: "+1", actor: `user-${tag}` })
      .returning({ id: feedback.id });
    if (fb === undefined) throw new Error("missing feedback row");

    await tx
      .insert(pullRequestDispatches)
      .values({ tenantId, repo, number: 42, lastEventAt: new Date("2026-12-11T00:00:00Z") });

    await tx.insert(dispatchedExecutions).values({
      executionArn: dispatchArn,
      tenantId,
      repo,
      number: 42,
      headSha: sha,
      eventAt: new Date("2026-12-11T00:00:00Z"),
    });

    const [queued] = await tx
      .insert(jobQueue)
      .values({ tenantId, queue: "jobs", groupId: "shared/repo#42", dedupeId: "d-1", body: tag })
      .returning({ id: jobQueue.id });
    if (queued === undefined) throw new Error("missing job_queue row");

    await tx.insert(artifacts).values([
      { tenantId, key: artifactKey, body: Buffer.from(`artifact-${tag}`), etag: `"${tag}"` },
      {
        tenantId,
        key: REPORT_KEY,
        body: Buffer.from(JSON.stringify({ tenant: tag })),
        etag: `"report-${tag}"`,
      },
      { tenantId, key: PLAN_KEY, body: Buffer.from(`plan-${tag}`), etag: `"plan-${tag}"` },
    ]);

    await tx.insert(localExecutions).values({
      arn: executionArn,
      tenantId,
      name: "shared-exec",
      input: { tenant: tag },
      status: "RUNNING",
    });

    await tx.insert(dashboardSessions).values({
      tokenHash: sessionHash,
      tenantId,
      login: `user-${tag}`,
      orgs: ["shared"],
      repos: [repo],
      expiresAt: new Date("2030-01-01T00:00:00Z"),
    });

    await tx.insert(spendLedger).values({
      runId: spendRunId,
      tenantId,
      repo,
      prNumber: 42,
      month: "2026-12",
      day: "2026-12-11",
      costUsd: "1.0000",
      batches: 1,
    });

    const [bootstrap] = await tx
      .insert(learningBootstraps)
      .values({ tenantId, repo, requestedBy: "lead", maxPrs: 10, maxCostUsd: "5.0000" })
      .returning({ id: learningBootstraps.id });
    if (bootstrap === undefined) throw new Error("missing learning_bootstraps row");

    await tx.insert(learningBootstrapItems).values({
      tenantId,
      learningId: learning.id,
      bootstrapId: bootstrap.id,
      sources: [{ file: "README.md" }],
    });

    const [syncRow] = await tx
      .insert(learningSyncs)
      .values({
        tenantId,
        repo,
        prNumber: 42,
        commitSha: sha,
        contentSha256: sha,
        learningIds: [learning.id],
      })
      .returning({ id: learningSyncs.id });
    if (syncRow === undefined) throw new Error("missing learning_syncs row");

    await tx.insert(learningSyncChecks).values({
      tenantId,
      repo,
      checkedAt: new Date("2026-12-11T00:00:00Z"),
      syncEnabled: true,
    });

    await tx
      .insert(settings)
      .values({ tenantId, key: settingKey, value: tag === "a", updatedBy: `user-${tag}` });

    await tx
      .insert(tenantRepositories)
      .values({ tenantId, repo, githubRepoId: num * 1000, private: tag === "b" });

    await tx.insert(activeContributors).values({
      tenantId,
      billingPeriod: "2026-12",
      contributorKey: `id:${num}`,
      githubLogin: `user-${tag}`,
      githubUserId: num,
      lastRepo: repo,
      sourceKind: "pr_opened",
    });

    const [tExport] = await tx
      .insert(tenantExports)
      .values({
        tenantId,
        kind: "tenant_data",
        status: "pending",
        requestedBy: `user-${tag}`,
      })
      .returning({ id: tenantExports.id });
    if (tExport === undefined) throw new Error("missing tenant_exports row");

    const [tDeletion] = await tx
      .insert(tenantDeletions)
      .values({
        tenantId,
        status: "pending_confirmation",
        requestedBy: `user-${tag}`,
        confirmationWindowEndsAt: new Date("2026-12-20T00:00:00Z"),
      })
      .returning({ id: tenantDeletions.id });
    if (tDeletion === undefined) throw new Error("missing tenant_deletions row");

    const [tByo] = await tx
      .insert(tenantByoCredentials)
      .values({
        tenantId,
        kind: "anthropic_api_key",
        secretName: `lgtmoose/tenant/${tenantId}/byo/00000000-0000-4000-8000-00000000000${num}`,
        fingerprint: `sk-ant-...000${num}`,
      })
      .returning({ id: tenantByoCredentials.id });
    if (tByo === undefined) throw new Error("missing tenant_byo_credentials row");

    await tx.insert(tenantTicketCredentials).values({
      tenantId,
      provider: "linear",
      secretArn: `arn:aws:secretsmanager:us-east-1:123:secret:lgtmoose/cloud/tenants/${tenantId}/tickets/linear`,
      keyLast4: `000${num}`,
      teamKeys: ["ENG"],
      status: "active",
      updatedBy: `user-${tag}`,
    });

    await tx.insert(tenantMembers).values({
      tenantId,
      githubUserId: num,
      login: `user-${tag}`,
      githubRole: "owner",
      dashboardRole: "owner",
    });

    const [tPoolAllowance] = await tx
      .insert(tenantPoolAllowances)
      .values({
        tenantId,
        billingPeriod: "2026-12",
        monthlyUnitsLimit: "500.0000",
        burstBucketCapacity: "100.0000",
        burstBucketAvailable: "100.0000",
        burstDay: "2026-12-11",
      })
      .returning({ id: tenantPoolAllowances.id });
    if (tPoolAllowance === undefined) throw new Error("missing tenant_pool_allowances row");

    const [tPoolSubUsage] = await tx
      .insert(tenantPoolSubUsage)
      .values({
        tenantId,
        usageDay: "2026-12-11",
        scopeKind: "repo",
        scopeKey: repo,
        unitsUsed: "1.0000",
      })
      .returning({ id: tenantPoolSubUsage.id });
    if (tPoolSubUsage === undefined) throw new Error("missing tenant_pool_sub_usage row");

    const [tQueue] = await tx
      .insert(priorityReviewQueue)
      .values({
        tenantId,
        lane: 2,
        installationId: num,
        repo,
        prNumber: 42,
        headSha: sha,
        actor: `user-${tag}`,
        deliveryId: `del-${tag}`,
        jobPayload: { tenant: tag },
      })
      .returning({ id: priorityReviewQueue.id });
    if (tQueue === undefined) throw new Error("missing priority_review_queue row");

    const [sEvent] = await tx
      .insert(settingEvents)
      .values({
        tenantId,
        key: settingKey,
        oldValue: null,
        newValue: tag === "a",
        changedBy: `user-${tag}`,
        source: "session",
      })
      .returning({ id: settingEvents.id });
    if (sEvent === undefined) throw new Error("missing setting_events row");

    await tx.insert(verifyEnvironmentEvents).values({
      tenantId,
      login: `user-${tag}`,
      source: "session",
      repo,
      environment: "staging",
      action: "set",
      names: ["API_URL"],
    });

    return {
      pullRequestId: pr.id,
      reviewRunId: run.id,
      fileReviewedId: fileRow.id,
      verifyRunId: verifyRun.id,
      findingId: finding.id,
      claimableFindingId: claimableFinding.id,
      findingEventId: fEvent.id,
      pendingReplyId: reply.id,
      namedCheckOverrideId: override.id,
      namedCheckDecisionId: decision.id,
      learningId: learning.id,
      learningEventId: lEvent.id,
      providerUsageId: usageRow.id,
      feedbackId: fb.id,
      jobQueueId: queued.id,
      bootstrapId: bootstrap.id,
      learningSyncId: syncRow.id,
      settingEventId: sEvent.id,
      tenantByoCredentialId: tByo.id,
      tenantPoolAllowanceId: tPoolAllowance.id,
      tenantPoolSubUsageId: tPoolSubUsage.id,
      priorityReviewQueueId: tQueue.id,
      tenantDeletionId: tDeletion.id,
      tenantExportId: tExport.id,
      spendRunId,
      sessionHash,
      dispatchArn,
      executionArn,
      artifactKey,
      cooldownId,
      settingKey,
      repo,
      prNumber: 42,
      commentId,
    };
  });
}

async function expectRlsViolation(promise: Promise<unknown>, context: string): Promise<void> {
  const err = await promise.then(
    () => undefined,
    (error: unknown) => error,
  );
  expect(err, context).toBeInstanceOf(Error);
  const pgCode =
    (err as { code?: string; cause?: { code?: string } }).code ??
    (err as { cause?: { code?: string } }).cause?.code;
  expect(pgCode, context).toBe("42501");
}

describe.skipIf(adminUrl === undefined)(
  "Postgres RLS and SECURITY DEFINER tenant isolation",
  () => {
    const suffix = randomBytes(4).toString("hex");
    const database = `lgtmoose_rls_${suffix}`;
    const ownerRole = `lgtmoose_owner_test_${suffix}`;
    const appRole = `lgtmoose_app_test_${suffix}`;
    const dashRole = `lgtmoose_dash_test_${suffix}`;
    const gwRole = `lgtmoose_gw_test_${suffix}`;
    const password = randomBytes(18).toString("hex");

    let adminPool: pg.Pool;
    let ownerPool: pg.Pool;
    let appPool: pg.Pool;
    let dashPool: pg.Pool;
    let gwPool: pg.Pool;
    let seedA: SeededIds;
    let seedB: SeededIds;

    const dbUrl = (user?: { name: string; password: string }) => {
      const parsed = new URL(adminUrl ?? "");
      parsed.pathname = `/${database}`;
      if (user !== undefined) {
        parsed.username = user.name;
        parsed.password = user.password;
      }
      return parsed.toString();
    };

    beforeAll(async () => {
      const admin = new pg.Client({ connectionString: adminUrl });
      admin.on("error", onError);
      await admin.connect();
      try {
        await admin.query(
          `create role ${pg.escapeIdentifier(ownerRole)} login nosuperuser nocreatedb nocreaterole nobypassrls password ${pg.escapeLiteral(password)}`,
        );
        await admin.query(`create database ${database} owner ${pg.escapeIdentifier(ownerRole)}`);
      } finally {
        await admin.end();
      }

      // Superuser creates pgvector extension if needed; non-superuser owner runs all migrations
      // so owner owns all tables, sequences, and functions (proving FORCE RLS applies to owner too).
      adminPool = new pg.Pool({ connectionString: dbUrl(), max: 4 });
      adminPool.on("error", onError);
      await adminPool.query("create extension if not exists vector");

      const ownerUrl = dbUrl({ name: ownerRole, password });
      await runMigrations({ connectionString: ownerUrl, migrationsFolder: MIGRATIONS_FOLDER });

      const adminClient = await adminPool.connect();
      try {
        await ensureDashboardRole(adminClient, password, { reportKey: REPORT_KEY, role: dashRole });
        await ensureAppRole(adminClient, password, appRole);
        await ensureGatewayRole(adminClient, password, gwRole);
      } finally {
        adminClient.release();
      }

      ownerPool = new pg.Pool({ connectionString: ownerUrl, max: 4 });
      ownerPool.on("error", onError);
      appPool = new pg.Pool({ connectionString: dbUrl({ name: appRole, password }), max: 4 });
      appPool.on("error", onError);
      dashPool = new pg.Pool({ connectionString: dbUrl({ name: dashRole, password }), max: 4 });
      dashPool.on("error", onError);
      gwPool = new pg.Pool({ connectionString: dbUrl({ name: gwRole, password }), max: 4 });
      gwPool.on("error", onError);

      const ownerDb = drizzle({ client: ownerPool }) as unknown as Database;
      await ownerDb
        .insert(tenants)
        .values([
          {
            id: TENANT_A,
            githubInstallationId: 101,
            login: "tenant-a",
            accountType: "Organization",
            plan: "pro",
          },
          {
            id: TENANT_B,
            githubInstallationId: 202,
            login: "tenant-b",
            accountType: "Organization",
            plan: "pro",
          },
        ])
        .onConflictDoNothing();

      seedA = await seedTenantData(ownerDb, TENANT_A, "a");
      seedB = await seedTenantData(ownerDb, TENANT_B, "b");
    }, 60_000);

    afterAll(async () => {
      await Promise.all([gwPool?.end(), dashPool?.end(), appPool?.end(), ownerPool?.end()]);
      if (adminPool !== undefined) {
        for (const role of [gwRole, dashRole, appRole, ownerRole]) {
          await adminPool
            .query(`drop owned by ${pg.escapeIdentifier(role)}`)
            .catch(() => undefined);
        }
        await adminPool.end();
      }
      const admin = new pg.Client({ connectionString: adminUrl });
      admin.on("error", onError);
      await admin.connect();
      try {
        await admin.query(`drop database if exists ${database} with (force)`);
        for (const role of [gwRole, dashRole, appRole, ownerRole]) {
          await admin
            .query(`drop role if exists ${pg.escapeIdentifier(role)}`)
            .catch(() => undefined);
        }
      } finally {
        await admin.end();
      }
    });

    it("creates app, dashboard, gateway, and owner roles with NOSUPERUSER and NOBYPASSRLS", async () => {
      const res = await adminPool.query<{
        rolname: string;
        rolsuper: boolean;
        rolcreatedb: boolean;
        rolcreaterole: boolean;
        rolbypassrls: boolean;
      }>(
        `select rolname, rolsuper, rolcreatedb, rolcreaterole, rolbypassrls
       from pg_roles
       where rolname = any($1::text[])
       order by rolname`,
        [[ownerRole, appRole, dashRole, gwRole]],
      );
      expect(res.rows).toHaveLength(4);
      for (const row of res.rows) {
        expect(row.rolsuper, row.rolname).toBe(false);
        expect(row.rolcreatedb, row.rolname).toBe(false);
        expect(row.rolcreaterole, row.rolname).toBe(false);
        expect(row.rolbypassrls, row.rolname).toBe(false);
      }
    });

    it("denies reads, writes, views, and SECURITY DEFINER calls when app.tenant_id is unset", async () => {
      // Both lgtmoose_app and the non-superuser table owner (FORCE RLS) see 0 rows across all 28 tables.
      for (const [label, target] of [
        ["lgtmoose_app", appPool],
        ["owner (FORCE RLS)", ownerPool],
      ] as const) {
        for (const table of TENANT_TABLES) {
          const res = await target.query<{ count: number }>(
            `select count(*)::int as count from ${table}`,
          );
          expect(res.rows[0]?.count, `${label} ${table}`).toBe(0);
        }
        await expectRlsViolation(
          target.query(
            `insert into settings (tenant_id, key, value, updated_by) values ($1, 'k', 'true'::jsonb, 'u')`,
            [TENANT_A],
          ),
          `${label} insert settings`,
        );
        await expectRlsViolation(
          target.query(
            `insert into pull_requests (tenant_id, installation_id, repo, number, author, head_sha, base_sha)
           values ($1, 1, 'x/y', 1, 'a', 'h', 'b')`,
            [TENANT_A],
          ),
          `${label} insert pull_requests`,
        );
      }

      // Both dashboard views return 0 rows with no active tenant, on both lgtmoose_app and lgtmoose_dashboard.
      for (const target of [appPool, dashPool]) {
        const report = await target.query(`select body from ${DASHBOARD_REPORT_VIEW}`);
        expect(report.rows).toEqual([]);
        const plan = await target.query(`select key from ${DASHBOARD_VERIFY_PLAN_VIEW}`);
        expect(plan.rows).toEqual([]);

        // SECURITY DEFINER functions fail closed when app.tenant_id is unset.
        const claim = await target.query<{ at: Date | null }>(
          "select lgtmoose_claim_fix($1, 'erin') as at",
          [seedA.claimableFindingId],
        );
        expect(claim.rows[0]?.at).toBeNull();
        const decline4 = await target.query<{ done: boolean }>(
          "select lgtmoose_decline_finding($1, 'erin', 'reason', false) as done",
          [seedA.findingId],
        );
        expect(decline4.rows[0]?.done).toBe(false);
        const decline3 = await target.query<{ done: boolean }>(
          "select lgtmoose_decline_finding($1, 'erin', 'reason') as done",
          [seedA.findingId],
        );
        expect(decline3.rows[0]?.done).toBe(false);
      }

      // Host-level / directory tables without RLS remain accessible without app.tenant_id.
      const tenantRows = await appPool.query<{ id: string }>(
        "select id from tenants where id = any($1::uuid[]) order by id",
        [[TENANT_A, TENANT_B]],
      );
      expect(tenantRows.rows.map((r) => r.id)).toEqual([TENANT_A, TENANT_B]);
      await appPool.query(
        "insert into local_runners (id, host) values ('r-rls', 'h') on conflict (id) do nothing",
      );
      await appPool.query(
        "insert into local_schedules (name, last_run_at) values ('s-rls', now()) on conflict (name) do nothing",
      );
      expect(
        (await appPool.query("select id from local_runners where id = 'r-rls'")).rows,
      ).toHaveLength(1);
      expect(
        (await appPool.query("select name from local_schedules where name = 's-rls'")).rows,
      ).toHaveLength(1);
      const appDb = drizzle({ client: appPool });
      expect(
        await appDb.select().from(localRunners).where(eq(localRunners.id, "r-rls")),
      ).toHaveLength(1);
      expect(
        await appDb.select().from(localSchedules).where(eq(localSchedules.name, "s-rls")),
      ).toHaveLength(1);
    });

    it("isolates reads, updates, deletes, and cross-tenant inserts across all 28 tables", async () => {
      const appDb = drizzle({ client: appPool }) as unknown as Database;

      await withTenant(appDb, TENANT_A, async (tx) => {
        // 1. SELECT on all 28 tables returns ONLY Tenant A rows.
        for (const table of TENANT_TABLES) {
          const res = (await tx.execute(sql.raw(`select tenant_id from ${table}`))) as unknown as {
            rows: { tenant_id: string }[];
          };
          expect(res.rows.length, `select ${table}`).toBeGreaterThan(0);
          expect(
            res.rows.every((row) => row.tenant_id === TENANT_A),
            `tenant_id filter ${table}`,
          ).toBe(true);
        }

        // 2. UPDATE targeting Tenant B rows affects 0 rows across all 28 tables.
        expect(
          await tx
            .update(pullRequests)
            .set({ author: "hijacked" })
            .where(eq(pullRequests.id, seedB.pullRequestId))
            .returning({ id: pullRequests.id }),
        ).toEqual([]);
        expect(
          await tx
            .update(reviewRuns)
            .set({ status: "failed" })
            .where(eq(reviewRuns.id, seedB.reviewRunId))
            .returning({ id: reviewRuns.id }),
        ).toEqual([]);
        expect(
          await tx
            .update(filesReviewed)
            .set({ path: "hijacked" })
            .where(eq(filesReviewed.id, seedB.fileReviewedId))
            .returning({ id: filesReviewed.id }),
        ).toEqual([]);
        expect(
          await tx
            .update(findings)
            .set({ title: "hijacked" })
            .where(eq(findings.id, seedB.findingId))
            .returning({ id: findings.id }),
        ).toEqual([]);
        expect(
          await tx
            .update(findingEvents)
            .set({ actor: "hijacked" })
            .where(eq(findingEvents.id, seedB.findingEventId))
            .returning({ id: findingEvents.id }),
        ).toEqual([]);
        expect(
          await tx
            .update(pendingReplies)
            .set({ body: "hijacked" })
            .where(eq(pendingReplies.id, seedB.pendingReplyId))
            .returning({ id: pendingReplies.id }),
        ).toEqual([]);
        expect(
          await tx
            .update(namedCheckOverrides)
            .set({ instruction: "hijacked" })
            .where(eq(namedCheckOverrides.id, seedB.namedCheckOverrideId))
            .returning({ id: namedCheckOverrides.id }),
        ).toEqual([]);
        expect(
          await tx
            .update(namedCheckDecisions)
            .set({ instruction: "hijacked" })
            .where(eq(namedCheckDecisions.id, seedB.namedCheckDecisionId))
            .returning({ id: namedCheckDecisions.id }),
        ).toEqual([]);
        expect(
          await tx
            .update(learnings)
            .set({ text: "hijacked" })
            .where(eq(learnings.id, seedB.learningId))
            .returning({ id: learnings.id }),
        ).toEqual([]);
        expect(
          await tx
            .update(learningEvents)
            .set({ actor: "hijacked" })
            .where(eq(learningEvents.id, seedB.learningEventId))
            .returning({ id: learningEvents.id }),
        ).toEqual([]);
        expect(
          await tx
            .update(providerUsage)
            .set({ role: "hijacked" })
            .where(eq(providerUsage.id, seedB.providerUsageId))
            .returning({ id: providerUsage.id }),
        ).toEqual([]);
        expect(
          await tx
            .update(providerCooldowns)
            .set({ reason: "hijacked" })
            .where(
              and(
                eq(providerCooldowns.tenantId, TENANT_B),
                eq(providerCooldowns.providerId, seedB.cooldownId),
              ),
            )
            .returning({ providerId: providerCooldowns.providerId }),
        ).toEqual([]);
        expect(
          await tx
            .update(feedback)
            .set({ actor: "hijacked" })
            .where(eq(feedback.id, seedB.feedbackId))
            .returning({ id: feedback.id }),
        ).toEqual([]);
        expect(
          await tx
            .update(pullRequestDispatches)
            .set({ pausedBy: "hijacked" })
            .where(
              and(
                eq(pullRequestDispatches.tenantId, TENANT_B),
                eq(pullRequestDispatches.repo, seedB.repo),
                eq(pullRequestDispatches.number, seedB.prNumber),
              ),
            )
            .returning({ repo: pullRequestDispatches.repo }),
        ).toEqual([]);
        expect(
          await tx
            .update(dispatchedExecutions)
            .set({ headSha: "hijacked" })
            .where(eq(dispatchedExecutions.executionArn, seedB.dispatchArn))
            .returning({ arn: dispatchedExecutions.executionArn }),
        ).toEqual([]);
        expect(
          await tx
            .update(jobQueue)
            .set({ body: "hijacked" })
            .where(eq(jobQueue.id, seedB.jobQueueId))
            .returning({ id: jobQueue.id }),
        ).toEqual([]);
        expect(
          await tx
            .update(artifacts)
            .set({ etag: "hijacked" })
            .where(and(eq(artifacts.tenantId, TENANT_B), eq(artifacts.key, seedB.artifactKey)))
            .returning({ key: artifacts.key }),
        ).toEqual([]);
        expect(
          await tx
            .update(localExecutions)
            .set({ status: "ABORTED" })
            .where(eq(localExecutions.arn, seedB.executionArn))
            .returning({ arn: localExecutions.arn }),
        ).toEqual([]);
        expect(
          await tx
            .update(dashboardSessions)
            .set({ login: "hijacked" })
            .where(eq(dashboardSessions.tokenHash, seedB.sessionHash))
            .returning({ tokenHash: dashboardSessions.tokenHash }),
        ).toEqual([]);
        expect(
          await tx
            .update(spendLedger)
            .set({ settled: true })
            .where(eq(spendLedger.runId, seedB.spendRunId))
            .returning({ runId: spendLedger.runId }),
        ).toEqual([]);
        expect(
          await tx
            .update(learningBootstraps)
            .set({ error: "hijacked" })
            .where(eq(learningBootstraps.id, seedB.bootstrapId))
            .returning({ id: learningBootstraps.id }),
        ).toEqual([]);
        expect(
          await tx
            .update(learningBootstrapItems)
            .set({ sources: [] })
            .where(eq(learningBootstrapItems.learningId, seedB.learningId))
            .returning({ learningId: learningBootstrapItems.learningId }),
        ).toEqual([]);
        expect(
          await tx
            .update(learningSyncs)
            .set({ commitSha: "hijacked" })
            .where(eq(learningSyncs.id, seedB.learningSyncId))
            .returning({ id: learningSyncs.id }),
        ).toEqual([]);
        expect(
          await tx
            .update(learningSyncChecks)
            .set({ syncEnabled: false })
            .where(
              and(
                eq(learningSyncChecks.tenantId, TENANT_B),
                eq(learningSyncChecks.repo, seedB.repo),
              ),
            )
            .returning({ repo: learningSyncChecks.repo }),
        ).toEqual([]);
        expect(
          await tx
            .update(verifyRuns)
            .set({ status: "failed" })
            .where(eq(verifyRuns.id, seedB.verifyRunId))
            .returning({ id: verifyRuns.id }),
        ).toEqual([]);
        expect(
          await tx
            .update(settings)
            .set({ updatedBy: "hijacked" })
            .where(and(eq(settings.tenantId, TENANT_B), eq(settings.key, seedB.settingKey)))
            .returning({ key: settings.key }),
        ).toEqual([]);
        expect(
          await tx
            .update(settingEvents)
            .set({ changedBy: "hijacked" })
            .where(eq(settingEvents.id, seedB.settingEventId))
            .returning({ id: settingEvents.id }),
        ).toEqual([]);
        expect(
          await tx
            .update(tenantRepositories)
            .set({ private: false })
            .where(
              and(
                eq(tenantRepositories.tenantId, TENANT_B),
                eq(tenantRepositories.repo, seedB.repo),
              ),
            )
            .returning({ repo: tenantRepositories.repo }),
        ).toEqual([]);
        expect(
          await tx
            .update(activeContributors)
            .set({ githubLogin: "hijacked" })
            .where(
              and(
                eq(activeContributors.tenantId, TENANT_B),
                eq(activeContributors.billingPeriod, "2026-12"),
              ),
            )
            .returning({ key: activeContributors.contributorKey }),
        ).toEqual([]);
        expect(
          await tx
            .update(tenantExports)
            .set({ status: "failed" })
            .where(eq(tenantExports.id, seedB.tenantExportId))
            .returning({ id: tenantExports.id }),
        ).toEqual([]);
        expect(
          await tx
            .update(tenantDeletions)
            .set({ status: "cancelled" })
            .where(eq(tenantDeletions.id, seedB.tenantDeletionId))
            .returning({ id: tenantDeletions.id }),
        ).toEqual([]);
        expect(
          await tx
            .update(tenantByoCredentials)
            .set({ status: "disabled" })
            .where(eq(tenantByoCredentials.id, seedB.tenantByoCredentialId))
            .returning({ id: tenantByoCredentials.id }),
        ).toEqual([]);
        expect(
          await tx
            .update(tenantPoolAllowances)
            .set({ maxConcurrentRuns: 99 })
            .where(eq(tenantPoolAllowances.id, seedB.tenantPoolAllowanceId))
            .returning({ id: tenantPoolAllowances.id }),
        ).toEqual([]);
        expect(
          await tx
            .update(tenantPoolSubUsage)
            .set({ unitsUsed: "99.0000" })
            .where(eq(tenantPoolSubUsage.id, seedB.tenantPoolSubUsageId))
            .returning({ id: tenantPoolSubUsage.id }),
        ).toEqual([]);
        expect(
          await tx
            .update(priorityReviewQueue)
            .set({ status: "canceled" })
            .where(eq(priorityReviewQueue.id, seedB.priorityReviewQueueId))
            .returning({ id: priorityReviewQueue.id }),
        ).toEqual([]);

        // 3. DELETE targeting Tenant B rows affects 0 rows across all 28 tables.
        expect(
          await tx
            .delete(pullRequests)
            .where(eq(pullRequests.id, seedB.pullRequestId))
            .returning({ id: pullRequests.id }),
        ).toEqual([]);
        expect(
          await tx
            .delete(reviewRuns)
            .where(eq(reviewRuns.id, seedB.reviewRunId))
            .returning({ id: reviewRuns.id }),
        ).toEqual([]);
        expect(
          await tx
            .delete(filesReviewed)
            .where(eq(filesReviewed.id, seedB.fileReviewedId))
            .returning({ id: filesReviewed.id }),
        ).toEqual([]);
        expect(
          await tx
            .delete(findings)
            .where(eq(findings.id, seedB.findingId))
            .returning({ id: findings.id }),
        ).toEqual([]);
        expect(
          await tx
            .delete(findingEvents)
            .where(eq(findingEvents.id, seedB.findingEventId))
            .returning({ id: findingEvents.id }),
        ).toEqual([]);
        expect(
          await tx
            .delete(pendingReplies)
            .where(eq(pendingReplies.id, seedB.pendingReplyId))
            .returning({ id: pendingReplies.id }),
        ).toEqual([]);
        expect(
          await tx
            .delete(namedCheckOverrides)
            .where(eq(namedCheckOverrides.id, seedB.namedCheckOverrideId))
            .returning({ id: namedCheckOverrides.id }),
        ).toEqual([]);
        expect(
          await tx
            .delete(namedCheckDecisions)
            .where(eq(namedCheckDecisions.id, seedB.namedCheckDecisionId))
            .returning({ id: namedCheckDecisions.id }),
        ).toEqual([]);
        expect(
          await tx
            .delete(learnings)
            .where(eq(learnings.id, seedB.learningId))
            .returning({ id: learnings.id }),
        ).toEqual([]);
        expect(
          await tx
            .delete(learningEvents)
            .where(eq(learningEvents.id, seedB.learningEventId))
            .returning({ id: learningEvents.id }),
        ).toEqual([]);
        expect(
          await tx
            .delete(providerUsage)
            .where(eq(providerUsage.id, seedB.providerUsageId))
            .returning({ id: providerUsage.id }),
        ).toEqual([]);
        expect(
          await tx
            .delete(providerCooldowns)
            .where(
              and(
                eq(providerCooldowns.tenantId, TENANT_B),
                eq(providerCooldowns.providerId, seedB.cooldownId),
              ),
            )
            .returning({ providerId: providerCooldowns.providerId }),
        ).toEqual([]);
        expect(
          await tx
            .delete(feedback)
            .where(eq(feedback.id, seedB.feedbackId))
            .returning({ id: feedback.id }),
        ).toEqual([]);
        expect(
          await tx
            .delete(pullRequestDispatches)
            .where(
              and(
                eq(pullRequestDispatches.tenantId, TENANT_B),
                eq(pullRequestDispatches.repo, seedB.repo),
                eq(pullRequestDispatches.number, seedB.prNumber),
              ),
            )
            .returning({ repo: pullRequestDispatches.repo }),
        ).toEqual([]);
        expect(
          await tx
            .delete(dispatchedExecutions)
            .where(eq(dispatchedExecutions.executionArn, seedB.dispatchArn))
            .returning({ arn: dispatchedExecutions.executionArn }),
        ).toEqual([]);
        expect(
          await tx
            .delete(jobQueue)
            .where(eq(jobQueue.id, seedB.jobQueueId))
            .returning({ id: jobQueue.id }),
        ).toEqual([]);
        expect(
          await tx
            .delete(artifacts)
            .where(and(eq(artifacts.tenantId, TENANT_B), eq(artifacts.key, seedB.artifactKey)))
            .returning({ key: artifacts.key }),
        ).toEqual([]);
        expect(
          await tx
            .delete(localExecutions)
            .where(eq(localExecutions.arn, seedB.executionArn))
            .returning({ arn: localExecutions.arn }),
        ).toEqual([]);
        expect(
          await tx
            .delete(dashboardSessions)
            .where(eq(dashboardSessions.tokenHash, seedB.sessionHash))
            .returning({ tokenHash: dashboardSessions.tokenHash }),
        ).toEqual([]);
        expect(
          await tx
            .delete(spendLedger)
            .where(eq(spendLedger.runId, seedB.spendRunId))
            .returning({ runId: spendLedger.runId }),
        ).toEqual([]);
        expect(
          await tx
            .delete(learningBootstraps)
            .where(eq(learningBootstraps.id, seedB.bootstrapId))
            .returning({ id: learningBootstraps.id }),
        ).toEqual([]);
        expect(
          await tx
            .delete(learningBootstrapItems)
            .where(eq(learningBootstrapItems.learningId, seedB.learningId))
            .returning({ learningId: learningBootstrapItems.learningId }),
        ).toEqual([]);
        expect(
          await tx
            .delete(learningSyncs)
            .where(eq(learningSyncs.id, seedB.learningSyncId))
            .returning({ id: learningSyncs.id }),
        ).toEqual([]);
        expect(
          await tx
            .delete(learningSyncChecks)
            .where(
              and(
                eq(learningSyncChecks.tenantId, TENANT_B),
                eq(learningSyncChecks.repo, seedB.repo),
              ),
            )
            .returning({ repo: learningSyncChecks.repo }),
        ).toEqual([]);
        expect(
          await tx
            .delete(verifyRuns)
            .where(eq(verifyRuns.id, seedB.verifyRunId))
            .returning({ id: verifyRuns.id }),
        ).toEqual([]);
        expect(
          await tx
            .delete(settings)
            .where(and(eq(settings.tenantId, TENANT_B), eq(settings.key, seedB.settingKey)))
            .returning({ key: settings.key }),
        ).toEqual([]);
        expect(
          await tx
            .delete(settingEvents)
            .where(eq(settingEvents.id, seedB.settingEventId))
            .returning({ id: settingEvents.id }),
        ).toEqual([]);
        expect(
          await tx
            .delete(tenantRepositories)
            .where(
              and(
                eq(tenantRepositories.tenantId, TENANT_B),
                eq(tenantRepositories.repo, seedB.repo),
              ),
            )
            .returning({ repo: tenantRepositories.repo }),
        ).toEqual([]);
        expect(
          await tx
            .delete(activeContributors)
            .where(
              and(
                eq(activeContributors.tenantId, TENANT_B),
                eq(activeContributors.billingPeriod, "2026-12"),
              ),
            )
            .returning({ key: activeContributors.contributorKey }),
        ).toEqual([]);
        expect(
          await tx
            .delete(tenantExports)
            .where(eq(tenantExports.id, seedB.tenantExportId))
            .returning({ id: tenantExports.id }),
        ).toEqual([]);
        expect(
          await tx
            .delete(tenantDeletions)
            .where(eq(tenantDeletions.id, seedB.tenantDeletionId))
            .returning({ id: tenantDeletions.id }),
        ).toEqual([]);
        expect(
          await tx
            .delete(tenantByoCredentials)
            .where(eq(tenantByoCredentials.id, seedB.tenantByoCredentialId))
            .returning({ id: tenantByoCredentials.id }),
        ).toEqual([]);
        expect(
          await tx
            .delete(tenantPoolAllowances)
            .where(eq(tenantPoolAllowances.id, seedB.tenantPoolAllowanceId))
            .returning({ id: tenantPoolAllowances.id }),
        ).toEqual([]);
        expect(
          await tx
            .delete(tenantPoolSubUsage)
            .where(eq(tenantPoolSubUsage.id, seedB.tenantPoolSubUsageId))
            .returning({ id: tenantPoolSubUsage.id }),
        ).toEqual([]);
        expect(
          await tx
            .delete(priorityReviewQueue)
            .where(eq(priorityReviewQueue.id, seedB.priorityReviewQueueId))
            .returning({ id: priorityReviewQueue.id }),
        ).toEqual([]);

        // 4. Cross-tenant INSERT (tenantId: TENANT_B inside TENANT_A tx) is rejected across all 28 tables.
        const crossInserts: [string, () => Promise<unknown>][] = [
          [
            "pull_requests",
            () =>
              tx.insert(pullRequests).values({
                tenantId: TENANT_B,
                installationId: 99,
                repo: "evil/repo",
                number: 99,
                author: "evil",
                headSha: "h",
                baseSha: "b",
              }),
          ],
          [
            "review_runs",
            () =>
              tx.insert(reviewRuns).values({
                tenantId: TENANT_B,
                pullRequestId: seedA.pullRequestId,
                headSha: "h",
                kind: "first",
              }),
          ],
          [
            "files_reviewed",
            () =>
              tx.insert(filesReviewed).values({
                tenantId: TENANT_B,
                runId: seedA.reviewRunId,
                path: "evil.ts",
                blobSha: "h",
                depth: "full",
              }),
          ],
          [
            "findings",
            () =>
              tx.insert(findings).values({
                tenantId: TENANT_B,
                pullRequestId: seedA.pullRequestId,
                fingerprint: "evil-fp",
                ruleCategory: "authz",
                severity: "blocking",
                title: "t",
                body: "b",
                raisedAtSha: "h",
              }),
          ],
          [
            "finding_events",
            () =>
              tx.insert(findingEvents).values({
                tenantId: TENANT_B,
                findingId: seedA.findingId,
                type: "raised",
                actor: "evil",
              }),
          ],
          [
            "pending_replies",
            () =>
              tx.insert(pendingReplies).values({
                tenantId: TENANT_B,
                pullRequestId: seedA.pullRequestId,
                findingId: seedA.findingId,
                githubCommentId: 99999,
                author: "evil",
                body: "x",
              }),
          ],
          [
            "named_check_overrides",
            () =>
              tx.insert(namedCheckOverrides).values({
                tenantId: TENANT_B,
                repo: "evil/repo",
                prNumber: 99,
                name: "c",
                instruction: "i",
                mode: "error",
                login: "evil",
              }),
          ],
          [
            "named_check_decisions",
            () =>
              tx.insert(namedCheckDecisions).values({
                tenantId: TENANT_B,
                repo: "evil/repo",
                prNumber: 99,
                headSha: "h",
                base: "main",
                name: "c",
                instruction: "i",
                mode: "error",
                result: "pass",
                overridden: false,
              }),
          ],
          [
            "learnings",
            () =>
              tx.insert(learnings).values({
                tenantId: TENANT_B,
                org: "evil",
                kind: "convention",
                text: "x",
                author: "evil",
                authorPermission: "write",
              }),
          ],
          [
            "learning_events",
            () =>
              tx.insert(learningEvents).values({
                tenantId: TENANT_B,
                learningId: seedA.learningId,
                type: "proposed",
                actor: "evil",
                actorPermission: "write",
              }),
          ],
          [
            "provider_usage",
            () =>
              tx.insert(providerUsage).values({
                tenantId: TENANT_B,
                runId: seedA.reviewRunId,
                providerId: "claude",
                role: "reviewer",
              }),
          ],
          [
            "provider_cooldowns",
            () =>
              tx.insert(providerCooldowns).values({
                tenantId: TENANT_B,
                providerId: "evil-provider",
                until: new Date("2030-01-01T00:00:00Z"),
                reason: "rate_limit",
              }),
          ],
          [
            "feedback",
            () =>
              tx.insert(feedback).values({
                tenantId: TENANT_B,
                findingId: seedA.findingId,
                reaction: "+1",
                actor: "evil",
              }),
          ],
          [
            "pull_request_dispatches",
            () =>
              tx.insert(pullRequestDispatches).values({
                tenantId: TENANT_B,
                repo: "evil/repo",
                number: 99,
                lastEventAt: new Date(),
              }),
          ],
          [
            "dispatched_executions",
            () =>
              tx.insert(dispatchedExecutions).values({
                executionArn: "arn:evil",
                tenantId: TENANT_B,
                repo: "evil/repo",
                number: 99,
                headSha: "h",
                eventAt: new Date(),
              }),
          ],
          [
            "job_queue",
            () =>
              tx.insert(jobQueue).values({
                tenantId: TENANT_B,
                queue: "jobs",
                groupId: "g",
                dedupeId: "evil-d",
                body: "{}",
              }),
          ],
          [
            "artifacts",
            () =>
              tx.insert(artifacts).values({
                tenantId: TENANT_B,
                key: "evil/key",
                body: Buffer.from("x"),
                etag: '"e"',
              }),
          ],
          [
            "local_executions",
            () =>
              tx.insert(localExecutions).values({
                arn: "local:execution:evil",
                tenantId: TENANT_B,
                name: "evil-exec",
                input: {},
                status: "RUNNING",
              }),
          ],
          [
            "dashboard_sessions",
            () =>
              tx.insert(dashboardSessions).values({
                tokenHash: "evil-hash",
                tenantId: TENANT_B,
                login: "evil",
                orgs: ["evil"],
                repos: ["evil/repo"],
                expiresAt: new Date("2030-01-01T00:00:00Z"),
              }),
          ],
          [
            "spend_ledger",
            () =>
              tx.insert(spendLedger).values({
                runId: "cccccccc-0000-4000-8000-000000000003",
                tenantId: TENANT_B,
                repo: "evil/repo",
                prNumber: 99,
                month: "2026-12",
                day: "2026-12-11",
                costUsd: "1.0000",
                batches: 1,
              }),
          ],
          [
            "learning_bootstraps",
            () =>
              tx.insert(learningBootstraps).values({
                tenantId: TENANT_B,
                repo: "evil/repo",
                requestedBy: "evil",
                maxPrs: 10,
                maxCostUsd: "5.0000",
              }),
          ],
          [
            "learning_bootstrap_items",
            () =>
              tx.insert(learningBootstrapItems).values({
                tenantId: TENANT_B,
                learningId: seedA.learningId,
                bootstrapId: seedA.bootstrapId,
                sources: [],
              }),
          ],
          [
            "learning_syncs",
            () =>
              tx.insert(learningSyncs).values({
                tenantId: TENANT_B,
                repo: "evil/repo",
                prNumber: 99,
                commitSha: "h",
                contentSha256: "h",
                learningIds: [],
              }),
          ],
          [
            "learning_sync_checks",
            () =>
              tx.insert(learningSyncChecks).values({
                tenantId: TENANT_B,
                repo: "evil/repo",
                checkedAt: new Date(),
                syncEnabled: true,
              }),
          ],
          [
            "verify_environment_events",
            () =>
              tx.insert(verifyEnvironmentEvents).values({
                tenantId: TENANT_B,
                login: "evil",
                source: "session",
                repo: "evil/repo",
                environment: "staging",
                action: "set",
                names: ["EVIL"],
              }),
          ],
          [
            "verify_runs",
            () =>
              tx.insert(verifyRuns).values({
                tenantId: TENANT_B,
                repo: "evil/repo",
                prNumber: 99,
                headSha: "h",
                baseRef: "main",
                configSha: "h",
                requestedBy: "evil",
                requestKey: "evil-req",
                environment: "staging",
                setup: {},
                blocking: false,
                status: "queued",
              }),
          ],
          [
            "settings",
            () =>
              tx.insert(settings).values({
                tenantId: TENANT_B,
                key: "evil.key",
                value: true,
                updatedBy: "evil",
              }),
          ],
          [
            "setting_events",
            () =>
              tx.insert(settingEvents).values({
                tenantId: TENANT_B,
                key: "evil.key",
                oldValue: null,
                newValue: true,
                changedBy: "evil",
                source: "session",
              }),
          ],
          [
            "tenant_repositories",
            () =>
              tx.insert(tenantRepositories).values({
                tenantId: TENANT_B,
                repo: "evil/repo",
                githubRepoId: 9999,
                private: true,
              }),
          ],
          [
            "active_contributors",
            () =>
              tx.insert(activeContributors).values({
                tenantId: TENANT_B,
                billingPeriod: "2026-12",
                contributorKey: "id:999",
                githubLogin: "evil",
                githubUserId: 999,
                lastRepo: "evil/repo",
                sourceKind: "pr_opened",
              }),
          ],
          [
            "tenant_exports",
            () =>
              tx.insert(tenantExports).values({
                tenantId: TENANT_B,
                kind: "tenant_data",
                status: "pending",
                requestedBy: "evil",
              }),
          ],
          [
            "tenant_deletions",
            () =>
              tx.insert(tenantDeletions).values({
                tenantId: TENANT_B,
                status: "pending_confirmation",
                requestedBy: "evil",
                confirmationWindowEndsAt: new Date("2026-12-20T00:00:00Z"),
              }),
          ],
          [
            "tenant_byo_credentials",
            () =>
              tx.insert(tenantByoCredentials).values({
                tenantId: TENANT_B,
                kind: "anthropic_api_key",
                secretName: `lgtmoose/tenant/${TENANT_B}/byo/evil`,
                fingerprint: "sk-ant-...evil",
              }),
          ],
          [
            "tenant_pool_allowances",
            () =>
              tx.insert(tenantPoolAllowances).values({
                tenantId: TENANT_B,
                billingPeriod: "2026-12",
                monthlyUnitsLimit: "500.0000",
                burstBucketCapacity: "100.0000",
                burstBucketAvailable: "100.0000",
                burstDay: "2026-12-11",
              }),
          ],
          [
            "tenant_pool_sub_usage",
            () =>
              tx.insert(tenantPoolSubUsage).values({
                tenantId: TENANT_B,
                usageDay: "2026-12-11",
                scopeKind: "repo",
                scopeKey: "evil/repo",
                unitsUsed: "1.0000",
              }),
          ],
          [
            "priority_review_queue",
            () =>
              tx.insert(priorityReviewQueue).values({
                tenantId: TENANT_B,
                lane: 2,
                installationId: 99,
                repo: "evil/repo",
                prNumber: 99,
                headSha: "h",
                actor: "evil",
                deliveryId: "del-evil",
                jobPayload: {},
              }),
          ],
          [
            "tenant_ticket_credentials",
            () =>
              tx.insert(tenantTicketCredentials).values({
                tenantId: TENANT_B,
                provider: "linear",
                secretArn: `arn:aws:secretsmanager:us-east-1:123:secret:lgtmoose/cloud/tenants/${TENANT_B}/tickets/linear`,
                keyLast4: "evil",
              }),
          ],
          [
            "tenant_members",
            () =>
              tx.insert(tenantMembers).values({
                tenantId: TENANT_B,
                githubUserId: 99999,
                login: "evil",
                githubRole: "member",
                dashboardRole: "member",
              }),
          ],
        ];

        expect(crossInserts).toHaveLength(38);
        for (const [table, insertOp] of crossInserts) {
          // Use a savepoint per statement so an expected RLS error doesn't abort the outer transaction.
          await tx.execute(sql`savepoint rls_insert_check`);
          await expectRlsViolation(insertOp(), `cross-tenant insert ${table}`);
          await tx.execute(sql`rollback to savepoint rls_insert_check`);
        }
      });

      // Verify Tenant B's seeded rows remain completely untouched across all 28 tables.
      await withTenant(appDb, TENANT_B, async (tx) => {
        for (const table of TENANT_TABLES) {
          const res = (await tx.execute(sql.raw(`select tenant_id from ${table}`))) as unknown as {
            rows: { tenant_id: string }[];
          };
          expect(res.rows.length, `intact ${table}`).toBeGreaterThan(0);
          expect(res.rows.every((row) => row.tenant_id === TENANT_B)).toBe(true);
        }
      });
    });

    it("isolates SECURITY DEFINER finding functions, dashboard views, and gateway queue across tenants", async () => {
      const dashDb = drizzle({ client: dashPool }) as unknown as Database;
      const gwDb = drizzle({ client: gwPool }) as unknown as Database;

      // Inside Tenant A context, lgtmoose_dashboard cannot read Tenant B views or mutate Tenant B findings.
      await withTenant(dashDb, TENANT_A, async (tx) => {
        const report = (await tx.execute(
          sql.raw(`select body from ${DASHBOARD_REPORT_VIEW}`),
        )) as unknown as { rows: { body: Buffer }[] };
        expect(report.rows).toHaveLength(1);
        expect(JSON.parse(report.rows[0]?.body.toString("utf8") ?? "{}")).toEqual({ tenant: "a" });

        const plan = (await tx.execute(
          sql.raw(`select key, body from ${DASHBOARD_VERIFY_PLAN_VIEW}`),
        )) as unknown as { rows: { key: string; body: Buffer }[] };
        expect(plan.rows).toHaveLength(1);
        expect(plan.rows[0]?.body.toString("utf8")).toBe("plan-a");

        // Cross-tenant calls targeting Tenant B's findings fail closed.
        const claimB = (await tx.execute(
          sql`select lgtmoose_claim_fix(${seedB.claimableFindingId}::uuid, 'erin') as at`,
        )) as unknown as { rows: { at: Date | null }[] };
        expect(claimB.rows[0]?.at).toBeNull();

        const declineB4 = (await tx.execute(
          sql`select lgtmoose_decline_finding(${seedB.findingId}::uuid, 'erin', 'x', false) as done`,
        )) as unknown as { rows: { done: boolean }[] };
        expect(declineB4.rows[0]?.done).toBe(false);

        const declineB3 = (await tx.execute(
          sql`select lgtmoose_decline_finding(${seedB.findingId}::uuid, 'erin', 'x') as done`,
        )) as unknown as { rows: { done: boolean }[] };
        expect(declineB3.rows[0]?.done).toBe(false);

        // Same-tenant calls targeting Tenant A's own findings succeed and stamp tenant_id = TENANT_A.
        const claimA = (await tx.execute(
          sql`select lgtmoose_claim_fix(${seedA.claimableFindingId}::uuid, 'erin') as at`,
        )) as unknown as { rows: { at: Date | string | null }[] };
        expect(claimA.rows[0]?.at).toBeTruthy();
        expect(Number.isNaN(new Date(claimA.rows[0]?.at ?? "").getTime())).toBe(false);

        const declineA = (await tx.execute(
          sql`select lgtmoose_decline_finding(${seedA.findingId}::uuid, 'erin', 'intended', false) as done`,
        )) as unknown as { rows: { done: boolean }[] };
        expect(declineA.rows[0]?.done).toBe(true);
      });

      // Verify Tenant B's finding was never touched and Tenant A's events have tenant_id = TENANT_A.
      const ownerDb = drizzle({ client: ownerPool }) as unknown as Database;
      await withTenant(ownerDb, TENANT_B, async (tx) => {
        const [rowB] = await tx
          .select({ status: findings.status, fixClaimedBy: findings.fixClaimedBy })
          .from(findings)
          .where(eq(findings.id, seedB.findingId));
        expect(rowB).toEqual({ status: "open", fixClaimedBy: null });
        const [claimableB] = await tx
          .select({ fixClaimedBy: findings.fixClaimedBy })
          .from(findings)
          .where(eq(findings.id, seedB.claimableFindingId));
        expect(claimableB).toEqual({ fixClaimedBy: null });
      });
      await withTenant(ownerDb, TENANT_A, async (tx) => {
        const events = await tx
          .select({ tenantId: findingEvents.tenantId, type: findingEvents.type })
          .from(findingEvents)
          .where(eq(findingEvents.findingId, seedA.findingId));
        expect(events.map((e) => e.type)).toContain("declined");
        expect(events.every((e) => e.tenantId === TENANT_A)).toBe(true);
      });

      // Gateway role can queue jobs for its active tenant under RLS and cannot bypass tenant isolation.
      const gwQueueA = new PostgresQueue(gwDb, "jobs", TENANT_A);
      expect(await gwQueueA.send({ groupId: "g-gw", dedupeId: "gw-1", body: "{}" })).toBe(true);
      await withTenant(gwDb, TENANT_A, async (tx) => {
        await expectRlsViolation(
          tx.insert(jobQueue).values({
            tenantId: TENANT_B,
            queue: "jobs",
            groupId: "g-gw",
            dedupeId: "gw-cross",
            body: "{}",
          }),
          "gateway cross-tenant insert",
        );
      });
    });

    it("resets app.tenant_id on pooled lgtmoose_app connections after commit and rollback", async () => {
      const singlePool = new pg.Pool({
        connectionString: dbUrl({ name: appRole, password }),
        max: 1,
      });
      singlePool.on("error", onError);
      try {
        const singleDb = drizzle({ client: singlePool }) as unknown as Database;
        const readState = async (executor: { execute: typeof singleDb.execute }) => {
          const res = (await executor.execute(
            sql`select pg_backend_pid() as pid, current_setting(${TENANT_SETTING}, true) as setting`,
          )) as unknown as { rows: { pid: number; setting: string | null }[] };
          const prs = (await executor.execute(
            sql`select count(*)::int as count from pull_requests`,
          )) as unknown as { rows: { count: number }[] };
          return {
            pid: res.rows[0]?.pid,
            setting: res.rows[0]?.setting ?? null,
            prCount: prs.rows[0]?.count ?? -1,
          };
        };

        const initial = await readState(singleDb);
        expect(initial.setting === null || initial.setting === "").toBe(true);
        expect(initial.prCount).toBe(0);

        const insideA = await withTenant(singleDb, TENANT_A, async (tx) => readState(tx));
        expect(insideA.pid).toBe(initial.pid);
        expect(insideA.setting).toBe(TENANT_A);
        expect(insideA.prCount).toBe(1);

        const afterCommit = await readState(singleDb);
        expect(afterCommit.pid).toBe(initial.pid);
        expect(afterCommit.setting === null || afterCommit.setting === "").toBe(true);
        expect(afterCommit.prCount).toBe(0);

        await expect(
          withTenant(singleDb, TENANT_B, async (tx) => {
            const insideB = await readState(tx);
            expect(insideB.pid).toBe(initial.pid);
            expect(insideB.setting).toBe(TENANT_B);
            expect(insideB.prCount).toBe(1);
            throw new Error("force rollback");
          }),
        ).rejects.toThrow("force rollback");

        const afterRollback = await readState(singleDb);
        expect(afterRollback.pid).toBe(initial.pid);
        expect(afterRollback.setting === null || afterRollback.setting === "").toBe(true);
        expect(afterRollback.prCount).toBe(0);
      } finally {
        await singlePool.end();
      }
    });

    it("reads the other tenants' month as one total, as the app's login and the owner (NIC-2435)", async () => {
      const now = new Date("2031-05-10T00:00:00Z");
      const spent = { costUsd: 4, batches: 1 };
      const target = { repo: "acme/web", prNumber: 1 };
      for (const pool of [appPool, ownerPool]) {
        const db = drizzle({ client: pool }) as unknown as Database;
        const before = await postgresSpend(db, TENANT_A).otherTenantsMonthUsd(now);
        const runId = randomUUID();
        await postgresSpend(db, TENANT_B).reserve(runId, target, now, () => spent);
        expect(await postgresSpend(db, TENANT_A).otherTenantsMonthUsd(now)).toBe(before + 4);
        // Less what ran on the other's own key, once it settles (NIC-2447).
        await postgresSpend(db, TENANT_B).settle(runId, 4, undefined, 3);
        expect(await postgresSpend(db, TENANT_A).otherTenantsMonthUsd(now)).toBe(before + 1);
        expect((await postgresSpend(db, TENANT_A).snapshot(target, now)).monthUsd).toBe(0);
      }
    });

    it("leaves one row when two deliveries move a renamed repository at once (NIC-2501)", async () => {
      const appDb = drizzle({ client: appPool }) as unknown as Database;
      const githubInstallationId = 55667701;
      const listed = new Date("2026-12-20T10:00:00Z");
      const tenant = await upsertTenantFromInstallation(
        appDb,
        {
          githubInstallationId,
          login: "Renamed-Org",
          accountType: "Organization",
          repositories: [{ id: 71, fullName: "Renamed-Org/API" }],
        },
        () => listed,
      );
      for (let round = 1; round <= 10; round += 1) {
        const eventAt = new Date(listed.getTime() + round * 60_000);
        const repo = `renamed-org/api-${round}`;
        const decisions = await Promise.all(
          Array.from({ length: 4 }, () =>
            resolveTenantForInstallation(appDb, {
              githubInstallationId,
              repo,
              githubRepoId: 71,
              eventAt,
            }),
          ),
        );
        expect(decisions.map(({ allowed }) => allowed)).toEqual([true, true, true, true]);
        expect((await listTenantRepositories(appDb, tenant.id)).map((row) => row.repo)).toEqual([
          repo,
        ]);
      }
    });

    it("provisions tenants and syncs tenant_repositories under lgtmoose_app FORCE RLS (NIC-1548)", async () => {
      const appDb = drizzle({ client: appPool }) as unknown as Database;

      const provisioned = await upsertTenantFromInstallation(appDb, {
        githubInstallationId: 55667788,
        githubAccountId: 9911,
        login: "Provisioned-Org",
        accountType: "Organization",
        repositories: [
          { id: 1, fullName: "Provisioned-Org/API", private: true },
          { id: 2, fullName: "Provisioned-Org/Web", private: false },
        ],
      });
      expect(provisioned.status).toBe("trial");
      expect((await listTenantRepositories(appDb, provisioned.id)).map((r) => r.repo)).toEqual([
        "provisioned-org/api",
        "provisioned-org/web",
      ]);

      // Tenant A cannot read the newly provisioned tenant's repositories.
      await withTenant(appDb, TENANT_A, async (tx) => {
        const leaked = await tx
          .select()
          .from(tenantRepositories)
          .where(eq(tenantRepositories.tenantId, provisioned.id));
        expect(leaked).toEqual([]);
      });

      const synced = await syncInstallationRepositories(appDb, {
        githubInstallationId: 55667788,
        added: [{ id: 3, fullName: "Provisioned-Org/CLI", private: false }],
        removed: [{ id: 1, fullName: "PROVISIONED-ORG/API" }],
      });
      expect(synced).toMatchObject({ added: 1, removed: 1 });
      expect((await listTenantRepositories(appDb, provisioned.id)).map((r) => r.repo)).toEqual([
        "provisioned-org/cli",
        "provisioned-org/web",
      ]);

      expect(
        (
          await updateTenantLifecycleStatus(appDb, {
            githubInstallationId: 55667788,
            action: "suspend",
          })
        )?.status,
      ).toBe("suspended");
      expect(
        (
          await updateTenantLifecycleStatus(appDb, {
            githubInstallationId: 55667788,
            action: "unsuspend",
          })
        )?.status,
      ).toBe("trial");
      expect(
        (
          await updateTenantLifecycleStatus(appDb, {
            githubInstallationId: 55667788,
            action: "deleted",
          })
        )?.status,
      ).toBe("deleted");
      expect(
        (
          await updateTenantLifecycleStatus(appDb, {
            githubInstallationId: 55667788,
            action: "unsuspend",
          })
        )?.status,
      ).toBe("deleted");
    });
  },
);
