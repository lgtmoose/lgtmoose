import { TIER_VARIABLE, type ModelProfiles, type Tier } from "@lgtmoose/config";
import { GOOGLE_CREDENTIALS_JSON } from "@lgtmoose/harness";
import type { ByoHandoffPayload } from "@lgtmoose/pipeline";

/**
 * The variables a harness reads its credential from, for a provider's auth method. The task
 * definition hands every provider's stored credential to the task as
 * `LGTMOOSE_PROVIDER_CREDENTIAL`; this names it the way the CLI expects. Only these variables
 * reach the harness, never the rest of the task's environment.
 */
export function credentialEnv(
  harness: string,
  auth: string,
  credential: string | undefined,
): Record<string, string> {
  const need = (): string => {
    if (credential === undefined || credential.trim() === "") {
      throw new Error(`The ${harness} provider's ${auth} credential isn't set.`);
    }
    return credential.trim();
  };
  switch (`${harness}/${auth}`) {
    case "claude-code/oauth-token":
      return { CLAUDE_CODE_OAUTH_TOKEN: need() };
    case "claude-code/api-key":
    case "agent-sdk/api-key":
      return { ANTHROPIC_API_KEY: need() };
    case "claude-code/bedrock":
    case "agent-sdk/bedrock":
      // The task role signs Bedrock calls; the harness passes the ECS credential variables on.
      return { CLAUDE_CODE_USE_BEDROCK: "1" };
    case "claude-code/vertex":
    case "agent-sdk/vertex":
      // The service-account key's JSON; the harness writes it to a private file for the run.
      return { CLAUDE_CODE_USE_VERTEX: "1", [GOOGLE_CREDENTIALS_JSON]: need() };
    case "codex/chatgpt-login":
      return { CODEX_AUTH_JSON: need() };
    case "codex/access-token":
      return { CODEX_ACCESS_TOKEN: need() };
    case "codex/api-key":
      return { CODEX_API_KEY: need() };
    case "grok-build/api-key":
    case "grok-build/service-account":
      return { CURSOR_API_KEY: need() };
    default:
      throw new Error(`The sandbox can't run ${harness} with ${auth} auth yet.`);
  }
}

/** The task's variables a harness may see: no LGTMoose settings, no credential but its own. */
const PASSED = [
  "PATH",
  "HOME",
  "TMPDIR",
  "LANG",
  "HTTPS_PROXY",
  "HTTP_PROXY",
  "NO_PROXY",
  "https_proxy",
  "http_proxy",
  "no_proxy",
  "AWS_REGION",
  "AWS_DEFAULT_REGION",
  "AWS_CONTAINER_CREDENTIALS_RELATIVE_URI",
  "AWS_CONTAINER_CREDENTIALS_FULL_URI",
  "AWS_CONTAINER_AUTHORIZATION_TOKEN",
  "AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE",
  "DISABLE_AUTOUPDATER",
  "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC",
  // Model pins and Vertex settings the task definition sets (`providerModelEnv`).
  "ANTHROPIC_DEFAULT_OPUS_MODEL",
  "ANTHROPIC_DEFAULT_SONNET_MODEL",
  "ANTHROPIC_DEFAULT_HAIKU_MODEL",
  "CLOUD_ML_REGION",
  "ANTHROPIC_VERTEX_PROJECT_ID",
];

export function harnessEnv(
  task: Readonly<Record<string, string | undefined>>,
  credential: Record<string, string>,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const name of PASSED) {
    const value = task[name];
    if (value !== undefined) env[name] = value;
  }
  return { ...env, ...credential };
}

/** The auth methods a person's own credential may use, per harness (`PERSONAL_AUTH`). */
const PERSONAL_AUTH: Readonly<Record<string, readonly string[]>> = {
  "claude-code": ["oauth-token", "api-key"],
  codex: ["chatgpt-login", "access-token", "api-key"],
  "grok-build": ["api-key"],
  "agent-sdk": ["api-key"],
};

