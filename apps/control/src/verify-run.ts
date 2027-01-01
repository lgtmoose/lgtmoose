import {
  ConfigError,
  unapprovedVerifyHosts,
  usesVerifyApps,
  VERIFY_GITHUB_HOST_ISSUE,
  verifyApps,
  verifyRunSetup,
  verifyRunsAllowBranch,
  verifyRunsAllowRepo,
  type VerifyApp,
  type VerifyRunSetup,
  type VerifyRunsBlock,
  type VerifyRunsPolicy,
} from "@lgtmoose/config";
import { globMatcher } from "@lgtmoose/planner";
import { codeText, midLine } from "@lgtmoose/summary";
import type { PullInfo } from "./conversation.js";
import { NotAFile } from "./repo-config.js";

/**
 * `@lgtmoose verify` (NIC-1319): asks for a verify run, which starts the pull request's own app
 * in an isolated runner with a named environment and tests it. Not the verifier role, and not
 * `verify-plan`, which only posts a plan and runs nothing.
 *
 * A request is accepted only when all of these hold, checked in this order, and otherwise the
 * reply says which didn't:
 * 1. the deployment turned verify runs on (`verify.enabled` in lgtmoose.config.ts);
 * 2. the pull request is open;
 * 3. the deployment lists the repository (`verify.repos`);
 * 4. the pull request comes from this repository, not a fork;
 * 5. the commenter has write access;
 * 6. the tip of the PR's base branch has a valid `verify:` block in `.lgtmoose.yaml`;
 * 7. that block lists the base branch (`verify.branches`);
 * 8. the tip of the repository's default branch has a valid `verify:` block that lists the base
 *    branch too (the same block when the base is the default branch);
 * 9. with `verify.apps` (NIC-1873), the apps to run are known (`appsToRun`): the one
 *    `verify <app>` names, which must be one of the block's, or else each app whose `paths` match
 *    a file the pull request changes. `verify <app>` on a single-app block is refused;
 * 10. the deployment approves every host each app to run needs (`verify.hosts`);
 * 11. each app's `image` names one of the deployment's base images (`verify.images`).
 *
 * The blocks are read from branch tips only, never the PR's head: a pull request can't turn
 * verify runs on, or change how its own run works, by editing `.lgtmoose.yaml`. The run's setup
 * (image, start, ready, environment, hosts) comes from the base branch's block, because it says
 * how the code on that branch starts. Which branches may run at all comes from the default
 * branch too: anyone with write access can push a branch with a `verify:` block listing itself,
 * but a change to the default branch is the one that branch protection and review cover.
 *
 * An accepted request is recorded as `queued` and its verify workflow started (NIC-1357; see
 * verify-run-task.ts): one run for each app to run, every one recorded before any starts, each
 * with its app's setup and blocking, under the same request key. Where there's no workflow to
 * start (docker compose), each is recorded as `blocked` with the reason
 * `VERIFY_RUNNER_NOT_DEPLOYED`, and nothing runs.
 */

/** The reason an accepted request's run is blocked where no runner can be started. */
export const VERIFY_RUNNER_NOT_DEPLOYED = "runner not deployed";

/** What `verify` says with verify runs off: the deployment's default. */
export const VERIFY_RUNS_OFF =
  "Verify runs aren't turned on for this deployment, so nothing was run.";

/** A verify run as it's recorded. Never the environment's values: only its name. */
export interface VerifyRunRecord {
  repo: string;
  prNumber: number;
  headSha: string;
  baseRef: string;
  /** The base branch's commit the block was read at. */
  configSha: string;
  requestedBy: string;
  /**
   * The comment's ID, or `review-<id>`: a redelivery records nothing new. `auto-<head SHA>` for a
   * run nobody asked for (`automaticRequestKey`, NIC-1987), so a head gets one for each app.
   */
  requestKey: string;
  environment: string;
  /**
   * The app in `verify.apps` the run is for (NIC-1873): one request records a run per app. ""
   * for a single-app `verify:` block.
   */
  app: string;
  setup: VerifyRunSetup;
  blocking: boolean;
  status: "queued" | "blocked";
  reason?: string;
}

