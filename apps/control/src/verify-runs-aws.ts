import type { VerifyRunSetup } from "@lgtmoose/config";
import {
  DEFAULT_TENANT_ID,
  assertTenantId,
  findingEvents,
  findings,
  pullRequests,
  verifyRuns,
  withTenant,
} from "@lgtmoose/db";
import { and, eq, inArray, sql } from "drizzle-orm";
import type { Db } from "./database.js";
import { recordFirst } from "./pull-record.js";
import type { VerifyFindingStore } from "./verify-findings.js";
import type { VerifyRunStore } from "./verify-run-task.js";

/** `verify_runs` with drizzle, for the verify workflow (NIC-1357). */
export function drizzleVerifyRunStore(
  db: Db,
  now: () => Date = () => new Date(),
  tenantId: string = DEFAULT_TENANT_ID,
): VerifyRunStore {
  assertTenantId(tenantId);
  return {
    async get(id) {
      return withTenant(db, tenantId, async (tx) => {
        const [found] = await tx
          .select({ row: verifyRuns, installationId: pullRequests.installationId })
          .from(verifyRuns)
          // The PR's row, for the installation its comment is posted as (NIC-1380).
          .leftJoin(
            pullRequests,
            and(
              eq(pullRequests.tenantId, tenantId),
              sql`lower(${pullRequests.repo}) = lower(${verifyRuns.repo})`,
              eq(pullRequests.number, verifyRuns.prNumber),
            ),
          )
          .where(and(eq(verifyRuns.tenantId, tenantId), eq(verifyRuns.id, id)));
        if (found === undefined) return undefined;
        const { row } = found;
        return {
          id: row.id,
          repo: row.repo,
          prNumber: row.prNumber,
          headSha: row.headSha,
          app: row.app,
          // Written from `verifyRunSetup` when the run was accepted.
          setup: row.setup as VerifyRunSetup,
          status: row.status,
          blocking: row.blocking,
          requestKey: row.requestKey,
          ...(found.installationId === null ? {} : { installationId: found.installationId }),
          ...(row.nonce === null ? {} : { nonce: row.nonce }),
        };
      });
    },
    async begin(id, nonce) {
      await withTenant(db, tenantId, async (tx) => {
        await tx
          .update(verifyRuns)
          .set({ status: "running", nonce, updatedAt: now() })
          .where(
            and(
              eq(verifyRuns.tenantId, tenantId),
              eq(verifyRuns.id, id),
              inArray(verifyRuns.status, ["queued", "running"]),
            ),
          );
      });
    },
    async settle(id, status, reason) {
      return withTenant(db, tenantId, async (tx) => {
        const rows = await tx
          .update(verifyRuns)
          .set({ status, reason: reason ?? null, updatedAt: now() })
          .where(
            and(
              eq(verifyRuns.tenantId, tenantId),
              eq(verifyRuns.id, id),
              inArray(verifyRuns.status, ["queued", "running"]),
            ),
          )
          .returning({ id: verifyRuns.id });
        return rows.length > 0;
      });
    },
  };
}

/**
 * The `reason` on the `raised` event of a run that raised an open blocking finding again as
 * `should_fix` (NIC-2105): the finding's row no longer says it was blocking.
 */
const loweredBy = (verifyRunId: string) => `lowered from blocking by verify run ${verifyRunId}`;

