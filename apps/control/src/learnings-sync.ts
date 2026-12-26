import { createHash } from "node:crypto";
import { ConfigError, parseRepoConfigYaml } from "@lgtmoose/config";
import {
  forgetLearning,
  isLearningMarkerId,
  LEARNINGS_FILE_PATH,
  learningIdsInFile,
  ownedBy,
  renderLearningsFile,
  sameLearnings,
  type LearningStore,
  type OrgRoleReader,
  type PermissionReader,
} from "@lgtmoose/learnings";
import { GitHubError } from "@lgtmoose/poster";
import { commandHandle } from "./prepare.js";
import type { ListedRepository } from "./tenant-repositories.js";

/**
 * The learnings sync (NIC-838). For each repository that opts in (`learnings.sync.enabled` in
 * `.lgtmoose.yaml` at the tip of its default branch), it opens or updates a PR from
 * `SYNC_BRANCH` that writes the repository's active learnings to `.lgtmoose/learnings.md`, so
 * memory can be reviewed and reverted in git.
 *
 * - **Opt-in, with a permission of its own.** A GitHub App can't limit Contents write to one
 *   branch, so the sync needs the App to have Contents: write and Pull requests: write, and runs
 *   only where a repository asks for it. An installation without them is logged and counted,
 *   and none of its repositories is synced; its repositories are still listed so a sync PR
 *   merged there is settled, which needs only reads. A write GitHub refuses (pushing the branch or closing
 *   the PR) skips that repository until it's due again; a refused or failed read is an error,
 *   tried again the next run. The rest of the run goes on.
 * - **One branch.** It only ever writes `SYNC_BRANCH`, reset to the default branch's tip with
 *   the new file on top. Nothing is pushed when the file is unchanged, and an open PR that the
 *   default branch has caught up with is closed.
 * - **Daily, bounded, each repository every 30 days.** It runs daily, and starts work for at
 *   most `budgetMs` from the start of the run, listing included. First it settles the
 *   repositories with a sync PR not settled yet. Then it checks the repositories that are due,
 *   least recently checked first: one with the sync on is due `SYNC_INTERVAL_MS` (29.5 days)
 *   after its last check, so the daily run checks it every 30 days, and one with it off, or
 *   whose config is invalid, is due the next day, so turning it on takes effect within a day.
 *   What a run doesn't reach is first in line for the next.
 * - **Retiring on merge.** Each push is recorded with the IDs of the repository's own learnings
 *   in the file (`LearningSyncStore`). The next run reads the file at a merged PR's merge commit
 *   and retires the recorded learnings missing from it, as `forget` by whoever merged it, with
 *   the same access check. That needs no write access and happens whatever the config says now.
 *   A push stays unsettled, for the next run, when a permission couldn't be read.
 *   A learning made after the push isn't recorded, so it's never retired for being missing.
 *   A push is recorded only if its PR is still open after the branch moved: one merged or
 *   closed meanwhile is settled against what it actually merged first. And a merged PR
 *   retires anything only if the recorded commit is in the history of the head it merged:
 *   GitHub moves a PR's head after a branch update asynchronously, so a PR can still merge
 *   an older push, and a rebased branch has new commits. One that didn't is settled without
 *   retiring anything, and so is one that left something other than a readable file there.
 *   An archived repository is still settled, but never synced, and so is one turned off in a
 *   deployment with several tenants (`turnedOff`). One no installation lists any
 *   more (removed from the installation, renamed, deleted, transferred) can't be read, so its
 *   pending push is dropped and a merge there retires nothing. A suspended installation, or one
 *   whose listing failed, is skipped, and its repositories' pending pushes are kept.
 * - **Only the repository's own learnings.** Org-wide ones, and other repositories' names, are
 *   left out of the file: they may come from private repositories, and this one may be public.
 */

/** The only branch the sync writes. */
export const SYNC_BRANCH = "lgtmoose/learnings-sync";

