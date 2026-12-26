import {
  INJECTION_CATEGORY,
  MONEY_OR_SECURITY_CATEGORIES,
  isProtectedCategory,
  readCategoryId,
} from "@lgtmoose/core";
import { selectRulePacks, type RulePack } from "@lgtmoose/roles";
import { CONFIG_CATEGORIES } from "./config-check.js";
import type { BatchOutcome, PreparedReview } from "./pipeline.js";

/** Reads a finding's `rule_category` as written: a rule's id as that rule's category. */
export type CategoryReader = (written: string) => string;

/**
 * Categories that are real whatever packs a run has: the ones about money or security, the one
 * the prompt gives a convention file's rules, and those of findings made in plain code.
 */
const ALWAYS_REAL: readonly string[] = [
  ...MONEY_OR_SECURITY_CATEGORIES,
  "convention",
  INJECTION_CATEGORY,
  "other_reviewer",
  "verify",
  ...CONFIG_CATEGORIES,
];

/**
 * A reviewer sometimes names a rule where its category belongs (`missing-check` for authz), and
 * the finding would lose what its category protects (NIC-2563). Built from the run's packs:
 *
 * - a real category stays as it is, even when a rule has the same id;
 * - a trusted pack's rule wins over a repository's own, which can't move or unprotect it;
 * - a repository's category spelled like a trusted rule's id is read as that rule's category when
 *   it's protected (`selectRulePacks` leaves such a rule out already);
 * - an id in several categories is read as a protected one, else as the first pack's.
 *
 * Rule ids are compared as `readCategoryId` reads them, as the schema did the finding's.
 */
export function categoryReader(packs: readonly RulePack[]): CategoryReader {
  const trusted = packs.filter((pack) => pack.source !== "repo");
  const own = packs.filter((pack) => pack.source === "repo");
  const real = new Set(ALWAYS_REAL);
  const byRule = new Map<string, string>();
  const add = (from: readonly RulePack[], trustedRules: ReadonlyMap<string, string>) => {
    for (const { id, category: named } of from.flatMap((pack) => pack.rules)) {
      const hidden = real.has(named) ? undefined : trustedRules.get(named);
      const category = hidden !== undefined && isProtectedCategory(hidden) ? hidden : named;
      real.add(category);
      const rule = readCategoryId(id);
      if (trustedRules.has(rule)) continue;
      const known = byRule.get(rule);
      if (known === undefined || (!isProtectedCategory(known) && isProtectedCategory(category))) {
        byRule.set(rule, category);
      }
    }
  };
  add(trusted, new Map());
  add(own, new Map(byRule));
  return (written) => (real.has(written) ? written : (byRule.get(written) ?? written));
}

/** The reader for a prepared run: the packs its config names, and the repository's own. */
export async function categoriesOf(
  prepared: Pick<PreparedReview, "config" | "repoRules">,
): Promise<CategoryReader> {
  const { packs } = await selectRulePacks(prepared.config.rulepacks);
  return categoryReader([...packs, ...(prepared.repoRules?.rulePacks ?? [])]);
}

/** A batch's outcome with each finding's category read. Every reviewer's findings pass here. */
export function withCategories(outcome: BatchOutcome, categoryOf: CategoryReader): BatchOutcome {
  if (outcome.findings === undefined) return outcome;
  const findings = outcome.findings.map((finding) => ({
    ...finding,
    rule_category: categoryOf(finding.rule_category),
  }));
  return { ...outcome, findings };
}