export interface VerifyRunRequest {
  /** The deployment's policy; undefined when verify runs are off. */
  policy: VerifyRunsPolicy | undefined;
  repo: string;
  prNumber: number;
  /** Who commented; the pull request's author for a run nobody asked for (NIC-1987). */
  requester: string;
  requestKey: string;
  /** The app `verify <app>` names (NIC-1873); undefined for a bare `verify`. */
  app?: string;
  pull: () => Promise<PullInfo>;
  /** Whether the commenter has write access (the conversation handler's permission check). */
  hasWrite: () => Promise<boolean>;
  /** The commit a branch points at now. Optional: without it, the block can't be read. */
  branchTip?: (branch: string) => Promise<string>;
  /**
   * The `verify:` block in `.lgtmoose.yaml` at a commit, undefined when there's none. Throws a
   * `ConfigError` when it's invalid. Optional: without it, the block can't be read.
   */
  blockAt?: (sha: string) => Promise<VerifyRunsBlock | undefined>;
  /**
   * The files the pull request changes, to say when it edits `.lgtmoose.yaml` and, with
   * `verify.apps`, which apps it changes: each one's paths, a rename's path before included, and
   * how many files GitHub listed (it lists `PULL_FILES_LISTED_MAX` at most).
   */
  files?: () => Promise<{ paths: readonly string[]; listed: number }>;
  /**
   * Records an accepted run and returns its ID: the one already recorded for this request, on a
   * redelivery. Optional: without it, the request can't be accepted.
   */
  record?: (run: VerifyRunRecord) => Promise<string>;
  /**
   * Starts the run's verify workflow (NIC-1357). Starting one that's already started does
   * nothing. Optional: without it, the run is recorded `blocked`, as the runner can't start.
   */
  start?: (verifyRunId: string) => Promise<void>;
  /**
   * The apps that already have a run at a head, which then get none (NIC-1987). Only a run nobody
   * asked for passes it: a person's `verify` always runs.
   */
  alreadyRun?: (headSha: string) => Promise<ReadonlySet<string>>;
  log(message: string, fields?: Record<string, unknown>): void;
}

export interface VerifyRunOutcome {
  ok: boolean;
  reply: string;
}

const refuse = (reply: string): VerifyRunOutcome => ({ ok: false, reply });

/** Whether the pull request's head is in another repository (a fork), or its fork is gone. */
function fromFork(pull: PullInfo, repo: string): boolean {
  if (pull.headRepo === undefined) return true;
  return pull.headRepo === null || pull.headRepo.toLowerCase() !== repo.toLowerCase();
}

