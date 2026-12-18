import type { ThreadReader } from "../turn/index.js";
import type { RoutineStore } from "./store.js";

/**
 * The turn's `ThreadReader` with routines (NIC-1959): a turn is read from chat, and a routine's run
 * from the routine store. Its one message is the routine's prompt, said by its creator, as the
 * asker's message is in a turn. The job names the routine by id, so the queue holds no prompt.
 *
 * A run whose routine is gone, paused, or no longer matches the job's workspace, channel and
 * creator throws, so the turn fails before anything is read or asked.
 */
export function createRoutineThreadReader(store: RoutineStore, chat: ThreadReader): ThreadReader {
  return {
    async read(job) {
      if (job.kind !== "routine") return chat.read(job);
      const id = /^\d{1,15}$/.test(job.routineId) ? Number(job.routineId) : undefined;
      const routine =
        id === undefined ? undefined : await store.get(job.platform, job.workspaceId, id);
      if (
        routine === undefined ||
        routine.pausedAt !== undefined ||
        routine.channelId !== job.channelId ||
        routine.createdBy !== job.userId
      ) {
        throw new Error("The routine is gone, paused, or not this job's");
      }
      return [{ role: "user", content: `<@${routine.createdBy}>: ${routine.prompt}` }];
    },
  };
}
