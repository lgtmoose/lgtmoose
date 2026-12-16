import { readdir, rm, stat } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import type { Browser } from "playwright";
import {
  parseScenario,
  readScenarioEnvelope,
  type Scenario,
  type ScenarioFormatVersion,
  type Step,
} from "@lgtmoose/verify-scenarios";
import type { AppContainer } from "./app-container.js";
import { launchChromium, runScenario } from "./browser.js";
import { RunnerInputSchema, envValuesOf, readyUrlOf, type RunnerInput } from "./input.js";
import {
  OutputBuffer,
  appEnvironment,
  runToCompletion,
  startProcess,
  type ExitInfo,
  type RunningProcess,
} from "./process.js";
import { waitForReady } from "./ready.js";
import { OutOfTime, createRedactor, createRedactorAsync, type Redactor } from "./redact.js";
import { paced } from "./steps.js";
import {
  RESULT_VERSION,
  blockedScenario,
  type BlockedReason,
  type ScenarioResult,
  type VerifyResult,
} from "./result.js";

export interface RunOptions {
  /** Where screenshots go; the result's paths are relative to it. */
  outputDir: string;
  /** Starts the browser. Headless Chromium from playwright by default. */
  launchBrowser?: () => Promise<Browser>;
  /** Progress lines. They're redacted before they're passed here. */
  log?: (line: string) => void;
  /**
   * Aborting stops the run at once, whatever it's doing: setup, the ready wait or a step. Every
   * process group is still stopped, and the result marks what didn't finish as `aborted`.
   */
  signal?: AbortSignal;
  /**
   * The app runs in a container of its own (a verify run's task, NIC-1358), which ran the setup
   * commands and the start command itself: the run then watches it instead of starting it.
   */
  appContainer?: AppContainer;
}

/** The message for a run a signal stopped. */
const STOPPED = "The run was stopped.";

/**
 * How long the app's output may take to read once the run has ended. It's bounded by the sizes
 * of the windows in any case; this is the guard for a pathological mix of long values and output.
 */
const OUTPUT_READ_MS = 15_000;

/** An error in `errors` is cut to this many characters. */
const MAX_ERROR_TEXT = 300;

/** A scenario item, parsed or refused, in input order. */
type Item = { scenario: Scenario } | { blocked: ScenarioResult };

/**
 * Runs a verify input end to end and returns the result, already redacted (see redact.ts and
 * `finish`). It never throws for anything the input or the app does; those come back as blocked.
 */
export async function runVerify(rawInput: unknown, options: RunOptions): Promise<VerifyResult> {
  const startedAt = new Date();
  try {
    // The app and the browser are stopped when `run` returns, before the output is read.
    return await finish(await run(rawInput, options, startedAt), options.signal);
  } catch (error) {
    // A last resort, for a bug in the runner itself (redaction included): a result built from
    // nothing but the runner's own words, so it can't quote a value.
    const kind = error instanceof Error ? error.name : "unknown error";
    const stopped = options.signal?.aborted === true;
    // As `finish` does for every other reason: a stop is noted beside it.
    const message = `The runner failed (${kind}).${stopped ? ` ${STOPPED}` : ""}`;
    return {
      version: RESULT_VERSION,
      status: "blocked",
      blocked: { reason: "runner_error", message },
      ...(stopped ? { stopped: true as const } : {}),
      summary: { pass: 0, fail: 0, blocked: 0 },
      scenarios: [],
      appOutput: { untrusted: true, text: "", bytes: 0, truncated: false },
      timing: { startedAt: startedAt.toISOString(), totalMs: Date.now() - startedAt.getTime() },
    };
  }
}

