import type { SQSBatchResponse, SQSEvent } from "aws-lambda";

/**
 * The coworker's turn worker (NIC-1490). It takes no turns yet: nothing sends it a job, and if
 * something does, every message is reported as failed, so SQS retries it and then moves it to the
 * dead-letter queue instead of deleting it. Its alarm there only changes state in CloudWatch.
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
