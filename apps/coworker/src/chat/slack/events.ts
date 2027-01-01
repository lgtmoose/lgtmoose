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

/**
 * A change to a Slack account (`user_change`). `deleted` is true once it is deactivated or
 * deprovisioned. Read only for that.
 */
const UserChangeEvent = z.object({
  type: z.literal("user_change"),
  user: z.object({ id: z.string().min(1), deleted: z.boolean().optional() }),
});

/**
 * A person opened the app in Slack (`app_home_opened`). `tab` is `home` for the Home tab and
 * `messages` for the DM. Only the opener's id is read.
 */
const AppHomeOpenedEvent = z.object({
  type: z.literal("app_home_opened"),
  user: z.string().min(1),
  tab: z.string().optional(),
});

const EventCallback = z.object({
  type: z.literal("event_callback"),
  team_id: z.string().min(1),
  event_id: z.string().min(1),
  /** Whose install the event is for: the app's own bot user, marked `is_bot`, and its workspace. */
  authorizations: z
    .array(
      z.object({
        team_id: z.string().nullish(),
        user_id: z.string().nullish(),
        is_bot: z.boolean().optional(),
      }),
    )
    .optional(),
  event: z.unknown(),
});

const SlackBody = z.discriminatedUnion("type", [UrlVerification, EventCallback]);

/** What to do with a verified Events API request. */
export type SlackEventAction =
  /** Answer Slack's URL check with its challenge. */
  | { readonly kind: "challenge"; readonly challenge: string }
  /** Enqueue this job. `eventId` is the key the queue dedupes on, so a retried event runs once. */
  | { readonly kind: "turn"; readonly eventId: string; readonly job: TurnJob }
  /**
   * This Slack account was deactivated or deprovisioned: delete what the coworker keeps for it
   * that only it may use, its sign-ins to custom sources (NIC-1504, NIC-1871), pause the
   * routines it created (NIC-1969), and expire the writes it asked for that are still held
   * (NIC-1970).
   */
  | { readonly kind: "deactivated"; readonly userId: string }
  /** This Slack user opened the app's Home tab: publish their App Home (NIC-1887). */
  | { readonly kind: "home"; readonly workspaceId: string; readonly userId: string }
  /** Acknowledge and do nothing. */
  | { readonly kind: "ignore" };

/**
 * Reads a verified Events API body. A person's app mention, or their message in a DM with the app,
 * becomes a turn. Everything else is ignored: other event types, messages from bots (the coworker's
 * own replies included), and every DM with a subtype, such as an edit, but two: `thread_broadcast`, a
 * thread reply also sent to the DM (NIC-2164), and `file_share`, one sent with a file. The coworker
 * can't read the file, and the thread reader tells the model so (NIC-2214). A `user_change` for an
 * account Slack marks `deleted` says it was deactivated; any other account change is ignored. An
 * `app_home_opened` for the Home tab asks for the opener's App Home; one for the Messages tab is
 * ignored. The workspace is the one the app is installed in: on Enterprise Grid, `team_id` can be
 * another one, which the person is signed in to (NIC-2695). A button's `team` is the app's too.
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
  const workspaceId = body.authorizations?.find((one) => one.is_bot)?.team_id || body.team_id;
  const change = UserChangeEvent.safeParse(body.event);
  if (change.success) {
    const { user } = change.data;
    return user.deleted === true ? { kind: "deactivated", userId: user.id } : { kind: "ignore" };
  }
  const opened = AppHomeOpenedEvent.safeParse(body.event);
  if (opened.success) {
    return opened.data.tab === "home"
      ? { kind: "home", workspaceId, userId: opened.data.user }
      : { kind: "ignore" };
  }
  const message = SlackMessageEvent.safeParse(body.event);
  if (!message.success) {
    return { kind: "ignore" };
  }
  const event = message.data;
  const asksTheApp =
    event.type === "app_mention" ||
    (event.type === "message" &&
      event.channel_type === "im" &&
      (event.subtype === undefined ||
        event.subtype === "thread_broadcast" ||
        event.subtype === "file_share"));
  // A file the coworker sends by DM, such as a spend CSV, may come back without a `bot_id`.
  const fromTheApp = body.authorizations?.some((one) => one.is_bot && one.user_id === event.user);
  if (event.user === undefined || event.bot_id !== undefined || fromTheApp || !asksTheApp) {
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
      workspaceId,
      channelId: event.channel,
      // A message that starts a thread is its own thread.
      threadId: event.thread_ts ?? event.ts,
      userId: event.user,
      receivedAt: receivedAt.toISOString(),
    },
  };
}
