import { SQSClient } from "@aws-sdk/client-sqs";
import { coworkerSchema } from "@lgtmoose/config";
import type pg from "pg";
import { z } from "zod";

import { createActionRuns } from "./approvals/index.js";
import {
  createSlackCall,
  createSlackPoster,
  createSlackUsers,
  SlackApiError,
  slackAsker,
  slackChannel,
  slackProfile,
  type SlackCall,
} from "./chat/slack/index.js";
import {
  awsDeps,
  errorText,
  openDatabase,
  readRequiredSecret,
  type DeployedDeps,
} from "./deployed.js";
import { createFollowUpStore, sendFollowUps, type ChannelMessage } from "./followups/index.js";
import { createPersonStore, resolvePrincipal } from "./identity/index.js";
import { readMonthSpend, readRoutineSpend } from "./model/index.js";
import { createChannelPauses, createPauseSwitch } from "./pause/index.js";
import { queueSender } from "./queue-sender.js";
import { createTurnQueue } from "./queue/index.js";
import { noticeReply } from "./reply/index.js";
import {
  createRoutineStore,
  routineCapUsd,
  startDueRoutines,
  type SchedulerResult,
} from "./routines/index.js";
import { TURN_QUEUE_OPTIONS } from "./worker/index.js";

/**
 * Slack's answers that the bot can never post in a channel as it is (NIC-1962): it was deleted or
 * archived, the bot isn't in it, as for a DM between two people, or an admin limited who may post
 * there (NIC-2536). A routine there is paused, and follow-ups are turned off (NIC-1996).
 * `restricted_action` isn't here: it can be a setting of the whole workspace, and a pause lasts
 * until the routine is added again.
 */
const CHANNEL_GONE_CODES = new Set([
  "channel_not_found",
  "not_in_channel",
  "is_archived",
  "restricted_action_read_only_channel",
  "restricted_action_thread_only_channel",
]);

function channelGone(error: unknown): boolean {
  return error instanceof SlackApiError && CHANNEL_GONE_CODES.has(error.code);
}

/** The part of the Lambda context the scheduler reads. */
interface LambdaContext {
  getRemainingTimeInMillis(): number;
}

/** A local pass's time: the minute until the worker loop runs the next one. */
const LOCAL_PASS_MS = 60_000;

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
 * the kill switch and channel switches, Slack for the headers, and the turn queue. It reads the
 * database and chat secrets before it claims anything, so a secret it can't read or use throws
 * and claims nothing; the next minute's run tries again. A routine already claimed isn't run
 * twice. Before the routines, it wakes a worker when a crashed worker left an approved write
 * or a person who hasn't been told, or a wake-up was lost (NIC-2067, NIC-2248, NIC-2385,
 * `wakeForLeftWork`). A pass in which any run couldn't start throws after the others have started, so the
 * function's error alarm fires. After the routines, it sends ambient follow-ups (NIC-1982,
 * `sendFollowUps`); one that fails is logged and never fails the pass. Each run opens and closes its own pool.
 */
