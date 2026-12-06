import {
  DescribeExecutionCommand,
  SendTaskHeartbeatCommand,
  type SFNClient,
} from "@aws-sdk/client-sfn";

/** An AWS SDK error's name (`ExecutionDoesNotExist`, `TaskTimedOut`…), if it is an error. */
export function errorName(error: unknown): string | undefined {
  return error instanceof Error ? error.name : undefined;
}

/**
 * What Step Functions answers a task token that no longer counts: its task timed out (and may
 * be running again as a retry), or its execution ended or was stopped.
 */
const DEAD_TOKEN_ERRORS = new Set(["TaskTimedOut", "TaskDoesNotExist", "InvalidToken"]);

export function isDeadToken(error: unknown): boolean {
  return DEAD_TOKEN_ERRORS.has(errorName(error) ?? "");
}

/** The status of an execution by ARN, or undefined when there's no such execution. */
export async function describeStatus(
  client: Pick<SFNClient, "send">,
  executionArn: string,
): Promise<string | undefined> {
  try {
    const reply = await client.send(new DescribeExecutionCommand({ executionArn }));
    return reply.status;
  } catch (error) {
    if (errorName(error) === "ExecutionDoesNotExist") return undefined;
    throw error;
  }
}

/**
 * The `deliveryId` in an execution's input, or undefined when there's no such execution or its
 * input has none (or isn't JSON).
 */
export async function describeDelivery(
  client: Pick<SFNClient, "send">,
  executionArn: string,
): Promise<string | undefined> {
  let input: string | undefined;
  try {
    input = (await client.send(new DescribeExecutionCommand({ executionArn }))).input;
  } catch (error) {
    if (errorName(error) === "ExecutionDoesNotExist") return undefined;
    throw error;
  }
  if (input === undefined) return undefined;
  try {
    return deliveryIn(JSON.parse(input) as unknown);
  } catch {
    // Not JSON: no delivery to compare.
    return undefined;
  }
}

/** The `deliveryId` of an execution's input, when it's an object with a string one. */
function deliveryIn(input: unknown): string | undefined {
  if (typeof input !== "object" || input === null || !("deliveryId" in input)) return undefined;
  return typeof input.deliveryId === "string" ? input.deliveryId : undefined;
}

/** Tells Step Functions the task behind `taskToken` is still working. */
export async function sendHeartbeat(
  client: Pick<SFNClient, "send">,
  taskToken: string,
): Promise<void> {
  await client.send(new SendTaskHeartbeatCommand({ taskToken }));
}
