import { isCooldownReason } from "@lgtmoose/config";
import { z } from "zod";
import { HarnessError, hasUsage, type HarnessResult, type HarnessUsage } from "../harness.js";
import { parseAnswer, repairPrompt, schemaJson, schemaPromptSuffix, truncate } from "../answer.js";
import { success } from "../attempt.js";
import type { ProcessResult } from "../process.js";
import { redact, valueContainsSecret } from "../redact.js";
import { addUsage, withEarlierUsage } from "../usage.js";
import { readRetryPrompt, shallowError } from "./touched.js";
import {
  classifyFailure,
  classifyReportedFailure,
  limitTimes,
  type LimitFailure,
} from "../limits.js";

/** The last line of `--output-format stream-json`. Only the fields used here. */
const resultEvent = z.looseObject({
  type: z.literal("result"),
  subtype: z.string(),
  is_error: z.boolean().optional(),
  result: z.string().optional(),
  structured_output: z.unknown().optional(),
  session_id: z.string().optional(),
  api_error_status: z.number().nullable().optional(),
  /** Error results (`error_during_execution` and the like) list what went wrong here. */
  errors: z.array(z.string()).optional(),
  total_cost_usd: z.number().optional(),
  usage: z
    .looseObject({
      input_tokens: z.number().optional(),
      output_tokens: z.number().optional(),
      cache_read_input_tokens: z.number().optional(),
      cache_creation_input_tokens: z.number().optional(),
    })
    .optional(),
});
/** What a run's stream says about its requests (`requestsOf`). */
type RequestFigures = Pick<
  HarnessUsage,
  "modelCalls" | "firstRequestTokens" | "largestContextTokens"
>;

/** The CLI's result event, with what the stream before it said about the run's requests. */
export type ResultEvent = z.infer<typeof resultEvent> & { requests?: RequestFigures };

/** One content block of a model's answer: blocks of the same answer repeat its id and usage. */
const assistantEvent = z.looseObject({
  type: z.literal("assistant"),
  message: z.looseObject({
    id: z.string(),
    model: z.string().optional(),
    usage: z.looseObject({
      input_tokens: z.number(),
      cache_read_input_tokens: z.number().nullish(),
      cache_creation_input_tokens: z.number().nullish(),
    }),
  }),
});

/** The model name on a message the CLI wrote itself, such as a limit's, with no request. */
const NO_MODEL = "<synthetic>";

const retryEvent = z.looseObject({
  type: z.literal("system"),
  subtype: z.literal("api_retry"),
  error: z.string().optional(),
});

/** API retry causes that another try won't fix: the credential is wrong or can't be used. */
const AUTH_ERRORS = new Set([
  "authentication_failed",
  "oauth_org_not_allowed",
  "account_on_hold",
  "billing_error",
  "cloud_credential_error",
]);

function parseLine(line: string): unknown {
  try {
    return JSON.parse(line) as unknown;
  } catch {
    return undefined;
  }
}

/** Whether a stream line reports a failed API call caused by the credential. */
export function isAuthRetry(line: string): boolean {
  return isAuthRetryMessage(parseLine(line));
}

/** `isAuthRetry` for a message already parsed. */
export function isAuthRetryMessage(message: unknown): boolean {
  const event = retryEvent.safeParse(message);
  return event.success && event.data.error !== undefined && AUTH_ERRORS.has(event.data.error);
}

/** The run's result event, or undefined if the stream has none (the CLI crashed or was killed). */
export function findResult(stdout: string): ResultEvent | undefined {
  const lines = stdout.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]?.trim();
    if (!line) continue;
    const event = resultEvent.safeParse(parseLine(line));
    if (event.success) return { ...event.data, requests: requestsOf(lines) };
  }
  return undefined;
}

/**
 * How many requests a stream's answers came from, and the input tokens (cached ones included) of
 * the first and the largest. Empty for a stream with no answers. Leaves the sizes out when an
 * answer reports no input, as some gateways' do.
 */