export async function verifyRunCommand(request: VerifyRunRequest): Promise<VerifyRunOutcome> {
  const { policy, repo } = request;
  if (policy === undefined) return refuse(VERIFY_RUNS_OFF);
  const pull = await request.pull();
  if (!pull.open) return refuse("This pull request is closed, so it gets no verify run.");
  if (!verifyRunsAllowRepo(policy, repo)) {
    return refuse(
      "Verify runs aren't turned on for this repository: the deployment's config doesn't list it, so nothing was run. If it was renamed or moved, `verify.repos` needs its new name.",
    );
  }
  if (fromFork(pull, repo)) {
    return refuse(
      "Verify runs never run a pull request from a fork: its code would run with this repository's environment. Nothing was run.",
    );
  }
  if (!(await request.hasWrite())) {
    return refuse("`verify` needs write access to this repository. Nothing was run.");
  }
  const baseRef = pull.baseRef;
  // Each way a request can't be decided says which part was missing, in the reply and the log.
  const unavailable = (log: string, reply: string, error?: unknown): VerifyRunOutcome => {
    const fields: Record<string, unknown> = { repo, prNumber: request.prNumber };
    if (error !== undefined) fields.error = errorText(error);
    request.log(`verify: ${log}`, fields);
    return refuse(reply);
  };
  const cantRead = (error?: unknown, note = ""): VerifyRunOutcome =>
    unavailable(
      "the base branch's verify block couldn't be read",
      `The \`verify:\` block on the base branch couldn't be read, so nothing was run. Try again later.${note}`,
      error,
    );
  // Asking again gives the same answer, so the reply says what's wrong, not to try again.
  const notAFile = (where: string, error: NotAFile, note: string): VerifyRunOutcome =>
    unavailable(
      "`.lgtmoose.yaml` isn't a file GitHub returns as text",
      `\`.lgtmoose.yaml\` on ${where} isn't a file LGTMoose can read: it's a directory, a submodule, a symlink out of the repository, or over 1 MB. Nothing was run.${note}`,
      error,
    );
  const { branchTip, blockAt } = request;
  if (baseRef === undefined || branchTip === undefined || blockAt === undefined) {
    return cantRead();
  }
  const base = midLine(baseRef);
  const files = await changedFiles(request);
  const editsConfig = changesRepoConfig(files);
  // Every refusal from here on, the block read or not, says the PR's own `.lgtmoose.yaml` doesn't count.
  const changes = editsConfig === "maybe" ? MAYBE_CHANGES : "This pull request changes";
  const editsNote =
    editsConfig === "no"
      ? ""
      : ` ${changes} \`.lgtmoose.yaml\`, but only the \`verify:\` block on base branch ${base} counts.`;
  let configSha: string;
  let block: VerifyRunsBlock | undefined;
  try {
    // The tip of the base branch, as a branch: never the PR's head, whatever it changes.
    configSha = await branchTip(baseRef);
    block = await blockAt(configSha);
  } catch (error) {
    if (error instanceof NotAFile) return notAFile(`base branch ${base}`, error, editsNote);
    if (error instanceof ConfigError) {
      return refuse(invalidReply(error, `base branch ${base}`) + editsNote);
    }
    return cantRead(error, editsNote);
  }
  if (block === undefined) {
    return refuse(
      `Base branch ${base} has no \`verify:\` block in \`.lgtmoose.yaml\`, so nothing was run.` +
        (editsConfig === "no"
          ? ""
          : ` ${changes} \`.lgtmoose.yaml\`, but a \`verify:\` block counts only once it's on the base branch.`),
    );
  }
  if (!verifyRunsAllowBranch(block, baseRef)) {
    return refuse(
      `Base branch ${base} isn't in \`verify.branches\` on that branch, so nothing was run.${editsNote}`,
    );
  }
  const defaultBranch = pull.defaultBranch;
  if (defaultBranch === undefined) {
    return unavailable(
      "the repository's default branch is unknown",
      `The repository's default branch couldn't be read, so nothing was run. Try again later.${editsNote}`,
    );
  }
  if (defaultBranch !== baseRef) {
    const where = `default branch ${midLine(defaultBranch)}`;
    let allowed: Awaited<ReturnType<typeof defaultBranchAllows>>;
    try {
      allowed = await defaultBranchAllows(branchTip, blockAt, defaultBranch, baseRef);
    } catch (error) {
      if (error instanceof NotAFile) return notAFile(where, error, editsNote);
      return unavailable(
        "the default branch's verify block couldn't be read",
        `The \`verify:\` block on ${where} couldn't be read, so nothing was run. Try again later.${editsNote}`,
        error,
      );
    }
    if (allowed !== "listed") {
      return refuse(
        (allowed === "invalid"
          ? `The \`verify:\` block on ${where} is missing or invalid, and it must list base branch ${base} in \`verify.branches\`, so nothing was run.`
          : `Base branch ${base} isn't in \`verify.branches\` on ${where}, so nothing was run. A branch can run only once the default branch lists it.`) +
          editsNote,
      );
    }
  }
  const chosen = appsToRun(block, request.app, files, base);
  if ("refused" in chosen) return refuse(chosen.refused + editsNote);
  const ran = await request.alreadyRun?.(pull.headSha);
  const apps = chosen.apps.filter((app) => ran?.has(app.name) !== true);
  if (apps.length === 0) return refuse("Each app already has a verify run at this commit.");
  for (const app of apps) {
    // For a single-app block, as before `verify.apps`; else the reply names the app.
    const of = app.name === "" ? "" : ` for app \`${app.name}\``;
    const unapproved = unapprovedVerifyHosts(app, policy);
    if (unapproved.length > 0) {
      return refuse(
        `\`verify.hosts\`${of} on base branch ${base} lists hosts the deployment hasn't approved (${unapproved
          .map((host) => `\`${host}\``)
          .join(", ")}), so nothing was run.${editsNote}`,
      );
    }
    if (!policy.images.includes(app.image)) {
      return refuse(
        `\`verify.image\`${of} on base branch ${base} names a base image the deployment doesn't list in \`verify.images\` (\`${app.image}\`), so nothing was run.${editsNote}`,
      );
    }
  }
  const { record } = request;
  if (record === undefined) {
    return unavailable(
      "there's no store to record the run in",
      `This deployment can't record verify runs here, so nothing was run.${editsNote}`,
    );
  }
  const { start } = request;
  // Every app's run is recorded before any starts, all under the comment's request key: a
  // redelivery finds each one (the key includes the app) and starts any not started yet.
  const ids: string[] = [];
  for (const app of apps) {
    ids.push(
      await record({
        // As GitHub gave it: the store lowercases it, as it does every repository it keys on.
        repo,
        prNumber: request.prNumber,
        headSha: pull.headSha,
        baseRef,
        configSha,
        requestedBy: request.requester,
        requestKey: request.requestKey,
        environment: app.environment,
        app: app.name,
        setup: verifyRunSetup(app),
        blocking: app.blocking,
        ...(start === undefined
          ? { status: "blocked", reason: VERIFY_RUNNER_NOT_DEPLOYED }
          : { status: "queued" }),
      }),
    );
  }
  const head = pull.headSha.slice(0, 7);
  const note = usesNote(editsConfig, base);
  if (start !== undefined) {
    // A failure throws, so the comment is handled again: the records are found, and the starts
    // are tried again. Starting one that's already started does nothing.
    for (const id of ids) await start(id);
    const [only] = apps;
    if (only !== undefined && only.name === "") {
      return {
        ok: true,
        reply:
          `Verify run started for ${head} with environment \`${only.environment}\`. ` +
          "A comment here gives the result when it ends." +
          note,
      };
    }
    return {
      ok: true,
      reply:
        `${apps.length === 1 ? "Verify run" : "Verify runs"} started for ${head}: ${appList(apps)}. ` +
        (apps.length === 1
          ? "A comment here gives the result when it ends."
          : "A comment here gives each result when its run ends.") +
        note,
    };
  }
  const [only] = apps;
  if (only !== undefined && only.name === "") {
    return {
      ok: true,
      reply:
        `Verify run recorded for ${head} with environment \`${only.environment}\`, ` +
        `but it's blocked: ${VERIFY_RUNNER_NOT_DEPLOYED}. Nothing was run.` +
        note,
    };
  }
  return {
    ok: true,
    reply:
      `${apps.length === 1 ? "Verify run" : "Verify runs"} recorded for ${head}: ${appList(apps)}, ` +
      `but ${apps.length === 1 ? "it's" : "they're"} blocked: ${VERIFY_RUNNER_NOT_DEPLOYED}. Nothing was run.` +
      note,
  };
}