async function run(rawInput: unknown, options: RunOptions, startedAt: Date): Promise<Draft> {
  // The input is checked first, and the redactor built from the values it may validly hold (see
  // `envValuesOf`), so an env past the limits is refused as `input_invalid`.
  const parsed = RunnerInputSchema.safeParse(rawInput);
  // Built in steps that let other events in: a worst-case env takes seconds to index. A signal
  // that arrives meanwhile stops the build; the run then ends below, with nothing of the env to
  // redact in what it writes.
  const check = paced(async () => {
    await new Promise<void>((resolve) => setImmediate(resolve));
    if (options.signal?.aborted) throw new OutOfTime();
  });
  const redactor = await createRedactorAsync(envValuesOf(rawInput), check).catch(
    (error: unknown) => {
      if (error instanceof OutOfTime && options.signal?.aborted) return createRedactor([]);
      throw error;
    },
  );
  const r = redactor.tag;
  const log = (line: string) => options.log?.(line);
  const stopped = STOPPED;
  // Screenshots from an earlier run in the same folder would sit beside this run's result, on
  // every path, an early one included. Only the runner's own files go: the folder can hold
  // anything else (`~/screenshots`).
  await removeOldScreenshots(join(options.outputDir, "screenshots"));
  // A signal before anything ran (while the input was read or checked) stops the run too.
  if (options.signal?.aborted) {
    return draft(redactor, startedAt, {
      blocked: { reason: "aborted", message: stopped },
      scenarios: [],
    });
  }

  if (!parsed.success) {
    const errors = parsed.error.issues
      .slice(0, 20)
      .map((issue) => `${issue.path.join(".") || "input"}: ${issue.message}`);
    return draft(redactor, startedAt, {
      blocked: { reason: "input_invalid", message: "The runner input is invalid.", errors },
      scenarios: [],
    });
  }
  const input = parsed.data;
  const deadline = startedAt.getTime() + input.limits.totalTimeoutMs;
  const output = new OutputBuffer(input.limits.maxAppOutputBytes, redactor);

  const envelope = readScenarioEnvelope(input.scenarios);
  if (!envelope.ok) {
    return draft(redactor, startedAt, {
      blocked: {
        reason: "scenarios_invalid",
        message: "The scenario document couldn't be parsed.",
        errors: envelope.errors,
      },
      scenarios: [],
      output,
    });
  }
  const items = parseItems(envelope.value.scenarios, input.app.baseUrl, envelope.value.version);
  const runnable = items.flatMap((item) => ("scenario" in item ? [item.scenario] : []));

  // Ends the run blocked. Scenarios that already ran keep their results; the rest are blocked
  // with the same reason.
  const done: ScenarioResult[] = [];
  const blockAll = (reason: BlockedReason, message: string, readyMs?: number) =>
    draft(redactor, startedAt, {
      blocked: { reason, message },
      scenarios: items.map((item, index) => {
        if ("blocked" in item) return item.blocked;
        return (
          done[index] ?? blockedScenario(item.scenario.id, item.scenario.title, reason, message)
        );
      }),
      output,
      ...(readyMs === undefined ? {} : { readyMs }),
    });

  const readyCheck = readyCheckOf(input);
  if (options.signal?.aborted) return blockAll("aborted", stopped);
  // Own properties only: a name such as `constructor` isn't set by the object's prototype.
  const missing = (input.app.requiredEnv ?? []).filter(
    (name) => !Object.hasOwn(input.env, name) || input.env[name] === "",
  );
  if (missing.length > 0) {
    return blockAll("env_missing", r`Missing environment variables: ${missing.join(", ")}.`);
  }
  if (runnable.length === 0) {
    return blockAll("scenarios_invalid", "No scenario could be parsed, so the app wasn't started.");
  }
  const cwd = resolve(input.checkoutDir, input.app.cwd ?? ".");
  if (!(await isDirectory(cwd)) || !(cwd + sep).startsWith(resolve(input.checkoutDir) + sep)) {
    return blockAll("checkout_missing", "The checkout (or app.cwd inside it) isn't a directory.");
  }
  if (options.signal?.aborted) return blockAll("aborted", stopped);

  const env = appEnvironment(input.env);
  let app: RunningProcess | undefined;
  let browser: Browser | undefined;
  try {
    // In its own container, the app runs its setup commands itself.
    const setup = options.appContainer === undefined ? (input.app.setup ?? []) : [];
    for (const [index, command] of setup.entries()) {
      if (options.signal?.aborted) return blockAll("aborted", stopped);
      log(r`setup ${index + 1}/${setup.length}`);
      const result = await runToCompletion(command, {
        cwd,
        env,
        output,
        timeoutMs: deadline - Date.now(),
        ...(options.signal ? { signal: options.signal } : {}),
      });
      if (result.ended === "aborted") return blockAll("aborted", stopped);
      if (result.ended === "timed_out") {
        return blockAll(
          "time_limit",
          r`Setup command ${index + 1} didn't finish in the run's time.`,
        );
      }
      if (result.error) {
        return blockAll(
          "input_invalid",
          // The runner's own words (see spawnErrorMessage), never redacted.
          `Setup command ${index + 1} couldn't start: ${result.error}.`,
        );
      }
      if (result.code !== 0) {
        // The exit is the runner's own words: a short env value such as `1` mustn't blank it out.
        return blockAll("setup_failed", `Setup command ${index + 1} failed (${how(result)}).`);
      }
    }
    if (options.signal?.aborted) return blockAll("aborted", stopped);

    log(options.appContainer === undefined ? "starting the app" : "watching the app's container");
    app =
      options.appContainer?.attach(output) ?? startProcess(input.app.start, { cwd, env, output });
    // The run's total time left can be shorter than the ready timeout. When that's what runs out,
    // the app wasn't too slow by its own limit: the run ran out of time.
    const left = Math.max(0, deadline - Date.now());
    const ready = await waitForReady({
      baseUrl: input.app.baseUrl,
      check: readyCheck,
      app,
      timeoutMs: Math.min(input.ready.timeoutMs, left),
      ...(options.signal ? { signal: options.signal } : {}),
    });
    if (!ready.ready) {
      const error = app.exitInfo()?.error;
      if (error) return blockAll("input_invalid", `The start command couldn't start: ${error}.`);
      if (ready.reason === "app_not_ready" && left < input.ready.timeoutMs) {
        return blockAll(
          "time_limit",
          `The run's time limit was reached while waiting for the app to be ready (${left} ms were left).`,
        );
      }
      return blockAll(ready.reason, ready.message);
    }
    log(r`ready after ${ready.ms} ms`);

    try {
      browser = await (options.launchBrowser ?? launchChromium)();
    } catch (error) {
      const first = error instanceof Error ? (error.message.split("\n")[0] ?? "") : String(error);
      return blockAll(
        "browser_unavailable",
        r`Headless Chromium couldn't start: ${first}`,
        ready.ms,
      );
    }
    if (options.signal?.aborted) return blockAll("aborted", stopped, ready.ms);

    const screenshots = { remaining: input.limits.maxScreenshots };
    let appGone: string | undefined;
    for (const [index, item] of items.entries()) {
      if ("blocked" in item) continue;
      const { scenario } = item;
      if (options.signal?.aborted) return blockAll("aborted", stopped, ready.ms);
      if (appGone) {
        done[index] = blockedScenario(scenario.id, scenario.title, "app_exited", appGone);
        continue;
      }
      if (Date.now() >= deadline) {
        const message = "The run's time limit was reached before this scenario started.";
        done[index] = blockedScenario(scenario.id, scenario.title, "time_limit", message);
        continue;
      }
      log(r`scenario ${scenario.id}`);
      done[index] = await runScenario(browser, scenario, {
        baseUrl: input.app.baseUrl,
        stepTimeoutMs: input.limits.stepTimeoutMs,
        deadline,
        outputDir: options.outputDir,
        scenarioIndex: index,
        screenshots,
        maxConsoleErrors: input.limits.maxConsoleErrors,
        maxFailedRequests: input.limits.maxFailedRequests,
        redactor,
        env: input.env,
        ...(options.signal ? { signal: options.signal } : {}),
      });
      if (options.signal?.aborted) return blockAll("aborted", stopped, ready.ms);
      const exit = app.exitInfo();
      if (exit) appGone = `The app exited during an earlier scenario (${how(exit)}).`;
    }
    return draft(redactor, startedAt, {
      scenarios: items.map((item, index) => ("blocked" in item ? item.blocked : done[index]!)),
      output,
      readyMs: ready.ms,
    });
  } catch (error) {
    // Only the error's kind: its message could quote an input value.
    const kind = error instanceof Error ? error.name : "unknown error";
    return blockAll("runner_error", r`The runner failed (${kind}).`);
  } finally {
    await browser?.close().catch(() => undefined);
    await app?.stop();
    log("stopped the app");
  }
}

