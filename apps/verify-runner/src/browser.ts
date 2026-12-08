import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Browser, BrowserContext, LaunchOptions, Locator, Page } from "playwright";
import type { Scenario, Selector, Step } from "@lgtmoose/verify-scenarios";
import { abortPromise, delay, withTimeout } from "./process.js";
import type { Redactor } from "./redact.js";
import {
  emptyEvidence,
  type BlockedReason,
  type ScenarioResult,
  type Screenshot,
  type StepResult,
} from "./result.js";
import { cut } from "./text.js";

/** A page-produced string (console text, a URL, an error) is cut to this many characters. */
const MAX_EVIDENCE_TEXT = 1000;
/** Playwright's error text in a step's `detail`. */
const MAX_DETAIL = 1000;
/** Extra time past a step's timeout before the runner gives up on Playwright itself. */
const HARD_TIMEOUT_GRACE_MS = 2000;
/** Refused requests remembered per scenario, to judge `host_refused`. */
const MAX_REFUSALS = 100;

/**
 * Network errors that mean a host was refused, so the scenario couldn't reach something it
 * needed: a refused connection, the egress proxy turning a host away, or a name the runner's
 * network won't resolve (how a deny-by-default network without DNS refuses a host).
 */
const REFUSED = new Set([
  "net::ERR_CONNECTION_REFUSED",
  "net::ERR_TUNNEL_CONNECTION_FAILED",
  "net::ERR_PROXY_CONNECTION_FAILED",
  "net::ERR_NAME_NOT_RESOLVED",
]);

/**
 * Requests a step's outcome plausibly depends on: data the page fetches. A refused stylesheet,
 * font, image, script or beacon (analytics) doesn't excuse a failure.
 */
const DATA_REQUESTS = new Set(["fetch", "xhr", "eventsource", "websocket"]);

/**
 * How Chromium is launched: headless, with an empty environment (no proxy settings, tokens or
 * HOME from the runner's own), and with Playwright's signal handlers off, so a signal reaches the
 * runner, which stops the run in order, instead of closing the browser under a running step.
 */
export const CHROMIUM_LAUNCH_OPTIONS = {
  headless: true,
  env: {},
  handleSIGINT: false,
  handleSIGTERM: false,
  handleSIGHUP: false,
} as const satisfies LaunchOptions;

export async function launchChromium(): Promise<Browser> {
  const { chromium } = await import("playwright");
  return chromium.launch(CHROMIUM_LAUNCH_OPTIONS);
}

export interface ScenarioRunOptions {
  baseUrl: string;
  stepTimeoutMs: number;
  /** When the whole run must end (epoch ms). */
  deadline: number;
  outputDir: string;
  /** The scenario's position in the input, for unique screenshot paths. */
  scenarioIndex: number;
  screenshots: { remaining: number };
  maxConsoleErrors: number;
  maxFailedRequests: number;
  redactor: Redactor;
  signal?: AbortSignal;
}

interface Refusal {
  origin: string;
  at: number;
  relevant: boolean;
}

