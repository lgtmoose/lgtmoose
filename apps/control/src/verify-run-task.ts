import { randomBytes } from "node:crypto";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import {
  isScheduledForDeletion,
  parseVerifyEnvironmentValue,
  SECRET_NAMES,
  type VerifyRunSetup,
} from "@lgtmoose/config";
import type { ReviewJob } from "@lgtmoose/core";
import {
  RUN_PREFIX,
  assertRunId,
  headKeys,
  isTenantKeyId,
  plannedScenariosByAppSchema,
  runKeys,
  tenantKeyPrefix,
  type PlannedScenariosByApp,
} from "@lgtmoose/pipeline";
import {
  plannedScenariosSchema,
  ScenarioSchema,
  type ScenarioDocument,
} from "@lgtmoose/verify-scenarios";
import { checkVerifyVariables } from "@lgtmoose/verify-environments";
import { z } from "zod";
import { BEFORE_ANY_EVENT } from "./job.js";
import type { ControlDeps, RunStore, VerifyVariableSources } from "./ports.js";
import { automaticRunRefusalAt, isAutomaticRun } from "./verify-auto.js";
import { postVerifyRunComment, reasonCode, type VerifyRunEnd } from "./verify-comment.js";
import { computeCostUsd, taskCostUsd, type VerifyCompute } from "./verify-compute.js";
import { recordVerifyFindings, verifyOutcome, type VerifyFindingStore } from "./verify-findings.js";
import { autoSetup, autoSetupHint, setupInput } from "./verify-setup-auto.js";

/**
 * A verify run in the verify workflow (NIC-1357). The conversation Lambda records an accepted
 * `@lgtmoose verify` as `queued` and starts one execution for it. Then:
 *
 * 1. **Prepare** (`prepareVerifyRun`, control task): reads the run's environment secret, clones
 *    the run's head commit, packs it (without `.git`) into `runs/<id>/checkout.tar.gz` as the
 *    review path does, and writes the runner's input, with the environment's values and a new
 *    nonce for the run (NIC-1398), which it records. A run nobody asked for (NIC-1987) is checked
 *    again first (`automaticRunRefusalAt`), and one that no longer qualifies is blocked with no
 *    comment. A run that can't be given to the runner as it is today (a ready URL off loopback, no scenarios for the head, a secret that doesn't
 *    exist or isn't an environment) is recorded `blocked` here and never starts. With
 *    `verify.apps` (NIC-1873), the scenarios are the run's app's, and a head with none for that
 *    app blocks the run as `no_app_scenarios`. So is one whose runner compute would
 *    pass its repository's verify cap this month (NIC-1381): before the clone, it reserves the
 *    run task's longest time (its limit and the start-up allowance) at the task's Fargate price
 *    in the spend ledger. It tells the workflow the run's base image, by name. With `verify.setup`
 *    (NIC-1382) it also writes the setup input (the commands, no environment value), reserves the
 *    setup task's longest time (`SETUP_DEADLINE_MS`) too, and tells the workflow to run it first.
 *    With `setup: auto` (NIC-1384) it picks the command from the names at the checkout's root
 *    (`autoSetup`), or blocks the run and settles its reservation at 0.
 *    The setup task gets its own GETs for the checkout and the setup input and a PUT for its
 *    packed /work (`verifySetupUrls`), and the run task's fetch then restores that /work in place
 *    of the checkout.
 * 2. The presign Lambda signs a GET for the checkout and the input and a PUT for the result
 *    (`verifyRunUrls`), and the workflow starts the run task of that base image (NIC-1358), with
 *    no task role: the GETs go to its fetch container, the PUT to its executor, and nothing to
 *    the app. Only fetch and the executor mount the volume the input is downloaded to.
 * 3. **Finish** (`finishVerifyRun`, control task), after the task is stopped: deletes the run's
 *    input, the setup input and the packed /work, and settles the run's reservation at its tasks'
 *    time as ECS reports it, from each image pull to its stop, or at 0 when no task started. Never at the runner's own timing: the
 *    PR's code runs in that task. Then it records a run that was blocked. A result without the
 *    run's nonce is blocked (`result_unverified`). For a run the runner completed, it records the
 *    findings and settles the run as passed, failed or blocked (NIC-1386). Its result JSON is
 *    kept with its artifacts either way. A completed run with `verify.blocking`, or one that
 *    closed or lowered a blocking finding (NIC-1616, NIC-2105), also asks for the PR's decision
 *    again, when its head is still the PR's and was reviewed (`decideAfterVerifyRun`, NIC-1396).
 *
 * A run that ends, at prepare or at finish, posts its own comment on the PR (NIC-1380,
 * `postVerifyRunComment`), once: only the call that settled it posts.
 */

