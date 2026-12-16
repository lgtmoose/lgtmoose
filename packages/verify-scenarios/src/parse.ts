import { z } from "zod";
import {
  SCENARIO_FORMAT_VERSION,
  SCENARIO_FORMAT_VERSIONS,
  SCENARIO_LIMITS,
  ScenarioDocumentSchema,
  VERSION_ERROR,
  scenarioSchemaFor,
  type Scenario,
  type ScenarioDocument,
  type ScenarioFormatVersion,
  type ScenarioV1,
  stripControl,
} from "./schema.js";

/** A parse that worked, or the reasons it didn't. */
export type ParseResult<T> = { ok: true; value: T } | { ok: false; errors: string[] };

export interface ParseOptions {
  /**
   * The app's origin, such as `http://127.0.0.1:3000`. Absolute URLs in a scenario must be on it.
   * Without it, only paths (`/cart`) are accepted.
   */
  origin?: string;
  /**
   * The format version of the document the scenario came from (`readScenarioEnvelope`), for
   * `parseScenario`: version 1 has no `fromEnv`. The current version by default.
   * `parseScenarioDocument` reads the version from the document itself.
   */
  version?: ScenarioFormatVersion;
}

/** At most this many errors are reported for one parse, so a huge bad input stays small. */
const MAX_ERRORS = 20;
/** Each error is cut to this many characters. */
const MAX_ERROR_LENGTH = 300;
/** Unknown field names longer than this, or not identifier-like, are described, never quoted. */
const MAX_QUOTED_KEY = 40;

/**
 * Parses a whole scenario document, all or nothing: one bad scenario refuses the document. This is
 * the check for model output (the planner) before anything is handed to a runner. Takes the
 * parsed value or JSON text.
 */
export function parseScenarioDocument(
  input: unknown,
  options: ParseOptions = {},
): ParseResult<ScenarioDocument> {
  const json = fromJson(input);
  if (!json.ok) return json;
  const parsed = ScenarioDocumentSchema.safeParse(json.value);
  if (!parsed.success) return { ok: false, errors: formatIssues(parsed.error.issues) };
  const errors = parsed.data.scenarios.flatMap((scenario, index) =>
    originErrors(scenario, options, `scenarios[${index}]`),
  );
  return errors.length > 0 ? { ok: false, errors: cap(errors) } : { ok: true, value: parsed.data };
}

/** Parses one scenario, as the runner does for each item, so one bad item blocks only itself. */
export function parseScenario(
  input: unknown,
  options: ParseOptions & { version: 1 },
): ParseResult<ScenarioV1>;
export function parseScenario(input: unknown, options?: ParseOptions): ParseResult<Scenario>;
export function parseScenario(input: unknown, options: ParseOptions = {}): ParseResult<Scenario> {
  const parsed = scenarioSchemaFor(options.version ?? SCENARIO_FORMAT_VERSION).safeParse(input);
  if (!parsed.success) return { ok: false, errors: formatIssues(parsed.error.issues, "scenario") };
  const errors = originErrors(parsed.data, options, "");
  return errors.length > 0 ? { ok: false, errors: cap(errors) } : { ok: true, value: parsed.data };
}

const EnvelopeSchema = z.strictObject({
  version: z.literal(SCENARIO_FORMAT_VERSIONS, { error: VERSION_ERROR }),
  scenarios: z
    .array(z.unknown())
    .min(1, "needs at least one scenario")
    .max(SCENARIO_LIMITS.scenarios, `must have at most ${SCENARIO_LIMITS.scenarios} scenarios`),
});

/**
 * Checks a document's envelope (its version, and a list of at most the allowed number of
 * scenarios) without parsing the scenarios themselves, so a runner can parse and report each one
 * on its own with `parseScenario`, passing it the document's version.
 */
export function readScenarioEnvelope(
  input: unknown,
): ParseResult<{ version: ScenarioFormatVersion; scenarios: unknown[] }> {
  const json = fromJson(input);
  if (!json.ok) return json;
  const parsed = EnvelopeSchema.safeParse(json.value);
  if (!parsed.success) return { ok: false, errors: formatIssues(parsed.error.issues) };
  return { ok: true, value: parsed.data };
}

