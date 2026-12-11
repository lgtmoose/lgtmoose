import type { VerifyRunSetup } from "@lgtmoose/config";
import { findingEvents, findings, pullRequests, verifyRuns } from "@lgtmoose/db";
import { and, eq, inArray, sql } from "drizzle-orm";
import type { Db } from "./database.js";
import type { VerifyFindingStore } from "./verify-findings.js";
import type { VerifyRunStore } from "./verify-run-task.js";

/** `verify_runs` with drizzle, for the verify workflow (NIC-1357). */
export function drizzleVerifyRunStore(db: Db, now: () => Date = () => new Date()): VerifyRunStore {
  return {
    async get(id) {
      const [found] = await db
        .select({ row: verifyRuns, installationId: pullRequests.installationId })
        .from(verifyRuns)
        // The PR's row, for the installation its comment is posted as (NIC-1380).
        .leftJoin(
          pullRequests,
          and(
            sql`lower(${pullRequests.repo}) = lower(${verifyRuns.repo})`,
            eq(pullRequests.number, verifyRuns.prNumber),
          ),
        )
        .where(eq(verifyRuns.id, id));
      if (found === undefined) return undefined;
      const { row } = found;
      return {
        id: row.id,
        repo: row.repo,
        prNumber: row.prNumber,
        headSha: row.headSha,
        // Written from `verifyRunSetup` when the run was accepted.
        setup: row.setup as VerifyRunSetup,
        status: row.status,
        blocking: row.blocking,
        ...(found.installationId === null ? {} : { installationId: found.installationId }),
        ...(row.nonce === null ? {} : { nonce: row.nonce }),
      };
    },
    async begin(id, nonce) {
      await db
        .update(verifyRuns)
        .set({ status: "running", nonce, updatedAt: now() })
        .where(and(eq(verifyRuns.id, id), inArray(verifyRuns.status, ["queued", "running"])));
    },
    async settle(id, status, reason) {
      const rows = await db
        .update(verifyRuns)
        .set({ status, reason: reason ?? null, updatedAt: now() })
        .where(and(eq(verifyRuns.id, id), inArray(verifyRuns.status, ["queued", "running"])))
        .returning({ id: verifyRuns.id });
      return rows.length > 0;
    },
  };
}

/** Verify findings (NIC-1323) in `findings`, with a `finding_events` row for each change. */
export function drizzleVerifyFindingStore(
  db: Db,
  now: () => Date = () => new Date(),
): VerifyFindingStore {
  return {
    async openVerifyFindings(repo, prNumber) {
      const [pull] = await db
        .select({ id: pullRequests.id })
        .from(pullRequests)
        .where(
          and(
            sql`lower(${pullRequests.repo}) = ${repo.toLowerCase()}`,
            eq(pullRequests.number, prNumber),
          ),
        );
      if (pull === undefined) return undefined;
      const rows = await db
        .select({
          id: findings.id,
          scenarioId: findings.scenarioId,
          verifyRunId: findings.verifyRunId,
        })
        .from(findings)
        .where(
          and(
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
    },
    async raiseVerifyFindings(pullRequestId, verifyRunId, headSha, raised, severity) {
      if (raised.length === 0) return;
      await db.transaction(async (tx) => {
        const rows = await tx
          .insert(findings)
          .values(
            raised.map((finding) => ({
              pullRequestId,
              source: "verify" as const,
              verifyRunId,
              scenarioId: finding.scenarioId,
              fingerprint: `verify:${finding.scenarioId}`,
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
            findingId: row.id,
            type: "raised" as const,
            actor: "self",
            sha: headSha,
          })),
        );
      });
    },
    async closeVerifyFindings(ids, headSha) {
      if (ids.length === 0) return;
      await db.transaction(async (tx) => {
        const rows = await tx
          .update(findings)
          .set({ status: "fixed", updatedAt: now() })
          .where(
            and(
              inArray(findings.id, [...ids]),
              eq(findings.source, "verify"),
              eq(findings.status, "open"),
            ),
          )
          .returning({ id: findings.id });
        if (rows.length === 0) return;
        await tx.insert(findingEvents).values(
          rows.map((row) => ({
            findingId: row.id,
            type: "fixed" as const,
            actor: "self",
            sha: headSha,
          })),
        );
      });
    },
  };
}
