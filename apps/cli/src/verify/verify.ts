import { parseArgs } from "node:util";
import { join } from "node:path";
import {
  REPO_FULL_NAME,
  VERIFY_ENVIRONMENT_LIMITS,
  VERIFY_ENVIRONMENT_NAME,
  VERIFY_LOGIN_PREFIX,
  VERIFY_VARIABLE_NAME,
  verifyRunsAllowRepo,
  verifyRunsPolicy,
  type DeployConfig,
} from "@lgtmoose/config";
import {
  DotEnvError,
  VERIFY_RECOVERY_DAYS,
  parseDotEnv,
  putVerifyEnvironment,
  putVerifyVariable,
  type StoredVerifyEnvironment,
  type StoredVerifySecret,
  type StoredVerifySetting,
  type VerifyEnvStore,
  type VerifySecretStore,
  type VerifySettingStore,
} from "@lgtmoose/verify-environments";
import { CLI, loadDeployConfig } from "../paths.js";
import { isPromptCancel } from "../setup/prompter.js";
import type { SetupFiles } from "../setup/setup.js";
import { errorMessage } from "../errors.js";

/**
 * `lgtmoose verify env set|list|remove` (NIC-1319): the named environments verify runs get. A
 * deployment admin stores each one's variables from a `.env` file or a hidden prompt; values are
 * never echoed, printed or logged, and `list` shows names only. `.lgtmoose.yaml` names an
 * environment, never a value. Not the verifier role, and not `verify_plan`.
 *
 * `lgtmoose verify env var set|unset` (NIC-1910) stores one variable at a time beside the
 * environment's own secret: a setting, a public value that `list` shows, or with `--secret` a
 * secret variable, whose value is read only from a hidden prompt or stdin, never from argv.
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
  /**
   * The stores for settings and secret variables: SSM Parameter Store and Secrets Manager in the
   * region, or docker compose's settings directory and `secrets/verify/`.
   */
  variableStores: (where: { region: string } | { secretsDir: string; settingsDir: string }) => {
    settings: VerifySettingStore;
    secrets: VerifySecretStore;
  };
  /** Reads `--from-file`. */
  readFile: (path: string) => Promise<string>;
  /** Reads `--value-stdin`: all of stdin. */
  readStdin: () => Promise<string>;
  /** Whether stdin is a terminal, where `--value-stdin` would echo the value as it's typed. */
  stdinIsTerminal: () => boolean;
  /** Progress for the person. Never receives a value. */
  out: (text: string) => void;
}