function how(exit: ExitInfo): string {
  return exit.signal ? `signal ${exit.signal}` : `exit code ${exit.code}`;
}

/**
 * Parses each scenario on its own, by the rules of the document's format version. Ids in the
 * result are unique and depend only on the input: the first parsed scenario with an id keeps it,
 * and a refused one keeps a well-formed id no parsed scenario uses. Any other gets
 * `<id>#<position>` (or `scenario#<position>`); `#` can't appear in a valid id, so these never
 * collide with one.
 */
function parseItems(raw: unknown[], baseUrl: string, version: ScenarioFormatVersion): Item[] {
  const origin = new URL(baseUrl).origin;
  const parsed = raw.map((value) => parseScenario(value, { origin, version }));
  const validIds = new Set(parsed.flatMap((result) => (result.ok ? [result.value.id] : [])));
  const used = new Set<string>();
  return raw.map((value, index): Item => {
    const result = parsed[index]!;
    const wanted = result.ok ? result.value.id : idOf(value);
    const positional = `${wanted ?? "scenario"}#${index + 1}`;
    if (result.ok) {
      if (!used.has(result.value.id)) {
        used.add(result.value.id);
        return { scenario: result.value };
      }
      return {
        blocked: blockedScenario(
          positional,
          result.value.title,
          "scenario_invalid",
          // Ids are the scenario's own and left as they are everywhere (see `finish`), here too.
          `The scenario repeats the id "${result.value.id}".`,
        ),
      };
    }
    const id =
      wanted !== undefined && !validIds.has(wanted) && !used.has(wanted) ? wanted : positional;
    used.add(id);
    return {
      blocked: {
        ...blockedScenario(id, undefined, "scenario_invalid", "The scenario couldn't be parsed."),
        errors: result.errors,
      },
    };
  });
}

