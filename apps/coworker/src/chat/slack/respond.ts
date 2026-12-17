import type { ClickAnswer } from "../../approvals/index.js";

export interface SlackResponderOptions {
  readonly timeoutMs: number;
  readonly fetch?: typeof fetch;
}

/**
 * Sends a click's answer to its `response_url` (NIC-1891): a replacement for the message the
 * buttons are on, or a message only the clicker sees. Throws when Slack doesn't answer 200 in
 * time. The URL is one the signed click named, on `hooks.slack.com` (`readSlackInteraction`).
 */
export function createSlackResponder(options: SlackResponderOptions) {
  const send = options.fetch ?? fetch;
  return async (responseUrl: string, answer: ClickAnswer): Promise<void> => {
    const body =
      answer.kind === "replace"
        ? { replace_original: true, text: answer.message.text, blocks: answer.message.blocks }
        : { response_type: "ephemeral", replace_original: false, text: answer.text };
    const response = await send(responseUrl, {
      method: "POST",
      headers: { "content-type": "application/json; charset=utf-8" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(options.timeoutMs),
    });
    if (!response.ok) throw new Error(`Slack answered ${String(response.status)}`);
  };
}