export function requestsOf(lines: readonly string[]): RequestFigures {
  const sizes = new Map<string, number>();
  for (const line of lines) {
    if (!line.includes('"assistant"')) continue;
    const event = assistantEvent.safeParse(parseLine(line));
    if (!event.success || event.data.message.model === NO_MODEL) continue;
    const { id, usage } = event.data.message;
    const size =
      usage.input_tokens +
      (usage.cache_read_input_tokens ?? 0) +
      (usage.cache_creation_input_tokens ?? 0);
    sizes.set(id, Math.max(size, sizes.get(id) ?? 0));
  }
  const [first] = sizes.values();
  if (first === undefined) return {};
  const all = [...sizes.values()];
  if (all.includes(0)) return { modelCalls: all.length };
  return {
    modelCalls: all.length,
    firstRequestTokens: first,
    largestContextTokens: all.reduce((a, b) => Math.max(a, b)),
  };
}

export function usageOf(result: ResultEvent): HarnessUsage {
  const usage: HarnessUsage = {};
  const u = result.usage;
  if (u?.input_tokens !== undefined) usage.inputTokens = u.input_tokens;
  if (u?.output_tokens !== undefined) usage.outputTokens = u.output_tokens;
  if (u?.cache_read_input_tokens !== undefined) usage.cacheReadTokens = u.cache_read_input_tokens;
  if (u?.cache_creation_input_tokens !== undefined) {
    usage.cacheWriteTokens = u.cache_creation_input_tokens;
  }
  if (result.total_cost_usd !== undefined) usage.costUsd = result.total_cost_usd;
  // Only beside a usage: a run that reported none is still one that reported none.
  return hasUsage(usage) ? { ...usage, ...result.requests } : usage;
}

/**
 * The model's answer as JSON: `structured_output` when `--json-schema` was used, otherwise the
 * result text (see `parseAnswer`).
 */
export function outputOf(
  result: ResultEvent,
): { ok: true; value: unknown } | { ok: false; error: string } {
  if (result.structured_output !== undefined) return { ok: true, value: result.structured_output };
  return parseAnswer(result.result);
}

/**
 * Claude's own plan-limit wording: "You've hit your 5-hour limit · resets 3:10pm (UTC)", "Claude
 * AI usage limit reached|1763125800". The shared patterns cover the rest.
 */
const CLAUDE_PLAN_LIMIT = new RegExp(
  [
    // "You've hit your limit", "… your 5-hour limit", "… your monthly spend limit",
    // "… your team's shared budget". Not a rate or request limit, which is throttling.
    String.raw`hit your (?:(?!rate\b|rate-|requests?\b|context\b|tokens?\b)[\w'-]+ ){0,3}(?:limit|budget)`,
    // "You've reached your Fable limit"
    String.raw`reached your (?:(?!rate\b|rate-|requests?\b|context\b|tokens?\b)[\w'-]+ ){0,3}limit`,
    // "usage limit reached", "5-hour limit reached", "Weekly limit reached"
    String.raw`\b(?:usage|session|daily|weekly|monthly|\d+-hour|opus|sonnet|fable) limit reached`,
    String.raw`out of (?:usage )?credits`,
    // The API's prepaid balance: "Your credit balance is too low to access the Anthropic API."
    String.raw`credit balance is too low`,
  ].join("|"),
  "i",
);
/** "resets 3:10pm (UTC)" or "resets in 3h 20m": when Claude Code says the limit lifts. */
const CLAUDE_RESETS = /\bresets? (?:at )?([^\n·∙]{1,60}?)\s*(?:$|\n|[·∙]|\.(?:\s|$))/i;
/** One part of a relative reset ("3h", "20m", "2 days"). */
const DURATION_PART =
  /(\d+(?:\.\d+)?)\s*(d|days?|h|hrs?|hours?|m|mins?|minutes?|s|secs?|seconds?)(?![a-z])/gi;
const UNIT_SECONDS: Record<string, number> = { d: 86_400, h: 3600, m: 60, s: 1 };

