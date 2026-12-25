import {
  usesVerifyApps,
  verifyRunsAllowRepo,
  type VerifyRunsBlock,
  type VerifyRunsPolicy,
} from "@lgtmoose/config";
import { verifyPlanSchema, type VerifyPlan } from "@lgtmoose/core";
import type { Repo } from "@lgtmoose/git";
import {
  batchOutputSchema,
  headKeys,
  runKeys,
  type PlannedScenariosByApp,
  type PreparedReview,
} from "@lgtmoose/pipeline";
import { buildVerifyPlanPrompt, readConventionFilesAt, type PlannedTicket } from "@lgtmoose/roles";
import { inline, renderVerifyPlan } from "@lgtmoose/summary";
import {
  awsVerifyEnvStore,
  awsVerifySecretStore,
  awsVerifySettingStore,
  loginNamesOf,
  type VerifySecretsSender,
  type VerifySettingsSender,
} from "@lgtmoose/verify-environments";
import { VERIFY_LOGIN_NAME, type PlannedScenarios } from "@lgtmoose/verify-scenarios";
import { z } from "zod";
import { madeForDiff } from "./merge-base.js";
import type { ArtifactStore, VerifyVariableSources } from "./ports.js";

/**
 * The verification plan in the review workflow (NIC-1242), on a repository that opted in
 * (`verify_plan.enabled` in `.lgtmoose.yaml` at the PR's base).
 *
 * - **Prepare** (`prepareVerifyPlan`), in the control task: a plan an earlier run made at this
 *   head is reused, if the PR's diff is still the same (`madeForDiff`, NIC-2369). Otherwise a
 *   run that reviews code adds one planner batch, its prompt built
 *   from the PR, the conventions and the linked tickets' text where the summary may show it. A
 *   run that only answers replies never makes one: it shows the head's plan, if there is one.
 * - **The sandbox** runs the planner on the fast tier, with the checkout, and writes a plan
 *   (`verifyPlanSchema`). On a repository whose base has a `verify:` block, and that the
 *   deployment lets run verify runs (`verify.repos`, NIC-1356), the planner also writes
 *   scenarios for verify runs from that plan (NIC-1322). The sandbox screens them
 *   (`screenPlannedScenarios`): one that fails the scenario schema or the caps is dropped with a
 *   note and never run. The planner is told the names of the environment's sign-in variables
 *   (`VERIFY_LOGIN_*`, NIC-1874), read from the secret's tags, never a value, and a scenario that
 *   fills from any other name is dropped. With `verify.apps` (NIC-1873), the prompt lists each
 *   app's name and globs, with the names of its own environment's sign-in variables (NIC-1885),
 *   and the planner writes scenarios for each app the pull request changes, screened per app with
 *   that app's names only.
 * - **Post** (`verifyPlanFor`) reads the plan, keeps the first one made at this head for every
 *   later run there, and hands it to `finishReview` for the summary. Nothing in the decision
 *   reads it. The scenarios, checked again, are kept with that plan for the head's verify runs:
 *   `scenarios` for a single app, and `scenariosByApp`, by app name, for the base's apps.
 *   The planner's spend is counted like any batch's: they come from the same planner call.
 *
 * `@lgtmoose verify-plan` (NIC-1284) posts the head's plan as a comment (`verifyPlanReply`): the
 * conversation Lambda posts a stored one itself, and queues a plan-only run only when none is
 * stored. That run reviews nothing and takes no replies or explains; it makes the plan, or says
 * why it made none (`verifyPlanNotMade`). `lgtmoose plan` reads the head's plan through the
 * dashboard API (`parseStoredPlan`). Both render it with the summary's renderer.
 */

/** The longest a planner run may take: it reads the PR's change and its tests. */
export const VERIFY_PLAN_TIMEOUT_MS = 5 * 60_000;

/**
 * What a run's manifest records about its verification plan: the planner batch prepare wrote, or
 * the head's plan it reused. That plan is model output, validated (`verifyPlanSchema`) when it was
 * read back, and is only ever rendered as escaped text.
 */
export interface VerifyPlanJob {
  /** Its planner batch in this run. Left out when the plan is reused. */
  index?: number;
  /** The plan an earlier run made at this head. */
  plan?: VerifyPlan;
}

