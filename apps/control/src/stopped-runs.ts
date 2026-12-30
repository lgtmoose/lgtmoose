import { DescribeExecutionCommand, type SFNClient } from "@aws-sdk/client-sfn";
import {
  DEFAULT_TENANT_ID,
  STALE_RESERVATION_MS,
  assertTenantId,
  dispatchedExecutions,
  pullRequests,
  reviewRuns,
  settleExecutionPoolReservationInTx,
  withTenant,
  type Database,
} from "@lgtmoose/db";
import { runKeys, type PullReader } from "@lgtmoose/pipeline";
import type { Poster, PullRef } from "@lgtmoose/poster";
import { and, eq, gte, inArray, isNotNull, isNull, lte, or, sql } from "drizzle-orm";
import { checkRunGate, endCheckRun, type PostedResult } from "./check-run-lifecycle.js";
import type { Db } from "./database.js";
import type { ArtifactStore, RunStore } from "./ports.js";
import { REVIEW_MARKER_PREFIX } from "./post.js";
import { EXECUTION_STOPPED } from "./reviewed-base.js";
import { errorName } from "./sfn.js";
import { settleStaleSpend } from "./spend.js";

/**
 * Reviews whose execution was stopped outside LGTMoose, such as by hand in the Step Functions
 * console (NIC-2608): no step runs after such a stop, so nothing ended the run. The reconciler
 * asks Step Functions about executions that still look active, and ends those that are `ABORTED`.
 * AWS only: docker compose's runner ends its own.
 */

/**
 * How long an execution must have been stopped. Its prepare, verify or post task goes on after a
 * stop, and one that finishes records how the run ended itself.
 */
const STOPPED_FOR_MS = 30 * 60_000;
/** Executions started longer ago aren't looked up: Step Functions forgets them, in time. */
const LOOK_BACK_MS = 14 * 24 * 3600_000;
/** Executions looked up per pass, at most. */
export const LOOKUPS_PER_PASS = 20;

/** An execution that still looks active, and its run once prepare recorded one. */
export interface ActiveExecution {
  executionArn: string;
  run: { runId: string; headSha: string; installationId: number; pull: PullRef } | undefined;
}

export interface StoppedRunStore {
  /** At most `limit` executions started before `before` whose run, or pool units, are still held. */
  active(before: Date, limit: number): Promise<ActiveExecution[]>;
  /** Ends an execution that never had a run: it holds no slot or units, even if it's redriven. */
  end(executionArn: string): Promise<void>;
}

