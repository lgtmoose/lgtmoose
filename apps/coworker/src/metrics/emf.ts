/** The CloudWatch namespace of the coworker's own metrics (NIC-1669). */
export const METRICS_NAMESPACE = "LGTMoose/Coworker";

/** The worker's metrics, by name. The coworker stack alarms on them. */
export const METRIC_NAMES = {
  /** Seconds from the chat handler receiving a message to the coworker's reply being posted. */
  replySeconds: "ReplySeconds",
  /** Seconds one turn ran, from the worker starting it to its reply being posted. */
  turnSeconds: "TurnSeconds",
  /** Turns queued and due, read each time the worker looks for turns to start. */
  queuedTurns: "QueuedTurns",
  /** Seconds the longest-waiting due turn has been queued, read with `QueuedTurns`. */
  oldestQueuedSeconds: "OldestQueuedSeconds",
  /** Turns that ended with a failure in place of an answer, one line each (NIC-2513). */
  failedTurns: "FailedTurns",
  /** The highest share of the monthly cap the month's spend first reached, at a spend alert. */
  spendAlertPercent: "SpendAlertPercent",
} as const;

export type MetricUnit = "Seconds" | "Count" | "Percent";

export interface MetricValue {
  readonly value: number;
  readonly unit: MetricUnit;
}

/** Writes metrics; never throws. */
export type MetricSink = (metrics: Readonly<Record<string, MetricValue>>) => void;

/**
 * One log line in CloudWatch's embedded metric format: CloudWatch Logs turns it into metrics in
 * `METRICS_NAMESPACE`, with the dimension `Function` set to the Lambda function's name, so two
 * stacks in one account keep their metrics apart. It needs no permission beyond writing logs.
 */
export function emfLine(
  functionName: string,
  metrics: Readonly<Record<string, MetricValue>>,
  at: number,
): string {
  const values: Record<string, number> = {};
  const definitions: { Name: string; Unit: MetricUnit }[] = [];
  for (const [name, metric] of Object.entries(metrics)) {
    if (!Number.isFinite(metric.value)) continue;
    values[name] = metric.value;
    definitions.push({ Name: name, Unit: metric.unit });
  }
  return JSON.stringify({
    _aws: {
      Timestamp: at,
      CloudWatchMetrics: [
        { Namespace: METRICS_NAMESPACE, Dimensions: [["Function"]], Metrics: definitions },
      ],
    },
    Function: functionName,
    ...values,
  });
}

/**
 * Metrics written to standard output, one embedded-metric line each. Lambda passes a raw write
 * through to CloudWatch Logs as it is; `console.log` would add its own prefix, and CloudWatch
 * wouldn't read the line as metrics. A failed write is logged and dropped: a metric never fails a
 * turn.
 */
export function stdoutMetrics(
  functionName: string,
  write: (line: string) => void = (line) => process.stdout.write(line),
  now: () => number = Date.now,
): MetricSink {
  return (metrics) => {
    try {
      write(`${emfLine(functionName, metrics, now())}\n`);
    } catch (error) {
      console.error("coworker: couldn't write metrics", error);
    }
  };
}
