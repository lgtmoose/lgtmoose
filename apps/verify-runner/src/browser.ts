import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { Browser, BrowserContext, Locator, Page } from "playwright";
import type { Scenario, Selector, Step } from "@lgtmoose/verify-scenarios";
import { delay, sanitize, withTimeout } from "./process.js";
import { emptyEvidence, type ScenarioResult, type Screenshot, type StepResult } from "./result.js";

/** A page-produced string (console text, a URL, an error) is cut to this many characters. */
const MAX_EVIDENCE_TEXT = 1000;
/** Playwright's error text in a step's `detail`. */
const MAX_DETAIL = 1000;
/** Extra time past a step's timeout before the runner gives up on Playwright itself. */
const HARD_TIMEOUT_GRACE_MS = 2000;

/**
 * Network errors that mean a connection was refused, so the scenario couldn't reach a host it
 * needed: the app's server for another origin, or the egress proxy turning a host away.
 */
const REFUSED = new Set([
  "net::ERR_CONNECTION_REFUSED",
  "net::ERR_TUNNEL_CONNECTION_FAILED",
  "net::ERR_PROXY_CONNECTION_FAILED",
]);

export interface ScenarioRunOptions {
  baseUrl: string;
  stepTimeoutMs: number;
  /** When the whole run must end (epoch ms). */
  deadline: number;
  outputDir: string;
  screenshots: { remaining: number };
  maxConsoleErrors: number;
  maxFailedRequests: number;
  signal?: AbortSignal;
}

/** Runs one parsed scenario in a fresh browser context, so scenarios share no cookies or storage. */
export async function runScenario(
  browser: Browser,
  scenario: Scenario,
  options: ScenarioRunOptions,
): Promise<ScenarioResult> {
  const started = Date.now();
  const origin = new URL(options.baseUrl).origin;
  const evidence = emptyEvidence();
  const steps: StepResult[] = [];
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
    collectEvidence(page, context, evidence, options);

    for (const [index, step] of scenario.steps.entries()) {
      const remaining = options.deadline - Date.now();
      if (options.signal?.aborted || remaining <= 0) {
        steps.push(stepResult(index, step, "blocked", 0, "The run's time limit was reached."));
        result.verdict = "blocked";
        result.reason = "time_limit";
        result.message = `Step ${index + 1} (${step.action}) didn't run: the run's time limit was reached.`;
        break;
      }
      const timeout = Math.min(options.stepTimeoutMs, remaining);
      const stepStarted = Date.now();
      const outcome = await withTimeout(
        runStep(page, step, { ...options, timeout, scenarioId: scenario.id, taken: screenshots }),
        timeout + HARD_TIMEOUT_GRACE_MS,
      ).catch((error: unknown) => failure(step, error, timeout));
      const durationMs = Date.now() - stepStarted;
      if (outcome === undefined) {
        const message = `${describeStep(step)} didn't finish within ${timeout} ms.`;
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
        result.message = `Step ${index + 1} failed: ${last.message ?? describeStep(step)}`;
        break;
      }
    }
  } catch (error) {
    result.verdict = "blocked";
    result.reason = "runner_error";
    result.message = `The browser couldn't run the scenario: ${firstLine(error)}`;
  } finally {
    await context?.close().catch(() => undefined);
  }

  for (const index of scenario.steps.keys()) {
    if (index >= steps.length) steps.push(stepResult(index, scenario.steps[index]!, "skipped", 0));
  }

  // A failure while a connection to another host was refused can't be told apart from a bug:
  // the scenario is blocked, not failed.
  if (result.verdict === "fail") {
    const refused = evidence.failedRequests.find(
      (request) =>
        request.error !== undefined &&
        REFUSED.has(request.error) &&
        originOf(request.url) !== origin,
    );
    if (refused) {
      result.verdict = "blocked";
      result.reason = "host_refused";
      result.message = `${result.message ?? "A step failed"} A connection to ${originOf(refused.url)} was refused (${refused.error}), so this isn't counted as a failure.`;
    }
  }
  result.durationMs = Date.now() - started;
  return result;
}

interface StepContext extends ScenarioRunOptions {
  timeout: number;
  scenarioId: string;
  taken: Screenshot[];
}

type StepOutcome = { ok: boolean; fields: Partial<Pick<StepResult, "message" | "detail">> };

