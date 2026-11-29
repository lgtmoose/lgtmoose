import { ConfigError, parseRepoConfigYaml } from "@lgtmoose/config";
import type { PullReader, PullTarget } from "@lgtmoose/pipeline";

/**
 * `decline.blocking_by` (NIC-1203): whether a pull request's author may decline a blocking
 * finding on it, decided live from GitHub each time and never stored. Only when the PR is based
 * on the repository's default branch, as GitHub says now, and `.lgtmoose.yaml` at that branch,
 * read by name (its tip now), lists them. A protected or `prompt_injection` finding is never the
 * author's to clear whatever this says (`authorNeverClears` in `thread-policy.ts`).
 *
 * Every path asks this with a token that can read the repository: the App's for `ignore`, the
 * reply judge and the thread sync, the person's own for `lgtmoose findings ack`.
 */

/** What the check reads from GitHub. */
export interface DeclineSource {
  /** The PR's base branch and the repository's default branch, as GitHub says now. */
  pullBase(repo: string, number: number): Promise<{ baseRef: string; defaultBranch: string }>;
  /**
   * `decline.blocking_by` from `.lgtmoose.yaml` at `branch` (its tip), lowercased: empty when
   * there's no config. Throws a `ConfigError` when the config is invalid.
   */
  declineList(repo: string, branch: string): Promise<readonly string[]>;
}

/** The answer, and when it's no, why. */
export type AuthorDecline =
  | { allowed: true }
  | { allowed: false; reason: "unlisted" | "other_base" | "unread" }
  | { allowed: false; reason: "invalid"; keys: string[] };

export async function authorMayDeclineBlocking(
  source: DeclineSource,
  repo: string,
  number: number,
  author: string,
  log?: (message: string, fields?: Record<string, unknown>) => void,
): Promise<AuthorDecline> {
  let list: readonly string[];
  try {
    const { baseRef, defaultBranch } = await source.pullBase(repo, number);
    if (baseRef !== defaultBranch) return { allowed: false, reason: "other_base" };
    list = await source.declineList(repo, defaultBranch);
  } catch (error) {
    log?.("decline.blocking_by unread", {
      repo,
      error: error instanceof Error ? error.message : String(error),
    });
    if (error instanceof ConfigError) {
      return {
        allowed: false,
        reason: "invalid",
        keys: error.issues.map((issue) => issue.path || "(root)"),
      };
    }
    return { allowed: false, reason: "unread" };
  }
  return list.includes(author.toLowerCase())
    ? { allowed: true }
    : { allowed: false, reason: "unlisted" };
}

/**
 * The sentence a refusal of the PR's author adds about `decline.blocking_by`: why the setting
 * didn't let them, and what would. Undefined when they were allowed.
 */
export function declineRefusal(check: AuthorDecline): string | undefined {
  if (check.allowed) return undefined;
  switch (check.reason) {
    case "unlisted":
      return "The repository can also name its author in `decline.blocking_by` in `.lgtmoose.yaml` on its default branch.";
    case "other_base":
      return "`decline.blocking_by` only applies to pull requests based on the default branch, and this one isn't.";
    case "unread":
      return "The repository's `.lgtmoose.yaml` couldn't be read just now, so `decline.blocking_by` couldn't be checked; try again.";
    case "invalid":
      return `The repository's \`.lgtmoose.yaml\` on its default branch is invalid (${check.keys.map((key) => `\`${key}\``).join(", ")}), so \`decline.blocking_by\` can't apply until it's fixed.`;
  }
}

/**
 * A `DeclineSource` over the review's GitHub reader (the App's token): the PR read now, and the
 * config at the default branch's tip, resolved now.
 */
export function readerDeclineSource(
  reader: Pick<PullReader, "pull" | "branchTip" | "fileAt">,
  target: PullTarget,
): DeclineSource {
  return {
    async pullBase() {
      const pr = await reader.pull(target);
      if (pr.defaultBranch === undefined) throw new Error("GitHub didn't give the default branch.");
      return { baseRef: pr.baseRef, defaultBranch: pr.defaultBranch };
    },
    async declineList(_repo, branch) {
      if (reader.branchTip === undefined || reader.fileAt === undefined) {
        throw new Error("This reader can't read the repo config.");
      }
      const tip = await reader.branchTip(target, branch);
      const config = parseRepoConfigYaml(await reader.fileAt(target, tip, ".lgtmoose.yaml"));
      return config.decline.blocking_by.map((login) => login.toLowerCase());
    },
  };
}

/** The longest a repository's list is kept before it's read again. */
export const DECLINE_LIST_TTL_MS = 60_000;

/**
 * A cache of each repository's list, by repository and branch, for at most `ttlMs` (60 s at
 * most): the config changes rarely, and a busy PR shouldn't read it for every reply. Only
 * answers are kept, never failures or invalid configs, and a renamed default branch is a new key.
 */
export function declineListCache(
  ttlMs = DECLINE_LIST_TTL_MS,
  now: () => number = () => Date.now(),
): (
  repo: string,
  branch: string,
  read: () => Promise<readonly string[]>,
) => Promise<readonly string[]> {
  const ttl = Math.min(ttlMs, DECLINE_LIST_TTL_MS);
  const kept = new Map<string, { at: number; list: readonly string[] }>();
  return async (repo, branch, read) => {
    const key = `${repo.toLowerCase()}@${branch}`;
    const at = now();
    const hit = kept.get(key);
    if (hit !== undefined && at - hit.at < ttl) return hit.list;
    const list = await read();
    kept.set(key, { at, list });
    return list;
  };
}
