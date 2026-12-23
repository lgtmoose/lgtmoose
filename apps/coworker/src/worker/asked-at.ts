import { isTimeZone, localTime } from "../routines/index.js";
import type { ThreadReader } from "../turn/index.js";

type TurnJob = Parameters<ThreadReader["read"]>[0];

/**
 * When the job was asked: a Slack question by its message's own timestamp, since Slack may deliver
 * it late (NIC-2234). Any other job, a routine's run included, by when it was received.
 */
function askedAt(job: TurnJob): Date {
  const sent = job.kind === "turn" && job.platform === "slack" ? job.messageId : "";
  const seconds = /^(\d{1,11})\.\d+$/.exec(sent)?.[1];
  return new Date(seconds === undefined ? job.receivedAt : Number(seconds) * 1000);
}

/**
 * A thread reader whose last message ends with when it was asked (NIC-2229), so the model knows
 * what "today" means: `askedAt` in the zone `timeZoneOf` gives, or in UTC when it gives none
 * or one that isn't known, or the lookup fails, and the same instant in UTC, for a tool that takes one.
 */
export function withAskedAt(
  reader: ThreadReader,
  timeZoneOf: (job: TurnJob) => Promise<string | undefined>,
): ThreadReader {
  return {
    async read(job) {
      const messages = await reader.read(job);
      const last = messages.at(-1);
      if (last === undefined || typeof last.content !== "string") return messages;
      const zone = (await timeZoneOf(job).catch(() => undefined)) ?? "UTC";
      const asked = askedAt(job);
      const at = localTime(asked, isTimeZone(zone) ? zone : "UTC");
      const content = `${last.content}\n\n[Asked ${at} (${asked.toISOString()}).]`;
      return [...messages.slice(0, -1), { ...last, content }];
    },
  };
}
