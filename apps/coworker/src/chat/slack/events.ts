import { z } from "zod";
import type { TurnJob } from "../../contracts/index.js";

const UrlVerification = z.object({
  type: z.literal("url_verification"),
  challenge: z.string(),
});

/** The fields of an Events API message the coworker reads. Slack sends many more. */
const SlackMessageEvent = z.object({
  type: z.string(),
  channel: z.string().min(1),
  user: z.string().min(1).optional(),
  ts: z.string().min(1),
  thread_ts: z.string().min(1).optional(),
  channel_type: z.string().optional(),
  subtype: z.string().optional(),
  bot_id: z.string().optional(),
});

const EventCallback = z.object({
  type: z.literal("event_callback"),
  team_id: z.string().min(1),
  event_id: z.string().min(1),
  event: SlackMessageEvent,
});

const SlackBody = z.discriminatedUnion("type", [UrlVerification, EventCallback]);

/** What to do with a verified Events API request. */
export type SlackEventAction =
  /** Answer Slack's URL check with its challenge. */
  | { readonly kind: "challenge"; readonly challenge: string }
  /** Enqueue this job. `eventId` is the key the queue dedupes on, so a retried event runs once. */
  | { readonly kind: "turn"; readonly eventId: string; readonly job: TurnJob }
  /** Acknowledge and do nothing. */
  | { readonly kind: "ignore" };

/**
 * Reads a verified Events API body. A person's app mention, or their message in a DM with the app,
 * becomes a turn. Everything else is ignored: other event types, messages from bots (the coworker's
 * own replies included), and every DM with a subtype: edits, and also a DM sent with a file
 * (`file_share`), which the coworker can't read yet.
 */
export function readSlackEvent(rawBody: string, receivedAt: Date): SlackEventAction {
  let json: unknown;
  try {
    json = JSON.parse(rawBody);
  } catch {
    return { kind: "ignore" };
  }
  const parsed = SlackBody.safeParse(json);
  if (!parsed.success) {
    return { kind: "ignore" };
  }
  const body = parsed.data;
  if (body.type === "url_verification") {
    return { kind: "challenge", challenge: body.challenge };
  }
  const { event } = body;
  const asksTheApp =
    event.type === "app_mention" ||
    (event.type === "message" && event.channel_type === "im" && event.subtype === undefined);
  if (event.user === undefined || event.bot_id !== undefined || !asksTheApp) {
    return { kind: "ignore" };
  }
  return {
    kind: "turn",
    eventId: body.event_id,
    job: {
      version: 1,
      kind: "turn",
      messageId: event.ts,
      platform: "slack",
      workspaceId: body.team_id,
      channelId: event.channel,
      // A message that starts a thread is its own thread.
      threadId: event.thread_ts ?? event.ts,
      userId: event.user,
      receivedAt: receivedAt.toISOString(),
    },
  };
}
