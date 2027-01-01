import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { log } from "./log.js";
import { BedrockRuntimeClient, InvokeModelCommand } from "@aws-sdk/client-bedrock-runtime";
import { KMSClient } from "@aws-sdk/client-kms";
import { S3Client } from "@aws-sdk/client-s3";
import { GetSecretValueCommand, SecretsManagerClient } from "@aws-sdk/client-secrets-manager";
import { GetParameterCommand, SSMClient } from "@aws-sdk/client-ssm";
import { STSClient } from "@aws-sdk/client-sts";
import { awsAuthorCredentials } from "./author-credentials.js";
import { SendTaskFailureCommand, SendTaskSuccessCommand, SFNClient } from "@aws-sdk/client-sfn";
import {
  PROTECTED_CATEGORIES,
  SEVERITIES,
  readBlocker,
  severityRank,
  type FindingBlocker,
  type RecheckReason,
  type FindingPlace,
  type ReviewEvent,
} from "@lgtmoose/core";
import {
  DEFAULT_TENANT_ID,
  assertTenantId,
  filesReviewed,
  findingEvents,
  findings,
  headLeftByQueue,
  DbCooldownStore,
  batchUsageRows,
  dispatchedExecutions,
  getTenantBudgetConfig,
  replaceBatchUsage,
  postgresSpend,
  pullRequestDispatches,
  pullRequests,
  tenantRepositories,
  readSettingOverrides,
  recordActiveContributors,
  resolvePoolAllowanceConfig,
  reviewRuns,
  settleExecutionPoolReservationInTx,
  settleRunPoolReservationDetailed,
  settleRunPoolReservationInTx,
  tenants,
  tenantUsageRollups,
  withTenant,
  type Database,
} from "@lgtmoose/db";
import { onDroppedConnection } from "@lgtmoose/db/errors";
import {
  budgetsSchema,
  isCloudModeEnv,
  type FullBeforeApproval,
  type RuntimeConfig,
} from "@lgtmoose/config";
import { cloneAtSha, githubCloneUrl } from "@lgtmoose/git";
import { githubPullReader } from "@lgtmoose/pipeline";
import { graphQlThreadReader, resolveReviewThread } from "./threads.js";
import {
  GitHubClient,
  GitHubLabelClient,
  GitHubPoster,
  ShadowPoster,
  installationTokenProvider,
  pullReviewComments,
  appJwt,
  repoPath,
} from "@lgtmoose/poster";
import {
  and,
  asc,
  count,
  desc,
  eq,
  getTableColumns,
  gt,
  inArray,
  isNotNull,
  isNull,
  max,
  ne,
  or,
  sql,
} from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import { alias } from "drizzle-orm/pg-core";
import pg from "pg";
import { z } from "zod";
import { drizzleLearningStore, proposeLearning } from "@lgtmoose/learnings";
import { drizzleReplyStore } from "./replies-aws.js";
import { linkFindingComments, unlinkedFindings } from "./relink-aws.js";
import { fullReviewsTried } from "./full-review-tried.js";
import { carriedSchema, underName } from "./job.js";
import { BOOTSTRAP_DEFAULTS } from "./bootstrap.js";
import { githubBootstrap } from "./bootstrap-github.js";
import { drizzleBootstrapStore } from "./bootstrap-store.js";
import { databaseTls } from "./database.js";
import { decisionStaleAt } from "./decision-stale.js";
import { SKIPPED_UNREAD, skippedUnreadAt } from "./skipped-unread.js";
import { LEAVES_CHECK } from "./reviewed-base.js";
import { retiredSinceFullReview, unpostedShadow } from "./shadow-findings.js";
import type { ControlEnv, EmbeddingsSettings, TicketSettings } from "./env.js";
import { ticketSourceFor } from "./tickets.js";
import { readTenantTicketSecret, resolveRunTicketSettings } from "./ticket-credentials.js";
import { embedderFor, learningsRetriever } from "./learnings.js";
import { buildOverageMeterEvent, emfOverageMeterReporter } from "./overage-meter.js";
import type {
  ControlDeps,
  FileRecord,
  FindingStore,
  RunRecord,
  RunStore,
  TaskTokens,
} from "./ports.js";
import { budgetsWithOverrides, type ResolvedBudgets } from "./spend.js";
import { collaboratorPermission, latestBranchActivity, orgRole } from "./github-access.js";
import { outcomeLearner } from "./outcome-learning-aws.js";
import { assumeTenantRole, s3ArtifactStore } from "./s3-store.js";
import { drizzleChecksWaits } from "./dispatch-aws.js";
import { drizzleNamedCheckStore } from "./named-checks-aws.js";
import { recordFirst } from "./pull-record.js";
import { drizzleVerifyFindingStore, drizzleVerifyRunStore } from "./verify-runs-aws.js";
import { awsVerifyVariableSources, secretsManagerLoginNames } from "./verify-plan.js";

export { s3ArtifactStore };

/** Longest a GitHub request may take: well under the post step's 5-minute heartbeat timeout. */
export const GITHUB_TIMEOUT_MS = 60_000;

export function sfnTaskTokens(client: SFNClient): TaskTokens {
  return {
    async succeed(token, output) {
      await client.send(
        new SendTaskSuccessCommand({ taskToken: token, output: JSON.stringify(output) }),
      );
    },
    async fail(token, error, cause) {
      await client.send(new SendTaskFailureCommand({ taskToken: token, error, cause }));
    },
  };
}

async function readSecret(client: SecretsManagerClient, secretId: string): Promise<unknown> {
  const { SecretString } = await client.send(new GetSecretValueCommand({ SecretId: secretId }));
  if (!SecretString) throw new Error(`Secret ${secretId} has no string value.`);
  try {
    return JSON.parse(SecretString) as unknown;
  } catch {
    // The value is a credential: never echo it.
    throw new Error(`Secret ${secretId} isn't JSON.`);
  }
}

const appSecretSchema = z.object({
  appId: z.coerce.number().int().positive(),
  privateKey: z.string().min(1),
});

const databaseSecretSchema = z.object({
  host: z.string().min(1),
  port: z.coerce.number().int().positive(),
  username: z.string().min(1),
  password: z.string().min(1),
});

function parseSecret<T>(schema: z.ZodType<T>, value: unknown, what: string): T {
  const parsed = schema.safeParse(value);
  // Only the field paths: the issues could quote the values.
  if (!parsed.success) {
    const fields = parsed.error.issues.map((issue) => issue.path.join(".")).join(", ");
    throw new Error(`The ${what} secret is missing fields or has the wrong types: ${fields}.`);
  }
  return parsed.data;
}

/** Any drizzle Postgres database: node-postgres in the task, PGlite in tests. */
type Db = PgDatabase<PgQueryResultHKT>;

const REVIEW_EVENTS: readonly ReviewEvent[] = ["APPROVE", "COMMENT", "REQUEST_CHANGES"];

/** `review_runs` again, for the run a query compares the others with. */
const self = alias(reviewRuns, "self");
/** A run's place among its PR's runs: its event time, else when its row was made. */
const orderOf = (runs: typeof reviewRuns | typeof self) =>
  sql<Date>`coalesce(${runs.eventAt}, ${runs.createdAt})`;
const runOrder = orderOf(reviewRuns);

async function newerRunPosted(
  db: Pick<Db, "select">,
  run: { runId: string; pullRequestId: string },
  tenantId: string,
): Promise<boolean> {
  // Another run that wrote PR-level state: it succeeded, or it was covered and wrote the PR's
  // outputs. A covered run that wrote nothing doesn't count: it never stands in for the run
  // that posted.
  const [newer] = await db
    .select({ id: reviewRuns.id })
    .from(reviewRuns)
    .where(
      and(
        eq(reviewRuns.tenantId, tenantId),
        eq(reviewRuns.pullRequestId, run.pullRequestId),
        ne(reviewRuns.id, run.runId),
        eq(reviewRuns.wrotePr, true),
        // Against the run's own row, at Postgres's precision: its order read back into a Date
        // (or a driver's string) can be coarser than the column.
        gt(
          runOrder,
          sql`(${db
            .select({ order: orderOf(self) })
            .from(self)
            .where(and(eq(self.tenantId, tenantId), eq(self.id, run.runId)))})`,
        ),
      ),
    )
    .limit(1);
  return newer !== undefined;
}

/**
 * Records a posted run's outputs on its PR, unless a newer run of the PR has posted. The PR's
 * row is locked first, so two runs finishing at once take turns, and the newer-run check sees
 * the other's committed status (each statement reads afresh under READ COMMITTED).
 */
async function recordOnPr(
  tx: Pick<Db, "select" | "update">,
  run: { runId: string; pullRequestId: string },
  pr: {
    headSha: string;
    /** The PR's label; undefined leaves the recorded one as it is. */
    statusLabel: string | undefined;
    summaryCommentId: number | undefined;
    /** The review the run posted; undefined leaves the PR's last review as it is. */
    review?: { event: ReviewEvent; id: number | undefined; held?: string } | undefined;
  },
  now: () => Date,
  tenantId: string,
): Promise<void> {
  await tx
    .select({ id: pullRequests.id })
    .from(pullRequests)
    .where(and(eq(pullRequests.tenantId, tenantId), eq(pullRequests.id, run.pullRequestId)))
    .for("update");
  if (await newerRunPosted(tx, run, tenantId)) return;
  // Whether the review it records was on GitHub (NIC-1141): a shadow run's wasn't. Only with a
  // review: a label-only write (a covered run's) leaves it as the review it goes with.
  const [mode] =
    pr.review === undefined
      ? []
      : await tx
          .select({ shadow: reviewRuns.shadow })
          .from(reviewRuns)
          .where(and(eq(reviewRuns.tenantId, tenantId), eq(reviewRuns.id, run.runId)));
  await tx
    .update(pullRequests)
    .set({
      lastReviewedSha: pr.headSha,
      ...(mode === undefined ? {} : { reviewShadow: mode.shadow }),
      ...(pr.review === undefined
        ? {}
        : {
            lastReviewEvent: pr.review.event,
            lastReviewId: pr.review.id ?? null,
            lastReviewHeld: pr.review.held ?? null,
          }),
      ...(pr.statusLabel === undefined ? {} : { statusLabel: pr.statusLabel }),
      summaryCommentId: pr.summaryCommentId ?? null,
      updatedAt: now(),
    })
    .where(and(eq(pullRequests.tenantId, tenantId), eq(pullRequests.id, run.pullRequestId)));
}

/** Whether the runs after a head's review, newest first, left it `unsettled` (`HeadReview`). */
function leftUnsettled(later: readonly { status: string; turnedAway: string | null }[]): boolean {
  for (const { status, turnedAway } of later) {
    if (status === "succeeded" || status === "covered") return false;
    if (status === "failed" || status === "superseded") return true;
    if (status === "turned_away" && LEAVES_CHECK.has(turnedAway ?? "")) return true;
  }
  return false;
}