/** The run's objects, beside a review run's under `runs/<id>/` (the presigner may sign these). */
export function verifyRunKeys(verifyRunId: string, tenantId?: string) {
  const root = `${tenantKeyPrefix(tenantId)}${RUN_PREFIX}${assertRunId(verifyRunId)}/`;
  return {
    checkout: runKeys(verifyRunId, tenantId).checkout,
    input: `${root}verify-input.json`,
    result: `${root}verify-result.json`,
    /** The setup commands (NIC-1382): never an environment value. */
    setup: `${root}verify-setup.json`,
    /** The setup task's packed /work, which the run task restores. */
    work: `${root}verify-work.tar.gz`,
  };
}

/** Time for the scenarios once the app is ready. */
const SCENARIO_TIME_MS = 10 * 60_000;
/** The runner's longest ready wait (its input's `ready.timeoutMs`). */
const MAX_READY_MS = 30 * 60_000;
/**
 * The longest a run's own limit may be: with the outside stop's start-up allowance, it stays
 * within the presigned URLs' life (`VERIFY_RUNNER_DEADLINE` in the CDK app checks it).
 */
export const MAX_RUN_MS = 40 * 60_000;
/** Image pull, checkout download and unpacking on top of the run's own limit. */
export const RUNNER_START_ALLOWANCE_MS = 10 * 60_000;
/** How often the workflow looks at the runner task (its Wait state, `RUNNER_POLL` in the CDK app). */
export const RUNNER_POLL_SECONDS = 30;
/**
 * The setup task's fixed limit (NIC-1382), and with the start-up allowance its longest time, which
 * the workflow stops it after and the run's reservation counts. Its presigned URLs, signed before
 * it starts, must outlive it (`VERIFY_SETUP_DEADLINE` in the CDK app checks it).
 */
export const SETUP_LIMIT_MS = 20 * 60_000;
export const SETUP_DEADLINE_MS = SETUP_LIMIT_MS + RUNNER_START_ALLOWANCE_MS;

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * The runner's input (apps/verify-runner, version 1) for a run's setup, or why the runner can't
 * take it yet. `env` is empty: prepare fills it from the environment's secret.
 */
export function runnerInput(
  setup: VerifyRunSetup,
  scenarios: ScenarioDocument,
): { input: Record<string, unknown>; totalTimeoutMs: number } | { blocked: string } {
  // A run recorded before `verify.image` named a base image (NIC-1358) has no image to run in.
  if (typeof setup.image !== "string" || !("commands" in setup.start)) {
    return { blocked: "the run was recorded before `verify.image` named a base image" };
  }
  const commands = setup.start.commands;
  const start = commands.at(-1);
  if (start === undefined) return { blocked: "`start` has no command" };
  let baseUrl: string;
  let ready: { url: string } | { port: number };
  if ("url" in setup.ready) {
    const url = new URL(setup.ready.url);
    if (url.protocol !== "http:" || !LOOPBACK.has(url.hostname)) {
      return { blocked: "the runner checks only an http ready URL on localhost for now" };
    }
    baseUrl = url.origin;
    ready = { url: url.href };
  } else {
    baseUrl = `http://127.0.0.1:${setup.ready.port}`;
    ready = { port: setup.ready.port };
  }
  const readyMs = Math.min(setup.readyTimeoutMinutes * 60_000, MAX_READY_MS);
  const totalTimeoutMs = Math.min(readyMs + SCENARIO_TIME_MS, MAX_RUN_MS);
  return {
    totalTimeoutMs,
    input: {
      version: 1,
      checkoutDir: "/work/checkout",
      app: { setup: commands.slice(0, -1), start, baseUrl },
      ready: { ...ready, timeoutMs: readyMs },
      env: {},
      scenarios,
      limits: { totalTimeoutMs },
    },
  };
}

/**
 * The scenarios kept with the head's plan (NIC-1322) for a run's app, or undefined when there are
 * none: for app "" (a single-app block) the plan's `scenarios`, and for a named app of
 * `verify.apps` (NIC-1873) its own in `scenariosByApp`.
 */
export function storedScenarios(text: string | undefined, app = ""): ScenarioDocument | undefined {
  if (text === undefined) return undefined;
  try {
    const parsed = z
      .object({
        scenarios: plannedScenariosSchema.optional(),
        scenariosByApp: plannedScenariosByAppSchema.optional(),
      })
      .safeParse(JSON.parse(text));
    if (!parsed.success) return undefined;
    const { scenarios, scenariosByApp } = parsed.data;
    const document = app === "" ? scenarios?.document : appScenarios(scenariosByApp, app);
    return document === undefined || document.scenarios.length === 0 ? undefined : document;
  } catch {
    return undefined;
  }
}

