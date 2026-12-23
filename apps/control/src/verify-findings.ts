import type { ControlDeps } from "./ports.js";
import type { VerifyRunResult, VerifyRunRow } from "./verify-run-task.js";

/**
 * Verify findings (NIC-1323): each failed scenario of a verify run becomes one open finding with
 * source `verify`, linked to the run and the scenario's ID. A later verify run on the PR that
 * passes the same scenario ID closes it; a person can decline it as any finding. It has no line,
 * so the code recheck and line-based tracking (which read only `self` findings) never see it.
 *
 * A finding carries the scenario's steps and the console and network errors the runner captured,
 * all of which the runner redacted of the environment's values. Never its screenshots, which may
 * show them, nor the app's output. What it carries is the page's and the scenario's text:
 * untrusted, and plain text, never markdown.
 *
 * A renamed scenario has a new ID: its old finding stays open until a person closes it.
 *
 * With `verify.apps` (NIC-1873), a finding is keyed by its run's app as well
 * (`verifyFingerprint`): a run of one app never closes or raises again another app's finding.
 *
 * Its severity is `should_fix`, which no decision counts; a run with `verify.blocking` raises it
 * `blocking` (NIC-1380), and only those count (`openVerifyBlocking`): at the PR's next review, or
 * when such a run, or one that closed a blocking finding (NIC-1616) or raised it again as
 * `should_fix` (NIC-2105), completes for a reviewed head, at once (NIC-1396,
 * `decideAfterVerifyRun`).
 */

/**
 * A verify finding's key on the PR: `verify:<scenarioId>` for the single app (app ""), as before
 * `verify.apps`, else `verify:<app>:<scenarioId>`.
 */
export function verifyFingerprint(app: string, scenarioId: string): string {
  return app === "" ? `verify:${scenarioId}` : `verify:${app}:${scenarioId}`;
}

/** One failed scenario, as a finding. */
export interface VerifyFinding {
  scenarioId: string;
  /** `verifyFingerprint` of the run's app and the scenario ID. */
  fingerprint: string;
  title: string;
  body: string;
}

/** A verify finding's severity: `blocking` from a run with `verify.blocking`, else `should_fix`. */
export type VerifySeverity = "blocking" | "should_fix";

/** An open verify finding on the PR. */
export interface OpenVerifyFinding {
  id: string;
  scenarioId: string;
  /** Its key (`verifyFingerprint`), which says which app's run raised it. */
  fingerprint: string;
  /** The run that last raised it; null when that run's row is gone. */
  verifyRunId: string | null;
}

/** `findings` with source `verify`. */
export interface VerifyFindingStore {
  /** The PR's open verify findings; undefined when the PR has no row. */
  openVerifyFindings(
    repo: string,
    prNumber: number,
  ): Promise<{ pullRequestId: string; findings: OpenVerifyFinding[] } | undefined>;
  /**
   * Raises each as an open finding of `verifyRunId` at `severity`, keyed by its fingerprint: one
   * already there and fixed, or open from another run, is raised again, at this run's severity;
   * one this run already left open (a retried Finish step) is skipped, with no second `raised`
   * event; one a person declined or resolved stays as it is. An open blocking one it raises again
   * as `should_fix` says so on its `raised` event, for `releasedBlocking`.
   */
  raiseVerifyFindings(
    pullRequestId: string,
    verifyRunId: string,
    headSha: string,
    raised: readonly VerifyFinding[],
    severity: VerifySeverity,
  ): Promise<void>;
  /**
   * Closes these as fixed, those still open, with an event at `headSha`, and records
   * `verifyRunId` on them as the run that closed them.
   */
  closeVerifyFindings(ids: readonly string[], headSha: string, verifyRunId: string): Promise<void>;
  /**
   * Whether this run closed a blocking finding of the PR (NIC-1616), or raised an open one again
   * as `should_fix` (NIC-2105): either way, the decision no longer counts it. Read from the
   * findings and their events, so a retried Finish step still sees what an earlier attempt did.
   */
  releasedBlocking(pullRequestId: string, verifyRunId: string): Promise<boolean>;
}

const MAX_TITLE = 200;
const MAX_LINE = 500;
const MAX_STEPS = 50;
const MAX_ERRORS = 20;
const MAX_BODY = 12_000;

const cut = (text: string, max: number) =>
  text.length <= max ? text : `${text.slice(0, max - 1)}…`;
/** One line of untrusted text: no line breaks of its own, and capped. */
const line = (text: string) => cut(text.replace(/\s+/g, " ").trim(), MAX_LINE);

type Ran = Extract<VerifyRunResult["scenarios"][number], { verdict: "pass" | "fail" }>;

