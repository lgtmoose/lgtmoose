import { parseArgs } from "node:util";
import {
  REPO_FULL_NAME,
  VERIFY_ENVIRONMENT_LIMITS,
  VERIFY_ENVIRONMENT_NAME,
  VERIFY_VARIABLE_NAME,
  verifyRunsAllowRepo,
  verifyRunsPolicy,
  type DeployConfig,
} from "@lgtmoose/config";
import { CLI, loadDeployConfig } from "../paths.js";
import { isPromptCancel } from "../setup/prompter.js";
import type { SetupFiles } from "../setup/setup.js";
import { errorMessage } from "../errors.js";
import { DotEnvError, parseDotEnv } from "./dotenv.js";
import { VERIFY_RECOVERY_DAYS, type VerifyEnvStore } from "./env-store.js";

/**
 * `lgtmoose verify env set|list|remove` (NIC-1319): the named environments verify runs get. A
 * deployment admin stores each one's variables from a `.env` file or a hidden prompt; values are
 * never echoed, printed or logged, and `list` shows names only. `.lgtmoose.yaml` names an
 * environment, never a value. Not the verifier role, and not `verify_plan`.
 */

/** The prompts `verify env set` asks. Matches @inquirer/prompts, so tests can script them. */
export interface VerifyPrompter {
  /** A variable's name: shown as typed, as names aren't secret. */
  input(options: { message: string; validate?: (value: string) => true | string }): Promise<string>;
  /** A value, read without echo. */
  password(options: { message: string }): Promise<string>;
  confirm(options: { message: string; default?: boolean }): Promise<boolean>;
}

export interface VerifyDeps {
  configPath: string;
  files: Pick<SetupFiles, "exists" | "loadConfig">;
  prompter: VerifyPrompter;
  /** Secrets Manager in the region, or docker compose's `secrets/verify/` directory. */
  store: (where: { region: string } | { secretsDir: string }) => VerifyEnvStore;
  /** Reads `--from-file`. */
  readFile: (path: string) => Promise<string>;
  /** Progress for the person. Never receives a value. */
  out: (text: string) => void;
}

export interface CommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export const VERIFY_HELP = `Usage: lgtmoose verify env <set|list|remove> <owner/repo> [<env>] [options]

Stores the named environments verify runs get: the variables a pull request's app is started
with. On AWS each one is a secret, lgtmoose/verify/<owner>/<repo>/<env>, in the region from
lgtmoose.config.ts; under docker compose, a file in secrets/verify/. .lgtmoose.yaml names an
environment (verify.environment), never a value. Values are read from a file or a hidden
prompt, and never echoed, printed or logged.

Use test or staging credentials only, never production: a verify run starts the pull
request's own, unreviewed code with them.

Commands:
  env set <owner/repo> <env>      Store an environment's variables, replacing any stored before.
                                  The repository must be in verify.repos in lgtmoose.config.ts
  env list <owner/repo>           Show the repository's environments and their variables' names
  env remove <owner/repo> <env>   Delete an environment (on AWS, recoverable for 7 days)

Options:
  --from-file <path>        set: read NAME=value lines from a .env file instead of prompting
  --secrets-dir <dir>       docker compose's verify secrets directory
                            (deploy/compose/secrets/verify), not AWS
  -y, --yes                 Don't ask for confirmation
  -h, --help
`;

/** Said before any value is read, and in the docs. */
export const VERIFY_CREDENTIAL_WARNING = `
Verify environments must hold test or staging credentials, never production ones. A verify run
starts the pull request's own, unreviewed code with these values, so that code can read and
send them anywhere its environment's hosts allow.

`;

class UsageError extends Error {}

/** A problem the person can fix; shown as it is. */
class VerifyError extends Error {}

interface Flags {
  help: boolean;
  yes: boolean;
  fromFile: string | undefined;
  secretsDir: string | undefined;
  positionals: string[];
}

function parseFlags(argv: readonly string[]): Flags {
  try {
    const { values, positionals } = parseArgs({
      args: [...argv],
      allowPositionals: true,
      options: {
        help: { type: "boolean", short: "h" },
        yes: { type: "boolean", short: "y" },
        "from-file": { type: "string" },
        "secrets-dir": { type: "string" },
      },
    });
    return {
      help: values.help === true,
      yes: values.yes === true,
      fromFile: values["from-file"],
      secretsDir: values["secrets-dir"],
      positionals,
    };
  } catch (error) {
    throw new UsageError(errorMessage(error));
  }
}

