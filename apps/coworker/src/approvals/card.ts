import type { PendingAction } from "../contracts/index.js";
import type { ActionFailure, ActionOutcome } from "./runs.js";
import type { UndoOffer } from "./undo.js";

/** The `action_id` of a card's approve button. Its `value` is `<action id>:<revision>`. */
export const APPROVE_ACTION_ID = "coworker_approve";

/** The `action_id` of a card's deny button. Its `value` is `<action id>:<revision>`. */
export const DENY_ACTION_ID = "coworker_deny";

/** The `action_id` of a done write's Undo button (NIC-1912). Its `value` is the write's id. */
export const UNDO_ACTION_ID = "coworker_undo";

/**
 * The most characters Slack takes in a section's text, counted here in UTF-16 units, the larger
 * count for an emoji: Slack doesn't say which it counts.
 */
const MAX_SECTION_CHARS = 3000;

/** What ends a title or a row too long for its section. */
const CUT_MARKER = "… (cut)";

/** What starts each further section of one long line, so it can't pass for another argument's. */
const CONTINUED = "(continued) ";

/** How a card ends, once it has no buttons. */
export type CardOutcome = "approved" | "denied" | "expired" | "done" | "failed";

/**
 * What the message's own `text` calls the change. Slack reads that text as mrkdwn for notifications,
 * and it is all a turn asked under the card reads of it (NIC-2432). So it names the tool, with only
 * characters that mrkdwn can't draw, and no string of the summary.
 */
function changeName(action: PendingAction): string {
  return `A change you asked for (\`${action.tool.replaceAll(/[^\w.-]/g, "")}\`)`;
}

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
    // With until when: the text stays as it is once the card has expired (NIC-2638).
    text: `${changeName(action)} waits for your approval until ${action.expiresAt}.`,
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

const AGAIN_TEXT =
  "This is about a change you already approved: an earlier message with its result may not have reached you.";

const OUTCOME_TEXT: Record<CardOutcome, string> = {
  // The card never changes again, so this must stay true once the write has run (NIC-2432).
  approved: "Approved. How it went comes as a new message in this DM, outside this card's thread.",
  denied: "Denied. Nothing was sent.",
  expired: "Expired: no one approved it in time. Nothing was sent.",
  done: "Approved, and it ran.",
  failed: "Approved, but it failed when it ran.",
};

/**
 * Why a run failed, for its asker (NIC-1899): fixed wording for each failure code, so no text from
 * the source's answer is ever shown.
 */
const FAILURE_TEXT: Record<ActionFailure, string> = {
  interrupted:
    "It stopped while it ran, so I can't tell whether the change was made. It won't run again: check before you ask again.",
  "not-allowed":
    "When I checked again before sending it, you weren't allowed to make this change, so nothing was sent. The write rule or my list of people may have changed since you asked. You can ask again; if that fails too, an admin can check both.",
  paused: "The coworker was paused, so nothing was sent.",
  "writes-off":
    "An admin turned writes off, for this source or for every source, so nothing was sent.",
  "check-failed": "I couldn't check the write rule again, so nothing was sent. You can try again.",
  "no-write-token": "Its source has no write access set up, so nothing was sent.",
  "not-connected": "I couldn't connect to its source, so nothing was sent. You can try again.",
  "token-refused":
    "Its source refused the team's token for writes, so nothing was sent. An admin must check that token.",
  "source-failed":
    "The source answered with an error, or didn't answer in time. If it didn't answer, the change may have been made: check before you ask again.",
};

/** A newer version that shares the database may store a code this one doesn't know (NIC-2712). */
const UNKNOWN_FAILURE_TEXT =
  "I can't tell why, or whether the change was made: check before you ask again.";

function failureText(failure: string): string {
  const known: Readonly<Record<string, string | undefined>> = FAILURE_TEXT;
  return known[failure] ?? UNKNOWN_FAILURE_TEXT;
}

/**
 * The card once it has an outcome: the same summary, no buttons, and what became of it. A failed
 * run's card also says why (`failure`), in fixed wording. So does the message's own text, the only
 * part a turn asked under the card reads: a run that failed may still have made the change (NIC-2506).
 */
