import {
  ConfigError,
  unapprovedVerifyHosts,
  verifyRunSetup,
  verifyRunsAllowBranch,
  verifyRunsAllowRepo,
  type VerifyRunSetup,
  type VerifyRunsBlock,
  type VerifyRunsPolicy,
} from "@lgtmoose/config";
import { inline } from "@lgtmoose/summary";
import type { PullInfo } from "./conversation.js";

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
 * 8. the deployment approves every host the block needs (`verify.hosts`).
 *
 * The block is read from the base branch only, never the PR's head: a pull request can't turn
 * verify runs on, or change how its own run works, by editing `.lgtmoose.yaml`.
 *
 * Until the runner is deployed (NIC-1321), an accepted request is recorded as a run that's
 * `blocked` with the reason `VERIFY_RUNNER_NOT_DEPLOYED`, and nothing runs.
 */

/** The reason an accepted request's run is blocked until the runner exists. */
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
  /** The comment's ID, or `review-<id>`: a redelivery records nothing new. */
  requestKey: string;
  environment: string;
  setup: VerifyRunSetup;
  blocking: boolean;
  status: "blocked";
  reason: string;
}

export interface VerifyRunRequest {
  /** The deployment's policy; undefined when verify runs are off. */
  policy: VerifyRunsPolicy | undefined;
  repo: string;
  prNumber: number;
  /** Who commented. */
  requester: string;
  requestKey: string;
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
  /** The paths the pull request changes, to say when it edits `.lgtmoose.yaml`. */
  files?: () => Promise<readonly string[]>;
  /** Records an accepted run. Optional: without it, the request can't be accepted. */
  record?: (run: VerifyRunRecord) => Promise<void>;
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
      "Verify runs aren't turned on for this repository: the deployment's config doesn't list it, so nothing was run.",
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
  const cantRead = (error?: unknown): VerifyRunOutcome => {
    request.log("verify: the base branch's verify block couldn't be read", {
      repo,
      prNumber: request.prNumber,
      ...(error === undefined
        ? {}
        : { error: error instanceof Error ? error.message : JSON.stringify(error) }),
    });
    return refuse(
      "The `verify:` block on the base branch couldn't be read, so nothing was run. Try again later.",
    );
  };
  if (baseRef === undefined || request.branchTip === undefined || request.blockAt === undefined) {
    return cantRead();
  }
  const base = inline(baseRef);
  let configSha: string;
  let block: VerifyRunsBlock | undefined;
  try {
    // The tip of the base branch, as a branch: never the PR's head, whatever it changes.
    configSha = await request.branchTip(baseRef);
    block = await request.blockAt(configSha);
  } catch (error) {
    if (error instanceof ConfigError) {
      const keys = [...new Set(error.issues.map((issue) => issue.path || "verify"))]
        .slice(0, 5)
        // Key paths from the schema, never values from the file.
        .map((path) => `\`${path}\``)
        .join(", ");
      return refuse(
        `The \`verify:\` block on base branch ${base} is invalid (${keys}), so nothing was run.`,
      );
    }
    return cantRead(error);
  }
  const editsConfig = await changesRepoConfig(request);
  if (block === undefined) {
    return refuse(
      `Base branch ${base} has no \`verify:\` block in \`.lgtmoose.yaml\`, so nothing was run.` +
        (editsConfig
          ? " This pull request changes `.lgtmoose.yaml`, but a `verify:` block counts only once it's on the base branch."
          : ""),
    );
  }
  if (!verifyRunsAllowBranch(block, baseRef)) {
    return refuse(
      `Base branch ${base} isn't in \`verify.branches\` on that branch, so nothing was run.`,
    );
  }
  const unapproved = unapprovedVerifyHosts(block, policy);
  if (unapproved.length > 0) {
    return refuse(
      `\`verify.hosts\` lists hosts the deployment hasn't approved (${unapproved
        .map((host) => `\`${host}\``)
        .join(", ")}), so nothing was run.`,
    );
  }
  if (request.record === undefined) return cantRead();
  await request.record({
    repo: repo.toLowerCase(),
    prNumber: request.prNumber,
    headSha: pull.headSha,
    baseRef,
    configSha,
    requestedBy: request.requester,
    requestKey: request.requestKey,
    environment: block.environment,
    setup: verifyRunSetup(block),
    blocking: block.blocking,
    status: "blocked",
    reason: VERIFY_RUNNER_NOT_DEPLOYED,
  });
  return {
    ok: true,
    reply:
      `Verify run recorded for ${pull.headSha.slice(0, 7)} with environment \`${block.environment}\`, ` +
      `but it's blocked: ${VERIFY_RUNNER_NOT_DEPLOYED}. Nothing was run.` +
      (editsConfig
        ? ` It uses the \`verify:\` block on base branch ${base}, not this pull request's changes to \`.lgtmoose.yaml\`.`
        : ""),
  };
}

/** Whether the pull request changes `.lgtmoose.yaml`. False when the files can't be read. */
async function changesRepoConfig(request: VerifyRunRequest): Promise<boolean> {
  if (request.files === undefined) return false;
  try {
    return (await request.files()).includes(".lgtmoose.yaml");
  } catch (error) {
    request.log("verify: the pull request's files couldn't be read", {
      repo: request.repo,
      prNumber: request.prNumber,
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}