/** `review_runs` and `pull_requests` with drizzle. */
export function drizzleRunStore(
  db: Db,
  now: () => Date = () => new Date(),
  tenantId: string = DEFAULT_TENANT_ID,
): RunStore {
  assertTenantId(tenantId);
  async function record(tx: Db, runId: string): Promise<RunRecord | undefined> {
    const [row] = await tx
      .select({
        runId: reviewRuns.id,
        pullRequestId: reviewRuns.pullRequestId,
        repo: pullRequests.repo,
        summaryCommentId: pullRequests.summaryCommentId,
        lastReviewedSha: pullRequests.lastReviewedSha,
        statusLabel: pullRequests.statusLabel,
        lastReviewEvent: pullRequests.lastReviewEvent,
        lastReviewId: pullRequests.lastReviewId,
        lastReviewHeld: pullRequests.lastReviewHeld,
        reviewShadow: pullRequests.reviewShadow,
        headSha: reviewRuns.headSha,
        executionArn: reviewRuns.executionArn,
        status: reviewRuns.status,
        createdAt: reviewRuns.createdAt,
        startedAt: reviewRuns.startedAt,
        eventAt: reviewRuns.eventAt,
      })
      .from(reviewRuns)
      .innerJoin(pullRequests, eq(reviewRuns.pullRequestId, pullRequests.id))
      .where(
        and(
          eq(reviewRuns.tenantId, tenantId),
          eq(pullRequests.tenantId, tenantId),
          eq(reviewRuns.id, runId),
        ),
      );
    return row === undefined
      ? undefined
      : {
          runId: row.runId,
          pullRequestId: row.pullRequestId,
          repo: row.repo,
          summaryCommentId: row.summaryCommentId ?? undefined,
          lastReviewedSha: row.lastReviewedSha ?? undefined,
          statusLabel: row.statusLabel ?? undefined,
          lastReviewEvent: REVIEW_EVENTS.find((event) => event === row.lastReviewEvent),
          lastReviewId: row.lastReviewId ?? undefined,
          ...(row.lastReviewHeld === null ? {} : { lastReviewHeld: row.lastReviewHeld }),
          ...(row.reviewShadow === false ? { reviewLive: true } : {}),
          headSha: row.headSha,
          executionArn: row.executionArn ?? undefined,
          ...(row.status === "failed" ? { failed: true as const } : {}),
          createdAt: row.createdAt.toISOString(),
          ...(row.startedAt === null ? {} : { startedAt: row.startedAt.toISOString() }),
          ...(row.eventAt === null ? {} : { eventAt: row.eventAt.toISOString() }),
        };
  }

  const writeReviewCount = (
    repo: string,
    number: number,
    values: {
      reviewCountResetAt: Date;
      reviewRequestHead: string | null;
      excludedAutomaticRunId: string | null;
    },
  ) =>
    withTenant(db, tenantId, async (tx) => {
      await tx
        .insert(pullRequestDispatches)
        .values({ tenantId, repo: repo.toLowerCase(), number, lastEventAt: new Date(0), ...values })
        .onConflictDoUpdate({
          target: [
            pullRequestDispatches.tenantId,
            pullRequestDispatches.repo,
            pullRequestDispatches.number,
          ],
          set: { ...values, updatedAt: now() },
        });
    });

  const filesOfRun = async (tx: Pick<Db, "select">, runId: string): Promise<FileRecord[]> => {
    const rows = await tx
      .select({
        path: filesReviewed.path,
        blobSha: filesReviewed.blobSha,
        baseBlobSha: filesReviewed.baseBlobSha,
        depth: filesReviewed.depth,
      })
      .from(filesReviewed)
      .where(and(eq(filesReviewed.tenantId, tenantId), eq(filesReviewed.runId, runId)));
    // As in `reviewedFiles`.
    return rows.flatMap((row) =>
      row.depth === "skipped"
        ? []
        : [{ ...row, baseBlobSha: row.baseBlobSha ?? undefined, depth: row.depth }],
    );
  };

  /** A posted run of the PR that read all of it, and so counts as a full review of its head. */
  const completeFullReview = (pullRequestId: string) =>
    and(
      eq(reviewRuns.tenantId, tenantId),
      eq(reviewRuns.pullRequestId, pullRequestId),
      eq(reviewRuns.status, "succeeded"),
      // Or one that read what such a review missed (NIC-2568).
      or(inArray(reviewRuns.kind, ["first", "full"]), isNotNull(reviewRuns.restOfRunId)),
      // A claims-only run reviewed no code; one a spend cap stopped didn't read it all.
      sql`coalesce(${reviewRuns.reviewsCode}, true)`,
      isNull(reviewRuns.spendCap),
      // Only a complete one (NIC-1733): every planned file was read and nothing left the
      // review incomplete. One that recorded nothing doesn't count.
      eq(reviewRuns.complete, true),
    );
  return {
    async startRun(input) {
      return withTenant(db, tenantId, async (tx) => {
        // A retried prepare step finds the run its first attempt recorded.
        const [existing] = await tx
          .select({ id: reviewRuns.id })
          .from(reviewRuns)
          .where(
            and(eq(reviewRuns.tenantId, tenantId), eq(reviewRuns.executionArn, input.executionArn)),
          );
        if (existing !== undefined) {
          // It goes by the head and the base as they are now: a requested review of a draft takes
          // the PR's head at each attempt (NIC-2418).
          await tx
            .update(reviewRuns)
            .set({ headSha: input.headSha, baseSha: input.baseSha })
            .where(and(eq(reviewRuns.tenantId, tenantId), eq(reviewRuns.id, existing.id)));
          const run = await record(tx, existing.id);
          if (run !== undefined) return run;
        }
        // The repository may have been renamed since the run was queued (NIC-2510): under its old
        // name the PR would get a second record. The lock waits for a move under way.
        const [listed] =
          input.githubRepoId === undefined
            ? []
            : await tx
                .select({ repo: tenantRepositories.repo })
                .from(tenantRepositories)
                .where(
                  and(
                    eq(tenantRepositories.tenantId, tenantId),
                    eq(tenantRepositories.githubRepoId, input.githubRepoId),
                  ),
                )
                .orderBy(desc(tenantRepositories.updatedAt))
                .limit(1)
                .for("share");
        const repo = underName(input.repo, listed?.repo);
        // The PR's record, however an earlier job spelled the repo (NIC-2132): it keeps its spelling.
        const [known] = await tx
          .select({ repo: pullRequests.repo })
          .from(pullRequests)
          .where(
            and(
              eq(pullRequests.tenantId, tenantId),
              sql`lower(${pullRequests.repo}) = ${repo.toLowerCase()}`,
              eq(pullRequests.number, input.number),
            ),
          )
          .orderBy(...recordFirst)
          .limit(1);
        const [pull] = await tx
          .insert(pullRequests)
          .values({
            tenantId,
            installationId: input.installationId,
            repo: known?.repo ?? repo,
            number: input.number,
            author: input.author,
            ...(input.authorId === undefined ? {} : { authorId: input.authorId }),
            headSha: input.headSha,
            baseSha: input.baseSha,
          })
          .onConflictDoUpdate({
            target: [pullRequests.tenantId, pullRequests.repo, pullRequests.number],
            set: {
              installationId: input.installationId,
              author: input.author,
              ...(input.authorId === undefined ? {} : { authorId: input.authorId }),
              headSha: input.headSha,
              baseSha: input.baseSha,
              updatedAt: now(),
            },
          })
          .returning({ id: pullRequests.id, lastReviewedSha: pullRequests.lastReviewedSha });
        if (pull === undefined) throw new Error("The pull request wasn't recorded.");
        const [run] = await tx
          .insert(reviewRuns)
          .values({
            tenantId,
            pullRequestId: pull.id,
            headSha: input.headSha,
            baseSha: input.baseSha,
            // Until the prepare step has diffed the PR (see `setPlan`).
            kind: pull.lastReviewedSha === null ? "first" : "incremental",
            status: "running",
            executionArn: input.executionArn,
            eventAt: input.eventAt ?? null,
            startedAt: now(),
          })
          .returning({ id: reviewRuns.id });
        const recorded = run === undefined ? undefined : await record(tx, run.id);
        if (recorded === undefined) throw new Error("The review run wasn't recorded.");
        return recorded;
      });
    },
    getRun: (runId) => withTenant(db, tenantId, (tx) => record(tx, runId)),
    async headReview(pullRequestId, headSha) {
      return withTenant(db, tenantId, async (tx) => {
        const [row] = await tx
          .select({
            id: reviewRuns.id,
            complete: reviewRuns.complete,
            baseSha: reviewRuns.baseSha,
            mergeBase: reviewRuns.mergeBase,
            ticketGaps: reviewRuns.ticketGaps,
            ticketsInjected: reviewRuns.ticketsInjected,
            createdAt: reviewRuns.createdAt,
          })
          .from(reviewRuns)
          .where(
            and(
              eq(reviewRuns.tenantId, tenantId),
              eq(reviewRuns.pullRequestId, pullRequestId),
              eq(reviewRuns.headSha, headSha),
              eq(reviewRuns.status, "succeeded"),
              // Runs from before it was kept reviewed code.
              sql`coalesce(${reviewRuns.reviewsCode}, true)`,
            ),
          )
          .orderBy(desc(reviewRuns.createdAt))
          .limit(1);
        if (row === undefined) return undefined;
        const { mergeBase, ticketGaps, ticketsInjected } = row;
        const later = await tx
          .select({ status: reviewRuns.status, turnedAway: reviewRuns.turnedAway })
          .from(reviewRuns)
          .where(
            and(
              eq(reviewRuns.tenantId, tenantId),
              eq(reviewRuns.pullRequestId, pullRequestId),
              eq(reviewRuns.headSha, headSha),
              gt(reviewRuns.createdAt, row.createdAt),
            ),
          )
          .orderBy(desc(reviewRuns.createdAt));
        return {
          runId: row.id,
          complete: row.complete === true,
          ...(row.baseSha === null ? {} : { baseSha: row.baseSha }),
          ...(mergeBase === null || ticketGaps === null || ticketsInjected === null
            ? {}
            : { kept: { mergeBase, ticketGaps, ticketsInjected } }),
          ...(leftUnsettled(later) ? { unsettled: true as const } : {}),
        };
      });
    },
    async newestReview(pullRequestId, exceptRunId) {
      return withTenant(db, tenantId, async (tx) => {
        const ofPull = and(
          eq(reviewRuns.tenantId, tenantId),
          eq(reviewRuns.pullRequestId, pullRequestId),
          ne(reviewRuns.id, exceptRunId),
        );
        const [row] = await tx
          .select()
          .from(reviewRuns)
          .where(
            and(
              ofPull,
              eq(reviewRuns.status, "succeeded"),
              // Runs from before it was kept reviewed code.
              sql`coalesce(${reviewRuns.reviewsCode}, true)`,
            ),
          )
          .orderBy(desc(reviewRuns.createdAt))
          .limit(1);
        if (row === undefined) return undefined;
        const [elsewhere] = await tx
          .select({ id: reviewRuns.id })
          .from(reviewRuns)
          .where(
            and(
              ofPull,
              ne(reviewRuns.headSha, row.headSha),
              gt(reviewRuns.createdAt, row.createdAt),
            ),
          )
          .limit(1);
        return {
          runId: row.id,
          headSha: row.headSha,
          movedSince: elsewhere !== undefined,
          kind: row.kind,
          shadow: row.shadow,
          capped: row.spendCap !== null,
          ...(row.complete === null ? {} : { complete: row.complete }),
          ...(row.reviewsCode === null ? {} : { reviewsCode: row.reviewsCode }),
          ...(row.baseSha === null ? {} : { baseSha: row.baseSha }),
          ...(row.mergeBase === null ? {} : { mergeBase: row.mergeBase }),
          ...(row.baseRef === null ? {} : { baseRef: row.baseRef }),
          ...(row.configSha256 === null ? {} : { configSha256: row.configSha256 }),
          ...(row.restOfRunId === null ? {} : { restOf: row.restOfRunId }),
        };
      });
    },
    async fullReviewTried(pullRequestId, headSha) {
      return withTenant(db, tenantId, async (tx) => {
        const [pull] = await tx
          .select({ repo: pullRequests.repo, number: pullRequests.number })
          .from(pullRequests)
          .where(and(eq(pullRequests.tenantId, tenantId), eq(pullRequests.id, pullRequestId)));
        if (pull === undefined) return false;
        const { repo, number } = pull;
        const at = [{ pullRequestId, number, headSha }];
        return (await fullReviewsTried(tx, tenantId, repo, at)).size > 0;
      });
    },
    async reviewsAt(pullRequestId, headSha) {
      return withTenant(db, tenantId, async (tx) => {
        const rows = await tx
          .select({
            runId: reviewRuns.id,
            complete: reviewRuns.complete,
            holds: reviewRuns.decisionHolds,
          })
          .from(reviewRuns)
          .where(
            and(
              eq(reviewRuns.tenantId, tenantId),
              eq(reviewRuns.pullRequestId, pullRequestId),
              eq(reviewRuns.headSha, headSha),
              eq(reviewRuns.status, "succeeded"),
              // As in `headReview`.
              sql`coalesce(${reviewRuns.reviewsCode}, true)`,
            ),
          )
          .orderBy(desc(reviewRuns.createdAt));
        return rows.map(({ runId, complete, holds }) => ({
          runId,
          complete: complete === true,
          ...(holds?.includes(SKIPPED_UNREAD) === true ? { skippedUnread: true as const } : {}),
        }));
      });
    },
    async skippedUnread(pullRequestId, headSha) {
      return withTenant(db, tenantId, (tx) =>
        skippedUnreadAt(tx, tenantId, eq(reviewRuns.pullRequestId, pullRequestId), headSha),
      );
    },
    filesOf: (runId) => withTenant(db, tenantId, (tx) => filesOfRun(tx, runId)),
    async postedSince(pullRequestId, runId, limit) {
      return withTenant(db, tenantId, async (tx) => {
        const posted = and(
          eq(reviewRuns.tenantId, tenantId),
          eq(reviewRuns.pullRequestId, pullRequestId),
          eq(reviewRuns.status, "succeeded"),
          eq(reviewRuns.shadow, false),
        );
        const [full] = await tx
          .select({ createdAt: reviewRuns.createdAt })
          .from(reviewRuns)
          .where(and(posted, eq(reviewRuns.id, runId)));
        if (full === undefined) return undefined;
        const rows = await tx
          .select({
            runId: reviewRuns.id,
            headSha: reviewRuns.headSha,
          })
          .from(reviewRuns)
          .where(
            and(
              posted,
              gt(reviewRuns.createdAt, full.createdAt),
              // As in `headReview`.
              sql`coalesce(${reviewRuns.reviewsCode}, true)`,
            ),
          )
          .orderBy(desc(reviewRuns.createdAt))
          .limit(limit);
        const later = [];
        for (const row of rows) {
          const files = await filesOfRun(tx, row.runId);
          later.push({ ...row, files });
        }
        return { full: await filesOfRun(tx, runId), later };
      });
    },
    async decisionStale(pullRequestId, headSha, shadow) {
      return withTenant(db, tenantId, (tx) =>
        decisionStaleAt(tx, tenantId, eq(reviewRuns.pullRequestId, pullRequestId), headSha, shadow),
      );
    },
    async decidedSince(pullRequestId, headSha, runId, askingRunId) {
      return withTenant(db, tenantId, async (tx) => {
        const decider = alias(reviewRuns, "decider");
        const [row] = await tx
          .select({ later: reviewRuns.id })
          .from(decider)
          .leftJoin(
            reviewRuns,
            and(
              eq(reviewRuns.tenantId, tenantId),
              eq(reviewRuns.pullRequestId, pullRequestId),
              eq(reviewRuns.headSha, headSha),
              ne(reviewRuns.id, askingRunId),
              gt(reviewRuns.createdAt, decider.createdAt),
              or(
                inArray(reviewRuns.status, ["failed", "superseded"]),
                and(eq(reviewRuns.status, "succeeded"), isNotNull(reviewRuns.decision)),
              ),
            ),
          )
          .where(and(eq(decider.tenantId, tenantId), eq(decider.id, runId)))
          .limit(1);
        // No row: `runId` itself is gone, so what came after it isn't known.
        return row === undefined || row.later !== null;
      });
    },
    async fullReviewsAt(pullRequestId, headSha) {
      return withTenant(db, tenantId, async (tx) => {
        const rows = await tx
          .select({ runId: reviewRuns.id, baseSha: reviewRuns.baseSha })
          .from(reviewRuns)
          .where(and(completeFullReview(pullRequestId), eq(reviewRuns.headSha, headSha)))
          .orderBy(desc(reviewRuns.createdAt));
        return rows.map(({ runId, baseSha }) => ({
          runId,
          ...(baseSha === null ? {} : { baseSha }),
        }));
      });
    },
    async lastFullReview(pullRequestId) {
      return withTenant(db, tenantId, async (tx) => {
        const [row] = await tx
          .select({
            runId: reviewRuns.id,
            headSha: reviewRuns.headSha,
            baseSha: reviewRuns.baseSha,
            mergeBase: reviewRuns.mergeBase,
            baseRef: reviewRuns.baseRef,
            configSha256: reviewRuns.configSha256,
            restOfRunId: reviewRuns.restOfRunId,
          })
          .from(reviewRuns)
          .where(completeFullReview(pullRequestId))
          .orderBy(desc(reviewRuns.createdAt))
          .limit(1);
        if (row === undefined) return undefined;
        const { headSha, baseSha, mergeBase, baseRef, configSha256 } = row;
        const run = {
          runId: row.runId,
          ...(row.restOfRunId === null ? {} : { restOf: row.restOfRunId }),
        };
        return baseSha === null || mergeBase === null || baseRef === null || configSha256 === null
          ? run
          : { ...run, kept: { headSha, baseSha, mergeBase, baseRef, configSha256 } };
      });
    },
    async takingReplies(runId) {
      await withTenant(db, tenantId, async (tx) => {
        await tx
          .update(reviewRuns)
          .set({ repliesTakenAt: now() })
          .where(and(eq(reviewRuns.tenantId, tenantId), eq(reviewRuns.id, runId)));
      });
    },
    async setPlan(runId, plan) {
      await withTenant(db, tenantId, async (tx) => {
        await tx
          .update(reviewRuns)
          .set({
            filesTotal: plan.filesTotal,
            kind: plan.kind,
            fromSha: plan.fromSha ?? null,
            // A run kept from the code (one for replies or `explain`) doesn't review it (NIC-1204).
            reviewsCode: plan.reviewsCode ?? true,
          })
          .where(and(eq(reviewRuns.tenantId, tenantId), eq(reviewRuns.id, runId)));
      });
    },
    async reviewedFiles(pullRequestId) {
      return withTenant(db, tenantId, async (tx) => {
        // The latest posted run's record of each path.
        const rows = await tx
          .selectDistinctOn([filesReviewed.path], {
            path: filesReviewed.path,
            blobSha: filesReviewed.blobSha,
            baseBlobSha: filesReviewed.baseBlobSha,
            depth: filesReviewed.depth,
            reviewedAt: reviewRuns.headSha,
          })
          .from(filesReviewed)
          .innerJoin(reviewRuns, eq(filesReviewed.runId, reviewRuns.id))
          .where(
            and(
              eq(filesReviewed.tenantId, tenantId),
              eq(reviewRuns.tenantId, tenantId),
              eq(reviewRuns.pullRequestId, pullRequestId),
              eq(reviewRuns.status, "succeeded"),
            ),
          )
          .orderBy(filesReviewed.path, desc(reviewRuns.createdAt), desc(reviewRuns.createdAt));
        // Runs never record "skipped"; the enum has it for files the planner left out.
        return rows.flatMap((row) =>
          row.depth === "skipped"
            ? []
            : [{ ...row, baseBlobSha: row.baseBlobSha ?? undefined, depth: row.depth }],
        );
      });
    },
    async recordFiles(runId, files) {
      if (files.length === 0) return;
      await withTenant(db, tenantId, async (tx) => {
        for (let i = 0; i < files.length; i += INSERT_CHUNK) {
          await tx
            .insert(filesReviewed)
            .values(
              files.slice(i, i + INSERT_CHUNK).map((file) => ({
                tenantId,
                runId,
                ...file,
                baseBlobSha: file.baseBlobSha ?? null,
              })),
            )
            .onConflictDoNothing();
        }
      });
    },
    async unpostedRuns(pullRequestId, exceptRunId, limit) {
      return withTenant(db, tenantId, async (tx) => {
        const [posted] = await tx
          .select({ at: max(reviewRuns.createdAt) })
          .from(reviewRuns)
          .where(
            and(
              eq(reviewRuns.tenantId, tenantId),
              eq(reviewRuns.pullRequestId, pullRequestId),
              eq(reviewRuns.status, "succeeded"),
            ),
          );
        const since = posted?.at ?? undefined;
        const rows = await tx
          .select({ id: reviewRuns.id })
          .from(reviewRuns)
          .where(
            and(
              eq(reviewRuns.tenantId, tenantId),
              eq(reviewRuns.pullRequestId, pullRequestId),
              ne(reviewRuns.id, exceptRunId),
              ne(reviewRuns.status, "succeeded"),
              ...(since === undefined ? [] : [gt(reviewRuns.createdAt, since)]),
            ),
          )
          .orderBy(desc(reviewRuns.createdAt))
          .limit(limit);
        return rows.map((row) => row.id);
      });
    },
    async recordBatchCredentials(runId, batches) {
      const rows = batchUsageRows(runId, batches, tenantId);
      await replaceBatchUsage(db as unknown as Database, runId, rows, tenantId);
      const poolUnits = rows.reduce((sum, row) => {
        const details = row.details as
          { billingSource?: string; isByo?: boolean } | null | undefined;
        if (row.personId != null || details?.billingSource === "byo" || details?.isByo === true) {
          return sum;
        }
        return sum + Number(row.reviewUnits ?? 0);
      }, 0);
      const settled = await settleRunPoolReservationDetailed(db as unknown as Database, {
        tenantId,
        runId,
        actualUnits: poolUnits,
        now: now(),
      });
      if (settled.settled && settled.overageUnits > 0) {
        await emfOverageMeterReporter().recordOverage(
          buildOverageMeterEvent({
            tenantId,
            billingPeriod: settled.billingPeriod,
            executionArn: settled.executionArn,
            runId,
            overageUnits: settled.overageUnits,
            occurredAt: now(),
          }),
        );
      }
    },
    async recordActiveContributors(repo, contributors, at) {
      await recordActiveContributors(db, {
        tenantId,
        ...(at === undefined ? {} : { at }),
        contributors: contributors.map((entry) => ({
          ...entry,
          repo,
        })),
      });
    },
    async tenantCreatedAt() {
      const [row] = await db
        .select({ createdAt: tenants.createdAt })
        .from(tenants)
        .where(eq(tenants.id, tenantId))
        .limit(1);
      return row?.createdAt;
    },
    async batchConcurrency() {
      if (tenantId === DEFAULT_TENANT_ID) return undefined;
      const [row] = await db
        .select({ plan: tenants.plan, limits: tenants.limits })
        .from(tenants)
        .where(eq(tenants.id, tenantId))
        .limit(1);
      if (row === undefined || row.plan === "self_hosted") return undefined;
      return resolvePoolAllowanceConfig(row.plan, row.limits).maxConcurrentBatches;
    },
    async tenantPlan() {
      if (tenantId === DEFAULT_TENANT_ID) return undefined;
      const [row] = await db
        .select({ plan: tenants.plan, limits: tenants.limits })
        .from(tenants)
        .where(eq(tenants.id, tenantId))
        .limit(1);
      if (row === undefined || row.plan === "self_hosted") return undefined;
      return { plan: row.plan, limits: row.limits };
    },
    personCooldowns: new DbCooldownStore(db as unknown as Database, tenantId),
    async succeedRun(runId, result) {
      await withTenant(db, tenantId, async (tx) => {
        // It posted, so it succeeded, even if it was superseded or failed while posting.
        const [run] = await tx
          .update(reviewRuns)
          .set({
            status: "succeeded",
            wrotePr: true,
            // What it set on the PR, for the reconciler to restore (see the columns).
            ...(result.statusLabel === undefined ? {} : { statusLabel: result.statusLabel }),
            ...(result.review === undefined
              ? {}
              : {
                  reviewEvent: result.review.event,
                  reviewId: result.review.id ?? null,
                  reviewHeld: result.review.held ?? null,
                }),
            filesDone: result.filesDone,
            costUsd: result.costUsd === undefined ? null : result.costUsd.toFixed(4),
            ...(result.complete === undefined ? {} : { complete: result.complete }),
            ...result.kept,
            ...(result.restOf === undefined ? {} : { restOfRunId: result.restOf }),
            // What it decided (NIC-1145), quiet or not. In this same write, so a retry of the
            // post sets the same values again.
            ...(result.decision === undefined
              ? {}
              : {
                  decision: result.decision.outcome,
                  decisionBlocking: result.decision.counts.blocking,
                  decisionShouldFix: result.decision.counts.should_fix,
                  decisionNits: result.decision.counts.nit,
                  decisionHolds: [
                    ...result.decision.holds,
                    ...(result.skippedUnread === true ? [SKIPPED_UNREAD] : []),
                  ],
                  ...(result.others === undefined ? {} : { decisionOthers: result.others }),
                }),
            // The database's clock, as the retire events' (NIC-1141): what a full review finished
            // after is compared with when findings were retired.
            finishedAt: sql`now()`,
          })
          .where(and(eq(reviewRuns.tenantId, tenantId), eq(reviewRuns.id, runId)))
          .returning({ runId: reviewRuns.id, pullRequestId: reviewRuns.pullRequestId });
        if (run === undefined) throw new Error(`No review run ${runId}.`);
        // The PR's record is the newest posted run's: an older run that finished posting later
        // (stopped mid-post, say) leaves it to the newer one.
        await recordOnPr(tx, run, result, now, tenantId);
        // Settles with 0 only when no batches ran (e.g. quiet/skipped); no-op if already settled above.
        await settleRunPoolReservationInTx(tx as unknown as Database, {
          tenantId,
          runId,
          actualUnits: 0,
          now: now(),
        });
      });
    },
    async coverRun(runId, result) {
      await withTenant(db, tenantId, async (tx) => {
        const [run] = await tx
          .update(reviewRuns)
          .set({
            status: "covered",
            // Once set, kept: a later call without `pr` (a retry) doesn't undo what was written.
            ...(result.pr === undefined ? {} : { wrotePr: true }),
            ...(result.pr?.statusLabel === undefined ? {} : { statusLabel: result.pr.statusLabel }),
            filesDone: result.filesDone,
            costUsd: result.costUsd === undefined ? null : result.costUsd.toFixed(4),
            finishedAt: now(),
          })
          .where(and(eq(reviewRuns.tenantId, tenantId), eq(reviewRuns.id, runId)))
          .returning({ runId: reviewRuns.id, pullRequestId: reviewRuns.pullRequestId });
        if (run === undefined) throw new Error(`No review run ${runId}.`);
        if (result.pr !== undefined) await recordOnPr(tx, run, result.pr, now, tenantId);
        await settleRunPoolReservationInTx(tx as unknown as Database, {
          tenantId,
          runId,
          actualUnits: 0,
          now: now(),
        });
      });
    },
    async newerRunPosted(run) {
      return withTenant(db, tenantId, (tx) => newerRunPosted(tx, run, tenantId));
    },
    async failRun(executionArn, error) {
      // A run that already finished (or was superseded or turned away) keeps its status.
      return withTenant(db, tenantId, async (tx) => {
        const [failed] = await tx
          .update(reviewRuns)
          .set({ status: "failed", error, finishedAt: now() })
          .where(
            and(
              eq(reviewRuns.tenantId, tenantId),
              eq(reviewRuns.executionArn, executionArn),
              inArray(reviewRuns.status, ["queued", "running"]),
            ),
          )
          .returning({ runId: reviewRuns.id });
        await settleExecutionPoolReservationInTx(tx as unknown as Database, {
          tenantId,
          executionArn,
          actualUnits: 0,
          now: now(),
        });
        if (failed !== undefined) return failed.runId;
        // Ended already (a post that recorded its run, then failed): still the run to close.
        const [ended] = await tx
          .select({ runId: reviewRuns.id })
          .from(reviewRuns)
          .where(and(eq(reviewRuns.tenantId, tenantId), eq(reviewRuns.executionArn, executionArn)))
          .limit(1);
        return ended?.runId;
      });
    },
    async headLeftByQueue(ended) {
      if (tenantId === DEFAULT_TENANT_ID) return undefined;
      return headLeftByQueue(db as unknown as Database, tenantId, ended, now());
    },
    async recordShadow(runId, shadow) {
      await withTenant(db, tenantId, async (tx) => {
        await tx
          .update(reviewRuns)
          .set({ shadow })
          .where(and(eq(reviewRuns.tenantId, tenantId), eq(reviewRuns.id, runId)));
      });
    },
    async supersedeRun(runId) {
      // A run that already finished (or failed) keeps its status.
      await withTenant(db, tenantId, async (tx) => {
        await tx
          .update(reviewRuns)
          .set({ status: "superseded", finishedAt: now() })
          .where(
            and(
              eq(reviewRuns.tenantId, tenantId),
              eq(reviewRuns.id, runId),
              inArray(reviewRuns.status, ["queued", "running"]),
            ),
          );
        await settleRunPoolReservationInTx(tx as unknown as Database, {
          tenantId,
          runId,
          actualUnits: 0,
          now: now(),
        });
      });
    },
    async turnAwayRun(runId, reason, job) {
      // As `supersedeRun` (NIC-1221): a run that already finished keeps its status.
      await withTenant(db, tenantId, async (tx) => {
        await tx
          .update(reviewRuns)
          .set({
            status: "turned_away",
            turnedAway: reason,
            finishedAt: now(),
            ...(job?.kind === undefined ? {} : { turnedAwayKind: job.kind }),
            ...(job?.requested === undefined ? {} : { turnedAwayRequested: job.requested }),
            ...(job?.actor === undefined ? {} : { turnedAwayActor: job.actor }),
          })
          .where(
            and(
              eq(reviewRuns.tenantId, tenantId),
              eq(reviewRuns.id, runId),
              inArray(reviewRuns.status, ["queued", "running"]),
            ),
          );
        await settleRunPoolReservationInTx(tx as unknown as Database, {
          tenantId,
          runId,
          actualUnits: 0,
          now: now(),
        });
      });
    },
    async automaticReviews(repo, number) {
      return withTenant(db, tenantId, async (tx) => {
        const [dispatch] = await tx
          .select({
            resetAt: pullRequestDispatches.reviewCountResetAt,
            excludedRunId: pullRequestDispatches.excludedAutomaticRunId,
          })
          .from(pullRequestDispatches)
          .where(
            and(
              eq(pullRequestDispatches.tenantId, tenantId),
              eq(pullRequestDispatches.repo, repo.toLowerCase()),
              eq(pullRequestDispatches.number, number),
            ),
          );
        const [row] = await tx
          .select({ reviews: count() })
          .from(reviewRuns)
          .innerJoin(pullRequests, eq(reviewRuns.pullRequestId, pullRequests.id))
          .where(
            and(
              eq(reviewRuns.tenantId, tenantId),
              eq(pullRequests.tenantId, tenantId),
              sql`lower(${pullRequests.repo}) = ${repo.toLowerCase()}`,
              eq(pullRequests.number, number),
              eq(reviewRuns.status, "succeeded"),
              inArray(reviewRuns.kind, ["first", "incremental"]),
              // A run that reviewed no code (a claims-only run, NIC-1206, NIC-1396) isn't a review.
              sql`coalesce(${reviewRuns.reviewsCode}, true)`,
              // Nor is one on a head already reviewed that planned no files (NIC-1621): it only
              // answered a reply or an `explain`, say. Read from its plan, not `reviewsCode`: it
              // stands as its head's review (`headReview`). A push that planned none still counts.
              sql`not (${reviewRuns.fromSha} is not distinct from ${reviewRuns.headSha} and ${reviewRuns.filesTotal} is not distinct from 0)`,
              isNull(reviewRuns.spendCap),
              ...(dispatch?.resetAt == null ? [] : [gt(reviewRuns.startedAt, dispatch.resetAt)]),
              ...(dispatch?.excludedRunId == null
                ? []
                : [ne(reviewRuns.id, dispatch.excludedRunId)]),
            ),
          );
        return row?.reviews ?? 0;
      });
    },
    async paused(repo, number) {
      return withTenant(db, tenantId, async (tx) => {
        const [row] = await tx
          .select({ pausedAt: pullRequestDispatches.pausedAt })
          .from(pullRequestDispatches)
          .where(
            and(
              eq(pullRequestDispatches.tenantId, tenantId),
              eq(pullRequestDispatches.repo, repo.toLowerCase()),
              eq(pullRequestDispatches.number, number),
            ),
          );
        return row?.pausedAt !== undefined && row.pausedAt !== null;
      });
    },
    async resetAutomaticReviews(repo, number) {
      await writeReviewCount(repo, number, {
        reviewCountResetAt: now(),
        reviewRequestHead: null,
        excludedAutomaticRunId: null,
      });
    },
    async armRequestedReview(repo, number, headSha) {
      await writeReviewCount(repo, number, {
        reviewCountResetAt: now(),
        reviewRequestHead: headSha,
        excludedAutomaticRunId: null,
      });
    },
    async requestedReviewHead(repo, number) {
      return withTenant(db, tenantId, async (tx) => {
        const [row] = await tx
          .select({ head: pullRequestDispatches.reviewRequestHead })
          .from(pullRequestDispatches)
          .where(
            and(
              eq(pullRequestDispatches.tenantId, tenantId),
              eq(pullRequestDispatches.repo, repo.toLowerCase()),
              eq(pullRequestDispatches.number, number),
            ),
          );
        return row?.head ?? undefined;
      });
    },
    async forgetRequestedReview(repo, number) {
      await withTenant(db, tenantId, async (tx) => {
        await tx
          .update(pullRequestDispatches)
          .set({ reviewRequestHead: null, updatedAt: now() })
          .where(
            and(
              eq(pullRequestDispatches.tenantId, tenantId),
              eq(pullRequestDispatches.repo, repo.toLowerCase()),
              eq(pullRequestDispatches.number, number),
            ),
          );
      });
    },
    async noteRequestedRun(repo, number, runId) {
      await withTenant(db, tenantId, async (tx) => {
        await tx
          .update(pullRequestDispatches)
          .set({ excludedAutomaticRunId: runId, reviewRequestHead: null, updatedAt: now() })
          .where(
            and(
              eq(pullRequestDispatches.tenantId, tenantId),
              eq(pullRequestDispatches.repo, repo.toLowerCase()),
              eq(pullRequestDispatches.number, number),
            ),
          );
      });
    },
    async carriesConversation(executionArn) {
      return withTenant(db, tenantId, async (tx) => {
        const [row] = await tx
          .select({ merged: dispatchedExecutions.mergedRequest })
          .from(dispatchedExecutions)
          .where(
            and(
              eq(dispatchedExecutions.tenantId, tenantId),
              eq(dispatchedExecutions.executionArn, executionArn),
            ),
          )
          .limit(1);
        return carriedSchema.safeParse(row?.merged).data?.conversation === true;
      });
    },
  };
}

