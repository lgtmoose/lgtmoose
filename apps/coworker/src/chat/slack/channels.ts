import type { ChannelVisibility } from "../../pause/index.js";
import type { SlackCall } from "./web.js";

/** The parts of Slack's `conversations.info` channel that admission reads. */
interface SlackChannelJson {
  readonly is_ext_shared?: unknown;
  readonly is_pending_ext_shared?: unknown;
  readonly is_archived?: unknown;
  readonly is_private?: unknown;
  readonly is_im?: unknown;
  readonly is_mpim?: unknown;
  readonly is_org_shared?: unknown;
}

/** A channel as admission needs it from Slack. */
export interface SlackChannel {
  /** Shared with another workspace (Slack Connect), or invited to be. */
  readonly shared: boolean;
  /**
   * Shared with the other workspaces of its Enterprise Grid org (NIC-1711). Not refused: their
   * members are staff of the same org. But they aren't of this workspace.
   */
  readonly orgShared: boolean;
  readonly archived: boolean;
  /** A DM or group DM is `direct`; otherwise public or private. */
  readonly visibility: ChannelVisibility;
}

/**
 * Reads a channel for admission (NIC-1477, NIC-1673) with `conversations.info`, on every question,
 * so a channel shared with another workspace (Slack Connect), or invited to be, is refused from
 * its next question, and one made public is seen as public. It needs the app's `channels:read`,
 * `groups:read`, `im:read` and `mpim:read` scopes. Any failed request throws, and the turn fails
 * closed.
 */
export function slackChannel(call: SlackCall) {
  return async (channelId: string): Promise<SlackChannel> => {
    const answer = await call<{ channel?: SlackChannelJson }>("conversations.info", {
      channel: channelId,
    });
    const channel = answer.channel ?? {};
    return {
      shared: channel.is_ext_shared === true || channel.is_pending_ext_shared === true,
      orgShared: channel.is_org_shared === true,
      archived: channel.is_archived === true,
      visibility: visibilityOf(channel),
    };
  };
}

function visibilityOf(channel: SlackChannelJson): ChannelVisibility {
  if (channel.is_im === true || channel.is_mpim === true) return "direct";
  return channel.is_private === true ? "private" : "public";
}
