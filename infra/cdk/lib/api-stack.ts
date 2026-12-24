import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { CfnOutput, Duration, RemovalPolicy, Stack, type StackProps } from "aws-cdk-lib";
import { HttpApi, HttpMethod, HttpStage, type IHttpApi } from "aws-cdk-lib/aws-apigatewayv2";
import { HttpLambdaIntegration } from "aws-cdk-lib/aws-apigatewayv2-integrations";
import { Alarm, ComparisonOperator, TreatMissingData } from "aws-cdk-lib/aws-cloudwatch";
import type { Function as LambdaFunction } from "aws-cdk-lib/aws-lambda";
import { LogGroup, RetentionDays } from "aws-cdk-lib/aws-logs";
import { Secret } from "aws-cdk-lib/aws-secretsmanager";
import { Queue, QueueEncryption } from "aws-cdk-lib/aws-sqs";
import type { Construct } from "constructs";
import { SECRET_NAMES, STACK_OUTPUTS } from "@lgtmoose/config";
import { ROUTES } from "@lgtmoose/gateway/paths";
import { lgtmooseFunction, type LambdaEntry } from "./lambda.js";
import { secretId } from "./secret-ref.js";

const REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const GATEWAY_HANDLER = join(REPO_ROOT, "apps/gateway/src/lambda.ts");

/** A job is retried this many times before it goes to the dead-letter queue. */
export const MAX_JOB_ATTEMPTS = 5;
/** Longest a consumer may hold a job before SQS makes it visible again. */
export const JOB_VISIBILITY_TIMEOUT = Duration.minutes(5);

/** `AUTO_REVIEW_BOTS` for the gateway and the reconciler, only when bots are listed. */
export function autoReviewBotsEnv(bots: readonly string[] = []): Record<string, string> {
  return bots.length === 0 ? {} : { AUTO_REVIEW_BOTS: bots.join(",") };
}

export interface ApiStackProps extends StackProps {
  /** Reported by the gateway's health route. */
  version: string;
  /**
   * GitHub orgs or users whose repositories the gateway accepts webhooks for (the deploy
   * config's `allowedOrgs`). Deliveries for any other owner are ignored. May be empty when
   * `multiTenant` is true.
   */
  allowedOrgs: readonly string[];
  /**
   * Multi-tenant Cloud mode: allows empty `allowedOrgs` and enables `MULTI_TENANT=true` on the
   * gateway so new Cloud installations can onboard without a static org allowlist.
   */
  multiTenant?: boolean;
  /** The deploy config's `autoReviewBots`: bots whose PRs start reviews. None when left out. */
  autoReviewBots?: readonly string[];
  /** Override the gateway Lambda handler entry or prebuilt `Code` asset. */
  gatewayHandler?: LambdaEntry;
  /** Steady-state requests per second the API accepts before returning 429. */
  rateLimit?: number;
  /** Requests the API accepts in a burst above the rate limit. */
  burstLimit?: number;
  /** CloudWatch Logs retention for the gateway log group (`RetentionDays.ONE_MONTH` by default). */
  logRetention?: RetentionDays;
}

/**
 * The internet-facing entry point: an HTTP API in front of the gateway Lambda, and the FIFO job
 * queue the gateway writes to.
 *
 * The queue's message group is `owner/repo#pr` (set by the gateway), so jobs for one PR
 * are handled in order while different PRs run in parallel. The gateway runs outside the VPC: it
 * needs only SQS and its one secret, and it can't reach the database or the sandbox.
 */
export class ApiStack extends Stack {
  readonly api: IHttpApi;
  readonly jobQueue: Queue;
  readonly deadLetterQueue: Queue;
  readonly gatewayFunction: LambdaFunction;
  /** Multi-tenant Cloud gateway API availability alarm (`NIC-1072`), empty in self-hosted mode. */
  readonly apiAlarms: readonly Alarm[];

