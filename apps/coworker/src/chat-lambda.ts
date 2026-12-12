import { SendMessageCommand, SQSClient } from "@aws-sdk/client-sqs";
import { coworkerSchema } from "@lgtmoose/config";
import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from "aws-lambda";
import { z } from "zod";

import {
  handleSlackCommands,
  handleSlackEvents,
  handleSlackInteractions,
  type SignedRequest,
  type SlackCommandDeps,
  type SlackHandlerDeps,
  type SlackResponse,
} from "./chat/slack/index.js";
import type { TurnJob } from "./contracts/index.js";
import {
  awsDeps,
  errorText,
  openDatabase,
  readRequiredSecret,
  type DeployedDeps,
} from "./deployed.js";
import type { SpendExportRequest } from "./export-lambda.js";
import { createSpendBudget } from "./model/index.js";
import { createTurnQueue } from "./queue/index.js";
import { TURN_QUEUE_OPTIONS } from "./worker/index.js";

/** The paths Slack calls, as the stack routes them (`coworker-stack.ts`). */
export const CHAT_ROUTES = {
  slackEvents: "/slack/events",
  slackInteractions: "/slack/interactions",
  slackCommands: "/slack/commands",
} as const;

const HANDLERS: Record<
  string,
  (request: SignedRequest, deps: SlackCommandDeps) => Promise<SlackResponse>
> = {
  [CHAT_ROUTES.slackEvents]: handleSlackEvents,
  [CHAT_ROUTES.slackInteractions]: handleSlackInteractions,
  [CHAT_ROUTES.slackCommands]: handleSlackCommands,
};

/** The part of the chat secret the endpoint reads: the Slack app's signing secret. */
const EndpointSecretSchema = z.object({
  slack: z.object({ signingSecret: z.string().min(1) }),
});

export interface ChatEndpointDeps extends DeployedDeps {
  /** Sends one message to the turn queue at `queueUrl`, which wakes a worker. */
  sendWake(queueUrl: string): Promise<void>;
  /** Sends one spend export request to the export queue at `queueUrl` (NIC-1635). */
  sendExport(queueUrl: string, body: string): Promise<void>;
  now(): Date;
}

/**
 * How long a container uses the signing secret it read before it reads the chat secret again, so
 * a corrected secret takes effect in warm containers too (NIC-1628).
 */
export const SIGNING_SECRET_MAX_AGE_MS = 5 * 60_000;

/**
 * How long a request waits for that read before it uses the secret the container holds, so a slow
 * Secrets Manager can't hold a request past Slack's three seconds.
 */
export const SIGNING_SECRET_READ_WAIT_MS = 1000;

/** The signing secret a container holds, when it read it, and a read again still running. */
interface SigningSecret {
  value: string;
  readAt: number;
  refreshing: Promise<void> | undefined;
}

interface ChatRuntime {
  readonly chatArn: string;
  readonly signingSecret: SigningSecret;
  readonly enqueue: SlackHandlerDeps["enqueue"];
  readonly spendReport: SlackCommandDeps["spendReport"];
  readonly requestSpendExport: SlackCommandDeps["requestSpendExport"];
  readonly capUsd: number;
  readonly admins: ReadonlySet<string>;
}

/**
 * The deployed chat endpoint (NIC-1418): Slack's events, interactivity and slash command requests,
 * through the stack's HTTP API. It verifies each request (`handleSlackEvents`,
 * `handleSlackInteractions`, `handleSlackCommands`). A command (`/coworker spend`, NIC-1633) only
 * reads the month's spend and answers, or, for `/coworker spend csv`, puts a request on the export
 * queue (NIC-1635); it queues no turn. An event or a click puts the job on the
 * turn queue in Postgres and sends a message to the SQS turn queue to wake a worker.
 * It wakes the worker for a duplicate too: a retry whose first try queued the job but failed to
 * wake anyone then still wakes one. An extra wake-up only finds nothing to start. Slack doesn't
 * retry a click, so a stop whose wake-up failed waits for the next wake-up; the person sees the
 * click fail and can click again.
 *
 * On its first request, a container reads the chat secret and the database secret and opens a
 * pool. If that fails, or enqueuing or reading the spend does, it answers 500 so Slack retries an
 * event or tells the person the command failed; the error it logs never quotes a secret. The signing secret is read again once it is
 * `SIGNING_SECRET_MAX_AGE_MS` old; if that read fails, the container keeps the one it has and
 * tries again after the same time.
 */
export function createChatHandler(deps: ChatEndpointDeps) {
  let runtime: Promise<ChatRuntime> | undefined;
  return async (event: APIGatewayProxyEventV2): Promise<APIGatewayProxyStructuredResultV2> => {
    const handle =
      event.requestContext.http.method === "POST" ? HANDLERS[event.rawPath] : undefined;
    if (handle === undefined) return { statusCode: 404, body: "" };
    runtime ??= loadRuntime(deps);
    let loaded: ChatRuntime;
    try {
      loaded = await runtime;
    } catch (error) {
      runtime = undefined;
      console.error("coworker: the chat endpoint couldn't load its settings", errorText(error));
      return { statusCode: 500, body: "" };
    }
    const signingSecret = await freshSigningSecret(deps, loaded);
    const request: SignedRequest = {
      timestamp: event.headers["x-slack-request-timestamp"],
      signature: event.headers["x-slack-signature"],
      rawBody: rawBody(event),
    };
    try {
      const response = await handle(request, {
        signingSecret,
        now: () => deps.now(),
        enqueue: loaded.enqueue,
        spendReport: loaded.spendReport,
        requestSpendExport: loaded.requestSpendExport,
        capUsd: loaded.capUsd,
        admins: loaded.admins,
      });
      return {
        statusCode: response.status,
        headers: { "content-type": response.contentType ?? "text/plain" },
        body: response.body,
      };
    } catch (error) {
      console.error("coworker: couldn't handle a chat request", errorText(error));
      return { statusCode: 500, body: "" };
    }
  };
}

