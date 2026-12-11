import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { CfnOutput, Duration, RemovalPolicy, Stack, type StackProps } from "aws-cdk-lib";
import { Alarm, ComparisonOperator, TreatMissingData } from "aws-cdk-lib/aws-cloudwatch";
import { SqsEventSource } from "aws-cdk-lib/aws-lambda-event-sources";
import { LogGroup, type RetentionDays } from "aws-cdk-lib/aws-logs";
import { Secret } from "aws-cdk-lib/aws-secretsmanager";
import { Queue, QueueEncryption } from "aws-cdk-lib/aws-sqs";
import type { Construct } from "constructs";
import { lgtmooseFunction } from "./lambda.js";

const REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const WORKER_HANDLER = join(REPO_ROOT, "apps/coworker/src/worker-lambda.ts");

/** How long the worker has for one batch, and so how long a job stays hidden while it runs. */
const WORKER_TIMEOUT = Duration.seconds(30);
/** Attempts before a job moves to the dead-letter queue. */
const MAX_TURN_ATTEMPTS = 3;

export interface CoworkerStackProps extends StackProps {
  logRetention: RetentionDays;
}

/**
 * The coworker (NIC-1490), only with `coworker.enabled`. It takes nothing from another stack and
 * gives nothing to one, so turning it on leaves the reviewer's templates as they were, and a copy
 * left deployed after it's turned off blocks no other stack's update or delete. Its alarm doesn't
 * notify the deployment's alarm topic, which would import it from Meta. For now it holds a turn queue, its dead-letter queue and alarm, the chat
 * credentials secret and a worker that takes no turns.
 */
export class CoworkerStack extends Stack {
  readonly turnQueue: Queue;
  readonly deadLetterQueue: Queue;
  readonly chatSecret: Secret;

  constructor(scope: Construct, id: string, props: CoworkerStackProps) {
    super(scope, id, props);

    this.deadLetterQueue = new Queue(this, "TurnDeadLetterQueue", {
      encryption: QueueEncryption.SQS_MANAGED,
      enforceSSL: true,
      retentionPeriod: Duration.days(14),
    });
    this.turnQueue = new Queue(this, "TurnQueue", {
      encryption: QueueEncryption.SQS_MANAGED,
      enforceSSL: true,
      // AWS's advice for a Lambda event source: six times the function's timeout.
      visibilityTimeout: WORKER_TIMEOUT.plus(Duration.seconds(WORKER_TIMEOUT.toSeconds() * 5)),
      retentionPeriod: Duration.days(4),
      deadLetterQueue: { queue: this.deadLetterQueue, maxReceiveCount: MAX_TURN_ATTEMPTS },
    });
    new Alarm(this, "TurnDeadLetterAlarm", {
      alarmDescription: "Coworker turns failed every attempt and are in the dead-letter queue.",
      metric: this.deadLetterQueue.metricApproximateNumberOfMessagesVisible({
        period: Duration.minutes(5),
      }),
      threshold: 0,
      comparisonOperator: ComparisonOperator.GREATER_THAN_THRESHOLD,
      evaluationPeriods: 1,
      treatMissingData: TreatMissingData.NOT_BREACHING,
    });

    // Created with a random value; the chat app's credentials replace it when one is connected.
    // Nothing reads it yet.
    this.chatSecret = new Secret(this, "ChatSecret", {
      description: "LGTMoose coworker: the chat app's credentials",
    });

    const worker = lgtmooseFunction(this, "TurnWorker", {
      entry: WORKER_HANDLER,
      memorySize: 256,
      timeout: WORKER_TIMEOUT,
      logGroup: new LogGroup(this, "TurnWorkerLogs", {
        retention: props.logRetention,
        removalPolicy: RemovalPolicy.DESTROY,
      }),
    });
    worker.addEventSource(
      new SqsEventSource(this.turnQueue, { batchSize: 1, reportBatchItemFailures: true }),
    );

    new CfnOutput(this, "TurnQueueUrl", { value: this.turnQueue.queueUrl });
  }
}
