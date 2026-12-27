import { HARNESS_SETUP_TIMEOUT_MS } from "@lgtmoose/config";
import type { z } from "zod";

export interface HarnessRunOptions<T> {
  /**
   * The full task for the model. Sent on stdin, never on the command line, except to
   * grok-build: its CLI takes the prompt only as an argument, so a prompt that fits in one
   * goes there, and a longer one goes in a task file the model reads. That's acceptable because a
   * sandbox task is single-tenant: the only other processes that could read its argv are the
   * CLI's own, and the prompt is PR content, not a secret. The credential never goes on argv.
   */
  prompt: string;
  /**
   * Instructions that are the same on every batch (the role's rules and rule packs). The
   * agent-sdk harness sends them as a cached system prompt; the CLI harnesses put them before
   * `prompt` (see `fullPrompt`).
   */
  system?: string;
  /**
   * Untrusted context that is the same on every batch of a run (conventions, the pull request
   * and its general comments). CLI harnesses put it between `system` and `prompt`. Claude Code
   * sends it as its own turn, then resumes the session with `prompt`, so the next batch reads
   * it from the prompt cache instead of writing it again.
   */
  shared?: string;
  /** The checkout to review. The model can read only inside it. */
  cwd: string;
  /** What the model must return. Its output is parsed and validated with this. */
  schema: z.ZodType<T>;
  /** Model name or alias, passed to the CLI as is. */
  model: string;
  /**
   * Deadline for the whole run, the repair retry included. It starts once the run is set up, so
   * it covers the model's run; setup has its own limit (`HARNESS_SETUP_TIMEOUT_MS`).
   */
  timeoutMs: number;
  /** Groups the transcripts of this run. A random UUID when omitted. */
  runId?: string;
  /**
   * How hard the run should think, for harnesses that map it to a model or reasoning effort
   * (see `MODEL_TIERS`). `model` still wins when the harness gets one.
   */
  tier?: ModelTier;
  /**
   * Cap on thinking tokens. Claude Code and the Agent SDK send it as `MAX_THINKING_TOKENS`,
   * which that CLI ignores on adaptive-thinking models, such as Sonnet 5.5: there `effort`
   * applies. Unset keeps the model's own thinking. Codex and Grok Build ignore it.
   */
  thinkingTokens?: number;
  /**
   * Review batches only: the batch's changed files the model must touch, as paths relative to
   * `cwd`. When a run's Read, Grep, Glob and Bash calls name none of them (see `touchesAny`),
   * Claude Code and the Agent SDK resume it once with a turn that names them
   * (`withReadRetry`), and fail it as `shallow` if that turn touches none of them either. The
   * check reads only their tool-call events: Codex and Grok Build runs aren't checked. Unset or
   * empty: no check.
   */
  mustTouch?: readonly string[];
  /**
   * In place of `mustTouch` when there is nothing to open: deleted files, one of which a Grep,
   * Glob or Bash call must name (`searchNames`). The same retry and `shallow` failure follow.
   */
  mustSearch?: readonly string[];
}

/**
 * The task for a harness without a separate system prompt: `system`, then `shared`, then
 * `prompt`, skipping whichever were left out.
 */
export function fullPrompt(
  options: Pick<HarnessRunOptions<unknown>, "prompt" | "system" | "shared">,
): string {
  return [options.system, options.shared, options.prompt]
    .filter((part) => part !== undefined && part !== "")
    .join("\n\n");
}

/** Model tiers from the deploy config: cheap and quick, the default, and the strongest. */
export const MODEL_TIERS = ["fast", "standard", "deep"] as const;
export type ModelTier = (typeof MODEL_TIERS)[number];

export interface HarnessUsage {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  costUsd?: number;
  /**
   * Requests the model answered, as far as the harness lists them: Claude Code leaves out the ones
   * it makes to compact its own context. Unset, like the two below, when it lists none.
   */
  modelCalls?: number;
  /** Input tokens of the first of those requests, cached ones included. */
  firstRequestTokens?: number;
  /** Input tokens of the largest of those requests, cached ones included. */
  largestContextTokens?: number;
}

export interface HarnessResult<T> {
  output: T;
  usage?: HarnessUsage;
  /** Where the transcript of the attempt that produced `output` was saved. */
  transcriptKey: string;
  /** Every attempt's transcript, in order. More than one after a repair retry. */
  transcriptKeys?: string[];
}

/** Runs one agent CLI on one batch. */
export interface Harness {
  readonly id: string;
  run<T>(options: HarnessRunOptions<T>): Promise<HarnessResult<T>>;
}