/** One app's kept scenarios, from the plan's `scenariosByApp` (NIC-1873). */
function appScenarios(
  byApp: PlannedScenariosByApp | undefined,
  app: string,
): ScenarioDocument | undefined {
  if (byApp === undefined || !Object.hasOwn(byApp, app)) return undefined;
  return byApp[app]?.document;
}

/**
 * Why a run is blocked when the head's plan has no scenarios for its app: "" for a single-app
 * block, else a name in `verify.apps` (NIC-1873), which the config allows only as a lowercase word.
 */
export function noScenariosReason(app: string): string {
  return app === ""
    ? "no scenarios for this head: the verification planner wrote none"
    : `no scenarios for app ${app} at this head (no_app_scenarios): the verification planner wrote none for it`;
}

/** A recorded verify run, as the workflow's steps read it. */
export interface VerifyRunRow {
  id: string;
  repo: string;
  prNumber: number;
  headSha: string;
  /** The app in `verify.apps` the run is for (NIC-1873); "" for a single-app block. */
  app: string;
  setup: VerifyRunSetup;
  status: "queued" | "running" | "passed" | "failed" | "blocked";
  /** `verify.blocking` at the base when the run was accepted: its findings block the merge. */
  blocking: boolean;
  /** What asked for it: a command's comment or review, or `automaticRequestKey` (NIC-1987). */
  requestKey: string;
  /** The installation the PR's `pull_requests` row records; undefined when it has no row. */
  installationId?: number;
  /** The nonce prepare put in the runner's input (NIC-1398); undefined before prepare. */
  nonce?: string;
}

/** `verify_runs`, for the verify workflow. */
export interface VerifyRunStore {
  get(id: string): Promise<VerifyRunRow | undefined>;
  /**
   * Sets the status (and reason) of a run that's still `queued` or `running`; else nothing.
   * Whether this call changed it.
   */
  settle(
    id: string,
    status: Exclude<VerifyRunRow["status"], "queued">,
    reason?: string,
  ): Promise<boolean>;
  /** Records the run's nonce and sets it `running`, if it's still `queued` or `running`. */
  begin(id: string, nonce: string): Promise<void>;
}

/** What the workflow's execution is started with (`startVerifyRun` in the conversation Lambda). */
export const verifyRunJobSchema = z.strictObject({
  verifyRunId: z.uuid(),
  installationId: z.number().int().positive(),
  tenantId: z.string().refine(isTenantKeyId, "not a tenant ID").optional(),
});

export type VerifyRunJob = z.infer<typeof verifyRunJobSchema>;

/**
 * What prepare tells the workflow: whether to start the run task, which base image's (its name
 * in `verify.images`), and how often to look at it; and whether to run the setup task first
 * (NIC-1382), and how often to look at that (0 without one).
 */
export type VerifyRunPrepared =
  { run: false } | { run: true; image: string; polls: number; setup: boolean; setupPolls: number };

/** An AWS error's name, through a store's wrapping: never its message, which can name an ARN. */
function errorNameOf(error: unknown): string {
  const cause = error instanceof Error && error.cause instanceof Error ? error.cause : error;
  return cause instanceof Error ? cause.name : "unknown error";
}

/**
 * What a run says when nothing is stored for its environment, with how to set it up. A rename
 * leaves what was stored under the old name (NIC-2524), and nothing here knows of one.
 */
function nothingStored(repo: string, environment: string): string {
  return (
    `Nothing is stored for environment \`${environment}\` of \`${repo}\`. ` +
    "Environments are stored by the repository's name, so one that was renamed or moved needs its " +
    "environment set up again. Whoever runs this deployment does that with " +
    `\`lgtmoose verify env set ${repo} ${environment}\``
  );
}

/**
 * The run's environment (NIC-1910): its own secret (the legacy way), its settings and its secret
 * variables (`verifyVariables`), merged into one set of variables. Unreadable, so the run is
 * blocked: none of the three exists, the environment's own secret isn't an environment, a
 * variable is stored in more than one place (named, never its value), or, once it has settings or
 * secret variables, the merged set passes `VERIFY_ENVIRONMENT_LIMITS`. An environment with only
 * its own secret is read as before. Any other read error (throttling, the network, access, a
 * listed secret variable gone or scheduled for deletion since) throws, so the workflow retries
 * prepare and, failing that, its finish deletes the input and settles the run's reservation at 0:
 * a retried prepare may hold an earlier attempt's of both (NIC-1411). So does the environment's
 * own secret scheduled for deletion, unless it has settings or secret variables: it's then left
 * out.
 */