/**
 * Classifies a Claude failure message: Claude's plan wording first, then the shared patterns. A
 * clock-time reset ("resets 3:10pm (UTC)") is the next time it comes round after `now`.
 */
export function classifyClaudeFailure(
  message: string,
  now: Date = new Date(),
): LimitFailure | undefined {
  if (CLAUDE_PLAN_LIMIT.test(message)) {
    return { kind: "plan_limit", ...limitTimes(message), ...claudeReset(message, now) };
  }
  return classifyFailure(message);
}

/**
 * The reset Claude Code wrote, in a form the fallback chain reads: "usage limit reached|<epoch
 * seconds>" and "resets 3:10pm (UTC)" as an ISO `resetsAt`, "resets in 3h 20m" as seconds.
 */
function claudeReset(
  message: string,
  now: Date,
): { resetsAt?: string; retryAfterSeconds?: number } {
  const epoch = /usage limit reached\|(\d{9,11})\b/i.exec(message)?.[1];
  if (epoch !== undefined) return { resetsAt: new Date(Number(epoch) * 1000).toISOString() };
  const text = CLAUDE_RESETS.exec(message)?.[1]?.trim();
  if (!text) return {};
  if (/^in\b/i.test(text)) {
    let seconds = 0;
    for (const [, count, unit] of text.matchAll(DURATION_PART)) {
      seconds += Number(count) * (UNIT_SECONDS[(unit ?? "s").charAt(0).toLowerCase()] ?? 0);
    }
    seconds = Math.round(seconds);
    return seconds > 0 ? { retryAfterSeconds: seconds } : {};
  }
  const at = nextClockTime(text, now);
  return at === undefined ? {} : { resetsAt: at.toISOString() };
}

/**
 * "3pm", "3:10pm (UTC)", "15:10 (Europe/London)": the next time the clock shows that. A weekly
 * limit's has a date before it: "Dec 29, 9am (UTC)", "Jan 2 at 9:30am".
 */
const CLOCK_TIME =
  /^(?:([a-z]{3,9}) (\d{1,2})(?:,| at)? )?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\s*(?:\(([\w/+-]+)\))?$/i;

const MONTHS = [
  "january",
  "february",
  "march",
  "april",
  "may",
  "june",
  "july",
  "august",
  "september",
  "october",
  "november",
  "december",
];

/** A date names no year. One further ahead than this is taken for one that passed. */
const MAX_DATE_AHEAD_MS = 183 * 86_400_000;

/**
 * When a clock time next comes round, in its time zone (UTC when it names none, which is the
 * sandbox's own zone), or when it does on the date before it, this year or next (NIC-2564).
 * Undefined for anything else: a date that passed or doesn't exist, one with no time, an unknown
 * zone.
 */
export function nextClockTime(text: string, now: Date): Date | undefined {
  const match = CLOCK_TIME.exec(text);
  if (!match) return undefined;
  let hour = Number(match[3]);
  const minute = Number(match[4] ?? 0);
  const half = match[5]?.toLowerCase();
  if (half !== undefined) {
    if (hour < 1 || hour > 12) return undefined;
    hour = (hour % 12) + (half === "pm" ? 12 : 0);
  }
  if (hour > 23 || minute > 59) return undefined;
  const zone = match[6] ?? "UTC";
  let offsetMs: number;
  try {
    offsetMs = zoneOffsetMs(zone, now);
  } catch {
    return undefined;
  }
  // The date as the zone sees it, at that time, then back to UTC.
  const local = new Date(now.getTime() + offsetMs);
  const timeMs = (hour * 60 + minute) * 60_000;
  const year = local.getUTCFullYear();
  if (match[1] !== undefined) {
    const named = match[1].toLowerCase();
    const month = MONTHS.findIndex((name) => name === named || name.slice(0, 3) === named);
    const date = Number(match[2]);
    // A day the month doesn't have falls in another month; so does any day of an unknown one.
    return [year, year + 1]
      .map((each) => new Date(Date.UTC(each, month, date)))
      .filter((day) => day.getUTCMonth() === month)
      .map((day) => atOffsetThen(day.getTime() + timeMs - offsetMs, offsetMs, zone))
      .find((at) => at > now && at.getTime() - now.getTime() <= MAX_DATE_AHEAD_MS);
  }
  const at = Date.UTC(year, local.getUTCMonth(), local.getUTCDate()) + timeMs - offsetMs;
  return atOffsetThen(at <= now.getTime() ? at + 86_400_000 : at, offsetMs, zone);
}

