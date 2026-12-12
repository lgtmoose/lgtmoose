import type { ChannelState } from "../admission.js";
import type { SlackCall } from "./web.js";

/** The parts of Slack's `conversations.info` channel that admission reads. */
interface SlackChannelJson {
  readonly is_ext_shared?: unknown;
  readonly is_pending_ext_shared?: unknown;
}

/**
 * The admission check's channel for Slack (NIC-1477), read with `conversations.info` for each
 * turn, so a channel shared with another workspace (Slack Connect), or invited to be, is refused
 * from its next question. It needs the app's `channels:read`, `groups:read`, `im:read` and
 * `mpim:read` scopes. Any failed request throws, and the turn fails closed. No channel is paused
 * yet: a per-channel pause comes with NIC-1673.
 */
export function slackChannelState(call: SlackCall) {
  return async (channelId: string): Promise<ChannelState> => {
    const answer = await call<{ channel?: SlackChannelJson }>("conversations.info", {
      channel: channelId,
    });
    const channel = answer.channel ?? {};
    return {
      shared: channel.is_ext_shared === true || channel.is_pending_ext_shared === true,
      paused: false,
    };
  };
}
