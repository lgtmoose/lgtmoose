import { chmod, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Browser, BrowserContext, LaunchOptions, Locator, Page, Request } from "playwright";
import type { Scenario, Selector, Step } from "@lgtmoose/verify-scenarios";
import { abortPromise, delay, withTimeout } from "./process.js";
import { OutOfTime, type Redactor } from "./redact.js";
import {
  blockedScenario,
  emptyEvidence,
  type BlockedReason,
  type ScenarioResult,
  type Screenshot,
  type StepResult,
} from "./result.js";

/** A page-produced string (console text, a URL, an error) is cut to this many characters. */
const MAX_EVIDENCE_TEXT = 1000;
/** Playwright's error text in a step's `detail`. */
const MAX_DETAIL = 1000;
/**
 * Page text cleaned while a step runs (a step's `detail`) gets this long at most; past it, the
 * text is replaced by NOT_CLEANED.
 */
const STEP_CLEAN_MS = 1000;
/** What a step's page text is replaced with when it couldn't be cleaned in time. */
export const NOT_CLEANED = "[not shown: it couldn't be cleaned in time]";
/** Extra time past a step's timeout before the runner gives up on Playwright itself. */
const HARD_TIMEOUT_GRACE_MS = 2000;
/** How long before the run's deadline a failed step still counts as out of time. */
const DEADLINE_SLACK_MS = 20;
/**
 * A page-produced string is held raw, until it's cleaned, up to this many characters. Past it, the
 * cleaned text stays clear of where the raw text was cut (see `Redactor.cleanCut`).
 */
const MAX_RAW_EVIDENCE = 256 * 1024;
/**
 * A scenario's evidence is cleaned after it ends, for at most this long, and never past the run's
 * deadline (or for MIN_EVIDENCE_CLEANING_MS when the deadline has passed), so one scenario's
 * evidence can't take a later scenario's time. What isn't cleaned by then is dropped and counted.
 */
const EVIDENCE_CLEANING_MS = 2000;
const MIN_EVIDENCE_CLEANING_MS = 500;
/**
 * Distinct refused origins remembered per scenario, so a page that makes up hosts can't grow the
 * set without end. Past it, each refusal of an origin not remembered is counted as dropped.
 */
const MAX_SEEN_ORIGINS = 200;
/** The latest refusals remembered per scenario, to judge `host_refused`. */
const MAX_REFUSALS = 100;
/** Refused origins listed per scenario; past this many they're only counted. */
const MAX_REFUSED_ORIGINS = 20;

/**
 * Network errors that mean a host was refused, so the scenario couldn't reach something it
 * needed: a refused connection, the egress proxy turning a host away, or a name the runner's
 * network won't resolve (how a deny-by-default network without DNS refuses a host). They only
 * count for a host off loopback: nothing on loopback is behind the egress policy, so a refused
 * connection there is the app's own doing.
 */
const REFUSED = new Set([
  "net::ERR_CONNECTION_REFUSED",
  "net::ERR_TUNNEL_CONNECTION_FAILED",
  "net::ERR_PROXY_CONNECTION_FAILED",
  "net::ERR_NAME_NOT_RESOLVED",
]);

/**
 * Requests a step's outcome plausibly depends on, besides a main-frame navigation and a WebSocket:
 * data the page fetches. Every fetch and XHR counts, analytics sent that way included, since the
 * runner can't tell them apart. A refused stylesheet, font, image, script, frame or
 * `navigator.sendBeacon` ping doesn't excuse a failure.
 */
const DATA_REQUESTS = new Set(["fetch", "xhr", "eventsource"]);

/** Hosts on loopback, where a refusal isn't the egress policy's. */
export function onLoopback(origin: string): boolean {
  try {
    // Chromium resolves `localhost` and every name under it to loopback, with or without the
    // trailing dot. The unspecified addresses, 0.0.0.0 and [::], connect to the local host on
    // Linux, so they're loopback too, and so is 127.0.0.0/8 written as an IPv4-mapped address.
    const host = new URL(origin).hostname.replace(/\.$/, "");
    return (
      host === "localhost" ||
      host.endsWith(".localhost") ||
      host === "[::1]" ||
      host === "0.0.0.0" ||
      host === "[::]" ||
      // IPv4-mapped loopback, ::ffff:127.0.0.0/8, which the URL parser writes in hex.
      /^\[::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}\]$/.test(host) ||
      /^127\.\d+\.\d+\.\d+$/.test(host)
    );
  } catch {
    return false;
  }
}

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
  /** The run input's `env`, which a `fill` step's `fromEnv` reads. */
  env: Readonly<Record<string, string>>;
  signal?: AbortSignal;
}

