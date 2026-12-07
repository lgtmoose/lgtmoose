import type { CheckResult } from "@lgtmoose/core";
import { namedCheckDecisions, namedCheckOverrides } from "@lgtmoose/db";
import { and, asc, eq, notInArray, sql } from "drizzle-orm";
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
export function drizzleNamedCheckStore(db: Db): NamedCheckStore {
  /**
   * Holds the PR's named-check lock until the transaction ends, so two decisions recorded for one
   * PR at once (two runs posting) take turns: a delete and insert of the same rows at once would
   * otherwise fail one of them with a unique violation. Overrides need none: they're upserted.
   */
  const lockPr = (tx: Pick<Db, "execute">, repo: string, n: number) =>
    tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${`lgtmoose:named-checks:${repo.toLowerCase()}#${n}`}, 0))`,
    );
  const pr = (
    table: typeof namedCheckOverrides | typeof namedCheckDecisions,
    repo: string,
    n: number,
  ) => and(eq(table.repo, repo.toLowerCase()), eq(table.prNumber, n));
  return {
    async overrides(repo, prNumber) {
      const rows = await db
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
    },
    async saveOverride(repo, prNumber, override, defined) {
      const names = defined.map((check) => check.name.toLowerCase());
      const name = override.name.toLowerCase();
      await db.transaction(async (tx) => {
        // Checks the base branch no longer defines: their overrides can never apply again.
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
            repo: repo.toLowerCase(),
            prNumber,
            name,
            instruction: override.instruction,
            mode: override.mode,
            login: override.login,
          })
          .onConflictDoUpdate({
            target: [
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
      const rows = await db
        .select()
        .from(namedCheckDecisions)
        .where(pr(namedCheckDecisions, repo, prNumber))
        .orderBy(asc(namedCheckDecisions.name));
      return rows.flatMap((row): DecidedCheck[] =>
        MODES.has(row.mode) && RESULTS.has(row.result)
          ? [
              {
                headSha: row.headSha,
                name: row.name,
                instruction: row.instruction,
                mode: row.mode as DecidedCheck["mode"],
                result: row.result as CheckResult,
                overridden: row.overridden,
              },
            ]
          : [],
      );
    },
    async recordDecision(repo, prNumber, checks) {
      await db.transaction(async (tx) => {
        await lockPr(tx, repo, prNumber);
        await tx.delete(namedCheckDecisions).where(pr(namedCheckDecisions, repo, prNumber));
        if (checks.length === 0) return;
        await tx.insert(namedCheckDecisions).values(
          checks.map((check) => ({
            repo: repo.toLowerCase(),
            prNumber,
            headSha: check.headSha,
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
