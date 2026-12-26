import type { ChannelMember } from "../../audience/index.js";
import type { Asker } from "../admission.js";
import type { ChatAccount, WorkspaceRef } from "../../contracts/index.js";
import type { ChatProfile } from "../../identity/index.js";
import { slackChannel } from "./channels.js";
import { displayName, type NamedUser } from "./names.js";
import { rateLimitMs, SlackApiError, type SlackCall } from "./web.js";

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
  /** The user's time zone (`tz`), such as `Europe/London`, as Slack sent it, or undefined. */
  readonly timeZone?: string | undefined;
  /** The name Slack shows for them (`displayName`), or undefined. */
  readonly name?: string | undefined;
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

export interface SlackDirectory extends SlackUsers {
  /**
   * Reads the workspace's accounts in bulk when `userIds` are many, so `members` then answers from
   * memory. A user the list doesn't hold is left for `members` to ask Slack about. Throws when
   * those are more than `MAX_UNLISTED_READS` (NIC-2085): reading them would use up `users.info`,
   * which the check of who asked needs too.
   */
  prefetch(userIds: readonly string[]): Promise<void>;
  /**
   * The users as the audience check reads them: from the bulk list too. Slack's documentation
   * doesn't say the list has `is_email_confirmed`; without it a member counts as no known person,
   * who may read less. So who asked is always read with `get`.
   */
  readonly members: SlackUsers;
}

/** Up to this many users are read one at a time with `users.info`, without the bulk list. */
export const MAX_SINGLE_READS = 50;
/**
 * The most members the bulk list leaves out that are read with `users.info`. Slack allows about
 * 100 calls a minute, so this leaves some for the check of who asked.
 */
export const MAX_UNLISTED_READS = 80;
/** Users in one page of `users.list`. Slack takes fewer than 1000 and advises 200. */
const LIST_PAGE = 500;
/** The most `users.list` pages one listing reads. Slack allows about 20 a minute. */
export const MAX_LIST_PAGES = 10;
/**
 * A listing starts no page after this long, to leave time to post the reply. When the
 * whole list takes longer, the accounts on its later pages are never listed.
 */
export const MAX_LIST_MS = 15_000;
/**
 * How long a lookup still under way is shared. An older one may have been frozen with its Lambda
 * container since an earlier wake-up, and would fail the question that waits for it (NIC-2438).
 */
const SHARE_PENDING_MS = 5000;
/** The code of a listing stopped at `MAX_LIST_MS`. A request that timed out has `timeout`. */
const LIST_TOO_LONG = "list_too_long";

/**
 * Reads users with `users.info` (NIC-1504), keeping each answer for `maxAgeMs`. A lookup that
 * fails is not kept, so the next call asks Slack again. Two calls for the same user at once share
 * one request, for up to `SHARE_PENDING_MS`.
 *
 * Slack limits `users.info` to about 100 calls a minute, so a large channel's members are read with
 * `prefetch` first (NIC-2062). It pages `users.list` and keeps the accounts for `maxAgeMs` too, for
 * every turn that uses this object. A worker keeps one object while it lasts (NIC-2438), so questions
 * minutes, or a worker, apart each list again.
 */
export function createSlackUsers(call: SlackCall, options: SlackUsersOptions): SlackDirectory {
  const now = options.now ?? Date.now;
  const kept = new Map<
    string,
    { readonly at: number; readonly user: Promise<SlackUser | undefined>; pending: boolean }
  >();
  /** The accounts listings read, each with when Slack was asked for it. */
  const listed = new Map<string, ListedUser>();
  let listing: Promise<void> | undefined;
  /**
   * No listing starts before this. One that ran its course isn't repeated within half `maxAgeMs`,
   * since it would leave out the same members, and after a rate limit Slack says when to come back.
   */
  let listAgainAt = 0;
  const isFresh = (at: number) => now() - at < options.maxAgeMs;
  /** Lists the accounts. One that fails keeps the accounts it read before, and is logged. */
  const list = async () => {
    listAgainAt = now() + options.maxAgeMs / 2;
    try {
      for await (const entry of listUsers(call, now)) listed.set(entry.user.id, entry);
    } catch (error) {
      const code = error instanceof SlackApiError ? error.code : "unknown";
      console.warn("coworker: couldn't list all the workspace's accounts", { code });
      if (!(error instanceof SlackApiError) || error.code === LIST_TOO_LONG) return;
      listAgainAt = now() + (rateLimitMs(error) ?? 0);
    }
  };
  const fresh = (userId: string) => {
    const entry = kept.get(userId);
    if (entry === undefined || !isFresh(entry.at)) return undefined;
    return entry.pending && now() - entry.at >= SHARE_PENDING_MS ? undefined : entry.user;
  };
  const get = (userId: string): Promise<SlackUser | undefined> => {
    const known = fresh(userId);
    if (known !== undefined) return known;
    const user = lookUp(call, userId);
    const entry = { at: now(), user, pending: true };
    kept.set(userId, entry);
    user.then(
      () => (entry.pending = false),
      () => {
        if (kept.get(userId) === entry) kept.delete(userId);
      },
    );
    return user;
  };
  return {
    get,
    members: {
      get: (userId) => {
        const entry = listed.get(userId);
        return entry !== undefined && isFresh(entry.at) ? Promise.resolve(entry.user) : get(userId);
      },
    },

    async prefetch(userIds) {
      if (userIds.length <= MAX_SINGLE_READS) return;
      // An answer older than half its age may expire before the audience read that needs it ends,
      // so it counts as left out, and is listed again.
      const lasts = (entry: { readonly at: number } | undefined) =>
        entry !== undefined && isFresh(entry.at - options.maxAgeMs / 2);
      const leftOut = () => userIds.filter((id) => !lasts(listed.get(id)) && !lasts(kept.get(id)));
      // As with a lookup: an older one may have been frozen since an earlier wake-up.
      // `list` runs for at most `MAX_LIST_MS` and one request, which ends before `listAgainAt`.
      if (now() >= listAgainAt) listing = undefined;
      const mayList = listing !== undefined || now() >= listAgainAt;
      if (mayList && leftOut().length > MAX_SINGLE_READS) {
        const current = (listing ??= list());
        await current;
        if (listing === current) listing = undefined;
      }
      const left = leftOut();
      if (left.length > MAX_UNLISTED_READS) {
        throw new UnlistedMembersError(
          `${left.length} of the channel's members aren't in Slack's account list`,
        );
      }
    },
  };
}