/** Runs one parsed scenario in a fresh browser context, so scenarios share no cookies or storage. */
export async function runScenario(
  browser: Browser,
  scenario: Scenario,
  options: ScenarioRunOptions,
): Promise<ScenarioResult> {
  const r = options.redactor.tag;
  const started = Date.now();
  const origin = new URL(options.baseUrl).origin;
  const evidence = emptyEvidence();
  const refusals: Refusal[] = [];
  const steps: StepResult[] = [];
  const stepStarts: number[] = [];
  const screenshots: Screenshot[] = [];
  const result: ScenarioResult = {
    id: scenario.id,
    title: scenario.title,
    verdict: "pass",
    durationMs: 0,
    steps,
    screenshots,
    evidence,
  };
  const block = (reason: BlockedReason, message: string) => {
    result.verdict = "blocked";
    result.reason = reason;
    result.message = message;
  };

  let context: BrowserContext | undefined;
  try {
    context = await browser.newContext({
      baseURL: options.baseUrl,
      serviceWorkers: "block",
      acceptDownloads: false,
    });
    const page = await context.newPage();
    page.setDefaultTimeout(options.stepTimeoutMs);
    page.setDefaultNavigationTimeout(options.stepTimeoutMs);
    collectEvidence(page, context, evidence, refusals, origin, options);

    for (const [index, step] of scenario.steps.entries()) {
      const remaining = options.deadline - Date.now();
      if (options.signal?.aborted) {
        steps.push(stepResult(index, step, "blocked", 0, "The run was stopped."));
        block("aborted", r`Step ${index + 1} didn't run: the run was stopped.`);
        break;
      }
      if (remaining <= 0) {
        steps.push(stepResult(index, step, "blocked", 0, "The run's time limit was reached."));
        block("time_limit", r`Step ${index + 1} didn't run: the run's time limit was reached.`);
        break;
      }
      // The total time left caps the step's own timeout. When that's what runs out, the step
      // didn't fail: the run ran out of time.
      const limitedByDeadline = remaining < options.stepTimeoutMs;
      const timeout = Math.min(options.stepTimeoutMs, remaining);
      const stepStarted = Date.now();
      stepStarts.push(stepStarted);
      const aborted = abortPromise(options.signal);
      const outcome = await withTimeout(
        Promise.race([
          runStep(page, step, { ...options, timeout, stepIndex: index, taken: screenshots }).catch(
            (error: unknown) => failure(step, error, timeout, options.redactor),
          ),
          aborted.promise,
        ]),
        timeout + HARD_TIMEOUT_GRACE_MS,
      );
      aborted.dispose();
      const durationMs = Date.now() - stepStarted;

      if (outcome === "aborted") {
        steps.push(
          stepResult(index, step, "blocked", durationMs, "The run was stopped during this step."),
        );
        block("aborted", r`Step ${index + 1} was stopped: the run was stopped.`);
        break;
      }
      const failed = outcome === undefined || !outcome.ok;
      if (failed && limitedByDeadline && Date.now() >= options.deadline) {
        steps.push(
          stepResult(
            index,
            step,
            "blocked",
            durationMs,
            "The run's time limit was reached during this step.",
          ),
        );
        block("time_limit", r`Step ${index + 1} didn't finish: the run's time limit was reached.`);
        break;
      }
      if (outcome === undefined) {
        const message = r`${describeStep(step)} didn't finish within ${timeout} ms.`;
        steps.push(stepResult(index, step, "fail", durationMs, message));
      } else {
        steps.push({
          ...stepResult(index, step, outcome.ok ? "pass" : "fail", durationMs),
          ...outcome.fields,
        });
      }
      const last = steps[steps.length - 1]!;
      if (last.status === "fail") {
        result.verdict = "fail";
        result.message = r`Step ${index + 1} failed: ` + (last.message ?? r`${describeStep(step)}`);
        break;
      }
    }
  } catch (error) {
    block(
      "runner_error",
      "The browser couldn't run the scenario: " + firstLine(error, options.redactor),
    );
  } finally {
    await context?.close().catch(() => undefined);
  }

  for (const index of scenario.steps.keys()) {
    if (index >= steps.length) steps.push(stepResult(index, scenario.steps[index]!, "skipped", 0));
  }

  // A failure can't be told apart from a bug when the failing step depended on a host that was
  // refused: a refused navigation, or data the page fetched during the failing step or the one
  // before it. Then the scenario is blocked. Any other refusal (a font, an analytics beacon) is
  // only evidence, and the failure stands.
  if (result.verdict === "fail") {
    const failedAt = steps.findIndex((step) => step.status === "fail");
    const from = stepStarts[Math.max(0, failedAt - 1)] ?? started;
    const refused = refusals.find((refusal) => refusal.relevant && refusal.at >= from);
    if (refused) {
      block(
        "host_refused",
        `${result.message ?? ""} ` +
          r`The page needed ${refused.origin}, which was refused, so this isn't counted as a failure.`,
      );
    }
  }
  result.durationMs = Date.now() - started;
  return result;
}

interface StepContext extends ScenarioRunOptions {
  timeout: number;
  stepIndex: number;
  taken: Screenshot[];
}

type StepOutcome = { ok: boolean; fields: Partial<Pick<StepResult, "message" | "detail">> };

const pass = (message?: string): StepOutcome => ({
  ok: true,
  fields: message === undefined ? {} : { message },
});

/** A failure. `detail` is untrusted text: it's cleaned and redacted before it's cut. */
function fail(message: string, redactor: Redactor, detail?: string): StepOutcome {
  return {
    ok: false,
    fields:
      detail === undefined
        ? { message }
        : { message, detail: cut(redactor.clean(detail), MAX_DETAIL) },
  };
}

