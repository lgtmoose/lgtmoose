import { createHash } from "node:crypto";
import { parseRepoConfigYaml } from "@lgtmoose/config";
import {
  forgetLearning,
  isLearningMarkerId,
  LEARNINGS_FILE_PATH,
  learningIdsInFile,
  ownedBy,
  renderLearningsFile,
  type LearningStore,
  type OrgRoleReader,
  type PermissionReader,
} from "@lgtmoose/learnings";
import { GitHubError } from "@lgtmoose/poster";

/**
 * The learnings sync (NIC-838). For each repository that opts in (`learnings.sync.enabled` in
 * `.lgtmoose.yaml` at the tip of its default branch), it opens or updates a PR from
 * `SYNC_BRANCH` that writes the repository's active learnings to `.lgtmoose/learnings.md`, so
 * memory can be reviewed and reverted in git.
 *
 * - **Opt-in, with a permission of its own.** A GitHub App can't limit Contents write to one
 *   branch, so the sync needs the App to have Contents: write and Pull requests: write, and runs
 *   only where a repository asks for it. An installation without them is logged, counted and
 *   skipped before any repository is read; a write GitHub refuses skips that repository. The
 *   rest of the run goes on.
 * - **One branch.** It only ever writes `SYNC_BRANCH`, reset to the default branch's tip with
 *   the new file on top. Nothing is pushed when the file is unchanged, and an open PR that the
 *   default branch has caught up with is closed.
 * - **Daily, bounded, each repository about monthly.** It runs daily for at most `budgetMs`. A
 *   repository checked in the last `SYNC_INTERVAL_MS` is skipped, so each is checked about once
 *   a month, and what a run didn't reach is checked by the next.
 * - **Retiring on merge.** Each push is recorded with the IDs of the repository's own learnings
 *   in the file (`LearningSyncStore`). The next run reads the file at a merged PR's merge commit
 *   and retires the recorded learnings missing from it, as `forget` by whoever merged it, with
 *   the same access check. That needs no write access and happens whatever the config says now.
 *   A learning made after the push isn't recorded, so it's never retired for being missing;
 *   org-wide learnings are listed but never retired this way.
 */

/** The only branch the sync writes. */
export const SYNC_BRANCH = "lgtmoose/learnings-sync";

/** A repository checked more recently than this is left for a later run: about monthly. */
export const SYNC_INTERVAL_MS = 29.5 * 86_400_000;

/** How long one run starts new repositories for, by default. */
export const DEFAULT_SYNC_BUDGET_MS = 10 * 60_000;

const PULL_TITLE = "LGTMoose learnings sync";
const COMMIT_MESSAGE = "Sync LGTMoose learnings";
const PULL_BODY = [
  `This PR writes the active learnings LGTMoose reviews this repository with to \`${LEARNINGS_FILE_PATH}\`.`,
  "",
  `- **To retire one of this repository's learnings**, delete its line from the file in this PR and merge it. LGTMoose retires it within a day, as \`@lgtmoose forget\` by whoever merged, with the same access check (write access).`,
  "- **Org-wide learnings** are listed for reference. Deleting one here doesn't retire it.",
  "- **Other edits aren't kept.** Use `@lgtmoose learn:` and `@lgtmoose forget` to change learnings.",
  "",
  `LGTMoose updates this PR about once a month while learnings change, and resets \`${SYNC_BRANCH}\` when it does, so merge or close it before then. Turn it off with \`learnings.sync.enabled: false\` in \`.lgtmoose.yaml\`.`,
].join("\n");

/**
 * GitHub refused a write for a reason other than a missing permission, such as a ruleset on the
 * branch. The repository is skipped like one the App can't write to.
 */
export class SyncWriteRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SyncWriteRefused";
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
}

