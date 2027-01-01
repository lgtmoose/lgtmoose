import { SlackApiError, type SlackCall } from "./web.js";

/** The names of the Slack ids it could read. An id it couldn't is left out. Never rejects. */
export type SlackNames = (ids: Iterable<string>) => Promise<ReadonlyMap<string, string>>;

/** How long a name is kept, in memory only. */
export const NAME_MAX_AGE_MS = 60 * 60_000;
/** How long after a lookup failed before the id is asked for again. */
export const NAME_RETRY_MS = 60_000;
/**
 * The most lookups started in a minute. Answering a question uses the same two methods, and Slack
 * allows about 100 `users.info` calls a minute and 50 `conversations.info` calls.
 */
export const PEOPLE_PER_MINUTE = 30;
export const CHANNELS_PER_MINUTE = 10;
/** How long one lookup may take, and so the longest a page waits: a page runs its lookups at once. */
export const NAME_TIMEOUT_MS = 2_000;
/**
 * Slack's answers for an id it won't show the app. They are kept as long as a name is: asked again
 * every minute, such ids could use up the lookups and leave none for the ids after them.
 */
const NOT_SHOWN = new Set(["channel_not_found", "user_not_found", "user_not_visible"]);

export interface SlackNamesOptions {
  readonly peoplePerMinute?: number;
  readonly channelsPerMinute?: number;
  /** Looks ids up in the order given, for a caller that gives the one that matters most first. */
  readonly firstMatters?: boolean;
}

/**
 * Reads people's and public channels' names, for the admin page (NIC-2221) and for the people in a
 * thread (NIC-2381), with `users.info` and `conversations.info`. A private channel or a group DM
 * gets no name: its name can say what it is about, and the page doesn't know whether the admin may
 * see it.
 */
export function createSlackNames(
  call: SlackCall,
  now: () => number = Date.now,
  {
    peoplePerMinute = PEOPLE_PER_MINUTE,
    channelsPerMinute = CHANNELS_PER_MINUTE,
    firstMatters = false,
  }: SlackNamesOptions = {},
): SlackNames {
  const kept = new Map<string, Lookup>();
  const people = perMinute(peoplePerMinute, now);
  const channels = perMinute(channelsPerMinute, now);

  const lookUp = (id: string): Lookup => {
    const lookup: Lookup = {
      until: now() + NAME_MAX_AGE_MS,
      name: readName(call, id).catch((error: unknown) => {
        if (error instanceof SlackApiError && NOT_SHOWN.has(error.code)) return undefined;
        lookup.until = now() + NAME_RETRY_MS;
        console.warn(
          "coworker: couldn't read a name from Slack",
          error instanceof SlackApiError ? error.code : "failed",
        );
        return undefined;
      }),
    };
    return lookup;
  };

  return async (ids) => {
    const wanted = [...new Set(ids)].filter((id) => /^[CGUW][A-Z0-9]+$/.test(id));
    // One time for all of them, so no name grows old while another is read.
    const at = now();
    const due = wanted
      .map((id) => ({ id, until: kept.get(id)?.until ?? 0 }))
      .filter(({ until }) => until <= at);
    // Ids never asked for first, then the longest expired, so the limits leave none out for good.
    if (!firstMatters) due.sort((a, b) => a.until - b.until);
    for (const { id } of due) {
      if (isChannel(id) ? channels() : people()) kept.set(id, lookUp(id));
    }
    // Also those another page started, which may still be running.
    const usable = wanted.flatMap((id) => {
      const lookup = kept.get(id);
      return lookup !== undefined && lookup.until > at ? [{ id, lookup }] : [];
    });
    const names = new Map<string, string>();
    for (const { id, lookup } of usable) {
      const name = await lookup.name;
      if (name !== undefined) names.set(id, name);
    }
    return names;
  };
}

interface Lookup {
  /** When the id is asked for again. */
  until: number;
  /** Never rejects. */
  readonly name: Promise<string | undefined>;
}

/** Whether one more may start, for at most `limit` in any minute. */
function perMinute(limit: number, now: () => number): () => boolean {
  let started: number[] = [];
  return () => {
    started = started.filter((at) => at > now() - 60_000);
    if (started.length >= limit) return false;
    started.push(now());
    return true;
  };
}

function isChannel(id: string): boolean {
  return /^[CG]/.test(id);
}

async function readName(call: SlackCall, id: string): Promise<string | undefined> {
  if (isChannel(id)) {
    const { channel } = await call<{
      channel?: { name?: unknown; is_channel?: unknown; is_private?: unknown; is_mpim?: unknown };
    }>("conversations.info", { channel: id });
    // Only a channel Slack says is public: a missing field counts as private.
    const open =
      channel?.is_channel === true && channel.is_private === false && channel.is_mpim !== true;
    const name = open ? text(channel.name) : undefined;
    return name === undefined ? undefined : `#${name}`;
  }
  const { user } = await call<{ user?: NamedUser }>("users.info", { user: id });
  return displayName(user);
}

/** The names in Slack's user object. */
export interface NamedUser {
  readonly name?: unknown;
  readonly real_name?: unknown;
  readonly profile?: { readonly display_name?: unknown; readonly real_name?: unknown };
}

/** The name Slack shows for a user, or undefined when it has none. */
export function displayName(user: NamedUser | undefined): string | undefined {
  return (
    text(user?.profile?.display_name) ??
    text(user?.profile?.real_name) ??
    text(user?.real_name) ??
    text(user?.name)
  );
}

/** Text as Slack sends it, with its three escapes undone, or undefined when there is none. */
function text(value: unknown): string | undefined {
  if (typeof value !== "string" || value.trim() === "") return undefined;
  return value.trim().replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&");
}
