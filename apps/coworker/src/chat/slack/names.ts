import { SlackApiError, type SlackCall } from "./web.js";

/** The names of the Slack ids it could read. An id it couldn't is left out. Never rejects. */
export type SlackNames = (ids: Iterable<string>) => Promise<ReadonlyMap<string, string>>;

/** How long a name is kept, in memory only. */
export const NAME_MAX_AGE_MS = 10 * 60_000;
/** How long after a lookup failed before the id is asked for again. */
export const NAME_RETRY_MS = 60_000;
/**
 * The most lookups started in a minute. Slack allows about 100 `users.info` calls a minute, and the
 * check of who asked a question needs them too.
 */
export const NAME_LOOKUPS_PER_MINUTE = 30;
/** The longest a page waits. A lookup still running then can give its name to a later page. */
export const NAME_WAIT_MS = 1_000;
/** How long one lookup may take: longer than a page waits, so a slow answer isn't thrown away. */
export const NAME_TIMEOUT_MS = 5_000;
/**
 * Slack's answers for an id it won't show the app. They are kept as long as a name is: asked again
 * every minute, such ids could use up the lookups and leave none for the ids after them.
 */
const NOT_SHOWN = new Set(["channel_not_found", "user_not_found", "user_not_visible"]);

interface NamesOptions {
  readonly now?: () => number;
  readonly waitMs?: number;
}

/**
 * Reads people's and public channels' names for the admin page (NIC-2221) with `users.info` and
 * `conversations.info`. A private channel or a group DM gets no name: its name can say what it is
 * about, and the page doesn't know whether the admin may see it.
 */
export function createSlackNames(call: SlackCall, options: NamesOptions = {}): SlackNames {
  const now = options.now ?? Date.now;
  /** What each lookup found. A lookup still running has no name yet. */
  const kept = new Map<string, { name: string | undefined; until: number }>();
  let started: readonly number[] = [];

  const lookUp = async (id: string) => {
    const entry: { name: string | undefined; until: number } = {
      name: undefined,
      until: now() + NAME_MAX_AGE_MS,
    };
    kept.set(id, entry);
    try {
      entry.name = await readName(call, id);
    } catch (error) {
      if (error instanceof SlackApiError && NOT_SHOWN.has(error.code)) return;
      entry.until = now() + NAME_RETRY_MS;
      console.warn(
        "coworker: couldn't read a name from Slack for the admin page",
        error instanceof SlackApiError ? error.code : "failed",
      );
    }
  };

  return async (ids) => {
    const at = now();
    for (const [id, entry] of kept) if (entry.until <= at) kept.delete(id);
    started = started.filter((time) => time > at - 60_000);
    const wanted = [...new Set(ids)].filter((id) => /^[CGUW][A-Z0-9]+$/.test(id));
    const missing = wanted
      .filter((id) => !kept.has(id))
      .slice(0, Math.max(0, NAME_LOOKUPS_PER_MINUTE - started.length));
    started = [...started, ...missing.map(() => at)];
    if (missing.length > 0) {
      let timer: NodeJS.Timeout | undefined;
      const waited = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, options.waitMs ?? NAME_WAIT_MS);
      });
      await Promise.race([Promise.all(missing.map(lookUp)), waited]);
      clearTimeout(timer);
    }
    return new Map(
      wanted.flatMap((id) => {
        const name = kept.get(id)?.name;
        return name === undefined ? [] : [[id, name] as const];
      }),
    );
  };
}

async function readName(call: SlackCall, id: string): Promise<string | undefined> {
  if (/^[CG]/.test(id)) {
    const { channel } = await call<{
      channel?: { name?: unknown; is_channel?: unknown; is_private?: unknown; is_mpim?: unknown };
    }>("conversations.info", { channel: id });
    // Only a channel Slack says is public: a missing field counts as private.
    const open =
      channel?.is_channel === true && channel.is_private === false && channel.is_mpim !== true;
    const name = open ? text(channel.name) : undefined;
    return name === undefined ? undefined : `#${name}`;
  }
  const { user } = await call<{
    user?: {
      name?: unknown;
      real_name?: unknown;
      profile?: { display_name?: unknown; real_name?: unknown };
    };
  }>("users.info", { user: id });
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
