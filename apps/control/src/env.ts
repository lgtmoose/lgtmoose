import {
  GITHUB_LOGIN,
  PERSONAL_PROVIDERS_ENV,
  VERIFY_RUNS_ENV,
  isCloudModeEnv,
  personalChainOf,
  readChainConfig,
  readVerifyRunsEnv,
  verifyRunsProp,
  type ChainConfig,
  type VerifyRunsPolicy,
} from "@lgtmoose/config";
import { firstSharedPosition, type ProviderTuning } from "@lgtmoose/pipeline";
import { DEFAULT_MAX_EXPLANATIONS } from "./explain.js";
import { DEFAULT_MAX_REPLY_JUDGEMENTS } from "./replies.js";

/** What the control task reads from its environment, set by the Workflow stack. */
export interface ControlEnv {
  /** The artifact bucket: batch inputs, findings and transcripts. */
  artifactBucket: string;
  /** The database's generated secret: host, port, username and password. */
  databaseSecretArn: string;
  /** The database name, which the generated secret doesn't hold. */
  databaseName: string;
  /** The GitHub App secret (App ID, private key and the rest). */
  githubAppSecretArn: string;
  /**
   * `LGTMOOSE_DATABASE_CA_FILE`: a PEM bundle the Postgres client trusts, and nothing else.
   * Unset on Lambda, which uses the runtime bundle.
   */
  databaseCaFile?: string;
  /** Optional KMS key ID/ARN for tenant-scoped S3 artifact encryption context (`ARTIFACT_KMS_KEY_ID`). */
  artifactKmsKeyId?: string;
  /** Optional STS role ARN assumed with `tenant_id` session tag (`LGTMOOSE_TENANT_ROLE_ARN`). */
  tenantRoleArn?: string;
  /** Multi-tenant Cloud mode (`MULTI_TENANT=true`). */
  multiTenant?: boolean;
}

const VARIABLES = {
  artifactBucket: "ARTIFACT_BUCKET",
  databaseSecretArn: "DATABASE_SECRET_ARN",
  databaseName: "DATABASE_NAME",
  githubAppSecretArn: "GITHUB_APP_SECRET_ARN",
} as const satisfies Record<
  Exclude<
    keyof ControlEnv,
    "databaseCaFile" | "artifactKmsKeyId" | "tenantRoleArn" | "multiTenant"
  >,
  string
>;

type Env = Readonly<Record<string, string | undefined>>;

/** Reads the named variables, trimmed, or says which are missing (blank counts). */
function readVariables<K extends string>(
  env: Env,
  variables: Record<K, string>,
): Record<K, string> | { missing: string[] } {
  const missing = Object.values<string>(variables).filter((name) => !env[name]?.trim());
  if (missing.length > 0) return { missing };
  const entries = Object.entries<string>(variables).map(([key, name]) => [
    key,
    env[name]?.trim() ?? "",
  ]);
  return Object.fromEntries(entries) as Record<K, string>;
}

/** Reads the control task's settings, or says which variables are missing (blank counts). */
export function readControlEnv(env: Env): ControlEnv | { missing: string[] } {
  const read = readVariables(env, VARIABLES);
  if ("missing" in read) return read;
  const databaseCaFile = env.LGTMOOSE_DATABASE_CA_FILE?.trim();
  const artifactKmsKeyId = env.ARTIFACT_KMS_KEY_ID?.trim();
  const tenantRoleArn = env.LGTMOOSE_TENANT_ROLE_ARN?.trim();
  const multiTenant = isCloudModeEnv(env);
  return {
    ...read,
    ...(databaseCaFile ? { databaseCaFile } : {}),
    ...(artifactKmsKeyId ? { artifactKmsKeyId } : {}),
    ...(tenantRoleArn ? { tenantRoleArn } : {}),
    ...(multiTenant ? { multiTenant: true } : {}),
  };
}

/** What the dispatcher Lambda reads from its environment, set by the Workflow stack. */
export interface DispatchEnv {
  stateMachineArn: string;
  /** Where messages that aren't valid jobs go. */
  deadLetterQueueUrl: string;
  databaseSecretArn: string;
  databaseName: string;
  /** `CONVERSATION_QUEUE_URL`: where comment jobs go. Unset, they're dropped as before. */
  conversationQueueUrl?: string;
  /** Optional SQS queue URL nudged when a job enters or leaves the priority queue. */
  queueRefreshQueueUrl?: string;
  /** Multi-tenant Cloud mode (`MULTI_TENANT=true`). */
  multiTenant?: boolean;
}

