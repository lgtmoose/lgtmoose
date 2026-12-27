import { randomUUID } from "node:crypto";
import { access, lstat, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { parseAnswer, repairPrompt, schemaJson, schemaPromptSuffix, truncate } from "../answer.js";
import { exitText, saveAttemptTranscript, success } from "../attempt.js";
import { isolatedEnv, networkEnv } from "../env.js";
import {
  HarnessError,
  fullPrompt,
  type Harness,
  type HarnessResult,
  type HarnessRunOptions,
  type HarnessUsage,
  type ModelTier,
  withinSetupLimit,
} from "../harness.js";
import { runProcess, type ProcessResult } from "../process.js";
import { redact, valueContainsSecret } from "../redact.js";
import { transcriptKey, type TranscriptStore } from "../transcript.js";
import { addUsage, withEarlierUsage } from "../usage.js";
import { GROK_BUILD_VERSION } from "../version.js";
import { classifyReportedFailure } from "../limits.js";
import { grokBuildAuth } from "./auth.js";
import { grokBuildCliConfig } from "./policy.js";
import {
  classifyGrokBuildFailure,
  grokBuildActionRequired,
  grokBuildUsage,
  findGrokBuildResult,
  isGrokBuildKeyRefusal,
  type GrokBuildResult,
} from "./result.js";
import { copyWorkspace, type WorkspaceCopy } from "./workspace.js";

export interface GrokBuildHarnessOptions {
  /** Where each attempt's output is saved. */
  transcripts: TranscriptStore;
  /**
   * The `agent` binary. Defaults to `agent` on PATH. It must be the CLI `GROK_BUILD_VERSION` names:
   * the unified `grok` CLI's installer also installs an `agent`, which doesn't read the run's
   * permissions file (`grokBuildCliConfig`). Each run checks `agent --version` first and refuses
   * any other version (`checkGrokBuildVersion`).
   */
  binaryPath?: string;
  /** Where the key, PATH and proxy settings come from. Defaults to `process.env`. */
  env?: Readonly<Record<string, string | undefined>>;
  /**
   * Models per tier, from the provider's `models` in lgtmoose.config.ts. A run's `model` wins;
   * without either, the CLI uses the account's default model.
   */
  models?: Partial<Record<ModelTier, string>>;
  /** Time between SIGTERM and SIGKILL on timeout. Defaults to 5 seconds. */
  killGraceMs?: number;
  /**
   * Parent of each run's temporary directory, which holds its home and its copy of the checkout.
   * Defaults to the OS temp directory.
   */
  tmpRoot?: string;
}

/**
 * The longest `agent --version` may take, or less when the run's time limit ends sooner. The
 * pinned CLI answers in about half a second.
 */
const VERSION_CHECK_TIMEOUT_MS = 30_000;
/** Stop a run whose output passes this size. */
const MAX_OUTPUT_BYTES = 64 * 1024 * 1024;
/**
 * The CLI takes the prompt as an argument, not on stdin, and Linux caps one argument at 128 KiB
 * (MAX_ARG_STRLEN). A prompt up to this size goes on the command line; a longer one is written
 * to a task file in the workspace, and the command line tells the model to read it.
 */
export const MAX_GROK_BUILD_ARG_PROMPT_BYTES = 120 * 1024;
/**
 * The largest prompt accepted at all: past this, reading the task file would take the model
 * more turns than a review has. Larger fails as `input_too_large`, which the fallback chain moves
 * on from.
 */
export const MAX_GROK_BUILD_PROMPT_BYTES = 4 * 1024 * 1024;

export interface GrokBuildArgsOptions {
  /** Omit for the account's default model. */
  model?: string;
  /** Continue this chat (the repair retry) instead of starting one. */
  resumeSessionId?: string;
  prompt: string;
}

/**
 * The command line (flags from the pinned CLI's `agent --help`, `GROK_BUILD_VERSION`; Cursor's
 * CLI reference pages now redirect to the unified `grok` CLI's docs): print mode with one JSON
 * result, ask mode (read-only), the workspace trusted without a prompt, and the
 * CLI's own sandbox off. Never `--force` (it applies changes and runs commands without asking)
 * and never `--approve-mcps`. A trusted workspace loads its hooks, config and rules, so the run's
 * workspace is a copy of the checkout without them (`copyWorkspace`). The prompt comes last,
 * after `--`, so a prompt starting with `-` isn't read as a flag.
 *
 * `--sandbox disabled` (allowlist mode): with the sandbox on, the CLI exits at start on a kernel
 * older than 6.2, which is what Fargate runs: its sandbox needs Landlock and has no fallback, in
 * 2026.12.10-bbb5732 too. (The `--sandbox enabled` of Grok Build 2.0.6 is the unified `grok`
 * CLI's, which this adapter doesn't run.) Its sandbox only confines shell commands, and the
 * run denies every shell command (`GROK_BUILD_DENIED_TOOLS`); the permissions in
 * `grokBuildCliConfig` are checked in either mode. The flag is passed rather than left out
 * because, without it or a config setting, the account's server-side default decides.
 */
export function grokBuildArgs(options: GrokBuildArgsOptions): string[] {
  return [
    "--print",
    "--output-format",
    "json",
    "--mode",
    "ask",
    "--trust",
    "--sandbox",
    "disabled",
    ...(options.model === undefined ? [] : ["--model", options.model]),
    ...(options.resumeSessionId === undefined ? [] : ["--resume", options.resumeSessionId]),
    "--",
    options.prompt,
  ];
}

type Attempt<T> =
  | { kind: "ok"; output: T; usage: HarnessUsage; key: string }
  | { kind: "invalid"; problems: string; usage: HarnessUsage; key: string };

/**
 * Runs the Grok Build CLI headless (`agent -p`) in read-only ask mode, on a copy of the checkout in
 * the run's temporary directory, which the repair attempt reuses and which goes when the run
 * ends. The caller's tree is never changed.
 */
export class GrokBuildHarness implements Harness {
  readonly id = "grok-build";
  private readonly options: GrokBuildHarnessOptions;

  constructor(options: GrokBuildHarnessOptions) {
    this.options = options;
  }

  async run<T>(options: HarnessRunOptions<T>): Promise<HarnessResult<T>> {
    const source = this.options.env ?? process.env;
    const auth = grokBuildAuth(source);
    const runId = options.runId ?? randomUUID();
    const tier = options.tier ?? "standard";
    const model = options.model.trim() || this.options.models?.[tier];
    const secrets = auth.secrets;
    const keys: string[] = [];
    // No structured-output flag: the schema is described in the prompt, and checked with zod.
    const schemaSuffix = schemaPromptSuffix(schemaJson(options.schema));
    // Before copying anything; the note about the copy adds a sentence, checked again below.
    checkPromptSize(fullPrompt(options) + schemaSuffix, keys);
    const root = await mkdtemp(join(this.options.tmpRoot ?? tmpdir(), "lgtmoose-grok-build-"));
    try {
      const home = join(root, "home");
      const { workspace, firstPrompt, taskDir } = await withinSetupLimit(
        async (signal) => {
          const { dir: workspace, copy } = await copyCheckout(options.cwd, root, keys);
          const firstPrompt = fullPrompt(options) + copyNote(copy) + schemaSuffix;
          checkPromptSize(firstPrompt, keys);
          const taskDir = await freeTaskDir(workspace);
          // A copy past the setup limit stops here, and nothing is made recursively, so none of
          // this reappears once the run removed `root`.
          signal.throwIfAborted();
          await mkdir(home);
          await mkdir(join(home, ".cursor"));
          await mkdir(join(home, "tmp"));
          await writeFile(join(home, ".cursor", "cli-config.json"), grokBuildCliConfig(workspace));
          return { workspace, firstPrompt, taskDir };
        },
        () => removeRoot(root),
      );
      const env: Record<string, string> = {
        PATH: source.PATH ?? "/usr/local/bin:/usr/bin:/bin",
        ...networkEnv(source),
        ...auth.env,
        ...isolatedEnv(home),
        NO_COLOR: "1",
      };
      // From here, so copying the checkout and setting up the run's home don't count against
      // the time limit; setup has its own (`withinSetupLimit`).
      const deadline = Date.now() + options.timeoutMs;
      const command = this.options.binaryPath ?? "agent";
      const killGraceMs = this.options.killGraceMs ?? 5000;
      // Counts against the run's time limit, like the attempts.
      await checkGrokBuildVersion({
        command,
        cwd: workspace,
        env,
        deadline,
        runTimeoutMs: options.timeoutMs,
        killGraceMs,
        secrets,
        keys,
      });

      let sessionId: string | undefined;
      const attempt = async (n: number, prompt: string): Promise<Attempt<T>> => {
        const timeoutMs = deadline - Date.now();
        if (timeoutMs <= 0) {
          throw new HarnessError("timeout", `Timed out after ${options.timeoutMs} ms.`, {
            transcriptKeys: keys,
          });
        }
        const proc = await runProcess({
          command,
          args: grokBuildArgs({
            ...(model === undefined ? {} : { model }),
            ...(sessionId === undefined ? {} : { resumeSessionId: sessionId }),
            prompt: await deliver(workspace, taskDir, n, prompt),
          }),
          cwd: workspace,
          env,
          input: "",
          timeoutMs,
          killGraceMs,
          maxOutputBytes: MAX_OUTPUT_BYTES,
          secrets,
        });
        const key = transcriptKey(runId, n);
        const result = findGrokBuildResult(proc.stdout);
        const usage = grokBuildUsage(result);
        await saveAttemptTranscript(this.options.transcripts, key, proc, n, secrets, keys, usage);
        await failIfConfigRejected(home, keys, usage);
        failIfUnusable(proc, result, secrets, keys, options.timeoutMs);
        sessionId = result.session_id ?? sessionId;
        const parsed = parseAnswer(result.result);
        if (!parsed.ok) return { kind: "invalid", problems: parsed.error, usage, key };
        const checked = options.schema.safeParse(parsed.value);
        if (!checked.success) {
          return { kind: "invalid", problems: z.prettifyError(checked.error), usage, key };
        }
        // A prompt-injected model could try to post the key in a finding.
        if (valueContainsSecret(checked.data, secrets)) {
          throw new HarnessError("invalid_output", "The output contained a model credential.", {
            transcriptKeys: keys,
            usage,
          });
        }
        return { kind: "ok", output: checked.data, usage, key };
      };

      const first = await attempt(1, firstPrompt);
      if (first.kind === "ok") return success(first, first.usage, keys);
      // Resume the chat so the model sees its answer; without a session id, start over with the
      // problems appended.
      const repair = repairPrompt(first.problems);
      const second = await attempt(
        2,
        sessionId === undefined ? `${firstPrompt}\n\n${repair}` : repair,
      ).catch((error: unknown) => {
        throw withEarlierUsage(error, first.usage);
      });
      const usage = addUsage(first.usage, second.usage);
      if (second.kind === "ok") return success(second, usage, keys);
      throw new HarnessError(
        "invalid_output",
        truncate(
          redact(`The output was invalid after a repair retry: ${second.problems}`, secrets),
        ),
        { transcriptKeys: keys, usage },
      );
    } finally {
      await removeRoot(root);
    }
  }
}

/**
 * Deletes a run's directory: the copy of the checkout and the CLI's home. Never throws: a copy
 * that outlasted the setup limit may still be writing into it, and a cleanup error mustn't
 * replace the run's own failure.
 */
async function removeRoot(root: string): Promise<void> {
  await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(
    () => undefined,
  );
}

/**
 * Copies the checkout at `cwd` into the run's `root` (see `copyWorkspace`), returning the copy's
 * real path, which is the CLI's working directory and its read boundary. A failure is a
 * `process` HarnessError.
 */
async function copyCheckout(
  cwd: string,
  root: string,
  keys: readonly string[],
): Promise<{ dir: string; copy: WorkspaceCopy }> {
  try {
    const copy = await copyWorkspace(cwd, join(root, "checkout"));
    return { dir: await realpath(join(root, "checkout")), copy };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new HarnessError("process", `Could not copy the checkout for the CLI: ${message}`, {
      transcriptKeys: keys,
      cause: error,
    });
  }
}

/** Tells the model what the copy it can read leaves out, when it leaves anything out. */
function copyNote(copy: WorkspaceCopy): string {
  const parts = [
    copy.links > 0 ? `${copy.links} symlink${copy.links === 1 ? "" : "s"}` : undefined,
    copy.unreadable > 0
      ? `${copy.unreadable} unreadable entr${copy.unreadable === 1 ? "y" : "ies"}`
      : undefined,
  ].filter(Boolean);
  if (parts.length === 0) return "";
  return `\n\nThe checkout you can read leaves out ${parts.join(" and ")}. Their changes, if any, are in the diff above.`;
}

/**
 * A directory name for the run's task files in the workspace: not a dot name (globs and ignore
 * rules may skip those), random, and not already in the copy.
 */
async function freeTaskDir(workspace: string): Promise<string> {
  for (;;) {
    const name = `lgtmoose-task-${randomUUID()}`;
    const taken = await lstat(join(workspace, name)).then(
      () => true,
      () => false,
    );
    if (!taken) return name;
  }
}

/** Refuses a prompt too large to review at all (`MAX_GROK_BUILD_PROMPT_BYTES`). */
function checkPromptSize(prompt: string, keys: readonly string[]): void {
  const bytes = Buffer.byteLength(prompt);
  if (bytes <= MAX_GROK_BUILD_PROMPT_BYTES) return;
  throw new HarnessError(
    "input_too_large",
    `The prompt is ${bytes} bytes; the grok-build harness takes at most ${MAX_GROK_BUILD_PROMPT_BYTES}. Split the batch, or review it with another provider.`,
    { transcriptKeys: keys },
  );
}

/**
 * What goes on the command line for attempt `n`: the prompt itself when it fits in one argument
 * (`MAX_GROK_BUILD_ARG_PROMPT_BYTES`), otherwise a pointer to a task file holding it, which the
 * model reads with its Read tool. The file sits in the workspace, where reads are allowed, in
 * the run's own task directory (`freeTaskDir`).
 */
async function deliver(workspace: string, taskDir: string, n: number, raw: string) {
  // No argument can carry a NUL (spawn refuses it), and a read tool may take a file holding one
  // for binary, so NULs become U+FFFD; they can't matter to a review.
  const prompt = raw.replaceAll("\0", "�");
  if (Buffer.byteLength(prompt) <= MAX_GROK_BUILD_ARG_PROMPT_BYTES) return prompt;
  const file = `${taskDir}/prompt-${n}.md`;
  await mkdir(join(workspace, taskDir), { recursive: true });
  await writeFile(join(workspace, file), prompt);
  return [
    `Your task is in the file ${file}, which is too long to send here.`,
    "Read all of it with the Read tool, in parts until its end, then do exactly what it says.",
    "Don't review that file itself: it isn't part of the checkout.",
  ].join(" ");
}

/**
 * Refuses to run a CLI that isn't the pinned build: `agent --version` must print
 * `GROK_BUILD_VERSION` and nothing else, as the pinned build does (on stdout, exit 0). The unified
 * `grok` CLI's `agent` doesn't read the run's `cli-config.json`, so it would run without the deny
 * rules. The check runs once per run, before the model does, with the run's environment and working
 * directory: it takes about half a second, and a cache could miss a different `agent` on PATH.
 *
 * It has `VERSION_CHECK_TIMEOUT_MS`, or what is left of the run's time limit when that is less.
 * When the run's time limit is what stops it, the run fails as `timeout`, as a hung attempt
 * does. Any other failure (a different version, no output, a failed exit, a binary that can't
 * start, or the check's own limit passing) is a `process` HarnessError, which ends the fallback
 * chain's run rather than moving on.
 */
async function checkGrokBuildVersion(options: {
  command: string;
  cwd: string;
  env: Readonly<Record<string, string>>;
  /** When the run's time limit ends, as `Date.now()` reads it. */
  deadline: number;
  /** The run's time limit, for the `timeout` message. */
  runTimeoutMs: number;
  killGraceMs: number;
  secrets: readonly string[];
  keys: readonly string[];
}): Promise<void> {
  const { secrets, keys } = options;
  const runTimeout = (): HarnessError =>
    new HarnessError("timeout", `Timed out after ${options.runTimeoutMs} ms.`, {
      transcriptKeys: keys,
    });
  const left = options.deadline - Date.now();
  if (left <= 0) throw runTimeout();
  const timeoutMs = Math.min(VERSION_CHECK_TIMEOUT_MS, left);
  const deadlineBound = left <= VERSION_CHECK_TIMEOUT_MS;
  const proc = await runProcess({
    command: options.command,
    args: ["--version"],
    cwd: options.cwd,
    env: options.env,
    input: "",
    timeoutMs,
    killGraceMs: options.killGraceMs,
    maxOutputBytes: 64 * 1024,
    secrets,
  });
  const found = proc.stdout.trim();
  if (proc.spawnError === undefined && proc.exitCode === 0 && found === GROK_BUILD_VERSION) return;
  const fail = (message: string): HarnessError =>
    new HarnessError(
      "process",
      truncate(
        redact(
          `${message} The grok-build harness runs only the Grok Build CLI ${GROK_BUILD_VERSION} (the Cursor-line \`agent\`), so the run didn't start. Another \`agent\`, such as the unified grok CLI's, doesn't read the run's cli-config.json and would run without its deny rules. Install ${GROK_BUILD_VERSION}, or point binaryPath at it.`,
          secrets,
        ),
      ),
      { transcriptKeys: keys },
    );
  if (proc.spawnError) {
    throw fail(`Could not start agent to check its version: ${proc.spawnError.message}.`);
  }
  if (proc.stopped === "timeout" && deadlineBound) throw runTimeout();
  if (proc.stopped !== undefined || proc.exitCode !== 0) {
    const how =
      proc.stopped === "timeout" ? `timed out after ${timeoutMs} ms` : `exited (${exitText(proc)})`;
    const detail = [found, proc.stderr.trim()].filter(Boolean).join("\n") || "no output";
    throw fail(`agent --version ${how}: ${detail.slice(0, 500)}.`);
  }
  const reported = found === "" ? "nothing" : JSON.stringify(found.slice(0, 200));
  throw fail(`agent --version reported ${reported}, not ${GROK_BUILD_VERSION}.`);
}

/**
 * Fails the attempt when the CLI rejected the run's `cli-config.json`: the pinned CLI then renames
 * it to `cli-config.json.bad` and runs on its defaults, without the deny rules or the read
 * boundary (`grokBuildCliConfig`), and says nothing. The run's home is new (`mkdir(home)` fails
 * on one that exists), so a backup there is this run's.
 */
async function failIfConfigRejected(
  home: string,
  keys: readonly string[],
  usage: HarnessUsage,
): Promise<void> {
  const backup = join(home, ".cursor", "cli-config.json.bad");
  const rejected = await access(backup).then(
    () => true,
    () => false,
  );
  if (!rejected) return;
  throw new HarnessError(
    "process",
    "agent rejected the run's cli-config.json and replaced it with its defaults (it saved the original as cli-config.json.bad), so the run's deny rules weren't applied. Its answer isn't used. Check the settings grokBuildCliConfig writes against the CLI version.",
    { transcriptKeys: keys, usage },
  );
}

/** Throws the right HarnessError when a run didn't print a successful result. */
function failIfUnusable(
  proc: ProcessResult,
  result: GrokBuildResult | undefined,
  secrets: readonly string[],
  keys: readonly string[],
  timeoutMs: number,
): asserts result is GrokBuildResult {
  const fail = (
    kind: HarnessError["kind"],
    message: string,
    extra: { retryAfterSeconds?: number; resetsAt?: string } = {},
  ): HarnessError =>
    new HarnessError(kind, truncate(redact(message, secrets)), {
      transcriptKeys: keys,
      usage: grokBuildUsage(result),
      ...extra,
    });
  if (proc.spawnError) throw fail("process", `Could not start agent: ${proc.spawnError.message}`);
  if (proc.stopped === "timeout") throw fail("timeout", `Timed out after ${timeoutMs} ms.`);
  if (proc.stopped === "output_limit") {
    throw fail("process", "agent wrote more output than allowed.");
  }
  const ok =
    result !== undefined &&
    proc.exitCode === 0 &&
    result.subtype === "success" &&
    result.is_error !== true;
  if (ok) return;
  // The classifiers read a long result text's start and end (`HeadTail`), as stderr is kept.
  const errorText = (result?.is_error === true ? result.result : undefined)?.trim() || undefined;
  const stderr = proc.stderr.trim() || undefined;
  const detail = [errorText, stderr].filter(Boolean).join("\n") || "no output";
  // Two of the CLI's own errors are only on stderr, as wording: what the account has to do, and
  // the refusal of its key. Read only on a failed exit with no result, where nothing else ran.
  const noResult = result === undefined && proc.exitCode !== null && proc.exitCode !== 0;
  const actionRequired = noResult ? grokBuildActionRequired(proc.stderr) : undefined;
  const required = actionRequired && classifyGrokBuildFailure(actionRequired);
  if (required) {
    const { kind, ...extra } = required;
    // That line alone: the credential broker reads the reset from this message.
    throw fail(kind, `agent stopped: ${actionRequired}`, extra);
  }
  // Other wording only in the JSON error result; stderr for machine signals, without an error
  // result or behind a generic one.
  const limit = classifyReportedFailure(errorText, stderr, classifyGrokBuildFailure);
  if (limit !== undefined) {
    const { kind, ...extra } = limit;
    throw fail(kind, `agent stopped: ${detail}`, extra);
  }
  if (noResult && isGrokBuildKeyRefusal(proc.stderr)) {
    throw fail("auth", `agent stopped: ${detail}`);
  }
  throw fail("process", `agent exited (${exitText(proc)}) without a result: ${detail}`);
}