const cachedSchema = z.object({
  version: z.literal(1),
  plan: verifyPlanSchema,
  /** The merge base it was made against (NIC-2369). Missing in ones kept before it was added. */
  mergeBase: z.string().optional(),
});

function parseStored(text: string | undefined): z.infer<typeof cachedSchema> | undefined {
  if (text === undefined) return undefined;
  try {
    return cachedSchema.safeParse(JSON.parse(text)).data;
  } catch {
    return undefined;
  }
}

/**
 * A head's plan from its stored text (`headKeys().verifyPlan`). One that doesn't validate counts
 * as none: it's model output.
 */
export function parseStoredPlan(text: string | undefined): VerifyPlan | undefined {
  return parseStored(text)?.plan;
}

/**
 * Whether a head's stored plan was made for another diff than the PR has now (NIC-2369), for a
 * reader outside a review run: `mergeBase` is the PR's now. A plan kept before its own was
 * recorded is taken as the PR's.
 */
export async function planOfOtherDiff(
  text: string | undefined,
  mergeBase: () => Promise<string | undefined> | undefined,
): Promise<boolean> {
  const made = parseStored(text)?.mergeBase;
  return made !== undefined && made !== (await mergeBase());
}

/** What `verify-plan` says on a repository that hasn't turned the plan on (NIC-1284). */
export const VERIFY_PLAN_OFF =
  "Verification plans are off for this repository. They're turned on with `verify_plan.enabled: true` in `.lgtmoose.yaml` on the base branch.";

/**
 * What a `verify-plan` run (NIC-1284) says when it makes no plan for the head, and `why`.
 */
export function verifyPlanNotMade(headSha: string, why: string): string {
  return `No verification plan was made for ${inline(headSha.slice(0, 7))}: ${why}.`;
}

/**
 * The comment for `verify-plan` (NIC-1284): the head's plan, rendered as the summary renders it
 * (escaped and capped, under a heading that says it's a plan, not a result), or why there's none.
 * The conversation Lambda posts it for a plan already stored for the head; a run posts it for
 * one it made.
 */
export function verifyPlanReply(
  headSha: string,
  plan: VerifyPlan | undefined,
  enabled: boolean,
  why = "the planner didn't return one this time. Asking again tries once more",
): string {
  if (!enabled) return VERIFY_PLAN_OFF;
  if (plan === undefined) return verifyPlanNotMade(headSha, why);
  return `Verification plan for ${inline(headSha.slice(0, 7))}.\n\n${renderVerifyPlan(plan)}`;
}

/**
 * Whether the base's `verify:` block asks the planner for scenarios: any block, for one app or,
 * with `verify.apps` (NIC-1873), for each app the pull request changes.
 */
function asksForScenarios(verify: VerifyRunsBlock | undefined): verify is VerifyRunsBlock {
  return verify !== undefined;
}

/** The base's apps, by name and globs, when its `verify:` block uses `verify.apps` (NIC-1873). */
function appsOf(verify: VerifyRunsBlock): { name: string; paths: string[] }[] | undefined {
  if (!usesVerifyApps(verify)) return undefined;
  return verify.apps.map((app) => ({ name: app.name, paths: [...app.paths] }));
}

/** Each app's sign-in names (NIC-1885), by app name: an app with none is left out. */
export type AppLoginNames = Readonly<Record<string, readonly string[]>>;

/**
 * What the planner's prompt asks for scenarios: none, one app's (with its sign-in names, when
 * there are any), or each listed app's, each with its own environment's sign-in names when it
 * has any (NIC-1885).
 */
function scenariosAsked(
  verify: VerifyRunsBlock | undefined,
  loginNames: readonly string[],
  appLoginNames: AppLoginNames,
) {
  if (!asksForScenarios(verify)) return {};
  const apps = appsOf(verify);
  if (apps !== undefined) {
    const named = apps.map((app) => {
      const names = Object.hasOwn(appLoginNames, app.name) ? appLoginNames[app.name] : undefined;
      return names === undefined || names.length === 0 ? app : { ...app, loginNames: names };
    });
    return { scenarios: true, apps: named };
  }
  return loginNames.length > 0 ? { scenarios: true, loginNames } : { scenarios: true };
}

