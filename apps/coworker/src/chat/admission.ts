import type { ChatAccount, WorkspaceRef } from "../contracts/index.js";

/** The channel a question was asked in, as the chat adapter reads it when the question arrives. */
export interface ChannelState {
  /** Shared with another workspace (a Slack Connect channel). */
  readonly shared: boolean;
  /**
   * Paused until an admin allows the coworker there again (`/coworker allow`): the channel was made
   * public after the coworker was asked there while it was private (NIC-1673). The worker sets it;
   * this only reads it.
   */
  readonly paused: boolean;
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

export type RefusalReason = "other-workspace" | "guest" | "shared-channel" | "paused-channel";

const REPLIES: Record<RefusalReason, string> = {
  "other-workspace":
    "Sorry, I only answer people in this workspace, so I can't help with this one.",
  guest: "Sorry, I only answer staff here, so I can't help with this one.",
  "shared-channel":
    "Sorry, I don't answer in channels shared with other workspaces. Ask me in a DM instead.",
  "paused-channel":
    "I'm paused in this channel because it was made public. An admin can turn me back on here with `/coworker allow`.",
};

/**
 * Whether the coworker takes a question at all (NIC-1477). It refuses, politely, for anyone from
 * another workspace (a Slack Connect user), for a guest, and in a shared or paused channel. Admins
 * can't opt guests in yet. The check runs before a turn starts, so a refused question reads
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
  if (channel.paused) {
    return "paused-channel";
  }
  return undefined;
}