async function readEnvironment(
  deps: {
    readVerifyEnvironment: (secretName: string) => Promise<string>;
    verifyVariables?: VerifyVariableSources;
  },
  repo: string,
  environment: string,
): Promise<{ env: Record<string, string> } | { unreadable: string }> {
  let text: string | undefined;
  let missing: string | undefined;
  let scheduled: string | undefined;
  try {
    text = await deps.readVerifyEnvironment(SECRET_NAMES.verifyEnvironment(repo, environment));
  } catch (error) {
    // The name only: the SDK's message can name the secret's ARN.
    const name = error instanceof Error ? error.name : "unknown error";
    if (name === "ResourceNotFoundException") missing = name;
    else if (isScheduledForDeletion(error)) scheduled = name;
    else throw new Error(`The environment's secret couldn't be read: ${name}`);
  }
  let legacy: Record<string, string> = {};
  if (text !== undefined) {
    try {
      legacy = parseVerifyEnvironmentValue(text);
    } catch (error) {
      // Its messages never quote the value.
      return { unreadable: error instanceof Error ? error.message : "unknown error" };
    }
  }
  const sources = deps.verifyVariables;
  let settings: { name: string; value: string }[] = [];
  let secretNames: string[] = [];
  if (sources !== undefined) {
    try {
      [settings, secretNames] = await Promise.all([
        sources.settings(repo, environment),
        sources.secretNames(repo, environment),
      ]);
    } catch (error) {
      throw new Error(
        `The environment's settings or secret variables couldn't be listed: ${errorNameOf(error)}`,
      );
    }
  }
  if (settings.length === 0 && secretNames.length === 0) {
    if (scheduled !== undefined) {
      throw new Error(`The environment's secret couldn't be read: ${scheduled}`);
    }
    return missing === undefined
      ? { env: legacy }
      : { unreadable: `${missing}. ${nothingStored(repo, environment)}` };
  }
  const secrets = await Promise.all(
    secretNames.map(async (name) => {
      try {
        const value = await deps.readVerifyEnvironment(
          SECRET_NAMES.verifyVariable(repo, environment, name),
        );
        return { name, value };
      } catch (error) {
        throw new Error(
          `The environment's secret variable ${name} couldn't be read: ${errorNameOf(error)}`,
        );
      }
    }),
  );
  // No prototype: `__proto__` is a variable like any other, as `parseVerifyEnvironmentValue` has it.
  const env = Object.create(null) as Record<string, string>;
  const twice = new Set<string>();
  for (const [name, value] of [
    ...Object.entries(legacy),
    ...settings.map((setting) => [setting.name, setting.value] as const),
    ...secrets.map((secret) => [secret.name, secret.value] as const),
  ]) {
    if (Object.hasOwn(env, name)) twice.add(name);
    env[name] = value;
  }
  const [first] = [...twice].sort();
  if (first !== undefined) {
    return { unreadable: `the variable ${first} is stored in more than one place` };
  }
  const tooBig = checkVerifyVariables(env);
  return tooBig === undefined ? { env } : { unreadable: tooBig };
}

/** Why a run whose runner compute would pass its repository's verify cap is blocked. */
export const VERIFY_BUDGET_REACHED = "verify budget reached for this repository";

/**
 * The run's row says its app in `verify.apps` (NIC-1873), "" for a single-app block: the run
 * takes that app's scenarios from the head's plan, and is blocked when there are none. Its setup
 * (image, start, ready, environment, hosts) is the app's, recorded when the request was accepted.
 */