/**
 * The CLI's environment for a PR author's own credential (NIC-1230), from the batch's handoff
 * (`{ auth, value }`): as `harnessEnv`, named the way the CLI expects for that auth method
 * (`credentialEnv`), with no AWS variable at all. A person's credential needs no AWS
 * credentials, and the personal sandbox's task role may decrypt handoffs: the CLI, and anything
 * it starts, must never reach it. The sandbox process decrypts the handoff itself before the CLI
 * starts. Bedrock, Vertex and service accounts are never a person's.
 */
export function personalHarnessEnv(
  task: Readonly<Record<string, string | undefined>>,
  harness: string,
  handedOver: { auth: string; value: string } | undefined,
): Record<string, string> {
  if (handedOver === undefined) throw new Error("No credential was handed over.");
  if (!(PERSONAL_AUTH[harness] ?? []).includes(handedOver.auth)) {
    throw new Error(`A person's credential can't run ${harness} with ${handedOver.auth}.`);
  }
  const env = harnessEnv(task, credentialEnv(harness, handedOver.auth, handedOver.value));
  for (const name of Object.keys(env)) {
    if (name.startsWith("AWS_")) delete env[name];
  }
  return env;
}

const ECS_CREDENTIAL_VARS = [
  "AWS_CONTAINER_CREDENTIALS_RELATIVE_URI",
  "AWS_CONTAINER_CREDENTIALS_FULL_URI",
  "AWS_CONTAINER_AUTHORIZATION_TOKEN",
  "AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE",
] as const;

/**
 * The CLI's environment for a tenant BYO credential (`NIC-1554`), from a sealed BYO handoff:
 *
 * - `api-key`: injects `credentialEnv(harness, "api-key", value)` and strips ALL `AWS_*` vars so
 *   the harness cannot access LGTMoose's task role / AWS credentials.
 * - `bedrock-sts`: strips ECS container credential vars so the harness never falls back to
 *   LGTMoose's task role, injects `CLAUDE_CODE_USE_BEDROCK=1`, STS temporary credentials, and
 *   the tenant's configured `AWS_REGION` / `AWS_DEFAULT_REGION`, and un-maps LGTMoose's own
 *   Bedrock application inference profile ARNs back to base model IDs so cross-account calls
 *   never fail on LGTMoose account-owned profile ARNs.
 */
export function byoHarnessEnv(
  task: Readonly<Record<string, string | undefined>>,
  harness: string,
  handedOver: ByoHandoffPayload | undefined,
  profiles?: ModelProfiles,
): Record<string, string> {
  if (handedOver === undefined) throw new Error("No BYO credential was handed over.");
  if (handedOver.kind === "api-key") {
    const env = harnessEnv(task, credentialEnv(harness, "api-key", handedOver.value));
    for (const name of Object.keys(env)) {
      if (name.startsWith("AWS_")) delete env[name];
    }
    return env;
  }
  if (harness !== "claude-code" && harness !== "agent-sdk") {
    throw new Error(`A BYO Bedrock STS credential can't run ${harness}.`);
  }
  const env = harnessEnv(task, {
    CLAUDE_CODE_USE_BEDROCK: "1",
    AWS_ACCESS_KEY_ID: handedOver.accessKeyId,
    AWS_SECRET_ACCESS_KEY: handedOver.secretAccessKey,
    AWS_SESSION_TOKEN: handedOver.sessionToken,
    AWS_REGION: handedOver.region,
    AWS_DEFAULT_REGION: handedOver.region,
  });
  for (const name of ECS_CREDENTIAL_VARS) {
    delete env[name];
  }
  for (const [tier, variable] of Object.entries(TIER_VARIABLE) as [Tier, string][]) {
    const value = env[variable];
    if (value === undefined) continue;
    const profile = profiles?.[tier];
    if (profile !== undefined && value === profile.arn) {
      env[variable] = profile.model;
    } else if (value.startsWith("arn:")) {
      delete env[variable];
    }
  }
  return env;
}
