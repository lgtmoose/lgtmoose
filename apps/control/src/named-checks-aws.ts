import type { CheckResult } from "@lgtmoose/core";
import {
  DEFAULT_TENANT_ID,
  assertTenantId,
  namedCheckDecisions,
  namedCheckOverrides,
  reviewRuns,
  withTenant,
} from "@lgtmoose/db";
import { and, asc, eq, gt, notInArray, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { Db } from "./database.js";
import {
  MAX_CHECK_OVERRIDES,
  type DecidedCheck,
  type NamedCheckStore,
  type StoredCheckOverride,
} from "./named-checks.js";

const MODES = new Set(["warning", "error"]);
const RESULTS = new Set(["pass", "fail", "inconclusive"]);

/**
 * Named-check overrides and decided checks in Postgres (NIC-1241): `named_check_overrides` and
 * `named_check_decisions`, keyed by the PR's `owner/name` in lowercase and its number. A row with
 * a mode or result the code doesn't know is left out, not trusted.
 */
export function drizzleNamedCheckStore(
  db: Db,
  tenantId: string = DEFAULT_TENANT_ID,
): NamedCheckStore {
  assertTenantId(tenantId);
  /**
   * Holds the PR's named-check lock until the transaction ends, so two decisions recorded for one
   * PR at once (two runs posting) take turns: a delete and insert of the same rows at once would
   * otherwise fail one of them with a unique violation. Overrides need none: they're upserted.
   */
  const lockPr = (tx: Pick<Db, "execute">, repo: string, n: number) =>
    tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${`lgtmoose:named-checks:${tenantId}:${repo.toLowerCase()}#${n}`}, 0))`,
    );
  const pr = (
    table: typeof namedCheckOverrides | typeof namedCheckDecisions,
    repo: string,
    n: number,
  ) => and(eq(table.tenantId, tenantId), eq(table.repo, repo.toLowerCase()), eq(table.prNumber, n));
  return {
    async overrides(repo, prNumber) {
      return withTenant(db, tenantId, async (tx) => {
        const rows = await tx
          .select()
          .from(namedCheckOverrides)
          .where(pr(namedCheckOverrides, repo, prNumber))
          .orderBy(asc(namedCheckOverrides.updatedAt), asc(namedCheckOverrides.name));
        return rows
          .flatMap((row): StoredCheckOverride[] =>
            MODES.has(row.mode)
              ? [
                  {
                    name: row.name,
                    instruction: row.instruction,
                    mode: row.mode as StoredCheckOverride["mode"],
                    login: row.login,
                  },
                ]
              : [],
          )
          .slice(-MAX_CHECK_OVERRIDES);
      });
    },
    async saveOverride(repo, prNumber, override, defined) {
      const names = defined.map((check) => check.name.toLowerCase());
      const name = override.name.toLowerCase();
      await withTenant(db, tenantId, async (tx) => {
        // Checks the base branch no longer defines at all (`defined` includes those turned off):
        // their overrides can never apply again. One turned off keeps its override.
        await tx
          .delete(namedCheckOverrides)
          .where(
            names.length === 0
              ? pr(namedCheckOverrides, repo, prNumber)
              : and(
                  pr(namedCheckOverrides, repo, prNumber),
                  notInArray(namedCheckOverrides.name, names),
                ),
          );
        await tx
          .insert(namedCheckOverrides)
          .values({
            tenantId,
            repo: repo.toLowerCase(),
            prNumber,
            name,
            instruction: override.instruction,
            mode: override.mode,
            login: override.login,
          })
          .onConflictDoUpdate({
            target: [
              namedCheckOverrides.tenantId,
              namedCheckOverrides.repo,
              namedCheckOverrides.prNumber,
              namedCheckOverrides.name,
            ],
            set: {
              instruction: override.instruction,
              mode: override.mode,
              login: override.login,
              updatedAt: new Date(),
            },
          });
      });
    },
    async decided(repo, prNumber) {
      return withTenant(db, tenantId, async (tx) => {
        const rows = await tx
          .select()
          .from(namedCheckDecisions)
          .where(pr(namedCheckDecisions, repo, prNumber))
          .orderBy(asc(namedCheckDecisions.name));
        return rows.flatMap((row): DecidedCheck[] =>
          MODES.has(row.mode) && RESULTS.has(row.result)
            ? [
                {
                  headSha: row.headSha,
                  base: row.base,
                  name: row.name,
                  instruction: row.instruction,
                  mode: row.mode as DecidedCheck["mode"],
                  result: row.result as CheckResult,
                  overridden: row.overridden,
                  ...(row.runId === null ? {} : { runId: row.runId }),
                },
              ]
            : [],
        );
      });
    },
    async recordDecision(repo, prNumber, checks, runId) {
      await withTenant(db, tenantId, async (tx) => {
        await lockPr(tx, repo, prNumber);
        // The lock puts the writes in turn, not in order: a run that started before the one whose
        // decision is stored (an older head's, posting late) leaves that decision alone.
        if (runId !== undefined) {
          const mine = alias(reviewRuns, "mine");
          const [newer] = await tx
            .select({ id: namedCheckDecisions.id })
            .from(namedCheckDecisions)
            .innerJoin(reviewRuns, eq(reviewRuns.id, namedCheckDecisions.runId))
            .innerJoin(mine, eq(mine.id, runId))
            .where(
              and(
                pr(namedCheckDecisions, repo, prNumber),
                eq(reviewRuns.tenantId, tenantId),
                eq(mine.tenantId, tenantId),
                gt(reviewRuns.createdAt, mine.createdAt),
              ),
            )
            .limit(1);
          if (newer !== undefined) return;
        }
        await tx.delete(namedCheckDecisions).where(pr(namedCheckDecisions, repo, prNumber));
        if (checks.length === 0) return;
        await tx.insert(namedCheckDecisions).values(
          checks.map((check) => ({
            tenantId,
            repo: repo.toLowerCase(),
            prNumber,
            headSha: check.headSha,
            base: check.base,
            runId: runId ?? null,
            name: check.name,
            instruction: check.instruction,
            mode: check.mode,
            result: check.result,
            overridden: check.overridden,
          })),
        );
      });
    },
  };
}
