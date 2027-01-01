import { ConfigError, verifyRunsAfterReview, type VerifyRunsBlock } from "@lgtmoose/config";
import { isBotUser } from "@lgtmoose/core";
import type { PullTarget } from "@lgtmoose/pipeline";
import { GitHubError } from "@lgtmoose/poster";
import { z } from "zod";
import type { PullInfo } from "./conversation.js";
import type { BranchActivity } from "./github-access.js";
import type { ControlDeps } from "./ports.js";
import type { Permission } from "./thread-policy.js";
import { verifyRunCommand, type VerifyRunRequest } from "./verify-run.js";

/**
 * Verify runs that nobody asks for (NIC-1987): one after a clean review, when the repository's
 * `verify.trigger` is `after_review` and the deployment sets `verify.allowAfterReview`.
 *
 * 1. Post, once its review is out and its step reported, queues a job that names the review run
 *    (`queueVerifyAfterReview`). Only post makes one: no webhook, comment or label does.
 * 2. The dispatcher forwards it to the conversation Lambda, which reads that run from the database
 *    (`handleVerifyAfterReview`), checks the head and records the run (`requestAutomaticRun`).
 * 3. The verify workflow's prepare step checks the head again (`automaticRunRefusalAt`).
 *
 * An automatic run puts code that perhaps no person has read beside the app's test credentials. So
 * it's held to more than `@lgtmoose verify` is, both when it's recorded and again when prepare
 * starts (`automaticRunRefusal`), and whatever can't be read means no run.
 *
 * The pusher check is of the latest push only: it stops a head that a bot or a workflow pushed last
 * as itself, not a bot's earlier commits once a person pushes on top, or a branch a person creates
 * from them. A coding agent that pushes with a person's credentials is that person to GitHub, and
 * passes.
 */

const AUTOMATIC = "auto-";

/**
 * An automatic run's request key. `verify_runs` is unique by pull request, request key and app, so
 * a head gets one automatic run per app. A command's key is its comment's ID or `review-<id>`.
 */
export const automaticRequestKey = (headSha: string): string => `${AUTOMATIC}${headSha}`;

export const isAutomaticRun = (run: { requestKey: string }): boolean =>
  run.requestKey.startsWith(AUTOMATIC);

/**
 * Whether an account is a person's: undefined when GitHub gave no type, which counts as not one.
 * Only `User` is, and not with a known automation's login.
 */
export function personType(
  login: string,
  accountType: string | undefined,
): "bot" | "human" | undefined {
  if (isBotUser({ login, ...(accountType === undefined ? {} : { type: accountType }) })) {
    return "bot";
  }
  if (accountType === undefined) return undefined;
  return accountType === "User" ? "human" : "bot";
}

/** What the checks read of a pull request. Anything left out refuses the run. */
export interface AutomaticPull {
  open: boolean;
  draft?: boolean | undefined;
  /** Whether the head's repository is known to be the base's own. */
  sameRepository: boolean;
  headSha: string;
  headRef: string;
  author: string;
  /** From `personType`: undefined when GitHub doesn't say. */
  authorType?: "bot" | "human" | undefined;
}

/** Why an automatic run doesn't start: a code for the log and the run's recorded reason. */
export type AutomaticRefusal =
  | "pull_unread"
  | "closed"
  | "draft"
  | "not_same_repository"
  | "head_moved"
  | "author_not_a_person"
  | "author_without_write_access"
  /** The branch's activity couldn't be read. */
  | "pusher_unread"
  /** The branch has no activity, or its newest entry is another branch's. */
  | "pusher_no_entry"
  /** The newest entry left the branch at another commit: a later push, or activity that lags. */
  | "pusher_other_commit"
  /** The newest entry is a merge, say, not a push. */
  | "pusher_not_a_push"
  /** GitHub names nobody. */
  | "pusher_unknown"
  | "pusher_not_a_person"
  | "pusher_without_write_access";

/** Activity that is a push. A branch pushed once has only its `branch_creation`. */
const PUSHES: ReadonlySet<string> = new Set(["push", "force_push", "branch_creation"]);

