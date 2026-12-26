import { BedrockClient, ListInferenceProfilesCommand } from "@aws-sdk/client-bedrock";
import { KMSClient } from "@aws-sdk/client-kms";
import { GetObjectCommand, NoSuchKey, S3Client } from "@aws-sdk/client-s3";
import { GetSecretValueCommand, SecretsManagerClient } from "@aws-sdk/client-secrets-manager";
import { GetParameterCommand, SSMClient } from "@aws-sdk/client-ssm";
import { SQSClient } from "@aws-sdk/client-sqs";
import { STSClient } from "@aws-sdk/client-sts";
import {
  FEEDBACK_REPORT_KEY,
  PERSONAL_PROVIDERS_ENV,
  VERIFY_RUNS_ENV,
  isCloudModeEnv,
  readChainConfig,
  readVerifyRunsEnv,
} from "@lgtmoose/config";
import {
  DEFAULT_TENANT_ID,
  getActiveTenantTicketCredential,
  getTenantMemberDashboardRole,
  listActiveInstallationTenants,
  postgresSettings,
  postgresVerifyEnvironmentEvents,
  upsertTenantMemberOnLogin,
} from "@lgtmoose/db";
import { onDroppedConnection } from "@lgtmoose/db/errors";
import { drizzleLearningStore } from "@lgtmoose/learnings";
import { secretsManagerPersonStore } from "@lgtmoose/person-credentials";
import { scopeArtifactKey } from "@lgtmoose/pipeline";
import {
  awsVerifyEnvStore,
  awsVerifySecretStore,
  awsVerifySettingStore,
} from "@lgtmoose/verify-environments";
import { drizzle } from "drizzle-orm/node-postgres";
import { z } from "zod";
import { awsByoSecretStore, type ByoAssumedAwsCredentials } from "./byo-credentials.js";
import { handleDashboardRequest, type DashboardDeps } from "./dashboard.js";
import { deriveByoExternalId, drizzleByoDashboardService } from "./dashboard-byo.js";
import { githubDashboard } from "./dashboard-github.js";
import { fromHttpApiEvent, json, toHttpApiResult, type HttpApiEvent } from "./dashboard-http.js";
import { drizzleOnboardingService, sqsOnboardingReviewQueue } from "./dashboard-onboarding.js";
import { drizzleOrgSettingsService } from "./dashboard-org-settings.js";
import { createMemoryTenantRateLimiter } from "./dashboard-rate-limit.js";
import { drizzleDashboardStore } from "./dashboard-store.js";
import { drizzleWaitingStore } from "./dashboard-waiting.js";
import { drizzleTenantDeletionService } from "./dsar-deletion.js";
import { s3TenantExports } from "./s3-store.js";
import { drizzleTenantExportService } from "./tenant-exports.js";
import { awsTicketSecretStore } from "./ticket-credentials.js";
import {
  drizzleContributorStore,
  providerViews,
  type PersonalProviderView,
} from "./dashboard-contributors.js";
import { BOOTSTRAP_DEFAULTS } from "./bootstrap.js";
import { bootstrapRefusalOf } from "./bootstrap-start.js";
import { drizzleBootstrapStore } from "./bootstrap-store.js";
import { readRuntimeFileJson } from "./runtime-settings.js";
import { readBudgets } from "./spend.js";
import { databasePool, parseSecret, readSecret } from "./database.js";
import { log } from "./log.js";

/**
 * The dashboard API Lambda (NIC-840), behind its own HTTP API and the dashboard's CloudFront
 * distribution. It holds the database, the App's OAuth client, a signing key and read access to
 * the feedback report: never the App's private key, the webhook secret or a model credential.
 */

const REQUIRED_ALWAYS = [
  "DATABASE_SECRET_ARN",
  "DATABASE_NAME",
  "OAUTH_SECRET_ID",
  "SIGNING_KEY_SECRET_ARN",
  "ORIGIN_PARAMETER_NAME",
  "ARTIFACT_BUCKET",
] as const;