/** One installation's calls. */
export interface LearningsSyncRepos {
  /** The repositories the installation can see, owner/name, archived ones left out. */
  repositories(): Promise<string[]>;
  /**
   * The default branch: its name, tip commit and that commit's tree. Undefined for an empty
   * repository, which has no commit.
   */
  defaultBranch(repo: string): Promise<{ name: string; sha: string; treeSha: string } | undefined>;
  /** A file's text at a commit or branch; undefined when there's none. */
  fileAt(repo: string, path: string, ref: string): Promise<string | undefined>;
  pull(repo: string, number: number): Promise<SyncPull>;
  /** The open PR from `branch` in the repository itself, if any. */
  openPull(repo: string, branch: string): Promise<number | undefined>;
  /**
   * Commits `content` at `path` on top of `base` and points `branch` at that commit, creating
   * the branch or moving it there. Returns the commit's SHA. Throws `SyncWriteRefused` when
   * GitHub refuses the branch update, such as for a ruleset.
   */
  commit(
    repo: string,
    branch: string,
    base: { sha: string; treeSha: string },
    file: { path: string; content: string },
    message: string,
  ): Promise<string>;
  createPull(
    repo: string,
    pull: { head: string; base: string; title: string; body: string },
  ): Promise<number>;
  closePull(repo: string, number: number): Promise<void>;
  permissions: PermissionReader;
  orgRoles: OrgRoleReader;
}

export interface LearningsSyncGitHub {
  /**
   * The App's installations, with the account each is on and whether it was granted Contents
   * and Pull requests write.
   */
  installations(): Promise<{ id: number; account: string; canWrite: boolean }[]>;
  forInstallation(installationId: number): Promise<LearningsSyncRepos>;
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
  /** Repositories (lower case) checked at or after `since` (`learning_sync_checks`). */
  checkedSince(since: Date): Promise<Set<string>>;
  /** Records that a repository was checked now. */
  markChecked(repo: string): Promise<void>;
}

export interface LearningsSyncDeps {
  github: LearningsSyncGitHub;
  store: LearningSyncStore;
  learnings: LearningStore;
  /** GitHub orgs or users whose repositories may be reviewed. */
  allowedOrgs: readonly string[];
  /** Shadow mode: nothing is written to GitHub, so the sync doesn't run. */
  shadow: boolean;
  /** GitHub's web address, for links to source PRs. github.com when left out. */
  webUrl?: string;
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
  /** Repositories due that this run's budget didn't reach. */
  deferred: number;
  errors: number;
}

function reason(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** A write GitHub refused that isn't worth retrying: a permission or a rule. */
function refused(error: unknown): boolean {
  return (
    error instanceof SyncWriteRefused ||
    (error instanceof GitHubError && error.status === 403 && !error.rateLimited)
  );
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
    errors: 0,
  };
  if (deps.shadow) {
    deps.log("learnings sync: shadow mode, nothing synced");
    return counts;
  }
  const now = deps.now ?? (() => new Date());
  const stopAt = now().getTime() + (deps.budgetMs ?? DEFAULT_SYNC_BUDGET_MS);
  const allowed = (owner: string) => deps.allowedOrgs.some((org) => same(org, owner));
  try {
    const unsettled = await deps.store.unsettledRepos();
    const checked = await deps.store.checkedSince(new Date(now().getTime() - SYNC_INTERVAL_MS));
    for (const installation of await deps.github.installations()) {
      if (!allowed(installation.account)) continue;
      if (!installation.canWrite) {
        counts.skippedPermission += 1;
        deps.log(
          "learnings sync: installation skipped, the App needs Contents and Pull requests write",
          {
            installationId: installation.id,
            account: installation.account,
          },
        );
        // A sync PR merged before the permission was taken away still retires what it removed.
        if (unsettled.size === 0) continue;
      }
      try {
        const github = await deps.github.forInstallation(installation.id);
        for (const repo of await github.repositories()) {
          if (!allowed(repo.split("/")[0] ?? "")) continue;
          const key = repo.toLowerCase();
          const pending = unsettled.has(key);
          const due = installation.canWrite && !checked.has(key);
          if (!pending && !due) continue;
          if (now().getTime() >= stopAt) {
            counts.deferred += 1;
            continue;
          }
          try {
            // Before any gate: a merged PR's removals are retired even if the sync was turned
            // off, or the App lost write access, since.
            const open = pending ? await settle(deps, github, repo, counts) : undefined;
            if (!due) continue;
            await syncRepo(deps, github, repo, open, counts);
            await deps.store.markChecked(key);
          } catch (error) {
            if (refused(error)) {
              counts.skippedPermission += 1;
              deps.log("learnings sync: repository skipped, GitHub refused", {
                repo,
                error: reason(error),
              });
              await deps.store.markChecked(key);
            } else {
              // Not marked checked: the next run tries again.
              counts.errors += 1;
              deps.log("learnings sync: repository not synced", { repo, error: reason(error) });
            }
          }
        }
      } catch (error) {
        counts.errors += 1;
        deps.log("learnings sync: installation not synced", {
          installationId: installation.id,
          error: reason(error),
        });
      }
    }
  } catch (error) {
    counts.errors += 1;
    deps.log("learnings sync: not run", { error: reason(error) });
  }
  deps.log("learnings sync done", { ...counts });
  return counts;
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
): Promise<LearningSyncRecord | undefined> {
  const record = await deps.store.latest(repo.toLowerCase());
  if (record === undefined) return undefined;
  const pull = await github.pull(repo, record.prNumber);
  if (pull.state === "open") return record;
  if (pull.merged) counts.learningsRetired += await retireRemoved(deps, github, repo, record, pull);
  await deps.store.settle(record.id);
  return undefined;
}

