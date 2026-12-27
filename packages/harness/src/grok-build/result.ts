import { z } from "zod";
import { HeadTail } from "../headtail.js";
import { classifyFailure, limitTimes, type LimitFailure } from "../limits.js";
import type { HarnessUsage } from "../harness.js";

/**
 * What `agent -p --output-format json` prints when a run succeeds: one JSON object, the same in
 * the pinned build and in 2026.12.10-bbb5732. `result` holds the final answer text.
 * Recent versions add `usage` with camelCase token counts. On failure the CLI exits non-zero
 * and writes the error to stderr instead. Unknown fields are ignored, as the docs ask.
 */
const resultSchema = z.object({
  type: z.literal("result"),
  subtype: z.string(),
  is_error: z.boolean().optional(),
  result: z.string().optional(),
  session_id: z.string().optional(),
  usage: z
    .object({
      inputTokens: z.number().optional(),
      outputTokens: z.number().optional(),
      cacheReadTokens: z.number().optional(),
      cacheWriteTokens: z.number().optional(),
    })
    .optional(),
});

export type GrokBuildResult = z.infer<typeof resultSchema>;

/** The result object, from the last stdout line that holds one. */
export function findGrokBuildResult(stdout: string): GrokBuildResult | undefined {
  const lines = stdout.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]?.trim();
    if (!line?.startsWith("{")) continue;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      continue;
    }
    const parsed = resultSchema.safeParse(value);
    if (parsed.success) return parsed.data;
  }
  return undefined;
}

/**
 * The turn's usage. In the pinned build's print mode (`GROK_BUILD_VERSION`), `inputTokens` is
 * printed with cache reads and writes already taken out, and the CLI adds the turns of one run up
 * itself, so a resumed run's figures are taken as its own turns', not the chat's total. The JSON
 * result says nothing about single requests, so the figures about them stay unset.
 */
export function grokBuildUsage(result: GrokBuildResult | undefined): HarnessUsage {
  const usage = result?.usage;
  const out: HarnessUsage = {};
  if (usage?.inputTokens !== undefined) out.inputTokens = usage.inputTokens;
  if (usage?.outputTokens !== undefined) out.outputTokens = usage.outputTokens;
  if (usage?.cacheReadTokens !== undefined) out.cacheReadTokens = usage.cacheReadTokens;
  if (usage?.cacheWriteTokens !== undefined) out.cacheWriteTokens = usage.cacheWriteTokens;
  return out;
}

/** Words for a limit, and for it having been hit. */
const LIMIT = String.raw`(?:usage|spend(?:ing)?|monthly|team|plan)\s+limit`;
const HIT = String.raw`(?:reached|exceeded|hit|met)`;
/**
 * A Grok Build plan's included usage or spend limit is used up: a limit that was hit, not a mention
 * of one. Matches "You've hit your usage limit", "Your spend limit has been reached", "Spending
 * limit exceeded", "You've used up your included usage for this month", "You're out of fast
 * requests"; not "Upgrade to Pro for higher usage limits", "Check your spend limit in settings"
 * or "Your plan includes 500 requests of included usage". Each optional part is a fixed word
 * followed by whitespace, so the match is linear.
 */
const PLAN_LIMIT = new RegExp(
  [
    String.raw`\b${HIT}\s+(?:(?:your|the|its|this|a)\s+)?(?:[a-z]+\s+)?${LIMIT}`,
    String.raw`\b${LIMIT}\s+(?:(?:has\s+been|was|is)\s+)?${HIT}`,
    String.raw`\b(?:used\s+up|run\s+out\s+of|ran\s+out\s+of|exhausted)\s+(?:(?:all\s+of|your|the|included|monthly|fast)\s+)*(?:usage|requests|quota|credits)`,
    String.raw`\bout\s+of\s+(?:(?:fast|included)\s+)?(?:requests|usage|credits)`,
  ].join("|"),
  "i",
);
/**
 * Wording that says the key was refused, or the CLI has none, connect-rpc's `unauthenticated`
 * included. Not a 403 or "forbidden": the egress proxy refuses a host it doesn't allow with 403
 * too, and that isn't the key's fault.
 */