async function runStep(page: Page, step: Step, ctx: StepContext): Promise<StepOutcome> {
  const { timeout, redactor } = ctx;
  const r = redactor.tag;
  switch (step.action) {
    case "navigate":
      await page.goto(absolute(step.url, ctx.baseUrl), { timeout, waitUntil: "load" });
      return pass();
    case "click":
      await locate(page, step.target).click({ timeout });
      return pass();
    case "fill":
      await locate(page, step.target).fill(step.value, { timeout });
      return pass();
    case "select":
      await locate(page, step.target).selectOption(step.option, { timeout });
      return pass();
    case "press":
      if (step.target) await locate(page, step.target).press(step.key, { timeout });
      else await page.keyboard.press(step.key);
      return pass();
    case "wait_for":
      await locate(page, step.target).waitFor({ state: step.state ?? "visible", timeout });
      return pass();
    case "expect_visible":
      await locate(page, step.target).waitFor({ state: "visible", timeout });
      return pass();
    case "expect_text":
      return expectText(locate(page, step.target), step, timeout, redactor);
    case "expect_url":
      return expectUrl(
        page,
        absolute(step.url, ctx.baseUrl),
        step.match ?? "exact",
        timeout,
        redactor,
      );
    case "expect_status": {
      const response = await page.request.fetch(absolute(step.url, ctx.baseUrl), {
        method: step.method ?? "GET",
        timeout,
        maxRedirects: 0,
        failOnStatusCode: false,
      });
      const status = response.status();
      await response.dispose();
      return status === step.status
        ? pass()
        : fail(
            r`Expected ${step.method ?? "GET"} ${step.url} to answer ${step.status}, but it answered ${status}.`,
            redactor,
          );
    }
    case "screenshot": {
      if (ctx.screenshots.remaining <= 0) {
        return pass("Not taken: the run's screenshot limit was reached.");
      }
      // Unique by position, whatever the scenario's id and the screenshot's name.
      const file = `${pad(ctx.scenarioIndex + 1)}-${pad(ctx.stepIndex + 1)}-${step.name}.png`;
      const path = join("screenshots", file);
      const image = await page.screenshot({ fullPage: step.fullPage ?? false, timeout });
      await mkdir(join(ctx.outputDir, "screenshots"), { recursive: true, mode: 0o700 });
      // It may show an env value, so it's as private as the result.
      await writeFile(join(ctx.outputDir, path), image, { mode: 0o600 });
      ctx.screenshots.remaining -= 1;
      ctx.taken.push({ name: step.name, path, mayShowEnvValues: true });
      return pass();
    }
  }
}

/** Polls the element's text until it matches or the step's time runs out. */
async function expectText(
  locator: Locator,
  step: Extract<Step, { action: "expect_text" }>,
  timeout: number,
  redactor: Redactor,
): Promise<StepOutcome> {
  const r = redactor.tag;
  const deadline = Date.now() + timeout;
  const want = normalize(step.text);
  let seen: string | undefined;
  for (;;) {
    const left = deadline - Date.now();
    if (left <= 0) break;
    try {
      seen = normalize(await locator.innerText({ timeout: left }));
      if (step.exact ? seen === want : seen.includes(want)) return pass();
    } catch (error) {
      if (seen === undefined) {
        return fail(
          r`${describeSelector(step.target)} wasn't found to check its text for "${step.text}".`,
          redactor,
          firstLine(error, redactor),
        );
      }
    }
    await delay(Math.min(100, deadline - Date.now()));
  }
  return fail(
    r`Expected ${describeSelector(step.target)} to ${step.exact ? "be" : "contain"} "${step.text}", but it didn't within ${timeout} ms.`,
    redactor,
    seen === undefined ? undefined : `It showed: "${cut(redactor.clean(seen), 300)}"`,
  );
}

async function expectUrl(
  page: Page,
  want: string,
  match: "exact" | "prefix",
  timeout: number,
  redactor: Redactor,
): Promise<StepOutcome> {
  const deadline = Date.now() + timeout;
  for (;;) {
    const url = page.url();
    if (match === "exact" ? url === want : url.startsWith(want)) return pass();
    if (Date.now() >= deadline) {
      return fail(
        redactor.tag`Expected the URL to ${match === "exact" ? "be" : "start with"} ${want}.`,
        redactor,
        `It was ${cut(redactor.clean(url), 300)}`,
      );
    }
    await delay(Math.min(100, deadline - Date.now()));
  }
}

/** Builds a locator. Each selector's value is matched as plain text, never run or parsed. */
export function locate(page: Page, selector: Selector): Locator {
  const exact =
    "exact" in selector && selector.exact !== undefined ? { exact: selector.exact } : {};
  if ("role" in selector) {
    return page.getByRole(selector.role, {
      ...exact,
      ...(selector.name === undefined ? {} : { name: selector.name }),
    });
  }
  if ("label" in selector) return page.getByLabel(selector.label, exact);
  if ("text" in selector) return page.getByText(selector.text, exact);
  return page.getByTestId(selector.testId);
}

