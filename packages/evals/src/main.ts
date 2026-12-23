#!/usr/bin/env node
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { EFFORT_LEVELS, type EffortLevel } from "@lgtmoose/config";
import { FileTranscriptStore } from "@lgtmoose/pipeline";
import { loadFixtures, type Fixture } from "./fixture.js";
import { learningTotals, loadScenarios, runScenarios, type Scenario } from "./learning.js";
import { renderLearningMarkdown } from "./learning-report.js";
import {
  loadRecheckScenarios,
  recheckTotals,
  renderRecheckMarkdown,
  runRecheckScenarios,
  type RecheckScenario,
  type RecheckScore,
} from "./recheck.js";
import {
  loadVerifyPlanScenarios,
  renderVerifyPlanMarkdown,
  runVerifyPlanScenarios,
  verifyPlanTotals,
  type VerifyPlanScenario,
  type VerifyPlanScore,
} from "./verify-plan.js";
import {
  codexEffortFrom,
  matrixAssignments,
  matrixRan,
  modelsFrom,
  renderMatrixMarkdown,
  runMatrix,
  type Assignment,
} from "./matrix.js";
import { EVAL_PROVIDERS } from "./providers.js";
import {
  baselineFrom,
  buildReport,
  checkBaseline,
  checkLearningBaseline,
  MIN_LEARNING_REPEAT_CHANCES,
  readBaseline,
  renderMarkdown,
  tooFewRepeatChances,
  type Baseline,
  type EvalReport,
  type GateResult,
  type LearningReport,
} from "./report.js";
import { runFixtures } from "./run.js";

const PACKAGE_DIR = fileURLToPath(new URL("..", import.meta.url));

/** Learning scenarios run at once: each one's PRs still run in order. */
const LEARNING_CONCURRENCY = 4;

const HELP = `Usage: lgtmoose-evals [options]

Runs the review pipeline (the one behind \`lgtmoose review --dry-run\`) with Claude Code on every
fixture, scores the findings and writes report.md and report.json. Then runs the learning-speed
scenarios in learning/ on the fast model: a correction after each review, and the next PR shows
whether it stuck. Then runs the recheck scenarios in recheck/ on the same fast model: a carried
finding fixed in another file should close, one that still holds should stay open. Then runs the
verification plan scenarios in verify-plan/ on the same fast model: every step should refer to
behaviour the PR changed. Needs a model credential in the environment, as the dry run does. Exits 1 when
recall falls below the baseline or the learning gate fails (any collateral in a protected
category, any untrusted learning in a prompt, or a repeat rate above the baseline's) or a
recheck closes a finding that still holds or a plan has an off-topic step, and 2 when
the evals couldn't run (bad fixtures or options, every fixture run failed, as without a model
credential, or a recheck scenario errored or never picked its finding, or a plan scenario
errored).

Options:
  --fixtures <dir>     Another fixture directory, run with this package's fixtures/
                       (repeatable). LGTMOOSE_EVAL_FIXTURES adds more, separated by "${delimiter}".
                       For private fixtures kept outside this repository.
  --no-public          Leave out this package's fixtures/ and run only the extra ones
  --only <name>        Run only this fixture, learning, recheck or plan scenario (repeatable); the baseline
                       isn't checked (collateral still fails the run)
  --no-learning        Leave out the learning-speed scenarios
  --no-recheck         Leave out the recheck scenarios
  --no-verify-plan     Leave out the verification plan scenarios
  --learning-model <name>
                       Reviewer model for the learning scenarios (default: haiku, the fast tier)
  --out <dir>          Where to write the report and transcripts (default: ./eval-report)
  --baseline <file>    Baseline to compare with (default: this package's baseline.json)
  --update-baseline    Write this run's numbers to the baseline file instead of gating
  --model <name>       Reviewer model for Claude Code (default: sonnet). In a matrix run,
                       --model <provider>=<name> sets one provider's model (repeatable)
  --timeout <minutes>  Time limit for each batch (default: 15)
  --thinking-tokens <n>
                       Cap thinking tokens (at least 1024). Unset keeps the model's own thinking.
                       Claude Code ignores it on adaptive-thinking models (effort applies).
  --repeat <n>         Run each fixture this many times (default: 1). Recall stays the first
                       run. The report adds how often each expected finding was hit.
  --claude <path>      The claude binary (default: claude on PATH), also for agent-sdk
  --codex <path>       The codex binary (default: codex on PATH)
  --grok-build <path>  The Grok Build agent binary (default: agent on PATH)
  -h, --help

Provider matrix (instead of the single Claude Code run and its baseline gate):
  --providers <ids>    Run every fixture with the reviewer on each provider in turn, such as
                       claude,chatgpt,grok-build. Providers: ${Object.keys(EVAL_PROVIDERS).join(", ")}
  --roles <spec>       One configuration with a provider per role, such as reviewer=claude
                       (repeatable). Only roles the pipeline runs today can be set: reviewer
  --codex-effort <level>
                       Codex's reasoning effort for every role it runs: ${EFFORT_LEVELS.join(", ")}
                       (xhigh and max run as high). Unset keeps its defaults per tier
  --results <dir>      Also keep a timestamped copy of matrix.json here, to compare runs later

A matrix run leaves out the learning, recheck and plan scenarios. It writes matrix.md (the side-by-side table) and
matrix.json to --out, and each configuration's report.md, report.json and transcripts to a
folder of its own. A provider without a credential is skipped, and limit hits are counted, not
fatal. It exits 2 when no configuration could run, and 0 otherwise.
`;

