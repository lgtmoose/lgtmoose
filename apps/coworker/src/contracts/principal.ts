/**
 * Who a turn acts for (NIC-1436): the person who asked, as the run token names them. The coworker
 * maps each chat account to one person (NIC-1504); everything a turn may read is that person's.
 */
export interface Principal {
  /** The coworker's own id for the person, the same across their chat accounts. */
  readonly personId: string;
  /** The chat account the question came from. */
  readonly chat: ChatAccount;
}

export type ChatPlatform = "slack" | "teams";

export interface ChatAccount {
  readonly platform: ChatPlatform;
  /** The Slack team or Teams tenant. */
  readonly workspaceId: string;
  readonly userId: string;
}
