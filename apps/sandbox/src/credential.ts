import { GOOGLE_CREDENTIALS_JSON } from "@lgtmoose/harness";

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
    case "cursor-agent/api-key":
    case "cursor-agent/service-account":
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

/**
 * The CLI's environment for a PR author's own token (NIC-1230): as `harnessEnv`, with no AWS
 * variable at all. An OAuth-token run needs no AWS credentials, and the personal sandbox's task
 * role may decrypt handoffs: the CLI, and anything it starts, must never reach it. The sandbox
 * process decrypts the handoff itself before the CLI starts.
 */
export function personalHarnessEnv(
  task: Readonly<Record<string, string | undefined>>,
  token: string | undefined,
): Record<string, string> {
  const env = harnessEnv(task, credentialEnv("claude-code", "oauth-token", token));
  for (const name of Object.keys(env)) {
    if (name.startsWith("AWS_")) delete env[name];
  }
  return env;
}