/** Rows per insert, to stay well under Postgres's limit on bound parameters. */
const INSERT_CHUNK = 500;

/** A row's stored reason it can't close yet (NIC-1202), when it has one this version reads. */
function blockerOf(row: { blocker: string | null; blockerDetail: string | null }): {
  blocker?: FindingBlocker;
} {
  const blocker = readBlocker(row.blocker, row.blockerDetail);
  return blocker === undefined ? {} : { blocker };
}

/** What the last recheck of a row said (NIC-2353), when it's well formed. */
function recheckReasonOf(row: { recheckReason: unknown }): { recheckReason?: RecheckReason } {
  const { sha, text } = (row.recheckReason ?? {}) as Record<string, unknown>;
  return typeof sha === "string" && typeof text === "string"
    ? { recheckReason: { sha, text } }
    : {};
}

/** A row's other places of the same issue (NIC-1220), well formed ones only. */
function alsoAtOf(row: { alsoAt: unknown }): { alsoAt?: FindingPlace[] } {
  if (!Array.isArray(row.alsoAt)) return {};
  const places = row.alsoAt.flatMap((item: unknown): FindingPlace[] => {
    if (typeof item !== "object" || item === null) return [];
    const { path, line, start_line: startLine, side } = item as Record<string, unknown>;
    if (
      typeof path !== "string" ||
      !Number.isInteger(line) ||
      (side !== "LEFT" && side !== "RIGHT")
    )
      return [];
    return [
      {
        path,
        line: line as number,
        ...(Number.isInteger(startLine) ? { start_line: startLine as number } : {}),
        side,
      },
    ];
  });
  return places.length === 0 ? {} : { alsoAt: places };
}

