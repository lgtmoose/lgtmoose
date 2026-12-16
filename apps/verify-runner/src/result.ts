import type { Step, StepAction } from "@lgtmoose/verify-scenarios";

/** The result format's version. */
export const RESULT_VERSION = 1;

export type Verdict = "pass" | "fail" | "blocked";

/**
 * Why a scenario (or the whole run) is blocked: it couldn't be carried out, so it says nothing
 * about the app either way. Blocked never counts as a pass.
 */
export type BlockedReason =
  | "input_invalid"
  | "scenarios_invalid"
  | "scenario_invalid"
  | "env_missing"
  | "env_value_short"
  | "checkout_missing"
  | "setup_failed"
  | "app_exited"
  | "app_not_ready"
  | "browser_unavailable"
  | "host_refused"
  | "time_limit"
  | "aborted"
  | "runner_error";

export interface StepResult {
  index: number;
  action: StepAction;
  /** The step as parsed. */
  step: Step;
  status: "pass" | "fail" | "skipped" | "blocked";
  durationMs: number;
  /** The executor's own words about the step. */
  message?: string;
  /**
   * What the browser reported, such as Playwright's error or the text an expectation found. It
   * can quote the page, so it's untrusted app content, like `evidence`.
   */
  detail?: string;
}

export interface Screenshot {
  name: string;
  /** Relative to the result file's directory. */
  path: string;
  /** A screenshot is an image, so text redaction can't reach it: it may show an env value. */
  mayShowEnvValues: true;
}

export interface ConsoleError {
  text: string;
  url?: string;
}

export interface FailedRequest {
  method: string;
  url: string;
  /** The HTTP status, for a response of 400 or more. */
  status?: number;
  /** The browser's network error, for a request that got no response. */
  error?: string;
}

export interface ScenarioResult {
  id: string;
  title?: string;
  verdict: Verdict;
  /** Set when the verdict is blocked. */
  reason?: BlockedReason;
  /** The executor's summary: the failing step and what went wrong, or why it was blocked. */
  message?: string;
  /** Parse errors, for a scenario that couldn't be parsed. */
  errors?: string[];
  durationMs: number;
  steps: StepResult[];
  screenshots: Screenshot[];
  /** What the page itself produced. Untrusted, capped, and never a verdict. */
  evidence: {
    untrusted: true;
    consoleErrors: ConsoleError[];
    failedRequests: FailedRequest[];
    /**
     * Origins off loopback, other than the app's, that refused a connection during the scenario
     * (the first 20; `dropped.refusedOrigins` counts the rest).
     */
    refusedOrigins: string[];
    /** How many of each were dropped past the caps. */
    dropped: { consoleErrors: number; failedRequests: number; refusedOrigins: number };
  };
}

export interface VerifyResult {
  version: typeof RESULT_VERSION;
  /** `completed` when the app started and the scenarios ran; `blocked` when nothing could run. */
  status: "completed" | "blocked";
  /** Why the run was blocked, when it was. */
  blocked?: { reason: BlockedReason; message: string; errors?: string[] };
  /**
   * Set when a stop signal (SIGTERM, SIGINT, SIGHUP) was received, whatever the reason in
   * `blocked`: the CLI then exits 3.
   */
  stopped?: true;
  summary: { pass: number; fail: number; blocked: number };
  scenarios: ScenarioResult[];
  /** The app's stdout and stderr (setup commands included). Untrusted, capped, never a verdict. */
  appOutput: { untrusted: true; text: string; bytes: number; truncated: boolean };
  timing: { startedAt: string; readyMs?: number; totalMs: number };
  /** The input's nonce, which the run task's executor adds as it uploads the result (NIC-1398). */
  nonce?: string;
}

export function emptyEvidence(): ScenarioResult["evidence"] {
  return {
    untrusted: true,
    consoleErrors: [],
    failedRequests: [],
    refusedOrigins: [],
    dropped: { consoleErrors: 0, failedRequests: 0, refusedOrigins: 0 },
  };
}

export function blockedScenario(
  id: string,
  title: string | undefined,
  reason: BlockedReason,
  message: string,
): ScenarioResult {
  return {
    id,
    ...(title === undefined ? {} : { title }),
    verdict: "blocked",
    reason,
    message,
    durationMs: 0,
    steps: [],
    screenshots: [],
    evidence: emptyEvidence(),
  };
}
