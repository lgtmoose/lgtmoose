import { randomBytes } from "node:crypto";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { parseVerifyEnvironmentValue, SECRET_NAMES, type VerifyRunSetup } from "@lgtmoose/config";
import { RUN_PREFIX, assertRunId, headKeys, runKeys } from "@lgtmoose/pipeline";
import {
  plannedScenariosSchema,
  ScenarioSchema,
  type ScenarioDocument,
} from "@lgtmoose/verify-scenarios";
import { z } from "zod";
import type { ControlDeps } from "./ports.js";
import { postVerifyRunComment, reasonCode, type VerifyRunEnd } from "./verify-comment.js";
import { recordVerifyFindings, verifyOutcome, type VerifyFindingStore } from "./verify-findings.js";

/**
 * A verify run in the verify workflow (NIC-1357). The conversation Lambda records an accepted
 * `@lgtmoose verify` as `queued` and starts one execution for it. Then:
 *
 * 1. **Prepare** (`prepareVerifyRun`, control task): reads the run's environment secret, clones
 *    the run's head commit, packs it (without `.git`) into `runs/<id>/checkout.tar.gz` as the
 *    review path does, and writes the runner's input, with the environment's values and a new
 *    nonce for the run (NIC-1398), which it records. A run that can't be given to the runner as
 *    it is today (a ready URL off loopback, no scenarios for the head, an environment that can't
 *    be read) is recorded `blocked` here and never starts. It tells the workflow the run's base
 *    image, by name.
 * 2. The presign Lambda signs a GET for the checkout and the input and a PUT for the result
 *    (`verifyRunUrls`), and the workflow starts the run task of that base image (NIC-1358), with
 *    no task role: the GETs go to its fetch container, the PUT to its executor, and nothing to
 *    the app. Only fetch and the executor mount the volume the input is downloaded to.
 * 3. **Finish** (`finishVerifyRun`, control task), after the task is stopped: deletes the run's
 *    input, and records a run that was blocked. A result without the run's nonce is blocked
 *    (`result_unverified`). For a run the runner completed, it records the findings and settles
 *    the run as passed, failed or blocked (NIC-1386). Its result JSON is kept with its artifacts
 *    either way.
 *
 * A run that ends, at prepare or at finish, posts its own comment on the PR (NIC-1380,
 * `postVerifyRunComment`), once: only the call that settled it posts.
 */