const ARITY = { set: 4, list: 3, remove: 4 } as const;
type Action = keyof typeof ARITY;

function checkArgs(flags: Flags): { action: Action; repo: string; environment?: string } {
  const [group, action, repo, environment] = flags.positionals;
  if (group !== "env" || !(action === "set" || action === "list" || action === "remove")) {
    throw new UsageError("Use verify env set, verify env list or verify env remove.");
  }
  if (flags.positionals.length !== ARITY[action]) {
    throw new UsageError(
      action === "list"
        ? `verify env list takes the repository: ${CLI} verify env list <owner/repo>.`
        : `verify env ${action} takes the repository and the environment: ${CLI} verify env ${action} <owner/repo> <env>.`,
    );
  }
  if (repo === undefined || !REPO_FULL_NAME.test(repo) || /\/\.{1,2}$/.test(repo)) {
    throw new UsageError("Name the repository as owner/repo, such as acme/web.");
  }
  if (
    action !== "list" &&
    (environment === undefined || !VERIFY_ENVIRONMENT_NAME.test(environment))
  ) {
    throw new UsageError(
      "Environment names are lowercase letters, digits and hyphens, starting with a letter, such as staging.",
    );
  }
  if (flags.fromFile !== undefined && action !== "set") {
    throw new UsageError("--from-file goes with verify env set.");
  }
  return { action, repo, ...(environment === undefined ? {} : { environment }) };
}

async function loadConfig(deps: VerifyDeps): Promise<DeployConfig> {
  const config = await loadDeployConfig(deps.files, deps.configPath);
  if (config === undefined) {
    throw new VerifyError(`No config at ${deps.configPath}. Run ${CLI} setup first.`);
  }
  return config;
}

function storeFor(config: DeployConfig, flags: Flags, deps: VerifyDeps): VerifyEnvStore {
  return deps.store(
    flags.secretsDir === undefined ? { region: config.region } : { secretsDir: flags.secretsDir },
  );
}

/** The variables to store: from `--from-file`, or asked one by one, values hidden. */
async function readVariables(flags: Flags, deps: VerifyDeps): Promise<Record<string, string>> {
  if (flags.fromFile !== undefined) {
    let text: string;
    try {
      text = await deps.readFile(flags.fromFile);
    } catch (error) {
      // The read error names the path, never the contents.
      throw new VerifyError(`Couldn't read ${flags.fromFile}: ${errorMessage(error)}`);
    }
    try {
      return parseDotEnv(text);
    } catch (error) {
      if (error instanceof DotEnvError) {
        throw new VerifyError(`${flags.fromFile}: ${error.message} Nothing stored.`);
      }
      throw error;
    }
  }
  deps.out("Enter each variable's name, then its value (hidden). An empty name finishes.\n");
  // No prototype: `__proto__`, `constructor` and `prototype` are variables like any other.
  const variables = Object.create(null) as Record<string, string>;
  const max = VERIFY_ENVIRONMENT_LIMITS.variables;
  for (;;) {
    const name = (
      await deps.prompter.input({
        message: "Variable name:",
        validate: (value) => {
          const given = value.trim();
          if (given === "") return true;
          // Refused as it's typed: the check after the prompts is for --from-file.
          if (Object.keys(variables).length >= max) {
            return `An environment holds at most ${max} variables. Press Enter to finish.`;
          }
          return VERIFY_VARIABLE_NAME.test(given) && !Object.hasOwn(variables, given)
            ? true
            : "Letters, digits and underscores, not starting with a digit, and not one given already.";
        },
      })
    ).trim();
    if (name === "") break;
    if (Object.keys(variables).length >= max) {
      throw new VerifyError(`An environment holds at most ${max} variables. Nothing stored.`);
    }
    variables[name] = await deps.prompter.password({ message: `Value of ${name}:` });
    if (Object.keys(variables).length === max) {
      deps.out(`That's ${max} variables, the most an environment holds. Press Enter to finish.\n`);
    }
  }
  return variables;
}