export async function prepareVerifyRun(
  deps: ControlDeps & {
    verifyRuns: VerifyRunStore;
    verifyCompute: VerifyCompute;
    /** The secret's string value, read with the control task's role. */
    readVerifyEnvironment: (secretName: string) => Promise<string>;
  },
  job: VerifyRunJob,
): Promise<VerifyRunPrepared> {
  const row = await deps.verifyRuns.get(job.verifyRunId);
  if (row === undefined) throw new Error("No such verify run.");
  const { app } = row;
  if (row.status !== "queued" && row.status !== "running") return { run: false };
  if (isAutomaticRun(row)) {
    const [owner, repo] = row.repo.split("/") as [string, string];
    const refusal = await automaticRunRefusalAt(
      () => deps.github(job.installationId),
      { owner, repo, number: row.prNumber },
      row.headSha,
      (message, fields) => deps.log(message, { verifyRunId: row.id, ...fields }),
    );
    if (refusal !== undefined) {
      // An earlier attempt may have left both, and no finish runs for a run that never starts.
      await deps.store.delete(verifyRunKeys(row.id).input);
      await deps.spend?.store.settle(row.id, 0);
      // Nobody asked for the run, so nothing is posted.
      await deps.verifyRuns.settle(row.id, "blocked", `automatic run not started (${refusal})`);
      deps.log("automatic verify run blocked before it started", {
        verifyRunId: row.id,
        reason: refusal,
      });
      return { run: false };
    }
  }
  const blocked = async (reason: string): Promise<VerifyRunPrepared> => {
    const settled = await deps.verifyRuns.settle(row.id, "blocked", reason);
    deps.log("verify run blocked before it started", { verifyRunId: row.id, reason });
    // Nobody asked for an automatic run (NIC-1987), so one that never ran says nothing.
    if (settled && !isAutomaticRun(row)) {
      await postVerifyRunComment(deps, row, { status: "blocked", reason });
    }
    return { run: false };
  };
  const scenarios = storedScenarios(
    await deps.store.getText(headKeys(row.repo, row.prNumber, row.headSha).verifyPlan),
    app,
  );
  if (scenarios === undefined) return blocked(noScenariosReason(app));
  const made = runnerInput(row.setup, scenarios);
  if ("blocked" in made) return blocked(made.blocked);
  const environment = await readEnvironment(deps, row.repo, row.setup.environment);
  if ("unreadable" in environment) {
    return blocked(
      `the environment's secret couldn't be read (env_unreadable): ${environment.unreadable}`,
    );
  }
  let setupCommands = row.setup.setup?.commands ?? [];
  const setup = setupCommands === "auto" || setupCommands.length > 0;
  // The setup task, the same size as the run task, is reserved at its longest too (NIC-1382).
  const deadlineMs =
    made.totalTimeoutMs + RUNNER_START_ALLOWANCE_MS + (setup ? SETUP_DEADLINE_MS : 0);
  if (deps.spend !== undefined) {
    const costUsd = computeCostUsd(deadlineMs, await deps.verifyCompute.hourlyUsd());
    const { reserved } = await deps.spend.store.reserveVerify(
      row.id,
      { repo: row.repo, prNumber: row.prNumber },
      costUsd,
      deps.spend.budgets.verifyPerRepoMonthlyUsd,
      new Date(),
    );
    if (!reserved) return blocked(VERIFY_BUDGET_REACHED);
  }

  const [owner, name] = row.repo.split("/") as [string, string];
  const keys = verifyRunKeys(row.id);
  const work = await deps.workDir();
  try {
    const checkout = join(work.dir, "checkout");
    const github = await deps.github(job.installationId);
    await deps.clone({
      url: deps.cloneUrl(owner, name),
      dir: checkout,
      headSha: row.headSha,
      token: await github.token(),
      partial: false,
    });
    if (setupCommands === "auto") {
      const auto = await autoSetup(checkout);
      if ("blocked" in auto) {
        // Reserved above, and no finish runs for a run that never starts.
        await deps.spend?.store.settle(row.id, 0);
        return await blocked(auto.blocked);
      }
      setupCommands = [auto.command];
      deps.log("verify run setup: auto", { verifyRunId: row.id, command: auto.command });
    }
    // The app gets its files, not the repository: nothing for it to fetch with.
    await rm(join(checkout, ".git"), { recursive: true, force: true });
    const archive = join(work.dir, "checkout.tar.gz");
    await deps.archive(checkout, archive);
    await deps.store.putFile(keys.checkout, archive, "application/gzip");
  } finally {
    await work.remove();
  }
  if (setupCommands.length > 0) await deps.store.putText(keys.setup, setupInput(setupCommands));
  // Recorded before the input holds it, so finish knows it by the time any result can carry it.
  const nonce = randomBytes(32).toString("hex");
  await deps.verifyRuns.begin(row.id, nonce);
  // The environment's values: only fetch and the executor ever mount what's downloaded from here.
  await deps.store.putText(
    keys.input,
    JSON.stringify({ ...made.input, env: environment.env, nonce }),
  );
  deps.log("verify run prepared", { verifyRunId: row.id, deadlineMs, setup });
  const polls = (ms: number) => Math.ceil(ms / (RUNNER_POLL_SECONDS * 1000));
  return {
    run: true,
    image: row.setup.image,
    polls: polls(made.totalTimeoutMs + RUNNER_START_ALLOWANCE_MS),
    setup,
    setupPolls: setup ? polls(SETUP_DEADLINE_MS) : 0,
  };
}

/** A scenario's ID, as the scenario format has it: what a later run matches a finding by. */
const scenarioIdSchema = ScenarioSchema.shape.id;

