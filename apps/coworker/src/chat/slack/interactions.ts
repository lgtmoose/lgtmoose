import { z } from "zod";
import {
  APPROVE_ACTION_ID,
  DENY_ACTION_ID,
  UNDO_ACTION_ID,
  type ApprovalClick,
  type UndoClick,
} from "../../approvals/index.js";
import type { TurnJob } from "../../contracts/index.js";

/**
 * The `action_id` of the stop button on a reply that is still being written. Its `value` is the
 * `messageId` of the turn it stops. The chat loop (NIC-1423) puts the button on the reply.
 */
export const STOP_ACTION_ID = "coworker_stop";

const BlockActions = z.object({
  type: z.literal("block_actions"),
  trigger_id: z.string().min(1),
  /** Where the answer to this click goes. Slack gives one for a click on a message. */
  response_url: z.string().optional(),
  team: z.object({ id: z.string().min(1) }),
  user: z.object({ id: z.string().min(1) }),
  channel: z.object({ id: z.string().min(1) }),
  container: z.object({
    message_ts: z.string().min(1),
    thread_ts: z.string().min(1).optional(),
  }),
  /** The message the button is on. Slack leaves it out for an ephemeral message. */
  message: z.object({ thread_ts: z.string().min(1).optional() }).optional(),
  actions: z.array(
    z.object({
      action_id: z.string(),
      value: z.string().optional(),
    }),
  ),
});

/** What to do with a verified interactivity request. */
export type SlackInteractionAction =
  /** Enqueue this job. `eventId` is the key the queue dedupes on. */
  | { readonly kind: "stop"; readonly eventId: string; readonly job: TurnJob }
  /** Decide a held write, and answer at `responseUrl` (NIC-1891). */
  | { readonly kind: "decide"; readonly click: ApprovalClick; readonly responseUrl: string }
  /** Undo a done write, and answer at `responseUrl` (NIC-1912). */
  | { readonly kind: "undo"; readonly click: UndoClick; readonly responseUrl: string }
  /** Acknowledge and do nothing. */
  | { readonly kind: "ignore" };

/**
 * Reads a verified interactivity body: form-encoded, with the JSON in its `payload` field. A click
 * on the stop button becomes a stop job for the turn its value names. A click on an approval
 * card's approve or deny button becomes a decision on the action and revision its value names, by
 * the account that clicked (NIC-1891). A click on a done write's Undo button becomes an undo of the
 * write its value names, by the account that clicked (NIC-1912). Every other interaction is ignored. Who may stop a turn is the queue's check (`plan`): only the person who asked.
 */
export function readSlackInteraction(rawBody: string, receivedAt: Date): SlackInteractionAction {
  const payload = new URLSearchParams(rawBody).get("payload");
  if (payload === null) {
    return { kind: "ignore" };
  }
  let json: unknown;
  try {
    json = JSON.parse(payload);
  } catch {
    return { kind: "ignore" };
  }
  const parsed = BlockActions.safeParse(json);
  if (!parsed.success) {
    return { kind: "ignore" };
  }
  const body = parsed.data;
  const decide = readApprovalClick(body);
  if (decide !== undefined) return decide;
  const undo = readUndoClick(body);
  if (undo !== undefined) return undo;
  const stop = body.actions.find((action) => action.action_id === STOP_ACTION_ID);
  if (stop?.value === undefined || stop.value === "") {
    return { kind: "ignore" };
  }
  return {
    kind: "stop",
    // Slack doesn't retry a click, and each click has its own trigger id.
    eventId: `click:${body.trigger_id}`,
    job: {
      version: 1,
      kind: "stop",
      messageId: stop.value,
      platform: "slack",
      workspaceId: body.team.id,
      channelId: body.channel.id,
      // The button is on the coworker's reply, inside the thread it answers. Slack names that
      // thread in `container` or in `message`, depending on the payload.
      threadId: body.container.thread_ts ?? body.message?.thread_ts ?? body.container.message_ts,
      userId: body.user.id,
      receivedAt: receivedAt.toISOString(),
    },
  };
}

/** Slack's own host for a click's `response_url`. */
const RESPONSE_HOST = "hooks.slack.com";

/** `<action id>:<revision>`, as `approvalCard` writes it. */
const DECISION_VALUE = /^([0-9a-f-]{36}):([1-9][0-9]{0,8})$/;

function readApprovalClick(body: z.infer<typeof BlockActions>): SlackInteractionAction | undefined {
  const button = body.actions.find(
    (action) => action.action_id === APPROVE_ACTION_ID || action.action_id === DENY_ACTION_ID,
  );
  if (button === undefined) return undefined;
  const match = DECISION_VALUE.exec(button.value ?? "");
  const responseUrl = body.response_url;
  if (match === null || responseUrl === undefined || !isSlackResponseUrl(responseUrl)) {
    return { kind: "ignore" };
  }
  return {
    kind: "decide",
    responseUrl,
    click: {
      actionId: match[1] ?? "",
      revision: Number(match[2]),
      decision: button.action_id === APPROVE_ACTION_ID ? "approved" : "denied",
      by: { platform: "slack", workspaceId: body.team.id, userId: body.user.id },
    },
  };
}

/** A write's id, as `resultCard` writes it. */
const UNDO_VALUE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function readUndoClick(body: z.infer<typeof BlockActions>): SlackInteractionAction | undefined {
  const button = body.actions.find((action) => action.action_id === UNDO_ACTION_ID);
  if (button === undefined) return undefined;
  const actionId = button.value ?? "";
  const responseUrl = body.response_url;
  if (!UNDO_VALUE.test(actionId) || responseUrl === undefined || !isSlackResponseUrl(responseUrl)) {
    return { kind: "ignore" };
  }
  return {
    kind: "undo",
    responseUrl,
    click: { actionId, by: { platform: "slack", workspaceId: body.team.id, userId: body.user.id } },
  };
}

function isSlackResponseUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.hostname === RESPONSE_HOST;
  } catch {
    return false;
  }
}
