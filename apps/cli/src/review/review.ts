import { randomUUID } from "node:crypto";
import { parseArgs } from "node:util";
import { ConfigError } from "@lgtmoose/config";
import { GitHubRequestError } from "../github-request.js";
import { formatJson, formatText, terminalSafe } from "./output.js";
import { runReview, type ReviewDeps } from "@lgtmoose/pipeline";
import type { LocalBranch } from "./local.js";
import { parseTarget, type PullTarget } from "./target.js";
import { errorMessage } from "../errors.js";

export const REVIEW_HELP = `Usage: lgtmoose review <owner/repo#123 | PR URL> --dry-run [options]
       lgtmoose review --local [--base <ref>] [options]

Reviews one pull request on this machine and prints what LGTMoose would post: the findings,
the decision and the summary comment. Nothing is posted to GitHub.

It reads the PR with GITHUB_TOKEN, GH_TOKEN or \`gh auth token\`, clones it into a temporary
directory, and runs Claude Code here with a model credential from the environment:
CLAUDE_CODE_OAUTH_TOKEN (from \`claude setup-token\`), ANTHROPIC_API_KEY, or Bedrock or Vertex
settings. A \`claude login\` session isn't used: each run gets a fresh, empty Claude home.

With --local it reviews the commits on the current branch instead, before there's a pull
request: what they change since the merge base with the base branch, by the base branch's own
.lgtmoose.yaml and conventions. It needs no GitHub token, reads nothing from GitHub and doesn't
fetch, so the base is as this checkout last saw it. Uncommitted changes aren't reviewed; the
output counts them. Nothing is recorded, and the result never counts for a pull request.

Options:
  --dry-run             Required for a pull request: posting reviews comes with the review workflow
  --local               Review the current branch's commits, with no pull request
  --base <ref>          The branch to compare with; implies --local (default: origin's default
                        branch, else main or master)
  --dir <path>          The checkout --local reviews (default: the current directory)
  --json                Print the result as JSON, for scripts
  --model <name>        Reviewer model, passed to Claude Code (default: sonnet).
                        The summary's walkthrough always runs on haiku
  --timeout <minutes>   Time limit for each batch's model run, after setup (default: 15)
  --transcripts <dir>   Where to save run transcripts (default: a new temporary directory)
  --claude <path>       The claude binary (default: claude on PATH)
  -h, --help

Exit codes: 0 when the review is complete, 2 when it isn't (a batch failed, or new code or a
lockfile change was skipped and needs a person), 1 on errors.

Behind an HTTPS proxy, set NODE_USE_ENV_PROXY=1 so the GitHub API calls use HTTPS_PROXY too
(git and Claude Code already do).
`;

/** What the command needs to build its I/O: the parsed flags. */
export interface ReviewCommandFlags {
  /** The pull request; undefined for a review of the local branch. */
  target: PullTarget | undefined;
  /** For a local review: `--base` and `--dir`, when given. */
  base?: string | undefined;
  dir?: string | undefined;
  json: boolean;
  model: string;
  timeoutMs: number;
  transcripts: string | undefined;
  claude: string | undefined;
}

/** The dry run's I/O, built once the flags are known. */
export interface ReviewEnvironment {
  deps: ReviewDeps;
  /** Where transcripts are saved, for the output. */
  transcriptDir: string;
  /** The local branch under review, when the flags name no pull request. */
  local?: LocalBranch;
}

export type ReviewEnvironmentFactory = (flags: ReviewCommandFlags) => Promise<ReviewEnvironment>;

export interface CommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

class UsageError extends Error {}

const DEFAULT_MODEL = "sonnet";
/** Claude Code's default for the fast tier, which the workflow writes the walkthrough on. */
const WALKTHROUGH_MODEL = "haiku";
const DEFAULT_TIMEOUT_MINUTES = 15;