function findingOf(scenario: Ran, app: string): VerifyFinding {
  const name = line(scenario.title ?? scenario.id);
  const inApp = app === "" ? "" : ` in app \`${app}\``;
  const lines = [`Verify scenario \`${scenario.id}\` failed${inApp}.`];
  if (scenario.message !== undefined) lines.push("", line(scenario.message));
  lines.push("", "Steps:");
  for (const step of scenario.steps.slice(0, MAX_STEPS)) {
    const said = [step.message, step.detail].filter((part) => part !== undefined).map(line);
    lines.push(
      `${step.index + 1}. ${step.status}: ${line(JSON.stringify(step.step))}`,
      ...said.map((part) => `   ${part}`),
    );
  }
  if (scenario.steps.length > MAX_STEPS) {
    lines.push(`(${scenario.steps.length - MAX_STEPS} more steps)`);
  }
  const { consoleErrors, failedRequests } = scenario.evidence;
  if (consoleErrors.length > 0) {
    lines.push("", "Console errors:");
    for (const error of consoleErrors.slice(0, MAX_ERRORS)) {
      lines.push(
        `- ${line(error.url === undefined ? error.text : `${error.text} (${error.url})`)}`,
      );
    }
  }
  if (failedRequests.length > 0) {
    lines.push("", "Failed requests:");
    for (const request of failedRequests.slice(0, MAX_ERRORS)) {
      const outcome = request.status === undefined ? (request.error ?? "failed") : request.status;
      lines.push(`- ${line(`${request.method} ${request.url}: ${outcome}`)}`);
    }
  }
  return {
    scenarioId: scenario.id,
    fingerprint: verifyFingerprint(app, scenario.id),
    title: cut(
      app === "" ? `Verify scenario failed: ${name}` : `Verify scenario failed in ${app}: ${name}`,
      MAX_TITLE,
    ),
    body: cut(lines.join("\n"), MAX_BODY),
  };
}

/**
 * What a completed result says about findings: one for each failed scenario, and the IDs of those
 * that passed. An ID that both fails and passes (a repeated ID) counts as failed. Blocked
 * scenarios say nothing either way. `app`: the run's app, which its findings are keyed and titled
 * by ("" for the single app).
 */
export function verifyOutcome(
  result: VerifyRunResult,
  app = "",
): {
  failed: VerifyFinding[];
  passed: Set<string>;
} {
  const ran = result.scenarios.filter(
    (scenario): scenario is Ran => scenario.verdict !== "blocked",
  );
  const failing = ran.filter((scenario) => scenario.verdict === "fail");
  const failedIds = new Set(failing.map((scenario) => scenario.id));
  const failed = [...new Map(failing.map((scenario) => [scenario.id, scenario])).values()].map(
    (scenario) => findingOf(scenario, app),
  );
  const passed = new Set(
    ran.flatMap((scenario) =>
      scenario.verdict === "pass" && !failedIds.has(scenario.id) ? [scenario.id] : [],
    ),
  );
  return { failed, passed };
}

/**
 * Records a completed run's findings: raises one for each failed scenario, and closes the PR's
 * open verify findings, raised by an earlier run of the same app, whose scenario ID this run
 * passed: it matches the whole fingerprint, so another app's finding is never closed. The PR's
 * row ID, or undefined when nothing was recorded.
 */
export async function recordVerifyFindings(
  deps: Pick<ControlDeps, "log"> & { verifyFindings: VerifyFindingStore },
  run: Pick<VerifyRunRow, "id" | "repo" | "prNumber" | "headSha" | "app" | "blocking">,
  result: VerifyRunResult,
): Promise<string | undefined> {
  if (result.status !== "completed") return undefined;
  const open = await deps.verifyFindings.openVerifyFindings(run.repo, run.prNumber);
  if (open === undefined) {
    deps.log("verify findings not recorded: the pull request has no row", { verifyRunId: run.id });
    return undefined;
  }
  const { failed, passed } = verifyOutcome(result, run.app);
  const passedKeys = new Set([...passed].map((id) => verifyFingerprint(run.app, id)));
  const closing = open.findings.flatMap((finding) =>
    passedKeys.has(finding.fingerprint) && finding.verifyRunId !== run.id ? [finding.id] : [],
  );
  await deps.verifyFindings.raiseVerifyFindings(
    open.pullRequestId,
    run.id,
    run.headSha,
    failed,
    run.blocking ? "blocking" : "should_fix",
  );
  await deps.verifyFindings.closeVerifyFindings(closing, run.headSha, run.id);
  deps.log("verify findings recorded", {
    verifyRunId: run.id,
    raised: failed.length,
    closed: closing.length,
  });
  return open.pullRequestId;
}
