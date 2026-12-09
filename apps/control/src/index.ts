import { ECSClient } from "@aws-sdk/client-ecs";
import { PricingClient } from "@aws-sdk/client-pricing";
import { SFNClient } from "@aws-sdk/client-sfn";
import { awsControlDeps } from "./aws.js";
import { currentTaskArn, taskStatus, taskTimes } from "./ecs.js";
import { describeStatus, errorName, isDeadToken, sendHeartbeat } from "./sfn.js";
import {
  readBootstrapMaxCost,
  readCommand,
  readCommandAliases,
  readControlEnv,
  firstSharedFor,
  readEmbeddingsSettings,
  readMaxPendingLearnings,
  readRepeatThreshold,
  readReviewSettings,
  readTicketSettings,
} from "./env.js";
import { runCommand } from "./run.js";
import { readBudgets } from "./spend.js";
import { cachedHourlyUsd, fargatePrices } from "./verify-compute.js";

/**
 * `learnings.maxPendingPerAuthor`, `learnings.repeatThreshold` and
 * `learnings.bootstrapMaxCostUsd`, as the Workflow stack sets them; unset, the defaults.
 */
function maxPending(): {
  maxPendingLearnings?: number;
  repeatThreshold?: number;
  bootstrapMaxCostUsd?: number;
} {
  const limit = readMaxPendingLearnings(process.env);
  const threshold = readRepeatThreshold(process.env);
  const cap = readBootstrapMaxCost(process.env);
  return {
    ...(limit === undefined ? {} : { maxPendingLearnings: limit }),
    ...(threshold === undefined ? {} : { repeatThreshold: threshold }),
    ...(cap === undefined ? {} : { bootstrapMaxCostUsd: cap }),
  };
}

/**
 * Entry point of the control task. The review state machine starts it once per step, with
 * `LGTMOOSE_COMMAND` (prepare, post or fail) and the step's inputs as container overrides.
 * Errors are printed as messages only; no step puts a credential in one.
 */
async function main(): Promise<void> {
  const env = readControlEnv(process.env);
  if ("missing" in env) {
    throw new Error(`Missing environment variables: ${env.missing.join(", ")}`);
  }
  const command = readCommand(process.env);
  const settings = readReviewSettings(process.env);
  const sfn = new SFNClient({});
  // The heartbeat clock started when the step scheduled the task: beat before the slow setup
  // (secrets, the database) so a cold start doesn't use it up. The step beats on from there.
  // A dead token means this attempt no longer counts (a retry has the step, or the execution
  // was stopped) and nothing has been done yet: stop now rather than race the retry.
  if ("taskToken" in command) {
    try {
      await sendHeartbeat(sfn, command.taskToken);
    } catch (error) {
      if (isDeadToken(error)) {
        process.stdout.write(
          `${JSON.stringify({ message: "task token dead at start; exiting" })}\n`,
        );
        return;
      }
      process.stderr.write(`early heartbeat failed: ${errorName(error) ?? "unknown"}\n`);
    }
  }
  const deps = await awsControlDeps(env, {
    shadow: settings.shadow,
    embeddings: readEmbeddingsSettings(process.env),
    tickets: readTicketSettings(process.env),
    budgets: readBudgets(process.env),
    commandAliases: readCommandAliases(process.env),
    ...(process.env.LGTMOOSE_DASHBOARD_ORIGIN_PARAMETER?.trim()
      ? { dashboardOriginParameter: process.env.LGTMOOSE_DASHBOARD_ORIGIN_PARAMETER.trim() }
      : {}),
    firstShared: firstSharedFor(settings.chain),
    ...maxPending(),
  });
  const ecs = new ECSClient({});
  // The Pricing API's endpoint is in us-east-1, whatever the deployment's region.
  const pricing = new PricingClient({
    region: "us-east-1",
    maxAttempts: 2,
    requestHandler: { connectionTimeout: 5_000, requestTimeout: 10_000 },
  });
  const region = process.env.AWS_REGION?.trim() || process.env.AWS_DEFAULT_REGION?.trim();
  try {
    await runCommand(
      {
        ...deps,
        executionStatus: (arn) => describeStatus(sfn, arn),
        heartbeat: (token) => sendHeartbeat(sfn, token),
        taskArn: () => currentTaskArn(process.env),
        taskStatus: (arn) => taskStatus(ecs, arn),
        verifyCompute: {
          hourlyUsd: cachedHourlyUsd(
            async () => {
              if (!region) throw new Error("The task has no AWS_REGION.");
              return fargatePrices(pricing, region);
            },
            (message, fields) => deps.log(message, fields),
          ),
          taskTimes: (arn) => taskTimes(ecs, arn),
        },
      },
      command,
      settings,
    );
  } finally {
    await deps.close();
  }
}

// Exit once the step is done: an attempt that gave up (see StepAbandoned) may still have work
// in flight, such as a clone, that must not carry on.
main()
  .catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  })
  .finally(() => process.exit());