/**
 * The planner's prompt for a pull request, with the conventions read at its base as the
 * reviewer reads them. The evals build it the same way.
 */
export async function verifyPlanPrompt(
  repo: Repo,
  prepared: {
    pr: Pick<PreparedReview["pr"], "title" | "body" | "baseSha" | "headSha">;
    mergeBase: string;
    files: readonly { path: string; status: string }[];
    config: Pick<PreparedReview["config"], "conventions" | "verify">;
  },
  tickets?: readonly PlannedTicket[],
  loginNames: readonly string[] = [],
  appLoginNames: AppLoginNames = {},
): Promise<string> {
  const conventions = await readConventionFilesAt(repo, prepared.pr.baseSha, {
    globs: prepared.config.conventions,
  });
  return buildVerifyPlanPrompt({
    prTitle: prepared.pr.title,
    prBody: prepared.pr.body,
    mergeBase: prepared.mergeBase,
    headSha: prepared.pr.headSha,
    files: prepared.files.map((file) => ({ path: file.path, status: file.status })),
    conventions: conventions.files,
    ...(tickets === undefined || tickets.length === 0 ? {} : { tickets }),
    // Read at the base, so a pull request can't ask for scenarios by editing its own config.
    ...scenariosAsked(prepared.config.verify, loginNames, appLoginNames),
  });
}

/**
 * The sign-in variables' names in a verify environment (NIC-1874), from Secrets Manager: the
 * environment's own secret's tags, read with DescribeSecret (`VerifyEnvStore.loginNames`), then
 * its secret variables' (NIC-1910), from their names (`VerifySecretStore.list`). Never
 * GetSecretValue: the plan path never holds a value. A setting is never a sign-in variable.
 * When the secret variables can't be listed, that's logged (the AWS error's name only) and the
 * environment's own secret's names are kept.
 */
export function secretsManagerLoginNames(
  client: VerifySecretsSender,
  region: string,
  log: (message: string, fields?: Record<string, unknown>) => void = () => undefined,
): (repo: string, environment: string) => Promise<string[]> {
  const environments = awsVerifyEnvStore(client, region);
  const secrets = awsVerifySecretStore(client, region);
  return async (repo, environment) => {
    const names = await environments.loginNames(repo, environment);
    let variables: string[] = [];
    try {
      variables = (await secrets.list(repo, environment)).map((secret) => secret.name);
    } catch (error) {
      const cause = error instanceof Error && error.cause instanceof Error ? error.cause : error;
      log("verification plan: the environment's secret variables couldn't be listed", {
        error: cause instanceof Error ? cause.name : "unknown error",
      });
    }
    return [...names, ...loginNamesOf(variables)];
  };
}

/**
 * Where prepare finds a verify environment's settings, in SSM Parameter Store, and its secret
 * variables' names, from Secrets Manager's names and tags (NIC-1910).
 */
export function awsVerifyVariableSources(
  secretsClient: VerifySecretsSender,
  ssmClient: VerifySettingsSender,
  region: string,
): VerifyVariableSources {
  const settings = awsVerifySettingStore(ssmClient, region);
  const secrets = awsVerifySecretStore(secretsClient, region);
  return {
    settings: async (repo, environment) =>
      (await settings.list(repo, environment)).map(({ name, value }) => ({ name, value })),
    secretNames: async (repo, environment) =>
      (await secrets.list(repo, environment)).map((secret) => secret.name),
  };
}

/**
 * The names the planner is given: the environment's sign-in variables that a scenario's `fill`
 * may type (`VERIFY_LOGIN_NAME`), once each, in order, or none when they can't be read. The plan
 * is advice: a failed read never fails the run.
 */
async function plannerLoginNames(
  deps: {
    log(message: string, fields?: Record<string, unknown>): void;
    verifyLoginNames?: (repo: string, environment: string) => Promise<readonly string[]>;
  },
  repo: string,
  environment: string,
): Promise<string[]> {
  if (deps.verifyLoginNames === undefined) return [];
  try {
    const names = await deps.verifyLoginNames(repo, environment);
    return [...new Set(names.filter((name) => VERIFY_LOGIN_NAME.test(name)))];
  } catch (error) {
    deps.log("verification plan: the environment's sign-in names couldn't be read", {
      error: error instanceof Error ? error.message : String(error),
    });
    return [];
  }
}