export interface DashboardEnv {
  databaseSecretArn: string;
  databaseName: string;
  oauthSecretId: string;
  signingKeySecretArn: string;
  originParameterName: string;
  allowedOrgs: string[];
  multiTenant?: boolean;
  /** Where the feedback report is (`FEEDBACK_REPORT_KEY`); the Lambda may read that key only. */
  artifactBucket: string;
  /** `LGTMOOSE_PERSONAL_CREDENTIALS`: reviews use people's own tokens. Only "true" is on. */
  personalCredentials: boolean;
  /**
   * `LGTMOOSE_PERSONAL_PROVIDERS` (`chainConfigEnv`): the personal providers the page shows a
   * row and a form for. Left out, the personal Claude provider.
   */
  personalProviders?: PersonalProviderView[];
  /**
   * `LGTMOOSE_VERIFY_RUNS` (`verifyRunsEnv`), repositories only: the deployment's `verify.repos`,
   * lowercased, whose verify environments owners may manage here (NIC-1875). Empty when it's
   * unset: verify runs are off, or the stack doesn't pass it yet.
   */
  verifyRepos: string[];
}

/**
 * What a verify environment's AWS error says when the dashboard's credentials didn't work, in
 * place of the CLI's "sign in to AWS": a person using the dashboard can't.
 */
export const DASHBOARD_CREDENTIALS_HINT =
  "The dashboard's AWS credentials didn't work: try again, or ask whoever runs this deployment.";

/** The personal providers in `LGTMOOSE_PERSONAL_PROVIDERS`, as the Contributors page shows them. */
function personalProvidersEnv(
  env: Record<string, string | undefined>,
  cloud: boolean,
): {
  personalProviders?: PersonalProviderView[];
} {
  const chain = readChainConfig(env[PERSONAL_PROVIDERS_ENV], { cloud });
  return chain === undefined ? {} : { personalProviders: providerViews(chain) };
}

export function readDashboardEnv(
  env: Record<string, string | undefined>,
): DashboardEnv | { missing: string[] } {
  const multiTenant = isCloudModeEnv(env);
  const required = multiTenant ? REQUIRED_ALWAYS : [...REQUIRED_ALWAYS, "ALLOWED_ORGS"];
  const missing = required.filter((name) => (env[name] ?? "").trim() === "");
  const allowedOrgs = (env.ALLOWED_ORGS ?? "")
    .split(",")
    .map((org) => org.trim())
    .filter((org) => org !== "");
  if (missing.length > 0 || (!multiTenant && allowedOrgs.length === 0)) {
    return { missing: missing.length > 0 ? [...missing] : ["ALLOWED_ORGS"] };
  }
  const personalCredentials = env.LGTMOOSE_PERSONAL_CREDENTIALS?.trim() === "true";
  if (multiTenant && personalCredentials) {
    throw new Error("Cloud mode disallows LGTMOOSE_PERSONAL_CREDENTIALS on the dashboard API.");
  }
  const value = (name: (typeof REQUIRED_ALWAYS)[number]) => (env[name] ?? "").trim();
  return {
    databaseSecretArn: value("DATABASE_SECRET_ARN"),
    databaseName: value("DATABASE_NAME"),
    oauthSecretId: value("OAUTH_SECRET_ID"),
    signingKeySecretArn: value("SIGNING_KEY_SECRET_ARN"),
    originParameterName: value("ORIGIN_PARAMETER_NAME"),
    allowedOrgs,
    ...(multiTenant ? { multiTenant: true } : {}),
    artifactBucket: value("ARTIFACT_BUCKET"),
    personalCredentials,
    ...personalProvidersEnv(env, multiTenant),
    verifyRepos: [...(readVerifyRunsEnv(env[VERIFY_RUNS_ENV])?.repos ?? [])],
  };
}

const oauthSchema = z.object({ clientId: z.string().min(1), clientSecret: z.string().min(1) });