/**
 * A repository with the sync on is due again this long after its last check. Just under 30
 * days, so a daily run at the same time checks it every 30 days.
 */
export const SYNC_INTERVAL_MS = 29.5 * 86_400_000;

/** A repository with the sync off is due again this long after: the next day's run. */
export const DISABLED_RECHECK_MS = 20 * 3_600_000;

/** How long one run starts new repositories for, by default. */
export const DEFAULT_SYNC_BUDGET_MS = 10 * 60_000;

const PULL_TITLE = "LGTMoose learnings sync";
const COMMIT_MESSAGE = "Sync LGTMoose learnings";
/**
 * The sync PR's body. Commands are named with `handle` (`commandHandle`: the App's slug, else
 * the deployment's first alias); with neither, by name only, rather than a guessed `@lgtmoose`.
 */
export function pullBody(handle: string | undefined): string {
  const command = (name: string) =>
    handle === undefined ? `LGTMoose's \`${name}\` command` : `\`@${handle} ${name}\``;
  return [
    `This PR writes the active learnings LGTMoose reviews this repository with to \`${LEARNINGS_FILE_PATH}\`.`,
    "",
    `- **To retire one of this repository's learnings**, delete its line from the file in this PR and merge it. LGTMoose retires it within a day, as ${command("forget")} by whoever merged, with the same access check (write access).`,
    `- **Merge without rebasing the branch.** A rebased branch (updated with a rebase, or force-pushed) retires nothing; use ${command("forget")} instead.`,
    `- **Org-wide learnings** aren't listed. Use ${command("forget")} for them.`,
    `- **Other edits aren't kept.** Use ${command("learn:")} and ${command("forget")} to change learnings.`,
    "",
    `LGTMoose updates this PR every 30 days while learnings change, and resets \`${SYNC_BRANCH}\` when it does, so merge or close it before then. Turn it off with \`learnings.sync.enabled: false\` in \`.lgtmoose.yaml\`.`,
  ].join("\n");
}

/**
 * A write GitHub refused: a 403 that isn't a rate limit, or a 422 such as a ruleset on the branch.
 * The repository is skipped like one the App can't write to.
 */
export class SyncWriteRefused extends Error {
  /**
   * @param options.retryNextDay The repository is looked at again the next day rather than in
   *   30: GitHub refused to move an open sync PR's branch, which closing the PR fixes.
   */
  constructor(
    message: string,
    readonly options: { retryNextDay?: boolean } = {},
  ) {
    super(message);
    this.name = "SyncWriteRefused";
  }
}

/**
 * The path holds something that isn't a readable text file: a directory, a submodule, or a file
 * too large for the contents API. Unlike a failed read, asking again won't help.
 */
export class SyncFileUnreadable extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SyncFileUnreadable";
  }
}

/** A sync PR as GitHub reports it. */
export interface SyncPull {
  state: "open" | "closed";
  merged: boolean;
  /** For a merged PR: the commit on the base branch with its changes. */
  mergeCommitSha: string | undefined;
  /** For a merged PR: who merged it. */
  mergedBy: string | undefined;
  /** The PR's head commit: for a merged PR, the head it merged. */
  headSha: string | undefined;
  /** The branch the PR merges into. */
  baseRef: string | undefined;
}