export function decidedCard(
  action: PendingAction,
  outcome: CardOutcome,
  failure?: ActionFailure,
): CardMessage {
  const said = OUTCOME_TEXT[outcome];
  const why = outcome === "failed" && failure !== undefined ? ` ${failureText(failure)}` : "";
  return {
    text: `${changeName(action)}: ${said}${why}`,
    blocks: [
      ...summaryBlocks(action),
      { type: "context", elements: [{ type: "plain_text", text: `${said}${why}` }] },
    ],
  };
}

/**
 * The card for an action that ended: `decidedCard`, and, when its asker may undo a write (NIC-1912),
 * or try again an undo that failed unsent (NIC-2261), until when, and an Undo button that carries
 * only the write's id. `again` when an earlier message with it may have arrived, which it then says,
 * so two of them don't look like two changes (NIC-2624). The message's own text says until when too,
 * for a question asked under it, such as "undo that" (NIC-2638).
 */
export function resultCard(
  action: PendingAction,
  outcome: ActionOutcome,
  undo?: UndoOffer,
  again = false,
): CardMessage {
  const failure = outcome.state === "failed" ? outcome.failure : undefined;
  const decided = decidedCard(action, outcome.state, failure);
  const card = again
    ? {
        text: `${decided.text} ${AGAIN_TEXT}`,
        blocks: [
          ...decided.blocks,
          { type: "context", elements: [{ type: "plain_text", text: AGAIN_TEXT }] },
        ],
      }
    : decided;
  if (undo === undefined) return card;
  const can =
    outcome.state === "done" ? "You can undo it until" : "You can try the undo again until";
  const until = `${can} ${undo.until.toISOString()}`;
  return {
    text: `${card.text} ${until}, with this message's Undo button.`,
    blocks: [
      ...card.blocks,
      {
        type: "context",
        elements: [{ type: "plain_text", text: `${until}.` }],
      },
      {
        type: "actions",
        elements: [
          {
            type: "button",
            action_id: UNDO_ACTION_ID,
            text: { type: "plain_text", text: "Undo" },
            value: undo.writeId,
          },
        ],
      },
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
    blocks.push(...listSections(summary.consequences.map((line) => `• ${line}`)));
  }
  blocks.push({
    type: "context",
    elements: [{ type: "plain_text", text: `Tool: ${action.tool}` }],
  });
  return blocks;
}

/**
 * The lines in as few sections as hold them all, so none is cut off (NIC-2177): a line longer than
 * a section goes on in the next ones (NIC-2259).
 */
function listSections(lines: readonly string[]): Record<string, unknown>[] {
  const texts: string[] = [];
  for (const line of lines.flatMap(pieces)) {
    const last = texts.at(-1);
    const joined = last === undefined ? line : `${last}\n${line}`;
    if (last === undefined || joined.length > MAX_SECTION_CHARS) texts.push(line);
    else texts[texts.length - 1] = joined;
  }
  return texts.map(section);
}

/** A line in pieces that each fit a section. */
function pieces(line: string): string[] {
  const all: string[] = [];
  let rest = line;
  while (rest.length > 0 || all.length === 0) {
    const start = all.length === 0 ? "" : CONTINUED;
    const piece = head(rest, MAX_SECTION_CHARS - start.length);
    all.push(`${start}${piece}`);
    rest = rest.slice(piece.length);
  }
  return all;
}

/** The first `max` UTF-16 units of the text, or one fewer, so no character is split. */
function head(text: string, max: number): string {
  const cut = text.slice(0, max);
  return cut.length < text.length && /[\uD800-\uDBFF]$/.test(cut) ? cut.slice(0, -1) : cut;
}

/** `expand` stops Slack from folding long text behind "See more", which an approver may not open. */
function section(text: string): Record<string, unknown> {
  const shown = { type: "plain_text", text: plain(text), emoji: false };
  return { type: "section", text: shown, expand: true };
}

/** Cut to what a section takes. `plain_text` draws no mentions, links or formatting. */
function plain(text: string): string {
  if (text === "") return " ";
  return text.length <= MAX_SECTION_CHARS
    ? text
    : head(text, MAX_SECTION_CHARS - CUT_MARKER.length) + CUT_MARKER;
}