/** Our own findings in `findings`, with a `finding_events` row for each change. */
export function drizzleFindingStore(
  db: Db,
  now: () => Date = () => new Date(),
  tenantId: string = DEFAULT_TENANT_ID,
): FindingStore {
  assertTenantId(tenantId);
  /**
   * Blocking or should-fix findings that stopped counting since the joined run, with no person
   * settling them (`FindingStore.closedSinceFullReview`).
   */
  const closedSince = (pullRequestId: string) =>
    and(
      eq(findings.tenantId, tenantId),
      eq(findingEvents.tenantId, tenantId),
      eq(reviewRuns.tenantId, tenantId),
      eq(findings.pullRequestId, pullRequestId),
      // Not a verify finding: a full review runs no scenario, so it couldn't raise one.
      eq(findings.source, "self"),
      // The event that gave it the status it has. A severity is only ever raised, but for
      // one retired from shadow mode and raised again: its earlier one isn't kept, so it
      // counts whatever it is now, unless a person settled it.
      sql`(
        (${findings.severity} <> 'nit' and (${findings.status}::text, ${findingEvents.type}::text) in
          (('fixed', 'fixed'), ('outdated', 'outdated'), ('disputed', 'dispute_answered'), ('shadow', 'shadow_retired')))
        or (${findingEvents.type} = 'shadow_retired' and ${findings.status} not in ('shadow', 'declined', 'resolved_by_human'))
      )`,
      // When its row was made, on the database's clock as the events are: before it read a line.
      gt(findingEvents.createdAt, reviewRuns.createdAt),
      sql`(
        ${findingEvents.sha} is distinct from ${reviewRuns.headSha}
        or (${findingEvents.type} <> 'dispute_answered' and ${findingEvents.createdAt} > ${reviewRuns.finishedAt})
      )`,
    );
  return {
    async closedFindings(pullRequestId) {
      return withTenant(db, tenantId, async (tx) => {
        const rows = await tx
          .select()
          .from(findings)
          .where(
            and(
              eq(findings.tenantId, tenantId),
              eq(findings.pullRequestId, pullRequestId),
              // A dispute the judge upheld is closed like a declined finding: raised again, dropped.
              inArray(findings.status, ["resolved_by_human", "declined", "disputed"]),
              eq(findings.source, "self"),
            ),
          )
          .orderBy(asc(findings.createdAt));
        return rows.flatMap((row) =>
          row.path === null || row.line === null || row.side === null
            ? []
            : [
                {
                  id: row.id,
                  fingerprint: row.fingerprint,
                  ruleCategory: row.ruleCategory,
                  severity: row.severity,
                  path: row.path,
                  line: row.line,
                  startLine: row.startLine ?? undefined,
                  side: row.side,
                  title: row.title,
                  body: row.body,
                  raisedAtSha: row.raisedAtSha,
                  githubCommentId: row.githubCommentId ?? undefined,
                  basePath: row.basePath ?? undefined,
                  ...alsoAtOf(row),
                },
              ],
        );
      });
    },
    async trackedFindings(pullRequestId) {
      return withTenant(db, tenantId, async (tx) => {
        const rows = await tx
          .select({ ...getTableColumns(findings), unpostedShadow: unpostedShadow() })
          .from(findings)
          .where(
            and(
              eq(findings.tenantId, tenantId),
              eq(findings.pullRequestId, pullRequestId),
              inArray(findings.status, ["open", "outdated"]),
              eq(findings.source, "self"),
            ),
          )
          .orderBy(asc(findings.createdAt));
        return rows.flatMap((row) =>
          row.path === null ||
          row.line === null ||
          row.side === null ||
          (row.status !== "open" && row.status !== "outdated")
            ? []
            : [
                {
                  id: row.id,
                  fingerprint: row.fingerprint,
                  ruleCategory: row.ruleCategory,
                  severity: row.severity,
                  path: row.path,
                  line: row.line,
                  startLine: row.startLine ?? undefined,
                  side: row.side,
                  title: row.title,
                  body: row.body,
                  raisedAtSha: row.raisedAtSha,
                  status: row.status,
                  githubCommentId: row.githubCommentId ?? undefined,
                  basePath: row.basePath ?? undefined,
                  ...(row.fixClaimedAt === null
                    ? {}
                    : { fixClaimedAt: row.fixClaimedAt.toISOString() }),
                  ...(row.fixClaimedAt === null || row.fixClaimCheckedSha === null
                    ? {}
                    : { fixClaimCheckedSha: row.fixClaimCheckedSha }),
                  ...(row.unpostedShadow === true ? { unpostedShadow: true } : {}),
                  ...alsoAtOf(row),
                  ...blockerOf(row),
                  ...(row.blocker === null || row.blockerSha === null
                    ? {}
                    : { blockerSha: row.blockerSha }),
                  ...(row.blocker === null || row.blockerAt === null
                    ? {}
                    : { blockerAt: row.blockerAt.toISOString() }),
                  ...recheckReasonOf(row),
                },
              ],
        );
      });
    },
    async setBlockers(pullRequestId, blockers, sha, asOf) {
      if (blockers.length === 0) return;
      // NIC-1202: one update per reason, detail and recheck's words, each by fingerprint, open or
      // outdated only, stamped when the run read them. One marked fixed or given a reason since
      // keeps what it has: the run never saw that.
      // At the database's precision: never through a JavaScript Date, which keeps milliseconds.
      const at = sql`${asOf}::timestamptz`;
      const groups = Map.groupBy(
        blockers,
        ({ blocker, headless, recheckReason }) =>
          `${blocker.reason}\u0000${blocker.detail ?? ""}\u0000${headless === true}\u0000${JSON.stringify(recheckReason)}`,
      );
      await withTenant(db, tenantId, async (tx) => {
        for (const group of groups.values()) {
          const [{ blocker, headless, recheckReason }] = group as [(typeof group)[number]];
          await tx
            .update(findings)
            .set({
              blocker: blocker.reason,
              blockerDetail: blocker.detail ?? null,
              // A person's decline said once: no run's head, so later runs carry it.
              blockerSha: headless === true ? null : sha,
              blockerAt: at,
              ...(recheckReason === undefined ? {} : { recheckReason }),
            })
            .where(
              and(
                eq(findings.tenantId, tenantId),
                eq(findings.pullRequestId, pullRequestId),
                eq(findings.source, "self"),
                inArray(findings.status, ["open", "outdated"]),
                inArray(
                  findings.fingerprint,
                  group.map((entry) => entry.fingerprint),
                ),
                // A claim is kept to the millisecond: one in the read's millisecond may have come
                // after the read, so it counts as newer. A reason is compared exactly.
                sql`coalesce(${findings.fixClaimedAt} < date_trunc('milliseconds', ${at}), true) and coalesce(${findings.blockerAt} <= ${at}, true)`,
              ),
            );
        }
      });
    },
    async clock() {
      // ISO, to the microsecond, in UTC: what JavaScript and Postgres both read.
      return withTenant(db, tenantId, async (tx) => {
        const result = (await tx.execute(
          sql`select to_char(now() at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as at`,
        )) as unknown as { rows: { at: unknown }[] };
        return String(result.rows[0]?.at);
      });
    },
    async saveFindings(pullRequestId, runId, headSha, posted) {
      if (posted.length === 0) return;
      await withTenant(db, tenantId, async (tx) => {
        for (let i = 0; i < posted.length; i += INSERT_CHUNK) {
          const rows = await tx
            .insert(findings)
            .values(
              posted
                .slice(i, i + INSERT_CHUNK)
                .map(
                  ({ finding, fingerprint, githubCommentId, basePath, learningIds, alsoAt }) => ({
                    tenantId,
                    pullRequestId,
                    runId,
                    fingerprint,
                    ruleCategory: finding.rule_category,
                    severity: finding.severity,
                    path: finding.path,
                    line: finding.line,
                    startLine: finding.start_line ?? null,
                    side: finding.side,
                    title: finding.title,
                    body: finding.body,
                    raisedAtSha: headSha,
                    githubCommentId: githubCommentId ?? null,
                    basePath: basePath ?? null,
                    learningIds:
                      learningIds === undefined || learningIds.length === 0
                        ? null
                        : [...learningIds],
                    alsoAt: alsoAt === undefined || alsoAt.length === 0 ? null : [...alsoAt],
                  }),
                ),
            )
            .onConflictDoUpdate({
              target: [findings.tenantId, findings.pullRequestId, findings.fingerprint],
              set: {
                runId,
                // Never lowered: the enum runs from blocking to nit, so the least is the most
                // severe. One retired from shadow mode (NIC-1141) was never shown, so it's raised
                // as new, at the severity raised now.
                severity: sql`case when ${findings.status} = 'shadow' then excluded.severity else least(${findings.severity}, excluded.severity) end`,
                // Reopened (from outdated): the new comment's ID, or none if it wasn't posted
                // inline, since the old comment is on code that's gone. Still open: kept unless
                // there's a new one.
                githubCommentId: sql`case when ${findings.status} = 'open' then coalesce(excluded.github_comment_id, ${findings.githubCommentId}) else excluded.github_comment_id end`,
                path: sql`excluded.path`,
                basePath: sql`coalesce(excluded.base_path, ${findings.basePath})`,
                // The batch that raised it this time: its learnings are the ones that count.
                learningIds: sql`excluded.learning_ids`,
                // Its places as raised now (NIC-1220), like its line.
                alsoAt: sql`excluded.also_at`,
                line: sql`excluded.line`,
                startLine: sql`excluded.start_line`,
                side: sql`excluded.side`,
                title: sql`excluded.title`,
                body: sql`excluded.body`,
                raisedAtSha: headSha,
                status: "open",
                // A fix claim (NIC-1140) is about the finding as it stood: raised again from fixed
                // or retired, it's a new finding nobody has said is fixed.
                fixClaimedAt: sql`case when ${findings.status} in ('open', 'outdated') then ${findings.fixClaimedAt} end`,
                fixClaimedBy: sql`case when ${findings.status} in ('open', 'outdated') then ${findings.fixClaimedBy} end`,
                // Raised again: what a recheck said before was about it as it stood (NIC-2353).
                recheckReason: null,
                updatedAt: now(),
              },
              // A finding someone declined, disputed or resolved stays that way. One retired from
              // shadow mode (NIC-1141) is raised again, now as a posted finding.
              setWhere: inArray(findings.status, ["open", "outdated", "fixed", "shadow"]),
            })
            .returning({ id: findings.id });
          // Every row may have hit a declined, disputed or resolved finding, left as it was.
          if (rows.length === 0) continue;
          await tx.insert(findingEvents).values(
            rows.map((row) => ({
              tenantId,
              findingId: row.id,
              type: "raised" as const,
              actor: "self",
              sha: headSha,
            })),
          );
        }
      });
    },
    async retireShadowFindings(pullRequestId, sha) {
      return withTenant(db, tenantId, async (tx) => {
        const rows = await tx
          .update(findings)
          .set({ status: "shadow", updatedAt: now() })
          .where(
            and(
              eq(findings.tenantId, tenantId),
              eq(findings.pullRequestId, pullRequestId),
              unpostedShadow(),
            ),
          )
          .returning({ id: findings.id });
        if (rows.length > 0) {
          await tx.insert(findingEvents).values(
            rows.map((row) => ({
              tenantId,
              findingId: row.id,
              type: "shadow_retired" as const,
              actor: "self",
              sha,
            })),
          );
        }
        return rows.length;
      });
    },
    async openVerifyBlocking(pullRequestId) {
      return withTenant(db, tenantId, async (tx) => {
        const rows = await tx
          .select({ id: findings.id })
          .from(findings)
          .where(
            and(
              eq(findings.tenantId, tenantId),
              eq(findings.pullRequestId, pullRequestId),
              eq(findings.source, "verify"),
              eq(findings.status, "open"),
              eq(findings.severity, "blocking"),
            ),
          );
        return rows.length;
      });
    },
    async retiredShadowFindings(pullRequestId) {
      return withTenant(db, tenantId, async (tx) => {
        const rows = await tx
          .select({ fingerprint: findings.fingerprint })
          .from(findings)
          .where(
            and(
              eq(findings.tenantId, tenantId),
              eq(findings.pullRequestId, pullRequestId),
              retiredSinceFullReview(),
            ),
          );
        return rows.map((row) => row.fingerprint);
      });
    },
    async closedSinceFullReview(pullRequestId, runId) {
      return withTenant(db, tenantId, async (tx) => {
        const [row] = await tx
          .select({ id: findings.id })
          .from(findings)
          .innerJoin(findingEvents, eq(findingEvents.findingId, findings.id))
          .innerJoin(reviewRuns, eq(reviewRuns.id, runId))
          .where(closedSince(pullRequestId))
          .limit(1);
        return row !== undefined;
      });
    },
    async findingsToReread(pullRequestId, runId) {
      return withTenant(db, tenantId, async (tx) => {
        const columns = { id: findings.id, path: findings.path };
        const closed = await tx
          .selectDistinct(columns)
          .from(findings)
          .innerJoin(findingEvents, eq(findingEvents.findingId, findings.id))
          .innerJoin(reviewRuns, eq(reviewRuns.id, runId))
          .where(closedSince(pullRequestId));
        const guarded = await tx
          .select(columns)
          .from(findings)
          .where(
            and(
              eq(findings.tenantId, tenantId),
              eq(findings.pullRequestId, pullRequestId),
              eq(findings.source, "self"),
              inArray(findings.ruleCategory, [...PROTECTED_CATEGORIES]),
            ),
          );
        return [
          ...closed.map(({ id, path }) => ({
            id,
            path: path ?? undefined,
            why: "closed" as const,
          })),
          ...guarded.map(({ id, path }) => ({
            id,
            path: path ?? undefined,
            why: "protected" as const,
          })),
        ];
      });
    },
    unlinkedFindings: (pullRequestId) => unlinkedFindings(db, tenantId, { id: pullRequestId }),
    linkComments: (links, tried) => linkFindingComments(db, tenantId, links, tried),
    markOutdated: (ids, sha) => moveStatus(ids, "open", "outdated", "outdated", sha),
    reopen: (ids, sha) => moveStatus(ids, "outdated", "open", "raised", sha),
    async syncThreads(pullRequestId, threads, sha) {
      const ids = (resolved: boolean) =>
        threads.flatMap((thread) =>
          thread.resolved === resolved && thread.firstCommentId !== undefined
            ? [thread.firstCommentId]
            : [],
        );
      const resolvedIds = ids(true);
      const unresolvedIds = ids(false);
      if (resolvedIds.length === 0 && unresolvedIds.length === 0) {
        return { resolved: 0, unresolved: 0 };
      }
      return withTenant(db, tenantId, async (tx) => {
        const move = async (
          commentIds: number[],
          from: ("open" | "outdated" | "resolved_by_human")[],
          to: "open" | "resolved_by_human",
          type: "resolved" | "unresolved",
        ) => {
          if (commentIds.length === 0) return 0;
          const rows = await tx
            .update(findings)
            .set({
              status: to,
              // Open again after a person resolved it (NIC-1140): any earlier fix claim is spent,
              // and so is what a recheck said before (NIC-2353).
              ...(to === "open"
                ? {
                    fixClaimedAt: null,
                    fixClaimedBy: null,
                    fixClaimCheckedSha: null,
                    recheckReason: null,
                  }
                : {}),
              updatedAt: now(),
            })
            .where(
              and(
                eq(findings.tenantId, tenantId),
                eq(findings.pullRequestId, pullRequestId),
                eq(findings.source, "self"),
                inArray(findings.status, from),
                inArray(findings.githubCommentId, commentIds),
              ),
            )
            .returning({ id: findings.id, commentId: findings.githubCommentId });
          if (rows.length > 0) {
            await tx.insert(findingEvents).values(
              rows.map((row) => ({
                tenantId,
                findingId: row.id,
                type,
                actor: "human",
                sha,
                githubCommentId: row.commentId,
              })),
            );
          }
          return rows.length;
        };
        const resolved = await move(
          resolvedIds,
          ["open", "outdated"],
          "resolved_by_human",
          "resolved",
        );
        // Unresolved again: open again (the next follow decides whether its line still stands).
        // Only findings a resolved thread closed: a thread that's unresolved now may never have
        // been resolved, so findings closed after a reply are reopened only by the unresolve
        // webhook itself (`followThread`).
        const unresolved = await move(unresolvedIds, ["resolved_by_human"], "open", "unresolved");
        return { resolved, unresolved };
      });
    },
    async escalate(changes, sha) {
      if (changes.length === 0) return;
      await withTenant(db, tenantId, async (tx) => {
        for (const { id, severity } of changes) {
          // Upwards only: from a less severe level than the new one.
          const lower = SEVERITIES.slice(severityRank(severity) + 1);
          if (lower.length === 0) continue;
          const rows = await tx
            .update(findings)
            .set({ severity, updatedAt: now() })
            .where(
              and(
                eq(findings.tenantId, tenantId),
                eq(findings.id, id),
                eq(findings.status, "open"),
                inArray(findings.severity, lower),
              ),
            )
            .returning({ id: findings.id });
          if (rows.length === 0) continue;
          await tx
            .insert(findingEvents)
            .values({ tenantId, findingId: id, type: "escalated", actor: "self", sha });
        }
      });
    },
    async closeForReply(findingId, status, reply, sha) {
      return withTenant(db, tenantId, async (tx) => {
        const [row] = await tx
          .update(findings)
          .set({ status, updatedAt: now() })
          .where(
            and(
              eq(findings.tenantId, tenantId),
              eq(findings.id, findingId),
              inArray(findings.status, ["open", "outdated"]),
            ),
          )
          .returning({ id: findings.id });
        if (row === undefined) return false;
        await tx.insert(findingEvents).values({
          tenantId,
          findingId,
          // A declined finding is the person's decision; fixed and disputed are ours, on the
          // judge's answer and the checks around it.
          type: status === "disputed" ? "dispute_answered" : status,
          actor: status === "declined" ? "human" : "self",
          actorLogin: reply.login,
          sha,
          githubCommentId: reply.commentId,
        });
        return true;
      });
    },
    async closeFixed(findingId, sha) {
      return withTenant(db, tenantId, async (tx) => {
        const [row] = await tx
          .update(findings)
          .set({ status: "fixed", updatedAt: now() })
          .where(
            and(
              eq(findings.tenantId, tenantId),
              eq(findings.id, findingId),
              inArray(findings.status, ["open", "outdated"]),
            ),
          )
          .returning({ id: findings.id, commentId: findings.githubCommentId });
        if (row === undefined) {
          // Closed already: ours if it's `fixed` by our own event at this commit, the recheck's
          // (no person's login: a judged fix carries the replier's).
          const [ours] = await tx
            .select({ id: findingEvents.id })
            .from(findingEvents)
            .innerJoin(findings, eq(findings.id, findingEvents.findingId))
            .where(
              and(
                eq(findingEvents.tenantId, tenantId),
                eq(findings.tenantId, tenantId),
                eq(findingEvents.findingId, findingId),
                eq(findings.status, "fixed"),
                eq(findingEvents.type, "fixed"),
                eq(findingEvents.actor, "self"),
                eq(findingEvents.sha, sha),
                isNull(findingEvents.actorLogin),
              ),
            )
            .limit(1);
          return ours === undefined ? "theirs" : "ours";
        }
        // Ours, on the recheck's verdict and the checks around it: no person's reply.
        await tx.insert(findingEvents).values({
          tenantId,
          findingId,
          type: "fixed",
          actor: "self",
          sha,
          githubCommentId: row.commentId,
        });
        return "closed" as const;
      });
    },
    async recordReply(findingId, type, commentId, sha) {
      await withTenant(db, tenantId, async (tx) => {
        await tx
          .insert(findingEvents)
          .values({ tenantId, findingId, type, actor: "self", sha, githubCommentId: commentId });
      });
    },
    async clearFixClaims(claims) {
      if (claims.length === 0) return;
      await withTenant(db, tenantId, async (tx) => {
        for (const claim of claims) {
          await tx
            .update(findings)
            .set({
              fixClaimedAt: null,
              fixClaimedBy: null,
              fixClaimCheckedSha: null,
              updatedAt: now(),
            })
            .where(
              and(
                eq(findings.tenantId, tenantId),
                eq(findings.id, claim.findingId),
                eq(findings.fixClaimedAt, new Date(claim.fixClaimedAt)),
              ),
            );
        }
      });
    },
    async markFixClaimsChecked(claims, headSha) {
      if (claims.length === 0) return;
      await withTenant(db, tenantId, async (tx) => {
        for (const claim of claims) {
          await tx
            .update(findings)
            .set({ fixClaimCheckedSha: headSha, updatedAt: now() })
            .where(
              and(
                eq(findings.tenantId, tenantId),
                eq(findings.id, claim.findingId),
                eq(findings.fixClaimedAt, new Date(claim.fixClaimedAt)),
              ),
            );
        }
      });
    },
    async fixedCommentIds(pullRequestId) {
      return withTenant(db, tenantId, async (tx) => {
        const rows = await tx
          .select({ id: findings.githubCommentId })
          .from(findings)
          .where(
            and(
              eq(findings.tenantId, tenantId),
              eq(findings.pullRequestId, pullRequestId),
              eq(findings.source, "self"),
              eq(findings.status, "fixed"),
            ),
          );
        return rows.flatMap((row) => (row.id === null ? [] : [row.id]));
      });
    },
    async disputesAnswered(ids) {
      if (ids.length === 0) return new Set();
      return withTenant(db, tenantId, async (tx) => {
        const rows = await tx
          .selectDistinct({ id: findingEvents.findingId })
          .from(findingEvents)
          .where(
            and(
              eq(findingEvents.tenantId, tenantId),
              inArray(findingEvents.findingId, [...ids]),
              eq(findingEvents.type, "dispute_answered"),
            ),
          );
        return new Set(rows.map((row) => row.id));
      });
    },
  };

  /** Moves findings still in status `from` to `to`, with an event for each one that moved. */
  async function moveStatus(
    ids: readonly string[],
    from: "open" | "outdated",
    to: "open" | "outdated",
    event: "outdated" | "raised",
    sha: string,
  ): Promise<void> {
    if (ids.length === 0) return;
    await withTenant(db, tenantId, async (tx) => {
      for (let i = 0; i < ids.length; i += INSERT_CHUNK) {
        const rows = await tx
          .update(findings)
          .set({
            status: to,
            // Reopened: what a recheck said before is spent (NIC-2353).
            ...(to === "open" ? { recheckReason: null } : {}),
            updatedAt: now(),
          })
          .where(
            and(
              eq(findings.tenantId, tenantId),
              inArray(findings.id, ids.slice(i, i + INSERT_CHUNK)),
              eq(findings.status, from),
            ),
          )
          .returning({ id: findings.id });
        if (rows.length === 0) continue;
        await tx
          .insert(findingEvents)
          .values(
            rows.map((row) => ({ tenantId, findingId: row.id, type: event, actor: "self", sha })),
          );
      }
    });
  }
}

