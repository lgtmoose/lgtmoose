import type { AudienceMember, ChatAccount, WorkspaceRef } from "../contracts/index.js";

/** One member of a channel, as the chat platform lists them. */
export interface ChannelMember {
  readonly account: ChatAccount;
  /**
   * `person` for a person, `guest` for a guest of their workspace (a Slack single- or
   * multi-channel guest), `bot` for any app, and `self` for the coworker's own bot user.
   * `anyone` stands for every full member of the workspace who can open the channel without
   * joining it, as in a Slack public channel (NIC-1710); its `account.userId` is empty. One whose
   * `account.workspaceId` is empty too stands for the other workspaces of an Enterprise Grid org
   * that can open the channel (NIC-1711).
   */
  readonly kind: "person" | "guest" | "bot" | "self" | "anyone";
}

/** What the audience check reads. Each part is a port; the chat adapter and NIC-1504 fill them. */
export interface AudienceSource {
  /** Everyone who can read the channel at this moment. */
  members(workspace: WorkspaceRef, channelId: string): Promise<readonly ChannelMember[]>;
  /** The coworker's person for a chat account, or undefined when there is none (NIC-1504). */
  personFor(account: ChatAccount): Promise<string | undefined>;
  /** Of `resources`, the ones this person may read in their source. */
  readable(personId: string, resources: readonly string[]): Promise<readonly string[]>;
}

/**
 * Members looked up at once (NIC-2083): fewer than the worker's database connections, so a channel
 * of thousands leaves some for other turns and their heartbeats.
 */
export const LOOKUPS_AT_ONCE = 3;

/**
 * Who would read a reply in this channel (NIC-1426), for `decide`'s thread-reply sink. Call it
 * when the reply is about to be posted, not when the turn starts, so someone who joined during the
 * turn counts.
 *
 * It fails closed:
 * - A person with no mapped account reads none of `resources`.
 * - Another app is counted as a guest, because it can read the channel and isn't staff.
 * - `anyone` counts as a staff member of the workspace with no person and no resources: in a
 *   public channel, workspace-wide data may go into the thread, and nothing narrower may. With an
 *   empty workspace id it is of no workspace, so not even workspace-wide data may.
 * - Only the coworker itself is left out.
 * So data labelled for a resource goes by DM when anyone in the channel is unmapped, and
 * workspace-wide data goes by DM when the channel has another app or a guest. If any lookup fails,
 * this throws, and the caller posts nothing to the thread.
 */
export async function resolveAudience(
  source: AudienceSource,
  workspace: WorkspaceRef,
  channelId: string,
  resources: readonly string[],
): Promise<AudienceMember[]> {
  const members = await source.members(workspace, channelId);
  const readers = members.filter((member) => member.kind !== "self");
  const audience: AudienceMember[] = [];
  for (let from = 0; from < readers.length; from += LOOKUPS_AT_ONCE) {
    const batch = readers.slice(from, from + LOOKUPS_AT_ONCE);
    audience.push(
      ...(await Promise.all(batch.map((member) => toAudienceMember(source, member, resources)))),
    );
  }
  return audience;
}

async function toAudienceMember(
  source: AudienceSource,
  member: ChannelMember,
  resources: readonly string[],
): Promise<AudienceMember> {
  const { platform, workspaceId, userId } = member.account;
  const workspaceOfMember = { platform, workspaceId };
  if (member.kind === "anyone") {
    // Not one person: no one to look up, and no access to any resource.
    return {
      personId: `anyone:${platform}:${workspaceId}`,
      workspace: workspaceOfMember,
      guest: false,
      readableResources: [],
    };
  }
  const guest = member.kind !== "person";
  const personId = member.kind === "bot" ? undefined : await source.personFor(member.account);
  if (personId === undefined) {
    // No person to check access for: an id that matches no one, and no resources.
    return {
      personId: `unmapped:${platform}:${workspaceId}:${userId}`,
      workspace: workspaceOfMember,
      guest,
      readableResources: [],
    };
  }
  const readable = resources.length === 0 ? [] : await source.readable(personId, resources);
  return {
    personId,
    workspace: workspaceOfMember,
    guest,
    // Only resources that were asked about, whatever the source returns.
    readableResources: readable.filter((resource) => resources.includes(resource)),
  };
}