/** The body as Slack sent it. The HTTP API base64-encodes a body it doesn't take for text. */
function rawBody(event: APIGatewayProxyEventV2): string {
  const body = event.body ?? "";
  return event.isBase64Encoded ? Buffer.from(body, "base64").toString("utf8") : body;
}

async function loadRuntime(deps: ChatEndpointDeps): Promise<ChatRuntime> {
  const env = deps.env;
  const databaseArn = env.COWORKER_DATABASE_SECRET_ARN;
  const database = env.COWORKER_DATABASE_NAME;
  const chatArn = env.COWORKER_CHAT_SECRET_ARN;
  const queueUrl = env.COWORKER_TURN_QUEUE_URL;
  const configJson = env.COWORKER_CONFIG;
  const exportQueueUrl = env.COWORKER_EXPORT_QUEUE_URL;
  if (!databaseArn || !database || !chatArn || !queueUrl || !configJson || !exportQueueUrl) {
    throw new Error(
      "COWORKER_DATABASE_SECRET_ARN, COWORKER_DATABASE_NAME, COWORKER_CHAT_SECRET_ARN, COWORKER_TURN_QUEUE_URL, COWORKER_CONFIG and COWORKER_EXPORT_QUEUE_URL must be set",
    );
  }
  const config = coworkerSchema.parse(JSON.parse(configJson));
  const [databaseValue, chatValue] = await Promise.all([
    readRequiredSecret(deps, databaseArn, "database secret"),
    readRequiredSecret(deps, chatArn, "chat secret"),
  ]);
  const signingSecret: SigningSecret = {
    value: readSigningSecret(chatValue),
    readAt: deps.now().getTime(),
    refreshing: undefined,
  };
  const pool = openDatabase(deps, databaseValue, database);
  const queue = createTurnQueue(pool, TURN_QUEUE_OPTIONS);
  const budget = createSpendBudget(pool, { capUsd: config.monthlyCapUsd });
  return {
    chatArn,
    signingSecret,
    spendReport: () => budget.report(),
    requestSpendExport: async (userId: string) => {
      const request: SpendExportRequest = { userId };
      await deps.sendExport(exportQueueUrl, JSON.stringify(request));
    },
    capUsd: config.monthlyCapUsd,
    admins: new Set(config.admins),
    enqueue: async (job: TurnJob, eventId: string) => {
      await queue.enqueue(job, eventId);
      await deps.sendWake(queueUrl);
    },
  };
}

/**
 * The signing secret, read again when it is `SIGNING_SECRET_MAX_AGE_MS` old. Requests that arrive
 * during a read wait for the same one, for at most `SIGNING_SECRET_READ_WAIT_MS`; past that they
 * use the secret the container holds, and the read goes on for later requests. Never throws.
 */
async function freshSigningSecret(deps: ChatEndpointDeps, runtime: ChatRuntime): Promise<string> {
  const secret = runtime.signingSecret;
  if (deps.now().getTime() - secret.readAt >= SIGNING_SECRET_MAX_AGE_MS) {
    secret.refreshing ??= readAgain(deps, runtime.chatArn, secret).finally(() => {
      secret.refreshing = undefined;
    });
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      secret.refreshing,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, SIGNING_SECRET_READ_WAIT_MS);
      }),
    ]);
    clearTimeout(timer);
  }
  return secret.value;
}

async function readAgain(deps: ChatEndpointDeps, arn: string, secret: SigningSecret) {
  try {
    secret.value = readSigningSecret(await readRequiredSecret(deps, arn, "chat secret"));
  } catch (error) {
    console.error(
      "coworker: couldn't read the chat secret again; kept the one it had",
      errorText(error),
    );
  }
  secret.readAt = deps.now().getTime();
}

function readSigningSecret(chatValue: string): string {
  let json: unknown;
  try {
    json = JSON.parse(chatValue);
  } catch {
    throw new Error("the coworker's chat secret is not JSON");
  }
  const parsed = EndpointSecretSchema.safeParse(json);
  if (!parsed.success) {
    throw new Error("the coworker's chat secret has no slack.signingSecret");
  }
  return parsed.data.slack.signingSecret;
}

/** The Lambda entry point. */
const sqs = new SQSClient({});
export const handler = createChatHandler({
  ...awsDeps(),
  sendWake: async (queueUrl) => {
    await sqs.send(new SendMessageCommand({ QueueUrl: queueUrl, MessageBody: "wake" }));
  },
  sendExport: async (queueUrl, body) => {
    await sqs.send(new SendMessageCommand({ QueueUrl: queueUrl, MessageBody: body }));
  },
  now: () => new Date(),
});