/** Writes a gzip tarball of `dir`, hidden files included. */
export function tarArchive(dir: string, archive: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn("tar", ["-czf", archive, "-C", dir, "."], {
      stdio: ["ignore", "ignore", "pipe"],
    });
    let stderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      if (stderr.length < 2000) stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`tar exited with ${code}: ${stderr.trim().slice(0, 500)}`));
    });
  });
}

/**
 * The control task's real dependencies: S3, Step Functions, the database and GitHub as the App.
 * `close` ends the database pool.
 */
export async function awsControlDeps(
  env: ControlEnv,
  options: {
    /**
     * The deploy file's runtime settings (`readRuntimeFile`), with the overrides put on top
     * here, once the database is open (NIC-1408): `runtime` in the result.
     */
    runtimeFile: Record<string, unknown>;
    embeddings?: EmbeddingsSettings;
    /** The provider and its key's secret; the runtime settings give the rest. */
    tickets?: TicketSettings;
    bootstrapMaxCostUsd?: number;
    /**
     * The SSM parameter holding the dashboard's origin (`LGTMOOSE_DASHBOARD_ORIGIN_PARAMETER`),
     * when the dashboard is deployed: the credentials notice links its Contributors page.
     */
    dashboardOriginParameter?: string;
    /** Where a batch's shared attempts start (`firstSharedFor`). Left out, 1. */
    firstShared?: number;
    /** Tenant ID scoping Postgres + S3 + KMS operations; defaults to `DEFAULT_TENANT_ID`. */
    tenantId?: string;
  },
): Promise<ControlDeps & { runtime: RuntimeConfig; close(): Promise<void> }> {
  const tenantId = options.tenantId ?? DEFAULT_TENANT_ID;
  assertTenantId(tenantId);
  const secrets = new SecretsManagerClient({});
  const app = parseSecret(
    appSecretSchema,
    await readSecret(secrets, env.githubAppSecretArn),
    "GitHub App",
  );
  const database = parseSecret(
    databaseSecretSchema,
    await readSecret(secrets, env.databaseSecretArn),
    "database",
  );
  const pool = new pg.Pool({
    host: database.host,
    port: database.port,
    user: database.username,
    password: database.password,
    database: env.databaseName,
    ssl: databaseTls(env.databaseCaFile),
    max: 2,
  });
  onDroppedConnection(pool, (error) =>
    log("database connection dropped", { error: error.message }),
  );
  const s3Client =
    env.tenantRoleArn !== undefined && tenantId !== DEFAULT_TENANT_ID
      ? new S3Client({
          credentials: await assumeTenantRole(new STSClient({}), {
            roleArn: env.tenantRoleArn,
            tenantId,
          }),
        })
      : new S3Client({});
  const store = s3ArtifactStore(s3Client, env.artifactBucket, {
    tenantId,
    ...(env.artifactKmsKeyId === undefined ? {} : { kmsKeyId: env.artifactKmsKeyId }),
  });
  const db = drizzle({ client: pool });
  // Runtime settings (NIC-1408): read once, as the task starts, so a change applies to the next.
  const overrides = await readSettingOverrides(db as unknown as Database, tenantId);
  const cloud = isCloudModeEnv(process.env) || tenantId !== DEFAULT_TENANT_ID;
  const resolvedTickets = await resolveRunTicketSettings({
    db: db as unknown as Parameters<typeof resolveRunTicketSettings>[0]["db"],
    tenantId,
    cloud,
    deployTickets: options.tickets,
    runtimeFile: options.runtimeFile,
    overrides,
  });
  const runtime = resolvedTickets.runtime;
  const rawRulepacks = overrides["onboarding.rulepacks"];
  const defaultRulepacks = Array.isArray(rawRulepacks)
    ? rawRulepacks.filter((id): id is string => typeof id === "string" && id.trim().length > 0)
    : undefined;
  const bedrock = new BedrockRuntimeClient({});
  const embedder = await embedderFor(options.embeddings ?? { provider: "none" }, {
    bedrock: () => async (modelId, body) => {
      const reply = await bedrock.send(
        new InvokeModelCommand({
          modelId,
          body,
          contentType: "application/json",
          accept: "application/json",
        }),
      );
      return new TextDecoder().decode(reply.body);
    },
    // A plain-text key: never echoed.
    secret: async (arn) => {
      const { SecretString } = await secrets.send(new GetSecretValueCommand({ SecretId: arn }));
      if (!SecretString) throw new Error(`Secret ${arn} has no string value.`);
      return SecretString;
    },
  });
  const kms = resolvedTickets.tenantSecretUsed ? new KMSClient({}) : undefined;
  // Ticket coverage: the provider's key is read here, in the control task, on first use only.
  const tickets = ticketSourceFor(resolvedTickets.ticketSettings, async (arn) => {
    if (resolvedTickets.tenantSecretUsed) {
      return readTenantTicketSecret({ secrets, kms, tenantId, secretArn: arn });
    }
    const { SecretString } = await secrets.send(new GetSecretValueCommand({ SecretId: arn }));
    if (!SecretString) throw new Error(`Secret ${arn} has no string value.`);
    return SecretString;
  });
  // The App's slug, read once with the App's own JWT.
  return {
    ...controlDepsFor({
      app,
      db,
      store,
      tokens: sfnTaskTokens(new SFNClient({})),
      shadow: runtime.shadow,
      fullBeforeApproval: runtime.fullBeforeApproval,
      ...(defaultRulepacks === undefined || defaultRulepacks.length === 0
        ? {}
        : { defaultRulepacks }),
      embedder,
      ...(tickets === undefined ? {} : { tickets }),
      maxPendingLearnings: runtime.learnings.maxPendingPerAuthor,
      ...(options.bootstrapMaxCostUsd === undefined
        ? {}
        : { bootstrapMaxCostUsd: options.bootstrapMaxCostUsd }),
      repeatThreshold: runtime.learnings.repeatThreshold,
      budgets: budgetsWithOverrides(
        budgetsSchema.parse(options.runtimeFile.budgets ?? {}),
        overrides,
        cloud,
      ),
      // Check runs that name the handle, and a bootstrap's handles (NIC-1470: a runtime setting).
      commandAliases: runtime.commandAliases,
      ...(options.firstShared === undefined ? {} : { firstShared: options.firstShared }),
      providers: runtime.providers,
      tenantId,
    }),
    // A verify run's environment (NIC-1398), read here in prepare: the run task has no role.
    readVerifyEnvironment: async (name) => {
      const { SecretString } = await secrets.send(new GetSecretValueCommand({ SecretId: name }));
      // `lgtmoose verify env set` stores a string; anything else isn't an environment.
      return SecretString ?? "";
    },
    // Its settings in SSM and its secret variables' names (NIC-1910): prepare reads each
    // secret variable with `readVerifyEnvironment`, by its own secret's name.
    verifyVariables: awsVerifyVariableSources(
      secrets,
      new SSMClient({}),
      process.env.AWS_REGION ?? "the deployment's region",
    ),
    // The planner's sign-in names (NIC-1874): the secret's tags, and the secret variables'
    // names (NIC-1910), never a value.
    verifyLoginNames: secretsManagerLoginNames(
      secrets,
      process.env.AWS_REGION ?? "the deployment's region",
      log,
    ),
    // The access gate describes people's secrets, never reads them.
    authorCredentials: awsAuthorCredentials((command) => secrets.send(command)),
    ...(options.dashboardOriginParameter === undefined
      ? {}
      : { dashboardUrl: dashboardOrigin(options.dashboardOriginParameter) }),
    runtime,
    close: () => pool.end(),
  };
}

