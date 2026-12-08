import { stat } from "node:fs/promises";
import { resolve, sep } from "node:path";
import type { Browser } from "playwright";
import { parseScenario, readScenarioEnvelope, type Scenario } from "@lgtmoose/verify-scenarios";
import { runScenario } from "./browser.js";
import { RunnerInputSchema, envValuesOf, type RunnerInput } from "./input.js";
import {
  OutputBuffer,
  appEnvironment,
  runToCompletion,
  startProcess,
  type RunningProcess,
} from "./process.js";
import { waitForReady } from "./ready.js";
import { createRedactor, type Redactor } from "./redact.js";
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
  /** Aborting stops the run between steps; the app is still stopped and a result returned. */
  signal?: AbortSignal;
}

/** A scenario item, parsed or refused, in input order. */
type Item = { scenario: Scenario } | { blocked: ScenarioResult };

/**
 * Runs a verify input end to end and returns the result, already redacted: every env value is
 * replaced wherever it appears, in step messages, console text, failed requests and app output.
 * It never throws for anything the input or the app does; those come back as blocked.
 */
export async function runVerify(rawInput: unknown, options: RunOptions): Promise<VerifyResult> {
  const startedAt = new Date();
  const redactor = createRedactor(envValuesOf(rawInput));
  const log = (line: string) => options.log?.(redactor.text(line));

  const parsed = RunnerInputSchema.safeParse(rawInput);
  if (!parsed.success) {
    const errors = parsed.error.issues
      .slice(0, 20)
      .map((issue) => `${issue.path.join(".") || "input"}: ${issue.message}`);
    return finish(redactor, startedAt, {
      blocked: { reason: "input_invalid", message: "The runner input is invalid.", errors },
      scenarios: [],
    });
  }
  const input = parsed.data;
  const deadline = startedAt.getTime() + input.limits.totalTimeoutMs;
  const output = new OutputBuffer(input.limits.maxAppOutputBytes);

  const envelope = readScenarioEnvelope(input.scenarios);
  if (!envelope.ok) {
    return finish(redactor, startedAt, {
      blocked: {
        reason: "scenarios_invalid",
        message: "The scenario document couldn't be parsed.",
        errors: envelope.errors,
      },
      scenarios: [],
      output,
    });
  }
  const items = parseItems(envelope.value.scenarios, input.app.baseUrl);
  const runnable = items.flatMap((item) => ("scenario" in item ? [item.scenario] : []));

  // Everything that can block the whole run before a browser opens.
  const blockAll = (reason: BlockedReason, message: string, readyMs?: number) =>
    finish(redactor, startedAt, {
      blocked: { reason, message },
      scenarios: items.map((item) =>
        "blocked" in item
          ? item.blocked
          : blockedScenario(item.scenario.id, item.scenario.title, reason, message),
      ),
      output,
      ...(readyMs === undefined ? {} : { readyMs }),
    });

  const missing = (input.app.requiredEnv ?? []).filter((name) => !input.env[name]);
  if (missing.length > 0) {
    return blockAll("env_missing", `Missing environment variables: ${missing.join(", ")}.`);
  }
  if (runnable.length === 0) {
    return blockAll("scenarios_invalid", "No scenario could be parsed, so the app wasn't started.");
  }
  const readyCheck = readyCheckOf(input);
  if (!readyCheck) {
    return blockAll("input_invalid", "ready.url must be a path or a URL on the app's origin.");
  }
  const cwd = resolve(input.checkoutDir, input.app.cwd ?? ".");
  if (!(await isDirectory(cwd)) || !(cwd + sep).startsWith(resolve(input.checkoutDir) + sep)) {
    return blockAll("checkout_missing", "The checkout (or app.cwd inside it) isn't a directory.");
  }

  const env = appEnvironment(input.env);
  for (const [index, command] of (input.app.setup ?? []).entries()) {
    log(`setup ${index + 1}/${input.app.setup!.length}`);
    const result = await runToCompletion(command, {
      cwd,
      env,
      output,
      timeoutMs: deadline - Date.now(),
    });
    if (result.timedOut) {
      return blockAll("time_limit", `Setup command ${index + 1} didn't finish in the run's time.`);
    }
    if (result.code !== 0) {
      const how =
        result.error ?? (result.signal ? `signal ${result.signal}` : `exit code ${result.code}`);
      return blockAll("setup_failed", `Setup command ${index + 1} failed (${how}).`);
    }
  }

  log("starting the app");
  let app: RunningProcess | undefined;
  let browser: Browser | undefined;
  try {
    app = startProcess(input.app.start, { cwd, env, output });
    const ready = await waitForReady({
      baseUrl: input.app.baseUrl,
      check: readyCheck,
      app,
      timeoutMs: Math.min(input.ready.timeoutMs, Math.max(0, deadline - Date.now())),
    });
    if (!ready.ready) return blockAll(ready.reason, ready.message);
    log(`ready after ${ready.ms} ms`);

    try {
      browser = await (options.launchBrowser ?? launchChromium)();
    } catch (error) {
      const message = `Headless Chromium couldn't start: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`;
      return blockAll("browser_unavailable", message, ready.ms);
    }

    const screenshots = { remaining: input.limits.maxScreenshots };
    const results: ScenarioResult[] = [];
    let appGone: string | undefined;
    for (const item of items) {
      if ("blocked" in item) {
        results.push(item.blocked);
        continue;
      }
      const { scenario } = item;
      if (appGone) {
        results.push(blockedScenario(scenario.id, scenario.title, "app_exited", appGone));
        continue;
      }
      if (options.signal?.aborted || Date.now() >= deadline) {
        const message = "The run's time limit was reached before this scenario started.";
        results.push(blockedScenario(scenario.id, scenario.title, "time_limit", message));
        continue;
      }
      log(`scenario ${scenario.id}`);
      results.push(
        await runScenario(browser, scenario, {
          baseUrl: input.app.baseUrl,
          stepTimeoutMs: input.limits.stepTimeoutMs,
          deadline,
          outputDir: options.outputDir,
          screenshots,
          maxConsoleErrors: input.limits.maxConsoleErrors,
          maxFailedRequests: input.limits.maxFailedRequests,
          ...(options.signal ? { signal: options.signal } : {}),
        }),
      );
      const exit = app.exitInfo();
      if (exit) {
        appGone = `The app exited during an earlier scenario (${exit.signal ? `signal ${exit.signal}` : `exit code ${exit.code}`}).`;
      }
    }
    return finish(redactor, startedAt, { scenarios: results, output, readyMs: ready.ms });
  } catch (error) {
    const message = `The runner failed: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`;
    return blockAll("runner_error", message);
  } finally {
    await browser?.close().catch(() => undefined);
    await app?.stop();
    log("stopped the app");
  }
}