async function envSet(
  repo: string,
  environment: string,
  flags: Flags,
  deps: VerifyDeps,
): Promise<string> {
  const config = await loadConfig(deps);
  const policy = verifyRunsPolicy(config);
  if (policy === undefined) {
    throw new VerifyError(
      `Verify runs are off in ${deps.configPath}. Set verify: { enabled: true, repos: ["${repo}"] } ` +
        `there first (see docs/verify.md). Nothing stored.`,
    );
  }
  if (!verifyRunsAllowRepo(policy, repo)) {
    throw new VerifyError(
      `${repo} isn't in verify.repos in ${deps.configPath}, so it can't start verify runs. ` +
        "Add it there first. Nothing stored.",
    );
  }
  const store = storeFor(config, flags, deps);
  const where = store.where(repo, environment);
  deps.out(VERIFY_CREDENTIAL_WARNING);
  if (flags.yes) {
    deps.out("Going on: --yes was given.\n");
  } else {
    const go = await deps.prompter.confirm({
      message: `These are test or staging credentials. Store environment "${environment}" for ${repo}?`,
      default: false,
    });
    if (!go) throw new VerifyError("Nothing stored.");
  }
  const variables = await readVariables(flags, deps);
  const names = Object.keys(variables);
  if (names.length === 0) throw new VerifyError("No variables given. Nothing stored.");
  if (names.length > VERIFY_ENVIRONMENT_LIMITS.variables) {
    throw new VerifyError(
      `An environment holds at most ${VERIFY_ENVIRONMENT_LIMITS.variables} variables. Nothing stored.`,
    );
  }
  if (Buffer.byteLength(JSON.stringify(variables)) > VERIFY_ENVIRONMENT_LIMITS.bytes) {
    throw new VerifyError(
      `The values take more than ${VERIFY_ENVIRONMENT_LIMITS.bytes / 1024} KB. Nothing stored.`,
    );
  }
  const { outcome } = await store.put(repo, environment, variables);
  const verb = { created: "Stored", updated: "Replaced", restored: "Restored and replaced" }[
    outcome
  ];
  return (
    `${verb} environment "${environment}" for ${repo} in ${where}: ` +
    `${names.length} variable${names.length === 1 ? "" : "s"} (${names.join(", ")}). ` +
    "Values aren't shown.\n"
  );
}

async function envList(
  repo: string,
  flags: Flags,
  deps: VerifyDeps,
): Promise<{ stdout: string; stderr: string }> {
  const config = await loadConfig(deps);
  const policy = verifyRunsPolicy(config);
  const store = storeFor(config, flags, deps);
  const all = await store.list(repo);
  const found = all.filter((env) => env.unreadable === undefined);
  // Named, never read: a file an interrupted `set` left may hold values.
  const leftovers = (await store.leftovers?.(repo)) ?? [];
  const stderr = [
    ...all.flatMap((env) =>
      env.unreadable === undefined
        ? []
        : [`Warning: skipped environment "${env.environment}": ${env.unreadable}\n`],
    ),
    ...leftovers.map(
      (file) =>
        `Warning: ${file} is left from an interrupted \`set\` and may hold values: delete it.\n`,
    ),
  ].join("");
  const lines: string[] = [];
  // Only about what's stored: with nothing there, there's nothing for it to be about.
  if (all.length > 0) {
    if (policy === undefined) {
      lines.push(`Verify runs are off in ${deps.configPath}: nothing uses these.`);
    } else if (!verifyRunsAllowRepo(policy, repo)) {
      lines.push(`${repo} isn't in verify.repos: nothing uses these.`);
    }
  }
  if (found.length === 0 && all.length > 0) {
    // Not "none stored": the warnings name what's there.
    lines.push(
      `None of the verify environments stored for ${repo} could be read (${all.length} skipped; see the warnings).`,
    );
    return { stdout: `${lines.join("\n")}\n`, stderr };
  }
  if (found.length === 0) {
    lines.push(`No verify environments stored for ${repo}.`);
    return { stdout: `${lines.join("\n")}\n`, stderr };
  }
  lines.push(`Verify environments for ${repo} (names only; values are never shown):`);
  for (const env of found) {
    const changed =
      env.lastChanged === undefined
        ? ""
        : `, changed ${env.lastChanged.toISOString().slice(0, 10)}`;
    lines.push(`  ${env.environment}: ${variableNames(env)}${changed}`);
  }
  return { stdout: `${lines.join("\n")}\n`, stderr };
}

