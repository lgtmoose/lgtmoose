import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cloneAtSha, githubCloneUrl } from "@lgtmoose/git";
import { ClaudeCodeHarness } from "@lgtmoose/harness";
import { FileTranscriptStore, githubPullReader, type ReviewDeps } from "@lgtmoose/pipeline";
import { githubRequest } from "../github-request.js";
import { readLocalBranch, type LocalBranch } from "./local.js";
import type { ReviewEnvironmentFactory } from "./review.js";
import { resolveGitHubToken } from "./token.js";

const GITHUB_API = "https://api.github.com";

type Source = Pick<ReviewDeps, "github" | "clone" | "cloneUrl" | "token">;

/** Where a pull request comes from: GitHub over HTTPS. */
async function githubSource(): Promise<Source> {
  const token = await resolveGitHubToken(process.env);
  if (token === undefined) {
    throw new Error(
      "No GitHub token. Set GITHUB_TOKEN or GH_TOKEN, or log in with `gh auth login`.",
    );
  }
  return {
    github: githubPullReader((path) =>
      githubRequest(fetch, GITHUB_API, "GET", path, { jwt: token }),
    ),
    clone: cloneAtSha,
    cloneUrl: (target) => githubCloneUrl(target.owner, target.repo),
    token,
  };
}

/** Where the local branch comes from: a clone of the person's checkout, which is only read. */
function localSource(local: LocalBranch): Source {
  return {
    github: local.reader,
    // A checkout doesn't serve partial clones.
    clone: (options) => cloneAtSha({ ...options, partial: false }),
    cloneUrl: () => local.root,
    token: "",
  };
}

/** The real I/O: the PR or local branch, a temporary checkout and Claude Code on this machine. */
export const defaultReviewEnvironment: ReviewEnvironmentFactory = async (flags) => {
  const local =
    flags.target === undefined
      ? await readLocalBranch(flags.dir ?? process.cwd(), flags.base)
      : undefined;
  const source = local === undefined ? await githubSource() : localSource(local);
  const transcriptDir =
    flags.transcripts ?? (await mkdtemp(join(tmpdir(), "lgtmoose-transcripts-")));
  return {
    transcriptDir,
    ...(local === undefined ? {} : { local }),
    deps: {
      ...source,
      harness: new ClaudeCodeHarness({
        transcripts: new FileTranscriptStore(transcriptDir),
        ...(flags.claude === undefined ? {} : { binaryPath: flags.claude }),
      }),
      workDir: async () => {
        const dir = await mkdtemp(join(tmpdir(), "lgtmoose-review-"));
        return { dir, remove: () => rm(dir, { recursive: true, force: true }) };
      },
      progress: (line) => process.stderr.write(`${line}\n`),
    },
  };
};
