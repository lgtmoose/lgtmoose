import type { PendingAction } from "../contracts/index.js";
import { CUT_MARKER } from "./summary.js";

/** The `action_id` of a card's approve button. Its `value` is `<action id>:<revision>`. */
export const APPROVE_ACTION_ID = "coworker_approve";

/** The `action_id` of a card's deny button. Its `value` is `<action id>:<revision>`. */
export const DENY_ACTION_ID = "coworker_deny";

/** The most characters Slack takes in a section's text. */
const MAX_SECTION_CHARS = 3000;

/** How a card ends, once it has no buttons. */
export type CardOutcome = "approved" | "denied" | "expired" | "done" | "failed";

/**
 * The message's own `text`, which Slack reads as mrkdwn for notifications: fixed wording, so no
 * summary string is ever drawn there.
 */
const APPROVAL_TEXT = "A change you asked for waits for your approval.";

/** A Slack message: its notification text and its blocks. */
export interface CardMessage {
  readonly text: string;
  readonly blocks: readonly Record<string, unknown>[];
}

/**
 * The approval card for a pending action (NIC-1891): its stored summary's title, what changes
 * (Now and After), its consequences, and an approve and a deny button. Every string from the
 * summary goes in `plain_text`, so no mention, link or formatting in it is drawn. The buttons
 * carry only the action's id and revision. A destructive change gets a danger-styled approve
 * button, and its title starts "Destructive change".
 */
export function approvalCard(action: PendingAction): CardMessage {
  const value = `${action.id}:${String(action.revision)}`;
  return {
    text: APPROVAL_TEXT,
    blocks: [
      ...summaryBlocks(action),
      {
        type: "context",
        elements: [{ type: "plain_text", text: `Waits for approval until ${action.expiresAt}.` }],
      },
      {
        type: "actions",
        elements: [
          {
            type: "button",
            action_id: APPROVE_ACTION_ID,
            text: { type: "plain_text", text: "Approve" },
            style: action.summary.destructive ? "danger" : "primary",
            value,
          },
          {
            type: "button",
            action_id: DENY_ACTION_ID,
            text: { type: "plain_text", text: "Deny" },
            value,
          },
        ],
      },
    ],
  };
}

const OUTCOME_TEXT: Record<CardOutcome, string> = {
  approved: "Approved. Nothing has run yet.",
  denied: "Denied. Nothing was sent.",
  expired: "Expired: no one approved it in time. Nothing was sent.",
  done: "Approved, and it ran.",
  failed: "Approved, but it failed when it ran.",
};

/** The card once it has an outcome: the same summary, no buttons, and what became of it. */
export function decidedCard(action: PendingAction, outcome: CardOutcome): CardMessage {
  return {
    text: `A change you asked for: ${OUTCOME_TEXT[outcome]}`,
    blocks: [
      ...summaryBlocks(action),
      { type: "context", elements: [{ type: "plain_text", text: OUTCOME_TEXT[outcome] }] },
    ],
  };
}

function summaryBlocks(action: PendingAction): Record<string, unknown>[] {
  const { summary } = action;
  const title = summary.destructive ? `Destructive change: ${summary.title}` : summary.title;
  const blocks: Record<string, unknown>[] = [section(title)];
  if (summary.rows.length > 0) {
    blocks.push(
      section(
        summary.rows
          .map(
            (row) =>
              `${row.label}\nNow: ${row.before ?? "(new)"}\nAfter: ${row.after ?? "(removed)"}`,
          )
          .join("\n\n"),
      ),
    );
  }
  if (summary.consequences.length > 0) {
    blocks.push(section(summary.consequences.map((line) => `• ${line}`).join("\n")));
  }
  blocks.push({
    type: "context",
    elements: [{ type: "plain_text", text: `Tool: ${action.tool}` }],
  });
  return blocks;
}

function section(text: string): Record<string, unknown> {
  return { type: "section", text: { type: "plain_text", text: plain(text), emoji: false } };
}

/** Cut to what a section takes. `plain_text` draws no mentions, links or formatting. */
function plain(text: string): string {
  const chars = Array.from(text === "" ? " " : text);
  return chars.length <= MAX_SECTION_CHARS
    ? chars.join("")
    : chars.slice(0, MAX_SECTION_CHARS - CUT_MARKER.length).join("") + CUT_MARKER;
}