/** How long the dashboard's origin may take to read: the notice goes without its link after. */
export const DASHBOARD_ORIGIN_TIMEOUT_MS = 3_000;

/**
 * The dashboard's origin from its SSM parameter, read once (and again after a failure). A read
 * that takes longer than `timeoutMs` is given up, so a slow SSM never holds up the prepare step.
 */
export function dashboardOrigin(
  name: string,
  ssm: Pick<SSMClient, "send"> = new SSMClient({}),
  timeoutMs = DASHBOARD_ORIGIN_TIMEOUT_MS,
): () => Promise<string | undefined> {
  let once: Promise<string | undefined> | undefined;
  return () => {
    if (once !== undefined) return once;
    const read = ssm
      .send(new GetParameterCommand({ Name: name }), {
        abortSignal: AbortSignal.timeout(timeoutMs),
      })
      .then((reply) => reply.Parameter?.Value?.trim() || undefined);
    once = read;
    // Attached once, as it's made: a failed read is forgotten, unless a newer one took its place.
    read.catch(() => {
      if (once === read) once = undefined;
    });
    return read;
  };
}

/** What `controlDepsFor` builds the control task's dependencies from. */
export interface ControlParts {
  app: { appId: number; privateKey: string };
  db: PgDatabase<PgQueryResultHKT>;
  store: ControlDeps["store"];
  tokens: TaskTokens;
  shadow: boolean;
  defaultRulepacks?: readonly string[];
  /** `fullBeforeApproval` (NIC-2610); left out, always. */
  fullBeforeApproval?: FullBeforeApproval;
  embedder: Parameters<typeof learningsRetriever>[1];
  tickets?: NonNullable<ControlDeps["tickets"]>;
  /** `learnings.maxPendingPerAuthor`; left out, the policy's default. */
  maxPendingLearnings?: number;
  /** `learnings.bootstrapMaxCostUsd`; left out, `BOOTSTRAP_DEFAULTS.maxCostUsd`. */
  bootstrapMaxCostUsd?: number;
  /** `learnings.repeatThreshold` (NIC-1081); left out, the default. */
  repeatThreshold?: number;
  /**
   * The deploy config's `budgets` with their overrides (NIC-1079, NIC-1408); left out, no caps,
   * but spend is still recorded.
   */
  budgets?: ResolvedBudgets;
  /** `commandAliases` (NIC-1119): a check run names the first when the App's slug can't be read. */
  commandAliases?: readonly string[];
  /** Where a batch's shared attempts start (`firstSharedFor`). Left out, 1. */
  firstShared?: number;
  /** The runtime settings' `providers`: who pays for each, and the models that price its spend. */
  providers?: RuntimeConfig["providers"];
  /** Tenant ID scoping database operations; defaults to `DEFAULT_TENANT_ID`. */
  tenantId?: string;
  /** True when running in multi-tenant Cloud mode (`NIC-1569`). */
  multiTenant?: boolean;
}

