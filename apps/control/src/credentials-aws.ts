import {
  DescribeSecretCommand,
  GetSecretValueCommand,
  ListSecretVersionIdsCommand,
  PutSecretValueCommand,
  type SecretsManagerClient,
} from "@aws-sdk/client-secrets-manager";
import { DescribeExecutionCommand, type SFNClient } from "@aws-sdk/client-sfn";
import {
  brokerCredentialsSchema,
  type BrokerCredential,
  type CredentialSecrets,
} from "./credentials.js";
import { errorName } from "./sfn.js";

/** The CloudWatch namespace of LGTMoose's own metrics. */
export const METRIC_NAMESPACE = "LGTMoose";
/** 1 while a provider's credential has a problem, 0 when a check finds none. */
export const CREDENTIAL_PROBLEM_METRIC = "CredentialProblem";

/** Provider credentials in Secrets Manager. Only `read` and `write` see a value. */
export function secretsManagerCredentials(client: SecretsManagerClient): CredentialSecrets {
  return {
    async describe(secretId) {
      let secret;
      try {
        secret = await client.send(new DescribeSecretCommand({ SecretId: secretId }));
      } catch (error) {
        if (errorName(error) === "ResourceNotFoundException") {
          return {
            exists: false,
            deleting: false,
            currentVersion: undefined,
            currentSince: undefined,
          };
        }
        throw error;
      }
      const currentVersion = Object.entries(secret.VersionIdsToStages ?? {}).find(([, stages]) =>
        stages.includes("AWSCURRENT"),
      )?.[0];
      let currentSince: Date | undefined;
      if (currentVersion !== undefined) {
        const versions = await client.send(
          new ListSecretVersionIdsCommand({ SecretId: secretId, IncludeDeprecated: false }),
        );
        currentSince = versions.Versions?.find((v) => v.VersionId === currentVersion)?.CreatedDate;
      }
      return {
        exists: true,
        deleting: secret.DeletedDate !== undefined,
        currentVersion,
        currentSince,
      };
    },
    async read(secretId) {
      const { SecretString } = await client.send(new GetSecretValueCommand({ SecretId: secretId }));
      if (SecretString === undefined) throw new Error(`Secret ${secretId} has no string value.`);
      return SecretString;
    },
    async write(secretId, value, requestToken) {
      const reply = await client.send(
        new PutSecretValueCommand({
          SecretId: secretId,
          SecretString: value,
          ClientRequestToken: requestToken,
        }),
      );
      if (reply.VersionId === undefined) throw new Error(`Secret ${secretId} got no version.`);
      return reply.VersionId;
    },
  };
}

/** Whether an execution is still running. One that doesn't exist (or isn't readable) isn't. */
export function executionRunning(client: SFNClient): (executionArn: string) => Promise<boolean> {
  return async (executionArn) => {
    try {
      const reply = await client.send(new DescribeExecutionCommand({ executionArn }));
      return reply.status === "RUNNING";
    } catch (error) {
      const name = errorName(error);
      if (name === "ExecutionDoesNotExist" || name === "InvalidArn") return false;
      throw error;
    }
  };
}

/** One JSON log line. Lines are the broker's audit log: they never hold a credential. */
export function logLine(message: string, fields: Record<string, unknown> = {}): void {
  process.stdout.write(`${JSON.stringify({ message, ...fields })}\n`);
}

/**
 * Reports `CredentialProblem` for a provider as a CloudWatch embedded metric: a log line that
 * CloudWatch turns into the metric, so the Lambda needs no PutMetricData permission.
 */
export function reportProblem(providerId: string, value: 0 | 1, reason?: string): void {
  logLine(value === 1 ? "credential problem" : "credential ok", {
    _aws: {
      Timestamp: Date.now(),
      CloudWatchMetrics: [
        {
          Namespace: METRIC_NAMESPACE,
          Dimensions: [["Provider"]],
          Metrics: [{ Name: CREDENTIAL_PROBLEM_METRIC, Unit: "Count" }],
        },
      ],
    },
    Provider: providerId,
    [CREDENTIAL_PROBLEM_METRIC]: value,
    ...(reason === undefined ? {} : { reason }),
  });
}

/**
 * 1 when one person's own Claude token (NIC-1230) has a problem: refused for auth, not a Claude
 * token, or stored long enough ago to expire soon. Per person (`Person`, their GitHub user ID),
 * and never a provider's `CredentialProblem`, so it doesn't fire a provider's alarm.
 */
export const PERSON_CREDENTIAL_PROBLEM_METRIC = "PersonalCredentialProblem";

/** Reports a problem with one person's token, as an embedded metric and an audit line. */
export function reportPersonProblem(userId: number, reason: string): void {
  logLine("personal credential problem", {
    audit: true,
    _aws: {
      Timestamp: Date.now(),
      CloudWatchMetrics: [
        {
          Namespace: METRIC_NAMESPACE,
          Dimensions: [["Person"]],
          Metrics: [{ Name: PERSON_CREDENTIAL_PROBLEM_METRIC, Unit: "Count" }],
        },
      ],
    },
    Person: String(userId),
    userId,
    [PERSON_CREDENTIAL_PROBLEM_METRIC]: 1,
    reason,
  });
}

/**
 * The broker's personal-token settings, from `LGTMOOSE_PERSONAL_LIMIT` (set by the stack when
 * `personalCredentials.claude` is on): how many tasks one person's token may run at once.
 * Undefined when it isn't set: personal tokens are off.
 */
export function personalLimitFromEnv(
  env: Readonly<Record<string, string | undefined>>,
): number | undefined {
  const raw = env.LGTMOOSE_PERSONAL_LIMIT?.trim();
  if (raw === undefined || raw === "") return undefined;
  const limit = Number(raw);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 4) {
    throw new Error("LGTMOOSE_PERSONAL_LIMIT must be a whole number from 1 to 4.");
  }
  return limit;
}

/** 1 while one of a provider's pinned models can't be called, 0 when a check finds all can. */
export const MODEL_UNAVAILABLE_METRIC = "ModelUnavailable";

/** Reports `ModelUnavailable` for a provider, as `reportProblem` does `CredentialProblem`. */
export function reportModel(providerId: string, value: 0 | 1, problems?: string[]): void {
  logLine(value === 1 ? "model unavailable" : "models ok", {
    _aws: {
      Timestamp: Date.now(),
      CloudWatchMetrics: [
        {
          Namespace: METRIC_NAMESPACE,
          Dimensions: [["Provider"]],
          Metrics: [{ Name: MODEL_UNAVAILABLE_METRIC, Unit: "Count" }],
        },
      ],
    },
    Provider: providerId,
    [MODEL_UNAVAILABLE_METRIC]: value,
    ...(problems === undefined ? {} : { problems }),
  });
}

/** The credentials the broker Lambdas manage, from `LGTMOOSE_CREDENTIALS` (set by the stack). */
export function credentialsFromEnv(
  env: Readonly<Record<string, string | undefined>>,
): Record<string, BrokerCredential> {
  const raw = env.LGTMOOSE_CREDENTIALS;
  if (raw === undefined || raw.trim() === "") throw new Error("LGTMOOSE_CREDENTIALS is not set.");
  return brokerCredentialsSchema.parse(JSON.parse(raw));
}
