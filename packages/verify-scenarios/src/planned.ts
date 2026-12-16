import { z } from "zod";
import { parseScenario } from "./parse.js";
import {
  SCENARIO_FORMAT_VERSION,
  ScenarioDocumentSchema,
  scenarioSchemaFor,
  scenarioText,
  type Scenario,
  type ScenarioDocument,
  type ScenarioFormatVersion,
} from "./schema.js";

/**
 * Scenarios the verification planner writes for verify runs (NIC-1322). The planner is a model
 * reading the pull request, so its answer is untrusted: each scenario is parsed on its own with
 * `parseScenario`, and one that fails is dropped with a note, never run and never repaired.
 */

/** Caps on what the planner may write for one run, tighter than the format's own. */
export const PLANNED_SCENARIO_LIMITS = {
  /** Scenarios kept for one run. */
  scenarios: 8,
  /** Steps in one scenario. */
  steps: 20,
  /** Why the planner wrote a scenario. */
  reason: 200,
} as const;

/**
 * The scenario format version the planner writes, and its screening parses, given the sign-in
 * variables' names the run's environment has (NIC-1874): the current version, whose `fill` may
 * type one of them (`fromEnv`), when there are any; else version 1, which has no `fromEnv`, so
 * nothing changes for an environment without them.
 */
export function plannerScenarioFormatVersion(
  loginNames: readonly string[] = [],
): ScenarioFormatVersion {
  return loginNames.length > 0 ? SCENARIO_FORMAT_VERSION : 1;
}

/** The scenario schema the planner's prompt shows, of `plannerScenarioFormatVersion`. */
export function plannerScenarioSchema(loginNames: readonly string[] = []) {
  return scenarioSchemaFor(plannerScenarioFormatVersion(loginNames));
}

/** At most this many characters of one scenario's parse errors go in its note. */
const MAX_NOTE = 1000;

/**
 * What the planner is asked to return: each scenario with a short reason. The scenario itself is
 * checked by `screenPlannedScenarios`, so a bad one is dropped alone instead of failing the plan.
 */
export const plannerScenariosSchema = z.strictObject({
  scenarios: z
    .array(
      z.strictObject({
        reason: z
          .string()
          .describe(
            `Why this scenario matters for this pull request, in one short plain sentence (at most ${PLANNED_SCENARIO_LIMITS.reason} characters).`,
          ),
        scenario: z
          .unknown()
          .describe("The scenario, in the verify-run scenario format given in the prompt."),
      }),
    )
    .describe(
      `At most ${PLANNED_SCENARIO_LIMITS.scenarios} scenarios of at most ${PLANNED_SCENARIO_LIMITS.steps} steps each, most important first.`,
    ),
});

/** The planner's scenarios after screening: what may be run, why, and what was dropped. */
export const plannedScenariosSchema = z.strictObject({
  /** The scenarios that passed, as a document a runner parses again. Left out when none did. */
  document: ScenarioDocumentSchema.optional(),
  /** Each kept scenario's reason, by its id. */
  reasons: z.record(z.string(), scenarioText(PLANNED_SCENARIO_LIMITS.reason)),
  /** One note for each scenario dropped, or for an answer that wasn't a list of scenarios. */
  notes: z
    .array(
      z
        .string()
        .min(1)
        .max(MAX_NOTE + 1),
    )
    .max(PLANNED_SCENARIO_LIMITS.scenarios + 1),
});

export type PlannedScenarios = z.infer<typeof plannedScenariosSchema>;

const reasonSchema = scenarioText(PLANNED_SCENARIO_LIMITS.reason);

/**
 * Keeps the planner's scenarios that pass the scenario schema and the planner's caps, and notes
 * each one it drops and why. Scenarios over the cap are dropped too, and so is one whose `fill`
 * types a variable (`fromEnv`) that isn't in `loginNames`, the names the planner was given
 * (NIC-1874). Pure: the model's text is never run, and a note quotes none of it beyond the
 * parser's own sanitised errors.
 */
export function screenPlannedScenarios(
  raw: unknown,
  options: { loginNames?: readonly string[] } = {},
): PlannedScenarios {
  const envelope = z.strictObject({ scenarios: z.array(z.unknown()) }).safeParse(raw);
  if (!envelope.success) {
    return {
      reasons: {},
      notes: ["Dropped the planner's scenarios: they weren't a list of { reason, scenario }."],
    };
  }
  const loginNames = options.loginNames ?? [];
  const version = plannerScenarioFormatVersion(loginNames);
  const kept: Scenario[] = [];
  const reasons: Record<string, string> = {};
  const notes: string[] = [];
  const items = envelope.data.scenarios;
  items.slice(0, PLANNED_SCENARIO_LIMITS.scenarios).forEach((item, index) => {
    const screened = screenOne(item, kept, version, loginNames);
    if (typeof screened === "string") {
      notes.push(clip(`Dropped scenario ${index + 1}: ${screened}`));
      return;
    }
    kept.push(screened.scenario);
    reasons[screened.scenario.id] = screened.reason;
  });
  if (items.length > PLANNED_SCENARIO_LIMITS.scenarios) {
    notes.push(
      `Dropped ${items.length - PLANNED_SCENARIO_LIMITS.scenarios} scenarios over the cap of ${PLANNED_SCENARIO_LIMITS.scenarios}.`,
    );
  }
  if (kept.length === 0) return { reasons, notes };
  // Each one was parsed at `version`: a version 1 document's have no `fromEnv`.
  const document = { version, scenarios: kept } as ScenarioDocument;
  return { document, reasons, notes };
}

/** Why one item is dropped, or the scenario and the reason that are kept. */
function screenOne(
  item: unknown,
  kept: readonly Scenario[],
  version: ScenarioFormatVersion,
  loginNames: readonly string[],
): string | { scenario: Scenario; reason: string } {
  if (typeof item !== "object" || item === null || Array.isArray(item)) {
    return "it isn't an object with a reason and a scenario.";
  }
  const { reason, scenario, ...rest } = item as Record<string, unknown>;
  if (Object.keys(rest).length > 0) return "it has fields other than reason and scenario.";
  const parsedReason = reasonSchema.safeParse(reason);
  if (!parsedReason.success) {
    return `its reason must be plain text of 1 to ${PLANNED_SCENARIO_LIMITS.reason} characters.`;
  }
  const parsed = parseScenario(scenario, { version });
  if (!parsed.ok) return `it doesn't match the scenario schema: ${parsed.errors.join("; ")}`;
  // The name is the model's: the note never quotes it.
  const unknown = parsed.value.steps.findIndex(
    (step) =>
      step.action === "fill" && step.fromEnv !== undefined && !loginNames.includes(step.fromEnv),
  );
  if (unknown !== -1) {
    return `step ${unknown + 1} fills from a variable that isn't one of the environment's sign-in variables.`;
  }
  if (parsed.value.steps.length > PLANNED_SCENARIO_LIMITS.steps) {
    return `it has more than ${PLANNED_SCENARIO_LIMITS.steps} steps.`;
  }
  if (kept.some((other) => other.id === parsed.value.id)) {
    return "it repeats the id of an earlier scenario.";
  }
  return { scenario: parsed.value, reason: parsedReason.data };
}

/** Cut to MAX_NOTE, never splitting a surrogate pair. */
function clip(note: string): string {
  if (note.length <= MAX_NOTE) return note;
  const high = /[\uD800-\uDBFF]/.test(note.charAt(MAX_NOTE - 1));
  return `${note.slice(0, MAX_NOTE - (high ? 1 : 0))}…`;
}