const scenarioEvidence = {
  steps: z.array(
    z.object({
      index: z.number().int().nonnegative(),
      action: z.string(),
      // The step as parsed, its free text redacted by the runner.
      step: z.record(z.string(), z.unknown()),
      status: z.enum(["pass", "fail", "skipped", "blocked"]),
      message: z.string().optional(),
      detail: z.string().optional(),
    }),
  ),
  evidence: z.object({
    consoleErrors: z.array(z.object({ text: z.string(), url: z.string().optional() })),
    failedRequests: z.array(
      z.object({
        method: z.string(),
        url: z.string(),
        status: z.number().int().optional(),
        error: z.string().optional(),
      }),
    ),
  }),
};

/**
 * The runner's result (apps/verify-runner `VerifyResult`, version 1), as far as the control reads
 * it: the run's status, and each scenario's verdict with its steps and the page's errors. Never
 * its screenshots or the app's output. A scenario that ran (pass or fail) has a valid ID; one
 * that couldn't be parsed is blocked under whatever ID the runner gave it.
 */
const resultSchema = z.object({
  version: z.literal(1),
  /** The run's nonce, which the run task's executor copies in from the input (NIC-1398). */
  nonce: z.string().optional(),
  status: z.enum(["completed", "blocked"]),
  blocked: z.object({ reason: z.string().max(64) }).optional(),
  scenarios: z.array(
    z.discriminatedUnion("verdict", [
      z.object({
        verdict: z.enum(["pass", "fail"]),
        id: scenarioIdSchema,
        title: z.string().optional(),
        message: z.string().optional(),
        ...scenarioEvidence,
      }),
      // Its reason is shown only as a reason code (`reasonCode`).
      z.object({ verdict: z.literal("blocked"), id: z.string(), reason: z.string().optional() }),
    ]),
  ),
});

export type VerifyRunResult = z.infer<typeof resultSchema>;

/**
 * A stored result, read as untrusted evidence: the runner wrote it beside the app's code.
 * Undefined when it isn't JSON or doesn't match the result format.
 */
