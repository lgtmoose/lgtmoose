import { z } from "zod";
import type { TurnJob } from "../../contracts/index.js";

/**
 * The `action_id` of the stop button on a reply that is still being written. Its `value` is the
 * `messageId` of the turn it stops. The chat loop (NIC-1423) puts the button on the reply.
 */
export const STOP_ACTION_ID = "coworker_stop";

const BlockActions = z.object({
  type: z.literal("block_actions"),
  trigger_id: z.string().min(1),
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
  /** Acknowledge and do nothing. */
  | { readonly kind: "ignore" };

/**
 * Reads a verified interactivity body: form-encoded, with the JSON in its `payload` field. A click
 * on the stop button becomes a stop job for the turn its value names. Every other interaction is
 * ignored. Who may stop a turn is the queue's check (`plan`): only the person who asked.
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