/**
 * A reset worked out with today's offset, with the offset at the reset itself instead, in case a
 * daylight-saving change falls in between.
 */
function atOffsetThen(at: number, offsetMs: number, zone: string): Date {
  return new Date(at + offsetMs - zoneOffsetMs(zone, new Date(at)));
}

/** How far a time zone's wall clock is ahead of UTC at `now`. Throws for an unknown zone. */
function zoneOffsetMs(zone: string, now: Date): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: zone,
    hourCycle: "h23",
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
  }).formatToParts(now);
  const part = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  const wall = Date.UTC(part("year"), part("month") - 1, part("day"), part("hour"), part("minute"));
  return wall - Math.floor(now.getTime() / 60_000) * 60_000;
}

/**
 * Whether a failed result is a plan limit, a rate limit or a refused credential, for the
 * fallback chain. The API's status decides first (429 is throttling); then the error the CLI
 * reported (its result text or error list), and stderr for machine signals only when that
 * report is generic (`classifyReportedFailure`).
 */
export function claudeLimitFailure(result: ResultEvent, stderr: string): LimitFailure | undefined {
  const reported = [result.result, ...(result.errors ?? [])].filter(Boolean).join("\n");
  // 429 is throttling, 529 an overloaded API: both pass soon, so another provider can take the run.
  if (result.api_error_status === 429 || result.api_error_status === 529) {
    const plan = reported === "" ? undefined : classifyClaudeFailure(reported);
    return plan?.kind === "plan_limit" ? plan : { kind: "rate_limit", ...limitTimes(reported) };
  }
  return classifyReportedFailure(reported, stderr, classifyClaudeFailure);
}

/** Stop after this many API retries caused by the credential: retrying won't fix it. */
export const MAX_AUTH_RETRIES = 2;

/**
 * How to ask for the schema. An object schema goes to structured output (`--json-schema`, or
 * the SDK's `outputFormat`), which makes the CLI check the answer too. Anything else is
 * described in the prompt.
 */
export function claudeSchemaFor(schema: z.ZodType): {
  json?: Record<string, unknown>;
  promptSuffix: string;
} {
  const json = schemaJson(schema);
  if (json?.type === "object") return { json, promptSuffix: "" };
  return { promptSuffix: schemaPromptSuffix(json) };
}

/** One attempt's outcome: an answer, or what was wrong with it for the repair turn. */
export type ClaudeAttempt<T> =
  | { kind: "ok"; output: T; usage: HarnessUsage; key: string }
  | { kind: "invalid"; problems: string; usage: HarnessUsage; key: string };

/** Checks a usable result's answer against the schema, and that it holds no credential. */
export function checkAnswer<T>(
  result: ResultEvent,
  schema: z.ZodType<T>,
  secrets: readonly string[],
  keys: readonly string[],
  key: string,
): ClaudeAttempt<T> {
  const usage = usageOf(result);
  if (result.subtype === "error_max_structured_output_retries") {
    return { kind: "invalid", problems: "No output matched the schema.", usage, key };
  }
  const parsed = outputOf(result);
  if (!parsed.ok) return { kind: "invalid", problems: parsed.error, usage, key };
  const checked = schema.safeParse(parsed.value);
  if (!checked.success) {
    return { kind: "invalid", problems: z.prettifyError(checked.error), usage, key };
  }
  // A prompt-injected model could try to post the credential in a finding.
  if (valueContainsSecret(checked.data, secrets)) {
    throw new HarnessError("invalid_output", "The output contained a model credential.", {
      transcriptKeys: keys,
      usage,
    });
  }
  return { kind: "ok", output: checked.data, usage, key };
}