/**
 * The fewest characters (leading and trailing whitespace aside) of a value a `fill` step types
 * from the run's environment. Every env value is redacted, but one this short is too easily
 * ordinary text: the redactor matches a value under 6 characters only as a whole word.
 */
export const MIN_FILL_ENV_LENGTH = 8;

/**
 * Why a scenario can't run for the values its `fill` steps type from the run's environment
 * (`fromEnv`): the first such step whose variable is missing or empty (`env_missing`), or whose
 * value is shorter than MIN_FILL_ENV_LENGTH (`env_value_short`). Undefined when it can run. The
 * message names the variable, never its value.
 */
export function fillEnvProblem(
  scenario: Scenario,
  env: Readonly<Record<string, string>>,
  redactor: Redactor,
): { reason: BlockedReason; message: string } | undefined {
  const r = redactor.tag;
  for (const [index, step] of scenario.steps.entries()) {
    if (step.action !== "fill" || step.fromEnv === undefined) continue;
    const value = envValue(env, step.fromEnv);
    if (value === undefined || value === "") {
      return {
        reason: "env_missing",
        message: r`Step ${index + 1} fills ${step.fromEnv}, which is missing or empty in the run's environment.`,
      };
    }
    if (value.trim().length < MIN_FILL_ENV_LENGTH) {
      return {
        reason: "env_value_short",
        message: r`Step ${index + 1} fills ${step.fromEnv}, whose value is shorter than ${MIN_FILL_ENV_LENGTH} characters.`,
      };
    }
  }
  return undefined;
}

/** A variable's value, from the env's own properties only. */
function envValue(env: Readonly<Record<string, string>>, name: string): string | undefined {
  return Object.hasOwn(env, name) ? env[name] : undefined;
}

