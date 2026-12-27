import { modelProfilesSchema, type ModelProfiles } from "@lgtmoose/config";
import { EFFORT_ENV, EFFORT_LEVELS, type EffortLevel, type ModelTier } from "@lgtmoose/harness";

/**
 * What the sandbox task reads from its environment. The Workflow stack sets the provider and the
 * proxy on the task definition; the review state machine adds `LGTMOOSE_BATCH_URLS` and
 * `LGTMOOSE_REQUEST_FIGURES` per task.
 * The task role has no S3 access: that one presigned URL leads to the batch's others.
 */
export interface SandboxEnv {
  /** The model provider this task definition was built for. */
  providerId: string;
  /** Where HTTPS to model APIs goes: the egress proxy. */
  httpsProxy: string;
  /** The provider's harness, such as `claude-code`. */
  harness: string;
  /** The provider's auth method, such as `oauth-token`. */
  auth: string;
  /** A presigned GET for the batch's `urls.json`. */
  batchUrls: string;
  /**
   * `LGTMOOSE_MODEL`: this provider's model, set on its task definition; `default` (read as
   * empty) for the harness's default. Undefined when the variable isn't set: the batch input's
   * model is used.
   */
  model?: string;
  /**
   * `LGTMOOSE_FAST_MODEL`: this provider's fast-tier model, for the reply judge; `default` (read
   * as empty) for the harness's own choice. Undefined when unset.
   */
  fastModel?: string;
  /** `LGTMOOSE_THINKING_TOKENS`: the standard tier's thinking cap. Undefined when unset. */
  thinkingTokens?: number;
  /** `LGTMOOSE_FAST_THINKING_TOKENS`: the fast tier's thinking cap. Undefined when unset. */
  fastThinkingTokens?: number;
  /**
   * Effort per tier (Claude Code's `--effort`, Codex's reasoning effort), from `LGTMOOSE_FAST_EFFORT`, `LGTMOOSE_EFFORT` (standard)
   * and `LGTMOOSE_DEEP_EFFORT`. Undefined when none is set to a level: the harness's defaults.
   */
  effort?: Partial<Record<ModelTier, EffortLevel>>;
  /**
   * `LGTMOOSE_CREDENTIAL_SOURCE`: `handoff` on the task definition for PR authors' own tokens
   * (NIC-1230), whose credential comes from the batch's sealed handoff, never the environment.
   * Undefined: the provider's credential, from `LGTMOOSE_PROVIDER_CREDENTIAL`.
   */
  credentialSource?: "handoff";
  /**
   * `LGTMOOSE_MODEL_PROFILES` (JSON): each Bedrock tier's tagged application inference profile
   * and the deploy config's model it copies (NIC-1500). Undefined when unset.
   */
  profiles?: ModelProfiles;
  /**
   * `LGTMOOSE_BYO_HANDOFF`: `1` on multi-tenant Cloud sandbox tasks (NIC-1554), enabling sealed
   * per-batch BYO credential handoff decryption when `urls.handoff` is present while still
   * falling back to shared Cloud pool credentials when `urls.handoff` is absent.
   */
  byoHandoff?: true;
  /**
   * `LGTMOOSE_REQUEST_FIGURES`: `1` from a state machine or compose runner whose readers know the
   * figures about requests in a batch output (NIC-2612). It comes with each batch, never from the
   * task definition: this image can run before the control side is updated.
   */
  requestFigures?: true;
}

/** `LGTMOOSE_MODEL_PROFILES`, or undefined when unset. Anything else it holds throws. */
function readProfiles(raw: string | undefined): ModelProfiles | undefined {
  const text = raw?.trim() ?? "";
  if (text === "") return undefined;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error("LGTMOOSE_MODEL_PROFILES isn't valid JSON.");
  }
  const parsed = modelProfilesSchema.safeParse(value);
  if (!parsed.success) throw new Error("LGTMOOSE_MODEL_PROFILES isn't a profile per tier.");
  return parsed.data;
}

/** `LGTMOOSE_MODEL`'s value for the harness's default model. */
export const DEFAULT_MODEL = "default";

const VARIABLES = {
  providerId: "LGTMOOSE_PROVIDER",
  httpsProxy: "HTTPS_PROXY",
  harness: "LGTMOOSE_HARNESS",
  auth: "LGTMOOSE_AUTH",
  batchUrls: "LGTMOOSE_BATCH_URLS",
} as const satisfies Record<
  Exclude<
    keyof SandboxEnv,
    | "model"
    | "fastModel"
    | "thinkingTokens"
    | "fastThinkingTokens"
    | "effort"
    | "credentialSource"
    | "profiles"
    | "byoHandoff"
    | "requestFigures"
  >,
  string
>;

/** Reads the sandbox task's settings, or says which variables are missing (blank counts). */
export function readSandboxEnv(
  env: Readonly<Record<string, string | undefined>>,
): SandboxEnv | { missing: string[] } {
  const missing = Object.values(VARIABLES).filter((name) => !env[name]?.trim());
  if (missing.length > 0) return { missing };
  const read = (name: string) => env[name]?.trim() ?? "";
  const model = env.LGTMOOSE_MODEL?.trim();
  const fastModel = env.LGTMOOSE_FAST_MODEL?.trim();
  const cap = (name: string) => {
    const raw = env[name]?.trim();
    if (raw === undefined || raw === "") return undefined;
    const parsed = Number(raw);
    return Number.isInteger(parsed) && parsed >= 1024 ? parsed : undefined;
  };
  const thinkingTokens = cap("LGTMOOSE_THINKING_TOKENS");
  const fastThinkingTokens = cap("LGTMOOSE_FAST_THINKING_TOKENS");
  const effort: Partial<Record<ModelTier, EffortLevel>> = {};
  for (const [tier, name] of Object.entries(EFFORT_ENV) as [ModelTier, string][]) {
    const level = env[name]?.trim();
    const known = EFFORT_LEVELS.find((candidate) => candidate === level);
    if (known !== undefined) effort[tier] = known;
  }
  const profiles = readProfiles(env.LGTMOOSE_MODEL_PROFILES);
  return {
    providerId: read(VARIABLES.providerId),
    httpsProxy: read(VARIABLES.httpsProxy),
    harness: read(VARIABLES.harness),
    auth: read(VARIABLES.auth),
    batchUrls: read(VARIABLES.batchUrls),
    ...(model === undefined || model === "" ? {} : { model: model === DEFAULT_MODEL ? "" : model }),
    ...(fastModel === undefined || fastModel === ""
      ? {}
      : { fastModel: fastModel === DEFAULT_MODEL ? "" : fastModel }),
    ...(thinkingTokens === undefined ? {} : { thinkingTokens }),
    ...(fastThinkingTokens === undefined ? {} : { fastThinkingTokens }),
    ...(Object.keys(effort).length === 0 ? {} : { effort }),
    ...(env.LGTMOOSE_CREDENTIAL_SOURCE?.trim() === "handoff"
      ? { credentialSource: "handoff" as const }
      : {}),
    ...(profiles === undefined ? {} : { profiles }),
    ...(env.LGTMOOSE_BYO_HANDOFF?.trim() === "1" ? { byoHandoff: true as const } : {}),
    ...(env.LGTMOOSE_REQUEST_FIGURES?.trim() === "1" ? { requestFigures: true as const } : {}),
  };
}
