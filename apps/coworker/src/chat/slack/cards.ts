import {
  approvalCard,
  resultCard,
  type ActionOutcome,
  type CardMessage,
  type UndoOffer,
  UNSENT_FAILURES,
} from "../../approvals/index.js";
import type { PendingAction } from "../../contracts/index.js";
import type { ThreadOutcomeLine } from "../../reply/index.js";
import { escapeMrkdwn } from "./home.js";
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
 * action's card, whether it ran, and for a failure why, in fixed wording (`resultCard`). A write
 * that ran and may be undone (`undoOffer`, NIC-1912), or an undo that failed unsent and may be tried
 * again (NIC-2261), gets an Undo button and until when it works; if that can't be read, the card
 * goes without it. `again` when an earlier message may have reached them (NIC-2624). No text from the source's answer
 * is sent. Links aren't unfurled. Throws when Slack can't open the DM or refuses the message.
 */
export function createActionResultSender(
  call: SlackCall,
  undoOffer?: (action: PendingAction) => Promise<UndoOffer | undefined>,
  log: (message: string, detail: Readonly<Record<string, unknown>>) => void = (message, detail) =>
    console.warn(message, detail),
) {
  return async (action: PendingAction, outcome: ActionOutcome, again = false): Promise<void> => {
    let offer: UndoOffer | undefined;
    if (outcome.state === "done" || UNSENT_FAILURES.includes(outcome.failure)) {
      try {
        offer = await undoOffer?.(action);
      } catch (error) {
        log("coworker: couldn't read until when a write may be undone", {
          actionId: action.id,
          error: error instanceof Error ? error.name : typeof error,
        });
      }
    }
    await sendToAsker(call, action, resultCard(action, outcome, offer, again));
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

/** The text of an approved write's thread line (`createThreadOutcomePost`, NIC-1896). */
export function threadOutcomeText(line: ThreadOutcomeLine): string {
  // A tool's name comes from its source, which a custom source sets itself: escaped, and with no
  // backtick to end the code span early.
  const tool = escapeMrkdwn(line.tool.replaceAll("`", "'"));
  const text =
    line.outcome === "done"
      ? `<@${line.askerUserId}>'s write \`${tool}\` was approved and ran.`
      : `<@${line.askerUserId}>'s write \`${tool}\` was approved, but something went wrong. They have the details by DM.`;
  return line.again ? `${text} This line was sent late and may repeat an earlier one.` : text;
}

/**
 * Posts an approved write's outcome line in the thread it was asked in (NIC-1896). Links aren't
 * unfurled. Throws when Slack refuses the message.
 */
export function createThreadOutcomePoster(call: SlackCall) {
  return async (line: ThreadOutcomeLine): Promise<void> => {
    await call("chat.postMessage", {
      channel: line.place.channelId,
      thread_ts: line.place.threadId,
      text: threadOutcomeText(line),
      unfurl_links: false,
      unfurl_media: false,
    });
  };
}