/** Reads the dispatcher's settings, or says which variables are missing (blank counts). */
export function readDispatchEnv(env: Env): DispatchEnv | { missing: string[] } {
  const read = readVariables(env, {
    stateMachineArn: "STATE_MACHINE_ARN",
    deadLetterQueueUrl: "DEAD_LETTER_QUEUE_URL",
    databaseSecretArn: VARIABLES.databaseSecretArn,
    databaseName: VARIABLES.databaseName,
  });
  if ("missing" in read) return read;
  const conversationQueueUrl = env.CONVERSATION_QUEUE_URL?.trim();
  const queueRefreshQueueUrl = env.QUEUE_REFRESH_QUEUE_URL?.trim();
  const multiTenant = isCloudModeEnv(env);
  return {
    ...read,
    ...(conversationQueueUrl ? { conversationQueueUrl } : {}),
    ...(queueRefreshQueueUrl ? { queueRefreshQueueUrl } : {}),
    ...(multiTenant ? { multiTenant: true } : {}),
  };
}

/** What the multi-tenant Cloud priority-queue drainer and ETA refresher Lambda reads. */
export interface QueueRefreshEnv {
  stateMachineArn: string;
  databaseSecretArn: string;
  databaseName: string;
  githubAppSecretArn: string;
}

/** Reads `QueueRefreshFunction`'s required environment variables. */
export function readQueueRefreshEnv(env: Env): QueueRefreshEnv | { missing: string[] } {
  return readVariables(env, {
    stateMachineArn: "STATE_MACHINE_ARN",
    databaseSecretArn: VARIABLES.databaseSecretArn,
    databaseName: VARIABLES.databaseName,
    githubAppSecretArn: VARIABLES.githubAppSecretArn,
  });
}

/** What the conversation Lambda reads from its environment, set by the Workflow stack. */
export interface ConversationEnv {
  /** The gateway's FIFO job queue, where reviews a command asks for are queued. */
  jobQueueUrl: string;
  databaseSecretArn: string;
  databaseName: string;
  githubAppSecretArn: string;
  /**
   * `ARTIFACT_BUCKET`: where `verify-plan` reads a head's stored plan (NIC-1284). Without it,
   * `verify-plan` replies that the plan couldn't be read.
   */
  artifactBucket?: string;
  /** Multi-tenant Cloud mode (`MULTI_TENANT=true`). */
  multiTenant?: boolean;
}

/** Reads the conversation Lambda's settings, or says which variables are missing. */
export function readConversationEnv(env: Env): ConversationEnv | { missing: string[] } {
  const read = readVariables(env, {
    jobQueueUrl: "JOB_QUEUE_URL",
    databaseSecretArn: VARIABLES.databaseSecretArn,
    databaseName: VARIABLES.databaseName,
    githubAppSecretArn: VARIABLES.githubAppSecretArn,
  });
  if ("missing" in read) return read;
  const artifactBucket = env.ARTIFACT_BUCKET?.trim();
  const multiTenant = isCloudModeEnv(env);
  return {
    ...read,
    ...(artifactBucket ? { artifactBucket } : {}),
    ...(multiTenant ? { multiTenant: true } : {}),
  };
}

/** What the reconciler Lambda reads from its environment, set by the Workflow stack. */
export interface ReconcileEnv {
  /** The gateway's FIFO job queue, where missed PRs are queued. */
  jobQueueUrl: string;
  databaseSecretArn: string;
  databaseName: string;
  githubAppSecretArn: string;
  /** GitHub orgs or users whose repositories may be reviewed (empty when `multiTenant`). */
  allowedOrgs: string[];
  /** Multi-tenant Cloud mode (`MULTI_TENANT=true`). */
  multiTenant?: boolean;
  /** `AUTO_REVIEW_BOTS`: the deploy config's `autoReviewBots`, comma-separated. */
  autoReviewBots?: string[];
  /** `ARTIFACT_BUCKET`: where the feedback report goes. Without it, none is written. */
  artifactBucket?: string;
  /** Optional KMS key ID/ARN for tenant-scoped artifact encryption context (`ARTIFACT_KMS_KEY_ID`). */
  artifactKmsKeyId?: string;
  /**
   * `STATE_MACHINE_ARN`: the review workflow, which bootstraps from review history run on
   * (NIC-1080). Without it, none are started.
   */
  stateMachineArn?: string;
}