/**
 * Why a run failed:
 * - `timeout`: the deadline passed and the process tree was killed.
 * - `invalid_output`: the output failed validation twice, or it contained a credential.
 * - `process`: the CLI failed to start, exited with an error or reported one.
 * - `auth`: no usable model credential, or the model API rejected it.
 * - `transcript`: the run finished but its transcript couldn't be saved.
 * - `rate_limit`: the provider is throttling requests; the same credential works again soon.
 * - `plan_limit`: the plan's usage or spend limit is used up; try another provider.
 * - `input_too_large`: this harness can't take a prompt that big (grok-build's task-file cap);
 *   another provider may.
 * - `shallow`: a review batch answered without a tool call that touches any of its changed
 *   files (`HarnessRunOptions.mustTouch`), and the read retry (`withReadRetry`) didn't end in a
 *   valid answer from a run that touched one; another provider may read them. Also any Codex
 *   run whose commands all failed because its command sandbox couldn't start.
 *
 * The fallback chain moves to the next provider on `auth`, `rate_limit`, `plan_limit`,
 * `input_too_large` and `shallow`, and cools a provider down for the first three only.
 */
export type HarnessErrorKind =
  | "timeout"
  | "invalid_output"
  | "process"
  | "auth"
  | "transcript"
  | "rate_limit"
  | "plan_limit"
  | "input_too_large"
  | "shallow";

/** Whether a turn reported any usage. Some CLIs print zeros when they had no figures. */
export function hasUsage(usage: HarnessUsage | undefined): boolean {
  return Object.values(usage ?? {}).some((value) => (value ?? 0) > 0);
}

/** A failed run. Callers fail the batch. The message never contains a credential. */
export class HarnessError extends Error {
  readonly kind: HarnessErrorKind;
  /** Transcripts saved before the failure, if any. */
  readonly transcriptKeys: readonly string[];
  /** For `rate_limit` and `plan_limit`: how long until the limit resets, when the CLI said. */
  readonly retryAfterSeconds: number | undefined;
  /** For `rate_limit` and `plan_limit`: when the limit resets, as the CLI wrote it. */
  readonly resetsAt: string | undefined;
  /**
   * The CLI refreshed its credential during the run, but handing it back to the credential
   * broker failed (the error). A rotated token may now be lost: alert, the credential may need
   * a new sign-in.
   */
  readonly authHandBackError: unknown;
  /**
   * What the failed run had used, so a paid attempt is still recorded, whatever the kind: summed
   * over every turn that printed its usage, each counted once (for Codex, the thread's total).
   * It leaves out a turn that was cut off, by a timeout for example: the CLIs print usage when a
   * turn ends. Unset when no turn printed any, or only zeros.
   */
  readonly usage: HarnessUsage | undefined;

  constructor(
    kind: HarnessErrorKind,
    message: string,
    options: {
      transcriptKeys?: readonly string[];
      cause?: unknown;
      retryAfterSeconds?: number;
      resetsAt?: string;
      authHandBackError?: unknown;
      usage?: HarnessUsage;
    } = {},
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "HarnessError";
    this.kind = kind;
    this.transcriptKeys = options.transcriptKeys ?? [];
    this.retryAfterSeconds = options.retryAfterSeconds;
    this.resetsAt = options.resetsAt;
    this.authHandBackError = options.authHandBackError;
    this.usage = hasUsage(options.usage) ? options.usage : undefined;
  }
}

/** The same failure with other `usage` or a hand-back error: a HarnessError is read-only. */
export function copyHarnessError(
  error: HarnessError,
  changes: { usage?: HarnessUsage; authHandBackError?: unknown },
): HarnessError {
  const usage = changes.usage ?? error.usage;
  return new HarnessError(error.kind, error.message, {
    transcriptKeys: error.transcriptKeys,
    cause: error.cause,
    ...(error.retryAfterSeconds === undefined
      ? {}
      : { retryAfterSeconds: error.retryAfterSeconds }),
    ...(error.resetsAt === undefined ? {} : { resetsAt: error.resetsAt }),
    ...(usage === undefined ? {} : { usage }),
    authHandBackError: changes.authHandBackError ?? error.authHandBackError,
  });
}

/**
 * Runs a harness's setup, failing as `timeout` once it takes longer than
 * `HARNESS_SETUP_TIMEOUT_MS`, so a slow setup can't outlast the sandbox's outer limits. The run's
 * own time limit starts after it.
 *
 * A setup can't be stopped, so one past the limit runs on while the run cleans up. `setup` gets a
 * signal that's aborted at the limit: check it before writing a credential. `cleanUp` runs again
 * once an abandoned setup settles, for anything it wrote after the run's own cleanup; it must
 * not throw.
 */
export async function withinSetupLimit<T>(
  setup: (signal: AbortSignal) => Promise<T>,
  cleanUp: () => Promise<void>,
): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(
        new HarnessError(
          "timeout",
          `Setting up the run took longer than ${HARNESS_SETUP_TIMEOUT_MS} ms.`,
        ),
      );
    }, HARNESS_SETUP_TIMEOUT_MS);
  });
  const running = setup(controller.signal);
  try {
    return await Promise.race([running, limit]);
  } finally {
    clearTimeout(timer);
    if (controller.signal.aborted) {
      const again = (): Promise<void> => cleanUp();
      void running.then(again, again);
    }
  }
}