const pass = (message?: string): StepOutcome => ({
  ok: true,
  fields: message === undefined ? {} : { message },
});
const fail = (message: string, detail?: string): StepOutcome => ({
  ok: false,
  fields: detail === undefined ? { message } : { message, detail: cut(detail, MAX_DETAIL) },
});

async function runStep(page: Page, step: Step, ctx: StepContext): Promise<StepOutcome> {
  const { timeout } = ctx;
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
      return expectText(locate(page, step.target), step, timeout);
    case "expect_url":
      return expectUrl(page, absolute(step.url, ctx.baseUrl), step.match ?? "exact", timeout);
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
            `Expected ${step.method ?? "GET"} ${step.url} to answer ${step.status}, but it answered ${status}.`,
          );
    }
    case "screenshot": {
      if (ctx.screenshots.remaining <= 0) {
        return pass("Not taken: the run's screenshot limit was reached.");
      }
      ctx.screenshots.remaining -= 1;
      const path = join("screenshots", `${ctx.scenarioId}--${step.name}.png`);
      await mkdir(join(ctx.outputDir, "screenshots"), { recursive: true });
      await page.screenshot({
        path: join(ctx.outputDir, path),
        fullPage: step.fullPage ?? false,
        timeout,
      });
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
): Promise<StepOutcome> {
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
          `${describeSelector(step.target)} wasn't found to check its text for "${step.text}".`,
          firstLine(error),
        );
      }
    }
    await delay(Math.min(100, deadline - Date.now()));
  }
  return fail(
    `Expected ${describeSelector(step.target)} to ${step.exact ? "be" : "contain"} "${step.text}", but it didn't within ${timeout} ms.`,
    seen === undefined ? undefined : `It showed: "${cut(seen, 300)}"`,
  );
}

async function expectUrl(
  page: Page,
  want: string,
  match: "exact" | "prefix",
  timeout: number,
): Promise<StepOutcome> {
  const deadline = Date.now() + timeout;
  for (;;) {
    const url = page.url();
    if (match === "exact" ? url === want : url.startsWith(want)) return pass();
    if (Date.now() >= deadline) {
      return fail(
        `Expected the URL to ${match === "exact" ? "be" : "start with"} ${want}, but it was ${cut(url, 300)}.`,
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

function collectEvidence(
  page: Page,
  context: BrowserContext,
  evidence: ScenarioResult["evidence"],
  options: ScenarioRunOptions,
): void {
  const addConsole = (text: string, url?: string) => {
    if (evidence.consoleErrors.length >= options.maxConsoleErrors) {
      evidence.dropped.consoleErrors += 1;
      return;
    }
    evidence.consoleErrors.push({
      text: cut(sanitize(text), MAX_EVIDENCE_TEXT),
      ...(url ? { url: cut(url, MAX_EVIDENCE_TEXT) } : {}),
    });
  };
  const addRequest = (request: FailedRequestInput) => {
    if (evidence.failedRequests.length >= options.maxFailedRequests) {
      evidence.dropped.failedRequests += 1;
      return;
    }
    evidence.failedRequests.push({ ...request, url: cut(request.url, MAX_EVIDENCE_TEXT) });
  };
  page.on("console", (message) => {
    if (message.type() === "error") addConsole(message.text(), message.location().url);
  });
  page.on("pageerror", (error) => addConsole(`Uncaught ${error.name}: ${error.message}`));
  context.on("requestfailed", (request) => {
    addRequest({
      method: request.method(),
      url: request.url(),
      error: cut(request.failure()?.errorText ?? "unknown error", 200),
    });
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

type FailedRequestInput = ScenarioResult["evidence"]["failedRequests"][number];

function failure(step: Step, error: unknown, timeout: number): StepOutcome {
  const timedOut = error instanceof Error && error.name === "TimeoutError";
  const what = describeStep(step);
  return fail(
    timedOut ? `${what} timed out after ${timeout} ms.` : `${what} failed.`,
    firstLine(error),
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

function firstLine(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  // Playwright appends a call log and, for some errors, ANSI-coloured hints.
  const [head = ""] = text.split(/\n\s*Call log:/);
  return cut(sanitize(head).trim(), MAX_DETAIL);
}

function cut(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}…`;
}
