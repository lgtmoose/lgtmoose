import type { ChannelMember } from "../../audience/index.js";
import type { Asker } from "../admission.js";
import type { ChatAccount, WorkspaceRef } from "../../contracts/index.js";
import type { ChatProfile } from "../../identity/index.js";
import { slackChannel } from "./channels.js";
import { SlackApiError, type SlackCall } from "./web.js";

/** The parts of Slack's `users.info` user that the coworker reads. */
export interface SlackUser {
  readonly id: string;
  /** The user's own workspace (`team_id`), or undefined when Slack sent none. */
  readonly teamId: string | undefined;
  /** Slack's `is_stranger`: from an organisation this workspace shares no channel with. */
  readonly stranger: boolean;
  readonly deleted: boolean;
  readonly isBot: boolean;
  /** A single- or multi-channel guest (`is_restricted`, `is_ultra_restricted`). */
  readonly isGuest: boolean;
  readonly email: string | undefined;
  readonly emailConfirmed: boolean;
}

export interface SlackUsersOptions {
  /** How long a user read from Slack is reused, so one turn doesn't read the same user twice. */
  readonly maxAgeMs: number;
  readonly now?: () => number;
}

export interface SlackUsers {
  /** The user, or undefined when Slack doesn't know them (`user_not_found`). Other errors throw. */
  get(userId: string): Promise<SlackUser | undefined>;
}

/**
 * Reads users with `users.info` (NIC-1504), keeping each answer for `maxAgeMs`. A lookup that
 * fails is not kept, so the next call asks Slack again. Two calls for the same user at once share
 * one request.
 */
export function createSlackUsers(call: SlackCall, options: SlackUsersOptions): SlackUsers {
  const now = options.now ?? Date.now;
  const kept = new Map<
    string,
    { readonly at: number; readonly user: Promise<SlackUser | undefined> }
  >();
  return {
    get(userId) {
      const entry = kept.get(userId);
      if (entry !== undefined && now() - entry.at < options.maxAgeMs) return entry.user;
      const user = lookUp(call, userId);
      const fresh = { at: now(), user };
      kept.set(userId, fresh);
      user.catch(() => {
        if (kept.get(userId) === fresh) kept.delete(userId);
      });
      return user;
    },
  };
}

async function lookUp(call: SlackCall, userId: string): Promise<SlackUser | undefined> {
  let answer: { user?: SlackUserJson };
  try {
    answer = await call<{ user?: SlackUserJson }>("users.info", { user: userId });
  } catch (error) {
    if (error instanceof SlackApiError && error.code === "user_not_found") return undefined;
    throw error;
  }
  const user = answer.user;
  if (user === undefined || user.id !== userId) {
    throw new SlackApiError("users.info", "invalid_response");
  }
  const email = user.profile?.email;
  return {
    id: user.id,
    teamId: typeof user.team_id === "string" ? user.team_id : undefined,
    stranger: user.is_stranger === true,
    deleted: user.deleted === true,
    // `is_app_user` is a person who authorised this app, not an app.
    isBot: user.is_bot === true || userId === "USLACKBOT",
    isGuest: user.is_restricted === true || user.is_ultra_restricted === true,
    email: typeof email === "string" ? email : undefined,
    emailConfirmed: user.is_email_confirmed === true,
  };
}

interface SlackUserJson {
  readonly id?: unknown;
  readonly team_id?: unknown;
  readonly is_stranger?: unknown;
  readonly deleted?: unknown;
  readonly is_bot?: unknown;
  readonly is_restricted?: unknown;
  readonly is_ultra_restricted?: unknown;
  readonly is_email_confirmed?: unknown;
  readonly profile?: { readonly email?: unknown };
}

/** Whether the user belongs to this workspace. Missing `team_id` counts as another workspace. */
function isHome(user: SlackUser, workspaceId: string): boolean {
  return !user.stranger && user.teamId === workspaceId;
}

/**
 * The workspace the coworker is installed in (NIC-1477): its own bot user's `team_id`. An event's
 * `team_id` can name another workspace in Slack Connect, so admission compares askers with this.
 * Throws when the bot user can't be read or has no workspace.
 *
 * The coworker supports a Slack app installed in one workspace. An Enterprise Grid org-wide install
 * isn't supported (NIC-1674): when the bot's `team_id` is the org's (`E…`), this throws
 * `UnsupportedInstallError`. The worker then refuses every question with a reply that says an admin
 * must install it in one workspace, and logs why (NIC-1681), instead of politely refusing everyone
 * as from another workspace. Not covered: an org-wide install whose bot user
 * reports one workspace's `team_id`; people in that workspace are answered, others refused.
 */