function parseItems(raw: unknown[], baseUrl: string): Item[] {
  const origin = new URL(baseUrl).origin;
  const seen = new Set<string>();
  return raw.map((value, index): Item => {
    const fallbackId = `scenario-${index + 1}`;
    const parsed = parseScenario(value, { origin });
    if (!parsed.ok) {
      const id = idOf(value) ?? fallbackId;
      return {
        blocked: {
          ...blockedScenario(id, undefined, "scenario_invalid", "The scenario couldn't be parsed."),
          errors: parsed.errors,
        },
      };
    }
    if (seen.has(parsed.value.id)) {
      return {
        blocked: blockedScenario(
          fallbackId,
          parsed.value.title,
          "scenario_invalid",
          `The scenario repeats the id "${parsed.value.id}".`,
        ),
      };
    }
    seen.add(parsed.value.id);
    return { scenario: parsed.value };
  });
}

/** A refused scenario's id, if it has a well-formed one; otherwise its position is used. */
function idOf(value: unknown): string | undefined {
  if (value === null || typeof value !== "object" || !("id" in value)) return undefined;
  return typeof value.id === "string" && /^[a-z0-9][a-z0-9-]{0,63}$/.test(value.id)
    ? value.id
    : undefined;
}

function readyCheckOf(input: RunnerInput): { url: string } | { port: number } | undefined {
  if (input.ready.port !== undefined) return { port: input.ready.port };
  const base = new URL(input.app.baseUrl);
  try {
    const url = new URL(input.ready.url ?? "/", base);
    return url.origin === base.origin ? { url: url.href } : undefined;
  } catch {
    return undefined;
  }
}

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

async function launchChromium(): Promise<Browser> {
  const { chromium } = await import("playwright");
  // The browser gets no environment of its own either: no proxy settings, tokens or HOME from
  // the runner's environment reach it.
  return chromium.launch({ headless: true, env: {} });
}

/** Assembles the result, then redacts every string in it. */
function finish(
  redactor: Redactor,
  startedAt: Date,
  parts: {
    blocked?: VerifyResult["blocked"];
    scenarios: ScenarioResult[];
    output?: OutputBuffer;
    readyMs?: number;
  },
): VerifyResult {
  const summary = { pass: 0, fail: 0, blocked: 0 };
  for (const scenario of parts.scenarios) summary[scenario.verdict] += 1;
  const result: VerifyResult = {
    version: RESULT_VERSION,
    status: parts.blocked ? "blocked" : "completed",
    ...(parts.blocked ? { blocked: parts.blocked } : {}),
    summary,
    scenarios: parts.scenarios,
    appOutput: {
      untrusted: true,
      text: parts.output?.text() ?? "",
      bytes: parts.output?.bytes ?? 0,
      truncated: parts.output?.truncated ?? false,
    },
    timing: {
      startedAt: startedAt.toISOString(),
      ...(parts.readyMs === undefined ? {} : { readyMs: parts.readyMs }),
      totalMs: Date.now() - startedAt.getTime(),
    },
  };
  return redactor.deep(result);
}
