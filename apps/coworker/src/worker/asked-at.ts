import { isTimeZone, localTime } from "../routines/index.js";
import type { ThreadReader } from "../turn/index.js";

type TurnJob = Parameters<ThreadReader["read"]>[0];

/**
 * A thread reader whose last message ends with when it was asked (NIC-2229), so the model knows
 * what "today" means: the job's time in the zone `timeZoneOf` gives, or in UTC when it gives none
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
      const at = localTime(new Date(job.receivedAt), isTimeZone(zone) ? zone : "UTC");
      const content = `${last.content}\n\n[Asked ${at} (${job.receivedAt}).]`;
      return [...messages.slice(0, -1), { ...last, content }];
    },
  };
}