/**
 * Too many of a channel's members aren't among the accounts listed (NIC-2575). With no failed
 * listing in the log, the workspace has more accounts than `MAX_LIST_PAGES` hold.
 */
class UnlistedMembersError extends Error {
  override readonly name = "UnlistedMembersError";
}

interface ListedUser {
  readonly at: number;
  readonly user: SlackUser;
}

/**
 * The accounts `users.list` holds, up to `MAX_LIST_PAGES`, as each page is read. Throws when a page
 * fails, or when `MAX_LIST_MS` has passed before one.
 */
async function* listUsers(call: SlackCall, now: () => number): AsyncGenerator<ListedUser> {
  const started = now();
  let cursor: string | undefined;
  for (let page = 0; page < MAX_LIST_PAGES; page += 1) {
    const at = now();
    if (at - started >= MAX_LIST_MS) throw new SlackApiError("users.list", LIST_TOO_LONG);
    const answer: { members?: unknown; response_metadata?: { next_cursor?: unknown } } = await call(
      "users.list",
      { limit: LIST_PAGE, ...(cursor === undefined ? {} : { cursor }) },
    );
    if (!Array.isArray(answer.members)) throw new SlackApiError("users.list", "invalid_response");
    for (const json of answer.members as readonly SlackUserJson[]) {
      if (typeof json.id === "string") yield { at, user: toSlackUser(json, json.id) };
    }
    const next = answer.response_metadata?.next_cursor;
    if (typeof next !== "string" || next === "") return;
    cursor = next;
  }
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
  return toSlackUser(user, userId);
}

/**
 * A user as admission, identity and the audience read them: one Slack won't show the app
 * (`user_not_visible`, as it may for a Slack Connect user) is unknown, like one it doesn't know
 * (NIC-2426). The people list and the export tell the two apart, so they use `get` itself.
 */
async function known(users: SlackUsers, userId: string): Promise<SlackUser | undefined> {
  try {
    return await users.get(userId);
  } catch (error) {
    if (error instanceof SlackApiError && error.code === "user_not_visible") return undefined;
    throw error;
  }
}

function toSlackUser(user: SlackUserJson, userId: string): SlackUser {
  const email = user.profile?.email;
  return {
    id: userId,
    teamId: typeof user.team_id === "string" ? user.team_id : undefined,
    stranger: user.is_stranger === true,
    deleted: user.deleted === true,
    // `is_app_user` is a person who authorised this app, not an app.
    isBot: user.is_bot === true || userId === "USLACKBOT",
    isGuest: user.is_restricted === true || user.is_ultra_restricted === true,
    email: typeof email === "string" ? email : undefined,
    emailConfirmed: user.is_email_confirmed === true,
    timeZone: typeof user.tz === "string" ? user.tz : undefined,
    name: displayName(user),
  };
}

interface SlackUserJson extends NamedUser {
  readonly id?: unknown;
  readonly team_id?: unknown;
  readonly is_stranger?: unknown;
  readonly deleted?: unknown;
  readonly is_bot?: unknown;
  readonly is_restricted?: unknown;
  readonly is_ultra_restricted?: unknown;
  readonly is_email_confirmed?: unknown;
  readonly tz?: unknown;
  readonly profile?: NamedUser["profile"] & { readonly email?: unknown };
}

/** Whether the user belongs to this workspace. Missing `team_id` counts as another workspace. */
export function isHome(user: SlackUser, workspaceId: string): boolean {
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
 * and whether they are a guest. A user Slack doesn't know or won't show, a stranger and one with no `team_id`
 * get no workspace, so admission refuses them as from another workspace.
 */
export async function slackAsker(users: SlackUsers, userId: string): Promise<Asker> {
  const user = await known(users, userId);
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
    const user = await known(users, account.userId);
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
 * `conversations.members`, each typed with `users.info`, or `users.list` in a large channel
 * (`prefetch`, NIC-2062). It fails closed: a member Slack doesn't
 * know, or one from another workspace, counts as a guest, and any failed request throws. Checking
 * at post time catches someone who joined from another organisation during the turn. Deactivated accounts can't read the
 * channel, so they are left out. In a public channel, anyone in the workspace can read it without
 * joining, so the list also holds an `anyone` member (NIC-1710), from `conversations.info`. A
 * public channel shared across an Enterprise Grid org also gets an `anyone` with an empty
 * `workspaceId`, for the org's other workspaces (NIC-1711).
 */
export function slackMembers(call: SlackCall, users: SlackDirectory, options: SlackMembersOptions) {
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
    await users.prefetch(ids.filter((userId) => userId !== options.botUserId));
    for (const userId of new Set(ids)) {
      const account = { ...workspace, userId };
      if (userId === options.botUserId) {
        members.push({ account, kind: "self" });
        continue;
      }
      const user = await known(users.members, userId);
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
