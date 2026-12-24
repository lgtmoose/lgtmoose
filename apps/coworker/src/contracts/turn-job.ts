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
 * - `turn`: answer the message `messageId`. Starting it stops the same person's older turn in the
 *   thread, so their new message needs no stop job. Another person's turn there isn't stopped: the
 *   new one waits until it ends (NIC-2251).
 * - `stop`: stop the turn answering `messageId` (its stop button). The queue doesn't keep order,
 *   so a stop names its turn: one that arrives late can't stop a newer turn.
 * - `routine`: run the scheduled routine `routineId` (NIC-1440). `messageId` is the header message
 *   the routine posted in its channel: the run answers in that message's thread, and its stop
 *   button names it, as a turn's does. `userId` is the routine's creator, whose rights the run
 *   uses as they are when it runs. The worker reads the routine's prompt from its store by id,
 *   so this job carries no text either.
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
      kind: z.literal("routine"),
      routineId: z.string().min(1),
      messageId: z.string().min(1),
      ...chatEvent,
    })
    .strict(),
]);

export type TurnJob = z.infer<typeof TurnJobSchema>;
