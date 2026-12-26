import { SlackApiError } from "../chat/slack/index.js";
import { errorKind } from "../gateway/index.js";

/** Postgres's codes, such as `53300` (too many connections). Each holds a digit; `EPIPE` doesn't. */
const SQLSTATE = /^(?=.*\d)[0-9A-Z]{5}$/;

/**
 * What a log line may say about an error that stopped a turn (NIC-2226): Slack's method and error
 * code, Postgres's error code, or the error's kind (`errorKind`). Never its message, which could
 * quote someone's text.
 */
export function failureDetail(error: unknown): Readonly<Record<string, unknown>> {
  if (error instanceof SlackApiError) {
    return { error: error.name, method: error.method, code: error.code };
  }
  const sqlState = sqlStateOf(error);
  return { ...errorKind(error), ...(sqlState === undefined ? {} : { sqlState }) };
}

/** Slack's answers to an edit (`is_inactive`) or a post in a channel the bot can't use any more. */
const REFUSED = new Set([
  "is_inactive",
  "is_archived",
  "not_in_channel",
  "channel_not_found",
  "restricted_action_read_only_channel",
  "restricted_action_thread_only_channel",
]);

export function channelRefused(error: unknown): boolean {
  return error instanceof SlackApiError && REFUSED.has(error.code);
}

/**
 * What a log line says about an error no one expected (NIC-2508): `failureDetail`, and the stack,
 * which starts with the message. Its other fields are left out: Postgres's `detail` can quote a
 * row's values.
 */
export function crashDetail(error: unknown): Readonly<Record<string, unknown>> {
  return { ...failureDetail(error), ...(error instanceof Error ? { stack: error.stack } : {}) };
}

/** The error's Postgres code, or its cause's: the query builder wraps the driver's error. */
function sqlStateOf(error: unknown): string | undefined {
  for (const one of [error, error instanceof Error ? error.cause : undefined]) {
    if (typeof one !== "object" || one === null) continue;
    const { code } = one as { code?: unknown };
    if (typeof code === "string" && SQLSTATE.test(code)) return code;
  }
  return undefined;
}