/** Reads the reconciler's settings, or says which variables are missing (blank counts). */
export function readReconcileEnv(env: Env): ReconcileEnv | { missing: string[] } {
  const multiTenant = isCloudModeEnv(env);
  const read = multiTenant
    ? readVariables(env, {
        jobQueueUrl: "JOB_QUEUE_URL",
        databaseSecretArn: VARIABLES.databaseSecretArn,
        databaseName: VARIABLES.databaseName,
        githubAppSecretArn: VARIABLES.githubAppSecretArn,
      })
    : readVariables(env, {
        jobQueueUrl: "JOB_QUEUE_URL",
        databaseSecretArn: VARIABLES.databaseSecretArn,
        databaseName: VARIABLES.databaseName,
        githubAppSecretArn: VARIABLES.githubAppSecretArn,
        allowedOrgs: "ALLOWED_ORGS",
      });
  if ("missing" in read) return read;
  const allowedOrgs = (env.ALLOWED_ORGS ?? "")
    .split(",")
    .map((org) => org.trim())
    .filter((org) => org.length > 0);
  if (!multiTenant && allowedOrgs.length === 0) return { missing: ["ALLOWED_ORGS"] };
  const artifactBucket = env.ARTIFACT_BUCKET?.trim();
  const artifactKmsKeyId = env.ARTIFACT_KMS_KEY_ID?.trim();
  const autoReviewBots = (env.AUTO_REVIEW_BOTS ?? "").split(",").filter((bot) => bot !== "");
  return {
    ...read,
    allowedOrgs,
    ...(autoReviewBots.length === 0 ? {} : { autoReviewBots }),
    ...(multiTenant ? { multiTenant: true } : {}),
    ...(artifactBucket ? { artifactBucket } : {}),
    ...(artifactKmsKeyId ? { artifactKmsKeyId } : {}),
    ...(env.STATE_MACHINE_ARN?.trim() ? { stateMachineArn: env.STATE_MACHINE_ARN.trim() } : {}),
  };
}

/** The learnings sync Lambda's environment (NIC-838). */
export interface LearningsSyncEnv {
  databaseSecretArn: string;
  databaseName: string;
  githubAppSecretArn: string;
  allowedOrgs: string[];
  multiTenant?: boolean;
}

export function readLearningsSyncEnv(env: Env): LearningsSyncEnv | { missing: string[] } {
  const multiTenant = isCloudModeEnv(env);
  const read = multiTenant
    ? readVariables(env, {
        databaseSecretArn: VARIABLES.databaseSecretArn,
        databaseName: VARIABLES.databaseName,
        githubAppSecretArn: VARIABLES.githubAppSecretArn,
      })
    : readVariables(env, {
        databaseSecretArn: VARIABLES.databaseSecretArn,
        databaseName: VARIABLES.databaseName,
        githubAppSecretArn: VARIABLES.githubAppSecretArn,
        allowedOrgs: "ALLOWED_ORGS",
      });
  if ("missing" in read) return read;
  const allowedOrgs = (env.ALLOWED_ORGS ?? "")
    .split(",")
    .map((org) => org.trim())
    .filter((org) => org.length > 0);
  if (!multiTenant && allowedOrgs.length === 0) return { missing: ["ALLOWED_ORGS"] };
  return { ...read, allowedOrgs, ...(multiTenant ? { multiTenant: true } : {}) };
}

/** How the review runs, from the deploy config. The Workflow stack sets these on the task. */
export interface ReviewSettings {
  /** `LGTMOOSE_REVIEWER_MODEL`: the reviewer's model; empty for the harness's default. */
  model: string;
  /**
   * Each provider's tuning with the runtime settings on top (`batchProviders`, NIC-1469), from
   * `LGTMOOSE_RUNTIME_PROVIDERS` and the database. Left out: none.
   */
  providers?: Record<string, ProviderTuning>;
  /** `LGTMOOSE_BATCH_TIMEOUT_MS`: how long one batch's model run may take. */
  batchTimeoutMs: number;
  /**
   * `batchStaggerSeconds` with its override (NIC-1470): prepare's output carries it, and the
   * review workflow's batches after the first wait it. Left out: none wait.
   */
  batchStaggerSeconds?: number;
  /** `LGTMOOSE_SHADOW`: record reviews instead of posting them. Anything but "false" is on. */
  shadow: boolean;
  /**
   * `LGTMOOSE_MAX_REPLY_JUDGEMENTS`: the most replies the reply judge reads per run. Left out
   * (tests), none are judged.
   */
  maxReplyJudgements?: number;
  /**
   * `LGTMOOSE_MAX_EXPLANATIONS`: the most `explain`s the explainer answers per PR per run.
   * Left out (tests), none are answered by a model.
   */
  maxExplanations?: number;
  /**
   * `LGTMOOSE_PERSONAL_PROVIDERS` (NIC-1230): the config's personal providers, access and roles.
   * With any personal provider, a PR by a person, from the base repository, names its author for
   * the batches to try their own credentials first. Left out: none.
   */
  chain?: ChainConfig;
  /**
   * `LGTMOOSE_VERIFY_RUNS` (NIC-1356): the repositories the deployment lets run verify runs, set
   * only when they're on. The stack gives the control task no hosts. The planner writes
   * scenarios only for a listed repository. Left out: verify runs are off.
   */
  verifyRuns?: VerifyRunsPolicy;
}

