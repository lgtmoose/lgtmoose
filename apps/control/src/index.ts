import { ECSClient } from "@aws-sdk/client-ecs";
import { PricingClient } from "@aws-sdk/client-pricing";
import { SFNClient } from "@aws-sdk/client-sfn";
import { SQSClient } from "@aws-sdk/client-sqs";
import { printUncaughtErrors, withoutQueryParams } from "@lgtmoose/db/errors";
import { normalizeTenantId } from "@lgtmoose/pipeline";
import { awsControlDeps } from "./aws.js";
import { sqsJobQueue } from "./conversation-aws.js";
import { currentTaskArn, taskStatus, taskTimes } from "./ecs.js";
import { describeStatus, errorName, isDeadToken, sendHeartbeat } from "./sfn.js";
import {
  readBootstrapMaxCost,
  readCommand,
  readControlEnv,
  firstSharedFor,
  readEmbeddingsSettings,
  readReviewSettings,
  readTicketSettings,
} from "./env.js";
import { runCommand } from "./run.js";
import { RUNTIME_READS, batchProviders, chainWith, readRuntimeFile } from "./runtime-settings.js";
import { cachedHourlyUsd, fargatePrices } from "./verify-compute.js";

function readJobTenantId(raw: string | undefined): string | undefined {
  if (!raw?.trim()) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null || !("tenantId" in parsed)) return undefined;
  const value = (parsed as { tenantId?: unknown }).tenantId;
  return typeof value === "string" && value.trim() !== ""
    ? normalizeTenantId(value.trim())
    : undefined;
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
  const envTenant = process.env.LGTMOOSE_TENANT_ID?.trim();
  const tenantId =
    (envTenant ? normalizeTenantId(envTenant) : undefined) ??
    ("job" in command ? readJobTenantId(command.job) : undefined) ??
    readJobTenantId(process.env.LGTMOOSE_JOB);
  if (env.multiTenant === true && tenantId === undefined) {
    throw new Error("Multi-tenant control task requires tenantId.");
  }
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
  const cap = readBootstrapMaxCost(process.env);
  const deps = await awsControlDeps(env, {
    runtimeFile: readRuntimeFile(process.env, RUNTIME_READS.control),
    embeddings: readEmbeddingsSettings(process.env),
    tickets: readTicketSettings(process.env),
    ...(cap === undefined ? {} : { bootstrapMaxCostUsd: cap }),
    ...(process.env.LGTMOOSE_DASHBOARD_ORIGIN_PARAMETER?.trim()
      ? { dashboardOriginParameter: process.env.LGTMOOSE_DASHBOARD_ORIGIN_PARAMETER.trim() }
      : {}),
    firstShared: firstSharedFor(settings.chain),
    ...(tenantId === undefined ? {} : { tenantId }),
  });
  const ecs = new ECSClient({});
  // The Pricing API's endpoint is in us-east-1, whatever the deployment's region.
  const pricing = new PricingClient({
    region: "us-east-1",
    maxAttempts: 2,
    requestHandler: { connectionTimeout: 5_000, requestTimeout: 10_000 },
  });
  const region = process.env.AWS_REGION?.trim() || process.env.AWS_DEFAULT_REGION?.trim();
  // Set only for a verify run's finish steps, which ask for the PR's decision again (NIC-1396), and
  // for the post step with `verify.allowAfterReview` (NIC-1987), which asks for a verify run.
  const jobQueueUrl = process.env.JOB_QUEUE_URL?.trim();
  const jobQueue = jobQueueUrl ? sqsJobQueue(new SQSClient({}), jobQueueUrl) : undefined;
  try {
    await runCommand(
      {
        ...deps,
        executionStatus: (arn) => describeStatus(sfn, arn),
        heartbeat: (token) => sendHeartbeat(sfn, token),
        taskArn: () => currentTaskArn(process.env),
        taskStatus: (arn) => taskStatus(ecs, arn),
        ...(jobQueue === undefined
          ? {}
          : { reviewQueue: jobQueue, verifyAfterReviewQueue: jobQueue }),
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
      {
        ...settings,
        shadow: deps.runtime.shadow,
        maxReplyJudgements: deps.runtime.maxReplyJudgements,
        maxExplanations: deps.runtime.maxExplanations,
        providers: batchProviders(deps.runtime.providers),
        batchStaggerSeconds: deps.runtime.batchStaggerSeconds,
        ...(settings.chain === undefined ? {} : { chain: chainWith(settings.chain, deps.runtime) }),
      },
      tenantId,
    );
  } finally {
    await deps.close();
  }
}

// Exit once the step is done: an attempt that gave up (see StepAbandoned) may still have work
// in flight, such as a clone, that must not carry on.
printUncaughtErrors();
main()
  .catch((error: unknown) => {
    process.stderr.write(
      `${withoutQueryParams(error instanceof Error ? error.message : String(error))}\n`,
    );
    process.exitCode = 1;
  })
  .finally(() => process.exit());
