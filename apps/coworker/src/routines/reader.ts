import { RoutineGoneError, type ThreadReader } from "../turn/index.js";
import type { LabelledField, TurnJob } from "../contracts/index.js";
import { routineIdOfHeader } from "./scheduler.js";
import type { RoutineStore } from "./store.js";

/**
 * The turn's `ThreadReader` with routines (NIC-1959): a turn is read from chat, and a routine's run
 * from the routine store. Its one message is the routine's prompt, said by its creator, as the
 * asker's message is in a turn. The job names the routine by id, so the queue holds no prompt.
 *
 * A run whose routine was deleted or paused throws `RoutineGoneError`, and one that doesn't match
 * the job's channel and creator another error, so the turn ends before anything is read or asked.
 */
export function createRoutineThreadReader(store: RoutineStore, chat: ThreadReader): ThreadReader {
  return {
    async read(job) {
      if (job.kind !== "routine") return chat.read(job);
      const id = /^\d{1,15}$/.test(job.routineId) ? Number(job.routineId) : undefined;
      const routine =
        id === undefined ? undefined : await store.get(job.platform, job.workspaceId, id);
      if (routine === undefined || routine.pausedAt !== undefined) throw new RoutineGoneError();
      if (routine.channelId !== job.channelId || routine.createdBy !== job.userId) {
        throw new Error("The routine isn't this job's");
      }
      return [{ role: "user", content: `<@${routine.createdBy}>: ${routine.prompt}` }];
    },
  };
}

/**
 * What a routine's run reads besides its prompt (NIC-1980): the body of the webhook request that
 * started it, when its admin turned that on. Whoever can call the webhook wrote it, so it is
 * untrusted: the model is told it is data, and the reply keeps no live link. The admin chose the
 * channel its answers go to, so the workspace's staff may read it, but not a guest: with one in the
 * channel the answer goes to the routine's creator by DM.
 */
export function routineRequest(store: Pick<RoutineStore, "requestBody">) {
  return async (job: Exclude<TurnJob, { kind: "stop" }>): Promise<LabelledField | undefined> => {
    if (job.kind !== "routine") return undefined;
    const body = await store.requestBody(Number(job.routineId), job.messageId);
    if (body === undefined) return undefined;
    const { platform, workspaceId } = job;
    return {
      path: "/webhook/body",
      value: body,
      label: {
        source: "webhook",
        readers: { kind: "workspace", workspace: { platform, workspaceId } },
        trusted: false,
      },
    };
  };
}

/**
 * The Slack thread reader's `threadStart` for routines (NIC-1960): a thread the coworker started
 * with a routine's header starts with the routine's prompt, said by its creator, as its run read
 * it. Only a routine in the thread's own workspace and channel counts, so a prompt is read only
 * where its answers are posted. A routine deleted or paused since gives nothing, as its run would,
 * and the thread starts with the coworker's own message. A lookup that fails throws, so the turn fails as it does on any
 * other database error.
 */
export function routineThreadStart(store: Pick<RoutineStore, "get">) {
  return async (
    rootText: string,
    job: Extract<TurnJob, { kind: "turn" }>,
  ): Promise<string | undefined> => {
    const id = routineIdOfHeader(rootText);
    if (id === undefined) return undefined;
    const routine = await store.get(job.platform, job.workspaceId, id);
    if (
      routine === undefined ||
      routine.pausedAt !== undefined ||
      routine.channelId !== job.channelId
    ) {
      return undefined;
    }
    return `<@${routine.createdBy}>: ${routine.prompt}`;
  };
}