/**
 * Where a batch's shared providers' attempts start: after one position per personal provider a
 * batch can try, in `personalChainOf` order, as the workflow and the compose runner record them.
 */
export function firstSharedFor(chain: ChainConfig | undefined): number {
  return firstSharedPosition(
    chain === undefined ? 0 : (personalChainOf(chain)?.providers.length ?? 0),
  );
}

export const DEFAULT_BATCH_TIMEOUT_MS = 20 * 60_000;

/**
 * `LGTMOOSE_MAX_EXPLANATIONS` (`maxExplanations`): the most `explain`s answered by a model per
 * PR per run, for the control task and the conversation Lambda. Unset: the default.
 */
export function readMaxExplanations(env: Env): number {
  const value = env.LGTMOOSE_MAX_EXPLANATIONS?.trim();
  const limit = value ? Number(value) : DEFAULT_MAX_EXPLANATIONS;
  if (!Number.isSafeInteger(limit) || limit < 0) {
    throw new Error("LGTMOOSE_MAX_EXPLANATIONS must be a whole number.");
  }
  return limit;
}

/**
 * `LGTMOOSE_COMMAND_HINT` (`commandHint`, NIC-1119): whether a comment using `@lgtmoose` where
 * the App is called something else gets the one-time hint. `true` or `false`, in any case; unset
 * or empty is the default, on. Anything else fails the Lambda at start rather than being guessed.
 */
export function readCommandHint(env: Env): boolean {
  const value = env.LGTMOOSE_COMMAND_HINT?.trim().toLowerCase() ?? "";
  if (value === "") return true;
  if (value === "true") return true;
  if (value === "false") return false;
  throw new Error("LGTMOOSE_COMMAND_HINT must be true or false.");
}

/**
 * `LGTMOOSE_COMMAND_ALIASES` (`commandAliases`, NIC-1119): other handles `@`-commands may use
 * besides the App's own, comma-separated. Unset or empty: none. A value that isn't a login fails
 * the Lambda at start rather than being ignored.
 */
export function readCommandAliases(env: Env): string[] {
  const value = env.LGTMOOSE_COMMAND_ALIASES?.trim() ?? "";
  if (value === "") return [];
  const aliases = value
    .split(",")
    .map((alias) => alias.trim())
    .filter((alias) => alias !== "");
  for (const alias of aliases) {
    if (!GITHUB_LOGIN.test(alias)) {
      throw new Error("LGTMOOSE_COMMAND_ALIASES must be comma-separated GitHub logins.");
    }
  }
  if (aliases.length > 5) throw new Error("LGTMOOSE_COMMAND_ALIASES takes at most 5 aliases.");
  return aliases;
}

