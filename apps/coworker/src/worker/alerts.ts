import { SlackApiError, type SlackCall } from "../chat/slack/index.js";
import { METRIC_NAMES, type MetricSink } from "../metrics/index.js";

export interface SpendAlertOptions {
  /** The Slack channel id the alert is posted to. Unset, the alert is only logged. */
  readonly channel?: string | undefined;
  /** The month's spend cap, in US dollars. */
  readonly capUsd: number;
  /** Where the highest percent is written as a metric, for the stack's alarm (NIC-1669). */
  readonly metrics?: MetricSink | undefined;
  /** For tests: the wait before the post is sent again. */
  readonly sleep?: (ms: number) => Promise<void>;
  readonly log?: (message: string, detail: Readonly<Record<string, unknown>>) => void;
}

/** The longest the post waits for Slack: the turn isn't finished in the queue until it is done. */
const MAX_ALERT_WAIT_S = 5;

/** What the alert says when a month's spend first reaches `percent` of the cap. */
export function spendAlertText(percent: number, capUsd: number): string {
  return (
    `The coworker has used ${percent}% of this month's $${formatUsd(capUsd)} spending limit. ` +
    "At the limit it refuses new questions until next month, unless an admin raises the limit."
  );
}

/**
 * Sends the month's spend alerts (NIC-1491). It logs every threshold a turn reached and, when a
 * channel is set, posts one message there naming the highest: a turn's cost can pass both at
 * once. With `metrics`, it also writes that percent as a metric, whether or not a channel is set.
 * A post that failed is sent once more (NIC-2400), except after a timeout, when Slack may have it,
 * or when Slack asks to wait longer than `MAX_ALERT_WAIT_S`. One that fails for good is logged, not
 * thrown.
 */
export function createSpendAlert(
  call: SlackCall,
  {
    channel,
    capUsd,
    metrics,
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    log = (message, detail) => console.warn(message, detail),
  }: SpendAlertOptions,
): (percents: readonly number[]) => Promise<void> {
  return async (percents) => {
    if (percents.length === 0) return;
    const percent = Math.max(...percents);
    log("coworker: monthly spend alert", { percents: [...percents], capUsd });
    metrics?.({ [METRIC_NAMES.spendAlertPercent]: { value: percent, unit: "Percent" } });
    if (channel === undefined) return;
    try {
      const post = () =>
        call("chat.postMessage", { channel, text: spendAlertText(percent, capUsd) });
      await post().catch(async (error: unknown) => {
        const { code, retryAfter = 1 } = error instanceof SlackApiError ? error : { code: "" };
        if (code === "timeout" || retryAfter > MAX_ALERT_WAIT_S) throw error;
        await sleep(retryAfter * 1000);
        return post();
      });
    } catch (error) {
      log("coworker: couldn't post the spend alert", {
        percent,
        error: error instanceof Error ? error.message : "unknown error",
      });
    }
  };
}

function formatUsd(usd: number): string {
  return Number.isInteger(usd) ? String(usd) : usd.toFixed(2);
}