export function readVerifyResult(text: string): VerifyRunResult | undefined {
  try {
    const read = resultSchema.safeParse(JSON.parse(text));
    return read.success ? read.data : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The status a completed result settles a run to: `failed` when a scenario failed; `passed` when
 * every scenario passed; else `blocked`, with why, when a scenario couldn't run or none did.
 */
export function completedStatus(result: VerifyRunResult): {
  status: "passed" | "failed" | "blocked";
  reason?: string;
} {
  const { failed, passed } = verifyOutcome(result);
  if (failed.length > 0) return { status: "failed" };
  const blocked = result.scenarios.filter((scenario) => scenario.verdict === "blocked").length;
  if (blocked > 0) {
    return {
      status: "blocked",
      reason: `${blocked} of ${result.scenarios.length} scenarios couldn't run`,
    };
  }
  if (passed.size === 0) return { status: "blocked", reason: "the runner ran no scenarios" };
  return { status: "passed" };
}

/** The workflow's error when a setup command failed (`SETUP_FAILURES.failed` in the CDK app). */
export const SETUP_COMMAND_FAILED = "a setup command failed";

/** The reason a run is blocked when its result doesn't carry the run's nonce. */
export const RESULT_UNVERIFIED = "the result doesn't carry this run's nonce (result_unverified)";

/**
 * Settles a run's reserved runner compute (NIC-1381) at what ECS reports for its tasks, the run
 * task's and the setup task's (NIC-1382), or at 0 without either: the workflow names a task only
 * once it saw one start, so a task started by a start step that then failed isn't counted. While
 * ECS reports no stop for one of them, or can't be asked, the reservation stands. A run with no
 * reservation is left as it is.
 */
async function settleCompute(
  deps: Pick<ControlDeps, "log" | "spend"> & { verifyCompute: VerifyCompute },
  verifyRunId: string,
  taskArns: (string | undefined)[],
): Promise<void> {
  if (deps.spend === undefined) return;
  let costUsd: number | undefined = 0;
  for (const taskArn of taskArns) {
    if (taskArn === undefined || costUsd === undefined) continue;
    try {
      const times = await deps.verifyCompute.taskTimes(taskArn);
      const cost =
        times === undefined ? undefined : taskCostUsd(times, await deps.verifyCompute.hourlyUsd());
      costUsd = cost === undefined ? undefined : costUsd + cost;
    } catch (error) {
      deps.log("verify run task times unread; its reservation stands", {
        verifyRunId,
        error: error instanceof Error ? error.message : String(error),
      });
      return;
    }
  }
  if (costUsd === undefined) {
    deps.log("verify run task not stopped or unknown; its reservation stands", { verifyRunId });
    return;
  }
  await deps.spend.store.settle(verifyRunId, costUsd);
}

/**
 * What finish adds to the reason when a `setup: auto` command failed (NIC-1384): the command, and
 * what to do when its tool isn't in the base image. "" for a written `setup`, and when the row or
 * the setup input can't be read: finish still has the run's input to delete.
 */
async function failedAutoSetup(
  deps: Pick<ControlDeps, "store" | "log"> & { verifyRuns: VerifyRunStore },
  verifyRunId: string,
): Promise<string> {
  try {
    const row = await deps.verifyRuns.get(verifyRunId);
    if (row?.setup.setup?.commands !== "auto") return "";
    const hint = autoSetupHint(await deps.store.getText(verifyRunKeys(verifyRunId).setup));
    return hint === undefined ? "" : `: ${hint}`;
  } catch (error) {
    deps.log("verify run setup: auto command unread", { verifyRunId, error: errorNameOf(error) });
    return "";
  }
}

/**
 * Records how a run ended, once its task is stopped. `error` is the workflow's error name when a
 * step failed. `taskArn` is the run task's, when one started, and `setupTaskArn` the setup
 * task's (NIC-1382). First it deletes the run's input, which holds the environment's values, and
 * the setup input and the setup task's packed /work (a failed delete is only logged: the bucket's
 * lifecycle rule removes it, and the run is still settled and recorded), and the tasks' time
 * settles the run's reservation (`settleCompute`). Only a run still `queued` or
 * `running` changes. A result without the run's nonce settles it blocked (`RESULT_UNVERIFIED`),
 * and touches no findings. A completed result records the run's findings, then settles the run
 * from them
 * (`completedStatus`), with the workflow's error as the reason when a workflow step also failed.
 * Anything else settles it blocked. The call that settles it posts the run's comment
 * (`postVerifyRunComment`).
 */
export async function finishVerifyRun(
  deps: Pick<ControlDeps, "store" | "log" | "github" | "spend"> & {
    verifyRuns: VerifyRunStore;
    verifyFindings: VerifyFindingStore;
    verifyCompute: VerifyCompute;
    runs?: Pick<RunStore, "headReview">;
    reviewQueue?: ReviewQueue;
  },
  verifyRunId: string,
  error?: string,
  taskArn?: string,
  tenantId?: string,
  setupTaskArn?: string,
): Promise<void> {
  const keys = verifyRunKeys(verifyRunId);
  // Read before the setup input is deleted.
  const hint = error === SETUP_COMMAND_FAILED ? await failedAutoSetup(deps, verifyRunId) : "";
  for (const [name, key] of [
    ["input", keys.input],
    ["setup input", keys.setup],
    ["setup snapshot", keys.work],
  ] as const) {
    try {
      // A run without setup has neither of the setup's objects: deleting one is a no-op.
      await deps.store.delete(key);
    } catch (deleteError) {
      // The bucket's lifecycle rule removes it later; the run is still settled and recorded.
      deps.log(`verify run ${name} not deleted; the lifecycle rule removes it`, {
        verifyRunId,
        error: deleteError instanceof Error ? deleteError.name : String(deleteError),
      });
    }
  }
  await settleCompute(deps, verifyRunId, [taskArn, setupTaskArn]);
  const text = await deps.store.getText(keys.result);
  let reason: string;
  if (text === undefined) {
    reason =
      error === undefined
        ? "the runner left no result"
        : `the run failed (${error.slice(0, 100)}) and left no result${hint}`;
  } else {
    const parsed = readVerifyResult(text);
    const nonce = (await deps.verifyRuns.get(verifyRunId))?.nonce;
    if (parsed === undefined) reason = "the runner's result couldn't be read";
    else if (nonce === undefined || parsed.nonce !== nonce) reason = RESULT_UNVERIFIED;
    else if (parsed.status === "blocked") {
      // The runner's code only: the result is untrusted, and the reason is shown on the PR.
      const code =
        parsed.blocked === undefined ? "no reason given" : reasonCode(parsed.blocked.reason);
      reason = `the runner blocked the run (${code ?? "a reason that isn't a reason code"})`;
    } else {
      return settleCompleted(deps, verifyRunId, parsed, error, tenantId);
    }
  }
  const settled = await deps.verifyRuns.settle(verifyRunId, "blocked", reason);
  deps.log("verify run finished", { verifyRunId, reason });
  if (!settled) return;
  const row = await deps.verifyRuns.get(verifyRunId);
  if (row !== undefined) await postVerifyRunComment(deps, row, { status: "blocked", reason });
}

async function settleCompleted(
  deps: Parameters<typeof finishVerifyRun>[0],
  verifyRunId: string,
  result: VerifyRunResult,
  error: string | undefined,
  tenantId?: string,
): Promise<void> {
  const row = await deps.verifyRuns.get(verifyRunId);
  if (row === undefined) throw new Error("No such verify run.");
  // Settled already (a repeated finish): its findings were recorded then.
  if (row.status !== "queued" && row.status !== "running") return;
  const pullRequestId = await recordVerifyFindings(deps, row, result);
  // Asked before the run is settled (NIC-1616): a retry of a finish that died before asking finds
  // the run unsettled and asks. One that died after asking asks twice, with the same delivery ID,
  // which the job queue and the dispatcher take once.
  const releasedBlocking =
    pullRequestId !== undefined &&
    !row.blocking &&
    (await deps.verifyFindings.releasedBlocking(pullRequestId, row.id));
  if (pullRequestId !== undefined && (row.blocking || releasedBlocking)) {
    await decideAfterVerifyRun(deps, row, pullRequestId, tenantId);
  }
  const settled = completedStatus(result);
  const failedStep =
    error === undefined ? undefined : `a workflow step failed (${error.slice(0, 100)})`;
  const reason = [settled.reason, failedStep].filter((part) => part !== undefined).join("; ");
  const changed = await deps.verifyRuns.settle(
    row.id,
    settled.status,
    reason === "" ? undefined : reason,
  );
  deps.log("verify run finished", {
    verifyRunId,
    status: settled.status,
    ...(reason === "" ? {} : { reason }),
  });
  const end: VerifyRunEnd = {
    status: settled.status,
    result,
    releasedBlocking,
    ...(reason === "" ? {} : { reason }),
  };
  if (!changed) return;
  await postVerifyRunComment(deps, row, end);
}

/** The gateway's FIFO job queue, where a verify run asks for the PR's decision again. */
export interface ReviewQueue {
  send(job: ReviewJob): Promise<void>;
}

/**
 * Asks for the PR's decision again after a run with `verify.blocking` recorded its findings
 * (NIC-1396), or any run closed a blocking one (NIC-1616) or raised it again as should-fix
 * (NIC-2105), so the LGTMoose check run and label follow its open blocking verify findings without
 * waiting for the next review. It queues a claims-only run, as `@lgtmoose override`
 * does, marked `verifySettled`: no review batches, and post makes the decision again from the
 * head's own findings, its named checks and the PR's open blocking verify findings, then updates
 * the check run, the label and the summary. It posts a review only when its decision's event isn't
 * the PR's last review's (NIC-1715); in shadow mode, it records them.
 * Only while the run's head is still the PR's head and was reviewed: on any other head, the next
 * review counts them.
 * Best effort: a failure is logged, and the next review still counts them.
 */
export async function decideAfterVerifyRun(
  deps: Pick<ControlDeps, "log" | "github"> & {
    runs?: Pick<RunStore, "headReview">;
    reviewQueue?: ReviewQueue;
  },
  row: Pick<VerifyRunRow, "id" | "repo" | "prNumber" | "headSha" | "installationId">,
  pullRequestId: string,
  tenantId?: string,
): Promise<void> {
  const queue = deps.reviewQueue;
  if (queue === undefined || row.installationId === undefined) return;
  const at = new Date().toISOString();
  try {
    const [owner, repo] = row.repo.split("/") as [string, string];
    const github = await deps.github(row.installationId);
    const pr = await github.reader.pull({ owner, repo, number: row.prNumber });
    if (pr.state !== "open" || pr.headSha !== row.headSha) {
      deps.log("verify decision not asked: the run's head isn't the PR's", {
        verifyRunId: row.id,
      });
      return;
    }
    if (
      deps.runs?.headReview !== undefined &&
      (await deps.runs.headReview(pullRequestId, row.headSha)) === undefined
    ) {
      deps.log("verify decision not asked: the head isn't reviewed yet", { verifyRunId: row.id });
      return;
    }
    await queue.send({
      kind: "pr_updated",
      requested: "review",
      claimsOnly: true,
      verifySettled: true,
      deliveryId: `verify-${row.id}`,
      installationId: row.installationId,
      ...(tenantId === undefined ? {} : { tenantId }),
      repo: row.repo,
      prNumber: row.prNumber,
      headSha: row.headSha,
      actor: pr.author,
      receivedAt: at,
      // Older than any event of the PR's: the dispatcher takes it as a late command, which runs
      // only on the PR's newest recorded head when that's this head, and never moves the PR's
      // event clock on or stops another head's run.
      eventAt: BEFORE_ANY_EVENT,
    });
    deps.log("verify decision asked", { verifyRunId: row.id });
  } catch (error) {
    deps.log("verify decision not asked", {
      verifyRunId: row.id,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}
