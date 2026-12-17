import { approvalCard } from "../../approvals/index.js";
import type { PendingAction } from "../../contracts/index.js";
import type { SlackCall } from "./web.js";

/**
 * Sends a held write's approval card (`approvalCard`) to its asker by DM (NIC-1895), and only to
 * them: the card shows the change's values, which the write rule lets the asker alone read. Links
 * aren't unfurled. Throws when Slack can't open the DM or refuses the message.
 */
export function createApprovalCardSender(call: SlackCall) {
  return async (action: PendingAction): Promise<void> => {
    const opened = await call<{ channel?: { id?: unknown } }>("conversations.open", {
      users: action.principal.chat.userId,
    });
    const channel = opened.channel?.id;
    if (typeof channel !== "string")
      throw new Error("Slack conversations.open returned no channel");
    const card = approvalCard(action);
    await call("chat.postMessage", {
      channel,
      text: card.text,
      blocks: card.blocks,
      unfurl_links: false,
      unfurl_media: false,
    });
  };
}