/**
 * Each app by name with its environment, for a reply: "`web` with environment `staging`". Both
 * are lowercase words, as the config allows them, so they're safe in a code span.
 */
function appList(apps: readonly VerifyApp[]): string {
  return apps.map((app) => `\`${app.name}\` with environment \`${app.environment}\``).join(", ");
}

/** The block's app names, as code spans, for a reply: the config allows only lowercase words. */
function appNames(apps: readonly VerifyApp[]): string {
  return apps.map((app) => `\`${app.name}\``).join(", ");
}

/**
 * Which of the base branch's apps a request runs (NIC-1873), or why it runs none. A single-app
 * block runs its one app (""), as before `verify.apps`, and takes no app name. With `verify.apps`,
 * `verify <app>` runs that app, whether or not the pull request changes its files; a bare `verify`
 * runs each app with a `paths` glob that matches a file the pull request changes (a rename's path
 * before included), in the block's order. When GitHub's file list stopped at its limit, or
 * couldn't be read, it runs none and asks for the app by name.
 */
function appsToRun(
  block: VerifyRunsBlock,
  name: string | undefined,
  files: ChangedFiles,
  base: string,
): { apps: VerifyApp[] } | { refused: string } {
  const apps = verifyApps(block);
  if (!usesVerifyApps(block)) {
    if (name === undefined) return { apps };
    return {
      refused: `The \`verify:\` block on base branch ${base} describes one app, not \`verify.apps\`, so \`verify ${name}\` names no app. Comment \`verify\` alone to run it. Nothing was run.`,
    };
  }
  if (name !== undefined) {
    const named = apps.find((app) => app.name === name);
    if (named !== undefined) return { apps: [named] };
    return {
      refused: `\`${name}\` isn't one of the apps in \`verify.apps\` on base branch ${base}: they're ${appNames(apps)}. Nothing was run.`,
    };
  }
  const nameOne = `Comment \`verify <app>\` to run one of ${appNames(apps)}.`;
  if (files === undefined) {
    return {
      refused: `The pull request's changed files couldn't be read, so LGTMoose can't tell which apps in \`verify.apps\` it changes. Nothing was run. ${nameOne}`,
    };
  }
  if (files.listed >= PULL_FILES_LISTED_MAX) {
    return {
      refused: `This pull request changes more than ${PULL_FILES_LISTED_MAX.toLocaleString("en-US")} files, more than GitHub lists, so LGTMoose can't tell which apps in \`verify.apps\` it changes. Nothing was run. ${nameOne}`,
    };
  }
  const touched = apps.filter((app) => {
    const matches = globMatcher(app.paths);
    return files.paths.some((path) => matches(path) !== undefined);
  });
  if (touched.length > 0) return { apps: touched };
  return {
    refused: `This pull request changes no file in the \`paths\` of any app in \`verify.apps\` on base branch ${base}, so nothing was run. ${nameOne}`,
  };
}