/**
 * Each app's sign-in names for a `verify.apps` block (NIC-1885), by app name, read as
 * `plannerLoginNames` reads one environment's: each environment once, however many apps share it.
 * A read that fails is logged, and its apps get none; the others keep theirs. An app with none is
 * left out.
 */
async function plannerAppLoginNames(
  deps: Parameters<typeof plannerLoginNames>[0],
  repo: string,
  apps: readonly { name: string; environment: string }[],
): Promise<Record<string, string[]>> {
  const environments = [...new Set(apps.map((app) => app.environment))];
  const read = new Map(
    await Promise.all(
      environments.map(
        async (environment) =>
          [environment, await plannerLoginNames(deps, repo, environment)] as const,
      ),
    ),
  );
  return Object.fromEntries(
    apps.flatMap((app) => {
      const names = read.get(app.environment) ?? [];
      return names.length === 0 ? [] : [[app.name, names] as const];
    }),
  );
}

/**
 * The run's verification plan: nothing when the repository didn't opt in, the head's plan when
 * an earlier run made one, else a planner batch (index and prompt), unless `answersOnly`: a run
 * that only answers replies reuses a plan and never makes one. The planner is asked for
 * scenarios only when `verifyRuns`, the deployment's policy, lists the repository (NIC-1356):
 * with verify runs off, or the repository not listed, the base's `verify:` block is ignored. With
 * scenarios, the planner is given the names of the block's environment's sign-in variables
 * (`verifyLoginNames`, NIC-1874), and the batch carries them for screening. With `verify.apps`,
 * it is given each app's own environment's names (NIC-1885), and the batch carries them by app.
 */
export async function prepareVerifyPlan(
  deps: {
    store: ArtifactStore;
    log(message: string, fields?: Record<string, unknown>): void;
    verifyLoginNames?: (repo: string, environment: string) => Promise<readonly string[]>;
  },
  repo: Repo,
  prepared: PreparedReview,
  options: {
    index: number;
    answersOnly: boolean;
    tickets?: readonly PlannedTicket[];
    verifyRuns?: VerifyRunsPolicy;
    diffChanged?: boolean;
  },
): Promise<{
  job?: VerifyPlanJob;
  batch?: {
    index: number;
    prompt: string;
    loginNames?: string[];
    appLoginNames?: Record<string, string[]>;
  };
}> {
  if (!prepared.config.verify_plan.enabled) return {};
  const { target, pr } = prepared;
  const key = headKeys(`${target.owner}/${target.repo}`, target.number, pr.headSha).verifyPlan;
  const cached = parseStored(await deps.store.getText(key));
  if (
    cached !== undefined &&
    madeForDiff(cached.mergeBase, prepared.mergeBase, options.diffChanged === true)
  ) {
    deps.log("verification plan reused", { scenarios: cached.plan.scenarios.length });
    return { job: { plan: cached.plan } };
  }
  if (options.answersOnly) return {};
  const runs = options.verifyRuns;
  const listed = runs !== undefined && verifyRunsAllowRepo(runs, `${target.owner}/${target.repo}`);
  const { conventions, verify } = prepared.config;
  const config = { conventions, ...(listed && verify !== undefined ? { verify } : {}) };
  // A single-app block's environment, or with `verify.apps` each app's (NIC-1885).
  const repoName = `${target.owner}/${target.repo}`;
  let loginNames: string[] = [];
  let appLoginNames: Record<string, string[]> = {};
  if (config.verify !== undefined && usesVerifyApps(config.verify)) {
    appLoginNames = await plannerAppLoginNames(deps, repoName, config.verify.apps);
  } else if (config.verify !== undefined) {
    loginNames = await plannerLoginNames(deps, repoName, config.verify.environment);
  }
  const prompt = await verifyPlanPrompt(
    repo,
    { ...prepared, config },
    options.tickets,
    loginNames,
    appLoginNames,
  );
  return {
    job: { index: options.index },
    batch: {
      index: options.index,
      prompt,
      ...(loginNames.length === 0 ? {} : { loginNames }),
      ...(Object.keys(appLoginNames).length === 0 ? {} : { appLoginNames }),
    },
  };
}