/**
 * The control task's dependencies from its parts: GitHub as the App, the database's stores and
 * the artifact store. AWS (`awsControlDeps`) and the docker compose runner build the parts
 * their own way and share the rest.
 */
export function controlDepsFor(parts: ControlParts): ControlDeps {
  const { app, db, store, embedder, tickets, maxPendingLearnings } = parts;
  const tenantId = parts.tenantId ?? DEFAULT_TENANT_ID;
  assertTenantId(tenantId);
  const options = { shadow: parts.shadow };
  const learningStore = drizzleLearningStore(db, undefined, tenantId);

  let slugOnce: Promise<string> | undefined;
  const slug = () => {
    slugOnce ??= new GitHubClient({
      token: async () => appJwt(app.appId, app.privateKey),
      timeoutMs: GITHUB_TIMEOUT_MS,
    })
      .request<{ slug?: unknown }>("GET", "/app")
      .then((reply) => {
        if (typeof reply.slug !== "string") throw new Error("GET /app returned no slug.");
        return reply.slug;
      });
    slugOnce.catch(() => {
      slugOnce = undefined;
    });
    return slugOnce;
  };

  return {
    store,
    tenantId,
    ...(parts.multiTenant === true || tenantId !== DEFAULT_TENANT_ID ? { multiTenant: true } : {}),
    runs: drizzleRunStore(db, undefined, tenantId),
    findings: drizzleFindingStore(db, undefined, tenantId),
    namedChecks: drizzleNamedCheckStore(db, tenantId),
    verifyRuns: drizzleVerifyRunStore(db, undefined, tenantId),
    verifyFindings: drizzleVerifyFindingStore(db, undefined, tenantId),
    tokens: parts.tokens,
    ...(parts.commandAliases === undefined ? {} : { commandAliases: parts.commandAliases }),
    shadow: parts.shadow,
    ...(parts.defaultRulepacks === undefined ? {} : { defaultRulepacks: parts.defaultRulepacks }),
    ...(parts.fullBeforeApproval === undefined
      ? {}
      : { fullBeforeApproval: parts.fullBeforeApproval }),
    ...(parts.firstShared === undefined ? {} : { firstShared: parts.firstShared }),
    ...(parts.providers === undefined ? {} : { providers: parts.providers }),
    async github(installationId) {
      const token = installationTokenProvider({
        appId: app.appId,
        privateKey: app.privateKey,
        installationId,
        timeoutMs: GITHUB_TIMEOUT_MS,
      });
      // Bounded well under the post step's heartbeat timeout: a hung write fails the attempt.
      const client = new GitHubClient({ token, timeoutMs: GITHUB_TIMEOUT_MS });
      return {
        reader: githubPullReader((path) => client.request("GET", path)),
        appId: app.appId,
        slug,
        permission: (target, login) => collaboratorPermission(client, target, login, log),
        latestActivity: (target, branch) => latestBranchActivity(client, target, branch),
        // GitHub Apps can call GraphQL with the installation token.
        threads: graphQlThreadReader(
          (query, variables) => client.graphql(query, variables),
          (errors) => log("review threads partly unread", { errors }),
        ),
        reviewComments: (target) =>
          pullReviewComments(client, {
            owner: target.owner,
            repo: target.repo,
            pull: target.number,
          }),
        conversation: options.shadow
          ? {
              async reply(target, commentId, body) {
                log("shadow: reply not posted", { pr: target.number, commentId, body });
              },
              async comment(target, body) {
                log("shadow: comment not posted", { pr: target.number, body });
              },
              async resolveThread(threadId) {
                log("shadow: review thread not resolved", { threadId });
              },
            }
          : {
              async reply(target, commentId, body) {
                await client.request(
                  "POST",
                  `${repoPath(target)}/pulls/${target.number}/comments/${commentId}/replies`,
                  { body },
                );
              },
              async comment(target, body) {
                await client.request(
                  "POST",
                  `${repoPath(target)}/issues/${target.number}/comments`,
                  { body },
                );
              },
              resolveThread: (threadId) =>
                resolveReviewThread(
                  (query, variables) => client.graphql(query, variables),
                  threadId,
                ),
            },
        token,
        poster: (runId, pull) =>
          options.shadow
            ? new ShadowPoster({
                store: { put: (key, body) => store.putText(key, body) },
                runId,
                log,
                labelReader: new GitHubLabelClient(client, pull),
              })
            : new GitHubPoster(client, {
                appId: app.appId,
                // Its bot is `<slug>[bot]`: how its own reviews are told from others'.
                appSlug: slug,
                log,
              }),
      };
    },
    clone: cloneAtSha,
    cloneUrl: githubCloneUrl,
    async workDir() {
      const dir = await mkdtemp(join(process.env.TMPDIR ?? tmpdir(), "lgtmoose-"));
      return { dir, remove: () => rm(dir, { recursive: true, force: true }) };
    },
    archive: tarArchive,
    log,
    replies: drizzleReplyStore(db, undefined, tenantId),
    async proposeLearning(installationId, proposal) {
      const client = new GitHubClient({
        token: installationTokenProvider({
          appId: app.appId,
          privateKey: app.privateKey,
          installationId,
          timeoutMs: GITHUB_TIMEOUT_MS,
        }),
        timeoutMs: GITHUB_TIMEOUT_MS,
      });
      const [owner = "", name = ""] = proposal.repo.split("/");
      const result = await proposeLearning(
        {
          store: learningStore,
          permissions: (_repo, login) =>
            collaboratorPermission(client, { owner, repo: name }, login, log),
          orgRoles: (org, login) => orgRole(client, org, login, log),
          ...(maxPendingLearnings === undefined
            ? {}
            : { maxPendingPerAuthor: maxPendingLearnings }),
        },
        // A repo-wide convention from the person's reason, as `learn:` makes by default.
        { kind: "convention", text: proposal.text, scope: { level: "repo" } },
        {
          repo: proposal.repo,
          pr: proposal.prNumber,
          commentId: proposal.commentId,
          author: proposal.author,
        },
      );
      log("learning proposed from a reply", {
        commentId: proposal.commentId,
        outcome: result.outcome,
        ...(result.outcome === "refused" ? { reason: result.reason } : {}),
      });
    },
    learnings: learningsRetriever(learningStore, embedder, log),
    outcomes: outcomeLearner({
      db,
      learnings: learningStore,
      client: (installationId) =>
        new GitHubClient({
          token: installationTokenProvider({
            appId: app.appId,
            privateKey: app.privateKey,
            installationId,
            timeoutMs: GITHUB_TIMEOUT_MS,
          }),
          timeoutMs: GITHUB_TIMEOUT_MS,
        }),
      ...(maxPendingLearnings === undefined ? {} : { maxPendingPerAuthor: maxPendingLearnings }),
      ...(parts.repeatThreshold === undefined ? {} : { repeatThreshold: parts.repeatThreshold }),
      tenantId,
      log,
    }),
    ...(tickets === undefined ? {} : { tickets }),
    bootstrap: {
      store: drizzleBootstrapStore(db, undefined, tenantId),
      async github(installationId) {
        const client = new GitHubClient({
          token: installationTokenProvider({
            appId: app.appId,
            privateKey: app.privateKey,
            installationId,
            timeoutMs: GITHUB_TIMEOUT_MS,
          }),
          timeoutMs: GITHUB_TIMEOUT_MS,
        });
        return githubBootstrap(client, log);
      },
      learnings: learningStore,
      maxCostUsd: parts.bootstrapMaxCostUsd ?? BOOTSTRAP_DEFAULTS.maxCostUsd,
      // A bootstrap leaves out commands to these; without the slug, the aliases still count.
      handles: async () => [
        ...(await slug().then(
          (name) => [name],
          (error: unknown) => {
            log("bootstrap app slug unread, using the aliases", {
              error: error instanceof Error ? error.name : "unknown",
            });
            return [];
          },
        )),
        ...(parts.commandAliases ?? []),
      ],
      ownLogin: () =>
        slug().then(
          (name) => `${name}[bot]`,
          () => undefined,
        ),
    },
    spend: {
      store: postgresSpend(db as unknown as Parameters<typeof postgresSpend>[0], tenantId),
      budgets: parts.budgets?.budgets ?? budgetsSchema.parse({}),
      multiTenant: parts.budgets?.multiTenant === true,
      ...(parts.providers === undefined ? {} : { providers: parts.providers }),
      ...(parts.firstShared === undefined ? {} : { firstShared: parts.firstShared }),
      tenantBudgets: () => getTenantBudgetConfig(db, tenantId, parts.budgets?.tenantBounds),
      tenantUsage: async (at) => {
        const pgDb = db as unknown as Database;
        const [ledger, rollups] = await Promise.all([
          postgresSpend(pgDb, tenantId).dayTotals(at),
          tenantUsageRollups(pgDb, at, tenantId),
        ]);
        return {
          dayUsd: ledger.dayUsd,
          monthUsd: ledger.monthUsd,
          dayReviewUnits: rollups.day.reviewUnits,
          monthReviewUnits: rollups.month.reviewUnits,
        };
      },
    },
    checksWaits: drizzleChecksWaits(db, tenantId),
  };
}
