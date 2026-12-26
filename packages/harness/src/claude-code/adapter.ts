import { randomUUID } from "node:crypto";
import { DEFAULT_TIER_EFFORT, type EffortLevel } from "@lgtmoose/config";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  HarnessError,
  fullPrompt,
  type Harness,
  type HarnessResult,
  type HarnessRunOptions,
  type ModelTier,
  withinSetupLimit,
} from "../harness.js";
import { exitText, saveAttemptTranscript } from "../attempt.js";
import { runProcess } from "../process.js";
import { transcriptKey, type TranscriptStore } from "../transcript.js";
import { claudeAuthEnv } from "./auth.js";
import { ALLOWED_TOOLS, DISALLOWED_TOOLS, TOOLS } from "./policy.js";
import { prepareClaudeSession, removeRunHome } from "./session.js";
import { touchesAny } from "./touched.js";
import {
  MAX_AUTH_RETRIES,
  checkAnswer,
  claudeSchemaFor,
  failIfUnusable,
  findResult,
  isAuthRetry,
  resumedUsage,
  usageOf,
  withReadRetry,
  withRepair,
  type ClaudeAttempt,
} from "./stream.js";
import { withEarlierUsage } from "../usage.js";

/**
 * What the first turn of a two-turn review says. It is the same on every batch, so it stays
 * inside the cached prefix. `--json-schema` makes this turn return the schema too: an empty
 * findings list, which the second turn replaces.
 */
export const SHARED_TURN_NOTE =
  "The files to review come in the next message. Do not review yet. Return a JSON object whose findings list is empty and omit notes.";

export interface ClaudeCodeHarnessOptions {
  /** Where each attempt's stream-json transcript is saved. */
  transcripts: TranscriptStore;
  /** The `claude` binary. Defaults to `claude` on PATH. */
  binaryPath?: string;
  /** Where credentials, PATH and proxy settings come from. Defaults to `process.env`. */
  env?: Readonly<Record<string, string | undefined>>;
  /** Passed as `--max-turns`. No limit by default; the timeout still applies. */
  maxTurns?: number;
  /** Time between SIGTERM and SIGKILL on timeout. Defaults to 5 seconds. */
  killGraceMs?: number;
  /**
   * Sets `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1`, which strips credentials from the environment of
   * Bash commands and runs them in a bubblewrap sandbox. Needs `bwrap` and `socat` in the image
   * and user namespaces on the host. Off by default.
   */
  scrubSubprocessEnv?: boolean;
  /** Parent of each run's temporary home directory. Defaults to the OS temp directory. */
  tmpRoot?: string;
  /** `--effort` per tier, from the provider's `effort`. A tier left out uses `CLAUDE_EFFORT`. */
  effort?: Partial<Record<ModelTier, EffortLevel>>;
}

/**
 * Claude Code's `--effort` per tier (`DEFAULT_TIER_EFFORT`, which the dashboard shows as the
 * default). The CLI drops the flag for a model without effort support and lowers a level the
 * model doesn't have, so it's safe on every model.
 */
export const CLAUDE_EFFORT: Readonly<Record<ModelTier, EffortLevel>> = DEFAULT_TIER_EFFORT;

/** The run's effort: the provider's for the tier, else `CLAUDE_EFFORT`. A run without a tier is standard. */
export function claudeEffort(
  tier: ModelTier | undefined,
  effort: Partial<Record<ModelTier, EffortLevel>> | undefined,
): EffortLevel {
  const t = tier ?? "standard";
  return effort?.[t] ?? CLAUDE_EFFORT[t];
}

/** Stop a run whose stream-json passes this size. */
const MAX_OUTPUT_BYTES = 64 * 1024 * 1024;

/** Runs Claude Code headless (`claude -p`) with read-only tools. */
export class ClaudeCodeHarness implements Harness {
  readonly id = "claude-code";
  private readonly options: ClaudeCodeHarnessOptions;

  constructor(options: ClaudeCodeHarnessOptions) {
    this.options = options;
  }