const CAN_WRITE: ReadonlySet<Permission> = new Set<Permission>(["write", "maintain", "admin"]);

export interface AutomaticFacts {
  /** The commit the run is for. */
  headSha: string;
  pull: () => Promise<AutomaticPull>;
  /** A login's permission now; `none` when it can't be read. */
  permission: (login: string) => Promise<Permission>;
  /** The newest activity on a branch of the pull request's repository. */
  latestActivity: (branch: string) => Promise<BranchActivity | undefined>;
  log(message: string, fields?: Record<string, unknown>): void;
}

/** A failed read for the log: GitHub's status and message, or that its answer wasn't as expected. */
function readFailure(error: unknown): Record<string, unknown> {
  if (error instanceof GitHubError) return { status: error.status, error: error.message };
  if (error instanceof z.ZodError) return { error: "GitHub's answer had another format" };
  return { error: error instanceof Error ? error.message : String(error) };
}

/**
 * The log line for a failed read, which docs/verify.md names: the first sign that the App can't
 * read the branch's activity.
 */
export const AUTOMATIC_READ_FAILED = "automatic verify run: GitHub couldn't be read";

/** Why the head may not get an automatic run now, or undefined when it may. Never throws. */
export async function automaticRunRefusal(
  facts: AutomaticFacts,
): Promise<AutomaticRefusal | undefined> {
  const unread = (reason: AutomaticRefusal, error: unknown) => {
    facts.log(AUTOMATIC_READ_FAILED, { reason, headSha: facts.headSha, ...readFailure(error) });
    return reason;
  };
  let pull: AutomaticPull;
  try {
    pull = await facts.pull();
  } catch (error) {
    return unread("pull_unread", error);
  }
  if (!pull.open) return "closed";
  if (pull.draft !== false) return "draft";
  if (!pull.sameRepository) return "not_same_repository";
  if (pull.headSha !== facts.headSha) return "head_moved";
  if (pull.authorType !== "human") return "author_not_a_person";
  const canWrite = async (login: string) => {
    try {
      return CAN_WRITE.has(await facts.permission(login));
    } catch {
      return false;
    }
  };
  if (!(await canWrite(pull.author))) return "author_without_write_access";
  let latest: BranchActivity | undefined;
  try {
    latest = await facts.latestActivity(pull.headRef);
  } catch (error) {
    return unread("pusher_unread", error);
  }
  if (latest === undefined || latest.ref !== `refs/heads/${pull.headRef}`) return "pusher_no_entry";
  if (latest.after !== facts.headSha) return "pusher_other_commit";
  if (!PUSHES.has(latest.type)) return "pusher_not_a_push";
  const { actor } = latest;
  if (actor === undefined) return "pusher_unknown";
  if (personType(actor.login, actor.type) !== "human") return "pusher_not_a_person";
  return (await canWrite(actor.login)) ? undefined : "pusher_without_write_access";
}

/** `automaticRunRefusal` with the control task's GitHub, for prepare. */
export async function automaticRunRefusalAt(
  github: () => ReturnType<ControlDeps["github"]>,
  target: PullTarget,
  headSha: string,
  log: AutomaticFacts["log"],
): Promise<AutomaticRefusal | undefined> {
  // One client for every read; a failure to get it is the first read's.
  let client: ReturnType<ControlDeps["github"]> | undefined;
  const use = () => (client ??= github());
  return automaticRunRefusal({
    headSha,
    log,
    pull: async () => {
      const pr = await (await use()).reader.pull(target);
      return {
        open: pr.state === "open",
        draft: pr.draft,
        sameRepository: pr.fromFork === false,
        headSha: pr.headSha,
        headRef: pr.headRef,
        author: pr.author,
        authorType: personType(pr.author, pr.authorAccountType),
      };
    },
    permission: async (login) => (await (await use()).permission?.(target, login)) ?? "none",
    latestActivity: async (branch) => {
      const { latestActivity } = await use();
      if (latestActivity === undefined) throw new Error("No branch activity to read.");
      return latestActivity(target, branch);
    },
  });
}