  constructor(scope: Construct, id: string, props: ApiStackProps) {
    super(scope, id, props);
    const multiTenant = props.multiTenant === true;
    // Self-hosted deployments refuse to start without at least one allowed org; fail at synth.
    if (!multiTenant && props.allowedOrgs.length === 0) {
      throw new Error("ApiStack needs at least one allowed org");
    }

    this.deadLetterQueue = new Queue(this, "JobDeadLetterQueue", {
      fifo: true,
      encryption: QueueEncryption.SQS_MANAGED,
      enforceSSL: true,
      retentionPeriod: Duration.days(14),
    });
    this.jobQueue = new Queue(this, "JobQueue", {
      fifo: true,
      // The gateway sets the deduplication ID to GitHub's delivery ID.
      contentBasedDeduplication: false,
      encryption: QueueEncryption.SQS_MANAGED,
      enforceSSL: true,
      visibilityTimeout: JOB_VISIBILITY_TIMEOUT,
      retentionPeriod: Duration.days(4),
      deadLetterQueue: { queue: this.deadLetterQueue, maxReceiveCount: MAX_JOB_ATTEMPTS },
    });
    new Alarm(this, "DeadLetterAlarm", {
      alarmDescription:
        "LGTMoose jobs failed every attempt and are waiting in the dead-letter queue.",
      metric: this.deadLetterQueue.metricApproximateNumberOfMessagesVisible({
        period: Duration.minutes(5),
      }),
      threshold: 0,
      comparisonOperator: ComparisonOperator.GREATER_THAN_THRESHOLD,
      evaluationPeriods: 1,
      treatMissingData: TreatMissingData.NOT_BREACHING,
    });

    const webhookSecret = Secret.fromSecretNameV2(
      this,
      "GithubWebhookSecret",
      SECRET_NAMES.githubWebhook,
    );

    this.gatewayFunction = lgtmooseFunction(this, "GatewayFunction", {
      entry: props.gatewayHandler ?? GATEWAY_HANDLER,
      memorySize: 256,
      // API Gateway gives up after 30s; GitHub after 10s. The gateway only verifies and enqueues.
      timeout: Duration.seconds(10),
      environment: {
        LGTMOOSE_VERSION: props.version,
        JOB_QUEUE_URL: this.jobQueue.queueUrl,
        GITHUB_WEBHOOK_SECRET_ID: secretId(webhookSecret),
        // Org names can't contain commas (the config schema allows letters, digits and hyphens).
        ALLOWED_ORGS: props.allowedOrgs.join(","),
        ...autoReviewBotsEnv(props.autoReviewBots),
        ...(multiTenant ? { MULTI_TENANT: "true" } : {}),
      },
      logGroup: new LogGroup(this, "GatewayLogs", {
        retention: props.logRetention ?? RetentionDays.ONE_MONTH,
        removalPolicy: RemovalPolicy.DESTROY,
      }),
    });
    // Least privilege: send jobs and read the webhook secret. Nothing else, not even the App key.
    this.jobQueue.grantSendMessages(this.gatewayFunction);
    webhookSecret.grantRead(this.gatewayFunction);

    this.apiAlarms = multiTenant
      ? [
          new Alarm(this, "GatewayApiAvailabilityAlarm", {
            alarmDescription:
              "Multi-tenant Cloud webhook gateway Lambda invocation errors exceeded the 5-minute availability threshold.",
            metric: this.gatewayFunction.metricErrors({
              period: Duration.minutes(5),
              statistic: "Sum",
            }),
            threshold: 5,
            comparisonOperator: ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
            evaluationPeriods: 1,
            treatMissingData: TreatMissingData.NOT_BREACHING,
          }),
        ]
      : [];

    // No CORS: GitHub and the CLI don't need it. The dashboard (NIC-840) adds it, limited to the
    // dashboard's own origin, when it starts calling the API from the browser.
    const api = new HttpApi(this, "Api", {
      description: "LGTMoose webhooks and REST API",
      createDefaultStage: false,
    });
    new HttpStage(this, "DefaultStage", {
      httpApi: api,
      stageName: "$default",
      autoDeploy: true,
      throttle: { rateLimit: props.rateLimit ?? 50, burstLimit: props.burstLimit ?? 100 },
    });
    const integration = new HttpLambdaIntegration("GatewayIntegration", this.gatewayFunction);
    api.addRoutes({ path: ROUTES.health, methods: [HttpMethod.GET], integration });
    api.addRoutes({ path: ROUTES.githubWebhook, methods: [HttpMethod.POST], integration });
    this.api = api;

    new CfnOutput(this, "ApiUrl", { value: api.apiEndpoint });
    new CfnOutput(this, STACK_OUTPUTS.api.githubWebhookUrl, {
      value: `${api.apiEndpoint}${ROUTES.githubWebhook}`,
      description: "`lgtmoose deploy` points the GitHub App's webhook here.",
    });
    new CfnOutput(this, "JobQueueUrl", { value: this.jobQueue.queueUrl });
  }
}