/**
 * The longest one Secrets Manager call for a person's token may take, retries and all: the
 * store aborts and rejects it then (`boundedSender`). A store also checks, before restoring, that
 * the Lambda's remaining time fits the calls a restore may need, and refuses if not. Each
 * describe makes two calls, and gives its permit back within `DESCRIBE_CALL_MS`.
 */
export const PERSON_SECRETS_CALL_MS = 2000;
/**
 * How long a connection may take to open. The SDK enforces this one (it rejects, and the call is
 * retried within `PERSON_SECRETS_CALL_MS`). No `requestTimeout`: the SDK only logs a warning for
 * it unless told to throw; `PERSON_SECRETS_CALL_MS` is what bounds a slow answer.
 */
export const PERSON_SECRETS_CONNECT_MS = 500;

/** A Secrets Manager client for people's tokens: a short connection timeout, nothing else. */
export function personSecretsClient(): SecretsManagerClient {
  return new SecretsManagerClient({
    requestHandler: { connectionTimeout: PERSON_SECRETS_CONNECT_MS },
  });
}

/** Read once per container, and again after a failure (the secret may be stored later). */
function cached<T>(read: () => Promise<T>): () => Promise<T> {
  let value: Promise<T> | undefined;
  return () => {
    value ??= read().catch((error: unknown) => {
      value = undefined;
      throw error;
    });
    return value;
  };
}

/** Tenant-scoped S3 readers for the dashboard's feedback report and head verification plans. */
export function dashboardArtifactReaders(
  s3: Pick<S3Client, "send">,
  bucket: string,
  tenantId: string = DEFAULT_TENANT_ID,
): Required<Pick<DashboardDeps, "feedbackReport" | "verifyPlan">> {
  return {
    async feedbackReport() {
      try {
        const object = await s3.send(
          new GetObjectCommand({
            Bucket: bucket,
            Key: scopeArtifactKey(tenantId, FEEDBACK_REPORT_KEY),
          }),
        );
        const text = await object.Body?.transformToString("utf8");
        return text === undefined ? undefined : (JSON.parse(text) as unknown);
      } catch (error) {
        // No report until the reconciler has written one.
        if (error instanceof NoSuchKey) return undefined;
        throw error;
      }
    },
    // A head's verification plan (NIC-1284): this role may read those keys and no other.
    async verifyPlan(key: string) {
      try {
        const object = await s3.send(
          new GetObjectCommand({ Bucket: bucket, Key: scopeArtifactKey(tenantId, key) }),
        );
        return await object.Body?.transformToString("utf8");
      } catch (error) {
        // None made for the head yet.
        if (error instanceof NoSuchKey) return undefined;
        throw error;
      }
    },
  };
}

/**
 * Verifies cross-account Bedrock access using `bedrock:ListInferenceProfiles` (`SYSTEM_DEFINED`),
 * matching LGTMoose and Claude Code's runtime IAM permissions rather than `ListFoundationModels`.
 */
export async function verifyBedrockAccess(
  creds: ByoAssumedAwsCredentials,
  createClient: (creds: ByoAssumedAwsCredentials) => Pick<BedrockClient, "send"> = (c) =>
    new BedrockClient({
      region: c.region,
      credentials: {
        accessKeyId: c.accessKeyId,
        secretAccessKey: c.secretAccessKey,
        sessionToken: c.sessionToken,
      },
    }),
): Promise<void> {
  await createClient(creds).send(
    new ListInferenceProfilesCommand({
      typeEquals: "SYSTEM_DEFINED",
      maxResults: 1,
    }),
  );
}

let deps: Promise<DashboardDeps> | undefined;