export function createRoutineHandler(deps: RoutineDeps) {
  return async (_event?: unknown, context?: LambdaContext): Promise<SchedulerResult> => {
    // Under Compose there is no Lambda context: a pass gets the minute until the next one.
    const deadline =
      Date.now() + (context === undefined ? LOCAL_PASS_MS : context.getRemainingTimeInMillis());
    const env = deps.env;
    const databaseArn = env.COWORKER_DATABASE_SECRET_ARN;
    const database = env.COWORKER_DATABASE_NAME;
    const chatArn = env.COWORKER_CHAT_SECRET_ARN;
    const configJson = env.COWORKER_CONFIG;
    if (!databaseArn || !database || !chatArn || !configJson) {
      throw new Error(
        "COWORKER_DATABASE_SECRET_ARN, COWORKER_DATABASE_NAME, COWORKER_CHAT_SECRET_ARN and COWORKER_CONFIG must be set",
      );
    }
    const config = coworkerSchema.parse(JSON.parse(configJson));
    const pool = openDatabase(
      deps,
      await readRequiredSecret(deps, databaseArn, "database secret"),
      database,
    );
    try {
      const slack = deps.slackCall(
        readBotToken(await readRequiredSecret(deps, chatArn, "chat secret")),
      );
      const channelOf = slackChannel(slack);
      const users = createSlackUsers(slack, { maxAgeMs: LOCAL_PASS_MS });
      const people = createPersonStore(pool);
      const pause = createPauseSwitch(pool);
      const channels = createChannelPauses(pool);
      const queue = createTurnQueue(pool, TURN_QUEUE_OPTIONS);
      // Whether a turn's largest cost no longer fits under the month's cap, so it would be refused.
      const monthSpent = async () =>
        (await readMonthSpend(pool)) + config.caps.maxCostUsd > config.monthlyCapUsd;
      await wakeForLeftWork(pool, queue, deps);
      const result = await startDueRoutines({
        store: createRoutineStore(pool),
        spend: (routineId) => readRoutineSpend(pool, routineId),
        capUsd: routineCapUsd(config),
        monthSpent,
        paused: async () => (await pause.state()) !== undefined,
        // A group DM has no row, as a DM has none: like admission, Slack says whether a channel
        // with no row is direct. A failed lookup throws, so the run counts as failed.
        channelOn: async (channelId) => {
          const stored = await channels.storedState(channelId);
          if (stored !== "none") return stored === "on";
          return (await channelOf(channelId)).visibility === "direct";
        },
        postHeader: async (channel, text) => {
          const posted = await slack<{ ts?: unknown }>("chat.postMessage", {
            channel,
            text,
          });
          if (typeof posted.ts !== "string") throw new Error("Slack returned no ts for the header");
          return posted.ts;
        },
        tellCreator: ({ platform, workspaceId, createdBy }, text) =>
          createSlackPoster(slack).dm({ platform, workspaceId, userId: createdBy }, [
            noticeReply(text),
          ]),
        enqueue: (job, eventId) => queue.enqueue(job, eventId),
        wake: () => deps.wake(),
        now: () => deps.now(),
        channelGone,
        retryAfterMs: (error) =>
          error instanceof SlackApiError && error.code === "ratelimited"
            ? (error.retryAfter ?? 1) * 1000
            : undefined,
        timeLeft: () => deadline - Date.now(),
        sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      });
      try {
        const followUps = await sendFollowUps({
          store: createFollowUpStore(pool),
          monthSpent,
          mayRead: async (channelId) => {
            const { shared, orgShared, archived, visibility } = await channelOf(channelId);
            // Slack still lets the bot read an archived channel, but not post there.
            if (archived) throw new SlackApiError("conversations.info", "is_archived");
            if (shared || orgShared) return false;
            // A question here would pause the channel, so an offer could only be refused.
            return visibility !== "public" || !(await channels.pausedOncePublic(channelId));
          },
          channelGone,
          history: async (channel, since) => {
            const read = await slack<{ messages?: ChannelMessage[]; has_more?: unknown }>(
              "conversations.history",
              {
                channel,
                oldest: String(since.getTime() / 1000),
                latest: String(deps.now().getTime() / 1000),
                limit: 200,
              },
            );
            return { messages: read.messages ?? [], cut: read.has_more === true };
          },
          // As a question is checked: no guest, and only a person on the list (NIC-2253). The
          // channel isn't shared, so nobody here is from another workspace.
          mayAsk: async (userId) => {
            const { account, guest } = await slackAsker(users, userId);
            if (guest) return false;
            const source = {
              profile: slackProfile(users),
              personByEmail: (email: string) => people.personByEmail(email),
            };
            return (await resolvePrincipal(source, account)).ok;
          },
          post: async (channel, text, threadId) => {
            const posted = await slack<{ ts?: unknown }>("chat.postMessage", {
              channel,
              text,
              ...(threadId === undefined ? {} : { thread_ts: threadId }),
            });
            if (typeof posted.ts !== "string") throw new Error("Slack returned no ts for a post");
            return new Date(Math.ceil(Number(posted.ts) * 1000));
          },
          now: () => deps.now(),
          timeLeft: () => deadline - Date.now(),
        });
        if (followUps.offered + followUps.failed > 0) {
          console.log("coworker: sent follow-ups", followUps);
        }
      } catch (error) {
        console.error("coworker: follow-ups failed", errorText(error));
      }
      if (result.started + result.skipped + result.failed > 0) {
        console.log("coworker: ran the routine scheduler", result);
      }
      if (result.failed > 0) {
        throw new Error(`${String(result.failed)} due routine runs couldn't start`);
      }
      return result;
    } finally {
      await pool.end();
    }
  };
}

/**
 * Wakes a worker for what was left and nothing else would pick up:
 * - An approved write it had claimed (NIC-2067).
 * - A turn it crashed on for the last time (`untold`, NIC-2248). On AWS that turn has no wake-up
 *   left, and its asker is told only once a worker looks at the queue.
 * - A turn whose wake-up was lost (`unwoken`): a routine's run when this function died between
 *   queueing it and waking a worker (NIC-2385), or a turn whose wake-up SQS gave up on while the
 *   database was down (NIC-2595). Any other turn with attempts left is retried by its own wake-up,
 *   so retries stay as far apart as SQS sends it again.
 *
 * The next wake-up for such a retry goes out only after as long a wait again (`waking`). So does the
 * next one for a notice, unless a worker looked at the queue meanwhile. One that couldn't be sent
 * is sent by the next minute's pass (`notWoken`).
 *
 * A failure is logged and the next minute's pass tries again, so it never keeps the routines from
 * running.
 */
async function wakeForLeftWork(
  pool: pg.Pool,
  queue: Pick<ReturnType<typeof createTurnQueue>, "untold" | "unwoken" | "waking" | "notWoken">,
  deps: RoutineDeps,
): Promise<void> {
  try {
    const [stalled, untold, unwoken] = await Promise.all([
      createActionRuns(pool).stalled(deps.now()),
      queue.untold(),
      queue.unwoken(),
    ]);
    // First, so the turns are due when the worker looks, and none is sent that can't be counted.
    const turns = untold || unwoken ? await queue.waking() : [];
    if (stalled || untold || unwoken) {
      await deps.wake().catch(async (error: unknown) => {
        if (untold || unwoken) await queue.notWoken(turns);
        throw error;
      });
    }
  } catch (error) {
    console.error("coworker: couldn't check for work a crashed worker left", errorText(error));
  }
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

const sendToQueue = queueSender(new SQSClient({}));

/** The Lambda entry point. */
export const handler = createRoutineHandler({
  ...awsDeps(),
  slackCall: (token) => createSlackCall({ token, timeoutMs: 10_000 }),
  wake: async () => {
    const queueUrl = process.env.COWORKER_TURN_QUEUE_URL;
    if (!queueUrl) throw new Error("COWORKER_TURN_QUEUE_URL must be set");
    await sendToQueue(queueUrl, "wake");
  },
  now: () => new Date(),
});