async function syncRepo(
  deps: LearningsSyncDeps,
  github: LearningsSyncRepos,
  repo: string,
  open: LearningSyncRecord | undefined,
  counts: LearningsSyncCounts,
): Promise<void> {
  const base = await github.defaultBranch(repo);
  // An empty repository: nothing to read or branch from.
  if (base === undefined) return;
  const config = parseRepoConfigYaml(await github.fileAt(repo, ".lgtmoose.yaml", base.sha));
  counts.reposChecked += 1;
  if (!config.learnings.sync.enabled) {
    counts.disabled += 1;
    return;
  }
  const key = repo.toLowerCase();
  const learnings = await deps.learnings.list({
    org: (repo.split("/")[0] ?? "").toLowerCase(),
    repo: key,
    status: "active",
  });
  const content = renderLearningsFile(
    repo,
    learnings,
    deps.webUrl === undefined ? {} : { webUrl: deps.webUrl },
  );
  const contentSha256 = sha256(content);
  if ((await github.fileAt(repo, LEARNINGS_FILE_PATH, base.sha)) === content) {
    // The default branch has it already. An open PR proposes something older: merged, it
    // would write stale learnings back, so it's closed.
    if (open !== undefined) {
      await github.closePull(repo, open.prNumber);
      await deps.store.settle(open.id);
      counts.pullsClosed += 1;
      deps.log("learnings sync: stale PR closed", { repo, pr: open.prNumber });
    }
    counts.unchanged += 1;
    return;
  }
  // Already proposed: an open PR someone edited keeps their edits until the learnings change.
  if (open?.contentSha256 === contentSha256) {
    counts.unchanged += 1;
    return;
  }
  const commitSha = await github.commit(
    repo,
    SYNC_BRANCH,
    base,
    { path: LEARNINGS_FILE_PATH, content },
    COMMIT_MESSAGE,
  );
  const prNumber =
    (await github.openPull(repo, SYNC_BRANCH)) ??
    (await github.createPull(repo, {
      head: SYNC_BRANCH,
      base: base.name,
      title: PULL_TITLE,
      body: PULL_BODY,
    }));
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
}

/**
 * Retires the recorded learnings a merged sync PR removed: those in `record` whose IDs are
 * missing from the file at the merge commit, that still belong to `repo`. Each is retired as
 * `forget` by whoever merged, with the same access check. A merge that removed the file
 * retires nothing.
 */
async function retireRemoved(
  deps: LearningsSyncDeps,
  github: LearningsSyncRepos,
  repo: string,
  record: LearningSyncRecord,
  pull: SyncPull,
): Promise<number> {
  if (pull.mergeCommitSha === undefined || pull.mergedBy === undefined) return 0;
  const merged = await github.fileAt(repo, LEARNINGS_FILE_PATH, pull.mergeCommitSha);
  if (merged === undefined) {
    deps.log("learnings sync: merged PR has no learnings file, nothing retired", {
      repo,
      pr: record.prNumber,
    });
    return 0;
  }
  const kept = learningIdsInFile(merged);
  const policy = {
    store: deps.learnings,
    permissions: github.permissions,
    orgRoles: github.orgRoles,
  };
  let retired = 0;
  for (const id of record.learningIds) {
    if (kept.has(id)) continue;
    const learning = await deps.learnings.get(id);
    if (learning === undefined || !ownedBy(learning, repo)) continue;
    const result = await forgetLearning(policy, id, { login: pull.mergedBy });
    if (result.outcome === "done") retired += 1;
    else if (result.outcome === "refused") {
      deps.log("learnings sync: learning not retired", {
        repo,
        pr: record.prNumber,
        learningId: id,
        reason: result.reason,
      });
    }
  }
  return retired;
}
