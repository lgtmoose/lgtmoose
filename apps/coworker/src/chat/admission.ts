import type { ChatAccount, WorkspaceRef } from "../contracts/index.js";

/** The channel a question was asked in, as the chat adapter reads it when the question arrives. */
export interface ChannelState {
  /** Shared with another workspace (a Slack Connect channel). */
  readonly shared: boolean;
  /**
   * Paused until an admin allows the coworker there again (`/coworker allow`): the channel was made
   * public after the coworker was asked there while it was private and on (NIC-1673, NIC-1688). The worker sets it;
   * this only reads it.
   */
  readonly paused: boolean;
  /**
   * Turned on by an admin with `/coworker on` (NIC-1687). The coworker answers only in channels
   * turned on. A DM or group DM always is.
   */
  readonly enabled: boolean;
}

export interface Asker {
  readonly account: ChatAccount;
  /** A guest of their workspace: a Slack single- or multi-channel guest. */
  readonly guest: boolean;
}

export type Admission =
  | { readonly admit: true }
  /** Don't start a turn; post `reply` to the asker instead. */
  | { readonly admit: false; readonly reason: RefusalReason; readonly reply: string };

export type RefusalReason =
  | "other-workspace"
  | "guest"
  | "shared-channel"
  | "channel-off"
  | "paused-channel"
  | "unsupported-install";

const REPLIES: Record<RefusalReason, string> = {
  "other-workspace":
    "Sorry, I only answer people in this workspace, so I can't help with this one.",
  guest: "Sorry, I only answer staff here, so I can't help with this one.",
  "shared-channel":
    "Sorry, I don't answer in channels shared with other workspaces. Ask me in a DM instead.",
  "channel-off":
    "I'm not turned on in this channel, so I can't answer here. An admin can turn me on with `/coworker on`, or you can ask me in a DM if an admin has added you to my list of people.",
  "paused-channel":
    "I'm paused in this channel because it was made public. An admin can lift the pause here with `/coworker allow`.",
  "unsupported-install":
    "Sorry, I can't answer anyone here: my Slack app is installed across a whole Enterprise Grid org, which I don't support. An admin needs to install me in one workspace.",
};

/**
 * The refusal for an install the coworker doesn't support (NIC-1681), such as an Enterprise Grid
 * org-wide install. Asking again won't help, so its reply says an admin must fix the install.
 */
export function refuseUnsupportedInstall(): Extract<Admission, { readonly admit: false }> {
  const reason = "unsupported-install";
  return { admit: false, reason, reply: REPLIES[reason] };
}

/**
 * Whether the coworker takes a question at all (NIC-1477). It refuses, politely, for anyone from
 * another workspace (a Slack Connect user), for a guest, in a shared channel, in a channel no admin
 * has turned on (NIC-1687), and in a paused channel. Admins can't opt guests in yet. The check runs before a turn starts, so a refused question reads
 * nothing.
 */
export function admit(home: WorkspaceRef, asker: Asker, channel: ChannelState): Admission {
  const reason = refusalReason(home, asker, channel);
  return reason === undefined ? { admit: true } : { admit: false, reason, reply: REPLIES[reason] };
}

function refusalReason(
  home: WorkspaceRef,
  asker: Asker,
  channel: ChannelState,
): RefusalReason | undefined {
  if (asker.account.platform !== home.platform || asker.account.workspaceId !== home.workspaceId) {
    return "other-workspace";
  }
  if (asker.guest) {
    return "guest";
  }
  if (channel.shared) {
    return "shared-channel";
  }
  if (!channel.enabled) {
    return "channel-off";
  }
  if (channel.paused) {
    return "paused-channel";
  }
  return undefined;
}
