import type { ChannelMember } from "../../audience/index.js";
import type { ChatAccount, WorkspaceRef } from "../../contracts/index.js";
import type { ChatProfile } from "../../identity/index.js";
import { SlackApiError, type SlackCall } from "./web.js";

/** The parts of Slack's `users.info` user that the coworker reads. */
export interface SlackUser {
  readonly id: string;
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
    deleted: user.deleted === true,
    isBot: user.is_bot === true || user.is_app_user === true || userId === "USLACKBOT",
    isGuest: user.is_restricted === true || user.is_ultra_restricted === true,
    email: typeof email === "string" ? email : undefined,
    emailConfirmed: user.is_email_confirmed === true,
  };
}

interface SlackUserJson {
  readonly id?: unknown;
  readonly deleted?: unknown;
  readonly is_bot?: unknown;
  readonly is_app_user?: unknown;
  readonly is_restricted?: unknown;
  readonly is_ultra_restricted?: unknown;
  readonly is_email_confirmed?: unknown;
  readonly profile?: { readonly email?: unknown };
}

/**
 * The identity check's `profile` port for Slack (NIC-1504). An app or bot has no confirmed email,
 * so it is never a person.
 */
export function slackProfile(users: SlackUsers) {
  return async (account: ChatAccount): Promise<ChatProfile | undefined> => {
    if (account.platform !== "slack") return undefined;
    const user = await users.get(account.userId);
    if (user === undefined) return undefined;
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
 * know counts as a guest, and any failed request throws. Deactivated accounts can't read the
 * channel, so they are left out.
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
    for (const userId of new Set(ids)) {
      const account = { ...workspace, userId };
      if (userId === options.botUserId) {
        members.push({ account, kind: "self" });
        continue;
      }
      const user = await users.get(userId);
      if (user?.deleted === true) continue;
      members.push({ account, kind: kindOf(user) });
    }
    return members;
  };
}

function kindOf(user: SlackUser | undefined): ChannelMember["kind"] {
  if (user === undefined) return "guest";
  if (user.isBot) return "bot";
  return user.isGuest ? "guest" : "person";
}
