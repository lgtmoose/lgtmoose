import type { ControlDeps } from "./ports.js";
import { isAutomaticRun } from "./verify-auto.js";
import type { VerifyRunResult, VerifyRunRow } from "./verify-run-task.js";

/**
 * The PR comment a verify run posts when it ends (NIC-1380): its status, its pass, fail and
 * blocked counts, the failed scenarios, and the blocked ones with why. In shadow mode it's logged
 * instead (`conversation.comment`).
 *
 * The result is untrusted: the app could have written it. So the comment shows only what can't
 * carry the app's text: counts, scenario IDs that match the scenario format (lowercase
 * kebab-case), and the runner's own reason codes. Never a title, a message,
 * a step, the page's errors, a screenshot or the app's output. The failures themselves are the
 * run's findings, in the dashboard and `lgtmoose findings`.
 */

/** How a run ended, as the comment shows it. */
export interface VerifyRunEnd {
  status: "passed" | "failed" | "blocked";
  /** Why, for a blocked run, or the workflow's error on one that also ran. Our own text. */
  reason?: string;
  /** The runner's completed result, when it gave one. */
  result?: VerifyRunResult;
  /**
   * For a run without `verify.blocking`: whether it closed a blocking finding, or raised one again
   * as should-fix, so the decision no longer counts it (NIC-2105).
   */
  releasedBlocking?: boolean;
}

/** What the run means for the review's decision: fixed text. */
function decisionLine(blocking: boolean, releasedBlocking: boolean): string {
  if (blocking) {
    return "This run had `verify.blocking: true`: each of its findings that stays open blocks the merge. When this commit is the pull request's head and was reviewed, the decision is made again with them; otherwise the next review counts them.";
  }
  if (releasedBlocking) {
    return "This run's own findings don't block the merge (`verify.blocking` was off for it), but it closed at least one blocking finding of an earlier run, or raised it again as should-fix. When this commit is the pull request's head and was reviewed, the decision is made again without it; otherwise the next review leaves it out.";
  }
  return "This run's findings don't change the review's decision (`verify.blocking` was off for it).";
}

/** The most scenarios each list names; the rest are counted. */
const MAX_LISTED = 20;
const SCENARIO_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;
/** The runner's reason codes (apps/verify-runner `BlockedReason`): the only reasons shown. */
const REASON_CODES: ReadonlySet<string> = new Set([
  "input_invalid",
  "scenarios_invalid",
  "scenario_invalid",
  "env_missing",
  "env_value_short",
  "checkout_missing",
  "setup_failed",
  "app_exited",
  "app_not_ready",
  "browser_unavailable",
  "host_refused",
  "time_limit",
  "aborted",
  "runner_error",
]);

/** A runner's reason code, or undefined when it isn't one (so it may be the app's text). */
export function reasonCode(reason: string | undefined): string | undefined {
  return reason !== undefined && REASON_CODES.has(reason) ? reason : undefined;
}

const HEADING = {
  passed: "passed",
  failed: "failed",
  blocked: "was blocked",
} as const;

function listed(items: readonly string[]): string[] {
  const lines = items.slice(0, MAX_LISTED).map((item) => `- ${item}`);
  if (items.length > MAX_LISTED) lines.push(`- and ${items.length - MAX_LISTED} more`);
  return lines;
}

/** The comment's markdown. */
export function verifyRunComment(
  run: Pick<VerifyRunRow, "id" | "headSha" | "app" | "blocking" | "requestKey">,
  end: VerifyRunEnd,
  /** The App's slug, to say how to decline; left out when it can't be read. */
  slug?: string,
): string {
  // The app in `verify.apps` (NIC-1873); the single app ("") isn't named.
  const forApp = run.app === "" ? "" : ` for \`${run.app}\``;
  const lines = [
    `<!-- lgtmoose:verify-run:${run.id} -->`,
    `### LGTMoose verify run${forApp} ${HEADING[end.status]}`,
    "",
    isAutomaticRun(run)
      ? `On ${run.headSha.slice(0, 7)}. It started by itself after a clean review (\`verify.trigger: after_review\`).`
      : `On ${run.headSha.slice(0, 7)}.`,
  ];
  if (end.reason !== undefined) lines.push("", `Why: ${end.reason}.`);
  const scenarios = end.result?.scenarios ?? [];
  if (end.result !== undefined) {
    const count = (verdict: string) =>
      scenarios.filter((scenario) => scenario.verdict === verdict).length;
    lines.push(
      "",
      "| Passed | Failed | Blocked |",
      "| -----: | -----: | ------: |",
      `| ${count("pass")} | ${count("fail")} | ${count("blocked")} |`,
    );
  }
  const failed = [
    ...new Set(scenarios.flatMap((scenario) => (scenario.verdict === "fail" ? [scenario.id] : []))),
  ];
  if (failed.length > 0) {
    lines.push(
      "",
      "#### Failed",
      "",
      ...listed(failed.map((id) => `\`${id}\``)),
      "",
      `Each failed scenario is a finding, with its steps and the page's errors, in the dashboard and \`lgtmoose findings\`. A later verify run${forApp} that passes the scenario closes it.${
        slug === undefined
          ? ""
          : ` To decline one, someone with write access comments \`@${slug} decline ${run.app === "" ? "" : `${run.app}/`}<scenario-id> <reason>\`, with its ID from this list.`
      }`,
    );
  }
  const blocked = scenarios.flatMap((scenario) =>
    scenario.verdict === "blocked" ? [scenario] : [],
  );
  if (blocked.length > 0) {
    lines.push(
      "",
      "#### Blocked",
      "",
      "These couldn't run, so they say nothing about the app either way.",
      "",
      ...listed(
        blocked.map((scenario) => {
          const id = SCENARIO_ID.test(scenario.id)
            ? `\`${scenario.id}\``
            : "a scenario that couldn't be read";
          const code = reasonCode(scenario.reason);
          return code === undefined ? id : `${id}: \`${code}\``;
        }),
      ),
    );
  }
  lines.push("", decisionLine(run.blocking, end.releasedBlocking === true));
  return `${lines.join("\n")}\n`;
}

/**
 * Posts the run's comment on its PR, as the installation the PR's row records. Best effort: the
 * run is settled already, so a failure is only logged, and a PR with no row gets none.
 */
export async function postVerifyRunComment(
  deps: Pick<ControlDeps, "github" | "log">,
  run: Pick<
    VerifyRunRow,
    "id" | "repo" | "prNumber" | "headSha" | "app" | "blocking" | "installationId" | "requestKey"
  >,
  end: VerifyRunEnd,
): Promise<void> {
  if (run.installationId === undefined) {
    deps.log("verify run comment not posted: the pull request has no row", {
      verifyRunId: run.id,
    });
    return;
  }
  const [owner, repo] = run.repo.split("/") as [string, string];
  try {
    const github = await deps.github(run.installationId);
    if (github.conversation === undefined) {
      deps.log("verify run comment not posted: no GitHub writes", { verifyRunId: run.id });
      return;
    }
    await github.conversation.comment(
      { owner, repo, number: run.prNumber },
      verifyRunComment(run, end, await github.slug?.().catch(() => undefined)),
    );
  } catch (error) {
    deps.log("verify run comment not posted", {
      verifyRunId: run.id,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}
