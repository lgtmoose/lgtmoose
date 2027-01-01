import type { CiSignal } from "./ci.js";

/** One pull request to review. */
export interface PullTarget {
  owner: string;
  repo: string;
  number: number;
}

/** What the dry run reads from GitHub. Tests pass a fake. */
export interface PullReader {
  pull(target: PullTarget): Promise<PullRequest>;
  /** Comments on the PR's conversation and on its diff, oldest first, up to `limit` of each. */
  comments(target: PullTarget, limit: number): Promise<PullComment[]>;
  /**
   * One of the PR's reviews: its state (APPROVED, CHANGES_REQUESTED, COMMENTED, DISMISSED or
   * PENDING) and the commit it was submitted on. Optional: the dry run doesn't need it.
   */
  review?(target: PullTarget, reviewId: number): Promise<{ state: string; commitId: string }>;
  /**
   * A file's text at a commit (the contents API); undefined when there's no such file. For the
   * repo config at the base before anything is cloned (`review.trigger`). Optional: without it,
   * every run reviews.
   */
  fileAt?(target: PullTarget, sha: string, path: string): Promise<string | undefined>;
  /**
   * The merge base of a base commit and a head (NIC-2363): at the same head, the PR's diff changes
   * only with it. Optional: without it, another base counts as another diff.
   */
  mergeBase?(target: PullTarget, baseSha: string, headSha: string): Promise<string>;
  /**
   * The commit a branch points at now (its tip), for reading `decline.blocking_by` at the
   * default branch as it is when it's checked (NIC-1203). Optional: without it, nobody is listed.
   */
  branchTip?(target: PullTarget, branch: string): Promise<string>;
  /**
   * The checks on a commit, for `review.wait_for_checks` (NIC-1078): each check run's latest
   * attempt and each commit status's latest state. Optional: without it, no run waits for CI.
   */
  checksAt?(target: PullTarget, sha: string): Promise<HeadChecks>;
  /**
   * The names of the status checks a branch requires to merge: from its rulesets (the rules API)
   * and its classic branch protection, as far as they can be read without `administration`.
   * For a PR's, ask for `requiredChecksBranch`.
   */
  requiredChecks?(target: PullTarget, branch: string): Promise<string[]>;
  /**
   * Failing checks, and required checks that have not passed, at a commit, with the output a
   * reviewer can cite (NIC-1240): title, summary and annotations, and a failed commit status's
   * description. Not used while waiting for CI. Optional: without it, a review has no CI evidence.
   */
  ciEvidence?(target: PullTarget, sha: string, required: readonly string[]): Promise<CiSignal[]>;
  /**
   * Verified GitHub accounts (`author` / `committer`) across commits on the pull request, used for
   * active-contributor billing attribution (`NIC-1553`). Optional: defaults to PR author / push actor.
   */
  commitAuthors?(target: PullTarget): Promise<readonly PullCommitAuthor[]>;
}

/** GitHub user metadata attached to a pull request commit. */
export interface PullCommitAuthor {
  login: string;
  userId?: number;
  type?: string;
}

/** A commit's CI as `checksAt` reads it. */
export interface HeadChecks {
  /** Check runs, the latest attempt of each name. */
  runs: readonly {
    name: string;
    /** queued, in_progress, completed, waiting, requested or pending. */
    status: string;
    /** When completed: success, failure, neutral, cancelled, skipped, timed_out, action_required or stale. */
    conclusion: string | undefined;
  }[];
  /** Commit statuses, the latest of each context: success, pending, failure or error. */
  statuses: readonly { context: string; state: string }[];
}

export interface PullRequest {
  title: string;
  body: string;
  author: string;
  /**
   * The author's numeric GitHub user ID (`user.id`), when GitHub gave it: unlike the login, it
   * never changes. Personal credentials are keyed by it (NIC-1230).
   */
  authorId?: number;
  /** Whether the author is a bot (an App's account or a `[bot]` login) or a person. */
  authorType?: "bot" | "human";
  /**
   * The author's account type as GitHub gave it, such as `User`. Left out when it gave none, where
   * `authorType` guesses from the login (NIC-1987).
   */
  authorAccountType?: string;
  /**
   * Whether the PR's head is in another repository than its base (a fork; a deleted head
   * repository counts), when GitHub named the base repository.
   */
  fromFork?: boolean;
  /** The author's relationship to the repository (`author_association`), when GitHub gave it. */
  association?: string;
  /**
   * Whether the repository is private (`base.repo.private`), when GitHub gave it. Unknown is
   * treated as public wherever it matters, such as how much of a linked ticket the summary shows.
   */
  repoPrivate?: boolean;
  headSha: string;
  headRef: string;
  baseSha: string;
  baseRef: string;
  /**
   * The branch the PR's stack is based on (`stack.base.ref`), when GitHub gave one: `baseRef` is
   * then the parent PR's branch. Only for `requiredChecksBranch`. It grants nothing: config and
   * `decline.blocking_by` go by `baseRef`.
   */
  stackBaseRef?: string;
  /**
   * The repository's default branch (`base.repo.default_branch`), when GitHub gave it. Settings
   * only the default branch may grant, such as `decline.blocking_by`, apply only to a PR based on
   * it, so retargeting a PR to a branch of one's own grants nothing (NIC-1203).
   */
  defaultBranch?: string;
  state: string;
  /** The PR's label names as GitHub has them now, when it gave them. */
  labels?: string[];
  /** Whether the PR is a draft. GitHub's reader gives true when GitHub didn't say. */
  draft?: boolean;
  /**
   * The lines the PR changes, additions plus deletions as GitHub counts them, when it said: how
   * large it is (NIC-1643).
   */
  changedLines?: number;
  /** Number of files changed in the PR (`changed_files`), when GitHub said. */
  changedFiles?: number;
  /** Base repository size in kilobytes (`base.repo.size`), when GitHub said. */
  repoSizeKb?: number;
}

/**
 * The branch whose required checks a PR must pass to merge (NIC-2367): its stack's base when it's
 * in a stack, since GitHub applies that branch's rules to every PR in it, else its own base.
 */
export function requiredChecksBranch(pr: Pick<PullRequest, "baseRef" | "stackBaseRef">): string {
  return pr.stackBaseRef ?? pr.baseRef;
}

export interface PullComment {
  /** GitHub's ID for the comment (a review comment's for comments on the diff). */
  id?: number;
  author: string;
  body: string;
  /** Set for comments on the diff. */
  path?: string;
  /** The line on the PR's current diff; undefined when the comment is outdated or general. */
  line?: number;
  startLine?: number;
  side?: "LEFT" | "RIGHT";
  /** Whether a bot (an App) or a person wrote it, as GitHub says. */
  authorType?: "bot" | "human";
  /**
   * The author's relationship to the repository, as GitHub reports it on the comment
   * (`author_association`: OWNER, MEMBER, COLLABORATOR, CONTRIBUTOR, NONE…).
   */
  association?: string;
  /** For a reply on the diff: the ID of the comment it replies to (its thread's first one). */
  inReplyTo?: number;
  /** The GitHub App that posted it, when one did (`performed_via_github_app.id`). */
  viaAppId?: number;
  /** Its page on GitHub. */
  url?: string;
}