/** The run's objects, beside a review run's under `runs/<id>/` (the presigner may sign these). */
export function verifyRunKeys(verifyRunId: string) {
  const root = `${RUN_PREFIX}${assertRunId(verifyRunId)}/`;
  return {
    checkout: runKeys(verifyRunId).checkout,
    input: `${root}verify-input.json`,
    result: `${root}verify-result.json`,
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

/** The scenarios kept with the head's plan (NIC-1322), or undefined when there are none. */
export function storedScenarios(text: string | undefined): ScenarioDocument | undefined {
  if (text === undefined) return undefined;
  try {
    const parsed = z
      .object({ scenarios: plannedScenariosSchema.optional() })
      .safeParse(JSON.parse(text));
    const document = parsed.success ? parsed.data.scenarios?.document : undefined;
    return document === undefined || document.scenarios.length === 0 ? undefined : document;
  } catch {
    return undefined;
  }
}

/** A recorded verify run, as the workflow's steps read it. */
export interface VerifyRunRow {
  id: string;
  repo: string;
  prNumber: number;
  headSha: string;
  setup: VerifyRunSetup;
  status: "queued" | "running" | "passed" | "failed" | "blocked";
  /** `verify.blocking` at the base when the run was accepted: its findings block the merge. */
  blocking: boolean;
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
});

export type VerifyRunJob = z.infer<typeof verifyRunJobSchema>;

/**
 * What prepare tells the workflow: whether to start the run task, which base image's (its name
 * in `verify.images`), and how often to look at it.
 */
export type VerifyRunPrepared = { run: false } | { run: true; image: string; polls: number };

/** Why a run's environment secret couldn't be read: the AWS error's name, or what it isn't. */
async function readEnvironment(
  read: (secretName: string) => Promise<string>,
  secretName: string,
): Promise<{ env: Record<string, string> } | { unreadable: string }> {
  let text: string;
  try {
    text = await read(secretName);
  } catch (error) {
    // The name only: the SDK's message can name the secret's ARN.
    return { unreadable: error instanceof Error ? error.name : "unknown error" };
  }
  try {
    return { env: parseVerifyEnvironmentValue(text) };
  } catch (error) {
    // Its messages never quote the value.
    return { unreadable: error instanceof Error ? error.message : "unknown error" };
  }
}

export async function prepareVerifyRun(
  deps: ControlDeps & {
    verifyRuns: VerifyRunStore;
    /** The secret's string value, read with the control task's role. */
    readVerifyEnvironment: (secretName: string) => Promise<string>;
  },
  job: VerifyRunJob,
): Promise<VerifyRunPrepared> {
  const row = await deps.verifyRuns.get(job.verifyRunId);
  if (row === undefined) throw new Error("No such verify run.");
  if (row.status !== "queued" && row.status !== "running") return { run: false };
  const blocked = async (reason: string): Promise<VerifyRunPrepared> => {
    const settled = await deps.verifyRuns.settle(row.id, "blocked", reason);
    deps.log("verify run blocked before it started", { verifyRunId: row.id, reason });
    if (settled) await postVerifyRunComment(deps, row, { status: "blocked", reason });
    return { run: false };
  };
  const scenarios = storedScenarios(
    await deps.store.getText(headKeys(row.repo, row.prNumber, row.headSha).verifyPlan),
  );
  if (scenarios === undefined) {
    return blocked("no scenarios for this head: the verification planner wrote none");
  }
  const made = runnerInput(row.setup, scenarios);
  if ("blocked" in made) return blocked(made.blocked);
  const environment = await readEnvironment(
    deps.readVerifyEnvironment,
    SECRET_NAMES.verifyEnvironment(row.repo, row.setup.environment),
  );
  if ("unreadable" in environment) {
    return blocked(
      `the environment's secret couldn't be read (env_unreadable): ${environment.unreadable}`,
    );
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
    // The app gets its files, not the repository: nothing for it to fetch with.
    await rm(join(checkout, ".git"), { recursive: true, force: true });
    const archive = join(work.dir, "checkout.tar.gz");
    await deps.archive(checkout, archive);
    await deps.store.putFile(keys.checkout, archive, "application/gzip");
  } finally {
    await work.remove();
  }
  // Recorded before the input holds it, so finish knows it by the time any result can carry it.
  const nonce = randomBytes(32).toString("hex");
  await deps.verifyRuns.begin(row.id, nonce);
  // The environment's values: only fetch and the executor ever mount what's downloaded from here.
  await deps.store.putText(
    keys.input,
    JSON.stringify({ ...made.input, env: environment.env, nonce }),
  );
  const deadlineMs = made.totalTimeoutMs + RUNNER_START_ALLOWANCE_MS;
  deps.log("verify run prepared", { verifyRunId: row.id, deadlineMs });
  return {
    run: true,
    image: row.setup.image,
    polls: Math.ceil(deadlineMs / (RUNNER_POLL_SECONDS * 1000)),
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

/** The reason a run is blocked when its result doesn't carry the run's nonce. */
export const RESULT_UNVERIFIED = "the result doesn't carry this run's nonce (result_unverified)";

/**
 * Records how a run ended, once its task is stopped. `error` is the workflow's error name when a
 * step failed. First it deletes the run's input, which holds the environment's values (the
 * bucket's lifecycle rule is the backstop). Only a run still `queued` or `running` changes. A
 * result without the run's nonce settles it blocked (`RESULT_UNVERIFIED`), and touches no
 * findings. A completed result records the run's findings, then settles the run from them
 * (`completedStatus`), with the workflow's error as the reason when a workflow step also failed.
 * Anything else settles it blocked. The call that settles it posts the run's comment
 * (`postVerifyRunComment`).
 */
export async function finishVerifyRun(
  deps: Pick<ControlDeps, "store" | "log" | "github"> & {
    verifyRuns: VerifyRunStore;
    verifyFindings: VerifyFindingStore;
  },
  verifyRunId: string,
  error?: string,
): Promise<void> {
  const keys = verifyRunKeys(verifyRunId);
  await deps.store.delete(keys.input);
  const text = await deps.store.getText(keys.result);
  let reason: string;
  if (text === undefined) {
    reason =
      error === undefined
        ? "the runner left no result"
        : `the run failed (${error.slice(0, 100)}) and left no result`;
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
      return settleCompleted(deps, verifyRunId, parsed, error);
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
): Promise<void> {
  const row = await deps.verifyRuns.get(verifyRunId);
  if (row === undefined) throw new Error("No such verify run.");
  // Settled already (a repeated finish): its findings were recorded then.
  if (row.status !== "queued" && row.status !== "running") return;
  await recordVerifyFindings(deps, row, result);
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
    ...(reason === "" ? {} : { reason }),
  };
  if (changed) await postVerifyRunComment(deps, row, end);
}
