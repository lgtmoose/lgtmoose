import { SlackApiError } from "../chat/slack/index.js";
import { errorKind } from "../gateway/index.js";

/**
 * What a log line may say about an error that stopped a turn (NIC-2226): Slack's method and error
 * code, Postgres's error code, or the error's kind (`errorKind`). Never its message, which could
 * quote someone's text.
 */
export function failureDetail(error: unknown): Readonly<Record<string, unknown>> {
  if (error instanceof SlackApiError) {
    return { error: error.name, method: error.method, code: error.code };
  }
  return errorKind(error);
}

/** Slack's answers to an edit (`is_inactive`) or a post in a channel or thread the bot can't use (any more). */
const REFUSED = new Set([
  "is_inactive",
  "is_archived",
  "not_in_channel",
  "channel_not_found",
  "restricted_action_read_only_channel",
  "restricted_action_thread_only_channel",
  "restricted_action_non_threadable_channel",
  "restricted_action_thread_locked",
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