function dashboardDeps(): Promise<DashboardDeps> {
  deps ??= (async () => {
    const env = readDashboardEnv(process.env);
    if ("missing" in env) {
      throw new Error(`Missing environment variables: ${env.missing.join(", ")}`);
    }
    const secrets = new SecretsManagerClient({});
    const ssm = new SSMClient({});
    const s3 = new S3Client({});
    const kms = env.multiTenant === true ? new KMSClient({}) : undefined;
    const sts = env.multiTenant === true ? new STSClient({}) : undefined;
    const pool = await databasePool(secrets, env.databaseSecretArn, env.databaseName, 2);
    onDroppedConnection(pool, (error) =>
      log("database connection dropped", { error: error.message }),
    );
    let oauth: { clientId: string; clientSecret: string } | undefined;
    const db = drizzle({ client: pool });
    const readSigningKey = cached(async () => {
      const { SecretString } = await secrets.send(
        new GetSecretValueCommand({ SecretId: env.signingKeySecretArn }),
      );
      if (!SecretString || SecretString.length < 32) {
        throw new Error("The dashboard signing key is missing or too short.");
      }
      return Buffer.from(SecretString, "utf8");
    });
    const tenantContributors = (tenantId: string): NonNullable<DashboardDeps["contributors"]> => ({
      store: drizzleContributorStore(db, tenantId),
      ...(env.multiTenant === true ? { cloud: true } : {}),
      ...(env.personalProviders === undefined ? {} : { providers: env.personalProviders }),
      // Created once per instance, so its describer (`describerFor`: 8 calls at once, shared
      // calls, a 90 s cache) is shared by every page this instance serves.
      // Its own client, bounded so a whole store (restore, update, checking whether a failed
      // update landed, and putting a restored secret back up for deletion) ends well inside
      // this Lambda's 20 s (`personSecretsClient`).
      credentials:
        env.multiTenant === true
          ? undefined
          : secretsManagerPersonStore(personSecretsClient(), {
              callTimeoutMs: PERSON_SECRETS_CALL_MS,
              // A removal's best-effort steps: names and error names only, never a value.
              warn: log,
            }),
      enabled: env.multiTenant === true ? false : env.personalCredentials,
    });
    const kmsKeyId = process.env.ARTIFACT_KMS_KEY_ID?.trim() || undefined;
    const awsAccountId = process.env.LGTMOOSE_AWS_ACCOUNT_ID?.trim() || undefined;
    const jobQueueUrl = process.env.JOB_QUEUE_URL?.trim() || undefined;
    const enqueueSampleReview =
      jobQueueUrl === undefined
        ? undefined
        : sqsOnboardingReviewQueue(new SQSClient({}), jobQueueUrl);
    const byoSecretStore =
      env.multiTenant === true ? awsByoSecretStore({ secrets, kms, kmsKeyId }) : undefined;
    const ticketSecrets =
      env.multiTenant === true ? awsTicketSecretStore({ secrets, kms, kmsKeyId }) : undefined;
    const billingUrl = process.env.CLOUD_BILLING_URL?.trim() || undefined;
    const tenantExportsFor = (tenantId: string) =>
      drizzleTenantExportService({
        db,
        tenantId,
        log,
        artifacts: s3TenantExports(s3, env.artifactBucket, {
          tenantId,
          ...(kmsKeyId === undefined ? {} : { kmsKeyId }),
        }),
      });
    const tenantDeletionsFor = (tenantId: string) =>
      drizzleTenantDeletionService({
        db,
        tenantId,
      });
    const onboardingFor = (tenantId: string) =>
      drizzleOnboardingService({
        db,
        tenantId,
        ...(env.multiTenant === true ? { multiTenant: true } : {}),
        settings: postgresSettings(db, tenantId),
        bootstraps: {
          store: drizzleBootstrapStore(db, undefined, tenantId),
          maxPrs: BOOTSTRAP_DEFAULTS.maxPrs,
          ...bootstrapRefusalOf(process.env),
        },
        ...(enqueueSampleReview === undefined ? {} : { enqueueSampleReview }),
        log,
      });
    const orgSettingsFor = (tenantId: string) =>
      drizzleOrgSettingsService({
        db,
        tenantId,
        ...(env.multiTenant === true ? { multiTenant: true } : {}),
        settings: postgresSettings(db, tenantId),
        ...(ticketSecrets === undefined ? {} : { ticketSecrets }),
        ...(billingUrl === undefined ? {} : { billingUrl }),
        log,
      });
    const activeTicketsFor = (tenantId: string) => async () => {
      const active = await getActiveTenantTicketCredential(db, tenantId, "linear");
      return active === undefined ? undefined : { teamKeys: active.teamKeys };
    };
    const scopedTenantDeps = (
      tenantId: string,
    ): ReturnType<NonNullable<DashboardDeps["tenantDeps"]>> => ({
      store: drizzleDashboardStore(db, { tenantId }),
      learnings: drizzleLearningStore(db, undefined, tenantId),
      bootstraps: {
        store: drizzleBootstrapStore(db, undefined, tenantId),
        maxPrs: BOOTSTRAP_DEFAULTS.maxPrs,
        ...bootstrapRefusalOf(process.env),
      },
      waiting: drizzleWaitingStore(db, tenantId),
      contributors: tenantContributors(tenantId),
      ...dashboardArtifactReaders(s3, env.artifactBucket, tenantId),
      settings: postgresSettings(db, tenantId),
      exports: tenantExportsFor(tenantId),
      deletions: tenantDeletionsFor(tenantId),
      onboarding: onboardingFor(tenantId),
      orgSettings: orgSettingsFor(tenantId),
      activeTickets: activeTicketsFor(tenantId),
      ...(byoSecretStore === undefined
        ? {}
        : {
            byoCredentials: drizzleByoDashboardService({
              db,
              tenantId,
              secretStore: byoSecretStore,
              sts,
              fetch,
              awsAccountId,
              deriveExternalId: async () => deriveByoExternalId(await readSigningKey(), tenantId),
              checkBedrock: verifyBedrockAccess,
              log,
            }),
          }),
    });
    return {
      store: drizzleDashboardStore(db),
      // Shadow mode (NIC-1141) as each request reads it, with its runtime override (NIC-1408)
      // and active tenant scoping (NIC-1556).
      storeFor: (options: { live: boolean; tenantId?: string }) =>
        drizzleDashboardStore(db, options),
      ...(env.multiTenant === true
        ? {
            tenantDeps: scopedTenantDeps,
            multiTenantAuth: {
              listActiveTenants: () => listActiveInstallationTenants(db),
              isTenantActive: async (tenantId: string) => {
                const active = await listActiveInstallationTenants(db);
                return active.some((tenant) => tenant.tenantId === tenantId);
              },
              syncMemberLogin: async (member: {
                tenantId: string;
                githubUserId: number;
                login: string;
                githubRole: "owner" | "member";
                now: Date;
              }) => {
                const row = await upsertTenantMemberOnLogin(db, member.tenantId, member);
                return row.dashboardRole;
              },
              effectiveMemberRole: (tenantId: string, githubUserId: number) =>
                getTenantMemberDashboardRole(db, tenantId, githubUserId),
            },
            rateLimiter: createMemoryTenantRateLimiter(),
          }
        : {}),
      learnings: drizzleLearningStore(db),
      bootstraps: {
        store: drizzleBootstrapStore(db),
        maxPrs: BOOTSTRAP_DEFAULTS.maxPrs,
        ...bootstrapRefusalOf(process.env),
      },
      waiting: drizzleWaitingStore(db),
      // People's own Claude tokens (NIC-1231): this role may write and describe
      // `lgtmoose/person/*`, never read one; whose is decided from the session.
      contributors: tenantContributors(DEFAULT_TENANT_ID),
      ...dashboardArtifactReaders(s3, env.artifactBucket),
      github: githubDashboard({ timeoutMs: 8000 }),
      budgets: readBudgets(process.env),
      runtimeFile: readRuntimeFileJson(process.env),
      // Runtime settings (NIC-1408): the overrides, read on each request that needs them.
      settings: postgresSettings(db),
      exports: tenantExportsFor(DEFAULT_TENANT_ID),
      deletions: tenantDeletionsFor(DEFAULT_TENANT_ID),
      onboarding: onboardingFor(DEFAULT_TENANT_ID),
      orgSettings: orgSettingsFor(DEFAULT_TENANT_ID),
      activeTickets: activeTicketsFor(DEFAULT_TENANT_ID),
      async oauthClient() {
        if (oauth !== undefined) return oauth;
        try {
          oauth = parseSecret(oauthSchema, await readSecret(secrets, env.oauthSecretId), "OAuth");
          return oauth;
        } catch (error) {
          // Not stored yet: sign-in says so, and the next request looks again.
          log("dashboard OAuth client unread", {
            error: error instanceof Error ? error.name : "error",
          });
          return undefined;
        }
      },
      signingKey: readSigningKey,
      origin: cached(async () => {
        const { Parameter } = await ssm.send(
          new GetParameterCommand({ Name: env.originParameterName }),
        );
        const value = Parameter?.Value ?? "";
        if (!/^https:\/\/[a-z0-9.-]+$/i.test(value)) {
          throw new Error("The dashboard origin parameter isn't an https origin.");
        }
        return value;
      }),
      allowedOrgs: env.allowedOrgs,
      ...(env.multiTenant === true ? { multiTenant: true } : {}),
      // Verify environments (NIC-1875): self-hosted only. With verify runs on, the stack grants
      // this role write, list and delete on `lgtmoose/verify/*`, never a read of a secret, and
      // read, write and delete of the settings under `/lgtmoose/verify/` (NIC-1910)
      // (`DashboardStack.grantVerifyEnvironmentWrites` in infra/cdk), and passes verify.repos;
      // with them off, `verifyRepos` is empty and every request is refused.
      ...(env.multiTenant === true
        ? {}
        : await (async () => {
            const options = { credentialsHint: DASHBOARD_CREDENTIALS_HINT };
            const secretsRegion = await secrets.config.region();
            return {
              verifyEnvironments: {
                store: awsVerifyEnvStore(secrets, secretsRegion, options),
                settings: awsVerifySettingStore(ssm, await ssm.config.region(), options),
                secrets: awsVerifySecretStore(secrets, secretsRegion, options),
                events: postgresVerifyEnvironmentEvents(db),
                repos: env.verifyRepos,
              },
            };
          })()),
      now: () => new Date(),
      log,
    };
  })().catch((error: unknown) => {
    deps = undefined;
    throw error;
  });
  return deps;
}

