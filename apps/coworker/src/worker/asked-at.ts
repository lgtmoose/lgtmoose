import { isTimeZone, localTime } from "../routines/index.js";
import type { SlackNames } from "../chat/slack/index.js";
import type { ThreadReader } from "../turn/index.js";

type TurnJob = Parameters<ThreadReader["read"]>[0];

/** Longer than Slack retries an event it couldn't deliver: at once, after a minute, after five. */
const MAX_LATE_MS = 60 * 60 * 1000;

/**
 * When the job was asked: a Slack question by its message's own timestamp, since Slack may deliver
 * it late (NIC-2234). A message much older than its event had its mention added by an edit, so it
 * goes by when it was received, as any other job does, a routine's run included.
 */
function askedAt(job: TurnJob): Date {
  const received = new Date(job.receivedAt);
  const sent = job.kind === "turn" && job.platform === "slack" ? job.messageId : "";
  const seconds = /^(\d{1,11})\.\d+$/.exec(sent)?.[1];
  if (seconds === undefined) return received;
  const at = new Date(Number(seconds) * 1000);
  return received.getTime() - at.getTime() <= MAX_LATE_MS ? at : received;
}

/** Who asks, as `withAsked` tells the model. */
export interface Asker {
  readonly timeZone?: string | undefined;
  /** The name Slack shows for them. */
  readonly name?: string | undefined;
}

/** As long as Slack lets a channel's name be, with its `#`. A display name is no longer. */
const MAX_NAME = 81;

/** At most this many people are named besides the asker, and as many channels, the last first. */
export const MAX_NAMED = 5;

/** Slack's own mentions, which start each person's line too. A typed one keeps its `&lt;`. */
const MENTION = /<@([UW][A-Z0-9]+)(?:\|[^<>]*)?>/g;
/** A channel's mention that holds no name. */
const CHANNEL = /<#([CG][A-Z0-9]+)\|?>/g;

/**
 * The name in quotes, or nothing. People choose their name, so it can't close the note or add a
 * line. One with an email in it is left out: no email is sent to the model for this.
 */
function quoted(name: string | undefined): string {
  if (name === undefined) return "";
  // Read as people do: with no invisible characters, and a full-width `@` or dot as a plain one.
  const seen = name.normalize("NFKC").replace(/\p{C}/gu, "");
  if (/[^\s@()<>,;:]@[^\s@]+\.[^\s@]/u.test(seen)) return "";
  const plain = name
    // Not the two joiners, which some scripts spell names with.
    .replace(/(?:(?![\u200c\u200d])[\p{C}\s"[\]<>])+/gu, " ")
    .trim()
    .slice(0, MAX_NAME)
    .toWellFormed();
  return plain === "" ? "" : `"${plain}"`;
}

/** How `withAsked` names the others in a thread. */
export interface ThreadPeople {
  /** The coworker's own bot user, which every mention of it holds. */
  readonly botUserId: string;
  readonly names: SlackNames;
}

/**
 * ` <@U2> is "Ben".` for each person the messages mention or quote, but the asker (NIC-2381), and
 * ` <#C2> is "#alerts".` for each public channel they mention (NIC-2677).
 */
async function others(
  messages: Awaited<ReturnType<ThreadReader["read"]>>,
  asker: string,
  { botUserId, names }: ThreadPeople,
): Promise<string> {
  const latest = (mention: RegExp): string[] => {
    const ids = messages.flatMap(({ content }) =>
      typeof content === "string" ? Array.from(content.matchAll(mention), ([, id = ""]) => id) : [],
    );
    return [...new Set(ids.toReversed())]
      .filter((id) => id !== asker && id !== botUserId)
      .slice(0, MAX_NAMED);
  };
  const people = latest(MENTION);
  const channels = latest(CHANNEL);
  const known = await names([...people, ...channels]);
  const named = (id: string, mention: string): string => {
    const name = quoted(known.get(id));
    return name === "" ? "" : ` ${mention} is ${name}.`;
  };
  return [
    ...people.map((id) => named(id, `<@${id}>`)),
    ...channels.map((id) => named(id, `<#${id}>`)),
  ].join("");
}

/** `askedAt`, and the asker's time zone: UTC when it isn't known or valid, or the lookup fails. */
export function askedOn(askerOf: (job: TurnJob) => Promise<Asker>) {
  return async (job: TurnJob): Promise<{ at: Date; timeZone: string }> => {
    const { timeZone = "UTC" } = await askerOf(job).catch((): Asker => ({}));
    return { at: askedAt(job), timeZone: isTimeZone(timeZone) ? timeZone : "UTC" };
  };
}

/**
 * A thread reader whose last message ends with who asked it and when, so the model knows what "my
 * issues" (NIC-2285) and "today" (NIC-2229) mean. `askerOf` gives the asker's name, left out when
 * there is none, and the zone for `askedAt`: UTC when it gives none or one that isn't known, or
 * the lookup fails. The same instant follows in UTC, for a tool that takes one. Then it names the
 * others in the thread, and the public channels it mentions, which Slack gives by id alone, with
 * `people` (NIC-2381): tools look them up by name.
 */
export function withAsked(
  reader: ThreadReader,
  askerOf: (job: TurnJob) => Promise<Asker>,
  people: ThreadPeople,
): ThreadReader {
  return {
    async read(job) {
      const messages = await reader.read(job);
      const last = messages.at(-1);
      if (last === undefined || typeof last.content !== "string") return messages;
      const [{ timeZone: zone = "UTC", name }, named] = await Promise.all([
        askerOf(job).catch((): Asker => ({})),
        others(messages, job.userId, people),
      ]);
      const asker = quoted(name);
      const by = asker === "" ? "" : ` by ${asker} on`;
      const asked = askedAt(job);
      const at = localTime(asked, isTimeZone(zone) ? zone : "UTC");
      const content = `${last.content}\n\n[Asked${by} ${at} (${asked.toISOString()}).${named}]`;
      return [...messages.slice(0, -1), { ...last, content }];
    },
  };
}