/** A refused scenario's id, if it has a well-formed one. */
function idOf(value: unknown): string | undefined {
  if (value === null || typeof value !== "object" || !("id" in value)) return undefined;
  return typeof value.id === "string" && /^[a-z0-9][a-z0-9-]{0,63}$/.test(value.id)
    ? value.id
    : undefined;
}

/** The ready check. The input schema guarantees a port, or a URL on the app's origin. */
function readyCheckOf(input: RunnerInput): { url: string } | { port: number } {
  if (input.ready.port !== undefined) return { port: input.ready.port };
  const url = input.ready.url === undefined ? null : readyUrlOf(input.app.baseUrl, input.ready.url);
  if (url === null) throw new Error("unreachable: the input schema checks ready.url");
  return { url };
}

/** The names the runner gives screenshots: `<scenario>-<step>-<name>.png` (see browser.ts). */
const SCREENSHOT_FILE = /^\d{2,}-\d{2,}-[a-z0-9][a-z0-9-]*\.png$/;

async function removeOldScreenshots(folder: string): Promise<void> {
  let names: string[];
  try {
    names = await readdir(folder);
  } catch {
    return;
  }
  for (const name of names.filter((n) => SCREENSHOT_FILE.test(n))) {
    await rm(join(folder, name), { force: true });
  }
}

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

