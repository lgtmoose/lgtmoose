import { spawn as nodeSpawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { REPO_ROOT } from "../paths.js";

/** Outputs by stack name, as `cdk deploy --outputs-file` writes them. */
export type StackOutputs = Record<string, Record<string, string> | undefined>;

export interface DeployOptions {
  /** Stack names, or "all". */
  stacks: readonly string[] | "all";
  /** Skip the stacks these depend on (`cdk deploy --exclusively`). */
  exclusively?: boolean;
  /** Ask before IAM or security group changes that widen access. */
  askToApprove: boolean;
  context?: Readonly<Record<string, string>>;
}

/** The CDK commands deploy and destroy run. Tests fake it; the real one runs the CDK CLI. */
export interface Cdk {
  /** `account` and the runner's region name the environment, so the CDK doesn't synthesize. */
  bootstrap(account: string): Promise<void>;
  deploy(options: DeployOptions): Promise<StackOutputs>;
  /**
   * Creates a change set for one stack from this checkout without executing it
   * (`cdk deploy --method prepare-change-set`), so the CLI can read what the deploy would do.
   * The CDK creates none when the stack's template and parameters haven't changed.
   */
  prepareChangeSet(options: { stack: string; changeSetName: string }): Promise<void>;
  destroyAll(context?: Readonly<Record<string, string>>): Promise<void>;
}

function contextArgs(context: Readonly<Record<string, string>> = {}): string[] {
  return Object.entries(context).flatMap(([key, value]) => ["-c", `${key}=${value}`]);
}

export function deployArgs(options: DeployOptions, outputsFile: string): string[] {
  return [
    "deploy",
    ...(options.stacks === "all" ? ["--all"] : options.stacks),
    ...(options.exclusively ? ["--exclusively"] : []),
    "--require-approval",
    options.askToApprove ? "broadening" : "never",
    "--outputs-file",
    outputsFile,
    ...contextArgs(options.context),
  ];
}

export function prepareChangeSetArgs(options: { stack: string; changeSetName: string }): string[] {
  // Nothing is executed, so there is nothing to approve.
  return [
    "deploy",
    options.stack,
    "--exclusively",
    "--method",
    "prepare-change-set",
    "--change-set-name",
    options.changeSetName,
    "--require-approval",
    "never",
  ];
}

export function destroyArgs(context?: Readonly<Record<string, string>>): string[] {
  // --force skips the CDK's own y/N prompt: destroy has already asked.
  return ["destroy", "--all", "--force", ...contextArgs(context)];
}

type Spawn = typeof nodeSpawn;

export interface CdkRunnerOptions {
  /** Absolute path of lgtmoose.config.ts; the CDK app loads it through LGTMOOSE_CONFIG. */
  configPath: string;
  region: string;
  cdkDir?: string;
  spawn?: Spawn;
}

/** Runs the CDK CLI from infra/cdk with this terminal, so its progress and prompts show. */
export function createCdk(options: CdkRunnerOptions): Cdk {
  const cdkDir = options.cdkDir ?? join(REPO_ROOT, "infra/cdk");
  const spawn = options.spawn ?? nodeSpawn;
  const cdkBin = join(cdkDir, "node_modules/aws-cdk/bin/cdk");

  function run(args: string[], cwd = cdkDir): Promise<void> {
    if (!existsSync(cdkBin)) {
      return Promise.reject(
        new Error(`The CDK CLI isn't installed at ${cdkBin}. Run pnpm install.`),
      );
    }
    // cdk.json runs the app with tsx, so the workspace's bins must be on PATH.
    const bins = [join(cdkDir, "node_modules/.bin"), join(REPO_ROOT, "node_modules/.bin")];
    const env = {
      ...process.env,
      LGTMOOSE_CONFIG: options.configPath,
      AWS_REGION: options.region,
      AWS_DEFAULT_REGION: options.region,
      PATH: [...bins, process.env.PATH ?? ""].join(delimiter),
    };
    return new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [cdkBin, ...args], {
        cwd,
        env,
        stdio: "inherit",
      });
      child.on("error", reject);
      child.on("exit", (code, signal) => {
        if (code === 0) resolve();
        else reject(new Error(`cdk ${args[0] ?? ""} failed (${signal ?? `exit code ${code}`}).`));
      });
    });
  }

  return {
    // The CDK synthesizes the app whenever cdk.json names one, even with an explicit
    // environment, so bootstrap from a directory without it.
    bootstrap: (account) => run(["bootstrap", `aws://${account}/${options.region}`], tmpdir()),
    async deploy(deployOptions) {
      const dir = await mkdtemp(join(tmpdir(), "lgtmoose-"));
      const outputsFile = join(dir, "outputs.json");
      try {
        await run(deployArgs(deployOptions, outputsFile));
        return JSON.parse(await readFile(outputsFile, "utf8")) as StackOutputs;
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
    prepareChangeSet: (prepareOptions) => run(prepareChangeSetArgs(prepareOptions)),
    destroyAll: (context) => run(destroyArgs(context)),
  };
}
