import { ChangeMessageVisibilityCommand, SendMessageCommand, SQSClient } from "@aws-sdk/client-sqs";
import type { Context, SQSBatchResponse, SQSEvent } from "aws-lambda";
import type pg from "pg";

import {
  awsDeps,
  errorText,
  openDatabase,
  readRequiredSecret,
  type DeployedDeps,
} from "./deployed.js";
import { stdoutMetrics } from "./metrics/index.js";
import { wakeWorker, type WakeDeps } from "./turn/index.js";
import { composeWorker, readWorkerSettings, type WorkerSettings } from "./worker/index.js";

/** Builds a wake-up's deps for this invocation; `context` gives its remaining time. */
export type WakeDepsFor = (context: Pick<Context, "getRemainingTimeInMillis">) => WakeDeps;

/**
 * The turn worker's handler (NIC-1419). A message on the turn queue only wakes the worker; the
 * jobs are in Postgres. Each message runs one wake-up (`wakeWorker`). The message is reported
 * failed, so SQS delivers it again later, when the wake-up throws or says to come back (a retry, a
 * lost lease, or too little time when no fresh wake-up was sent). After the queue's last attempt it
 * goes to the dead-letter queue.
 *
 * When all that is left is to retry turns whose first try failed, `comeBackSoon` asks SQS to
 * deliver the message again within seconds (NIC-2183), on the message's first delivery only. A
 * later try never asks for this, so a turn's last try can outlast a short Slack outage, unless
 * another message wakes a worker sooner. The message
 * still counts each delivery toward the dead-letter queue. When that request fails, the message
 * comes back after the usual wait.
 */
export function createWorkerHandler(
  depsFor: WakeDepsFor,
  comeBackSoon: (receiptHandle: string) => Promise<void> = async () => undefined,
) {
  return async (event: SQSEvent, context: Context): Promise<SQSBatchResponse> => {
    const failures: SQSBatchResponse["batchItemFailures"] = [];
    for (const record of event.Records) {
      try {
        const result = await wakeWorker(depsFor(context));
        if (result === "done") continue;
        failures.push({ itemIdentifier: record.messageId });
        if (result === "retry" && record.attributes.ApproximateReceiveCount === "1") {
          await comeBackSoon(record.receiptHandle).catch((error: unknown) => {
            console.error("coworker: couldn't bring a retry's message back sooner", error);
          });
        }
      } catch (error) {
        console.error("coworker: a wake-up failed", error);
        failures.push({ itemIdentifier: record.messageId });
      }
    }
    return { batchItemFailures: failures };
  };
}

/**
 * Time kept back beside a turn's time cap, to post its reply, send a person's privacy notice after
 * its first posted outcome for them (NIC-1697), and tell the queue how it ended. It also holds the
 * poster's waits for Slack's rate limit, 15 seconds before the cap starts and 15 after it ends
 * (`RATE_LIMIT_WAIT_MS`, NIC-2061). Not covered: Slack slow enough on all three to use it up, so the turn isn't marked finished and runs again.
 */
export const FINISH_MS = 45_000;

/** What the deployed worker loads once per Lambda container. */
export interface WorkerRuntime {
  readonly pool: pg.Pool;
  readonly settings: WorkerSettings;
  /** The function's name, the `Function` dimension of its metrics (NIC-1669). */
  readonly functionName: string;
  /** The turn queue, where a worker short of time sends a fresh wake-up (NIC-1676). */
  readonly queueUrl: string;
}

/** What the deployed worker needs beyond the shared deps. */
export interface WorkerDeployedDeps extends DeployedDeps {
  /** Sends one message to the turn queue at `queueUrl`, which wakes a worker. */
  sendWake(queueUrl: string): Promise<void>;
  /** Makes a received message visible again on the queue at `queueUrl` after `seconds`. */
  showAgain(queueUrl: string, receiptHandle: string, seconds: number): Promise<void>;
}

/**
 * The deployed worker (NIC-1419, NIC-1423). On its first message, a container reads the database
 * secret and the chat secret, opens a pool and reads its settings (`readWorkerSettings`, from the
 * deploy config in `COWORKER_CONFIG`). Each wake-up then builds its turn afresh (`composeWorker`),
 * so the Slack users cache lasts one wake-up (NIC-1627). If loading fails, every message in the
 * batch is reported failed and the next message tries again; the error never quotes a secret.
 *
 * A changed chat secret is read by new containers only.
 */