// Fields of a step echo that hold the format's own words (enums), never redacted.
const STEP_ENUM_KEYS = new Set(["action", "role", "state", "match", "method", "exact", "fullPage"]);

/** A step echo with every free-text string redacted and the enums left alone. */
function redactStep(step: Step, redactor: Redactor): Step {
  const walk = (value: unknown, key?: string): unknown => {
    if (typeof value === "string")
      return key && STEP_ENUM_KEYS.has(key) ? value : redactor.text(value);
    if (value !== null && typeof value === "object") {
      return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, walk(v, k)]));
    }
    return value;
  };
  return walk(step) as Step;
}

/** What a run ended with, before the result is assembled (see `finish`). */
interface Draft {
  redactor: Redactor;
  startedAt: Date;
  parts: {
    blocked?: VerifyResult["blocked"];
    scenarios: ScenarioResult[];
    output?: OutputBuffer;
    readyMs?: number;
  };
}

function draft(redactor: Redactor, startedAt: Date, parts: Draft["parts"]): Draft {
  return { redactor, startedAt, parts };
}

/**
 * Assembles the result. Redaction is by field, never over the whole result: the runner's own
 * words (messages, built with `redactor.tag`) were redacted where they quoted scenario or page
 * text; page and app text was redacted and cleaned before it was cut; here the free-text fields
 * from the scenario (titles, step values) and the parse errors are redacted. Enums, ids, paths
 * and numbers are the runner's own and are left alone, so a short env value such as `pass` or
 * `1` can't blank them out.
 */
async function finish(
  { redactor, startedAt, parts }: Draft,
  signal?: AbortSignal,
): Promise<VerifyResult> {
  const summary = { pass: 0, fail: 0, blocked: 0 };
  for (const scenario of parts.scenarios) summary[scenario.verdict] += 1;
  const scenarios = parts.scenarios.map((scenario): ScenarioResult => ({
    ...scenario,
    ...(scenario.title === undefined ? {} : { title: redactor.clean(scenario.title) }),
    // Parse errors can quote a short field name a model wrote: cleaned and cut like page text.
    ...(scenario.errors
      ? { errors: scenario.errors.map((error) => redactor.cleanCut(error, MAX_ERROR_TEXT)) }
      : {}),
    steps: scenario.steps.map((step) => ({ ...step, step: redactStep(step.step, redactor) })),
  }));
  const outputText =
    (await parts.output?.text({
      until: Date.now() + OUTPUT_READ_MS,
      ...(signal ? { signal } : {}),
    })) ?? "";
  // A stop signal, whenever it arrived, marks the result `stopped`, and the CLI exits 3. A run
  // that wasn't blocked becomes blocked as `aborted`; one already blocked for another reason
  // (a setup command that failed as the signal came) keeps that reason, with a note that the run
  // was stopped. Scenarios that ran keep their verdicts.
  const stopped = signal?.aborted === true;
  let given = parts.blocked;
  if (stopped && !given) given = { reason: "aborted", message: STOPPED };
  else if (stopped && given && given.reason !== "aborted") {
    given = { ...given, message: `${given.message} ${STOPPED}` };
  }
  const blocked = given && {
    ...given,
    ...(given.errors
      ? { errors: given.errors.map((e) => redactor.cleanCut(e, MAX_ERROR_TEXT)) }
      : {}),
  };
  return {
    version: RESULT_VERSION,
    status: blocked ? "blocked" : "completed",
    ...(blocked ? { blocked } : {}),
    ...(stopped ? { stopped: true as const } : {}),
    summary,
    scenarios,
    appOutput: {
      untrusted: true,
      text: outputText,
      bytes: parts.output?.bytes ?? 0,
      truncated: parts.output?.truncated ?? false,
    },
    timing: {
      startedAt: startedAt.toISOString(),
      ...(parts.readyMs === undefined ? {} : { readyMs: parts.readyMs }),
      totalMs: Date.now() - startedAt.getTime(),
    },
  };
}
