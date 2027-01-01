import { SendMessageCommand, type SQSClient } from "@aws-sdk/client-sqs";
import { fifoId } from "@lgtmoose/core";
import { StartExecutionCommand, StopExecutionCommand, type SFNClient } from "@aws-sdk/client-sfn";
import {
  DEFAULT_TENANT_ID,
  assertTenantId,
  dispatchedExecutions,
  findingEvents,
  findings,
  pullRequestDispatches,
  pullRequests,
  reviewRuns,
  settleExecutionPoolReservationInTx,
  syncInstallationRepositories,
  updateTenantLifecycleStatus,
  upsertTenantFromInstallation,
  withTenant,
  type Database,
} from "@lgtmoose/db";
import { and, asc, eq, gte, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import { added, asksFor, carriedSchema, type Carried } from "./job.js";
import type { Db } from "./database.js";
import { log } from "./log.js";
import { describeDelivery, describeStatus, errorName } from "./sfn.js";
import type {
  DispatchDeps,
  DispatchStore,
  Executions,
  InstallationProvisioningStore,
} from "./dispatch.js";
import type { ChecksWait, ChecksWaitStore } from "./ports.js";
import { needsTrustedResolver } from "./thread-policy.js";
import { conversationGroupId } from "./verify-after-review-job.js";

/** `arn:…:states:region:account:stateMachine:Name` → `…:execution:Name:<name>`. */
export function executionArnOf(stateMachineArn: string, name: string): string {
  return `${stateMachineArn.replace(":stateMachine:", ":execution:")}:${name}`;
}

/** The review state machine over Step Functions. */
export function sfnExecutions(
  client: Pick<SFNClient, "send">,
  stateMachineArn: string,
): Executions {
  return {
    arnOf: (name) => executionArnOf(stateMachineArn, name),
    async start(name, input) {
      try {
        await client.send(
          new StartExecutionCommand({ stateMachineArn, name, input: JSON.stringify(input) }),
        );
        return { started: true };
      } catch (error) {
        if (errorName(error) !== "ExecutionAlreadyExists") throw error;
        return { started: false };
      }
    },
    status: (executionArn) => describeStatus(client, executionArn),
    deliveryOf: (executionArn) => describeDelivery(client, executionArn),
    async stop(executionArn, cause) {
      try {
        await client.send(new StopExecutionCommand({ executionArn, cause }));
      } catch (error) {
        // Recorded before it was started, and the start failed; or it has already ended.
        const status = await describeStatus(client, executionArn);
        if (status === "RUNNING") throw error;
      }
    },
  };
}

/**
 * Sends a message that isn't a valid job to the job queue's dead-letter queue (FIFO), with why.
 * The message ID dedupes a redelivered copy.
 */
export function sqsDeadLetter(
  client: Pick<SQSClient, "send">,
  queueUrl: string,
): DispatchDeps["deadLetter"] {
  return async (record, reason) => {
    await client.send(
      new SendMessageCommand({
        QueueUrl: queueUrl,
        MessageBody: record.body,
        MessageGroupId: record.attributes?.MessageGroupId ?? "invalid",
        MessageDeduplicationId: record.messageId,
        MessageAttributes: {
          reason: { DataType: "String", StringValue: reason.slice(0, 1000) },
        },
      }),
    );
  };
}

/**
 * Forwards comment jobs to the conversation queue (FIFO): in the PR's message group, so a PR's
 * comments are handled in order, and deduplicated on the delivery ID. A check's re-run names no
 * PR: its group is its commit. A clean review's verify job has its own (NIC-1987).
 */
export function sqsConversationQueue(
  client: Pick<SQSClient, "send">,
  queueUrl: string,
): NonNullable<DispatchDeps["conversation"]> {
  return {
    async send(job) {
      await client.send(
        new SendMessageCommand({
          QueueUrl: queueUrl,
          MessageBody: JSON.stringify(job),
          MessageGroupId: fifoId(conversationGroupId(job)),
          MessageDeduplicationId: fifoId(job.deliveryId),
        }),
      );
    },
  };
}

const lower = (repo: string) => repo.toLowerCase();

/** A stored request (NIC-1204), or undefined for none or one this version can't read. */
export function readRequest(stored: unknown): Carried | undefined {
  const parsed = carriedSchema.safeParse(stored);
  if (!parsed.success) return undefined;
  const { command, labels, conversation, answersOnly, fullForApproval, baseChanged } = parsed.data;
  const carried: Carried = {
    ...(command === undefined ? {} : { command }),
    labels,
    ...(conversation === true ? { conversation } : {}),
    ...(answersOnly === true ? { answersOnly } : {}),
    ...(fullForApproval === true ? { fullForApproval } : {}),
    ...(baseChanged === true ? { baseChanged } : {}),
  };
  return asksFor(carried) ? carried : undefined;
}

/** How long after its run was superseded a command still goes on: a late push, or a reconciled one. */
const SUPERSEDED_MS = 60 * 60_000;

/** The dispatcher's tables, and `review_runs` for the runs of the executions it stops. */
export function drizzleDispatchStore(
  db: Db,
  now: () => Date = () => new Date(),
  tenantId: string = DEFAULT_TENANT_ID,
): DispatchStore {
  assertTenantId(tenantId);
  return {
    async latest(repo, number) {
      return withTenant(db, tenantId, async (tx) => {
        const [row] = await tx
          .select()
          .from(pullRequestDispatches)
          .where(
            and(
              eq(pullRequestDispatches.tenantId, tenantId),
              eq(pullRequestDispatches.repo, lower(repo)),
              eq(pullRequestDispatches.number, number),
            ),
          );
        return row === undefined
          ? undefined
          : {
              eventAt: row.lastEventAt,
              closed: row.closedAt !== null,
              ...(row.lastEventHead === null ? {} : { headSha: row.lastEventHead }),
            };
      });
    },
    async advance(repo, number, eventAt, closed, headSha) {
      const values = {
        lastEventAt: eventAt,
        closedAt: closed ? eventAt : null,
        // An event without a head (a close, say) leaves the head the PR had.
        ...(headSha === undefined ? {} : { lastEventHead: headSha }),
      };
      await withTenant(db, tenantId, async (tx) => {
        await tx
          .insert(pullRequestDispatches)
          .values({ tenantId, repo: lower(repo), number, ...values })
          .onConflictDoUpdate({
            target: [
              pullRequestDispatches.tenantId,
              pullRequestDispatches.repo,
              pullRequestDispatches.number,
            ],
            set: { ...values, updatedAt: now() },
          });
      });
    },
    async record(repo, number, execution) {
      const { poolReservedUnits, poolOverageUnits, poolBillingPeriod, ...rest } = execution;
      await withTenant(db, tenantId, async (tx) => {
        await tx
          .insert(dispatchedExecutions)
          .values({
            tenantId,
            repo: lower(repo),
            number,
            ...rest,
            ...(poolReservedUnits === undefined
              ? {}
              : { poolReservedUnits: poolReservedUnits.toFixed(4) }),
            ...(poolOverageUnits === undefined
              ? {}
              : { poolOverageUnits: poolOverageUnits.toFixed(4) }),
            ...(poolBillingPeriod === undefined ? {} : { poolBillingPeriod }),
          })
          // Recorded again (a job whose start is a duplicate of it): left as it is.
          .onConflictDoNothing();
      });
    },
    async carry(executionArn, carried) {
      if (!asksFor(carried)) return;
      // `added`: the stronger command, the stored one on a tie, and the stored labels first,
      // then the new ones, at most five (NIC-1204). A stored value this version can't read is
      // replaced, with a warning once the write is in.
      const outcome = await withTenant(db, tenantId, async (tx) => {
        const [row] = await tx
          .select({ merged: dispatchedExecutions.mergedRequest })
          .from(dispatchedExecutions)
          .where(
            and(
              eq(dispatchedExecutions.tenantId, tenantId),
              eq(dispatchedExecutions.executionArn, executionArn),
            ),
          )
          .for("update");
        if (row === undefined) return undefined;
        const unreadable = row.merged !== null && !carriedSchema.safeParse(row.merged).success;
        const stored = readRequest(row.merged);
        const { carried: merged, dropped } =
          stored === undefined ? { carried, dropped: [] } : added(stored, carried);
        await tx
          .update(dispatchedExecutions)
          .set({ mergedRequest: merged })
          .where(
            and(
              eq(dispatchedExecutions.tenantId, tenantId),
              eq(dispatchedExecutions.executionArn, executionArn),
            ),
          );
        return { unreadable, dropped };
      });
      if (outcome?.unreadable === true) {
        log("merged request unreadable, replaced", { level: "warn", executionArn });
      }
      if (outcome !== undefined && outcome.dropped.length > 0) {
        log("carried labels dropped at the cap", { executionArn, dropped: outcome.dropped });
      }
    },
    async noteDelivery(repo, number, deliveryId) {
      const deliveries = pullRequestDispatches.commandDeliveries;
      await withTenant(db, tenantId, async (tx) => {
        await tx
          .update(pullRequestDispatches)
          // The newest 50: appended, then cut from the front.
          .set({
            commandDeliveries: sql`(array_append(coalesce(${deliveries}, '{}'::text[]), ${deliveryId}::text))[greatest(1, coalesce(cardinality(${deliveries}), 0) + 1 - 49):]`,
          })
          .where(
            and(
              eq(pullRequestDispatches.tenantId, tenantId),
              eq(pullRequestDispatches.repo, lower(repo)),
              eq(pullRequestDispatches.number, number),
            ),
          );
      });
    },
    async startedFor(repo, number, deliveryId) {
      return withTenant(db, tenantId, async (tx) => {
        const [noted] = await tx
          .select({ number: pullRequestDispatches.number })
          .from(pullRequestDispatches)
          .where(
            and(
              eq(pullRequestDispatches.tenantId, tenantId),
              eq(pullRequestDispatches.repo, lower(repo)),
              eq(pullRequestDispatches.number, number),
              sql`${deliveryId}::text = any(${pullRequestDispatches.commandDeliveries})`,
            ),
          )
          .limit(1);
        return noted !== undefined;
      });
    },
    async runState(executionArn) {
      return withTenant(db, tenantId, async (tx) => {
        const [row] = await tx
          .select({
            status: reviewRuns.status,
            reviewsCode: reviewRuns.reviewsCode,
            repliesTakenAt: reviewRuns.repliesTakenAt,
          })
          .from(reviewRuns)
          .where(and(eq(reviewRuns.tenantId, tenantId), eq(reviewRuns.executionArn, executionArn)))
          .limit(1);
        if (row === undefined) return "preparing";
        if (row.status === "succeeded" || row.status === "covered") return "reviewing";
        // Not `failed`: the failure path (`fail`) marks the run failed and posts nothing after, so
        // an execution still RUNNING with a failed run is only ending. A running run once it's
        // planned: reviewing code (an empty plan still is), or only judging replies and answering
        // explains. One still preparing may yet be turned away by its trigger, or take the PR's
        // replies (NIC-1209). A turned-away run (NIC-1221) is waiting, as a superseded one: it
        // reviews nothing. One not planned yet that took the PR's replies takes no more (NIC-1288).
        if (row.status === "queued") return "preparing";
        if (row.status !== "running") return "waiting";
        if (row.reviewsCode === null) return row.repliesTakenAt === null ? "preparing" : "taken";
        return row.reviewsCode ? "reviewing" : "conversation";
      });
    },
    async unstopped(repo, number) {
      return withTenant(db, tenantId, async (tx) => {
        const rows = await tx
          .select({
            executionArn: dispatchedExecutions.executionArn,
            headSha: dispatchedExecutions.headSha,
            eventAt: dispatchedExecutions.eventAt,
            request: dispatchedExecutions.request,
            merged: dispatchedExecutions.mergedRequest,
          })
          .from(dispatchedExecutions)
          .where(
            and(
              eq(dispatchedExecutions.tenantId, tenantId),
              eq(dispatchedExecutions.repo, lower(repo)),
              eq(dispatchedExecutions.number, number),
              isNull(dispatchedExecutions.stoppedAt),
            ),
          )
          // Oldest first, then the first recorded, then by ARN: the same order on every read.
          .orderBy(
            asc(dispatchedExecutions.eventAt),
            asc(dispatchedExecutions.createdAt),
            asc(dispatchedExecutions.executionArn),
          );
        return rows.map(({ request, merged, ...execution }) => {
          const own = readRequest(request);
          const others = readRequest(merged);
          return {
            ...execution,
            ...(own === undefined ? {} : { request: own }),
            ...(others === undefined ? {} : { merged: others }),
          };
        });
      });
    },
    async supersededUnplanned(executionArn) {
      const rows = await withTenant(db, tenantId, (tx) =>
        tx
          .select({ id: reviewRuns.id })
          .from(reviewRuns)
          .where(
            and(
              eq(reviewRuns.tenantId, tenantId),
              eq(reviewRuns.executionArn, executionArn),
              eq(reviewRuns.status, "superseded"),
              isNull(reviewRuns.reviewsCode),
              gte(reviewRuns.finishedAt, new Date(now().getTime() - SUPERSEDED_MS)),
            ),
          )
          .limit(1),
      );
      return rows.length > 0;
    },
    async supersedeRun(executionArn) {
      await withTenant(db, tenantId, async (tx) => {
        await tx
          .update(reviewRuns)
          .set({ status: "superseded", finishedAt: now() })
          .where(
            and(
              eq(reviewRuns.tenantId, tenantId),
              eq(reviewRuns.executionArn, executionArn),
              inArray(reviewRuns.status, ["queued", "running"]),
            ),
          );
      });
    },
    async markStopped(executionArn) {
      await withTenant(db, tenantId, async (tx) => {
        const stoppedAt = now();
        await tx
          .update(dispatchedExecutions)
          .set({ stoppedAt })
          .where(
            and(
              eq(dispatchedExecutions.tenantId, tenantId),
              eq(dispatchedExecutions.executionArn, executionArn),
            ),
          );
        await settleExecutionPoolReservationInTx(tx as unknown as Database, {
          tenantId,
          executionArn,
          actualUnits: 0,
          now: stoppedAt,
        });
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
              eq(pullRequestDispatches.repo, lower(repo)),
              eq(pullRequestDispatches.number, number),
            ),
          );
        return row?.pausedAt !== undefined && row.pausedAt !== null;
      });
    },
    async reviewed(repo, number, headSha) {
      return withTenant(db, tenantId, async (tx) => {
        const [row] = await tx
          .select({ id: reviewRuns.id })
          .from(reviewRuns)
          .innerJoin(pullRequests, eq(reviewRuns.pullRequestId, pullRequests.id))
          .where(
            and(
              eq(reviewRuns.tenantId, tenantId),
              eq(pullRequests.tenantId, tenantId),
              // The record keeps the spelling of the job that made it, not always this one's.
              sql`lower(${pullRequests.repo}) = ${lower(repo)}`,
              eq(pullRequests.number, number),
              eq(reviewRuns.headSha, headSha),
              // Covered: another run's review is on the head.
              inArray(reviewRuns.status, ["succeeded", "covered"]),
              // A run a spend cap kept batches from didn't review all of its head (NIC-1079).
              isNull(reviewRuns.spendCap),
              // Nor did one that only decided again (NIC-1206). Runs from before it was kept did.
              sql`coalesce(${reviewRuns.reviewsCode}, true)`,
            ),
          )
          .limit(1);
        return row !== undefined;
      });
    },
    async waitedForTrigger(repo, number, headSha) {
      return withTenant(db, tenantId, async (tx) => {
        const [row] = await tx
          .select({ id: reviewRuns.id })
          .from(reviewRuns)
          .innerJoin(pullRequests, eq(reviewRuns.pullRequestId, pullRequests.id))
          .where(
            and(
              eq(reviewRuns.tenantId, tenantId),
              eq(pullRequests.tenantId, tenantId),
              sql`lower(${pullRequests.repo}) = ${lower(repo)}`,
              eq(pullRequests.number, number),
              eq(reviewRuns.headSha, headSha),
              eq(reviewRuns.status, "turned_away"),
              eq(reviewRuns.turnedAway, "trigger"),
            ),
          )
          .limit(1);
        return row !== undefined;
      });
    },
    async followThread(repo, number, firstCommentId, resolved, actor) {
      // Unresolving also reopens a finding we closed after a reply and resolved the thread of
      // (fixed, disputed, declined): the person disagrees, and their latest action wins.
      const from = resolved
        ? (["open", "outdated"] as const)
        : (["resolved_by_human", "fixed", "disputed", "declined"] as const);
      return withTenant(db, tenantId, async (tx) => {
        const rows = await tx
          .select({
            id: findings.id,
            sha: findings.raisedAtSha,
            severity: findings.severity,
            ruleCategory: findings.ruleCategory,
          })
          .from(findings)
          .innerJoin(pullRequests, eq(findings.pullRequestId, pullRequests.id))
          .where(
            and(
              eq(findings.tenantId, tenantId),
              eq(pullRequests.tenantId, tenantId),
              sql`lower(${pullRequests.repo}) = ${lower(repo)}`,
              eq(pullRequests.number, number),
              eq(findings.source, "self"),
              inArray(findings.status, [...from]),
              eq(findings.githubCommentId, firstCommentId),
            ),
          );
        // A blocking or protected finding isn't cleared here: write access can't be checked
        // without GitHub. Its resolution is recorded as not counted, for the next run's sync.
        const held = resolved ? rows.filter((row) => needsTrustedResolver(row)) : [];
        const moved = rows.filter((row) => !held.includes(row));
        if (moved.length > 0) {
          await tx
            .update(findings)
            .set({
              status: resolved ? "resolved_by_human" : "open",
              // Open again (NIC-1140): any earlier fix claim is spent, and so is what a recheck
              // said before (NIC-2353).
              ...(resolved
                ? {}
                : {
                    fixClaimedAt: null,
                    fixClaimedBy: null,
                    fixClaimCheckedSha: null,
                    recheckReason: null,
                  }),
              updatedAt: now(),
            })
            .where(
              and(
                eq(findings.tenantId, tenantId),
                inArray(
                  findings.id,
                  moved.map((row) => row.id),
                ),
              ),
            );
        }
        if (rows.length > 0) {
          await tx.insert(findingEvents).values(
            rows.map((row) => ({
              tenantId,
              findingId: row.id,
              type: resolved ? ("resolved" as const) : ("unresolved" as const),
              actor: "human" as const,
              actorLogin: actor,
              ...(resolved ? { counted: !held.includes(row) } : {}),
              // No review ran: the commit the finding was last raised at.
              sha: row.sha,
              githubCommentId: firstCommentId,
            })),
          );
        }
        return { changed: moved.length, held: held.length };
      });
    },
  };
}