/** Runs one parsed scenario in a fresh browser context, so scenarios share no cookies or storage. */
export async function runScenario(
  browser: Browser,
  scenario: Scenario,
  options: ScenarioRunOptions,
): Promise<ScenarioResult> {
  const r = options.redactor.tag;
  // Checked before the browser opens anything: a scenario that can't type its values never runs.
  const problem = fillEnvProblem(scenario, options.env, options.redactor);
  if (problem) return blockedScenario(scenario.id, scenario.title, problem.reason, problem.message);
  const started = Date.now();
  const origin = new URL(options.baseUrl).origin;
  const evidence = emptyEvidence();
  /** When each refusal that can excuse a failure happened, the latest ones. */
  const refusals: number[] = [];
  const steps: StepResult[] = [];
  const stepStarts: number[] = [];
  const screenshots: Screenshot[] = [];
  /** The fields a step filled from the run's environment, masked in later screenshots. */
  const masks: Locator[] = [];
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

  // Set when the browser or the page goes away under the scenario: that's the runner's failure,
  // not the app's, so the step is blocked as runner_error rather than failed.
  let lost: string | undefined;
  const onDisconnected = () => {
    lost ??= "The browser closed during this step.";
  };
  browser.on("disconnected", onDisconnected);
  const pending = pendingEvidence();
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
    page.on("crash", () => {
      lost ??= "The page crashed during this step.";
    });
    collectEvidence(page, context, pending, evidence, refusals, origin, options);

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
          runStep(page, step, {
            ...options,
            timeout,
            stepIndex: index,
            taken: screenshots,
            masks,
          }).catch((error: unknown) => failure(step, error, timeout, options.redactor)),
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
      if (failed && (lost || !browser.isConnected() || page.isClosed())) {
        // The step can fail before the browser's `disconnected` event arrives, so without an event
        // the message doesn't guess which of the two went.
        const message = lost ?? "The browser or the page closed during this step.";
        steps.push(stepResult(index, step, "blocked", durationMs, message));
        block("runner_error", r`Step ${index + 1} didn't finish: ` + message);
        break;
      }
      if (failed && limitedByDeadline && timeRanOut(Date.now(), options.deadline)) {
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
    browser.off("disconnected", onDisconnected);
    await context?.close().catch(() => undefined);
  }
  // Cleaned now, not as the page produced it: one cut can take a while with long env values, and
  // here it's bounded by the run's time and stops on abort.
  await cleanEvidence(pending, evidence, options.redactor, {
    until: evidenceDeadline(Date.now(), options.deadline),
    ...(options.signal ? { signal: options.signal } : {}),
  });

  for (const index of scenario.steps.keys()) {
    if (index >= steps.length) steps.push(stepResult(index, scenario.steps[index]!, "skipped", 0));
  }

  // A failure can't be told apart from a bug when the failing step depended on a host that was
  // refused: a refused main-frame navigation, WebSocket or data request (see DATA_REQUESTS)
  // during the failing step or the one before it. Then the scenario is blocked. Any other refusal
  // (a font, an image, a frame) is only evidence, and the failure stands.
  if (result.verdict === "fail") {
    const failedAt = steps.findIndex((step) => step.status === "fail");
    const from = stepStarts[Math.max(0, failedAt - 1)] ?? started;
    const refused = refusals.some((at) => at >= from);
    if (refused) {
      block(
        "host_refused",
        // Fixed wording: the origin is the page's choice, so it's only in the evidence.
        `${result.message ?? ""} A host the step needed was refused, so this isn't counted as a failure (see evidence.refusedOrigins).`,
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
  masks: Locator[];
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
        : { message, detail: cutInTime(redactor, detail, MAX_DETAIL) },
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
    case "fill": {
      const locator = locate(page, step.target);
      if (step.fromEnv === undefined) {
        await locator.fill(step.value ?? "", { timeout });
        return pass();
      }
      // `fillEnvProblem` checked the value before the scenario ran.
      const value = envValue(ctx.env, step.fromEnv) ?? "";
      // Masked before it's filled, so a screenshot is masked even after a fill that timed out.
      ctx.masks.push(locator);
      await locator.fill(value, { timeout });
      return pass();
    }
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
      // The name is the scenario's text, so it's redacted like the step echo, in the result and in
      // the file name. The file is unique by position, whatever the id and the name.
      const name = redactor.text(step.name);
      const file = `${pad(ctx.scenarioIndex + 1)}-${pad(ctx.stepIndex + 1)}-${name === step.name ? name : "redacted"}.png`;
      const path = join("screenshots", file);
      // Fields filled from the run's environment are masked, beside the text redaction.
      const image = await page.screenshot({
        fullPage: step.fullPage ?? false,
        timeout,
        ...(ctx.masks.length > 0 ? { mask: ctx.masks } : {}),
      });
      // It may show an env value, so it's as private as the result. The file's mode is set
      // outright: an existing file keeps its own otherwise. A folder the runner creates is 0700;
      // one that was already there is someone else's, and keeps its mode.
      const folder = join(ctx.outputDir, "screenshots");
      if (await mkdir(folder, { recursive: true, mode: 0o700 })) await chmod(folder, 0o700);
      await writeFile(join(ctx.outputDir, path), image, { mode: 0o600 });
      await chmod(join(ctx.outputDir, path), 0o600);
      ctx.screenshots.remaining -= 1;
      ctx.taken.push({ name, path, mayShowEnvValues: true });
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
  // The text as the page gave it: cleaned before its whitespace is collapsed, since `\s` also
  // matches characters `sanitize` strips (U+FEFF, U+2028), which would split a value with a space.
  let seen: string | undefined;
  for (;;) {
    const left = deadline - Date.now();
    if (left <= 0) break;
    try {
      seen = await locator.innerText({ timeout: left });
      const shown = normalize(seen);
      if (step.exact ? shown === want : shown.includes(want)) return pass();
    } catch (error) {
      if (seen === undefined) {
        // Only a timeout means the element wasn't there; anything else (several elements
        // matched, the page went away) is reported as it is.
        const timedOut = error instanceof Error && error.name === "TimeoutError";
        return fail(
          timedOut
            ? r`${describeSelector(step.target)} wasn't found to check its text for "${step.text}".`
            : r`${describeSelector(step.target)} couldn't be read to check its text for "${step.text}".`,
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
    seen === undefined ? undefined : `It showed: "${normalize(cutInTime(redactor, seen, 300))}"`,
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
        `It was ${cutInTime(redactor, url, 300)}`,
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

/** A page-produced string, held raw (up to MAX_RAW_EVIDENCE characters) until it's cleaned. */
interface RawText {
  text: string;
  /** False when the text was longer and only its start is held. */
  complete: boolean;
}

/**
 * Holds a page-produced string, its first MAX_RAW_EVIDENCE characters. The start is copied into a
 * string of its own: a slice of a string can keep the whole string alive in V8, so 30 console
 * errors of 16 MB each would otherwise hold half a gigabyte. A round trip through a buffer copies
 * every UTF-16 code unit as it is, lone surrogates included.
 */
export function raw(text: string): RawText {
  const complete = text.length <= MAX_RAW_EVIDENCE;
  const start = complete ? text : text.slice(0, MAX_RAW_EVIDENCE);
  return { text: Buffer.from(start, "utf16le").toString("utf16le"), complete };
}

/** Evidence as the page produced it, not yet cleaned. */
export interface PendingEvidence {
  /** Distinct refused origins to list, and every origin seen (up to MAX_SEEN_ORIGINS). */
  refusedOrigins: RawText[];
  seenOrigins: Set<string>;
  consoleErrors: { text: RawText; url?: RawText }[];
  failedRequests: {
    method: RawText;
    url: RawText;
    status?: number;
    error?: RawText;
  }[];
}

export function pendingEvidence(): PendingEvidence {
  return { refusedOrigins: [], seenOrigins: new Set(), consoleErrors: [], failedRequests: [] };
}

/**
 * Whether a step that failed at `now` failed because the run's time ran out. A timer can fire up to
 * a millisecond before the clock reaches its time, so a failure just before the deadline counts.
 */
export function timeRanOut(now: number, deadline: number): boolean {
  return now >= deadline - DEADLINE_SLACK_MS;
}

/**
 * Until when a scenario's evidence is cleaned, once it ends at `now`: EVIDENCE_CLEANING_MS, cut
 * short by the run's deadline, but never less than MIN_EVIDENCE_CLEANING_MS.
 */
export function evidenceDeadline(now: number, deadline: number): number {
  return Math.min(now + EVIDENCE_CLEANING_MS, Math.max(deadline, now + MIN_EVIDENCE_CLEANING_MS));
}

/**
 * Notes a refused origin, raw: the first MAX_REFUSED_ORIGINS distinct ones are listed, the rest
 * counted once each. The set of origins seen is bounded too (MAX_SEEN_ORIGINS); past it, a refusal
 * of an origin not in it is counted each time.
 */
export function noteRefusedOrigin(
  pending: PendingEvidence,
  evidence: ScenarioResult["evidence"],
  origin: string,
): void {
  // Keyed on the start that can be shown, held as a copy of its own (see `raw`).
  const key = raw(origin.slice(0, MAX_EVIDENCE_TEXT)).text;
  if (pending.seenOrigins.has(key)) return;
  if (pending.seenOrigins.size >= MAX_SEEN_ORIGINS) {
    evidence.dropped.refusedOrigins += 1;
    return;
  }
  pending.seenOrigins.add(key);
  if (pending.refusedOrigins.length < MAX_REFUSED_ORIGINS) pending.refusedOrigins.push(raw(origin));
  else evidence.dropped.refusedOrigins += 1;
}

/**
 * Cleans held evidence into the result, in the order the page produced it, until `until` or an
 * abort. It yields to other events between items, so an abort during cleaning is seen. What's
 * left then is dropped and counted in `evidence.dropped`, never shown raw.
 */
export async function cleanEvidence(
  pending: PendingEvidence,
  evidence: ScenarioResult["evidence"],
  redactor: Redactor,
  budget: { until: number; signal?: AbortSignal },
): Promise<void> {
  // The budget holds inside an item too: a cut that runs past it throws, and the item is dropped.
  const clean = (value: RawText, max: number) =>
    redactor.cleanCut(value.text, max, { complete: value.complete, until: budget.until });
  const open = async () => {
    await new Promise<void>((resolve) => setImmediate(resolve));
    return Date.now() < budget.until && !budget.signal?.aborted;
  };
  /** Cleans one item, or returns undefined when the time ran out. */
  const within = <T>(make: () => T): T | undefined => {
    try {
      return make();
    } catch (error) {
      if (error instanceof OutOfTime) return undefined;
      throw error;
    }
  };
  for (const origin of pending.refusedOrigins) {
    const shown = (await open()) ? within(() => clean(origin, MAX_EVIDENCE_TEXT)) : undefined;
    if (shown === undefined) evidence.dropped.refusedOrigins += 1;
    else evidence.refusedOrigins.push(shown);
  }
  for (const item of pending.consoleErrors) {
    const shown = (await open())
      ? within(() => ({
          text: clean(item.text, MAX_EVIDENCE_TEXT),
          ...(item.url ? { url: clean(item.url, MAX_EVIDENCE_TEXT) } : {}),
        }))
      : undefined;
    if (shown === undefined) evidence.dropped.consoleErrors += 1;
    else evidence.consoleErrors.push(shown);
  }
  for (const item of pending.failedRequests) {
    const shown = (await open())
      ? within(() => ({
          method: clean(item.method, 20),
          url: clean(item.url, MAX_EVIDENCE_TEXT),
          ...(item.status === undefined ? {} : { status: item.status }),
          ...(item.error === undefined ? {} : { error: clean(item.error, 200) }),
        }))
      : undefined;
    if (shown === undefined) evidence.dropped.failedRequests += 1;
    else evidence.failedRequests.push(shown);
  }
  pending.refusedOrigins = [];
  pending.consoleErrors = [];
  pending.failedRequests = [];
}

/**
 * Collects what the page produced, raw: it's cleaned once the scenario ends (`cleanEvidence`), so
 * the page's events cost no more than a copy. Each kind is capped by count here.
 */
function collectEvidence(
  page: Page,
  context: BrowserContext,
  pending: PendingEvidence,
  evidence: ScenarioResult["evidence"],
  refusals: number[],
  appOrigin: string,
  options: ScenarioRunOptions,
): void {
  const addConsole = (text: string, url?: string) => {
    if (pending.consoleErrors.length >= options.maxConsoleErrors) {
      evidence.dropped.consoleErrors += 1;
      return;
    }
    pending.consoleErrors.push({ text: raw(text), ...(url ? { url: raw(url) } : {}) });
  };
  const addRequest = (request: {
    method: string;
    url: string;
    status?: number;
    error?: string;
  }) => {
    if (pending.failedRequests.length >= options.maxFailedRequests) {
      evidence.dropped.failedRequests += 1;
      return;
    }
    pending.failedRequests.push({
      method: raw(request.method),
      url: raw(request.url),
      ...(request.status === undefined ? {} : { status: request.status }),
      ...(request.error === undefined ? {} : { error: raw(request.error) }),
    });
  };
  page.on("console", (message) => {
    if (message.type() === "error") addConsole(message.text(), message.location().url);
  });
  page.on("pageerror", (error) => addConsole(`Uncaught ${error.name}: ${error.message}`));
  const refused = (url: string, error: string, relevant: boolean) => {
    const origin = originOf(url);
    if (!REFUSED.has(error) || origin === appOrigin || onLoopback(origin)) return;
    noteRefusedOrigin(pending, evidence, origin);
    // Only refusals that can excuse a failure are kept, the latest ones, so many refused images
    // can't push out a refused data request.
    if (!relevant) return;
    if (refusals.length >= MAX_REFUSALS) refusals.shift();
    refusals.push(Date.now());
  };
  context.on("requestfailed", (request) => {
    const error = request.failure()?.errorText ?? "unknown error";
    addRequest({ method: request.method(), url: request.url(), error });
    refused(
      request.url(),
      error,
      (request.isNavigationRequest() && inMainFrame(request, page)) ||
        DATA_REQUESTS.has(request.resourceType()),
    );
  });
  // A refused WebSocket never fails as a request; it only reports a socket error.
  page.on("websocket", (socket) => {
    socket.on("socketerror", (message) => {
      const error = /net::ERR_[A-Z_]+/.exec(message)?.[0] ?? "unknown error";
      addRequest({ method: "GET", url: socket.url(), error });
      refused(socket.url(), error, true);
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

/** Whether a request was made by the page's main frame (not an iframe or a worker). */
function inMainFrame(request: Request, page: Page): boolean {
  try {
    return request.frame() === page.mainFrame();
  } catch {
    return false;
  }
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
      // The variable's name, never its value.
      return step.fromEnv === undefined
        ? `Filling ${describeSelector(step.target)}`
        : `Filling ${describeSelector(step.target)} from ${step.fromEnv}`;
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
  return cutInTime(redactor, head, MAX_DETAIL).trim();
}

/**
 * Page text cleaned and cut while a step runs, within STEP_CLEAN_MS: past it, NOT_CLEANED, so
 * no page text can hold a step (or a signal) up for long.
 */
export function cutInTime(redactor: Redactor, text: string, max: number): string {
  try {
    return redactor.cleanCut(text, max, { until: Date.now() + STEP_CLEAN_MS });
  } catch (error) {
    if (error instanceof OutOfTime) return NOT_CLEANED;
    throw error;
  }
}