export interface CommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export const VERIFY_HELP = `Usage: lgtmoose verify env <set|list|remove> <owner/repo> [<env>] [options]
       lgtmoose verify env var <set|unset> <owner/repo> <env> <NAME> [options]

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
  env list <owner/repo>           Show the repository's environments: their variables' names,
                                  and settings with their values
  env remove <owner/repo> <env>   Delete an environment (on AWS, recoverable for 7 days)
  env var set <owner/repo> <env> <NAME>
                                  Store one variable, replacing it if it's there: a setting
                                  (a public value, shown by list), or with --secret a secret
                                  variable. VERIFY_LOGIN_ variables are always --secret.
                                  The repository must be in verify.repos
  env var unset <owner/repo> <env> <NAME>
                                  Delete one setting or secret variable (a secret on AWS is
                                  recoverable for 7 days)

Options:
  --from-file <path>        set: read NAME=value lines from a .env file instead of prompting
  --secret                  var set: store a secret variable, not a setting
  --value <value>           var set: a setting's value. Never for --secret: a command line
                            ends up in shell history
  --value-stdin             var set: read the value piped in on stdin (one trailing newline
                            is dropped); needs --yes. Refused when stdin is a terminal
  --secrets-dir <dir>       docker compose's verify secrets directory
                            (deploy/compose/secrets/verify), not AWS
  --settings-dir <dir>      docker compose's verify settings directory, with --secrets-dir
                            (default: settings/verify beside its secrets/ directory, such as
                            deploy/compose/settings/verify)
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
  settingsDir: string | undefined;
  secret: boolean;
  value: string | undefined;
  valueStdin: boolean;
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
        "settings-dir": { type: "string" },
        secret: { type: "boolean" },
        value: { type: "string" },
        "value-stdin": { type: "boolean" },
      },
    });
    return {
      help: values.help === true,
      yes: values.yes === true,
      fromFile: values["from-file"],
      secretsDir: values["secrets-dir"],
      settingsDir: values["settings-dir"],
      secret: values.secret === true,
      value: values.value,
      valueStdin: values["value-stdin"] === true,
      positionals,
    };
  } catch (error) {
    throw new UsageError(errorMessage(error));
  }
}

const ARITY = { set: 4, list: 3, remove: 4, "var set": 6, "var unset": 6 } as const;
type Action = keyof typeof ARITY;

interface Args {
  action: Action;
  repo: string;
  environment?: string;
  name?: string;
}

function checkArgs(flags: Flags): Args {
  if (flags.positionals[0] === "env" && flags.positionals[1] === "var") return checkVarArgs(flags);
  const [group, action, repo, environment] = flags.positionals;
  if (group !== "env" || !(action === "set" || action === "list" || action === "remove")) {
    throw new UsageError(
      "Use verify env set, verify env list, verify env remove, verify env var set or verify env var unset.",
    );
  }
  if (flags.positionals.length !== ARITY[action]) {
    throw new UsageError(
      action === "list"
        ? `verify env list takes the repository: ${CLI} verify env list <owner/repo>.`
        : `verify env ${action} takes the repository and the environment: ${CLI} verify env ${action} <owner/repo> <env>.`,
    );
  }
  checkRepo(repo);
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
  checkDirs(flags);
  if (flags.secret || flags.value !== undefined || flags.valueStdin) {
    throw new UsageError("--secret, --value and --value-stdin go with verify env var set.");
  }
  return { action, repo, ...(environment === undefined ? {} : { environment }) };
}

function checkRepo(repo: string | undefined): asserts repo is string {
  if (repo === undefined || !REPO_FULL_NAME.test(repo) || /\/\.{1,2}$/.test(repo)) {
    throw new UsageError("Name the repository as owner/repo, such as acme/web.");
  }
}

function checkDirs(flags: Flags): void {
  if (flags.settingsDir !== undefined && flags.secretsDir === undefined) {
    throw new UsageError("--settings-dir goes with --secrets-dir, for docker compose.");
  }
}

/** `verify env var set|unset <owner/repo> <env> <NAME>`. */
function checkVarArgs(flags: Flags): Args {
  const [, , verb, repo, environment, name] = flags.positionals;
  if (verb !== "set" && verb !== "unset") {
    throw new UsageError("Use verify env var set or verify env var unset.");
  }
  const action = `var ${verb}` as const;
  if (flags.positionals.length !== ARITY[action]) {
    throw new UsageError(
      `verify env var ${verb} takes the repository, the environment and the variable's name: ` +
        `${CLI} verify env var ${verb} <owner/repo> <env> <NAME>.`,
    );
  }
  checkRepo(repo);
  if (environment === undefined || !VERIFY_ENVIRONMENT_NAME.test(environment)) {
    throw new UsageError(
      "Environment names are lowercase letters, digits and hyphens, starting with a letter, such as staging.",
    );
  }
  if (name === undefined || !VERIFY_VARIABLE_NAME.test(name)) {
    throw new UsageError(
      "A variable's name is letters, digits and underscores, not starting with a digit, such as API_URL.",
    );
  }
  if (flags.fromFile !== undefined) {
    throw new UsageError("--from-file goes with verify env set.");
  }
  checkDirs(flags);
  if (verb === "unset" && (flags.secret || flags.value !== undefined || flags.valueStdin)) {
    throw new UsageError("--secret, --value and --value-stdin go with verify env var set.");
  }
  if (flags.secret && flags.value !== undefined) {
    // Refused before anything is read: the value is in this process's argv, but goes no further.
    throw new UsageError(
      "A secret's value is never taken from the command line, which shell history keeps: " +
        "leave out --value to be asked for it hidden, or pipe it in with --value-stdin. Nothing stored.",
    );
  }
  if (flags.value !== undefined && flags.valueStdin) {
    throw new UsageError("Give --value or --value-stdin, not both.");
  }
  if (flags.valueStdin && !flags.yes) {
    throw new UsageError(
      "--value-stdin needs --yes: the value comes on stdin, so nothing can be asked there.",
    );
  }
  return { action, repo, environment, name };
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