/** One installation's calls. */
export interface LearningsSyncRepos {
  /**
   * The repositories the installation can see, owner/name. Archived ones are settled but never
   * synced.
   */
  repositories(): Promise<(ListedRepository & { archived: boolean })[]>;
  /**
   * The default branch: its name, tip commit and that commit's tree. Undefined for an empty
   * repository, which has no commit.
   */
  defaultBranch(repo: string): Promise<{ name: string; sha: string; treeSha: string } | undefined>;
  /**
   * A file's text at a commit or branch; undefined when there's none. Throws
   * `SyncFileUnreadable` when the path isn't a readable text file.
   */
  fileAt(repo: string, path: string, ref: string): Promise<string | undefined>;
  pull(repo: string, number: number): Promise<SyncPull>;
  /**
   * Whether `ancestor` is `head` or in its history. False for a commit GitHub doesn't know;
   * any other failure throws.
   */
  isAncestor(repo: string, ancestor: string, head: string): Promise<boolean>;
  /** The open PRs from `branch` in the repository itself, into any branch. */
  openPulls(repo: string, branch: string): Promise<{ number: number; baseRef: string }[]>;
  /**
   * Commits `content` at `path` on top of `base` and points `branch` at that commit. With
   * `fresh` (no sync PR is open), the branch is deleted and created again at the commit, so a
   * stale tip is never force-moved; otherwise it's moved there, or created when missing. Returns
   * the commit's SHA. Throws `SyncWriteRefused` when GitHub refuses one of its writes (a 403
   * that isn't a rate limit, or a 422 such as a ruleset); a failed read, such as of the branch,
   * throws a plain error, retried the next day. `syncLearnings` reads a 403 from `closePull` as
   * a refusal too.
   */
  commit(
    repo: string,
    branch: string,
    base: { sha: string; treeSha: string },
    file: { path: string; content: string },
    message: string,
    options: { fresh: boolean },
  ): Promise<string>;
  createPull(
    repo: string,
    pull: { head: string; base: string; title: string; body: string },
  ): Promise<number>;
  closePull(repo: string, number: number): Promise<void>;
  /**
   * A login's permission on a repository. Unlike the review's readers, a failed read throws
   * rather than counting as no access, so it never settles a merged PR's push.
   */
  permissions: PermissionReader;
  orgRoles: OrgRoleReader;
}

export interface LearningsSyncGitHub {
  /**
   * The App's installations, with the account each is on and whether it was granted Contents
   * and Pull requests write.
   */
  installations(): Promise<
    { id: number; account: string; canWrite: boolean; suspended?: boolean }[]
  >;
  forInstallation(installationId: number): Promise<LearningsSyncRepos>;
  /** The App's slug: commands are `@<slug>`. */
  slug?: () => Promise<string>;
}

/** A commit the sync pushed (`learning_syncs`). */
export interface LearningSyncRecord {
  id: string;
  /** owner/name, lower case. */
  repo: string;
  prNumber: number;
  commitSha: string;
  contentSha256: string;
  /** The repository's own learnings in the file. */
  learningIds: string[];
}

export interface LearningSyncStore {
  /** The repository's newest push not settled yet. */
  latest(repo: string): Promise<LearningSyncRecord | undefined>;
  /** Records a push, and settles the repository's earlier ones: this one replaces them. */
  record(input: Omit<LearningSyncRecord, "id">): Promise<void>;
  /** Marks a push settled: its PR was merged or closed. */
  settle(id: string): Promise<void>;
  /** Repositories (lower case) with a push not settled yet. */
  unsettledRepos(): Promise<Set<string>>;
  /**
   * When each repository (lower case) was last checked, and whether it had the sync on then
   * (`learning_sync_checks`).
   */
  checks(): Promise<Map<string, { at: Date; enabled: boolean }>>;
  /** Records that a repository was checked now, with the sync on or off. */
  markChecked(repo: string, enabled: boolean): Promise<void>;
}

export interface LearningsSyncDeps {
  github: LearningsSyncGitHub;
  store: LearningSyncStore;
  learnings: LearningStore;
  /** GitHub orgs or users whose repositories may be reviewed (empty when `multiTenant`). */
  allowedOrgs: readonly string[];
  /** Multi-tenant Cloud mode (`MULTI_TENANT=true`): skips `allowedOrgs` allowlist filtering. */
  multiTenant?: boolean;
  /**
   * Repositories (lower case) someone turned off (NIC-2511): settled as an archived one is, never
   * synced.
   */
  turnedOff?: ReadonlySet<string>;
  /** `commandAliases`: the PR body names the first when the App's slug can't be read. */
  commandAliases?: readonly string[];
  /** Shadow mode: nothing is written to GitHub, so the sync doesn't run. */
  shadow: boolean;
  /** How long a run starts new repositories for (`DEFAULT_SYNC_BUDGET_MS`). */
  budgetMs?: number;
  now?: () => Date;
  log: (message: string, fields?: Record<string, unknown>) => void;
}

