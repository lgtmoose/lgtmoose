import { z } from "zod";
import { parseScenario } from "./parse.js";
import {
  ScenarioDocumentSchema,
  ScenarioSchemaV1,
  scenarioText,
  type ScenarioDocument,
  type ScenarioV1,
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
 * The scenario format version the planner writes, and its screening parses: version 1, so a
 * planner's `fill` can't name a variable (`fromEnv`) yet. A scenario that does is dropped.
 */
export const PLANNER_SCENARIO_FORMAT_VERSION = 1;

/** The scenario schema the planner's prompt shows, of `PLANNER_SCENARIO_FORMAT_VERSION`. */
export const plannerScenarioSchema = ScenarioSchemaV1;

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
 * each one it drops and why. Scenarios over the cap are dropped too. Pure: the model's text is
 * never run, and a note quotes none of it beyond the parser's own sanitised errors.
 */
export function screenPlannedScenarios(raw: unknown): PlannedScenarios {
  const envelope = z.strictObject({ scenarios: z.array(z.unknown()) }).safeParse(raw);
  if (!envelope.success) {
    return {
      reasons: {},
      notes: ["Dropped the planner's scenarios: they weren't a list of { reason, scenario }."],
    };
  }
  const kept: ScenarioV1[] = [];
  const reasons: Record<string, string> = {};
  const notes: string[] = [];
  const items = envelope.data.scenarios;
  items.slice(0, PLANNED_SCENARIO_LIMITS.scenarios).forEach((item, index) => {
    const screened = screenOne(item, kept);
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
  const document: ScenarioDocument = { version: PLANNER_SCENARIO_FORMAT_VERSION, scenarios: kept };
  return { document, reasons, notes };
}

/** Why one item is dropped, or the scenario and the reason that are kept. */
function screenOne(
  item: unknown,
  kept: readonly ScenarioV1[],
): string | { scenario: ScenarioV1; reason: string } {
  if (typeof item !== "object" || item === null || Array.isArray(item)) {
    return "it isn't an object with a reason and a scenario.";
  }
  const { reason, scenario, ...rest } = item as Record<string, unknown>;
  if (Object.keys(rest).length > 0) return "it has fields other than reason and scenario.";
  const parsedReason = reasonSchema.safeParse(reason);
  if (!parsedReason.success) {
    return `its reason must be plain text of 1 to ${PLANNED_SCENARIO_LIMITS.reason} characters.`;
  }
  const parsed = parseScenario(scenario, { version: PLANNER_SCENARIO_FORMAT_VERSION });
  if (!parsed.ok) return `it doesn't match the scenario schema: ${parsed.errors.join("; ")}`;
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