/**
 * Runs the first attempt and, if its answer was invalid, one repair turn that resumes the same
 * session so the model sees its own answer.
 */
export async function withRepair<T>(
  attempt: (n: number, prompt: string) => Promise<ClaudeAttempt<T>>,
  firstPrompt: string,
  secrets: readonly string[],
  keys: string[],
): Promise<HarnessResult<T>> {
  const first = await attempt(1, firstPrompt);
  if (first.kind === "ok") return success(first, first.usage, keys);
  const second = await attempt(2, repairPrompt(first.problems)).catch((error: unknown) => {
    throw withEarlierUsage(error, first.usage, resumedUsage);
  });
  const usage = resumedUsage(first.usage, second.usage);
  if (second.kind === "ok") return success(second, usage, keys);
  throw new HarnessError(
    "invalid_output",
    truncate(redact(`The output was invalid after a repair retry: ${second.problems}`, secrets)),
    { transcriptKeys: keys, usage },
  );
}

/** What `withReadRetry` needs from the adapter. */
export interface ReadRetry<T> {
  /** The batch's changed files the run must touch (`HarnessRunOptions.mustTouch`). */
  mustTouch: readonly string[];
  /** Those files are deleted, so a touch is a search (`HarnessRunOptions.mustSearch`). */
  deleted: boolean;
  /** Whether any turn so far, the retry's included once it ran, touched one of them. */
  touched: () => boolean;
  /** Runs one more turn that resumes the session with this prompt. */
  retry: (prompt: string) => Promise<ClaudeAttempt<T>>;
  secrets: readonly string[];
  keys: string[];
}

/**
 * After an answer whose run touched none of the batch's changed files, one more turn that
 * resumes the same session and names the files to read (`readRetryPrompt`). Touches count across
 * all of the run's turns. A valid answer from a run that now touched a file replaces the first,
 * with the usage of every turn. Anything else fails as `shallow`, so the batch falls back as it
 * would without the retry: a retry that touched nothing, an invalid retry answer (there is no
 * repair after the retry), or a retry turn that failed, such as a timeout. Only a limit or
 * credential failure on the retry keeps its kind, so the provider cools down.
 *
 * Every failure carries the usage of the turns that printed it (`HarnessError.usage`): the first
 * answer's, and the retry's unless its turn was cut off.
 */
export async function withReadRetry<T>(
  answered: HarnessResult<T>,
  options: ReadRetry<T>,
): Promise<HarnessResult<T>> {
  const { mustTouch, deleted, touched, secrets, keys } = options;
  const did = deleted ? "searched for a deleted file" : "read a changed file";
  if (touched()) return answered;
  // A touch that ended without a usable answer: still `shallow`, saying what went wrong.
  const failedRetry = (why: string, usage: HarnessUsage | undefined) =>
    touched()
      ? new HarnessError(
          "shallow",
          truncate(redact(`The model ${did} on the read retry, but ${why}`, secrets)),
          { transcriptKeys: keys, ...(usage === undefined ? {} : { usage }) },
        )
      : shallowError(mustTouch.length, keys, usage, deleted);
  let retried: ClaudeAttempt<T>;
  try {
    retried = await options.retry(readRetryPrompt(mustTouch, deleted));
  } catch (error) {
    const failure = withEarlierUsage(error, answered.usage ?? {}, resumedUsage);
    if (failure instanceof HarnessError && isCooldownReason(failure.kind)) throw failure;
    const detail = error instanceof Error ? error.message : String(error);
    const used = failure instanceof HarnessError ? failure.usage : answered.usage;
    throw failedRetry(`the turn failed: ${detail}`, used);
  }
  const usage = resumedUsage(answered.usage ?? {}, retried.usage);
  const reported = Object.keys(usage).length === 0 ? undefined : usage;
  if (!touched()) throw shallowError(mustTouch.length, keys, reported, deleted);
  if (retried.kind === "invalid") {
    throw failedRetry(`its answer was invalid: ${retried.problems}`, reported);
  }
  return success(retried, usage, keys);
}

