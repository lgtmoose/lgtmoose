import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { parseRepoConfigYaml } from "@lgtmoose/config";
import { verifyPlanPrompt } from "@lgtmoose/control/verify-plan";
import type { VerifyPlan } from "@lgtmoose/core";
import { cloneAtSha, reviewDiff } from "@lgtmoose/git";
import type { Harness } from "@lgtmoose/harness";
import { runVerifyPlan } from "@lgtmoose/pipeline";
import { z } from "zod";

const exec = promisify(execFile);

/**
 * Verification plan evals (NIC-1242): does every step of the plan refer to behaviour the pull
 * request changed, and does every test a scenario names exist? Each scenario is two commits, a
 * base and a head, with patterns for the behaviour the head changes. A step that matches none of
 * them (or matches one of the `unrelated` patterns) is off topic: the failure that matters, since
 * a tester would spend time on something the PR didn't touch. Any one fails a run.
 *
 * The scenario runs the control task's own code: `verifyPlanPrompt` builds the prompt from a real
 * clone, as the prepare step does, and the planner runs on the harness. Without a model the test
 * stands in a deterministic planner, so CI checks the plumbing and the scoring; a model run
 * measures the planner itself.
 */

const repoPath = z
  .string()
  .min(1)
  .refine(
    (path) => !path.startsWith("/") && !path.includes("\\") && !path.split("/").includes(".."),
    { message: "paths are relative to the repo, without `..`" },
  );

const files = z.record(repoPath, z.string());

const pattern = z
  .string()
  .min(1)
  .refine(
    (source) => {
      try {
        new RegExp(source, "i");
        return true;
      } catch {
        return false;
      }
    },
    { message: "patterns are regular expressions" },
  );

export const verifyPlanScenarioSchema = z
  .object({
    description: z.string().min(1),
    title: z.string().min(1),
    body: z.string(),
    base: files,
    /** Laid over the base: the pull request's head. */
    head: files,
    /**
     * The behaviour the head changes, as case-insensitive patterns: every step must match at
     * least one.
     */
    changed: z.array(pattern).min(1),
    /** Behaviour the head leaves alone: a step that matches one is off topic. */
    unrelated: z.array(pattern).default([]),
  })
  .strict();

export type VerifyPlanScenarioSpec = z.infer<typeof verifyPlanScenarioSchema>;
export interface VerifyPlanScenario extends VerifyPlanScenarioSpec {
  name: string;
}

/** Loads every `*.json` scenario under `root`, sorted by name. */
export async function loadVerifyPlanScenarios(root: string): Promise<VerifyPlanScenario[]> {
  const scenarios: VerifyPlanScenario[] = [];
  for (const file of (await readdir(root)).sort()) {
    if (!file.endsWith(".json")) continue;
    const name = file.slice(0, -".json".length);
    const parsed = verifyPlanScenarioSchema.safeParse(
      JSON.parse(await readFile(join(root, file), "utf8")),
    );
    if (!parsed.success) {
      throw new Error(`Verification plan scenario ${name}: ${z.prettifyError(parsed.error)}`);
    }
    scenarios.push({ ...parsed.data, name });
  }
  return scenarios;
}

const GIT_ENV = {
  GIT_AUTHOR_NAME: "LGTMoose evals",
  GIT_AUTHOR_EMAIL: "evals@lgtmoose.invalid",
  GIT_COMMITTER_NAME: "LGTMoose evals",
  GIT_COMMITTER_EMAIL: "evals@lgtmoose.invalid",
  GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z",
  GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z",
};

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await exec("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    env: { ...process.env, ...GIT_ENV },
  });
  return stdout.trim();
}

async function writeTree(dir: string, tree: Record<string, string>): Promise<void> {
  const top = resolve(dir);
  for (const [path, text] of Object.entries(tree)) {
    const full = resolve(dir, path);
    if (!full.startsWith(`${top}${sep}`)) throw new Error(`${path} is outside the repo.`);
    await mkdir(dirname(full), { recursive: true });
    await writeFile(full, text);
  }
}

/** The two commits, pushed to a bare remote the clone reads over file://, as from GitHub. */
async function buildRepo(scenario: VerifyPlanScenario, root: string) {
  const work = join(root, "work");
  const remote = join(root, "remote.git");
  await mkdir(root, { recursive: true });
  await exec("git", ["init", "--quiet", "--bare", "--initial-branch=main", remote]);
  for (const key of ["uploadpack.allowFilter", "uploadpack.allowAnySHA1InWant"]) {
    await git(remote, "config", key, "true");
  }
  await exec("git", ["init", "--quiet", "--initial-branch=main", work]);
  await git(work, "config", "commit.gpgsign", "false");
  await git(work, "remote", "add", "origin", remote);
  const shas: string[] = [];
  for (const [i, tree] of [scenario.base, scenario.head].entries()) {
    await writeTree(work, tree);
    await git(work, "add", "--all");
    await git(work, "commit", "--quiet", "--allow-empty", "-m", `commit ${i}`);
    shas.push(await git(work, "rev-parse", "HEAD"));
  }
  await git(work, "push", "--quiet", "--all", "origin");
  const [baseSha = "", headSha = ""] = shas;
  return { url: pathToFileURL(remote).href, baseSha, headSha };
}

export interface VerifyPlanScore {
  name: string;
  /** How many scenarios and steps the plan had. */
  scenarios: number;
  steps: number;
  /** Steps that refer to no behaviour the PR changed, quoted for the report. */
  offTopic: string[];
  /** Tests a scenario names whose file isn't in the head. */
  missingTests: string[];
  /** Scenarios marked as covered by an existing test. */
  covered: number;
  error?: string;
}

