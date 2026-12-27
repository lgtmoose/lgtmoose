import { randomUUID } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
// Types only, so nothing loads the SDK until a run imports it.
import type { HookCallbackMatcher, Options, SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import type { EffortLevel } from "@lgtmoose/config";
import { saveAttemptTranscript } from "../attempt.js";
import {
  HarnessError,
  type Harness,
  type HarnessResult,
  type HarnessRunOptions,
  type ModelTier,
  withinSetupLimit,
} from "../harness.js";
import type { ProcessResult } from "../process.js";
import { redact } from "../redact.js";
import { transcriptKey, type TranscriptStore } from "../transcript.js";
import { claudeAuthEnv, type ClaudeAuthEnv } from "../claude-code/auth.js";
import {
  ALLOWED_TOOLS,
  DISALLOWED_TOOLS,
  isAllowedGitCommand,
  TOOLS,
} from "../claude-code/policy.js";
import { claudeEffort } from "../claude-code/adapter.js";
import { prepareClaudeSession, removeRunHome } from "../claude-code/session.js";
import { touchesAny } from "../claude-code/touched.js";
import {
  MAX_AUTH_RETRIES,
  asResult,
  checkAnswer,
  claudeSchemaFor,
  failIfUnusable,
  isAuthRetryMessage,
  requestsOf,
  usageOf,
  withReadRetry,
  withRepair,
  type ClaudeAttempt,
  type ResultEvent,
} from "../claude-code/stream.js";

/** The Agent SDK's `query`, injectable so tests can run without the CLI. */
export type AgentQuery = (params: {
  prompt: string;
  options: Options;
}) => AsyncIterable<SDKMessage>;

export interface AgentSdkHarnessOptions {
  /** Where each attempt's messages are saved, one JSON object per line. */
  transcripts: TranscriptStore;
  /**
   * The Claude Code binary the SDK runs. Defaults to the one the SDK bundles; the sandbox passes
   * the pinned `claude` it installs (`CLAUDE_CODE_VERSION`), the same version the SDK tracks.
   */
  binaryPath?: string;
  /** Where credentials, PATH and proxy settings come from. Defaults to `process.env`. */
  env?: Readonly<Record<string, string | undefined>>;
  /** No limit by default; the timeout still applies. */
  maxTurns?: number;
  /** As `ClaudeCodeHarnessOptions.scrubSubprocessEnv`: strips credentials from Bash commands. */
  scrubSubprocessEnv?: boolean;
  /** Parent of each run's temporary home directory. Defaults to the OS temp directory. */
  tmpRoot?: string;
  /** As `ClaudeCodeHarnessOptions.effort`: `--effort` per tier over `CLAUDE_EFFORT`. */
  effort?: Partial<Record<ModelTier, EffortLevel>>;
  /** Defaults to the SDK's `query`. */
  query?: AgentQuery;
}

/** Stop a run whose messages pass this size. */
const MAX_OUTPUT_BYTES = 64 * 1024 * 1024;
/** Kept from the CLI's stderr for errors and transcripts. */
const MAX_STDERR_CHARS = 64 * 1024;
/** How long the CLI may take to save the session and exit once the result is in. */
const RESULT_GRACE_MS = 5000;

/**
 * Runs a review through the Claude Agent SDK with the same read-only policy as the claude-code
 * harness: only Read, Grep, Glob and Bash exist, `dontAsk` refuses anything not allowed, the
 * file tools stay inside the checkout (`--restricted`), and every Bash call goes through the
 * git guard, both as the settings hook and as an in-process PreToolUse hook. On top of the
 * CLI harness it takes `system` as a cached system prompt.
 *
 * Auth: an API key, Bedrock (the task role) or Vertex. Not a Claude subscription: Anthropic's
 * terms don't allow claude.ai sign-in for products built on the Agent SDK.
 */
export class AgentSdkHarness implements Harness {
  readonly id = "agent-sdk";
  private readonly options: AgentSdkHarnessOptions;

  constructor(options: AgentSdkHarnessOptions) {
    this.options = options;
  }

  async run<T>(options: HarnessRunOptions<T>): Promise<HarnessResult<T>> {
    const source = this.options.env ?? process.env;
    const auth = sdkAuth(source);
    const runId = options.runId ?? randomUUID();
    const home = await mkdtemp(join(this.options.tmpRoot ?? tmpdir(), "lgtmoose-agent-sdk-"));
    const keys: string[] = [];
    const secrets = auth.secrets;
    try {
      const { query, session } = await withinSetupLimit(
        async (signal) => ({
          // Loaded on first use, so importing the harness package doesn't load the SDK.
          query: this.options.query ?? (await loadQuery()),
          session: await prepareClaudeSession(home, source, auth, {
            signal,
            ...(this.options.scrubSubprocessEnv === undefined
              ? {}
              : { scrubSubprocessEnv: this.options.scrubSubprocessEnv }),
          }),
        }),
        () => removeRunHome(home),
      );
      const { json, promptSuffix } = claudeSchemaFor(options.schema);
      const outputFormat =
        json === undefined ? undefined : { type: "json_schema" as const, schema: json };
      const sessionId = randomUUID();
      // The SDK passes it to the CLI as `--effort`, the same on every attempt.
      const effort = claudeEffort(options.tier, this.options.effort);
      // From here, so loading the SDK and setting up the run's home don't count against the
      // time limit; setup has its own (`withinSetupLimit`).
      const deadline = Date.now() + options.timeoutMs;
      // Any attempt's tool calls count: the repair's and the read retry's (`withReadRetry`).
      const deleted = options.mustSearch !== undefined;
      const mustTouch = options.mustSearch ?? options.mustTouch ?? [];
      let touched = mustTouch.length === 0;
      // The last attempt `withRepair` made, so the read retry comes after it.
      let last = 0;

      const attempt = async (n: number, prompt: string): Promise<ClaudeAttempt<T>> => {
        last = n;
        const timeoutMs = deadline - Date.now();
        if (timeoutMs <= 0) {
          throw new HarnessError("timeout", `Timed out after ${options.timeoutMs} ms.`, {
            transcriptKeys: keys,
          });
        }
        const sdkOptions: Options = {
          cwd: options.cwd,
          ...(options.model.trim() === "" ? {} : { model: options.model }),
          effort,
          // Claude Code's own prompt, as `claude -p` gets, with `system` appended. Without the
          // per-run sections (working directory, git status), which go in the first user
          // message instead, it stays the same across runs and is read from the prompt cache.
          systemPrompt: {
            type: "preset",
            preset: "claude_code",
            excludeDynamicSections: true,
            ...(options.system === undefined ? {} : { append: options.system }),
          },
          ...(outputFormat === undefined ? {} : { outputFormat }),
          ...(this.options.binaryPath === undefined
            ? {}
            : { pathToClaudeCodeExecutable: this.options.binaryPath }),
          ...(this.options.maxTurns === undefined ? {} : { maxTurns: this.options.maxTurns }),
          ...(n > 1 ? { resume: sessionId } : { sessionId }),
          // Sets the same `MAX_THINKING_TOKENS` as the CLI harness and passes no `thinking`
          // option; the CLI ignores it on adaptive-thinking models such as Sonnet 5.5, where
          // effort applies.
          env:
            options.thinkingTokens === undefined
              ? session.env
              : { ...session.env, MAX_THINKING_TOKENS: String(options.thinkingTokens) },
          tools: TOOLS,
          allowedTools: ALLOWED_TOOLS,
          disallowedTools: DISALLOWED_TOOLS,
          permissionMode: "dontAsk",
          permissionPrompts: "none",
          // No settings files from the checkout or anywhere else; only the run's own layer.
          settingSources: [],
          settings: session.settings,
          // No MCP servers, including any in the checkout's .mcp.json.
          strictMcpConfig: true,
          mcpServers: {},
          hooks: { PreToolUse: [gitGuardHook()] },
          // Confines the file tools to the checkout, and no slash commands, as `claudeArgs`.
          extraArgs: { restricted: null, "disable-slash-commands": null },
        };
        const run = await collect(query, prompt, sdkOptions, timeoutMs, secrets);
        const key = transcriptKey(runId, n);
        const { result } = run;
        await saveAttemptTranscript(
          this.options.transcripts,
          key,
          run.proc,
          n,
          secrets,
          keys,
          result === undefined ? {} : usageOf(result),
        );
        touched ||= touchesAny(run.proc.stdout, mustTouch, deleted);
        failIfUnusable(run.proc, result, {
          secrets,
          keys,
          timeoutMs: options.timeoutMs,
          name: "The Agent SDK run",
          noResult: () => noResultDetail(run),
        });
        return checkAnswer(result, options.schema, secrets, keys, key);
      };

      // `system` goes in the system prompt, not the user turn. `shared` is untrusted PR
      // content, so it stays in the user turn, ahead of this batch's diff.
      const user =
        options.shared === undefined || options.shared === ""
          ? options.prompt
          : `${options.shared}\n\n${options.prompt}`;
      const answered = await withRepair(attempt, user + promptSuffix, secrets, keys);
      return await withReadRetry(answered, {
        mustTouch,
        deleted,
        touched: () => touched,
        retry: (prompt) => attempt(last + 1, prompt + promptSuffix),
        secrets,
        keys,
      });
    } finally {
      await removeRunHome(home);
    }
  }
}

/** The SDK's `query`, loaded on first use. A broken install fails like a CLI that won't start. */
async function loadQuery(): Promise<AgentQuery> {
  try {
    return (await import("@anthropic-ai/claude-agent-sdk")).query as AgentQuery;
  } catch (error) {
    const why = error instanceof Error ? error.message : String(error);
    throw new HarnessError("process", `Could not load the Claude Agent SDK: ${why}`);
  }
}

/** The SDK's credential: never a claude.ai OAuth token (see `AgentSdkHarness`). */
function sdkAuth(source: Readonly<Record<string, string | undefined>>): ClaudeAuthEnv {
  const auth = claudeAuthEnv(source);
  if (auth.method === "oauth_token") {
    throw new HarnessError(
      "auth",
      "The agent-sdk harness takes an API key, Bedrock or Vertex, not a Claude subscription token. Use the claude-code harness for that.",
    );
  }
  return auth;
}

/**
 * The git guard as an in-process PreToolUse hook: every Bash call must be a plain `git diff`,
 * `git log` or `git show` (`isAllowedGitCommand`). A second copy of the settings hook, so the
 * policy holds even if the settings layer didn't load.
 */
export function gitGuardHook(): HookCallbackMatcher {
  return {
    matcher: "Bash",
    hooks: [
      async (input) => {
        const command =
          input.hook_event_name === "PreToolUse" &&
          typeof (input.tool_input as { command?: unknown } | null)?.command === "string"
            ? (input.tool_input as { command: string }).command
            : undefined;
        if (command !== undefined && isAllowedGitCommand(command)) return {};
        return {
          hookSpecificOutput: {
            hookEventName: "PreToolUse",
            permissionDecision: "deny",
            permissionDecisionReason:
              "Only plain `git diff`, `git log` and `git show` run in a review.",
          },
        };
      },
    ],
  };
}

interface CollectedRun {
  proc: ProcessResult;
  /** The last result message, if one arrived. */
  result?: ResultEvent;
  /** The SDK threw, or the run was stopped: why. */
  error?: unknown;
}

/**
 * Runs one query and collects its messages as JSON lines, the same shape as the CLI's
 * stream-json, so the claude-code stream helpers read it. Stops it at the deadline or when its
 * output passes `MAX_OUTPUT_BYTES`.
 */
async function collect(
  query: AgentQuery,
  prompt: string,
  options: Options,
  timeoutMs: number,
  secrets: readonly string[],
): Promise<CollectedRun> {
  const controller = new AbortController();
  let stopped: ProcessResult["stopped"];
  let result: ResultEvent | undefined;
  const timer = setTimeout(() => {
    // An answer that arrived before the deadline counts, even if the SDK hadn't finished.
    if (result === undefined) stopped = "timeout";
    controller.abort();
  }, timeoutMs);
  let stderr = "";
  const lines: string[] = [];
  let bytes = 0;
  let authRetries = 0;
  let grace: ReturnType<typeof setTimeout> | undefined;
  let error: unknown;
  try {
    const messages = query({
      prompt,
      options: {
        ...options,
        abortController: controller,
        stderr: (data) => {
          if (stderr.length < MAX_STDERR_CHARS)
            stderr += data.slice(0, MAX_STDERR_CHARS - stderr.length);
        },
      },
    });
    for await (const message of messages) {
      const line = JSON.stringify(message);
      bytes += Buffer.byteLength(line) + 1;
      lines.push(line);
      const event = message.type === "result" ? asResult(message) : undefined;
      if (event !== undefined && result === undefined) {
        // The result ends the turn. Let the CLI save the session (a repair turn resumes it,
        // cost included) and exit, but don't wait on a slow shutdown.
        grace = setTimeout(() => controller.abort(), RESULT_GRACE_MS);
      }
      result = event ?? result;
      // An answer that's in counts, even if it took the output past the limit.
      if (bytes > MAX_OUTPUT_BYTES && result === undefined) {
        stopped = "output_limit";
        controller.abort();
        break;
      }
      // As the claude-code harness does: retries the credential caused won't get better.
      if (isAuthRetryMessage(message) && ++authRetries >= MAX_AUTH_RETRIES) {
        stopped = "requested";
        controller.abort();
        break;
      }
    }
  } catch (caught) {
    // An abort once the answer is in is how a slow shutdown ends, not a failure.
    if (result === undefined) error = caught;
  } finally {
    clearTimeout(timer);
    clearTimeout(grace);
  }
  const stdout = lines.length === 0 ? "" : `${lines.join("\n")}\n`;
  return {
    proc: {
      stdout,
      stderr: redact(stderr, secrets),
      exitCode: error === undefined && stopped === undefined ? 0 : 1,
      signal: null,
      ...(stopped === undefined ? {} : { stopped }),
    },
    ...(result === undefined ? {} : { result: { ...result, requests: requestsOf(lines) } }),
    ...(error === undefined ? {} : { error }),
  };
}

/** Why a run ended without a result: the SDK's error and the CLI's stderr, which says more. */
function noResultDetail(run: CollectedRun): string {
  const parts = [
    run.error instanceof Error ? run.error.message : undefined,
    run.proc.stderr.trim() || undefined,
  ].filter((part) => part !== undefined);
  return `The Agent SDK run ended without a result: ${parts.join(": ") || "no output"}`;
}