/** Collects what the page produced. Every string is redacted, then cleaned, then cut. */
function collectEvidence(
  page: Page,
  context: BrowserContext,
  evidence: ScenarioResult["evidence"],
  refusals: Refusal[],
  appOrigin: string,
  options: ScenarioRunOptions,
): void {
  const clean = (text: string, max: number) => cut(options.redactor.clean(text), max);
  const addConsole = (text: string, url?: string) => {
    if (evidence.consoleErrors.length >= options.maxConsoleErrors) {
      evidence.dropped.consoleErrors += 1;
      return;
    }
    evidence.consoleErrors.push({
      text: clean(text, MAX_EVIDENCE_TEXT),
      ...(url ? { url: clean(url, MAX_EVIDENCE_TEXT) } : {}),
    });
  };
  const addRequest = (request: {
    method: string;
    url: string;
    status?: number;
    error?: string;
  }) => {
    if (evidence.failedRequests.length >= options.maxFailedRequests) {
      evidence.dropped.failedRequests += 1;
      return;
    }
    evidence.failedRequests.push({
      ...request,
      method: clean(request.method, 20),
      url: clean(request.url, MAX_EVIDENCE_TEXT),
      ...(request.error === undefined ? {} : { error: clean(request.error, 200) }),
    });
  };
  page.on("console", (message) => {
    if (message.type() === "error") addConsole(message.text(), message.location().url);
  });
  page.on("pageerror", (error) => addConsole(`Uncaught ${error.name}: ${error.message}`));
  context.on("requestfailed", (request) => {
    const error = request.failure()?.errorText ?? "unknown error";
    addRequest({ method: request.method(), url: request.url(), error });
    const origin = originOf(request.url());
    if (REFUSED.has(error) && origin !== appOrigin) {
      const shown = options.redactor.clean(origin);
      if (!evidence.refusedOrigins.includes(shown) && evidence.refusedOrigins.length < 20) {
        evidence.refusedOrigins.push(shown);
      }
      if (refusals.length < MAX_REFUSALS) {
        refusals.push({
          origin: shown,
          at: Date.now(),
          relevant: request.isNavigationRequest() || DATA_REQUESTS.has(request.resourceType()),
        });
      }
    }
  });
  context.on("response", (response) => {
    if (response.status() >= 400) {
      addRequest({
        method: response.request().method(),
        url: response.url(),
        status: response.status(),
      });
    }
  });
}

function failure(step: Step, error: unknown, timeout: number, redactor: Redactor): StepOutcome {
  const timedOut = error instanceof Error && error.name === "TimeoutError";
  const what = describeStep(step);
  return fail(
    timedOut ? redactor.tag`${what} timed out after ${timeout} ms.` : redactor.tag`${what} failed.`,
    redactor,
    firstLine(error, redactor),
  );
}

function stepResult(
  index: number,
  step: Step,
  status: StepResult["status"],
  durationMs: number,
  message?: string,
): StepResult {
  return {
    index,
    action: step.action,
    step,
    status,
    durationMs,
    ...(message === undefined ? {} : { message }),
  };
}

export function describeStep(step: Step): string {
  switch (step.action) {
    case "navigate":
      return `Opening ${step.url}`;
    case "click":
      return `Clicking ${describeSelector(step.target)}`;
    case "fill":
      return `Filling ${describeSelector(step.target)}`;
    case "select":
      return `Selecting "${step.option}" in ${describeSelector(step.target)}`;
    case "press":
      return `Pressing ${step.key}${step.target ? ` in ${describeSelector(step.target)}` : ""}`;
    case "wait_for":
      return `Waiting for ${describeSelector(step.target)} to be ${step.state ?? "visible"}`;
    case "expect_visible":
      return `Expecting ${describeSelector(step.target)} to be visible`;
    case "expect_text":
      return `Expecting ${describeSelector(step.target)} to show "${step.text}"`;
    case "expect_url":
      return `Expecting the URL ${step.url}`;
    case "expect_status":
      return `Requesting ${step.url}`;
    case "screenshot":
      return `Taking screenshot ${step.name}`;
  }
}

export function describeSelector(selector: Selector): string {
  if ("role" in selector) {
    return selector.name === undefined
      ? `the ${selector.role}`
      : `the ${selector.role} "${selector.name}"`;
  }
  if ("label" in selector) return `the field labelled "${selector.label}"`;
  if ("text" in selector) return `the text "${selector.text}"`;
  return `the element with test id "${selector.testId}"`;
}

function absolute(url: string, baseUrl: string): string {
  return new URL(url, baseUrl).href;
}

function originOf(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return "an unknown origin";
  }
}

function normalize(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

/** The first part of an error, before Playwright's call log: cleaned, redacted, then cut. */
function firstLine(error: unknown, redactor: Redactor): string {
  const text = error instanceof Error ? error.message : String(error);
  const [head = ""] = text.split(/\n\s*Call log:/);
  return cut(redactor.clean(head).trim(), MAX_DETAIL);
}