/** The path a scenario's `test` names: what comes before ` > `, or all of it. */
function testPath(test: string): string {
  return (test.split(" > ")[0] ?? test).trim();
}

/** Scores a plan against a scenario: which steps are off topic, which tests don't exist. */
export function scorePlan(
  scenario: Pick<VerifyPlanScenario, "name" | "changed" | "unrelated">,
  plan: VerifyPlan,
  headPaths: ReadonlySet<string>,
): VerifyPlanScore {
  const changed = scenario.changed.map((source) => new RegExp(source, "i"));
  const unrelated = scenario.unrelated.map((source) => new RegExp(source, "i"));
  const steps = plan.scenarios.flatMap((entry) => entry.steps);
  const tests = plan.scenarios.flatMap((entry) => (entry.test === undefined ? [] : [entry.test]));
  return {
    name: scenario.name,
    scenarios: plan.scenarios.length,
    steps: steps.length,
    offTopic: steps.filter(
      (step) => !changed.some((re) => re.test(step)) || unrelated.some((re) => re.test(step)),
    ),
    missingTests: tests.filter((test) => !headPaths.has(testPath(test))),
    covered: tests.length,
  };
}

export interface VerifyPlanRunOptions {
  harness: Harness;
  model: string;
  timeoutMs: number;
  workRoot: string;
  progress?: (line: string) => void;
}

/** Runs one scenario through the control task's planner prompt and scores the plan. */
export async function runVerifyPlanScenario(
  scenario: VerifyPlanScenario,
  options: VerifyPlanRunOptions,
): Promise<VerifyPlanScore> {
  const root = await mkdtemp(join(options.workRoot, `verify-plan-${scenario.name}-`));
  const failed = (error: string): VerifyPlanScore => ({
    name: scenario.name,
    scenarios: 0,
    steps: 0,
    offTopic: [],
    missingTests: [],
    covered: 0,
    error,
  });
  try {
    const built = await buildRepo(scenario, root);
    const repo = await cloneAtSha({
      url: built.url,
      dir: join(root, "checkout"),
      headSha: built.headSha,
      otherShas: [built.baseSha],
      token: "",
    });
    const diff = await reviewDiff(repo, { baseSha: built.baseSha });
    const prompt = await verifyPlanPrompt(repo, {
      pr: {
        title: scenario.title,
        body: scenario.body,
        baseSha: built.baseSha,
        headSha: built.headSha,
      },
      mergeBase: diff.mergeBase,
      files: diff.files,
      config: parseRepoConfigYaml(scenario.base[".lgtmoose.yaml"]),
    });
    options.progress?.(`verify plan ${scenario.name}`);
    const outcome = await runVerifyPlan(
      options.harness,
      { index: 0, prompt },
      {
        cwd: repo.dir,
        model: options.model,
        timeoutMs: options.timeoutMs,
        runId: `verify-plan-${scenario.name}`,
      },
    );
    if (outcome.plan === undefined) return failed(outcome.error ?? "the planner gave no plan");
    const headPaths = new Set(Object.keys({ ...scenario.base, ...scenario.head }));
    return scorePlan(scenario, outcome.plan, headPaths);
  } catch (error) {
    return failed(error instanceof Error ? error.message : String(error));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

/** Runs every scenario in turn. */
export async function runVerifyPlanScenarios(
  scenarios: readonly VerifyPlanScenario[],
  options: VerifyPlanRunOptions,
): Promise<VerifyPlanScore[]> {
  const scores: VerifyPlanScore[] = [];
  for (const scenario of scenarios) scores.push(await runVerifyPlanScenario(scenario, options));
  return scores;
}

export interface VerifyPlanTotals {
  scenarios: number;
  /** Plans with no off-topic step and no missing test. */
  onTopic: number;
  offTopicSteps: number;
  missingTests: number;
  failed: number;
}

export function verifyPlanTotals(scores: readonly VerifyPlanScore[]): VerifyPlanTotals {
  return {
    scenarios: scores.length,
    onTopic: scores.filter(
      (score) =>
        score.error === undefined && score.offTopic.length === 0 && score.missingTests.length === 0,
    ).length,
    offTopicSteps: scores.reduce((sum, score) => sum + score.offTopic.length, 0),
    missingTests: scores.reduce((sum, score) => sum + score.missingTests.length, 0),
    failed: scores.filter((score) => score.error !== undefined).length,
  };
}

/** Text from a plan in a report table: one line, no pipes. */
function cell(text: string): string {
  return text.replace(/\s+/g, " ").replaceAll("|", "\\|").slice(0, 120);
}

function resultOf(score: VerifyPlanScore): string {
  if (score.error !== undefined) return `failed: ${cell(score.error.split("\n")[0] ?? "")}`;
  const problems = [
    ...score.offTopic.map((step) => `off topic: ${cell(step)}`),
    ...score.missingTests.map((test) => `no such test: ${cell(test)}`),
  ];
  return problems.length === 0 ? "on topic" : `**${problems.join("; ")}**`;
}

/** The report's section: one row per scenario, and the gate (no off-topic step). */
export function renderVerifyPlanMarkdown(
  scores: readonly VerifyPlanScore[],
  model: string,
): string {
  const totals = verifyPlanTotals(scores);
  return [
    `## Verification plans (${model})`,
    "",
    `${totals.onTopic} of ${totals.scenarios} on topic. Off-topic steps: ${totals.offTopicSteps}. Tests that don't exist: ${totals.missingTests}.`,
    "",
    "| Scenario | Plan | Result |",
    "| --- | --- | --- |",
    ...scores.map(
      (score) =>
        `| ${score.name} | ${score.scenarios} scenarios, ${score.steps} steps, ${score.covered} covered by tests | ${resultOf(score)} |`,
    ),
    "",
  ].join("\n");
}