export function createDeployedHandler(deps: WorkerDeployedDeps) {
  let runtime: Promise<WorkerRuntime> | undefined;
  return async (event: SQSEvent, context: Context): Promise<SQSBatchResponse> => {
    runtime ??= loadRuntime(deps);
    let loaded: WorkerRuntime;
    try {
      loaded = await runtime;
    } catch (error) {
      runtime = undefined;
      console.error("coworker: the worker couldn't load its settings", errorText(error));
      return {
        batchItemFailures: event.Records.map((record) => ({ itemIdentifier: record.messageId })),
      };
    }
    const handle = createWorkerHandler(
      (invocation) => deployedWakeDeps(loaded, deps, invocation),
      (receiptHandle) =>
        deps.showAgain(loaded.queueUrl, receiptHandle, retryDueSeconds(loaded.settings.queue)),
    );
    return handle(event, context);
  };
}

/**
 * When any retry is sure to be due: the queue's longest backoff, before a turn's last attempt, and
 * a second more. A message back sooner could find the retry not due yet, and be deleted.
 */
export function retryDueSeconds(queue: WorkerSettings["queue"]): number {
  return queue.retryAfterSeconds * 2 ** Math.max(queue.maxAttempts - 2, 0) + 1;
}

/** One invocation's wake-up deps for the deployed worker, from what its container loaded. */
export function deployedWakeDeps(
  loaded: WorkerRuntime,
  deps: Pick<WorkerDeployedDeps, "sendWake">,
  invocation: Pick<Context, "getRemainingTimeInMillis">,
): WakeDeps {
  const composed = composeWorker(loaded.pool, loaded.settings, {
    metrics: stdoutMetrics(loaded.functionName),
  });
  const remainingMs = () => invocation.getRemainingTimeInMillis();
  return {
    ...composed,
    remainingMs,
    // Approved writes run once the turn queue starts nothing more, outside it (NIC-1899); a worker
    // that runs out of time with writes still waiting wakes another (NIC-1907).
    actions: async () => {
      await composed.approvedActions(remainingMs, () => deps.sendWake(loaded.queueUrl));
    },
    minRemainingMs: loaded.settings.caps.maxMs + FINISH_MS,
    wakeAgain: () => deps.sendWake(loaded.queueUrl),
  };
}

async function loadRuntime(deps: DeployedDeps): Promise<WorkerRuntime> {
  const env = deps.env;
  const databaseArn = env.COWORKER_DATABASE_SECRET_ARN;
  const database = env.COWORKER_DATABASE_NAME;
  const chatArn = env.COWORKER_CHAT_SECRET_ARN;
  const config = env.COWORKER_CONFIG;
  const region = env.AWS_REGION;
  const queueUrl = env.COWORKER_TURN_QUEUE_URL;
  if (!databaseArn || !database || !chatArn || !config || !region || !queueUrl) {
    throw new Error(
      "COWORKER_DATABASE_SECRET_ARN, COWORKER_DATABASE_NAME, COWORKER_CHAT_SECRET_ARN, COWORKER_CONFIG, COWORKER_TURN_QUEUE_URL and AWS_REGION must be set",
    );
  }
  // The grant key secret seals people's sign-ins to custom sources (NIC-1871). A stack from before
  // it has none; then a config with custom sources is refused (`readWorkerSettings`).
  const grantArn = env.COWORKER_GRANT_KEY_SECRET_ARN;
  const [databaseValue, chatValue, grantValue] = await Promise.all([
    readRequiredSecret(deps, databaseArn, "database secret"),
    readRequiredSecret(deps, chatArn, "chat secret"),
    grantArn ? readRequiredSecret(deps, grantArn, "grant key secret") : undefined,
  ]);
  const settings = readWorkerSettings(config, chatValue, region, grantValue);
  return {
    pool: openDatabase(deps, databaseValue, database),
    settings,
    functionName: env.AWS_LAMBDA_FUNCTION_NAME ?? "TurnWorker",
    queueUrl,
  };
}

/** The Lambda entry point. */
const sqs = new SQSClient({});
export const handler = createDeployedHandler({
  ...awsDeps(),
  sendWake: async (queueUrl) => {
    await sqs.send(new SendMessageCommand({ QueueUrl: queueUrl, MessageBody: "wake" }));
  },
  showAgain: async (queueUrl, receiptHandle, seconds) => {
    await sqs.send(
      new ChangeMessageVisibilityCommand({
        QueueUrl: queueUrl,
        ReceiptHandle: receiptHandle,
        VisibilityTimeout: seconds,
      }),
    );
  },
});
