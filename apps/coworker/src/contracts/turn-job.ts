import { z } from "zod";

/** What every job names: the chat event's place and sender, and when it arrived. */
const chatEvent = {
  platform: z.enum(["slack", "teams"]),
  workspaceId: z.string().min(1),
  channelId: z.string().min(1),
  threadId: z.string().min(1),
  /** The chat account that sent the message or pressed stop. */
  userId: z.string().min(1),
  /** ISO-8601: when the chat handler received the event. */
  receivedAt: z.iso.datetime(),
};

/**
 * A job on the turn queue: the chat handler (`src/chat/`) enqueues one for each chat event the
 * coworker acts on, and the worker takes it. It carries ids, never message text: the worker
 * reads the message from the chat platform, so the queue holds nothing a person wrote.
 *
 * - `turn`: answer the message `messageId`. Starting it stops any older turn in the same thread,
 *   so a new message needs no stop job. With `actionId`, it continues the turn that answered
 *   `messageId` after its asker approved the held write `actionId` (NIC-1893): `receivedAt` is
 *   when the approval arrived, and `userId` is the asker. The worker runs that action and reads
 *   the thread again; nothing of the first turn is stored (NIC-1894).
 * - `stop`: stop the turn answering `messageId` (its stop button). The queue doesn't keep order,
 *   so a stop names its turn: one that arrives late can't stop a newer turn.
 */
export const TurnJobSchema = z.discriminatedUnion("kind", [
  z
    .object({
      version: z.literal(1),
      kind: z.literal("turn"),
      messageId: z.string().min(1),
      /** The held write this turn continues after, a pending action's id (a UUID). */
      actionId: z.uuid().optional(),
      ...chatEvent,
    })
    .strict(),
  z
    .object({
      version: z.literal(1),
      kind: z.literal("stop"),
      messageId: z.string().min(1),
      ...chatEvent,
    })
    .strict(),
]);

export type TurnJob = z.infer<typeof TurnJobSchema>;
