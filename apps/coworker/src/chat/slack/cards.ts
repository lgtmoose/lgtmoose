import {
  approvalCard,
  decidedCard,
  type ActionOutcome,
  type CardMessage,
} from "../../approvals/index.js";
import type { PendingAction } from "../../contracts/index.js";
import type { SlackCall } from "./web.js";

/**
 * Sends a held write's approval card (`approvalCard`) to its asker by DM (NIC-1895), and only to
 * them: the card shows the change's values, which the write rule lets the asker alone read. Links
 * aren't unfurled. Throws when Slack can't open the DM or refuses the message.
 */
export function createApprovalCardSender(call: SlackCall) {
  return async (action: PendingAction): Promise<void> => {
    await sendToAsker(call, action, approvalCard(action));
  };
}

/**
 * Tells an approved action's asker how its run ended (NIC-1899), by DM and only to them: the
 * action's card with no buttons, whether it ran, and for a failure why, in fixed wording
 * (`decidedCard`). No text from the source's answer is sent. Links aren't unfurled. Throws when
 * Slack can't open the DM or refuses the message.
 */
export function createActionResultSender(call: SlackCall) {
  return async (action: PendingAction, outcome: ActionOutcome): Promise<void> => {
    const card =
      outcome.state === "done"
        ? decidedCard(action, "done")
        : decidedCard(action, "failed", outcome.failure);
    await sendToAsker(call, action, card);
  };
}

async function sendToAsker(call: SlackCall, action: PendingAction, card: CardMessage) {
  const opened = await call<{ channel?: { id?: unknown } }>("conversations.open", {
    users: action.principal.chat.userId,
  });
  const channel = opened.channel?.id;
  if (typeof channel !== "string") throw new Error("Slack conversations.open returned no channel");
  await call("chat.postMessage", {
    channel,
    text: card.text,
    blocks: card.blocks,
    unfurl_links: false,
    unfurl_media: false,
  });
}
