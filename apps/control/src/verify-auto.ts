import { isBotUser } from "@lgtmoose/core";
import type { PullTarget } from "@lgtmoose/pipeline";
import type { PullInfo } from "./conversation.js";
import type { BranchActivity } from "./github-access.js";
import type { ControlDeps } from "./ports.js";
import type { Permission } from "./thread-policy.js";
import { verifyRunCommand, type VerifyRunRequest } from "./verify-run.js";

/**
 * Verify runs that nobody asks for (NIC-1987): one after a clean review, once `verify.trigger` and
 * `verify.allowAfterReview` exist. **Nothing calls `requestAutomaticRun` yet, and neither setting is
 * in a config schema**, so no comment, webhook or queued job can start one.
 *
 * An automatic run puts code that perhaps no person has read beside the app's test credentials. So
 * it's held to more than `@lgtmoose verify` is, both when it's recorded and again when prepare
 * starts (`automaticRunRefusal`), and whatever can't be read means no run.
 *
 * The pusher check stops bots and workflows that push as themselves. A coding agent that pushes
 * with a person's credentials is that person to GitHub, and passes.
 */

/** When a repository's verify runs start: `command` is `@lgtmoose verify` only, as today. */
export type VerifyTrigger = "command" | "after_review";

const AUTOMATIC = "auto-";

/**
 * An automatic run's request key. `verify_runs` is unique by pull request, request key and app, so
 * a head gets one automatic run per app. A command's key is its comment's ID or `review-<id>`.
 */
export const automaticRequestKey = (headSha: string): string => `${AUTOMATIC}${headSha}`;

export const isAutomaticRun = (run: { requestKey: string }): boolean =>
  run.requestKey.startsWith(AUTOMATIC);

/** What the checks read of a pull request. Anything left out refuses the run. */
export interface AutomaticPull {
  open: boolean;
  draft?: boolean | undefined;
  /** Whether the head's repository is known to be the base's own. */
  sameRepository: boolean;
  headSha: string;
  headRef: string;
  author: string;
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
}

/** Why the head may not get an automatic run now, or undefined when it may. Never throws. */
export async function automaticRunRefusal(
  facts: AutomaticFacts,
): Promise<AutomaticRefusal | undefined> {
  let pull: AutomaticPull;
  try {
    pull = await facts.pull();
  } catch {
    return "pull_unread";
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
  } catch {
    return "pusher_unread";
  }
  if (latest === undefined || latest.ref !== `refs/heads/${pull.headRef}`) return "pusher_no_entry";
  if (latest.after !== facts.headSha) return "pusher_other_commit";
  if (!PUSHES.has(latest.type)) return "pusher_not_a_push";
  const { actor } = latest;
  if (actor === undefined) return "pusher_unknown";
  if (actor.type !== "User" || isBotUser(actor)) return "pusher_not_a_person";
  return (await canWrite(actor.login)) ? undefined : "pusher_without_write_access";
}

/** `automaticRunRefusal` with the control task's GitHub, for prepare. */
export async function automaticRunRefusalAt(
  github: () => ReturnType<ControlDeps["github"]>,
  target: PullTarget,
  headSha: string,
): Promise<AutomaticRefusal | undefined> {
  let client: Awaited<ReturnType<ControlDeps["github"]>>;
  try {
    client = await github();
  } catch {
    return "pull_unread";
  }
  const { reader, permission, latestActivity } = client;
  return automaticRunRefusal({
    headSha,
    pull: async () => {
      const pr = await reader.pull(target);
      return {
        open: pr.state === "open",
        draft: pr.draft,
        sameRepository: pr.fromFork === false,
        headSha: pr.headSha,
        headRef: pr.headRef,
        author: pr.author,
        authorType: pr.authorType,
      };
    },
    permission: async (login) => (await permission?.(target, login)) ?? "none",
    latestActivity: async (branch) => {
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
  /** The deployment's `verify.allowAfterReview`. */
  allowAfterReview: boolean;
  /** `verify.trigger` at the tips of the base branch and the default branch. */
  triggers: { base: VerifyTrigger; defaultBranch: VerifyTrigger };
  pull: () => Promise<PullInfo & { headRef: string; authorType?: "bot" | "human" }>;
  permission: AutomaticFacts["permission"];
  latestActivity: AutomaticFacts["latestActivity"];
}

/**
 * Records and starts a head's automatic run, when both settings allow it, the head qualifies
 * (`automaticRunRefusal`) and `verifyRunCommand` accepts it as it would a command. Nobody asked, so
 * a refusal is only logged. Whether a run was accepted.
 */
export async function requestAutomaticRun(request: AutomaticRunRequest): Promise<boolean> {
  const { allowAfterReview, triggers, headSha, permission, latestActivity, ...rest } = request;
  const fields = { repo: request.repo, prNumber: request.prNumber, headSha };
  if (!allowAfterReview) return false;
  if (triggers.base !== "after_review" || triggers.defaultBranch !== "after_review") return false;
  // One read, so the run that's recorded is for the pull request that was checked.
  let read: Awaited<ReturnType<AutomaticRunRequest["pull"]>> | undefined;
  const refusal = await automaticRunRefusal({
    headSha,
    pull: async () => {
      read = await request.pull();
      return {
        ...read,
        sameRepository: read.headRepo?.toLowerCase() === request.repo.toLowerCase(),
      };
    },
    permission,
    latestActivity,
  });
  if (refusal !== undefined || read === undefined) {
    request.log("automatic verify run not started", { ...fields, reason: refusal });
    return false;
  }
  const pull = read;
  const outcome = await verifyRunCommand({
    ...rest,
    requester: pull.author,
    requestKey: automaticRequestKey(headSha),
    pull: async () => pull,
    // Read just now, for the author and the pusher.
    hasWrite: async () => true,
  });
  if (!outcome.ok) {
    request.log("automatic verify run not accepted", { ...fields, reason: outcome.reply });
  }
  return outcome.ok;
}