/**
 * A plan batch's plan, and the scenarios for verify runs written with it, from its output
 * object: undefined when there's no output, it failed, or it doesn't validate. The sandbox ran a
 * model on PR content, so it's checked like any model output, the scenarios against the
 * scenario schema.
 */
async function readPlan(
  store: ArtifactStore,
  runId: string,
  index: number,
): Promise<
  | { plan: VerifyPlan; scenarios?: PlannedScenarios; scenariosByApp?: PlannedScenariosByApp }
  | undefined
> {
  const text = await store.getText(runKeys(runId).batchOutput(index));
  if (text === undefined) return undefined;
  try {
    const parsed = batchOutputSchema.safeParse(JSON.parse(text));
    if (!parsed.success || parsed.data.index !== index) return undefined;
    const { plan, scenarios, scenariosByApp } = parsed.data;
    if (plan === undefined) return undefined;
    return {
      plan,
      ...(scenarios === undefined ? {} : { scenarios }),
      ...(scenariosByApp === undefined ? {} : { scenariosByApp }),
    };
  } catch {
    return undefined;
  }
}

/**
 * The run's verification plan for the summary: the head's, so every run at one head shows the
 * same plan. A plan this run made is kept for later runs at this head, unless another run kept
 * one first: then that one is shown. A plan prepare didn't reuse, for another diff, is replaced
 * (NIC-2369). Scenarios for verify runs (NIC-1322) are kept with the plan
 * they were written from, and only on a repository whose base has a `verify:` block: for a single
 * app as `scenarios`, and with `verify.apps` (NIC-1873) as `scenariosByApp`, only for the base's
 * apps. The stored version stays 1: a plan stored before either reads as it did.
 */
export async function verifyPlanFor(
  store: ArtifactStore,
  runId: string,
  prepared: PreparedReview,
  job: VerifyPlanJob,
): Promise<VerifyPlan | undefined> {
  if (job.plan !== undefined) return job.plan;
  if (job.index === undefined) return undefined;
  const { target, pr } = prepared;
  const key = headKeys(`${target.owner}/${target.repo}`, target.number, pr.headSha).verifyPlan;
  const { mergeBase } = prepared;
  const planOf = (text: string | undefined) => {
    const stored = parseStored(text);
    return stored?.mergeBase === mergeBase ? stored.plan : undefined;
  };
  const before = await store.getTagged(key);
  const kept = planOf(before?.text);
  if (kept !== undefined) return kept;
  const made = await readPlan(store, runId, job.index);
  if (made === undefined) return undefined;
  const { plan } = made;
  try {
    const scenarios = keptScenarios(prepared.config.verify, made);
    const body = JSON.stringify({ version: 1, mergeBase, plan, ...scenarios });
    const written =
      before === undefined
        ? await store.createText(key, body)
        : await store.replaceText(key, body, before.etag);
    if (written !== undefined) return plan;
  } catch {
    // A write racing another run's (a conflict, say), or one that failed: if a plan is kept
    // now, it's the head's. If none is, the next run at this head makes another.
  }
  try {
    return planOf(await store.getText(key)) ?? plan;
  } catch {
    // Advice never fails a post: this run's plan.
    return plan;
  }
}

/**
 * The scenarios kept with a head's plan, by the base's `verify:` block: none without one, the
 * planner's `scenarios` for a single app, and for `verify.apps` (NIC-1873) its `scenariosByApp`
 * for the base's apps only.
 */
function keptScenarios(
  verify: VerifyRunsBlock | undefined,
  made: { scenarios?: PlannedScenarios; scenariosByApp?: PlannedScenariosByApp },
): { scenarios?: PlannedScenarios; scenariosByApp?: PlannedScenariosByApp } {
  if (!asksForScenarios(verify)) return {};
  const apps = appsOf(verify);
  if (apps === undefined) return made.scenarios === undefined ? {} : { scenarios: made.scenarios };
  const written = made.scenariosByApp ?? {};
  const kept = Object.fromEntries(
    apps.flatMap((app) => {
      const screened = Object.hasOwn(written, app.name) ? written[app.name] : undefined;
      return screened === undefined ? [] : [[app.name, screened] as const];
    }),
  );
  return Object.keys(kept).length === 0 ? {} : { scenariosByApp: kept };
}