function parseFlags(argv: readonly string[]): ReviewCommandFlags | "help" {
  let parsed;
  try {
    parsed = parseArgs({
      args: [...argv],
      strict: true,
      allowPositionals: true,
      options: {
        "dry-run": { type: "boolean" },
        local: { type: "boolean" },
        base: { type: "string" },
        dir: { type: "string" },
        json: { type: "boolean" },
        model: { type: "string" },
        timeout: { type: "string" },
        transcripts: { type: "string" },
        claude: { type: "string" },
        help: { type: "boolean", short: "h" },
      },
    });
  } catch (error) {
    throw new UsageError(errorMessage(error));
  }
  const { values, positionals } = parsed;
  if (values.help) return "help";
  const local = values.local === true || values.base !== undefined;
  if (local && positionals.length > 0) {
    throw new UsageError("--local and --base review the current branch: leave out the PR.");
  }
  if (!local && values.dir !== undefined) throw new UsageError("--dir goes with --local.");
  const target = local ? undefined : pullTarget(positionals, values["dry-run"] === true);
  const minutes = values.timeout === undefined ? DEFAULT_TIMEOUT_MINUTES : Number(values.timeout);
  if (!Number.isFinite(minutes) || minutes <= 0 || minutes > 120) {
    throw new UsageError("--timeout is minutes per batch, from 1 to 120.");
  }
  const model = values.model ?? DEFAULT_MODEL;
  if (!/^[\w.:@/[\]-]+$/.test(model)) throw new UsageError(`"${model}" isn't a model name.`);
  return {
    target,
    ...(local ? { base: values.base, dir: values.dir } : {}),
    json: values.json === true,
    model,
    timeoutMs: Math.round(minutes * 60_000),
    transcripts: values.transcripts,
    claude: values.claude,
  };
}

function pullTarget(positionals: readonly string[], dryRun: boolean): PullTarget {
  if (positionals.length !== 1) {
    throw new UsageError(
      "Give one pull request, like owner/repo#123 or its URL, or --local for the current branch.",
    );
  }
  const target = parseTarget(positionals[0] ?? "");
  if (target === undefined) {
    throw new UsageError(
      `"${positionals[0]}" isn't a pull request. Use owner/repo#123 or its URL.`,
    );
  }
  if (!dryRun) {
    throw new UsageError(
      "Posting reviews isn't built yet. Pass --dry-run to see what would be posted.",
    );
  }
  return target;
}

/** Why the run stopped, in words that don't leak a token. */
function failureText(error: unknown): string {
  if (error instanceof GitHubRequestError) {
    const hint =
      error.status === 401 || error.status === 404
        ? " Check that the token can read this repository."
        : "";
    return `${error.message}${hint}`;
  }
  if (error instanceof ConfigError) return error.message;
  return errorMessage(error);
}

/** `lgtmoose review`: a dry run of the whole review for one PR, or for the local branch. */
export async function runReviewCommand(
  argv: readonly string[],
  environment: ReviewEnvironmentFactory,
): Promise<CommandResult> {
  let flags: ReviewCommandFlags | "help";
  try {
    flags = parseFlags(argv);
  } catch (error) {
    if (error instanceof UsageError) {
      return { exitCode: 1, stdout: "", stderr: `${error.message}\n\n${REVIEW_HELP}` };
    }
    throw error;
  }
  if (flags === "help") return { exitCode: 0, stdout: REVIEW_HELP, stderr: "" };

  try {
    const { deps, transcriptDir, local } = await environment(flags);
    const target = flags.target ?? local?.target;
    if (target === undefined) throw new Error("There's no pull request or local branch to review.");
    const report = await runReview(deps, {
      target,
      model: flags.model,
      batchTimeoutMs: flags.timeoutMs,
      runId: randomUUID(),
      walkthrough: { model: WALKTHROUGH_MODEL },
    });
    return {
      exitCode: report.complete ? 0 : 2,
      stdout: (flags.json ? formatJson : formatText)(report, transcriptDir, local?.review),
      stderr: "",
    };
  } catch (error) {
    return { exitCode: 1, stdout: "", stderr: `${terminalSafe(failureText(error))}\n` };
  }
}
