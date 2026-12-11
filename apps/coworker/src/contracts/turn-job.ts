import { z } from "zod";

/**
 * A job on the turn queue: the gateway handler enqueues one for each chat event the coworker acts
 * on, and the worker takes it. It carries ids, never message text: the worker reads the message
 * from the chat platform, so the queue holds nothing a person wrote.
 */
const chatEvent = {
  platform: z.enum(["slack", "teams"]),
  workspaceId: z.string().min(1),
  channelId: z.string().min(1),
  threadId: z.string().min(1),
  /** The chat account that sent the message or pressed stop. */
  userId: z.string().min(1),
  /** ISO-8601: when the gateway received the event. */
  receivedAt: z.iso.datetime(),
};

export const TurnJobSchema = z.discriminatedUnion("kind", [
  /** Answer a message: the worker reads it by `messageId`. */
  z
    .object({
      version: z.literal(1),
      kind: z.literal("turn"),
      messageId: z.string().min(1),
      ...chatEvent,
    })
    .strict(),
  /** Stop the thread's running turn (a new message or the stop button). */
  z.object({ version: z.literal(1), kind: z.literal("stop"), ...chatEvent }).strict(),
]);

export type TurnJob = z.infer<typeof TurnJobSchema>;
