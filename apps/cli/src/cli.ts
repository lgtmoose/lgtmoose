import { parseArgs } from "node:util";
import type { AuthDeps } from "./auth/auth.js";
import type { DeployDeps } from "./deploy/deploy.js";
import type { FeedbackDeps } from "./feedback/feedback.js";
import type { FindingsDeps } from "./findings/findings.js";
import type { LearningsDeps } from "./learnings/learnings.js";
import type { MigrateDeps } from "./migrate/migrate.js";
import type { ReviewEnvironmentFactory } from "./review/review.js";
import type { SetupDeps } from "./setup/setup.js";
import type { VerifyDeps } from "./verify/verify.js";

export const VERSION = "0.0.0";

/** Every command, with the one-line summary help shows. */
export const COMMANDS = {
  setup: "Create the GitHub App and write lgtmoose.config.ts",
  auth: "Store a model provider's credential: claude, codex, grok-build, bedrock, api-key, linear, list, remove",
  deploy: "Deploy every CDK stack and point the App's webhook at it",
  destroy: "Remove the stacks; keeps the database snapshots and bucket unless --purge",
  review:
    "Review one PR or the current branch and print the result: owner/repo#123 --dry-run, --local",
  feedback: "Acceptance of findings per rule category: report, export-declined",
  findings: "A PR's open findings for an agent, and answers: owner/repo#123, ack <id> fixed",
  runs: "A PR's review runs and what each decided: owner/repo#123",
  plan: "The verification plan for a PR's head, for an agent: owner/repo#123 --format md",
  settings: "Runtime settings, changed without a redeploy: list, get, set, unset",
  learnings: "Learn from a repository's review history: bootstrap --repo owner/name",
  migrate: "Move people's Claude tokens to the personal provider's name: person-secrets",
  verify:
    "Verify runs' named environments, test or staging values only: env set, list, remove, var set, var unset",
} as const;

export type Command = keyof typeof COMMANDS;

export function helpText(): string {
  const width = Math.max(...Object.keys(COMMANDS).map((name) => name.length));
  const lines = Object.entries(COMMANDS).map(
    ([name, summary]) => `  ${name.padEnd(width)}  ${summary}`,
  );
  return ["Usage: lgtmoose <command> [options]", "", "Commands:", ...lines, ""].join("\n");
}

export interface RunResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface RunOptions {
  /** Builds setup's I/O. Tests pass fakes; by default it's AWS, GitHub and a real terminal. */
  setupDeps?: () => Promise<SetupDeps>;
  /** Builds auth's I/O, the same way. */
  authDeps?: () => Promise<AuthDeps>;
  /** Builds deploy and destroy's I/O, the same way. */
  deployDeps?: () => Promise<DeployDeps>;
  /** Builds the review dry run's I/O from its flags: GitHub, git and Claude Code by default. */
  reviewEnvironment?: ReviewEnvironmentFactory;
  /** Builds feedback's I/O: the deploy config, AWS, GitHub and the disk by default. */
  feedbackDeps?: () => Promise<FeedbackDeps>;
  /** Builds findings' I/O: the deploy config, CloudFormation, GitHub's token and fetch. */
  findingsDeps?: () => Promise<FindingsDeps>;
  /** Builds learnings' I/O: the deploy config, CloudFormation and S3 by default. */
  learningsDeps?: () => Promise<LearningsDeps>;
  /** Builds migrate's I/O: the deploy config and Secrets Manager by default. */
  migrateDeps?: () => Promise<MigrateDeps>;
  /** Builds verify's I/O: the deploy config, a terminal and Secrets Manager by default. */
  verifyDeps?: () => Promise<VerifyDeps>;
}

