/**
 * @lgtmoose/harness: runs a vendor's agent CLI headless on one review batch. The model gets
 * read-only tools on the checkout and returns JSON, which is validated with zod.
 */
export {
  HarnessError,
  MODEL_TIERS,
  fullPrompt,
  type Harness,
  type HarnessErrorKind,
  type HarnessResult,
  type HarnessRunOptions,
  type HarnessUsage,
  type ModelTier,
} from "./harness.js";
export {
  DEFAULT_COOLDOWN_MS,
  FallbackHarness,
  MemoryCooldownStore,
  summarizeUsage,
  type ChainProvider,
  type CooldownReason,
  type CooldownStore,
  type FallbackHarnessOptions,
  type FallbackResult,
  type ProviderAttempt,
  type ProviderUsageSummary,
} from "./fallback.js";
export {
  MemoryTranscriptStore,
  S3TranscriptStore,
  transcriptKey,
  type S3Sender,
  type S3TranscriptStoreOptions,
  type TranscriptStore,
} from "./transcript.js";
export {
  ClaudeCodeHarness,
  claudeArgs,
  CLAUDE_EFFORT,
  claudeEffort,
  type ClaudeArgsOptions,
  type ClaudeCodeHarnessOptions,
} from "./claude-code/adapter.js";
export { classifyClaudeFailure } from "./claude-code/stream.js";
export { EFFORT_ENV, EFFORT_LEVELS, type EffortLevel } from "@lgtmoose/config";
export {
  GOOGLE_CREDENTIALS_JSON,
  claudeAuthEnv,
  type ClaudeAuthEnv,
  type ClaudeAuthMethod,
} from "./claude-code/auth.js";
export {
  AgentSdkHarness,
  gitGuardHook,
  type AgentQuery,
  type AgentSdkHarnessOptions,
} from "./agent-sdk/adapter.js";
export {
  ALLOWED_TOOLS,
  DISALLOWED_TOOLS,
  isAllowedGitCommand,
  TOOLS,
} from "./claude-code/policy.js";
export {
  CODEX_DISABLED_FEATURES,
  CODEX_EFFORT_LEVELS,
  CODEX_REASONING_EFFORT,
  CodexHarness,
  codexArgs,
  codexReasoningEffort,
  type CodexArgsOptions,
  type CodexHarnessOptions,
} from "./codex/adapter.js";
export type { CodexReadCheck } from "./codex/read-check.js";
export { authJsonSecrets, codexAuth, type CodexAuth, type CodexAuthMethod } from "./codex/auth.js";
export {
  classifyFailure,
  classifyMachineSignals,
  classifyReportedFailure,
  isGenericError,
  limitTimes,
  type LimitFailure,
} from "./limits.js";
export { HeadTail } from "./headtail.js";
export { StreamRedactor } from "./redact.js";
export {
  GrokBuildHarness,
  grokBuildArgs,
  MAX_GROK_BUILD_ARG_PROMPT_BYTES,
  MAX_GROK_BUILD_PROMPT_BYTES,
  type GrokBuildArgsOptions,
  type GrokBuildHarnessOptions,
} from "./grok-build/adapter.js";
export { grokBuildAuth, type GrokBuildAuth, type GrokBuildAuthMethod } from "./grok-build/auth.js";
export {
  GROK_BUILD_DENIED_TOOLS,
  grokBuildPermissions,
  DENIED_ROOTS,
} from "./grok-build/policy.js";
export { classifyGrokBuildFailure } from "./grok-build/result.js";
export { statusesIn } from "./status.js";
export {
  GROK_BUILD_SKIPPED_DIRS,
  GROK_BUILD_SKIPPED_FILES,
  copyWorkspace,
} from "./grok-build/workspace.js";
export { isInside } from "./paths.js";
export {
  isGone,
  isUnreadable,
  joinBytes,
  walkTree,
  type TreeEntry,
  type WalkOptions,
} from "./tree.js";
export {
  CLAUDE_CODE_VERSION,
  CODEX_VERSION,
  GROK_BUILD_SHA256,
  GROK_BUILD_VERSION,
} from "./version.js";