export async function slackHome(users: SlackUsers, botUserId: string): Promise<WorkspaceRef> {
  const bot = await users.get(botUserId);
  if (bot?.teamId === undefined) {
    throw new Error("couldn't read the coworker's own workspace from its bot user");
  }
  if (bot.teamId.startsWith("E")) {
    throw new UnsupportedInstallError(
      "the coworker's Slack app is installed org-wide in an Enterprise Grid, which isn't supported: install it in one workspace",
    );
  }
  return { platform: "slack", workspaceId: bot.teamId };
}

/** The coworker's chat app is installed in a way it doesn't support (NIC-1674, NIC-1681). */
export class UnsupportedInstallError extends Error {
  override readonly name = "UnsupportedInstallError";
}

/**
 * The admission check's asker for Slack (NIC-1477): the user's own workspace, as Slack gives it,
 * and whether they are a guest. A user Slack doesn't know, a stranger and one with no `team_id`
 * get no workspace, so admission refuses them as from another workspace.
 */
export async function slackAsker(users: SlackUsers, userId: string): Promise<Asker> {
  const user = await users.get(userId);
  const workspaceId = user === undefined || user.stranger ? undefined : user.teamId;
  return {
    account: { platform: "slack", workspaceId: workspaceId ?? "", userId },
    guest: user?.isGuest ?? false,
  };
}

/**
 * The identity check's `profile` port for Slack (NIC-1504). An app or bot has no confirmed email,
 * so it is never a person. A user from another workspace (Slack Connect, or another workspace of
 * an Enterprise Grid org) is unknown here, so their email is never matched to a person.
 */
export function slackProfile(users: SlackUsers) {
  return async (account: ChatAccount): Promise<ChatProfile | undefined> => {
    if (account.platform !== "slack") return undefined;
    const user = await users.get(account.userId);
    if (user === undefined || !isHome(user, account.workspaceId)) return undefined;
    return {
      email: user.isBot ? undefined : user.email,
      emailConfirmed: !user.isBot && user.emailConfirmed,
      deactivated: user.deleted,
    };
  };
}

export interface SlackMembersOptions {
  /** The coworker's own bot user. */
  readonly botUserId: string;
}

/**
 * The audience check's `members` port for Slack (NIC-1426): everyone in the channel, from
 * `conversations.members`, each typed with `users.info`. It fails closed: a member Slack doesn't
 * know, or one from another workspace, counts as a guest, and any failed request throws. Checking
 * at post time catches someone who joined from another organisation during the turn. Deactivated accounts can't read the
 * channel, so they are left out. In a public channel, anyone in the workspace can read it without
 * joining, so the list also holds an `anyone` member (NIC-1710), from `conversations.info`. A
 * public channel shared across an Enterprise Grid org also gets an `anyone` with an empty
 * `workspaceId`, for the org's other workspaces (NIC-1711).
 */
export function slackMembers(call: SlackCall, users: SlackUsers, options: SlackMembersOptions) {
  return async (workspace: WorkspaceRef, channelId: string): Promise<ChannelMember[]> => {
    if (workspace.platform !== "slack") {
      throw new Error("Slack members asked for a workspace on another platform");
    }
    const ids: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await call<{ members?: unknown; response_metadata?: { next_cursor?: unknown } }>(
        "conversations.members",
        { channel: channelId, limit: 1000, ...(cursor === undefined ? {} : { cursor }) },
      );
      if (!Array.isArray(page.members)) {
        throw new SlackApiError("conversations.members", "invalid_response");
      }
      for (const id of page.members) {
        if (typeof id === "string") ids.push(id);
      }
      const next = page.response_metadata?.next_cursor;
      cursor = typeof next === "string" && next !== "" ? next : undefined;
    } while (cursor !== undefined);

    const members: ChannelMember[] = [];
    // Anyone in the workspace can read a public channel without joining it (NIC-1710). Read after
    // the members, so a channel made public while they were read still counts as public.
    const { visibility, orgShared } = await slackChannel(call)(channelId);
    if (visibility === "public") {
      members.push({ account: { ...workspace, userId: "" }, kind: "anyone" });
      // The org's other workspaces can open it too (NIC-1711): anyone of no workspace of ours.
      if (orgShared) {
        members.push({ account: { ...workspace, workspaceId: "", userId: "" }, kind: "anyone" });
      }
    }
    for (const userId of new Set(ids)) {
      const account = { ...workspace, userId };
      if (userId === options.botUserId) {
        members.push({ account, kind: "self" });
        continue;
      }
      const user = await users.get(userId);
      if (user?.deleted === true) continue;
      members.push({ account, kind: kindOf(user, workspace.workspaceId) });
    }
    return members;
  };
}

function kindOf(user: SlackUser | undefined, workspaceId: string): ChannelMember["kind"] {
  if (user === undefined) return "guest";
  if (user.isBot) return "bot";
  if (!isHome(user, workspaceId)) return "guest";
  return user.isGuest ? "guest" : "person";
}