/**
 * The Lambda handler over `getDeps`. When the invocation is cut off is read first, before any
 * await: a cold start's setup (secrets, the database pool) comes out of the same time.
 */
export function lambdaHandler(
  getDeps: () => Promise<DashboardDeps>,
  options?: { extensions?: DashboardDeps["extensions"] },
) {
  return async (
    event: HttpApiEvent,
    context?: { getRemainingTimeInMillis?: () => number },
  ): Promise<ReturnType<typeof toHttpApiResult>> => {
    const remaining = context?.getRemainingTimeInMillis?.();
    const deadline = remaining === undefined ? undefined : Date.now() + remaining;
    try {
      const request = fromHttpApiEvent(event);
      const deps = await getDeps();
      const scheduledExports: Promise<void>[] = [];
      const response = await handleDashboardRequest(
        deps,
        deadline === undefined ? request : { ...request, deadline },
        {
          ...(options?.extensions === undefined ? {} : { extensions: options.extensions }),
          onExportScheduled: (task) => scheduledExports.push(task),
        },
      );
      if (scheduledExports.length > 0) {
        await Promise.all(scheduledExports);
      }
      return toHttpApiResult(response);
    } catch (error) {
      log("dashboard request failed", {
        error: error instanceof Error ? error.message : String(error),
      });
      return toHttpApiResult(json(500, { error: "internal" }));
    }
  };
}

export const handler = lambdaHandler(dashboardDeps);
