import type { ChangeStandings } from "../approvals/index.js";
import type { ThreadReader } from "../turn/index.js";

type TurnJob = Parameters<ThreadReader["read"]>[0];

/**
 * A thread reader whose last message, in the asker's DM with the coworker, ends with what became of
 * the changes it held earlier in the thread, or just before it started (NIC-2588, NIC-2633). Without
 * it, the model has only its own old answer that a change waits for approval: how it ended goes in a
 * message outside the thread.
 *
 * Only in a DM, where the asker alone reads the answer. Elsewhere an approved change gets a line in
 * its thread (NIC-1896), and a denied or expired one is said to no one else. When `standings`
 * fails, `log` gets the error's name, and the question is answered without the note.
 */
export function withHeldChanges(
  reader: ThreadReader,
  standings: (job: TurnJob) => Promise<ChangeStandings>,
  log: (message: string, detail: Readonly<Record<string, unknown>>) => void = (message, detail) =>
    console.warn(message, detail),
): ThreadReader {
  return {
    async read(job) {
      const messages = await reader.read(job);
      const last = messages.at(-1);
      if (job.kind !== "turn" || !job.channelId.startsWith("D")) return messages;
      if (last === undefined || typeof last.content !== "string") return messages;
      const held = await standings(job).catch((error: unknown) => {
        log("coworker: couldn't read what became of a thread's held changes", {
          error: error instanceof Error ? error.name : typeof error,
        });
        return undefined;
      });
      if (held === undefined || held.lines.length === 0) return messages;
      const lines = held.lines.map((line, index) => `${String(index + 1)}. ${line}`).join("\n");
      const content = `${last.content}\n\n[The changes you held earlier in this thread, as they stand now. One held in another thread may not be the one this thread is about: if that isn't clear, say so. ${held.more ? `Only the latest ${String(held.lines.length)}: older ones are left out. ` : ""}Oldest first, but those held in the same second can be in any order:\n${lines}]`;
      return [...messages.slice(0, -1), { ...last, content }];
    },
  };
}
