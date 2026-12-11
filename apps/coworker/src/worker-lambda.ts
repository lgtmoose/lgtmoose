import type { Context, SQSBatchResponse, SQSEvent } from "aws-lambda";

import { wakeWorker, type WakeDeps } from "./turn/index.js";

/** Builds a wake-up's deps for this invocation; `context` gives its remaining time. */
export type WakeDepsFor = (context: Pick<Context, "getRemainingTimeInMillis">) => WakeDeps;

/**
 * The turn worker's handler (NIC-1419). A message on the turn queue only wakes the worker; the
 * jobs are in Postgres. Each message runs one wake-up (`wakeWorker`). The message is reported
 * failed, so SQS delivers it again later, when the wake-up throws or says to come back (a retry, a
 * lost lease or too little time). After the queue's last attempt it goes to the dead-letter queue.
 */
export function createWorkerHandler(depsFor: WakeDepsFor) {
  return async (event: SQSEvent, context: Context): Promise<SQSBatchResponse> => {
    const failures: SQSBatchResponse["batchItemFailures"] = [];
    for (const record of event.Records) {
      try {
        if ((await wakeWorker(depsFor(context))) === "again") {
          failures.push({ itemIdentifier: record.messageId });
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
 * The deployed handler. It takes no turns yet: nothing sends it a job, and if something does,
 * every message is reported as failed, so SQS retries it and then moves it to the dead-letter
 * queue instead of deleting it. Its alarm there only changes state in CloudWatch.
 * `createWorkerHandler` replaces it once the worker loads its chat, model and tool settings.
 */
export async function handler(event: SQSEvent): Promise<SQSBatchResponse> {
  if (event.Records.length > 0) {
    console.warn(
      `coworker: ${event.Records.length} job(s) received, but this version runs no turns`,
    );
  }
  return {
    batchItemFailures: event.Records.map((record) => ({ itemIdentifier: record.messageId })),
  };
}