export async function run(argv: readonly string[], options: RunOptions = {}): Promise<RunResult> {
  // Commands own their flags, so hand them everything after the command name. Imported lazily
  // so `--help` doesn't load the AWS SDK.
  if (argv[0] === "setup") {
    const { runSetup } = await import("./setup/setup.js");
    const getDeps =
      options.setupDeps ?? (async () => (await import("./setup/deps.js")).defaultSetupDeps());
    return runSetup(argv.slice(1), getDeps);
  }
  if (argv[0] === "auth") {
    const { runAuth } = await import("./auth/auth.js");
    const getDeps =
      options.authDeps ?? (async () => (await import("./auth/deps.js")).defaultAuthDeps());
    return runAuth(argv.slice(1), getDeps);
  }
  if (argv[0] === "deploy" || argv[0] === "destroy") {
    const { runDeploy, runDestroy } = await import("./deploy/deploy.js");
    const getDeps =
      options.deployDeps ?? (async () => (await import("./deploy/deps.js")).defaultDeployDeps());
    return (argv[0] === "deploy" ? runDeploy : runDestroy)(argv.slice(1), getDeps);
  }

  if (argv[0] === "review") {
    const { runReviewCommand } = await import("./review/review.js");
    const environment: ReviewEnvironmentFactory =
      options.reviewEnvironment ??
      (async (flags) => (await import("./review/deps.js")).defaultReviewEnvironment(flags));
    return runReviewCommand(argv.slice(1), environment);
  }

  if (argv[0] === "feedback") {
    const { runFeedback } = await import("./feedback/feedback.js");
    const getDeps =
      options.feedbackDeps ??
      (async () => (await import("./feedback/deps.js")).defaultFeedbackDeps());
    return runFeedback(argv.slice(1), getDeps);
  }

  if (argv[0] === "runs") {
    const { runRuns } = await import("./findings/findings.js");
    const getDeps =
      options.findingsDeps ??
      (async () => (await import("./findings/deps.js")).defaultFindingsDeps());
    return runRuns(argv.slice(1), getDeps);
  }

  if (argv[0] === "plan") {
    const { runPlan } = await import("./findings/findings.js");
    const getDeps =
      options.findingsDeps ??
      (async () => (await import("./findings/deps.js")).defaultFindingsDeps());
    return runPlan(argv.slice(1), getDeps);
  }

  if (argv[0] === "settings") {
    const { runSettings } = await import("./settings/settings.js");
    const getDeps =
      options.findingsDeps ??
      (async () => (await import("./findings/deps.js")).defaultFindingsDeps());
    return runSettings(argv.slice(1), getDeps);
  }

  if (argv[0] === "findings") {
    const { runFindings } = await import("./findings/findings.js");
    const getDeps =
      options.findingsDeps ??
      (async () => (await import("./findings/deps.js")).defaultFindingsDeps());
    return runFindings(argv.slice(1), getDeps);
  }

  if (argv[0] === "learnings") {
    const { runLearnings } = await import("./learnings/learnings.js");
    const getDeps =
      options.learningsDeps ??
      (async () => (await import("./learnings/deps.js")).defaultLearningsDeps());
    return runLearnings(argv.slice(1), getDeps);
  }

  if (argv[0] === "migrate") {
    const { runMigrate } = await import("./migrate/migrate.js");
    const getDeps =
      options.migrateDeps ?? (async () => (await import("./migrate/deps.js")).defaultMigrateDeps());
    return runMigrate(argv.slice(1), getDeps);
  }

  if (argv[0] === "verify") {
    const { runVerify } = await import("./verify/verify.js");
    const getDeps =
      options.verifyDeps ?? (async () => (await import("./verify/deps.js")).defaultVerifyDeps());
    return runVerify(argv.slice(1), getDeps);
  }

  const { values, positionals } = parseArgs({
    args: [...argv],
    allowPositionals: true,
    strict: false,
    options: {
      help: { type: "boolean", short: "h" },
      version: { type: "boolean", short: "v" },
    },
  });

  if (values.version) {
    return { exitCode: 0, stdout: `${VERSION}\n`, stderr: "" };
  }

  const [command] = positionals;
  if (values.help || command === undefined) {
    return { exitCode: 0, stdout: helpText(), stderr: "" };
  }

  if (!(command in COMMANDS)) {
    return {
      exitCode: 1,
      stdout: "",
      stderr: `Unknown command "${command}".\n\n${helpText()}`,
    };
  }

  // Every command is handled above when it comes first, so options came before it.
  return {
    exitCode: 1,
    stdout: "",
    stderr: `Put options after the command: lgtmoose ${command} --help\n`,
  };
}