export interface LearningsSyncCounts {
  /** Repositories whose config was read. */
  reposChecked: number;
  /** Repositories that haven't turned the sync on. */
  disabled: number;
  /**
   * Installations skipped because the App wasn't granted write access, and repositories whose
   * write GitHub refused.
   */
  skippedPermission: number;
  /** Repositories whose file needed no push. */
  unchanged: number;
  /** Sync PRs opened or updated. */
  pullsUpdated: number;
  /** Sync PRs closed because the default branch already had their file. */
  pullsClosed: number;
  /** Learnings retired because a merged sync PR removed them. */
  learningsRetired: number;
  /** Pending or due repositories that this run's budget didn't reach. */
  deferred: number;
  /** Unsettled pushes to repositories no installation lists any more, dropped. */
  expired: number;
  /** Suspended installations, skipped. */
  suspended: number;
  errors: number;
}

function reason(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/**
 * Runs one of the sync's writes, reading a 403 that isn't a rate limit as a refusal (a missing
 * permission). Only writes: a 403 on a read is an error, and the next run tries again.
 */
async function write<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof GitHubError && error.status === 403 && !error.rateLimited) {
      throw new SyncWriteRefused(error.message);
    }
    throw error;
  }
}

/** Syncs the repositories that opted in and are due. Errors are counted and logged, never thrown. */
export async function syncLearnings(deps: LearningsSyncDeps): Promise<LearningsSyncCounts> {
  const counts: LearningsSyncCounts = {
    reposChecked: 0,
    disabled: 0,
    skippedPermission: 0,
    unchanged: 0,
    pullsUpdated: 0,
    pullsClosed: 0,
    learningsRetired: 0,
    deferred: 0,
    expired: 0,
    suspended: 0,
    errors: 0,
  };
  if (deps.shadow) {
    deps.log("learnings sync: shadow mode, nothing synced");
    return counts;
  }
  const now = deps.now ?? (() => new Date());
  const allowed = (owner: string) =>
    deps.multiTenant === true || deps.allowedOrgs.some((org) => same(org, owner));
  // The budget counts from the start: listing and settling are bounded by it too.
  const stopAt = now().getTime() + (deps.budgetMs ?? DEFAULT_SYNC_BUDGET_MS);
  const outOfTime = () => now().getTime() >= stopAt;
  try {
    const unsettled = await deps.store.unsettledRepos();
    const checks = await deps.store.checks();
    // Every allowed repository, once: an installation without write only for its pending ones.
    const listed: {
      github: LearningsSyncRepos;
      repo: string;
      canWrite: boolean;
      archived: boolean;
    }[] = [];
    // Accounts whose installation wasn't listed (suspended, or the listing failed): their
    // pending pushes are kept, not dropped as no longer listed.
    const unlistedOwners = new Set<string>();
    for (const installation of await deps.github.installations()) {
      if (!allowed(installation.account)) continue;
      if (installation.suspended === true) {
        // GitHub refuses a suspended installation a token: nothing can be read until it's back.
        counts.suspended += 1;
        unlistedOwners.add(installation.account.toLowerCase());
        deps.log("learnings sync: installation suspended, skipped", {
          installationId: installation.id,
          account: installation.account,
        });
        continue;
      }
      if (!installation.canWrite) {
        counts.skippedPermission += 1;
        deps.log(
          "learnings sync: installation skipped, the App needs Contents and Pull requests write",
          { installationId: installation.id, account: installation.account },
        );
        // A sync PR merged before the permission was taken away still retires what it removed.
        if (unsettled.size === 0) continue;
      }
      try {
        const github = await deps.github.forInstallation(installation.id);
        for (const { repo, archived } of await github.repositories()) {
          if (allowed(repo.split("/")[0] ?? "")) {
            listed.push({ github, repo, canWrite: installation.canWrite, archived });
          }
        }
      } catch (error) {
        unlistedOwners.add(installation.account.toLowerCase());
        counts.errors += 1;
        deps.log("learnings sync: installation not listed", {
          installationId: installation.id,
          error: reason(error),
        });
      }
    }

    // First, the pending repositories, archived ones too: merges are retired within a day,
    // before the opt-in, permission and interval gates.
    const open = new Map<string, OpenSync>();
    const unsettledFailed = new Set<string>();
    for (const { github, repo } of listed) {
      const key = repo.toLowerCase();
      if (!unsettled.has(key)) continue;
      if (outOfTime()) {
        // Left for the next run, and not synced now: a new push would replace it.
        unsettledFailed.add(key);
        counts.deferred += 1;
        continue;
      }
      try {
        const pending = await settle(deps, github, repo, counts);
        if (pending !== undefined) open.set(key, pending);
      } catch (error) {
        // Left unsettled for the next run, and not synced now: a new push would replace it.
        unsettledFailed.add(key);
        counts.errors += 1;
        deps.log("learnings sync: sync PR not settled", { repo, error: reason(error) });
      }
    }
    // A pending repository nobody lists any more (renamed, deleted, transferred) is dropped,
    // so it isn't looked for every day. Not when its account's installation wasn't listed.
    {
      const seen = new Set(listed.map(({ repo }) => repo.toLowerCase()));
      for (const key of unsettled) {
        if (seen.has(key) || unlistedOwners.has(key.split("/")[0] ?? "")) continue;
        try {
          const record = await deps.store.latest(key);
          if (record !== undefined) await deps.store.settle(record.id);
          counts.expired += 1;
          deps.log("learnings sync: sync PR of a repository no longer listed dropped", {
            repo: key,
          });
        } catch (error) {
          counts.errors += 1;
          deps.log("learnings sync: sync PR not dropped", { repo: key, error: reason(error) });
        }
      }
    }

    // Then the due repositories, least recently checked first, for what's left of the budget.
    const dueAt = (key: string) => {
      const check = checks.get(key);
      if (check === undefined) return 0;
      return check.at.getTime() + (check.enabled ? SYNC_INTERVAL_MS : DISABLED_RECHECK_MS);
    };
    const due = listed
      .filter(({ repo, canWrite, archived }) => {
        const key = repo.toLowerCase();
        return (
          canWrite &&
          !archived &&
          deps.turnedOff?.has(key) !== true &&
          !unsettledFailed.has(key) &&
          dueAt(key) <= now().getTime()
        );
      })
      .sort(
        (a, b) =>
          (checks.get(a.repo.toLowerCase())?.at.getTime() ?? 0) -
          (checks.get(b.repo.toLowerCase())?.at.getTime() ?? 0),
      );
    for (const { github, repo } of due) {
      const key = repo.toLowerCase();
      if (outOfTime()) {
        counts.deferred += 1;
        continue;
      }
      try {
        const enabled = await syncRepo(deps, github, repo, open.get(key), counts);
        await deps.store.markChecked(key, enabled);
      } catch (error) {
        if (error instanceof SyncWriteRefused) {
          counts.skippedPermission += 1;
          deps.log("learnings sync: repository skipped, GitHub refused", {
            repo,
            error: reason(error),
          });
          // Only a write is refused, after the config turned the sync on. A refused move of an
          // open sync PR's branch is looked at again the next day, as with the sync off, so
          // closing the PR takes effect then.
          const retryNextDay = error.options.retryNextDay === true;
          await deps.store.markChecked(key, !retryNextDay).catch((markError: unknown) => {
            counts.errors += 1;
            deps.log("learnings sync: repository not marked checked", {
              repo,
              error: reason(markError),
            });
          });
        } else {
          // Not marked checked: the next run tries again.
          counts.errors += 1;
          deps.log("learnings sync: repository not synced", { repo, error: reason(error) });
        }
      }
    }
  } catch (error) {
    counts.errors += 1;
    deps.log("learnings sync: not run", { error: reason(error) });
  }
  deps.log("learnings sync done", { ...counts });
  return counts;
}