  async run<T>(options: HarnessRunOptions<T>): Promise<HarnessResult<T>> {
    const source = this.options.env ?? process.env;
    const auth = claudeAuthEnv(source);
    const runId = options.runId ?? randomUUID();
    const home = await mkdtemp(join(this.options.tmpRoot ?? tmpdir(), "lgtmoose-claude-"));
    const keys: string[] = [];
    try {
      const session = await withinSetupLimit(
        (signal) =>
          prepareClaudeSession(home, source, auth, {
            signal,
            ...(this.options.scrubSubprocessEnv === undefined
              ? {}
              : { scrubSubprocessEnv: this.options.scrubSubprocessEnv }),
          }),
        () => removeRunHome(home),
      );
      const settings = JSON.stringify(session.settings);
      // The same on every turn, including the repair, so it doesn't change the cached prefix.
      // On an adaptive-thinking model, such as Sonnet 5.5, this CLI ignores MAX_THINKING_TOKENS:
      // it asks for adaptive thinking with the `--effort` below, so effort is what applies.
      const env =
        options.thinkingTokens === undefined
          ? session.env
          : { ...session.env, MAX_THINKING_TOKENS: String(options.thinkingTokens) };
      const effort = claudeEffort(options.tier, this.options.effort);
      const schema = claudeSchemaFor(options.schema);
      const sessionId = randomUUID();
      const secrets = auth.secrets;
      // From here, so setting up the run's home doesn't count against the time limit; setup has
      // its own (`withinSetupLimit`).
      const deadline = Date.now() + options.timeoutMs;
      // Any attempt's tool calls count: the shared-context turn's, the repair's and the read
      // retry's (`withReadRetry`).
      const deleted = options.mustSearch !== undefined;
      const mustTouch = options.mustSearch ?? options.mustTouch ?? [];
      let touched = mustTouch.length === 0;

      const call = async (
        transcriptIndex: number,
        prompt: string,
        resume: boolean,
      ): Promise<ClaudeAttempt<T>> => {
        const timeoutMs = deadline - Date.now();
        if (timeoutMs <= 0) {
          throw new HarnessError("timeout", `Timed out after ${options.timeoutMs} ms.`, {
            transcriptKeys: keys,
          });
        }
        let authRetries = 0;
        const proc = await runProcess({
          command: this.options.binaryPath ?? "claude",
          args: claudeArgs({
            model: options.model,
            effort,
            settings,
            sessionId,
            resume,
            ...(schema.json === undefined ? {} : { jsonSchema: JSON.stringify(schema.json) }),
            ...(this.options.maxTurns === undefined ? {} : { maxTurns: this.options.maxTurns }),
          }),
          cwd: options.cwd,
          env,
          input: prompt,
          timeoutMs,
          killGraceMs: this.options.killGraceMs ?? 5000,
          maxOutputBytes: MAX_OUTPUT_BYTES,
          secrets,
          onLine: (line) => {
            if (isAuthRetry(line)) authRetries++;
            return authRetries >= MAX_AUTH_RETRIES ? "kill" : undefined;
          },
        });
        const result = findResult(proc.stdout);
        const key = transcriptKey(runId, transcriptIndex);
        await saveAttemptTranscript(
          this.options.transcripts,
          key,
          proc,
          transcriptIndex,
          secrets,
          keys,
          result === undefined ? {} : usageOf(result),
        );
        touched ||= touchesAny(proc.stdout, mustTouch, deleted);
        failIfUnusable(proc, result, {
          secrets,
          keys,
          timeoutMs: options.timeoutMs,
          name: "claude",
          noResult: () =>
            `claude exited (${exitText(proc)}) without a result: ${proc.stderr.trim() || "no output"}`,
        });
        return checkAnswer(result, options.schema, secrets, keys, key);
      };

      const shared = options.shared;
      // The last attempt `withRepair` made, so the read retry comes after it.
      let last = 0;
      const attempt = async (n: number, prompt: string): Promise<ClaudeAttempt<T>> => {
        last = n;
        if (shared === undefined || shared === "") return call(n, prompt, n > 1);
        if (n > 1) return call(n + 1, prompt, true);
        const context = await call(1, sharedTurnPrompt(options) + schema.promptSuffix, false);
        if (context.kind === "invalid") {
          throw new HarnessError(
            "invalid_output",
            `The shared-context turn did not match the schema: ${context.problems}`,
            { transcriptKeys: keys, usage: context.usage },
          );
        }
        const diff = await call(2, prompt, true).catch((error: unknown) => {
          throw withEarlierUsage(error, context.usage, resumedUsage);
        });
        return { ...diff, usage: resumedUsage(context.usage, diff.usage) };
      };

      const task =
        shared === undefined || shared === ""
          ? fullPrompt(options) + schema.promptSuffix
          : options.prompt + schema.promptSuffix;
      const answered = await withRepair(attempt, task, secrets, keys);
      return await withReadRetry(answered, {
        mustTouch,
        deleted,
        touched: () => touched,
        retry: (prompt) => attempt(last + 1, prompt + schema.promptSuffix),
        secrets,
        keys,
      });
    } finally {
      await removeRunHome(home);
    }
  }
}

export interface ClaudeArgsOptions {
  model: string;
  /** Passed as `--effort`, the same on every turn so it doesn't change the cached prefix. */
  effort: EffortLevel;
  /** Inline JSON for `--settings`. */
  settings: string;
  sessionId: string;
  /** Continue `sessionId` instead of starting it. */
  resume: boolean;
  jsonSchema?: string;
  maxTurns?: number;
}

/** The command line. The prompt goes on stdin. */
export function claudeArgs(options: ClaudeArgsOptions): string[] {
  const args = [
    "-p",
    "--output-format",
    "stream-json",
    "--verbose",
    // No model (a fallback chain with no model for the tier): Claude Code's own default.
    ...(options.model.trim() === "" ? [] : ["--model", options.model]),
    "--effort",
    options.effort,
    // Only managed settings and --settings load; file tools stay inside the checkout.
    "--restricted",
    "--tools",
    TOOLS.join(","),
    "--allowedTools",
    ...ALLOWED_TOOLS,
    "--disallowedTools",
    ...DISALLOWED_TOOLS,
    "--permission-mode",
    "dontAsk",
    "--permission-prompts",
    "none",
    // No MCP servers, including any in the checkout's .mcp.json.
    "--strict-mcp-config",
    "--mcp-config",
    '{"mcpServers":{}}',
    "--settings",
    options.settings,
    "--disable-slash-commands",
  ];
  if (options.resume) args.push("--resume", options.sessionId);
  else args.push("--session-id", options.sessionId);
  if (options.jsonSchema !== undefined) args.push("--json-schema", options.jsonSchema);
  if (options.maxTurns !== undefined) args.push("--max-turns", String(options.maxTurns));
  return args;
}

/** Turn 1: the trusted rules, the shared context, and the note that the diff comes next. */
function sharedTurnPrompt(options: HarnessRunOptions<unknown>): string {
  const body = `${options.shared ?? ""}\n\n${SHARED_TURN_NOTE}`;
  return options.system === undefined ? body : `${options.system}\n\n${body}`;
}