export function readReviewSettings(env: Env): ReviewSettings {
  const chain = readChainConfig(env[PERSONAL_PROVIDERS_ENV], { cloud: isCloudModeEnv(env) });
  const timeout = env.LGTMOOSE_BATCH_TIMEOUT_MS?.trim();
  const batchTimeoutMs = timeout ? Number(timeout) : DEFAULT_BATCH_TIMEOUT_MS;
  if (!Number.isSafeInteger(batchTimeoutMs) || batchTimeoutMs <= 0) {
    throw new Error("LGTMOOSE_BATCH_TIMEOUT_MS must be a whole number of milliseconds.");
  }
  const judgements = env.LGTMOOSE_MAX_REPLY_JUDGEMENTS?.trim();
  const maxReplyJudgements = judgements ? Number(judgements) : DEFAULT_MAX_REPLY_JUDGEMENTS;
  if (!Number.isSafeInteger(maxReplyJudgements) || maxReplyJudgements < 0) {
    throw new Error("LGTMOOSE_MAX_REPLY_JUDGEMENTS must be a whole number.");
  }
  return {
    model: env.LGTMOOSE_REVIEWER_MODEL?.trim() ?? "",
    batchTimeoutMs,
    maxReplyJudgements,
    maxExplanations: readMaxExplanations(env),
    // Shadow mode is the safe side: only an explicit "false" posts to GitHub.
    shadow: env.LGTMOOSE_SHADOW?.trim() !== "false",
    // None unless the stack set it.
    ...(chain === undefined ? {} : { chain }),
    ...verifyRunsProp(readVerifyRunsEnv(env[VERIFY_RUNS_ENV])),
  };
}

/**
 * The cost cap of one bootstrap from review history, in USD, from
 * `LGTMOOSE_BOOTSTRAP_MAX_COST_USD` (`learnings.bootstrapMaxCostUsd`, NIC-1080). Unset: the default.
 */
export function readBootstrapMaxCost(env: Env): number | undefined {
  const value = env.LGTMOOSE_BOOTSTRAP_MAX_COST_USD?.trim() ?? "";
  if (value === "") return undefined;
  const cap = Number(value);
  if (!Number.isFinite(cap) || cap < 0) {
    throw new Error("LGTMOOSE_BOOTSTRAP_MAX_COST_USD must be a number of dollars, 0 or more.");
  }
  return cap;
}

/**
 * How learnings are ranked, from `LGTMOOSE_EMBEDDINGS` (`bedrock:<model>`, `openai:<model>`, or
 * `none` / unset for keywords) and, for OpenAI, `LGTMOOSE_EMBEDDINGS_SECRET_ID`, the key's
 * secret. The Workflow stack sets both from `learnings.embeddings`.
 */
export type EmbeddingsSettings =
  | { provider: "none" }
  | { provider: "bedrock"; model: string }
  | { provider: "openai"; model: string; secretArn: string };

export function readEmbeddingsSettings(env: Env): EmbeddingsSettings {
  const value = env.LGTMOOSE_EMBEDDINGS?.trim() ?? "";
  if (value === "" || value === "none") return { provider: "none" };
  const at = value.indexOf(":");
  const provider = at === -1 ? value : value.slice(0, at);
  const model = at === -1 ? "" : value.slice(at + 1).trim();
  if (model === "") throw new Error("LGTMOOSE_EMBEDDINGS needs a model: <provider>:<model>.");
  if (provider === "bedrock") return { provider, model };
  if (provider === "openai") {
    const secretArn = env.LGTMOOSE_EMBEDDINGS_SECRET_ID?.trim() ?? "";
    if (secretArn === "") {
      throw new Error("LGTMOOSE_EMBEDDINGS_SECRET_ID is needed for OpenAI embeddings.");
    }
    return { provider, model, secretArn };
  }
  throw new Error(`LGTMOOSE_EMBEDDINGS names an unknown provider: ${provider}.`);
}

/**
 * Ticket coverage (NIC-839), from `LGTMOOSE_TICKETS` (`linear`, or `none` / unset for off),
 * `LGTMOOSE_TICKETS_SECRET_ID` (the provider's API key's secret), `LGTMOOSE_TICKETS_MAX` (the
 * most tickets checked per PR) and `LGTMOOSE_TICKETS_TEAMS` (comma-separated team keys; empty
 * for any). The Workflow stack sets them from `tickets` in the deploy config.
 */
export type TicketSettings =
  | { provider: "none" }
  | {
      provider: "linear";
      secretArn: string;
      maxPerPullRequest: number;
      teamKeys: string[];
      /** `LGTMOOSE_TICKETS_PUBLIC_DETAILS=true`: show ticket text on public repositories too. */
      detailsOnPublicRepos: boolean;
    };