/** A push whose PR is still open, and the branch that PR merges into. */
interface OpenSync {
  record: LearningSyncRecord;
  baseRef: string | undefined;
}

/**
 * Settles the repository's newest push once its PR is merged or closed, retiring what a merged
 * one removed. Returns the push while its PR is still open.
 */
async function settle(
  deps: LearningsSyncDeps,
  github: LearningsSyncRepos,
  repo: string,
  counts: LearningsSyncCounts,
): Promise<OpenSync | undefined> {
  const record = await deps.store.latest(repo.toLowerCase());
  if (record === undefined) return undefined;
  const pull = await github.pull(repo, record.prNumber);
  // An open one is checked against the default branch when the repository is synced.
  if (pull.state === "open") return { record, baseRef: pull.baseRef };
  // A sync PR merged into a branch that isn't the default one now: someone retargeted it, or
  // the default branch was renamed or switched since. Its merge counts only if the merge commit
  // is in the default branch's history (a rename); merged elsewhere, its deletions don't speak
  // for the learnings, so it's settled with nothing retired.
  if (pull.merged && pull.baseRef !== undefined) {
    const current = await github.defaultBranch(repo);
    if (
      current !== undefined &&
      pull.baseRef !== current.name &&
      !(
        pull.mergeCommitSha !== undefined &&
        (await github.isAncestor(repo, pull.mergeCommitSha, current.sha))
      )
    ) {
      deps.log("learnings sync: sync PR merged into another branch, nothing retired", {
        repo,
        pr: record.prNumber,
        base: pull.baseRef,
        defaultBranch: current.name,
      });
      await deps.store.settle(record.id);
      return undefined;
    }
  }
  if (pull.merged) {
    // Only a merge of the recorded push (with any edits on top) speaks for its learnings. A
    // failed compare throws, so the push stays unsettled and the next run asks again.
    const mergedPush =
      pull.headSha !== undefined && (await github.isAncestor(repo, record.commitSha, pull.headSha));
    if (mergedPush) await retireRemoved(deps, github, repo, record, pull, counts);
    else {
      deps.log("learnings sync: merged PR didn't merge the recorded push, nothing retired", {
        repo,
        pr: record.prNumber,
        commit: record.commitSha,
        head: pull.headSha,
        why:
          pull.headSha === undefined
            ? "GitHub gave no head commit"
            : "the recorded commit isn't in the merged head's history: the branch was rebased or " +
              "force-pushed, or GitHub merged an older push",
      });
    }
  }
  await deps.store.settle(record.id);
  return undefined;
}