/** An environment's variables as `list` shows them: names as far as they're known. */
function variableNames(env: { keys: readonly string[]; keyCount: number | undefined }): string {
  const { keys, keyCount } = env;
  if (keys.length === 0) {
    if (keyCount === undefined) return "names unknown";
    if (keyCount === 0) return "no variables";
    return `${keyCount} variable${keyCount === 1 ? "" : "s"}, names unknown`;
  }
  const more = keyCount !== undefined && keyCount > keys.length;
  return `${keys.join(", ")}${more ? `, and ${keyCount - keys.length} more` : ""}`;
}

async function envRemove(
  repo: string,
  environment: string,
  flags: Flags,
  deps: VerifyDeps,
): Promise<string> {
  // Not refused for a repository verify.repos no longer lists: what's left can still go.
  const config = await loadConfig(deps);
  const store = storeFor(config, flags, deps);
  const where = store.where(repo, environment);
  const alreadyScheduled =
    `${where} was already scheduled for deletion by an earlier remove; that schedule still ` +
    `applies (Secrets Manager deletes it ${VERIFY_RECOVERY_DAYS} to 30 days after). ` +
    "Setting it again before then restores it with the new values.\n";
  // Asked only about what's there: nothing to confirm for a name that isn't stored.
  const state = await store.state(repo, environment);
  if (state === "missing") throw new VerifyError(`${where} doesn't exist.`);
  if (state === "scheduled") return alreadyScheduled;
  if (!flags.yes) {
    const go = await deps.prompter.confirm({ message: `Delete ${where}?`, default: false });
    if (!go) throw new VerifyError("Nothing removed.");
  }
  const result = await store.remove(repo, environment, VERIFY_RECOVERY_DAYS);
  switch (result.status) {
    case "missing":
      throw new VerifyError(`${where} doesn't exist.`);
    case "removed":
      return `Deleted ${where}.\n`;
    case "already-scheduled":
      return alreadyScheduled;
    default: {
      const when =
        result.deletionDate === undefined
          ? `in ${VERIFY_RECOVERY_DAYS} days`
          : `on ${result.deletionDate.toISOString().slice(0, 16).replace("T", " ")} UTC`;
      return `Scheduled ${where} for deletion ${when}. Setting it again before then restores it with the new values.\n`;
    }
  }
}

/** `lgtmoose verify`. */
export async function runVerify(
  argv: readonly string[],
  getDeps: () => Promise<VerifyDeps>,
): Promise<CommandResult> {
  let flags: Flags;
  let args: ReturnType<typeof checkArgs>;
  try {
    flags = parseFlags(argv);
    if (flags.help) return { exitCode: 0, stdout: VERIFY_HELP, stderr: "" };
    if (flags.positionals.length === 0) return { exitCode: 1, stdout: "", stderr: VERIFY_HELP };
    args = checkArgs(flags);
  } catch (error) {
    if (error instanceof UsageError) {
      return { exitCode: 1, stdout: "", stderr: `${error.message}\n\n${VERIFY_HELP}` };
    }
    throw error;
  }
  const deps = await getDeps();
  const { action, repo, environment = "" } = args;
  try {
    if (action === "list") return { exitCode: 0, ...(await envList(repo, flags, deps)) };
    const stdout =
      action === "set"
        ? await envSet(repo, environment, flags, deps)
        : await envRemove(repo, environment, flags, deps);
    return { exitCode: 0, stdout, stderr: "" };
  } catch (error) {
    if (isPromptCancel(error)) {
      const nothing = {
        set: "Nothing stored.",
        remove: "Nothing removed.",
        list: "Nothing changed.",
      }[action];
      return { exitCode: 130, stdout: "", stderr: `verify env ${action} cancelled. ${nothing}\n` };
    }
    return {
      exitCode: 1,
      stdout: "",
      stderr: `verify env ${action} failed: ${errorMessage(error)}\n`,
    };
  }
}