/** Verify findings (NIC-1323) in `findings`, with a `finding_events` row for each change. */
export function drizzleVerifyFindingStore(
  db: Db,
  now: () => Date = () => new Date(),
  tenantId: string = DEFAULT_TENANT_ID,
): VerifyFindingStore {
  assertTenantId(tenantId);
  return {
    async openVerifyFindings(repo, prNumber) {
      return withTenant(db, tenantId, async (tx) => {
        const [pull] = await tx
          .select({ id: pullRequests.id })
          .from(pullRequests)
          .where(
            and(
              eq(pullRequests.tenantId, tenantId),
              sql`lower(${pullRequests.repo}) = ${repo.toLowerCase()}`,
              eq(pullRequests.number, prNumber),
            ),
          )
          .orderBy(...recordFirst)
          .limit(1);
        if (pull === undefined) return undefined;
        const rows = await tx
          .select({
            id: findings.id,
            scenarioId: findings.scenarioId,
            fingerprint: findings.fingerprint,
            verifyRunId: findings.verifyRunId,
          })
          .from(findings)
          .where(
            and(
              eq(findings.tenantId, tenantId),
              eq(findings.pullRequestId, pull.id),
              eq(findings.source, "verify"),
              eq(findings.status, "open"),
            ),
          );
        return {
          pullRequestId: pull.id,
          findings: rows.flatMap((row) =>
            row.scenarioId === null ? [] : [{ ...row, scenarioId: row.scenarioId }],
          ),
        };
      });
    },
    async raiseVerifyFindings(pullRequestId, verifyRunId, headSha, raised, severity) {
      if (raised.length === 0) return;
      await withTenant(db, tenantId, async (tx) => {
        // Read before the upsert overwrites the severity, and locked so no other run changes it.
        const blocking =
          severity === "blocking"
            ? []
            : await tx
                .select({ id: findings.id })
                .from(findings)
                .where(
                  and(
                    eq(findings.tenantId, tenantId),
                    eq(findings.pullRequestId, pullRequestId),
                    eq(findings.source, "verify"),
                    eq(findings.status, "open"),
                    eq(findings.severity, "blocking"),
                    inArray(
                      findings.fingerprint,
                      raised.map((finding) => finding.fingerprint),
                    ),
                  ),
                )
                .for("update");
        const lowered = new Set(blocking.map((row) => row.id));
        const rows = await tx
          .insert(findings)
          .values(
            raised.map((finding) => ({
              tenantId,
              pullRequestId,
              source: "verify" as const,
              verifyRunId,
              scenarioId: finding.scenarioId,
              fingerprint: finding.fingerprint,
              ruleCategory: "verify",
              severity,
              title: finding.title,
              body: finding.body,
              raisedAtSha: headSha,
            })),
          )
          .onConflictDoUpdate({
            target: [findings.tenantId, findings.pullRequestId, findings.fingerprint],
            set: {
              verifyRunId,
              title: sql`excluded.title`,
              body: sql`excluded.body`,
              // This run's: whether it blocks follows the latest run's `verify.blocking`.
              severity: sql`excluded.severity`,
              raisedAtSha: headSha,
              status: "open",
              updatedAt: now(),
            },
            // One a person declined or resolved stays that way; one a later run closed is open
            // again. Only a verify finding: the key is never one of ours from a review. One this
            // run already left open is a retried Finish step: it is skipped, so it gets no second
            // `raised` event.
            setWhere: sql`${eq(findings.source, "verify")} and ${inArray(findings.status, ["open", "fixed"])} and (${eq(findings.status, "fixed")} or ${findings.verifyRunId} is distinct from ${verifyRunId})`,
          })
          .returning({ id: findings.id });
        if (rows.length === 0) return;
        await tx.insert(findingEvents).values(
          rows.map((row) => ({
            tenantId,
            findingId: row.id,
            type: "raised" as const,
            actor: "self",
            sha: headSha,
            reason: lowered.has(row.id) ? loweredBy(verifyRunId) : null,
          })),
        );
      });
    },
    async closeVerifyFindings(ids, headSha, verifyRunId) {
      if (ids.length === 0) return;
      await withTenant(db, tenantId, async (tx) => {
        const rows = await tx
          .update(findings)
          .set({ status: "fixed", verifyRunId, updatedAt: now() })
          .where(
            and(
              eq(findings.tenantId, tenantId),
              inArray(findings.id, [...ids]),
              eq(findings.source, "verify"),
              eq(findings.status, "open"),
            ),
          )
          .returning({ id: findings.id });
        if (rows.length === 0) return;
        await tx.insert(findingEvents).values(
          rows.map((row) => ({
            tenantId,
            findingId: row.id,
            type: "fixed" as const,
            actor: "self",
            sha: headSha,
          })),
        );
      });
    },
    async releasedBlocking(pullRequestId, verifyRunId) {
      return withTenant(db, tenantId, async (tx) => {
        const closed = await tx
          .select({ id: findings.id })
          .from(findings)
          .where(
            and(
              eq(findings.tenantId, tenantId),
              eq(findings.pullRequestId, pullRequestId),
              eq(findings.source, "verify"),
              eq(findings.verifyRunId, verifyRunId),
              eq(findings.status, "fixed"),
              eq(findings.severity, "blocking"),
            ),
          )
          .limit(1);
        if (closed.length > 0) return true;
        const lowered = await tx
          .select({ id: findingEvents.id })
          .from(findingEvents)
          .innerJoin(findings, eq(findings.id, findingEvents.findingId))
          .where(
            and(
              eq(findingEvents.tenantId, tenantId),
              eq(findings.tenantId, tenantId),
              eq(findings.pullRequestId, pullRequestId),
              eq(findings.source, "verify"),
              eq(findingEvents.type, "raised"),
              eq(findingEvents.reason, loweredBy(verifyRunId)),
            ),
          )
          .limit(1);
        return lowered.length > 0;
      });
    },
  };
}
