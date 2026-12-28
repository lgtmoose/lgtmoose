import { SlackApiError, type SlackCall } from "../chat/slack/index.js";
import { METRIC_NAMES, type MetricSink } from "../metrics/index.js";

export interface SpendAlertOptions {
  /** The Slack channel id the alert is posted to. Unset, the alert is only logged. */
  readonly channel?: string | undefined;
  /** The month's spend cap, in US dollars. */
  readonly capUsd: number;
  /** Makes the alerts new again, so a later turn sends them (`SpendBudget.offerAgain`, NIC-2627). */
  readonly offerAgain?: (percents: readonly number[]) => Promise<void>;
  /** Where the highest percent is written as a metric, for the stack's alarm (NIC-1669). */
  readonly metrics?: MetricSink | undefined;
  /** For tests: the wait before the post is sent again. */
  readonly sleep?: (ms: number) => Promise<void>;
  readonly now?: () => number;
  readonly log?: (message: string, detail: Readonly<Record<string, unknown>>) => void;
}

/** How late the second post may start: the turn isn't finished in the queue until it is done. */
const MAX_ALERT_WAIT_MS = 5000;

/**
 * The failures that pass soon, and after which Slack surely didn't post the message. Not
 * `message_limit_exceeded`, which can last: each question until then would write the metric again.
 */
const NOT_TAKEN: ReadonlySet<string> = new Set([
  "ratelimited",
  "rate_limited",
  "service_unavailable",
  "http_503",
]);

/**
 * What the alert says when a month's spend first reaches `percent` of the cap. The spend can be far
 * past that already: a lowered cap's alert goes out as the next question is refused (NIC-2577).
 */
export function spendAlertText(percent: number, capUsd: number): string {
  return (
    `The coworker has used at least ${percent}% of this month's $${formatUsd(capUsd)} spending limit. ` +
    "At or past the limit, it refuses new questions until next month (UTC), unless an admin raises the limit."
  );
}

/**
 * Sends the month's spend alerts (NIC-1491). It logs every threshold a turn reached and, when a
 * channel is set, posts one message there naming the highest: a turn's cost can pass both at
 * once. With `metrics`, it also writes that percent as a metric, whether or not a channel is set.
 * A post that failed is sent once more (NIC-2400), except after a timeout, when Slack may have it,
 * when that would start later than `MAX_ALERT_WAIT_MS` after the first, or in the next month, which
 * the text would be wrong about. One that still fails is logged, not thrown. When each try
 * ended in one of `NOT_TAKEN`, `offerAgain` leaves it to a later turn (NIC-2627). Not after any other:
 * Slack may have it, or, as for a channel the bot isn't in, every later turn would fail the same way.
 */
export function createSpendAlert(
  call: SlackCall,
  {
    channel,
    capUsd,
    offerAgain,
    metrics,
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    now = Date.now,
    log = (message, detail) => console.warn(message, detail),
  }: SpendAlertOptions,
): (percents: readonly number[]) => Promise<void> {
  return async (percents) => {
    if (percents.length === 0) return;
    const percent = Math.max(...percents);
    log("coworker: monthly spend alert", { percents: [...percents], capUsd });
    metrics?.({ [METRIC_NAMES.spendAlertPercent]: { value: percent, unit: "Percent" } });
    if (channel === undefined) return;
    const failures: string[] = [];
    try {
      const post = () =>
        call("chat.postMessage", { channel, text: spendAlertText(percent, capUsd) }).catch(
          (error: unknown) => {
            failures.push(error instanceof SlackApiError ? error.code : "");
            throw error;
          },
        );
      const startedAt = now();
      await post().catch(async (error: unknown) => {
        const { code, retryAfter = 1 } = error instanceof SlackApiError ? error : { code: "" };
        const again = now() + retryAfter * 1000;
        const late = again > startedAt + MAX_ALERT_WAIT_MS || monthOf(again) !== monthOf(startedAt);
        if (code === "timeout" || late) throw error;
        await sleep(retryAfter * 1000);
        return post();
      });
    } catch (error) {
      log("coworker: couldn't post the spend alert", {
        percent,
        error: error instanceof Error ? error.message : "unknown error",
      });
      if (!failures.every((code) => NOT_TAKEN.has(code))) return;
      await offerAgain?.(percents).catch((failed: unknown) => {
        log("coworker: couldn't leave the spend alert to a later turn", {
          percent,
          error: failed instanceof Error ? failed.message : "unknown error",
        });
      });
    }
  };
}

/** The month in UTC, as the spend is counted: `2026-12`. */
function monthOf(ms: number): string {
  return new Date(ms).toISOString().slice(0, 7);
}

function formatUsd(usd: number): string {
  return Number.isInteger(usd) ? String(usd) : usd.toFixed(2);
}