/**
 * The wait for CI (NIC-1078) on the PR's dispatcher record. The dispatcher creates that record
 * before it starts any execution, so a run that waits always finds it; without one there's
 * nothing to record and the wait starts afresh each time.
 */
export function drizzleChecksWaits(db: Db, tenantId: string = DEFAULT_TENANT_ID): ChecksWaitStore {
  assertTenantId(tenantId);
  const where = (repo: string, number: number) =>
    and(
      eq(pullRequestDispatches.tenantId, tenantId),
      eq(pullRequestDispatches.repo, lower(repo)),
      eq(pullRequestDispatches.number, number),
    );
  const get = (repo: string, number: number): Promise<ChecksWait | undefined> =>
    withTenant(db, tenantId, async (tx) => {
      const [row] = await tx
        .select({
          headSha: pullRequestDispatches.checksWaitSha,
          since: pullRequestDispatches.checksWaitSince,
          state: pullRequestDispatches.checksWaitState,
          request: pullRequestDispatches.checksWaitRequest,
        })
        .from(pullRequestDispatches)
        .where(where(repo, number));
      if (row?.headSha === undefined || row.headSha === null || row.since === null) {
        return undefined;
      }
      const request = readRequest(row.request);
      return {
        headSha: row.headSha,
        since: row.since,
        state: row.state ?? undefined,
        ...(request === undefined ? {} : { request }),
      };
    });
  return {
    get,
    async wait(repo, number, headSha, state, now, request) {
      return withTenant(db, tenantId, async (tx) => {
        const [row] = await tx
          .select({
            headSha: pullRequestDispatches.checksWaitSha,
            since: pullRequestDispatches.checksWaitSince,
            state: pullRequestDispatches.checksWaitState,
            request: pullRequestDispatches.checksWaitRequest,
          })
          .from(pullRequestDispatches)
          .where(where(repo, number))
          .for("update");
        const before =
          row?.headSha === headSha && row.since !== null
            ? { headSha, since: row.since, state: row.state ?? undefined }
            : undefined;
        // Already waiting on this head: a second request is `added` to the first, as `carry` does
        // (the stronger command, the stored one on a tie; the stored labels, then the new ones,
        // at most five). A stored value this version can't read is written back as it was when
        // this run asks for nothing, and replaced when it asks for something. Another head's
        // wait starts afresh (NIC-1204).
        const raw: unknown = before === undefined ? null : (row?.request ?? null);
        const stored = readRequest(raw);
        let kept: unknown = raw;
        let dropped: { label: string; source: string }[] = [];
        if (asksFor(request)) {
          const { carried: merged, dropped: left } =
            stored === undefined ? { carried: request, dropped: [] } : added(stored, request);
          kept = merged;
          dropped = left;
        }
        await tx
          .update(pullRequestDispatches)
          .set({
            checksWaitSha: headSha,
            checksWaitSince: before?.since ?? now,
            checksWaitState: state,
            checksWaitRequest: kept,
            updatedAt: now,
          })
          .where(where(repo, number));
        if (dropped.length > 0) {
          log("carried labels dropped at the cap", { repo, number, waiting: headSha, dropped });
        }
        return before;
      });
    },
    async clear(repo, number) {
      await withTenant(db, tenantId, async (tx) => {
        await tx
          .update(pullRequestDispatches)
          .set({
            checksWaitSha: null,
            checksWaitSince: null,
            checksWaitState: null,
            checksWaitRequest: null,
          })
          .where(and(where(repo, number), sql`${pullRequestDispatches.checksWaitSha} is not null`));
      });
    },
    async byHead(repo, sha) {
      return withTenant(db, tenantId, async (tx) => {
        const rows = await tx
          .select({ number: pullRequestDispatches.number })
          .from(pullRequestDispatches)
          .where(
            and(
              eq(pullRequestDispatches.tenantId, tenantId),
              eq(pullRequestDispatches.repo, lower(repo)),
              eq(pullRequestDispatches.checksWaitSha, sha),
              isNotNull(pullRequestDispatches.checksWaitSince),
            ),
          )
          .orderBy(pullRequestDispatches.number);
        return rows.map((row) => row.number);
      });
    },
  };
}

/** Tenant provisioning and repository sync store backed by Postgres (`@lgtmoose/db`, NIC-1548). */
export function drizzleInstallationStore(
  db: Db,
  now: () => Date = () => new Date(),
): InstallationProvisioningStore {
  return {
    async upsertFromInstallation(input) {
      const tenant = await upsertTenantFromInstallation(db, input, now);
      return { tenantId: tenant.id, status: tenant.status };
    },
    async updateLifecycleStatus(input) {
      const tenant = await updateTenantLifecycleStatus(db, input, now);
      return tenant === undefined ? undefined : { tenantId: tenant.id, status: tenant.status };
    },
    async syncRepositories(input) {
      const synced = await syncInstallationRepositories(db, input, now);
      return synced === undefined
        ? undefined
        : { tenantId: synced.tenant.id, added: synced.added, removed: synced.removed };
    },
  };
}
