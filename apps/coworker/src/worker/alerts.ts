import type { SlackCall } from "../chat/slack/index.js";

export interface SpendAlertOptions {
  /** The Slack channel id the alert is posted to. Unset, the alert is only logged. */
  readonly channel?: string | undefined;
  /** The month's spend cap, in US dollars. */
  readonly capUsd: number;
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
 * Sends the month's spend alerts (NIC-1491): logs each turn's alert and, when a channel is set,
 * posts it there. A turn's cost can pass both thresholds at once; one message then names the
 * higher. A failed post is logged, not thrown.
 */
export function createSpendAlert(
  call: SlackCall,
  { channel, capUsd, log = (message, detail) => console.warn(message, detail) }: SpendAlertOptions,
): (percents: readonly number[]) => Promise<void> {
  return async (percents) => {
    if (percents.length === 0) return;
    const percent = Math.max(...percents);
    log("coworker: monthly spend alert", { percent, capUsd });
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
