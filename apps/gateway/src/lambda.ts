import { SecretsManagerClient } from "@aws-sdk/client-secrets-manager";
import { SQSClient } from "@aws-sdk/client-sqs";
import { configure } from "@codegenie/serverless-express";
import { isCloudModeEnv } from "@lgtmoose/config";
import { logLineOf } from "@lgtmoose/db/errors";
import type { APIGatewayProxyHandlerV2 } from "aws-lambda";
import { createCloudAbuseGuard, readCloudAbuseGuardConfig } from "./abuse-guard.js";
import { secretsManagerWebhookSecret, sqsJobQueue } from "./adapters/aws.js";
import { createApp } from "./app.js";
import { parseAllowedOrgs, parseList, requiredEnv } from "./env.js";

/**
 * Lambda entry point behind the API Gateway HTTP API (payload format 2.0). The only
 * Lambda-specific code: everything else is a normal Express app.
 *
 * Environment (set by the Api stack): JOB_QUEUE_URL, GITHUB_WEBHOOK_SECRET_ID (the secret's
 * name), ALLOWED_ORGS (comma-separated) and LGTMOOSE_VERSION. A missing value fails the cold
 * start, which shows up as failed deliveries in GitHub rather than webhooks quietly ignored.
 * AUTO_REVIEW_BOTS (comma-separated) is set only when the deploy config lists some.
 */
const cloudInstallations = isCloudModeEnv(process.env);
const abuseGuard = cloudInstallations
  ? createCloudAbuseGuard(readCloudAbuseGuardConfig(process.env))
  : undefined;

const app = createApp(
  // API Gateway is the one proxy in front of the Lambda.
  { version: process.env.LGTMOOSE_VERSION ?? "unknown", trustProxyHops: 1 },
  {
    // Both SDK clients come from the Lambda runtime (they're external in the bundle) and pick up
    // the region and credentials from the function's environment.
    secrets: secretsManagerWebhookSecret({
      client: new SecretsManagerClient({}),
      secretId: requiredEnv("GITHUB_WEBHOOK_SECRET_ID"),
    }),
    queue: sqsJobQueue({ client: new SQSClient({}), queueUrl: requiredEnv("JOB_QUEUE_URL") }),
    allowedOrgs: parseAllowedOrgs(process.env.ALLOWED_ORGS, { allowEmpty: cloudInstallations }),
    autoReviewBots: parseList(process.env.AUTO_REVIEW_BOTS),
    ...(cloudInstallations ? { cloudInstallations: true } : {}),
    ...(abuseGuard === undefined ? {} : { abuseGuard }),
    log: (message, fields) => {
      process.stdout.write(logLineOf(message, fields));
    },
  },
);

export const handler: APIGatewayProxyHandlerV2 = configure({ app });