/** What an automatic run is asked with: a command's request, without the person who asked. */
export interface AutomaticRunRequest extends Omit<
  VerifyRunRequest,
  "requester" | "requestKey" | "app" | "pull" | "hasWrite"
> {
  /** The head the clean review was of. */
  headSha: string;
  pull: () => Promise<PullInfo>;
  permission: AutomaticFacts["permission"];
  latestActivity: AutomaticFacts["latestActivity"];
}

/**
 * What came of it. Why not is an `AutomaticRefusal`, `trigger` (a setting doesn't ask for one),
 * `verify_block_unread`, or `verifyRunCommand`'s own reply.
 */
export type AutomaticRunOutcome = { started: true } | { started: false; reason: string };

/**
 * Records and starts a head's automatic run, when both settings allow it, the head qualifies
 * (`automaticRunRefusal`) and `verifyRunCommand` accepts it as it would a command. Nobody asked, so
 * a refusal is only logged, by the caller.
 */
export async function requestAutomaticRun(
  request: AutomaticRunRequest,
): Promise<AutomaticRunOutcome> {
  const { headSha, permission, latestActivity, ...rest } = request;
  const no = (reason: string): AutomaticRunOutcome => ({ started: false, reason });
  // `verify.allowAfterReview`, before anything is read.
  if (request.policy?.allowAfterReview !== true) return no("trigger");
  // One read of the pull request and of each branch's block, so the run that's recorded is for
  // what was checked.
  const pull = once(request.pull);
  const { branchTip, blockAt } = request;
  if (branchTip === undefined || blockAt === undefined) return no("trigger");
  const tips = new Map<string, Promise<string>>();
  const blocks = new Map<string, Promise<VerifyRunsBlock | undefined>>();
  const tipOf = (branch: string) => remember(tips, branch, () => branchTip(branch));
  const blockOf = (sha: string) => remember(blocks, sha, () => blockAt(sha));
  const checked: AutomaticFacts = {
    headSha,
    log: (message, fields) =>
      request.log(message, { repo: request.repo, prNumber: request.prNumber, ...fields }),
    pull: async () => {
      const read = await pull();
      return {
        open: read.open,
        draft: read.draft,
        sameRepository: read.headRepo?.toLowerCase() === request.repo.toLowerCase(),
        headSha: read.headSha,
        // Without one, no activity can match it.
        headRef: read.headRef ?? "",
        author: read.author,
        authorType: personType(read.author, read.authorAccountType),
      };
    },
    permission,
    latestActivity,
  };
  // Unread, the checks below say so and log why.
  const read = await pull().catch(() => undefined);
  if (read !== undefined) {
    const { baseRef, defaultBranch } = read;
    if (baseRef === undefined || defaultBranch === undefined) return no("trigger");
    for (const branch of new Set([baseRef, defaultBranch])) {
      try {
        const block = await blockOf(await tipOf(branch));
        if (block === undefined || !verifyRunsAfterReview(block)) return no("trigger");
      } catch (error) {
        if (!(error instanceof ConfigError)) {
          checked.log(AUTOMATIC_READ_FAILED, { reason: "verify_block", ...readFailure(error) });
        }
        return no("verify_block_unread");
      }
    }
  }
  const refusal = await automaticRunRefusal(checked);
  if (refusal !== undefined || read === undefined) return no(refusal ?? "pull_unread");
  const outcome = await verifyRunCommand({
    ...rest,
    requester: read.author,
    requestKey: automaticRequestKey(headSha),
    pull,
    branchTip: tipOf,
    blockAt: blockOf,
    // Read just now, for the author and the pusher.
    hasWrite: async () => true,
  });
  return outcome.ok ? { started: true } : no(outcome.reply);
}

function once<T>(read: () => Promise<T>): () => Promise<T> {
  let value: Promise<T> | undefined;
  return () => (value ??= read());
}

function remember<T>(
  kept: Map<string, Promise<T>>,
  key: string,
  read: () => Promise<T>,
): Promise<T> {
  let value = kept.get(key);
  if (value === undefined) kept.set(key, (value = read()));
  return value;
}