/**
 * Under docker compose, the settings directory: `--settings-dir`, else `settings/verify` beside
 * the secrets directory's `secrets/` (`deploy/compose/secrets/verify` gives
 * `deploy/compose/settings/verify`).
 */
export function settingsDirFor(secretsDir: string, settingsDir: string | undefined): string {
  return settingsDir ?? join(secretsDir, "..", "..", "settings", "verify");
}

function variableStoresFor(config: DeployConfig, flags: Flags, deps: VerifyDeps) {
  return deps.variableStores(
    flags.secretsDir === undefined
      ? { region: config.region }
      : {
          secretsDir: flags.secretsDir,
          settingsDir: settingsDirFor(flags.secretsDir, flags.settingsDir),
        },
  );
}

/** Refuses a repository `set` may not store for: verify runs off, or not in verify.repos. */
function checkMayStore(config: DeployConfig, repo: string, deps: VerifyDeps): void {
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
  checkMayStore(config, repo, deps);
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
  // Only through the check: within the limits, and no name already a setting or secret variable.
  const result = await putVerifyEnvironment(
    { environments: store, ...variableStoresFor(config, flags, deps) },
    repo,
    environment,
    variables,
  );
  if ("refused" in result) throw new VerifyError(`${result.refused} Nothing stored.`);
  const verb = { created: "Stored", updated: "Replaced", restored: "Restored and replaced" }[
    result.outcome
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
  const variables = variableStoresFor(config, flags, deps);
  const all = await store.list(repo);
  const found = all.filter((env) => env.unreadable === undefined);
  const warnings: string[] = [];
  // A store that can't be listed is a warning, not a failure: what the others hold still lists.
  const listed = async <T>(what: string, list: () => Promise<T[]>): Promise<T[]> => {
    try {
      return await list();
    } catch (error) {
      warnings.push(`Warning: couldn't list ${what}: ${errorMessage(error)}\n`);
      return [];
    }
  };
  const settings = await listed("settings", () => variables.settings.list(repo));
  const secrets = await listed("secret variables", () => variables.secrets.list(repo));
  // Named, never read: a file an interrupted `set` left may hold values.
  const leftovers = (await store.leftovers?.(repo)) ?? [];
  const variableLeftovers = [
    ...(await listed("the settings' temporary files", async () =>
      variables.settings.leftovers === undefined ? [] : variables.settings.leftovers(repo),
    )),
    ...(await listed("the secret variables' temporary files", async () =>
      variables.secrets.leftovers === undefined ? [] : variables.secrets.leftovers(repo),
    )),
  ];
  const stderr = [
    ...all.flatMap((env) =>
      env.unreadable === undefined
        ? []
        : [`Warning: skipped environment "${env.environment}": ${env.unreadable}\n`],
    ),
    ...warnings,
    ...leftovers.map(
      (file) =>
        `Warning: ${file} is left from an interrupted \`set\` and may hold values: delete it.\n`,
    ),
    ...variableLeftovers.map(
      (file) =>
        `Warning: ${file} is left from an interrupted \`var set\` and may hold a value: delete it.\n`,
    ),
  ].join("");
  const environments = [
    ...new Set([
      ...found.map((env) => env.environment),
      ...settings.map((setting) => setting.environment),
      ...secrets.map((secret) => secret.environment),
    ]),
  ].sort((a, b) => a.localeCompare(b));
  const stored = all.length + settings.length + secrets.length;
  const lines: string[] = [];
  // Only about what's stored: with nothing there, there's nothing for it to be about.
  if (stored > 0) {
    if (policy === undefined) {
      lines.push(`Verify runs are off in ${deps.configPath}: nothing uses these.`);
    } else if (!verifyRunsAllowRepo(policy, repo)) {
      lines.push(`${repo} isn't in verify.repos: nothing uses these.`);
    }
  }
  if (environments.length === 0 && all.length > 0) {
    // Not "none stored": the warnings name what's there.
    lines.push(
      `None of the verify environments stored for ${repo} could be read (${all.length} skipped; see the warnings).`,
    );
    return { stdout: `${lines.join("\n")}\n`, stderr };
  }
  if (environments.length === 0) {
    lines.push(`No verify environments stored for ${repo}.`);
    return { stdout: `${lines.join("\n")}\n`, stderr };
  }
  lines.push(
    settings.length === 0
      ? `Verify environments for ${repo} (names only; values are never shown):`
      : `Verify environments for ${repo} (settings with their values; everything else by name only):`,
  );
  for (const environment of environments) {
    lines.push(
      ...environmentLines(
        environment,
        all.find((env) => env.environment === environment),
        settings.filter((setting) => setting.environment === environment),
        secrets.filter((secret) => secret.environment === environment),
      ),
    );
  }
  return { stdout: `${lines.join("\n")}\n`, stderr };
}

const changedOn = (date: Date | undefined) =>
  date === undefined ? "" : `, changed ${date.toISOString().slice(0, 10)}`;

/**
 * One environment as `list` shows it. An environment with only its own secret keeps the one line
 * it always had; one with settings or secret variables gets a line for each kind.
 */
function environmentLines(
  environment: string,
  own: StoredVerifyEnvironment | undefined,
  settings: readonly StoredVerifySetting[],
  secrets: readonly StoredVerifySecret[],
): string[] {
  if (settings.length === 0 && secrets.length === 0) {
    return own === undefined
      ? []
      : [`  ${environment}: ${variableNames(own)}${changedOn(own.lastChanged)}`];
  }
  const lines = [`  ${environment}:`];
  if (own !== undefined) {
    lines.push(
      own.unreadable === undefined
        ? `    own secret (names only): ${variableNames(own)}${changedOn(own.lastChanged)}`
        : "    own secret: skipped (see the warnings)",
    );
  }
  for (const setting of settings) {
    // Quoted as JSON: a value's newlines and spaces show as they are, on one line.
    lines.push(`    setting ${setting.name} = ${JSON.stringify(setting.value)}`);
  }
  if (secrets.length > 0) {
    lines.push(`    secrets (names only): ${secrets.map((secret) => secret.name).join(", ")}`);
  }
  return lines;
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

/** Said before a setting's value is read, and in the docs. */
export const VERIFY_SETTING_WARNING = `
A setting is a public value, such as a URL or a feature flag: \`verify env list\` shows it to
anyone who can list the repository's environments. Store a password, key or token with --secret.

`;

/** `var set`'s value: `--value`, stdin, or a prompt (hidden for a secret). Never printed. */
async function readValue(
  kind: "setting" | "secret",
  name: string,
  flags: Flags,
  deps: VerifyDeps,
): Promise<string> {
  if (flags.value !== undefined) return flags.value;
  if (flags.valueStdin) {
    // A value piped in usually ends with one newline that isn't part of it.
    return (await deps.readStdin()).replace(/\r?\n$/, "");
  }
  return kind === "secret"
    ? deps.prompter.password({ message: `Value of ${name} (hidden):` })
    : deps.prompter.input({ message: `Value of ${name}:` });
}

async function envVarSet(
  repo: string,
  environment: string,
  name: string,
  flags: Flags,
  deps: VerifyDeps,
): Promise<string> {
  const kind = flags.secret ? "secret" : "setting";
  if (flags.valueStdin && deps.stdinIsTerminal()) {
    // Refused for a setting too: one rule, and a value typed here would show on screen.
    throw new VerifyError(
      "--value-stdin reads a value piped in, but stdin is a terminal, which shows what you type. " +
        "Pipe the value in, or leave out --value-stdin to be asked for it (hidden with --secret). " +
        "Nothing stored.",
    );
  }
  const config = await loadConfig(deps);
  checkMayStore(config, repo, deps);
  if (kind === "setting" && name.startsWith(VERIFY_LOGIN_PREFIX)) {
    throw new VerifyError(
      `${name} is a sign-in detail, so it's always a secret: add --secret. Nothing stored.`,
    );
  }
  const environments = storeFor(config, flags, deps);
  const variables = variableStoresFor(config, flags, deps);
  const stores = { environments, ...variables };
  const where = variables[kind === "setting" ? "settings" : "secrets"].where(
    repo,
    environment,
    name,
  );
  deps.out(kind === "secret" ? VERIFY_CREDENTIAL_WARNING : VERIFY_SETTING_WARNING);
  if (flags.yes) {
    deps.out("Going on: --yes was given.\n");
  } else {
    const go = await deps.prompter.confirm({
      message:
        kind === "secret"
          ? `This is a test or staging credential. Store secret ${name} of environment "${environment}" for ${repo}?`
          : `Store setting ${name} of environment "${environment}" for ${repo}, shown to anyone who lists it?`,
      default: false,
    });
    if (!go) throw new VerifyError("Nothing stored.");
  }
  const value = await readValue(kind, name, flags, deps);
  // Only through the check: the name in one place, within the limits, never a sign-in setting.
  const result = await putVerifyVariable(stores, kind, repo, environment, name, value);
  if ("refused" in result) throw new VerifyError(`${result.refused} Nothing stored.`);
  const verb = { created: "Stored", updated: "Replaced", restored: "Restored and replaced" }[
    result.outcome
  ];
  return kind === "secret"
    ? `${verb} secret ${name} of environment "${environment}" for ${repo} in ${where}. Its value isn't shown.\n`
    : `${verb} setting ${name} of environment "${environment}" for ${repo} in ${where}.\n`;
}

async function envVarUnset(
  repo: string,
  environment: string,
  name: string,
  flags: Flags,
  deps: VerifyDeps,
): Promise<string> {
  // Not refused for a repository verify.repos no longer lists, as for `remove`.
  const config = await loadConfig(deps);
  const variables = variableStoresFor(config, flags, deps);
  const [settings, secrets] = await Promise.all([
    variables.settings.list(repo, environment),
    variables.secrets.list(repo, environment),
  ]);
  let kind: "setting" | "secret" | undefined;
  if (settings.some((setting) => setting.name === name)) kind = "setting";
  else if (secrets.some((secret) => secret.name === name)) kind = "secret";
  if (kind === undefined) {
    const own = (await storeFor(config, flags, deps).list(repo)).find(
      (env) => env.environment === environment,
    );
    if (own?.keys.includes(name) === true) {
      throw new VerifyError(
        `${name} is in environment "${environment}"'s own secret, which is set and removed whole: ` +
          `use ${CLI} verify env set or remove.`,
      );
    }
    throw new VerifyError(
      `${name} isn't a setting or secret variable of environment "${environment}" for ${repo}.`,
    );
  }
  const store = kind === "setting" ? variables.settings : variables.secrets;
  const where = store.where(repo, environment, name);
  if (!flags.yes) {
    const go = await deps.prompter.confirm({
      message: `Delete ${kind} ${name}, ${where}?`,
      default: false,
    });
    if (!go) throw new VerifyError("Nothing removed.");
  }
  const result =
    kind === "setting"
      ? await variables.settings.remove(repo, environment, name)
      : await variables.secrets.remove(repo, environment, name, VERIFY_RECOVERY_DAYS);
  switch (result.status) {
    case "missing":
      throw new VerifyError(`${where} doesn't exist.`);
    case "removed":
      return `Deleted ${kind} ${name}, ${where}.\n`;
    case "already-scheduled":
      return `${where} was already scheduled for deletion; that schedule still applies.\n`;
    default: {
      const when =
        result.deletionDate === undefined
          ? `in ${VERIFY_RECOVERY_DAYS} days`
          : `on ${result.deletionDate.toISOString().slice(0, 16).replace("T", " ")} UTC`;
      return (
        `Scheduled secret ${name}, ${where}, for deletion ${when}. It's no longer listed; ` +
        "setting it again before then restores it with the new value.\n"
      );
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
  const { action, repo, environment = "", name = "" } = args;
  try {
    if (action === "list") return { exitCode: 0, ...(await envList(repo, flags, deps)) };
    const stdout = await {
      set: () => envSet(repo, environment, flags, deps),
      remove: () => envRemove(repo, environment, flags, deps),
      "var set": () => envVarSet(repo, environment, name, flags, deps),
      "var unset": () => envVarUnset(repo, environment, name, flags, deps),
    }[action]();
    return { exitCode: 0, stdout, stderr: "" };
  } catch (error) {
    if (isPromptCancel(error)) {
      const nothing = {
        set: "Nothing stored.",
        remove: "Nothing removed.",
        list: "Nothing changed.",
        "var set": "Nothing stored.",
        "var unset": "Nothing removed.",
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