/** `dispatched_executions` as the reconciler reads it: only the state machine's own executions. */
export function drizzleStoppedRunStore(
  db: Db,
  stateMachineArn: string,
  now: () => Date = () => new Date(),
  tenantId: string = DEFAULT_TENANT_ID,
): StoppedRunStore {
  assertTenantId(tenantId);
  const executions = `${stateMachineArn.replace(":stateMachine:", ":execution:")}:`;
  return {
    async active(before, limit) {
      const { executionArn, createdAt, poolReservedUnits, poolOverageUnits, poolSettledAt } =
        dispatchedExecutions;
      const rows = await withTenant(db, tenantId, (tx) =>
        tx
          .select({
            executionArn,
            runId: reviewRuns.id,
            headSha: reviewRuns.headSha,
            repo: pullRequests.repo,
            number: pullRequests.number,
            installationId: pullRequests.installationId,
          })
          .from(dispatchedExecutions)
          .leftJoin(
            reviewRuns,
            and(eq(reviewRuns.tenantId, tenantId), eq(reviewRuns.executionArn, executionArn)),
          )
          .leftJoin(
            pullRequests,
            and(eq(pullRequests.tenantId, tenantId), eq(pullRequests.id, reviewRuns.pullRequestId)),
          )
          .where(
            and(
              eq(dispatchedExecutions.tenantId, tenantId),
              sql`starts_with(${executionArn}, ${executions})`,
              lte(createdAt, before),
              gte(createdAt, new Date(now().getTime() - LOOK_BACK_MS)),
              or(
                inArray(reviewRuns.status, ["queued", "running"]),
                and(
                  isNull(reviewRuns.id),
                  or(isNotNull(poolReservedUnits), isNotNull(poolOverageUnits)),
                  isNull(poolSettledAt),
                ),
              ),
            ),
          )
          // Any of them: ones that are left as they are never keep the others from being looked up.
          .orderBy(sql`random()`)
          .limit(limit),
      );
      return rows.map((row) => {
        const { runId, headSha, repo, number, installationId } = row;
        if (runId === null || headSha === null || repo === null) {
          return { executionArn: row.executionArn, run: undefined };
        }
        const [owner = "", name = ""] = repo.split("/");
        const pull = { owner, repo: name, pull: number ?? 0 };
        const run = { runId, headSha, installationId: installationId ?? 0, pull };
        return { executionArn: row.executionArn, run };
      });
    },
    async end(executionArn) {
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
  };
}

type Log = (message: string, fields?: Record<string, unknown>) => void;

/** When an execution was stopped; undefined when it wasn't, or that isn't known. */
export type StoppedAt = (executionArn: string) => Promise<Date | undefined>;

/** Errors that would fail the next lookup too: a role without the permission, and throttling. */
const DENIED = "AccessDeniedException";
const THROTTLED = new Set(["ThrottlingException", "TooManyRequestsException"]);

/**
 * Lookups for one reconciler run, all its tenants' passes together. Only the status and the stop
 * time are read: a reply may also hold the job the execution was started with, which is never
 * logged or kept, so neither is an error's message. A lookup that fails says nothing. Once the role
 * may not look up, or Step Functions throttles, the run looks up no more, and logs that once.
 */
export function stoppedExecutions(client: Pick<SFNClient, "send">, log: Log): StoppedAt {
  let off = false;
  return async (executionArn) => {
    if (off) return undefined;
    try {
      const { status, stopDate } = await client.send(
        new DescribeExecutionCommand({ executionArn, includedData: "METADATA_ONLY" }),
      );
      return status === "ABORTED" ? stopDate : undefined;
    } catch (error) {
      const name = errorName(error) ?? "unknown";
      if (name === "ExecutionDoesNotExist") return undefined;
      off = name === DENIED || THROTTLED.has(name);
      log(off ? "stopped reviews not looked up" : "execution not looked up", { error: name });
      return undefined;
    }
  };
}

export interface StoppedRunsDeps {
  store: StoppedRunStore;
  stoppedAt: StoppedAt;
  runs: Pick<
    RunStore,
    "failRun" | "getRun" | "headLeftByQueue" | "headReview" | "decidedSince" | "decisionStale"
  >;
  github: (installationId: number) => Promise<{
    reader: Pick<PullReader, "pull" | "fileAt" | "mergeBase">;
    poster: (runId: string, pull: PullRef) => Pick<Poster, "closeCheckRun" | "markersAt">;
  }>;
  now?: () => Date;
}

/** What the rest of the pass has: the spend to settle, and whether GitHub shows a check run. */
interface PassDeps {
  spend?: Parameters<typeof settleStaleSpend>[0] | undefined;
  runOutputs: Pick<ArtifactStore, "getText">;
  shadow: boolean;
  log: Log;
}

/**
 * Ends the runs of executions that have been stopped for `STOPPED_FOR_MS`: marks each failed, which
 * frees its slot and pool units, settles what its batches cost, and ends its check run. It starts
 * nothing. Each run is ended once, since a failed one is no longer looked up, and only by its own
 * ID and execution, so another run of the pull request is left alone.
 */
export async function endStoppedRuns(stopped: StoppedRunsDeps, pass: PassDeps): Promise<void> {
  const now = stopped.now?.() ?? new Date();
  const before = new Date(now.getTime() - STOPPED_FOR_MS);
  for (const execution of await stopped.store.active(before, LOOKUPS_PER_PASS)) {
    const at = await stopped.stoppedAt(execution.executionArn);
    if (at === undefined || !(at <= before)) continue;
    try {
      await endStoppedRun(stopped, pass, execution, at, now);
    } catch (error) {
      pass.log("stopped review not ended", {
        executionArn: execution.executionArn,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}

async function endStoppedRun(
  stopped: StoppedRunsDeps,
  pass: PassDeps,
  { executionArn, run }: ActiveExecution,
  at: Date,
  now: Date,
): Promise<void> {
  const { runs } = stopped;
  const { log } = pass;
  if (run === undefined) {
    // Stopped before prepare recorded a run: only what the queue holds and shows for it.
    await stopped.store.end(executionArn);
    const store = { getText: async () => undefined };
    await endCheckRun({ log, runs, store, github: stopped.github }, { executionArn }, "aborted");
    log("stopped review ended", { executionArn });
    return;
  }
  const { runId, headSha, installationId, pull } = run;
  // Its check run can only be ended now, while the run is still looked up: a run waits for GitHub,
  // for as long as its reservation would have counted anyway.
  let posted: PostedResult | undefined;
  if (!pass.shadow) {
    try {
      const { poster } = await stopped.github(installationId);
      const marker = `${REVIEW_MARKER_PREFIX}${runId}:`;
      const ours = await poster(runId, pull).markersAt(pull, headSha, marker);
      // Stopped with its review out: what it decided is in its files, which aren't read here.
      if (ours.length > 0) posted = {};
    } catch (error) {
      if (now.getTime() - at.getTime() < STALE_RESERVATION_MS) throw error;
      posted = {};
    }
  }
  await runs.failRun(executionArn, EXECUTION_STOPPED);
  // Its post step got there first: it settled the run and wrote its check run.
  if ((await runs.getRun(runId))?.failed !== true) return;
  if (pass.spend !== undefined) {
    const { store } = pass.spend;
    const only = { ...store, unsettled: (to: Date, n: number) => store.unsettled(to, n, [runId]) };
    await settleStaleSpend({ ...pass.spend, store: only }, pass.runOutputs, now, log, 0);
  }
  if (!pass.shadow) {
    // What prepare saved about the check run (`startedSchema`) isn't the reconciler's to read. Only
    // a check run under the run's own ID is closed, so one that never started any is left alone.
    // Whether the diff changed isn't known: an earlier approval isn't shown as this one's result.
    const checkRun = async () => {
      const { reader } = await stopped.github(installationId);
      const required = (await checkRunGate(reader, pull)) === "required";
      const standIn = required ? "action_required" : "neutral";
      return JSON.stringify({
        installationId,
        ...pull,
        headSha,
        standIn,
        diffChanged: "unknown",
      });
    };
    const store = {
      getText: async (key: string) => (key === runKeys(runId).checkRun ? checkRun() : undefined),
    };
    await endCheckRun({ log, runs, store, github: stopped.github }, { runId }, "aborted", posted);
  }
  log("stopped review ended", { runId, executionArn });
}