const AUTH_FAILURE =
  /\bunauthenticated\b|unauthori[sz]ed|invalid api key|api key (?:is )?(?:invalid|revoked|expired)|authentication (?:required|failed)|not (?:authenticated|logged in)|agent login/i;
/** connect-rpc's code for a quota or rate the server enforces, bracketed or not. */
const RESOURCE_EXHAUSTED = /\bresource[_ ]exhausted\b/i;

/** "It resets in 5 days": how the CLI says when a plan's limit lifts, a whole number of one unit. */
const RESETS_IN = /\bresets in (\d{1,4}) (day|hour|minute)s?\b/i;
const UNIT_SECONDS: Record<string, number> = { day: 86_400, hour: 3600, minute: 60 };

/** The wait until a plan's limit resets, when the message gives one (`RESETS_IN`). */
function planReset(message: string): { retryAfterSeconds?: number } {
  const [, count, unit] = RESETS_IN.exec(message) ?? [];
  const seconds = Number(count) * (UNIT_SECONDS[unit?.toLowerCase() ?? ""] ?? 0);
  return seconds > 0 ? { retryAfterSeconds: seconds } : {};
}

/**
 * Whether a Grok Build failure is a plan limit, a rate limit or a refused key, so the fallback chain
 * can move on. Grok Build's plan-limit wording wins, since such messages may carry a 429 or
 * `resource_exhausted` too; then the statuses and wording shared with Codex (`classifyFailure`);
 * then `resource_exhausted` and Grok Build's auth wording. Undefined for any other failure.
 */
export function classifyGrokBuildFailure(whole: string): LimitFailure | undefined {
  // Cut down the way stderr is kept; cutting is idempotent, so the shared classifier's own cut
  // below does nothing more.
  const message = HeadTail.of(whole);
  if (PLAN_LIMIT.test(message)) {
    return { kind: "plan_limit", ...limitTimes(message), ...planReset(message) };
  }
  const shared = classifyFailure(message);
  if (shared !== undefined) return shared;
  if (RESOURCE_EXHAUSTED.test(message)) return { kind: "rate_limit", ...limitTimes(message) };
  return AUTH_FAILURE.test(message) ? { kind: "auth" } : undefined;
}

/**
 * The line the CLI writes to stderr when the account has to do something before it runs, then
 * exits 1 with no result (NIC-2616): "ActionRequiredError: Weekly usage limit reached. It resets
 * in 5 days. Buy credits to keep going now." Only a line that starts with the error's name.
 */
const ACTION_REQUIRED = /^ActionRequiredError: .+$/m;

/** The CLI's own `ActionRequiredError` line, when stderr has one. */
export function grokBuildActionRequired(stderr: string): string | undefined {
  return ACTION_REQUIRED.exec(stderr)?.[0].trim();
}

/**
 * The two messages the CLI writes to stderr when it refuses to start for its key, before it runs
 * anything, then exits 1 with no result: "⚠ Warning: The provided API key is invalid." (in
 * color) when the server refused the key, and "Error: Authentication required. Run 'agent
 * login', ..." when it has no key or login. From the bundled code of the pinned build and
 * 2026.12.10-bbb5732. Only these sentences, as the CLI writes them: any other wording on stderr
 * is still left alone (see `classifyMachineSignals`).
 *
 * The first doesn't prove the key is bad: the pinned build prints it for any answer below 500 to
 * its key exchange that isn't OK (a 429, 400 or 404 too), except a 403 whose body names a sign-in
 * policy. The answer's status isn't printed, so such a failure counts as a refused key here.
 */
const KEY_REFUSED = /\bThe provided API key is invalid\.|\bError: Authentication required\./;

/** Whether stderr holds the CLI's own refusal of its key (`KEY_REFUSED`). */
export function isGrokBuildKeyRefusal(stderr: string): boolean {
  return KEY_REFUSED.test(stderr);
}
