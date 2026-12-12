import type { SlackCall } from "../chat/slack/index.js";
import { METRIC_NAMES, type MetricSink } from "../metrics/index.js";

export interface SpendAlertOptions {
  /** The Slack channel id the alert is posted to. Unset, the alert is only logged. */
  readonly channel?: string | undefined;
  /** The month's spend cap, in US dollars. */
  readonly capUsd: number;
  /** Where the highest percent is written as a metric, for the stack's alarm (NIC-1669). */
  readonly metrics?: MetricSink | undefined;
  readonly log?: (message: string, detail: Readonly<Record<string, unknown>>) => void;
}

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
 * A failed post is logged, not thrown.
 */
export function createSpendAlert(
  call: SlackCall,
  {
    channel,
    capUsd,
    metrics,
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
      await call("chat.postMessage", { channel, text: spendAlertText(percent, capUsd) });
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