async function syncRepo(
  deps: LearningsSyncDeps,
  github: LearningsSyncRepos,
  repo: string,
  pending: OpenSync | undefined,
  counts: LearningsSyncCounts,
): Promise<boolean> {
  const base = await github.defaultBranch(repo);
  // An empty repository: nothing to read or branch from. Looked at again tomorrow.
  if (base === undefined) return false;
  let open = pending?.record;
  // The recorded PR was retargeted at another branch: it isn't the sync PR any more, so its
  // push is settled, with nothing retired. The branch is its head, so nothing is pushed while
  // it's open (below).
  if (open !== undefined && pending?.baseRef !== undefined && pending.baseRef !== base.name) {
    deps.log("learnings sync: sync PR targets another branch, no longer adopted", {
      repo,
      pr: open.prNumber,
      base: pending.baseRef,
      defaultBranch: base.name,
    });
    await deps.store.settle(open.id);
    open = undefined;
  }
  let config: ReturnType<typeof parseRepoConfigYaml>;
  try {
    config = parseRepoConfigYaml(await github.fileAt(repo, ".lgtmoose.yaml", base.sha));
  } catch (error) {
    // An invalid config, or a path that isn't a readable file (a directory, a symlink to a
    // directory or out of the repository, a submodule, a file over 1 MB): treated as off, and looked at again the next day, rather
    // than failing every run. A failed read still throws, and is retried.
    if (!(error instanceof ConfigError || error instanceof SyncFileUnreadable)) throw error;
    counts.reposChecked += 1;
    counts.disabled += 1;
    deps.log(
      error instanceof ConfigError
        ? "learnings sync: invalid .lgtmoose.yaml, treated as off"
        : "learnings sync: unreadable .lgtmoose.yaml, treated as off",
      { repo, error: reason(error) },
    );
    return false;
  }
  counts.reposChecked += 1;
  if (!config.learnings.sync.enabled) {
    counts.disabled += 1;
    return false;
  }
  const key = repo.toLowerCase();
  const learnings = await deps.learnings.list({
    org: (repo.split("/")[0] ?? "").toLowerCase(),
    repo: key,
    status: "active",
  });
  const content = renderLearningsFile(repo, learnings);
  const contentSha256 = sha256(content);
  // The default branch's file, compared by the learnings it describes: one a merged PR left
  // with an empty heading, or without "No active learnings.", has the same learnings.
  const current = await github
    .fileAt(repo, LEARNINGS_FILE_PATH, base.sha)
    .catch((error: unknown) => {
      // Not a readable file (say a directory): not the current file, so the PR replaces it.
      if (error instanceof SyncFileUnreadable) return undefined;
      throw error;
    });
  if (current !== undefined && sameLearnings(current, content)) {
    // The default branch has it already. An open PR proposes something older: merged, it
    // would write stale learnings back, so it's closed.
    // One with no record (say the run stopped after opening it) is closed too.
    const stale =
      open?.prNumber ??
      (await github.openPulls(repo, SYNC_BRANCH)).find((pull) => pull.baseRef === base.name)
        ?.number;
    if (stale !== undefined) {
      await write(() => github.closePull(repo, stale));
      if (open !== undefined) await deps.store.settle(open.id);
      counts.pullsClosed += 1;
      deps.log("learnings sync: stale PR closed", { repo, pr: stale });
    }
    counts.unchanged += 1;
    return true;
  }
  // Already proposed: an open PR someone edited keeps their edits until the learnings change.
  if (open?.contentSha256 === contentSha256) {
    counts.unchanged += 1;
    return true;
  }
  // The open PRs from the branch, looked up before anything is pushed. One into another branch
  // has the sync branch as its head too: pushing would make it propose the default branch's
  // commits, so nothing is pushed until it's closed. Looked at again the next day.
  const pulls = await github.openPulls(repo, SYNC_BRANCH);
  const foreign = pulls.find((pull) => pull.baseRef !== base.name);
  if (foreign !== undefined) {
    deps.log(
      `learnings sync: sync branch has an open PR into ${foreign.baseRef}; close it to resume syncing`,
      { repo, pr: foreign.number, base: foreign.baseRef },
    );
    return false;
  }
  // The sync PR. If the recorded one isn't it any more (merged or closed since the first
  // pass), the next run settles it first.
  const existing = pulls.find((pull) => pull.baseRef === base.name)?.number;
  if (open !== undefined && existing !== open.prNumber) {
    throw new Error(`Sync PR #${open.prNumber} changed during the run.`);
  }
  // Not wrapped in `write`: `commit` reads the branch too, and tells its refused writes apart.
  const commitSha = await github.commit(
    repo,
    SYNC_BRANCH,
    base,
    { path: LEARNINGS_FILE_PATH, content },
    COMMIT_MESSAGE,
    { fresh: existing === undefined },
  );
  // The PR may have been merged or closed between the lookup and the branch moving. Recorded
  // anyway, the new push would replace the one it merged, and the next run would diff the
  // merged file against learnings it never held, retiring them. So it's left unrecorded: the
  // next run settles the old push against what was merged, then syncs again.
  if (existing !== undefined && (await github.pull(repo, existing)).state !== "open") {
    throw new Error(`Sync PR #${existing} was merged or closed while the branch was pushed.`);
  }
  let prNumber = existing;
  if (prNumber === undefined) {
    try {
      prNumber = await github.createPull(repo, {
        head: SYNC_BRANCH,
        base: base.name,
        title: PULL_TITLE,
        body: pullBody(await commandHandle(deps, deps.github)),
      });
    } catch (error) {
      // An error, not a skip: the repository isn't marked checked, so tomorrow's run pushes
      // again and tries to open it.
      throw new Error(`The branch was pushed but no PR was opened: ${reason(error)}`);
    }
  }
  await deps.store.record({
    repo: key,
    prNumber,
    commitSha,
    contentSha256,
    // Only IDs a marker can hold: one the file can't show could never be kept, so it's never
    // recorded, and never retired.
    learningIds: learnings
      .filter((learning) => ownedBy(learning, repo) && isLearningMarkerId(learning.id))
      .map((learning) => learning.id),
  });
  counts.pullsUpdated += 1;
  deps.log("learnings sync: PR updated", { repo, pr: prNumber });
  return true;
}