/** A JSON string is size-checked and parsed; anything else is taken as already parsed. */
function fromJson(input: unknown): ParseResult<unknown> {
  if (typeof input !== "string") return { ok: true, value: input };
  if (Buffer.byteLength(input, "utf8") > SCENARIO_LIMITS.documentBytes) {
    return {
      ok: false,
      errors: [`document: must be at most ${SCENARIO_LIMITS.documentBytes} bytes of JSON`],
    };
  }
  try {
    return { ok: true, value: JSON.parse(input) as unknown };
  } catch {
    return { ok: false, errors: ["document: must be valid JSON"] };
  }
}

/** Absolute URLs must be on the app's own origin; without a known origin, only paths pass. */
function originErrors(scenario: Scenario, options: ParseOptions, prefix: string): string[] {
  const origin = options.origin === undefined ? undefined : normalizeOrigin(options.origin);
  if (origin === null) return ["origin: the app's origin must be an http(s) URL"];
  const errors: string[] = [];
  scenario.steps.forEach((step, index) => {
    if (!("url" in step) || step.url.startsWith("/")) return;
    const where = `${prefix}${prefix ? "." : ""}steps[${index}].url`;
    if (origin === undefined) {
      errors.push(`${where}: must be a path starting with /, since the app's origin isn't known`);
    } else if (new URL(step.url).origin !== origin) {
      errors.push(`${where}: must be on the app's origin (${origin}) or a path starting with /`);
    }
  });
  return errors;
}

/** The origin, or null when it isn't an http(s) URL. */
function normalizeOrigin(origin: string): string | null {
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return null;
  }
  return url.protocol === "http:" || url.protocol === "https:" ? url.origin : null;
}

/**
 * Errors quote no scenario text except short, identifier-like field names: an unknown field is
 * written by a model, so a long or odd one is described by its length instead. Every error is
 * stripped of control and invisible characters and cut, and there are at most MAX_ERRORS of them.
 */
function formatIssues(
  issues: readonly z.core.$ZodIssue[],
  /** What an error about the whole input is about: a document, or one scenario. */
  root: "document" | "scenario" = "document",
): string[] {
  return cap(issues.map((issue) => `${formatPath(issue.path) || root}: ${describe(issue)}`));
}

function describe(issue: z.core.$ZodIssue): string {
  if (issue.code !== "unrecognized_keys") return issue.message;
  const shown = issue.keys.slice(0, 5).map(quoteKey).join(", ");
  const more = issue.keys.length > 5 ? ` and ${issue.keys.length - 5} more` : "";
  return `unknown field${issue.keys.length === 1 ? "" : "s"} ${shown}${more}`;
}

function quoteKey(key: string): string {
  return key.length <= MAX_QUOTED_KEY && /^[A-Za-z_$][A-Za-z0-9_$-]*$/.test(key)
    ? `"${key}"`
    : `(a field name of ${key.length} characters)`;
}

function formatPath(path: readonly PropertyKey[]): string {
  let out = "";
  for (const key of path) {
    if (typeof key === "number") out += `[${key}]`;
    else {
      const name = typeof key === "string" && quoteKey(key).startsWith('"') ? key : "(field)";
      out += out ? `.${name}` : name;
    }
  }
  return out;
}

function cap(errors: string[]): string[] {
  const clean = errors.map((error) => {
    const stripped = stripControl(error);
    if (stripped.length <= MAX_ERROR_LENGTH) return stripped;
    // Never cut a surrogate pair in two.
    const high = /[\uD800-\uDBFF]/.test(stripped.charAt(MAX_ERROR_LENGTH - 1));
    return `${stripped.slice(0, MAX_ERROR_LENGTH - (high ? 1 : 0))}…`;
  });
  if (clean.length <= MAX_ERRORS) return clean;
  return [...clean.slice(0, MAX_ERRORS), `and ${clean.length - MAX_ERRORS} more`];
}