/**
 * Whether the `verify:` block at the default branch's tip lists the base branch: "listed", "not
 * listed", or "invalid" when there's no valid block. Throws when it couldn't be read.
 */
async function defaultBranchAllows(
  branchTip: (branch: string) => Promise<string>,
  blockAt: (sha: string) => Promise<VerifyRunsBlock | undefined>,
  defaultBranch: string,
  baseRef: string,
): Promise<"listed" | "not listed" | "invalid"> {
  try {
    const block = await blockAt(await branchTip(defaultBranch));
    if (block === undefined) return "invalid";
    return verifyRunsAllowBranch(block, baseRef) ? "listed" : "not listed";
  } catch (error) {
    if (error instanceof ConfigError) return "invalid";
    throw error;
  }
}

/** Longest a key path from the file may be in a reply. */
const KEY_PATH_MAX = 100;

/** The most bad keys an invalid block's reply names; it counts the rest. */
const INVALID_KEYS_SHOWN = 5;

/**
 * The reply for an invalid `verify:` block: its bad keys as code, an issue on the block itself
 * with zod's message, or that the file isn't YAML at all (with its line). A GitHub host in
 * `verify.hosts` also says why. Never a value from the file: key paths and the schema's messages only.
 */
function invalidReply(error: ConfigError, where: string): string {
  const yaml = error.issues.find(
    (issue) => issue.path === "" && issue.message.startsWith("not valid YAML"),
  );
  if (yaml !== undefined) {
    const line = /\(line (\d+)\)/.exec(yaml.message)?.[1];
    return `\`.lgtmoose.yaml\` on ${where} isn't valid YAML${line === undefined ? "" : ` (line ${line})`}, so nothing was run.`;
  }
  const all = [
    ...new Set(
      error.issues.map((issue) => {
        // Bidi, zero-width and control characters out, so a key can't read as another.
        const path = codeText(issue.path || "verify", KEY_PATH_MAX);
        if (path === "verify") return `\`verify\`: ${issue.message}`;
        // The schema's own reason, never the host: a GitHub host is refused for good.
        return issue.message === VERIFY_GITHUB_HOST_ISSUE
          ? `\`${path}\`: GitHub's hosts can't be listed`
          : `\`${path}\``;
      }),
    ),
  ];
  // The first few, and how many more, so a long list doesn't read as all of them.
  const parts = all.slice(0, INVALID_KEYS_SHOWN);
  if (all.length > parts.length) parts.push(`and ${all.length - parts.length} more`);
  return `The \`verify:\` block on ${where} is invalid (${parts.join(", ")}), so nothing was run.`;
}

/** On an accepted run, which `verify:` block it uses when the pull request (maybe) changes one. */
function usesNote(editsConfig: "yes" | "no" | "maybe", base: string): string {
  if (editsConfig === "no") return "";
  const changes =
    editsConfig === "yes"
      ? "this pull request's changes to `.lgtmoose.yaml`"
      : "any change this pull request makes to `.lgtmoose.yaml` (it changes more files than GitHub lists)";
  return ` It uses the \`verify:\` block on base branch ${base}, not ${changes}.`;
}

/** An error for the log: its message, or `String()` of anything else (never JSON, which can throw). */
function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The most files GitHub lists for a pull request (`/pulls/{n}/files`). */
export const PULL_FILES_LISTED_MAX = 3000;

/** The note's start when the file list was cut off, so a change can't be ruled out. */
const MAYBE_CHANGES = `This pull request changes more than ${PULL_FILES_LISTED_MAX.toLocaleString("en-US")} files, more than GitHub lists, so it may change`;

/** The pull request's changed files (`VerifyRunRequest.files`); undefined when they can't be read. */
type ChangedFiles = { paths: readonly string[]; listed: number } | undefined;

/** The pull request's changed files, read once; undefined, and logged, when they can't be. */
async function changedFiles(request: VerifyRunRequest): Promise<ChangedFiles> {
  if (request.files === undefined) return undefined;
  try {
    return await request.files();
  } catch (error) {
    request.log("verify: the pull request's files couldn't be read", {
      repo: request.repo,
      prNumber: request.prNumber,
      error: errorText(error),
    });
    return undefined;
  }
}

/**
 * Whether the pull request changes `.lgtmoose.yaml`: "maybe" when GitHub's list stopped at its
 * limit without it. "no" when the files can't be read.
 */
function changesRepoConfig(files: ChangedFiles): "yes" | "no" | "maybe" {
  if (files === undefined) return "no";
  if (files.paths.includes(".lgtmoose.yaml")) return "yes";
  return files.listed >= PULL_FILES_LISTED_MAX ? "maybe" : "no";
}