export function readTicketSettings(env: Env): TicketSettings {
  const provider = env.LGTMOOSE_TICKETS?.trim() ?? "";
  if (provider === "" || provider === "none") return { provider: "none" };
  if (provider !== "linear") {
    throw new Error(`LGTMOOSE_TICKETS names an unknown provider: ${provider}.`);
  }
  const secretArn = env.LGTMOOSE_TICKETS_SECRET_ID?.trim() ?? "";
  if (secretArn === "") throw new Error("LGTMOOSE_TICKETS_SECRET_ID is needed for Linear.");
  const max = Number(env.LGTMOOSE_TICKETS_MAX?.trim() || "3");
  if (!Number.isSafeInteger(max) || max < 0 || max > 10) {
    throw new Error("LGTMOOSE_TICKETS_MAX must be a whole number from 0 to 10.");
  }
  const teamKeys = (env.LGTMOOSE_TICKETS_TEAMS ?? "")
    .split(",")
    .map((team) => team.trim().toUpperCase())
    .filter((team) => team !== "");
  return {
    provider,
    secretArn,
    maxPerPullRequest: max,
    teamKeys,
    detailsOnPublicRepos: env.LGTMOOSE_TICKETS_PUBLIC_DETAILS?.trim() === "true",
  };
}

/**
 * One step of the review workflow, from the variables the state machine sets per task
 * (container overrides). Each names the execution, so the run can be found and failed.
 */
export type ControlCommand =
  | { command: "prepare"; executionArn: string; job: string; taskToken: string }
  | {
      command: "post";
      executionArn: string;
      runId: string;
      taskToken: string;
      /** How many attempts the post step has: unset when not told. */
      attempts?: number;
      /** The state's retry count for this attempt (from 0): unset when not told. */
      retry?: number;
    }
  | { command: "fail"; executionArn: string; error: string }
  | { command: "verify"; executionArn: string; runId: string; taskToken: string }
  /** The verify workflow (NIC-1357): prepare a verify run, and record it once its task stopped. */
  | { command: "verify-run-prepare"; executionArn: string; job: string; taskToken: string }
  | {
      command: "verify-run-finish";
      executionArn: string;
      verifyRunId: string;
      error?: string;
      /** The run task's ARN, once one started: its time settles the run's compute (NIC-1381). */
      taskArn?: string;
      /** The setup task's ARN, once one started (NIC-1382): its time counts too. */
      setupTaskArn?: string;
    };

export function readCommand(env: Env): ControlCommand {
  const need = (name: string): string => {
    const value = env[name]?.trim();
    if (!value) throw new Error(`${name} is not set.`);
    return value;
  };
  const command = need("LGTMOOSE_COMMAND");
  const executionArn = need("LGTMOOSE_EXECUTION_ARN");
  switch (command) {
    case "prepare":
      return {
        command,
        executionArn,
        job: need("LGTMOOSE_JOB"),
        taskToken: need("LGTMOOSE_TASK_TOKEN"),
      };
    case "post": {
      const count = (name: string) => {
        const value = env[name]?.trim();
        return value !== undefined && /^\d{1,4}$/.test(value) ? Number(value) : undefined;
      };
      const of = count("LGTMOOSE_POST_ATTEMPTS");
      const retry = count("LGTMOOSE_POST_RETRY");
      return {
        command,
        executionArn,
        runId: need("LGTMOOSE_RUN_ID"),
        taskToken: need("LGTMOOSE_TASK_TOKEN"),
        ...(of === undefined || of === 0 ? {} : { attempts: of }),
        ...(retry === undefined ? {} : { retry }),
      };
    }
    case "fail":
      return { command, executionArn, error: env.LGTMOOSE_ERROR?.trim() || "unknown error" };
    case "verify":
      return {
        command,
        executionArn,
        runId: need("LGTMOOSE_RUN_ID"),
        taskToken: need("LGTMOOSE_TASK_TOKEN"),
      };
    case "verify-run-prepare":
      return {
        command,
        executionArn,
        job: need("LGTMOOSE_JOB"),
        taskToken: need("LGTMOOSE_TASK_TOKEN"),
      };
    case "verify-run-finish": {
      const error = env.LGTMOOSE_ERROR?.trim();
      const taskArn = env.LGTMOOSE_VERIFY_TASK_ARN?.trim();
      // The workflow sets it to "" until a setup task started.
      const setupTaskArn = env.LGTMOOSE_VERIFY_SETUP_TASK_ARN?.trim();
      return {
        command,
        executionArn,
        verifyRunId: need("LGTMOOSE_VERIFY_RUN_ID"),
        ...(error ? { error } : {}),
        ...(taskArn ? { taskArn } : {}),
        ...(setupTaskArn ? { setupTaskArn } : {}),
      };
    }
    default:
      throw new Error(`Unknown LGTMOOSE_COMMAND ${JSON.stringify(command.slice(0, 40))}.`);
  }
}
