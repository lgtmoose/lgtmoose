import { SendMessageCommand, SQSClient } from "@aws-sdk/client-sqs";
import { z } from "zod";

import { createSlackCall, type SlackCall } from "./chat/slack/index.js";
import { awsDeps, openDatabase, readRequiredSecret, type DeployedDeps } from "./deployed.js";
import { createChannelPauses, createPauseSwitch } from "./pause/index.js";
import { createTurnQueue } from "./queue/index.js";
import { createRoutineStore, startDueRoutines, type SchedulerResult } from "./routines/index.js";
import { TURN_QUEUE_OPTIONS } from "./worker/index.js";

/** The part of the chat secret the scheduler reads: the bot token it posts headers with. */
const RoutineSecretSchema = z.object({ slack: z.object({ botToken: z.string().min(1) }) });

export interface RoutineDeps extends DeployedDeps {
  /** A Slack Web API client for the bot token in the chat secret. */
  slackCall(token: string): SlackCall;
  /** Wakes a worker: a message on the turn queue in AWS, the worker loop's kick under Compose. */
  wake(): Promise<void>;
  now(): Date;
}

/**
 * The routine scheduler (NIC-1961), run once a minute: `startDueRoutines` with the routine store,
 * the kill switch and channel switches, Slack for the headers, and the turn queue. A failure to
 * read the database or the chat secret throws, so the next minute's run tries again; a routine
 * already claimed isn't run twice. Each run opens and closes its own pool.
 */
export function createRoutineHandler(deps: RoutineDeps) {
  return async (): Promise<SchedulerResult> => {
    const env = deps.env;
    const databaseArn = env.COWORKER_DATABASE_SECRET_ARN;
    const database = env.COWORKER_DATABASE_NAME;
    const chatArn = env.COWORKER_CHAT_SECRET_ARN;
    if (!databaseArn || !database || !chatArn) {
      throw new Error(
        "COWORKER_DATABASE_SECRET_ARN, COWORKER_DATABASE_NAME and COWORKER_CHAT_SECRET_ARN must be set",
      );
    }
    const pool = openDatabase(
      deps,
      await readRequiredSecret(deps, databaseArn, "database secret"),
      database,
    );
    try {
      let call: SlackCall | undefined;
      const slack = async () =>
        (call ??= deps.slackCall(
          readBotToken(await readRequiredSecret(deps, chatArn, "chat secret")),
        ));
      const pause = createPauseSwitch(pool);
      const channels = createChannelPauses(pool);
      const queue = createTurnQueue(pool, TURN_QUEUE_OPTIONS);
      const result = await startDueRoutines({
        store: createRoutineStore(pool),
        paused: async () => (await pause.state()) !== undefined,
        channelOn: (channelId) => channels.onAndUnpaused(channelId),
        postHeader: async (channel, text) => {
          const posted = await (
            await slack()
          )<{ ts?: unknown }>("chat.postMessage", {
            channel,
            text,
          });
          if (typeof posted.ts !== "string") throw new Error("Slack returned no ts for the header");
          return posted.ts;
        },
        enqueue: (job, eventId) => queue.enqueue(job, eventId),
        wake: () => deps.wake(),
        now: () => deps.now(),
      });
      if (result.started + result.skipped + result.failed > 0) {
        console.log("coworker: ran the routine scheduler", result);
      }
      return result;
    } finally {
      await pool.end();
    }
  };
}

/** The bot token from the chat secret, with errors that don't quote the secret. */
function readBotToken(chatValue: string): string {
  let json: unknown;
  try {
    json = JSON.parse(chatValue);
  } catch {
    throw new Error("the coworker's chat secret is not JSON");
  }
  const parsed = RoutineSecretSchema.safeParse(json);
  if (!parsed.success) throw new Error("the coworker's chat secret has no slack.botToken");
  return parsed.data.slack.botToken;
}

const sqs = new SQSClient({});

/** The Lambda entry point. */
export const handler = createRoutineHandler({
  ...awsDeps(),
  slackCall: (token) => createSlackCall({ token, timeoutMs: 10_000 }),
  wake: async () => {
    const queueUrl = process.env.COWORKER_TURN_QUEUE_URL;
    if (!queueUrl) throw new Error("COWORKER_TURN_QUEUE_URL must be set");
    await sqs.send(new SendMessageCommand({ QueueUrl: queueUrl, MessageBody: "wake" }));
  },
  now: () => new Date(),
});
