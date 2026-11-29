import { ConfigError, parseDeclineList } from "@lgtmoose/config";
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

/**
 * Why a read failed, when GitHub said: the token was refused (`forbidden`), needs SSO, or the
 * pull request or branch isn't there (`not_found`, permanent). A rate limit, a 5xx or the
 * network says nothing lasting: no cause, so "try again".
 */
export type UnreadCause = "forbidden" | "sso" | "not_found";

/** Which read failed: the pull request, the default branch's ref, or the config. */
export type UnreadStep = "pull" | "branch" | "config";

/** The answer, and when it's no, why. */
export type AuthorDecline =
  | { allowed: true }
  | { allowed: false; reason: "unlisted" | "other_base" }
  | { allowed: false; reason: "unread"; step: UnreadStep; cause?: UnreadCause }
  | { allowed: false; reason: "invalid"; keys: string[] };

/** A commit SHA, as `git/ref` gives it. */
const SHA = /^[0-9a-f]{40}([0-9a-f]{24})?$/;

/**
 * What GitHub's refusal says about why, from an error's `status`, `sso` and `rateLimited`, when
 * it has them. A rate-limited 403 is transient, not a refusal of the token.
 */
function unreadCause(error: unknown, step: UnreadStep): UnreadCause | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const { status, sso, rateLimited } = error as {
    status?: unknown;
    sso?: unknown;
    rateLimited?: unknown;
  };
  if (sso === true) return "sso";
  if (rateLimited === true) return undefined;
  // A missing config is no config, never an error; a missing PR or branch stays missing.
  if (status === 404 && step !== "config") return "not_found";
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
  let step: UnreadStep = "pull";
  try {
    const { baseRef, defaultBranch } = await source.pullBase(repo, number);
    if (baseRef !== defaultBranch) return { allowed: false, reason: "other_base" };
    step = "branch";
    const tip = await source.branchTip(repo, defaultBranch);
    if (!SHA.test(tip)) throw new Error("The default branch didn't resolve to a commit.");
    step = "config";
    list = await source.declineList(repo, tip);
  } catch (error) {
    log?.("decline.blocking_by unread", {
      repo,
      step,
      error: error instanceof Error ? error.message : String(error),
    });
    if (error instanceof ConfigError) {
      return {
        allowed: false,
        reason: "invalid",
        keys: error.issues.map((issue) => issue.path || "(root)"),
      };
    }
    const cause = unreadCause(error, step);
    return {
      allowed: false,
      reason: "unread",
      step,
      ...(cause === undefined ? {} : { cause }),
    };
  }
  return list.includes(author.toLowerCase())
    ? { allowed: true }
    : { allowed: false, reason: "unlisted" };
}

/** What each read is, for a refusal. */
const READS: Record<UnreadStep, string> = {
  pull: "this pull request",
  branch: "the repository's default branch",
  config: "the repository's `.lgtmoose.yaml`",
};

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
    case "unread": {
      const what = READS[check.step];
      if (check.cause === "sso") {
        return `GitHub asks for SAML single sign-on before this token can read ${what}, so \`decline.blocking_by\` couldn't be checked: authorize the token for the organization and try again.`;
      }
      if (check.cause === "not_found") {
        return `GitHub didn't find ${what}, so \`decline.blocking_by\` couldn't be checked.`;
      }
      if (check.cause === "forbidden") {
        return `The token can't read ${what}, so \`decline.blocking_by\` couldn't be checked.`;
      }
      return `${what.charAt(0).toUpperCase()}${what.slice(1)} couldn't be read just now, so \`decline.blocking_by\` couldn't be checked; try again.`;
    }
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
      // Validated on its own: a problem elsewhere in the file doesn't refuse the author.
      return parseDeclineList(await reader.fileAt(target, sha, ".lgtmoose.yaml"));
    },
  };
}
/** The longest a repository's list is kept before it's read again. */
export const DECLINE_LIST_TTL_MS = 60_000;

/** The most lists a cache keeps; the oldest goes first. */
export const DECLINE_LIST_ENTRIES = 500;

/**
 * A cache of each repository's list, by repository and the commit it was read at, for at most
 * `ttlMs` (60 s at most), so a busy PR doesn't read the config for every reply. The tip is
 * resolved every time, so a new commit on the default branch is a new key and read at once.
 * Only answers are kept, never failures or invalid configs. Expired entries go when they're
 * looked at, and at most `entries` are kept.
 */
export function declineListCache(
  ttlMs = DECLINE_LIST_TTL_MS,
  now: () => number = () => Date.now(),
  entries = DECLINE_LIST_ENTRIES,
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
    if (hit !== undefined) kept.delete(key);
    const list = await read();
    kept.delete(key);
    kept.set(key, { at, list });
    // The oldest first (a Map keeps insertion order): expired ones, then any over the cap.
    for (const [old, entry] of kept) {
      if (kept.size <= entries && at - entry.at < ttl) break;
      kept.delete(old);
    }
    return list;
  };
}
