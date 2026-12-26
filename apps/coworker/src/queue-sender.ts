import { SendMessageCommand } from "@aws-sdk/client-sqs";

/** How long the worker and the routine scheduler wait for one send, retries included. */
export const QUEUE_SEND_TIMEOUT_MS = 5000;

/**
 * How long the chat endpoint waits for one send, retries included: Slack waits three seconds for
 * the whole answer. After a wake-up that fails, Slack sends a message again, and that wakes a
 * worker.
 */
export const CHAT_QUEUE_SEND_TIMEOUT_MS = 1500;

/** What `queueSender` needs of an SQS client. */
export interface QueueClient {
  send(command: SendMessageCommand, options: { abortSignal: AbortSignal }): Promise<unknown>;
}

/**
 * Sends a message to a queue, giving up after `timeoutMs`. Without a limit, a connection left open
 * when Lambda froze a container can hang the send until the function times out (NIC-2463), as it
 * could a secret read (`secretReader`).
 */
export function queueSender(
  client: QueueClient,
  timeoutMs = QUEUE_SEND_TIMEOUT_MS,
): (queueUrl: string, body: string) => Promise<void> {
  return async (queueUrl, body) => {
    await client.send(new SendMessageCommand({ QueueUrl: queueUrl, MessageBody: body }), {
      abortSignal: AbortSignal.timeout(timeoutMs),
    });
  };
}