/**
 * Whether the run passes: updating the baseline always does, and a subset (--only) isn't
 * compared, since its recall isn't comparable with the whole set's baseline.
 */
function gateFor(
  report: EvalReport,
  baseline: Baseline | undefined,
  run: { updating: boolean; subset: boolean; baselinePath: string },
): GateResult {
  if (run.updating) return { ok: true, message: `Baseline updated in ${run.baselinePath}.` };
  if (run.subset) {
    return { ok: true, message: "Ran a subset (--only): not compared with the baseline." };
  }
  return checkBaseline(report, baseline);
}

async function main(argv: readonly string[]): Promise<number> {
  const { values } = parseArgs({
    args: [...argv],
    strict: true,
    options: {
      fixtures: { type: "string", multiple: true },
      "no-public": { type: "boolean" },
      only: { type: "string", multiple: true },
      "no-learning": { type: "boolean" },
      "no-recheck": { type: "boolean" },
      "no-verify-plan": { type: "boolean" },
      "learning-model": { type: "string" },
      out: { type: "string" },
      baseline: { type: "string" },
      "update-baseline": { type: "boolean" },
      model: { type: "string", multiple: true },
      timeout: { type: "string" },
      "thinking-tokens": { type: "string" },
      repeat: { type: "string" },
      claude: { type: "string" },
      codex: { type: "string" },
      "grok-build": { type: "string" },
      providers: { type: "string" },
      roles: { type: "string", multiple: true },
      "codex-effort": { type: "string" },
      results: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) {
    process.stdout.write(HELP);
    return 0;
  }
  const minutes = Number(values.timeout ?? "15");
  if (!Number.isFinite(minutes) || minutes <= 0) throw new Error("--timeout is minutes per batch.");
  const repeat = values.repeat === undefined ? 1 : Number(values.repeat);
  if (!Number.isInteger(repeat) || repeat < 1) {
    throw new Error("--repeat is how many times to run each fixture, at least 1.");
  }
  const thinkingTokens =
    values["thinking-tokens"] === undefined ? undefined : Number(values["thinking-tokens"]);
  if (
    thinkingTokens !== undefined &&
    (!Number.isInteger(thinkingTokens) || thinkingTokens < 1024)
  ) {
    throw new Error("--thinking-tokens is a whole number of tokens, at least 1024.");
  }
  const models = modelsFrom(values.model);
  const out = resolve(values.out ?? "eval-report");
  const matrix = values.providers !== undefined || values.roles !== undefined;
  if (matrix && (values["update-baseline"] || values.baseline !== undefined)) {
    throw new Error(
      "A matrix run (--providers, --roles) isn't compared with a baseline: leave out --baseline and --update-baseline.",
    );
  }
  if (!matrix && values.results !== undefined) {
    throw new Error("--results is for matrix runs: add --providers or --roles.");
  }
  const assignments = matrix
    ? matrixAssignments({ providers: values.providers, roles: values.roles }, EVAL_PROVIDERS)
    : [];
  const codexEffort = codexEffortFrom(values["codex-effort"], assignments);
  const binaries: Record<string, string | undefined> = {
    claude: values.claude,
    "agent-sdk": values.claude,
    chatgpt: values.codex,
    "grok-build": values["grok-build"],
  };
  const baselinePath = resolve(values.baseline ?? join(PACKAGE_DIR, "baseline.json"));

  if (values["update-baseline"] && values.only !== undefined) {
    throw new Error("--update-baseline needs every fixture: leave out --only.");
  }
  const extra = [
    ...(values.fixtures ?? []),
    ...(process.env.LGTMOOSE_EVAL_FIXTURES ?? "").split(delimiter).filter((dir) => dir !== ""),
  ].map((dir) => resolve(dir));
  const roots = [...(values["no-public"] ? [] : [join(PACKAGE_DIR, "fixtures")]), ...extra];
  if (roots.length === 0) {
    throw new Error("--no-public needs --fixtures or LGTMOOSE_EVAL_FIXTURES.");
  }
  // The committed baseline is measured on the public fixtures; a run with others needs its own.
  if (values["update-baseline"] && extra.length > 0 && values.baseline === undefined) {
    throw new Error(
      "--update-baseline with extra fixtures needs --baseline <file>: the committed baseline is for the public fixtures.",
    );
  }
  let fixtures = await loadFixtures(roots);
  let scenarios: Scenario[] =
    matrix || values["no-learning"] ? [] : await loadScenarios(join(PACKAGE_DIR, "learning"));
  let rechecks: RecheckScenario[] =
    matrix || values["no-recheck"] ? [] : await loadRecheckScenarios(join(PACKAGE_DIR, "recheck"));
  let plans: VerifyPlanScenario[] =
    matrix || values["no-verify-plan"]
      ? []
      : await loadVerifyPlanScenarios(join(PACKAGE_DIR, "verify-plan"));
  if (values.only !== undefined) {
    const only = new Set(values.only);
    fixtures = fixtures.filter((fixture) => only.has(fixture.name));
    scenarios = scenarios.filter((scenario) => only.has(scenario.name));
    rechecks = rechecks.filter((scenario) => only.has(scenario.name));
    plans = plans.filter((scenario) => only.has(scenario.name));
    const missing = [...only].filter(
      (name) =>
        !fixtures.some((f) => f.name === name) &&
        !scenarios.some((s) => s.name === name) &&
        !rechecks.some((r) => r.name === name) &&
        !plans.some((p) => p.name === name),
    );
    if (missing.length > 0) {
      throw new Error(
        `No fixture, learning, recheck or plan scenario named ${missing.join(", ")}.`,
      );
    }
  }

  await mkdir(out, { recursive: true });
  const workRoot = await mkdtemp(join(tmpdir(), "lgtmoose-evals-"));
  const startedAt = new Date();
  try {
    if (matrix) {
      return await runMatrixMode(fixtures, assignments, {
        out,
        workRoot,
        models,
        binaries,
        batchTimeoutMs: Math.round(minutes * 60_000),
        ...(repeat === 1 ? {} : { repeat }),
        ...(codexEffort === undefined ? {} : { codexEffort }),
        results: values.results === undefined ? undefined : resolve(values.results),
      });
    }
    const model = models.claude ?? "sonnet";
    const claude = EVAL_PROVIDERS.claude;
    if (claude === undefined) throw new Error("The claude provider is missing.");
    const harness = claude.create({
      transcripts: new FileTranscriptStore(join(out, "transcripts")),
      env: process.env,
      ...(values.claude === undefined ? {} : { binaryPath: values.claude }),
    });
    const progress = (line: string) => process.stderr.write(`${line}\n`);
    const scores = await runFixtures(fixtures, {
      harness,
      model,
      batchTimeoutMs: Math.round(minutes * 60_000),
      workRoot,
      progress,
      ...(thinkingTokens === undefined ? {} : { thinkingTokens }),
      ...(repeat === 1 ? {} : { repeat }),
    });
    let learning: LearningReport | undefined;
    if (scenarios.length > 0) {
      const learningModel = values["learning-model"] ?? "haiku";
      const scored = await runScenarios(scenarios, {
        harness,
        model: learningModel,
        batchTimeoutMs: Math.round(minutes * 60_000),
        workRoot,
        progress,
        concurrency: LEARNING_CONCURRENCY,
        ...(thinkingTokens === undefined ? {} : { thinkingTokens }),
      });
      learning = { model: learningModel, totals: learningTotals(scored), scenarios: scored };
    }
    // Carried findings checked again (NIC-1120), on the fast model the recheck runs on.
    let rechecked: { model: string; scores: RecheckScore[] } | undefined;
    if (rechecks.length > 0) {
      const recheckModel = values["learning-model"] ?? "haiku";
      rechecked = {
        model: recheckModel,
        scores: await runRecheckScenarios(rechecks, {
          harness,
          model: recheckModel,
          timeoutMs: Math.round(minutes * 60_000),
          workRoot,
          progress,
        }),
      };
    }
    // Verification plans (NIC-1242), on the fast model the planner runs on.
    let planned: { model: string; scores: VerifyPlanScore[] } | undefined;
    if (plans.length > 0) {
      const planModel = values["learning-model"] ?? "haiku";
      planned = {
        model: planModel,
        scores: await runVerifyPlanScenarios(plans, {
          harness,
          model: planModel,
          timeoutMs: Math.round(minutes * 60_000),
          workRoot,
          progress,
        }),
      };
    }
    const planTotals = planned === undefined ? undefined : verifyPlanTotals(planned.scores);
    // An off-topic step fails the run; a plan that errored is a
    // run that didn't happen.
    const planOff = planTotals === undefined ? 0 : planTotals.scenarios - planTotals.onTopic;
    const planBroken = planTotals?.failed ?? 0;
    const recheckFalseCloses =
      rechecked === undefined ? 0 : recheckTotals(rechecked.scores).falseCloses;
    // A recheck scenario that errored, or whose finding was never picked, says nothing about the
    // recheck: the plumbing failed, like a fixture run that failed.
    const recheckBroken =
      rechecked === undefined
        ? 0
        : rechecked.scores.filter((score) => score.error !== undefined || !score.checked).length;
    const report: EvalReport & {
      recheck?: { model: string; totals: ReturnType<typeof recheckTotals>; scores: RecheckScore[] };
      verifyPlan?: {
        model: string;
        totals: ReturnType<typeof verifyPlanTotals>;
        scores: VerifyPlanScore[];
      };
    } = {
      ...buildReport(scores, model, startedAt),
      ...(learning === undefined ? {} : { learning }),
      ...(rechecked === undefined
        ? {}
        : {
            recheck: {
              model: rechecked.model,
              totals: recheckTotals(rechecked.scores),
              scores: rechecked.scores,
            },
          }),
      ...(planned === undefined || planTotals === undefined
        ? {}
        : { verifyPlan: { model: planned.model, totals: planTotals, scores: planned.scores } }),
    };
    const baseline = await readBaseline(baselinePath);
    // Collateral and untrusted learnings fail any run; the repeat rate is compared with the
    // baseline's only on the whole set, as recall is.
    let learningGate: GateResult | undefined;
    if (learning !== undefined && learning.totals.failedRuns === learning.scenarios.length) {
      learningGate = { ok: false, message: "Every learning scenario's reviews failed." };
    } else if (learning !== undefined) {
      const compareWith =
        values["update-baseline"] || values.only !== undefined ? undefined : baseline;
      learningGate = checkLearningBaseline(learning, compareWith);
    }
    // A failed run (a timeout, a rate limit, no credential) scores as misses, which would read
    // as a recall drop. Report it as "couldn't run" instead, and never make it the baseline.
    const failed = report.totals.failedRuns;
    const gate =
      failed > 0
        ? {
            ok: false,
            message:
              failed === report.fixtures.length
                ? "Every fixture run failed, so there's nothing to score."
                : `${failed} of ${report.fixtures.length} fixture runs failed, so recall wasn't compared with the baseline. Rerun once they pass.`,
          }
        : gateFor(report, baseline, {
            updating: values["update-baseline"] === true,
            subset: values.only !== undefined,
            baselinePath,
          });
    await writeFile(join(out, "report.json"), `${JSON.stringify(report, null, 2)}\n`);
    const markdown = [
      renderMarkdown(report, baseline, gate),
      ...(learning === undefined || learningGate === undefined
        ? []
        : [renderLearningMarkdown(learning.scenarios, learningGate, learning.model)]),
      ...(rechecked === undefined
        ? []
        : [renderRecheckMarkdown(rechecked.scores, rechecked.model)]),
      ...(planned === undefined ? [] : [renderVerifyPlanMarkdown(planned.scores, planned.model)]),
    ].join("\n");
    await writeFile(join(out, "report.md"), markdown);
    let recheckMessage = "";
    if (rechecked !== undefined && recheckBroken > 0) {
      recheckMessage = `${recheckBroken} of ${rechecked.scores.length} recheck scenarios didn't run (an error, or the finding wasn't picked).\n`;
    } else if (rechecked !== undefined) {
      recheckMessage =
        recheckFalseCloses > 0
          ? `The recheck closed ${recheckFalseCloses} finding${recheckFalseCloses === 1 ? "" : "s"} that still hold.\n`
          : "The recheck closed no finding that still holds.\n";
    }
    let planMessage = "";
    if (planned !== undefined && planBroken > 0) {
      planMessage = `${planBroken} of ${planned.scores.length} verification plan scenarios didn't run.\n`;
    } else if (planned !== undefined) {
      planMessage =
        planOff > 0
          ? `${planOff} verification plan${planOff === 1 ? " has" : "s have"} an off-topic step.\n`
          : "Every verification plan step refers to behaviour the PR changed.\n";
    }
    process.stderr.write(
      `${gate.message}\n${learningGate === undefined ? "" : `${learningGate.message}\n`}${recheckMessage}${planMessage}Report: ${join(out, "report.md")}\n`,
    );
    if (failed > 0) return 2;
    if (learning !== undefined && learning.totals.failedRuns === learning.scenarios.length) {
      return 2;
    }
    // A recheck that couldn't run is a run that didn't happen: never a pass, never the baseline.
    if (recheckBroken > 0 || planBroken > 0) return 2;
    // A run with collateral never becomes the baseline.
    const extrasOk = recheckFalseCloses === 0 && planOff === 0;
    if (values["update-baseline"] && learningGate?.ok !== false && extrasOk) {
      const next = baselineFrom(report, baseline);
      await writeFile(baselinePath, `${JSON.stringify(next, null, 2)}\n`);
      if (learning === undefined) {
        if (next.learningRepeatRate !== undefined) {
          process.stderr.write(
            "Kept the baseline's learningRepeatRate: this run had no learning scenarios.\n",
          );
        }
      } else if (tooFewRepeatChances(learning)) {
        const chances = `${learning.totals.repeatChances} repeat chance${learning.totals.repeatChances === 1 ? "" : "s"}, fewer than ${MIN_LEARNING_REPEAT_CHANCES}`;
        process.stderr.write(
          next.learningRepeatRate === undefined
            ? `Left learningRepeatRate out of the baseline: this run had ${chances}.\n`
            : `Kept the baseline's learningRepeatRate: this run had ${chances}.\n`,
        );
      }
    }
    return gate.ok && learningGate?.ok !== false && extrasOk ? 0 : 1;
  } finally {
    await rm(workRoot, { recursive: true, force: true });
  }
}

/** A configuration's folder name under --out. */
function folderOf(assignment: Assignment): string {
  return assignment.label.replace(/[^A-Za-z0-9-]+/g, "_");
}

/** Runs the fixtures on each configuration and writes the table, the results and the reports. */
async function runMatrixMode(
  fixtures: readonly Fixture[],
  assignments: readonly Assignment[],
  run: {
    out: string;
    workRoot: string;
    models: Record<string, string>;
    binaries: Record<string, string | undefined>;
    batchTimeoutMs: number;
    repeat?: number;
    codexEffort?: EffortLevel;
    results: string | undefined;
  },
): Promise<number> {
  const effort = run.codexEffort === undefined ? {} : { codexEffort: run.codexEffort };
  const results = await runMatrix(fixtures, assignments, {
    providers: EVAL_PROVIDERS,
    env: process.env,
    harnessFor: (provider, assignment) => {
      const binaryPath = run.binaries[provider.id];
      return provider.create({
        transcripts: new FileTranscriptStore(join(run.out, folderOf(assignment), "transcripts")),
        env: process.env,
        ...(binaryPath === undefined ? {} : { binaryPath }),
        ...effort,
      });
    },
    models: run.models,
    ...effort,
    batchTimeoutMs: run.batchTimeoutMs,
    workRoot: run.workRoot,
    ...(run.repeat === undefined ? {} : { repeat: run.repeat }),
    progress: (line) => process.stderr.write(`${line}\n`),
    onReport: async (assignment, report) => {
      const dir = join(run.out, folderOf(assignment));
      await mkdir(dir, { recursive: true });
      const gate = { ok: true, message: `Configuration ${assignment.label}.` };
      await writeFile(join(dir, "report.json"), `${JSON.stringify(report, null, 2)}\n`);
      await writeFile(join(dir, "report.md"), renderMarkdown(report, undefined, gate));
    },
  });
  const json = `${JSON.stringify(results, null, 2)}\n`;
  await writeFile(join(run.out, "matrix.json"), json);
  await writeFile(join(run.out, "matrix.md"), renderMatrixMarkdown(results));
  if (run.results !== undefined) {
    await mkdir(run.results, { recursive: true });
    const stamp = results.startedAt.replace(/[:.]/g, "-");
    await writeFile(join(run.results, `matrix-${stamp}.json`), json);
  }
  const ran = matrixRan(results);
  process.stderr.write(
    `${ran ? "Matrix done." : "No configuration could run."}\nReport: ${join(run.out, "matrix.md")}\n`,
  );
  return ran ? 0 : 2;
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 2;
  },
);