/**
 * Retires the recorded learnings a merged sync PR removed: those in `record` whose IDs are
 * missing from the file at the merge commit, that still belong to `repo`. Each is retired as
 * `forget` by whoever merged, with the same access check. A merge that removed the file
 * retires nothing. Each one is counted as it's retired, so a failure partway counts those done.
 */
async function retireRemoved(
  deps: LearningsSyncDeps,
  github: LearningsSyncRepos,
  repo: string,
  record: LearningSyncRecord,
  pull: SyncPull,
  counts: LearningsSyncCounts,
): Promise<void> {
  if (pull.mergeCommitSha === undefined || pull.mergedBy === undefined) {
    deps.log("learnings sync: merged PR has no merge commit or merger, nothing retired", {
      repo,
      pr: record.prNumber,
    });
    return;
  }
  let merged: string | undefined;
  try {
    merged = await github.fileAt(repo, LEARNINGS_FILE_PATH, pull.mergeCommitSha);
  } catch (error) {
    // Asking again won't help, so it's settled. Any other failure throws, and it's retried.
    if (!(error instanceof SyncFileUnreadable)) throw error;
    deps.log("learnings sync: merged learnings file can't be read, nothing retired", {
      repo,
      pr: record.prNumber,
      error: reason(error),
    });
    return;
  }
  if (merged === undefined) {
    deps.log("learnings sync: merged PR has no learnings file, nothing retired", {
      repo,
      pr: record.prNumber,
    });
    return;
  }
  const kept = learningIdsInFile(merged);
  const policy = {
    store: deps.learnings,
    // Access on this repository, which the merger merged into. A failed read throws, so the
    // push stays unsettled and the next run tries again.
    permissions: (_sourceRepo: string, login: string) => github.permissions(repo, login),
    orgRoles: github.orgRoles,
  };
  for (const id of record.learningIds) {
    if (kept.has(id)) continue;
    const learning = await deps.learnings.get(id);
    if (learning === undefined || !ownedBy(learning, repo)) continue;
    const result = await forgetLearning(policy, id, { login: pull.mergedBy });
    if (result.outcome === "done") counts.learningsRetired += 1;
    else if (result.outcome === "refused") {
      deps.log("learnings sync: learning not retired", {
        repo,
        pr: record.prNumber,
        learningId: id,
        reason: result.reason,
      });
    }
  }
}
