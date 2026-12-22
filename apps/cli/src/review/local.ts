import { execFile } from "node:child_process";
import { basename } from "node:path";
import { promisify } from "node:util";
import { withoutRepoEnv } from "@lgtmoose/git";
import type { PullReader, PullRequest, PullTarget } from "@lgtmoose/pipeline";
import { errorMessage } from "../errors.js";

const exec = promisify(execFile);

/** The branches tried when `--base` isn't given, after the remote's default branch. */
const DEFAULT_BASES = ["origin/main", "origin/master", "main", "master"];

/** How many commit subjects stand in for the description of a branch with several commits. */
const SUBJECT_LIMIT = 50;

/** What a local review covers, for the output. */
export interface LocalReview {
  /** The branch checked out, or `HEAD` when none is. */
  branch: string;
  /** The base as given or found, such as `origin/main`. */
  base: string;
  mergeBase: string;
  /** Files with changes that aren't committed, untracked ones included: not reviewed. */
  uncommittedFiles: number;
}

/** The current branch as the pipeline reads a pull request. */
export interface LocalBranch {
  /** The checkout's top directory, to clone from. */
  root: string;
  /** Stands in for the pull request's name: there's no owner or number. */
  target: PullTarget;
  review: LocalReview;
  reader: PullReader;
}

/**
 * Reads the branch checked out at `dir` as a pull request into `base`, without writing to the
 * checkout or asking a remote. It's read once, so a commit made during the review changes nothing.
 */
export async function readLocalBranch(dir: string, base?: string): Promise<LocalBranch> {
  // The person's own git settings apply here (global ignores and line endings decide what counts
  // as uncommitted), unlike the review's clone. No optional locks: `status` won't write the index.
  const git = async (...args: string[]): Promise<string> => {
    const { stdout } = await exec("git", ["--no-optional-locks", ...args], {
      cwd: dir,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      env: { ...withoutRepoEnv(process.env), LC_ALL: "C", GIT_TERMINAL_PROMPT: "0" },
    });
    return stdout.trimEnd();
  };
  const tryGit = (...args: string[]): Promise<string | undefined> =>
    git(...args).catch(() => undefined);
  const commitOf = (ref: string) =>
    ref.startsWith("-")
      ? Promise.resolve(undefined)
      : tryGit("rev-parse", "--verify", "--quiet", `${ref}^{commit}`);

  let root: string;
  try {
    root = await git("rev-parse", "--show-toplevel");
  } catch (error) {
    throw new Error(`Can't read a git checkout at ${dir}: ${errorMessage(error)}`, {
      cause: error,
    });
  }
  const headSha = await commitOf("HEAD");
  if (headSha === undefined) throw new Error("There are no commits to review yet.");

  const remoteDefault = await tryGit("symbolic-ref", "--short", "refs/remotes/origin/HEAD");
  const candidates =
    base === undefined
      ? [...(remoteDefault === undefined ? [] : [remoteDefault]), ...DEFAULT_BASES]
      : [base];
  let found: { ref: string; sha: string } | undefined;
  for (const ref of candidates) {
    const sha = await commitOf(ref);
    if (sha === undefined) continue;
    found = { ref, sha };
    break;
  }
  if (found === undefined) {
    throw new Error(
      base === undefined
        ? "No base branch found. Name one with --base."
        : `"${base}" isn't a branch or commit in this checkout.`,
    );
  }
  const mergeBase = await tryGit("merge-base", found.sha, headSha);
  if (mergeBase === undefined) {
    throw new Error(
      `HEAD and ${found.ref} have no commit in common here. In a shallow clone, run \`git fetch --unshallow\` first.`,
    );
  }
  if (mergeBase === headSha) {
    throw new Error(
      `Nothing to review: HEAD has no commits that ${found.ref} doesn't. Uncommitted changes aren't reviewed.`,
    );
  }

  const branch = (await tryGit("symbolic-ref", "--short", "--quiet", "HEAD")) ?? "HEAD";
  const range = `${found.sha}..${headSha}`;
  const status = await git("status", "--porcelain", "-z", "--no-renames", "--untracked-files=all");
  const pr: PullRequest = {
    ...(await describe(git, range, branch)),
    author: await git("log", "-1", "--no-show-signature", "--format=%an", headSha),
    headSha,
    headRef: branch,
    baseSha: found.sha,
    baseRef: found.ref,
    state: "open",
    changedLines: await changedLines(git, mergeBase, headSha),
  };
  return {
    root,
    target: { owner: "local", repo: basename(root), number: 0 },
    review: {
      branch,
      base: found.ref,
      mergeBase,
      uncommittedFiles: status.split("\0").filter((entry) => entry !== "").length,
    },
    reader: { pull: async () => pr, comments: async () => [] },
  };
}

type Git = (...args: string[]) => Promise<string>;

/**
 * The title and description a new pull request would start with: a single commit's message, or
 * the branch's name, with its commits' subjects since there's no description yet.
 */
async function describe(
  git: Git,
  range: string,
  branch: string,
): Promise<Pick<PullRequest, "title" | "body">> {
  const log = (format: string) =>
    git(
      "log",
      "--no-show-signature",
      "--no-merges",
      `--max-count=${SUBJECT_LIMIT}`,
      `--format=${format}`,
      range,
    );
  const subjects = (await log("%s")).split("\n");
  if (subjects.length === 1 && subjects[0] !== "") {
    return { title: subjects[0] ?? branch, body: await log("%b") };
  }
  return { title: branch, body: subjects.map((subject) => `- ${subject}`).join("\n") };
}

/** Additions plus deletions, as GitHub counts a pull request's; binary files have none. */
async function changedLines(git: Git, from: string, to: string): Promise<number> {
  const stat = await git("diff", "--numstat", "--no-ext-diff", "--no-textconv", "-M", from, to);
  return stat.split("\n").reduce((sum, line) => {
    const [added, removed] = line.split("\t");
    return sum + (Number(added) || 0) + (Number(removed) || 0);
  }, 0);
}