/**
 * Usage of a first attempt plus the repair turn that resumed its session. Tokens are per run,
 * but Claude Code restores the session's saved cost on resume, so the repair's
 * `total_cost_usd` normally includes the first attempt's already. A repair that cost less
 * than the first attempt can't include it (the session's cost wasn't saved), so then the two
 * are added.
 */
export function resumedUsage(first: HarnessUsage, second: HarnessUsage): HarnessUsage {
  const sum = addUsage(first, second);
  if (
    first.costUsd !== undefined &&
    second.costUsd !== undefined &&
    second.costUsd >= first.costUsd
  ) {
    sum.costUsd = second.costUsd;
  }
  return sum;
}

/** Parses a message already in hand as a result event, as `findResult` does for a line. */
export function asResult(message: unknown): ResultEvent | undefined {
  const event = resultEvent.safeParse(message);
  return event.success ? event.data : undefined;
}

/**
 * Throws the right HarnessError when a run didn't produce a usable result: it couldn't start,
 * was stopped (deadline, output limit, credential retries) or ended without a result, or the
 * result is an error (`failIfResultFailed`). `noResult` says why there was no result. The error has
 * the usage of a result that was printed.
 */
export function failIfUnusable(
  proc: ProcessResult,
  result: ResultEvent | undefined,
  context: {
    secrets: readonly string[];
    keys: readonly string[];
    timeoutMs: number;
    /** The CLI or SDK that ran, for messages. */
    name: string;
    noResult: () => string;
  },
): asserts result is ResultEvent {
  const { secrets, keys, name } = context;
  const fail = (kind: HarnessError["kind"], message: string): HarnessError =>
    new HarnessError(kind, truncate(redact(message, secrets)), {
      transcriptKeys: keys,
      ...(result === undefined ? {} : { usage: usageOf(result) }),
    });
  if (proc.spawnError) throw fail("process", `Could not start ${name}: ${proc.spawnError.message}`);
  if (proc.stopped === "timeout") throw fail("timeout", `Timed out after ${context.timeoutMs} ms.`);
  if (proc.stopped === "requested") throw fail("auth", "The model API rejected the credential.");
  if (proc.stopped === "output_limit")
    throw fail("process", `${name} wrote more output than allowed.`);
  if (!result) throw fail("process", context.noResult());
  failIfResultFailed(result, proc.stderr, secrets, keys, name);
}

/**
 * Throws the HarnessError for a result that isn't an answer: a refused credential, a rate or
 * plan limit, or any other error, worded with `name` (the CLI or SDK that ran). Returns for a
 * success, and for running out of structured output retries, which a repair turn can fix.
 */
export function failIfResultFailed(
  result: ResultEvent,
  stderr: string,
  secrets: readonly string[],
  keys: readonly string[],
  name: string,
): void {
  const fail = (kind: HarnessError["kind"], message: string, extra: object = {}): HarnessError =>
    new HarnessError(kind, truncate(redact(message, secrets)), {
      transcriptKeys: keys,
      usage: usageOf(result),
      ...extra,
    });
  if (result.api_error_status === 401 || result.api_error_status === 403) {
    throw fail("auth", `The model API rejected the credential (HTTP ${result.api_error_status}).`);
  }
  if (result.subtype === "error_max_structured_output_retries") return;
  if (result.is_error === true || result.subtype !== "success") {
    const detail = result.result || result.errors?.join("; ") || "no detail";
    const limit = claudeLimitFailure(result, stderr);
    if (limit !== undefined) {
      const { kind, ...extra } = limit;
      throw fail(kind, `${name} stopped: ${detail}`, extra);
    }
    throw fail("process", `${name} reported ${result.subtype}: ${detail}`);
  }
}
