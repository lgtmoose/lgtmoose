import { ConfigError, parseRepoConfigYaml } from "@lgtmoose/config";
import type { PullReader, PullTarget } from "@lgtmoose/pipeline";

/**
 * `decline.blocking_by` (NIC-1203): whether a pull request's author may decline a blocking
 * finding on it, decided live from GitHub each time and never stored. Only when the PR is based
 * on the repository's default branch, as GitHub says now, and `.lgtmoose.yaml` at that branch's
 * tip lists them. The tip is resolved as a branch (`git/ref/heads/<branch>`) to a commit first,
 * and the config read at that commit: never by the bare name, which a tag of the same name could
 * shadow. A protected or `prompt_injection` finding is never the author's to clear whatever this
 * says (`authorNeverClears` in `thread-policy.ts`).
 *
 * Every path asks this with a token that can read the repository: the App's for `ignore`, the
 * reply judge and the thread sync, the person's own for `lgtmoose findings ack`.
 */

/** What the check reads from GitHub. */
export interface DeclineSource {
  /** The PR's base branch and the repository's default branch, as GitHub says now. */
  pullBase(repo: string, number: number): Promise<{ baseRef: string; defaultBranch: string }>;
  /** The commit `branch` points at now, from `git/ref/heads/<branch>`: never a tag. */
  branchTip(repo: string, branch: string): Promise<string>;
  /**
   * `decline.blocking_by` from `.lgtmoose.yaml` at commit `sha`, lowercased: empty when there's
   * no config. Throws a `ConfigError` when the config is invalid.
   */
  declineList(repo: string, sha: string): Promise<readonly string[]>;
}

/** Why a read failed, when GitHub said: the token may not read the config, or needs SSO. */
export type UnreadCause = "forbidden" | "sso";

/** The answer, and when it's no, why. */
export type AuthorDecline =
  | { allowed: true }
  | { allowed: false; reason: "unlisted" | "other_base" }
  | { allowed: false; reason: "unread"; cause?: UnreadCause }
  | { allowed: false; reason: "invalid"; keys: string[] };

/** A commit SHA, as `git/ref` gives it. */
const SHA = /^[0-9a-f]{40}([0-9a-f]{24})?$/;

/** What GitHub's refusal says about why, from an error's `status` and `sso`, when it has them. */
function unreadCause(error: unknown): UnreadCause | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const { status, sso } = error as { status?: unknown; sso?: unknown };
  if (sso === true) return "sso";
  return status === 401 || status === 403 ? "forbidden" : undefined;
}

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
    const tip = await source.branchTip(repo, defaultBranch);
    if (!SHA.test(tip)) throw new Error("The default branch didn't resolve to a commit.");
    list = await source.declineList(repo, tip);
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
    const cause = unreadCause(error);
    return { allowed: false, reason: "unread", ...(cause === undefined ? {} : { cause }) };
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
      if (check.cause === "sso") {
        return "GitHub asks for SAML single sign-on before this token can read the repository's `.lgtmoose.yaml`, so `decline.blocking_by` couldn't be checked: authorize the token for the organization and try again.";
      }
      if (check.cause === "forbidden") {
        return "The token can't read the repository's `.lgtmoose.yaml`, so `decline.blocking_by` couldn't be checked.";
      }
      return "The repository's `.lgtmoose.yaml` couldn't be read just now, so `decline.blocking_by` couldn't be checked; try again.";
    case "invalid":
      return `The repository's \`.lgtmoose.yaml\` on its default branch is invalid (${check.keys.map((key) => `\`${key}\``).join(", ")}), so \`decline.blocking_by\` can't apply until it's fixed.`;
  }
}

/**
 * A `DeclineSource` over the review's GitHub reader (the App's token): the PR read now, the
 * default branch's tip resolved now, and the config at that commit.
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
    async branchTip(_repo, branch) {
      if (reader.branchTip === undefined) throw new Error("This reader can't resolve a branch.");
      return reader.branchTip(target, branch);
    },
    async declineList(_repo, sha) {
      if (reader.fileAt === undefined) throw new Error("This reader can't read the repo config.");
      const config = parseRepoConfigYaml(await reader.fileAt(target, sha, ".lgtmoose.yaml"));
      return config.decline.blocking_by.map((login) => login.toLowerCase());
    },
  };
}
/** The longest a repository's list is kept before it's read again. */
export const DECLINE_LIST_TTL_MS = 60_000;

/**
 * A cache of each repository's list, by repository and the commit it was read at, for at most
 * `ttlMs` (60 s at most), so a busy PR doesn't read the config for every reply. The tip is
 * resolved every time, so a new commit on the default branch is a new key and read at once.
 * Only answers are kept, never failures or invalid configs.
 */
export function declineListCache(
  ttlMs = DECLINE_LIST_TTL_MS,
  now: () => number = () => Date.now(),
): (
  repo: string,
  sha: string,
  read: () => Promise<readonly string[]>,
) => Promise<readonly string[]> {
  const ttl = Math.min(ttlMs, DECLINE_LIST_TTL_MS);
  const kept = new Map<string, { at: number; list: readonly string[] }>();
  return async (repo, sha, read) => {
    const key = `${repo.toLowerCase()}@${sha}`;
    const at = now();
    const hit = kept.get(key);
    if (hit !== undefined && at - hit.at < ttl) return hit.list;
    const list = await read();
    kept.set(key, { at, list });
    return list;
  };
}
