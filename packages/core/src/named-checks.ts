import { z } from "zod";
import { CHECK_NAME, NAMED_CHECK_LIMITS } from "@lgtmoose/config";

/**
 * What the named-check batch returns for one check (NIC-1241). The model judges the question.
 * Plain code decides what that does to the review: an `error` check that does not pass counts
 * as blocking, a `warning` check that does not pass counts as a should-fix. `inconclusive` is
 * never a pass.
 *
 * Field names are snake_case-free here: `name` and `result` are already the words the config
 * uses, and each field has a description the model sees.
 */
export const CHECK_RESULTS = ["pass", "fail", "inconclusive"] as const;

export type CheckResult = (typeof CHECK_RESULTS)[number];

/** How long a reason may be. The config's name and instruction limits live in `@lgtmoose/config`. */
export const CHECK_REASON_LIMIT = 500;

export const namedCheckResultSchema = z
  .object({
    name: z.string().regex(CHECK_NAME).describe("The check's name, copied exactly from the list."),
    result: z
      .enum(CHECK_RESULTS)
      .describe(
        "pass: the code at head meets the instruction. fail: it does not. inconclusive: you can't tell from the repository. inconclusive is not a pass.",
      ),
    reason: z
      .string()
      .min(1)
      .max(CHECK_REASON_LIMIT)
      .describe("Why, in one or two plain sentences. No @-mentions and no links."),
  })
  .strict();

export type NamedCheckResult = z.infer<typeof namedCheckResultSchema>;

export const namedChecksOutputSchema = z
  .object({
    results: z
      .array(namedCheckResultSchema)
      .max(NAMED_CHECK_LIMITS.checks)
      .describe("One result for every check in the list, and no others."),
  })
  .strict();

export type NamedChecksOutput = z.infer<typeof namedChecksOutputSchema>;

/** What a check that did not pass counts as, once an override is applied. */
export type CheckEffect = "blocking" | "should_fix" | "none";

/** A check the base branch asks for, with `off` already left out. */
export interface DefinedCheck {
  name: string;
  instruction: string;
  mode: "warning" | "error";
}

/**
 * A stored override: the check's name, and the instruction and mode it was given for. It applies
 * only while both are the same, so a warning overridden and then made an error counts again.
 */
export interface CheckOverride {
  name: string;
  instruction: string;
  mode: "warning" | "error";
}

/** One check after plain code has matched the model's answer and any override. */
export interface SettledCheck {
  name: string;
  mode: "warning" | "error";
  result: CheckResult;
  reason: string;
  overridden: boolean;
  effect: CheckEffect;
}

/** Said when the batch didn't finish, so every check is inconclusive. */
export const CHECK_UNFINISHED = "the check didn't finish";

/** Said when the batch finished but didn't answer this check. */
export const CHECK_UNANSWERED = "the check didn't answer";

/**
 * A stable id of the checks a run judged, so a later run at the same head reuses the result
 * only while the base branch still asks the same questions. Their names and instructions only:
 * the model never sees a check's mode, so a result stands whatever mode it's counted in. A mode
 * change still changes the decision (`settleChecks` counts the result in the mode asked now).
 */
export function checksFingerprint(
  checks: readonly Pick<DefinedCheck, "name" | "instruction">[],
): string {
  return JSON.stringify(
    [...checks]
      .map((check) => ({ name: check.name, instruction: check.instruction }))
      .sort((a, b) => a.name.localeCompare(b.name)),
  );
}

/**
 * Each defined check with the model's result, or inconclusive when the batch didn't finish or
 * didn't answer it. An override whose instruction and mode still match clears a result that
 * isn't a pass. A pass is a pass either way. Inconclusive is never turned into a pass.
 */
export function settleChecks(
  defined: readonly DefinedCheck[],
  returned: readonly NamedCheckResult[] | undefined,
  overrides: readonly CheckOverride[],
): SettledCheck[] {
  const byName = new Map<string, NamedCheckResult>();
  if (returned !== undefined) {
    for (const row of returned) {
      const key = row.name.toLowerCase();
      if (!byName.has(key)) byName.set(key, row);
    }
  }
  return defined.map((check) => {
    const got = returned === undefined ? undefined : byName.get(check.name);
    const result = got?.result ?? "inconclusive";
    const reason = got?.reason ?? (returned === undefined ? CHECK_UNFINISHED : CHECK_UNANSWERED);
    const overridden =
      result !== "pass" &&
      overrides.some(
        (override) =>
          override.name.toLowerCase() === check.name &&
          override.instruction === check.instruction &&
          override.mode === check.mode,
      );
    let effect: CheckEffect = "should_fix";
    if (overridden || result === "pass") effect = "none";
    else if (check.mode === "error") effect = "blocking";
    return { name: check.name, mode: check.mode, result, reason, overridden, effect };
  });
}
