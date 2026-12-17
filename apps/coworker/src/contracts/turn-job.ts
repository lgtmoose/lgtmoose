import { z } from "zod";

/** What every job names: the chat event's place and sender, and when it arrived. */
const chatEvent = {
  platform: z.enum(["slack", "teams"]),
  workspaceId: z.string().min(1),
  channelId: z.string().min(1),
  threadId: z.string().min(1),
  /** The chat account that sent the message, pressed stop, or approved. */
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
 *   so a new message needs no stop job.
 * - `stop`: stop the turn answering `messageId` (its stop button). The queue doesn't keep order,
 *   so a stop names its turn: one that arrives late can't stop a newer turn.
 * - `approved`: run the held write `actionId`, which its asker approved, then continue in the
 *   thread of the turn that answered `messageId` (NIC-1893). `userId` is the asker, and
 *   `receivedAt` when the approval arrived. It doesn't answer a message: it never stops a turn,
 *   no turn or stop stops it, and it waits while a turn runs in its thread. The worker reads the
 *   thread again; nothing of the first turn is stored (NIC-1894).
 */
export const TurnJobSchema = z.discriminatedUnion("kind", [
  z
    .object({
      version: z.literal(1),
      kind: z.literal("turn"),
      messageId: z.string().min(1),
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
  z
    .object({
      version: z.literal(1),
      kind: z.literal("approved"),
      /** The pending action's id. */
      actionId: z.uuid(),
      messageId: z.string().min(1),
      ...chatEvent,
    })
    .strict(),
]);

export type TurnJob = z.infer<typeof TurnJobSchema>;
