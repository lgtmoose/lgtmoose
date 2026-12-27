import { basename } from "node:path";
import { parseArgs } from "node:util";
import {
  PLAN_CREDENTIAL_HEADER,
  PROVIDER_ID_PATTERN,
  SECRET_NAMES,
  BEDROCK_MODEL_ID,
  MODEL_ALIAS_FAMILIES,
  MODEL_MODIFIER,
  TIERS,
  LEGACY_PERSONAL_PROVIDER_ID,
  MAX_PERSON_ACCOUNTS,
  claudeOauthTermsAdvice,
  isPlanCredential,
  mineAuthMethod,
  mineCommand,
  personalProviders,
  sharedProviders,
  modelFor,
  providerNeedsSecret,
  type AuthMethod,
  type DeployConfig,
  type Harness,
  type ProviderConfig,
  type Tier,
} from "@lgtmoose/config";
import {
  COMPOSE_RUNNER_UID,
  PERSON_RECOVERY_DAYS,
  accountLabel,
  accountNumber,
  accountsFull,
  canAddAccount,
  checkAccountName,
  checkPersonCredential,
  findAccounts,
  personCredentialName,
  personalTokenWarning,
  type AccountsOverview,
  type PersonAccount,
  type PersonAccountStore,
  type PersonCredential,
  type RemoveTarget,
} from "@lgtmoose/person-credentials";
import { CLI, loadDeployConfig } from "../paths.js";
import { isPromptCancel } from "../setup/prompter.js";
import type { SetupFiles } from "../setup/setup.js";
import {
  CONTEXT_VARIANT,
  type BedrockAccess,
  type InferenceProfile,
  type ModelAccess,
} from "./bedrock.js";
import { codexLogin, LoginInterrupted } from "./codex-login.js";
import { IdentityError, type GitHubIdentity } from "./identity.js";
import { RECOVERY_DAYS, type CredentialStore } from "./credential-store.js";
import { CommandNotFound, type InteractiveRunner, type SignalTrap } from "./process.js";
import { errorMessage } from "../errors.js";

/** The prompts auth asks. Matches @inquirer/prompts, so tests can script the answers. */
export interface AuthPrompter {
  /** Reads a value without echoing it. */
  password(options: {
    message: string;
    validate?: (value: string) => true | string;
  }): Promise<string>;
  confirm(options: { message: string; default?: boolean }): Promise<boolean>;
}

/** Everything `lgtmoose auth` touches outside its own process. */
export interface AuthDeps {
  configPath: string;
  /**
   * Docker compose's config, which `--mine --secrets-dir` reads: its `path`
   * (`COMPOSE_CONFIG_PATH`, whatever LGTMOOSE_CONFIG says), read as JSON with `readJson`.
   */
  compose: { path: string; readJson: (path: string) => Promise<unknown> };
  files: Pick<SetupFiles, "exists" | "loadConfig">;
  prompter: AuthPrompter;
  credentials: (region: string) => CredentialStore;
  bedrock: (region: string) => BedrockAccess;
  run: InteractiveRunner;
  trapSignals: SignalTrap;
  /** Where `auth codex` puts its temporary CODEX_HOME. The OS temp dir by default. */
  tmpRoot?: string;
  /** Progress for the person. Never receives a secret. */
  out: (text: string) => void;
  /** Reads `auth vertex`'s service-account key file. */
  readKeyFile: (path: string) => Promise<string>;
  /**
   * People's own tokens (`--mine`, NIC-1230): in Secrets Manager in the region, or in a docker
   * compose secrets directory.
   */
  personCredentials?: (where: { region: string } | { secretsDir: string }) => PersonAccountStore;
  /** Who the person is, from their own GitHub token (`verifyGitHubIdentity`). */
  whoAmI?: (allowedOrgs: readonly string[] | undefined) => Promise<GitHubIdentity>;
}

export interface CommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

/**
 * Shown before storing a credential tied to a person's subscription: what the vendor's terms
 * and docs say, summed up from docs/providers.md, which quotes them and links the sources
 * (NIC-820). The first line is the same for every vendor.
 */
export { PLAN_CREDENTIAL_HEADER };

/** A plan credential `isPlanCredential` recognises, as harness/auth. */
type PlanCredentialKind =
  "claude-code/oauth-token" | "codex/chatgpt-login" | "codex/access-token" | "grok-build/api-key";

const PLAN_CREDENTIAL_ADVICE: Record<PlanCredentialKind, string> = {
  // Shared with the dashboard's token form (NIC-1231).
  "claude-code/oauth-token": claudeOauthTermsAdvice(CLI),
  "codex/chatgpt-login": `OpenAI's terms appear to forbid sharing account credentials or making your account
available to others (see docs/providers.md). OpenAI recommends an API key for automation: set this provider's auth to "api-key"
in lgtmoose.config.ts, run the command below, then ${CLI} deploy:
  ${CLI} auth api-key --provider openai
On ChatGPT Business or Enterprise, a Codex access token is the documented alternative
(auth "access-token", ${CLI} auth codex --access-token, then ${CLI} deploy).`,
  "codex/access-token": `A Codex access token acts as the workspace user who created it. OpenAI documents it for
trusted runners on Business and Enterprise workspaces. Create it while signed in as a
dedicated bot user in the workspace, not as a person, and keep the deployment private.
An OpenAI API key avoids the question: set this provider's auth to "api-key", run the
command below, then ${CLI} deploy:
  ${CLI} auth api-key --provider openai`,
  "grok-build/api-key": `A user API key bills to that person's Grok Build plan, and Grok Build's terms appear to forbid
sharing logins (see docs/providers.md). Grok Build's service accounts (Enterprise) are made for automation: set this provider's
auth to "service-account" in lgtmoose.config.ts, store a service-account key, then
${CLI} deploy. Without Enterprise, a claude-code provider on Bedrock, or one with an
Anthropic API key (${CLI} auth api-key --provider anthropic), avoids the question.`,
};

/** The warning for one plan credential. */
export function planCredentialWarning(provider: Pick<ProviderConfig, "harness" | "auth">): string {
  const kind = `${provider.harness}/${provider.auth}`;
  if (!(kind in PLAN_CREDENTIAL_ADVICE)) {
    // isPlanCredential grew without advice here: fail loudly rather than warn vaguely.
    throw new Error(`No plan-credential advice for ${kind}. Add it to PLAN_CREDENTIAL_ADVICE.`);
  }
  const advice = PLAN_CREDENTIAL_ADVICE[kind as PlanCredentialKind];
  return (
    `\n${PLAN_CREDENTIAL_HEADER}\nLGTMoose will use it to review everyone's pull requests in ` +
    `the repositories the App is installed on.\n${advice}\n` +
    "Details and sources: docs/providers.md. Go on only if your plan's terms allow this use.\n\n"
  );
}

export const AUTH_HELP = `Usage: lgtmoose auth <method> [options]

Stores a model provider's credential in AWS Secrets Manager, in the region from
lgtmoose.config.ts, as lgtmoose/provider/<id>. Values are read without echo, never printed,
and not kept on disk (codex's temporary sign-in directory is deleted straight after).

Methods:
  claude                    Run \`claude setup-token\`, then paste the token it prints
  codex                     Run \`codex login\` (ChatGPT sign-in) and upload its auth.json
  grok-build                Paste a Grok Build user or service-account API key
  bedrock                   Check the Bedrock models each tier pins can be called here. Aliases such
                            as sonnet are only hinted at; pin model ids to check them. Stores nothing
  api-key --provider <p>    Paste an API key: anthropic or openai
  vertex <key-file>         Upload a Google Cloud service-account key (JSON) for Vertex AI
  linear                    Paste a Linear API key for ticket coverage (tickets in
                            lgtmoose.config.ts), stored as lgtmoose/tickets/linear. Read by
                            the control task only, never by a sandbox
  list                      Show every provider credential, and which providers lack one
  remove <id>               Delete provider <id>'s credential (recoverable for 7 days)
  claude --mine, codex --mine, grok-build --mine, api-key --mine
                            Store your own credential for a personal provider (credentials:
                            "personal" in the config), for reviews of the pull requests you
                            open. GitHub says who you are, from your GitHub token; it's
                            stored under your numeric GitHub user ID as
                            lgtmoose/person/<user id>/<provider id>, never anyone else's.
                            With --account <name>, one of several accounts of your own, up to
                            5 per provider: replaces the one with that name, or adds it.
                            Reviews use them in order, moving on when one reaches its limit
  list --mine               Show which personal providers you've stored a credential for, and
                            your accounts for each in the order reviews use them
  order --mine <name>...    Set that order: name every account you have for the provider
  rename --mine             Rename an account: --account <name> --name <new name>
  remove --mine             Stop LGTMoose using your own credentials: every personal provider's,
                            or one with --id (on AWS each secret is deleted after 7 days). With
                            several accounts for one, say which with --account, or --all

Options:
  --id <id>                 The provider in the config to store it for (with --mine, a
                            personal provider). Needed only when more than one provider uses
                            this method
  --account <name>          With --mine: one of your own accounts for the provider, by name, or
                            "Account <n>" for one without. Names aren't secret: up to 32
                            letters, digits, spaces and _ . / = + - @
  --name <new name>         rename: the account's new name
  --all                     remove --mine: every account you have
  --paste                   claude: skip \`claude setup-token\` and paste a token you have
  --device-auth             codex: sign in with a device code instead of a browser
  --access-token            codex: paste a Codex access token instead of signing in
  --accept-vendor-terms     Don't ask before storing a subscription plan credential
  --mine                    Your own credential, for a personal provider, not a shared one
  --secrets-dir <dir>       With --mine: docker compose's people's secrets directory
                            (deploy/compose/secrets/person), not AWS. The config is then
                            deploy/compose/lgtmoose.config.json
  -y, --yes                 remove: don't ask for confirmation
  -h, --help
`;

class UsageError extends Error {}

/** Thrown for a problem the person can fix; shown as-is. */
class AuthError extends Error {}

/** Some of a command's work was done (`stdout`) and some failed (the message): exit 1. */
class PartlyFailed extends Error {
  constructor(
    message: string,
    readonly stdout: string,
  ) {
    super(message);
  }
}

/** A harness and auth method a command can store a credential for. */
interface Target {
  harness: Harness;
  auth: AuthMethod;
}

/** What one kind of credential looks like, so a pasted value can be checked before storing. */
interface CredentialKind {
  label: string;
  validate: (value: string) => true | string;
}

const noSpaces = (value: string): true | string => {
  if (value.trim() === "") return "Paste the value, or press Ctrl+C to stop.";
  if (/\s/.test(value.trim())) return "That has spaces in it. Paste just the one value.";
  return true;
};

const KINDS = {
  claudeOauth: {
    label: "Claude Code OAuth token",
    validate: (value) => {
      const plain = noSpaces(value);
      if (plain !== true) return plain;
      if (value.trim().startsWith("sk-ant-api")) {
        return `That's an Anthropic API key. Use ${CLI} auth api-key --provider anthropic.`;
      }
      if (!value.trim().startsWith("sk-ant-")) {
        return "That doesn't look like a token from claude setup-token (sk-ant-…).";
      }
      return true;
    },
  },
  anthropicKey: {
    label: "Anthropic API key",
    validate: (value) => {
      const plain = noSpaces(value);
      if (plain !== true) return plain;
      if (value.trim().startsWith("sk-ant-oat")) {
        return `That's a Claude Code OAuth token. Use ${CLI} auth claude --paste.`;
      }
      return value.trim().startsWith("sk-ant-")
        ? true
        : "That doesn't look like an Anthropic API key (sk-ant-…).";
    },
  },
  openaiKey: {
    label: "OpenAI API key",
    validate: (value) => {
      const plain = noSpaces(value);
      if (plain !== true) return plain;
      return value.trim().startsWith("sk-")
        ? true
        : "That doesn't look like an OpenAI API key (sk-…).";
    },
  },
  linearKey: {
    label: "Linear API key (Linear: Settings → Security & access → Personal API keys)",
    validate: (value) => {
      const plain = noSpaces(value);
      if (plain !== true) return plain;
      return value.trim().startsWith("lin_api_")
        ? true
        : "That doesn't look like a Linear personal API key (lin_api_…).";
    },
  },
  codexAccessToken: { label: "Codex access token", validate: noSpaces },
  grokBuildKey: { label: "Grok Build API key", validate: noSpaces },
} satisfies Record<string, CredentialKind>;

interface Flags {
  id: string | undefined;
  provider: string | undefined;
  paste: boolean;
  deviceAuth: boolean;
  accessToken: boolean;
  acceptVendorTerms: boolean;
  mine: boolean;
  account: string | undefined;
  name: string | undefined;
  all: boolean;
  secretsDir: string | undefined;
  yes: boolean;
  help: boolean;
  positionals: string[];
  /** This command as typed, for messages that say to run it again. Holds no secrets: none are flags. */
  rerun: string;
}

function parseFlags(argv: readonly string[]): Flags {
  try {
    const { values, positionals } = parseArgs({
      args: [...argv],
      strict: true,
      allowPositionals: true,
      options: {
        id: { type: "string" },
        provider: { type: "string" },
        paste: { type: "boolean" },
        "device-auth": { type: "boolean" },
        "access-token": { type: "boolean" },
        "accept-vendor-terms": { type: "boolean" },
        mine: { type: "boolean" },
        account: { type: "string" },
        name: { type: "string" },
        all: { type: "boolean" },
        "secrets-dir": { type: "string" },
        yes: { type: "boolean", short: "y" },
        help: { type: "boolean", short: "h" },
      },
    });
    return {
      id: values.id,
      provider: values.provider,
      paste: values.paste === true,
      deviceAuth: values["device-auth"] === true,
      accessToken: values["access-token"] === true,
      acceptVendorTerms: values["accept-vendor-terms"] === true,
      mine: values.mine === true,
      account: values.account,
      name: values.name,
      all: values.all === true,
      secretsDir: values["secrets-dir"],
      yes: values.yes === true,
      help: values.help === true,
      positionals,
      rerun: [CLI, "auth", ...argv].join(" "),
    };
  } catch (error) {
    throw new UsageError(errorMessage(error));
  }
}

/** Flags only some methods take; any other method rejects them, so a typo isn't ignored. */
const METHOD_FLAGS: Record<string, readonly (keyof Flags)[]> = {
  claude: ["id", "paste", "acceptVendorTerms", "mine", "account", "secretsDir"],
  codex: ["id", "deviceAuth", "accessToken", "acceptVendorTerms", "mine", "account", "secretsDir"],
  "grok-build": ["id", "acceptVendorTerms", "mine", "account", "secretsDir"],
  bedrock: ["id"],
  "api-key": ["id", "provider", "acceptVendorTerms", "mine", "account", "secretsDir"],
  vertex: ["id"],
  linear: [],
  list: ["id", "mine", "secretsDir"],
  order: ["id", "mine", "secretsDir"],
  rename: ["id", "mine", "account", "name", "secretsDir"],
  remove: ["id", "yes", "mine", "account", "all", "secretsDir"],
};

const FLAG_NAMES: Partial<Record<keyof Flags, string>> = {
  id: "--id",
  provider: "--provider",
  paste: "--paste",
  deviceAuth: "--device-auth",
  accessToken: "--access-token",
  acceptVendorTerms: "--accept-vendor-terms",
  mine: "--mine",
  account: "--account",
  name: "--name",
  all: "--all",
  secretsDir: "--secrets-dir",
  yes: "--yes",
};

function checkFlags(method: string, flags: Flags): void {
  const allowed = METHOD_FLAGS[method];
  if (allowed === undefined) throw new UsageError(`Unknown auth method "${method}".`);
  for (const [key, name] of Object.entries(FLAG_NAMES) as [keyof Flags, string][]) {
    const value = flags[key];
    const set = typeof value === "boolean" ? value : value !== undefined;
    if (set && !allowed.includes(key)) {
      throw new UsageError(`auth ${method} doesn't take ${name}.`);
    }
  }
  if (!flags.mine) {
    if (method === "order" || method === "rename") {
      throw new UsageError(`auth ${method} is for your own accounts: add --mine.`);
    }
    if (method === "list" && flags.id !== undefined) {
      throw new UsageError("auth list takes --id only with --mine.");
    }
    if (flags.account !== undefined) throw new UsageError("--account goes with --mine.");
    if (flags.all) throw new UsageError("--all goes with --mine.");
  }
  if (flags.all && flags.account !== undefined) {
    throw new UsageError("--account removes one account; --all removes every one. Pick one.");
  }
  if (method === "order" && flags.positionals.length < 2) {
    throw new UsageError(
      `auth order needs your accounts' names, first to last: ${CLI} auth order --mine --id <provider id> <name>...`,
    );
  }
  if (method === "rename" && (flags.account === undefined || flags.name === undefined)) {
    throw new UsageError("auth rename needs --account <name> and --name <new name>.");
  }
  const takesId = (method === "remove" && !flags.mine) || method === "vertex";
  const extra = flags.positionals.slice(takesId ? 2 : 1);
  if (extra.length > 0 && method !== "order") {
    // There's no naming whose token: --mine is always the caller's own.
    throw new UsageError(
      flags.mine
        ? `--mine names no person: it's always your own, as GitHub says who you are. To pick a provider, use --id.`
        : `Unexpected argument "${extra[0]}".`,
    );
  }
  if (method === "vertex" && flags.positionals[1] === undefined) {
    throw new UsageError(`auth vertex needs the key file: ${CLI} auth vertex <key-file>.`);
  }
  if (method === "remove" && !flags.mine && flags.positionals[1] === undefined) {
    throw new UsageError(
      `auth remove needs the provider id: ${CLI} auth remove <id>, or --mine for your own token.`,
    );
  }
  if (method === "remove" && !flags.mine && flags.id !== undefined) {
    throw new UsageError(`auth remove takes the provider id itself: ${CLI} auth remove <id>.`);
  }
  // A shared API key has no vendor terms to accept: only a person's own one asks.
  if (method === "api-key" && flags.acceptVendorTerms && !flags.mine) {
    throw new UsageError("auth api-key takes --accept-vendor-terms only with --mine.");
  }
  if (flags.secretsDir !== undefined && !flags.mine) {
    throw new UsageError("--secrets-dir goes with --mine.");
  }
  for (const id of [flags.id, method === "remove" ? flags.positionals[1] : undefined]) {
    if (id !== undefined && !PROVIDER_ID_PATTERN.test(id)) {
      throw new UsageError(`"${id}" isn't a provider id: lowercase letters, digits and hyphens.`);
    }
  }
  if (method === "api-key" && flags.provider !== "anthropic" && flags.provider !== "openai") {
    throw new UsageError("auth api-key needs --provider anthropic or --provider openai.");
  }
  if (flags.deviceAuth && flags.accessToken) {
    throw new UsageError("--device-auth signs in; --access-token pastes a token. Pick one.");
  }
}

async function loadConfig(deps: AuthDeps): Promise<DeployConfig> {
  const config = await loadDeployConfig(deps.files, deps.configPath);
  if (config === undefined) {
    throw new AuthError(`No config at ${deps.configPath}. Run ${CLI} setup first.`);
  }
  return config;
}

/**
 * The config a `--mine` command reads, and its file name for messages. With `--secrets-dir`
 * (docker compose) it's the compose config (`deps.compose`), read as JSON without its `$schema`,
 * never lgtmoose.config.ts; without, lgtmoose.config.ts as for every other command.
 */
async function loadMineConfig(
  flags: Flags,
  deps: AuthDeps,
): Promise<{ config: DeployConfig; file: string }> {
  if (flags.secretsDir === undefined) {
    return { config: await loadConfig(deps), file: basename(deps.configPath) };
  }
  const { path, readJson } = deps.compose;
  const config = await loadDeployConfig(deps.files, path, { readJson });
  if (config === undefined) {
    throw new AuthError(
      `No config at ${path}. Under docker compose, copy deploy/compose/lgtmoose.config.example.json ` +
        "to deploy/compose/lgtmoose.config.json (docs/compose.md).",
    );
  }
  return { config, file: basename(path) };
}

const describeTargets = (targets: readonly Target[]) =>
  targets.map((t) => `{ harness: "${t.harness}", auth: "${t.auth}" }`).join(" or ");

/**
 * The provider in the config to store a credential for: the one `--id` names, or the only one
 * that uses one of `targets`.
 */
function pickProvider(
  config: DeployConfig,
  targets: readonly Target[],
  id: string | undefined,
  command: string,
): ProviderConfig {
  const fits = (provider: ProviderConfig) =>
    targets.some((t) => t.harness === provider.harness && t.auth === provider.auth);
  if (id !== undefined) {
    const named = config.providers.find((provider) => provider.id === id);
    if (named !== undefined && named.credentials === "personal") {
      throw new AuthError(
        `Provider "${id}" is personal: each author stores their own with --mine ` +
          `(${CLI} auth ${command.replace(/^auth /, "")} --mine --id ${id}).`,
      );
    }
    if (named === undefined) {
      throw new AuthError(
        `lgtmoose.config.ts has no provider with id "${id}". Known ids: ` +
          `${config.providers.map((p) => p.id).join(", ")}.`,
      );
    }
    if (!fits(named)) {
      throw new AuthError(
        `Provider "${id}" uses ${named.harness} with ${named.auth} auth, which ${command} ` +
          `doesn't store. It stores ${describeTargets(targets)}.`,
      );
    }
    return named;
  }
  const matches = sharedProviders(config).filter(fits);
  const [only] = matches;
  if (only === undefined) {
    throw new AuthError(
      `No provider in lgtmoose.config.ts uses ${describeTargets(targets)}. Add one to ` +
        `providers, for example { id: "${targets[0]?.harness ?? "provider"}", ` +
        `harness: "${targets[0]?.harness}", auth: "${targets[0]?.auth}" }, then run this again.`,
    );
  }
  if (matches.length > 1) {
    throw new AuthError(
      `More than one provider fits: ${matches.map((p) => p.id).join(", ")}. ` +
        "Pick one with --id <id>.",
    );
  }
  return only;
}

/** Shows the warning for plan credentials and asks before going on. */
async function confirmPlanCredential(
  provider: ProviderConfig,
  flags: Flags,
  deps: AuthDeps,
): Promise<void> {
  if (!isPlanCredential(provider)) return;
  deps.out(planCredentialWarning(provider));
  if (flags.acceptVendorTerms) {
    deps.out("Going on: --accept-vendor-terms was given.\n");
    return;
  }
  const go = await deps.prompter.confirm({
    message: "Your plan's terms allow this use. Store the credential?",
    default: false,
  });
  if (!go) throw new AuthError("Nothing stored.");
}

async function store(
  config: DeployConfig,
  provider: ProviderConfig,
  value: string,
  deps: AuthDeps,
  flags: Flags,
): Promise<string> {
  const { outcome, tagError } = await deps
    .credentials(config.region)
    .put({ providerId: provider.id, harness: provider.harness, auth: provider.auth }, value, {
      rerun: flags.rerun,
    });
  const name = SECRET_NAMES.provider(provider.id);
  const verb = { created: "Stored", updated: "Replaced", restored: "Restored and replaced" }[
    outcome
  ];
  const tagNote =
    tagError === undefined
      ? ""
      : `Warning: the value is stored, but its tags couldn't be updated (${tagError}), so ` +
        "auth list may describe it wrongly. Run this again to fix them.\n";
  return (
    `${verb} the ${provider.auth} credential for provider "${provider.id}" in ${name} ` +
    `(${config.region}).\n${tagNote}Sandbox tasks started from now on use it. If you just ` +
    `added "${provider.id}" to lgtmoose.config.ts, run ${CLI} deploy.\n`
  );
}

/** Reads a credential without echo. Trimmed, as the sandbox trims it too. */
async function ask(kind: CredentialKind, deps: AuthDeps): Promise<string> {
  const value = await deps.prompter.password({
    message: `Paste the ${kind.label}:`,
    validate: kind.validate,
  });
  return value.trim();
}

/** Runs `claude setup-token` for the person to copy a token from, unless `--paste`. */
async function runSetupToken(flags: Flags, deps: AuthDeps): Promise<void> {
  if (flags.paste) return;
  deps.out(
    "\nRunning claude setup-token. Sign in, then copy the token it prints. " +
      "You'll paste it here next; LGTMoose doesn't read Claude's output.\n\n",
  );
  const code = await deps.run("claude", ["setup-token"], {}).catch((error: unknown) => {
    throw error instanceof CommandNotFound
      ? new AuthError(`${error.message} Install Claude Code, or paste a token with --paste.`)
      : error;
  });
  if (code !== 0) {
    throw new AuthError(
      `claude setup-token exited with code ${code ?? "unknown"}. Nothing stored. ` +
        "If you already have a token, run this again with --paste.",
    );
  }
}

/** Where `--mine` keeps people's tokens: Secrets Manager, or a compose secrets directory. */
function personStore(config: DeployConfig, flags: Flags, deps: AuthDeps) {
  if (deps.personCredentials === undefined) throw new Error("No store for personal tokens.");
  return deps.personCredentials(
    flags.secretsDir === undefined ? { region: config.region } : { secretsDir: flags.secretsDir },
  );
}

/**
 * Who's asking, from their own GitHub token: the only ID `--mine` ever uses. With
 * `allowedOrgs`, they must be a member of one of them (to store); without, GitHub only says who
 * they are (to remove their own, even after leaving the org).
 */
async function whoAmI(
  allowedOrgs: readonly string[] | undefined,
  deps: AuthDeps,
): Promise<GitHubIdentity> {
  if (deps.whoAmI === undefined) throw new Error("No way to ask GitHub who you are.");
  try {
    return await deps.whoAmI(allowedOrgs);
  } catch (error) {
    if (error instanceof IdentityError) throw new AuthError(`${error.message} Nothing changed.`);
    throw error;
  }
}

/** What one `--mine` command stores, and how it gets the value. */
interface MineKind {
  /** The command, for messages: `auth claude`. */
  command: string;
  /** The harness and auth pairs it stores, in order of preference. */
  targets: readonly Target[];
  /** Gets the value: runs a sign-in, or asks for it without echo. */
  obtain(
    auth: AuthMethod,
    flags: Flags,
    deps: AuthDeps,
    credential: PersonCredential,
  ): Promise<string>;
}

/** Asks for a person's credential without echo, checked for its harness and auth. */
async function askMine(label: string, deps: AuthDeps, credential: PersonCredential) {
  const value = await deps.prompter.password({
    message: `Paste the ${label}:`,
    validate: (text) => checkPersonCredential(credential.harness, credential.auth, text),
  });
  return value.trim();
}

const MINE_KINDS = {
  claude: {
    command: "auth claude",
    targets: [{ harness: "claude-code", auth: "oauth-token" }],
    async obtain(_auth, flags, deps, credential) {
      await runSetupToken(flags, deps);
      return askMine("Claude Code OAuth token", deps, credential);
    },
  },
  codex: {
    command: "auth codex",
    targets: [
      { harness: "codex", auth: "chatgpt-login" },
      { harness: "codex", auth: "access-token" },
    ],
    async obtain(auth, flags, deps, credential) {
      if (auth === "access-token") return askMine("Codex access token", deps, credential);
      const authJson = await signInWithCodex(flags, deps);
      const check = checkPersonCredential(credential.harness, auth, authJson);
      if (check !== true) throw new AuthError(`${check} Nothing stored.`);
      return authJson;
    },
  },
  "grok-build": {
    command: "auth grok-build",
    targets: [{ harness: "grok-build", auth: "api-key" }],
    obtain: (_auth, _flags, deps, credential) => askMine("Grok Build API key", deps, credential),
  },
  anthropic: {
    command: "auth api-key --provider anthropic",
    targets: [
      { harness: "claude-code", auth: "api-key" },
      { harness: "agent-sdk", auth: "api-key" },
    ],
    obtain: (_auth, _flags, deps, credential) => askMine("Anthropic API key", deps, credential),
  },
  openai: {
    command: "auth api-key --provider openai",
    targets: [{ harness: "codex", auth: "api-key" }],
    obtain: (_auth, _flags, deps, credential) => askMine("OpenAI API key", deps, credential),
  },
} satisfies Record<string, MineKind>;

/** The deprecated personal Claude provider, for `auth claude --mine` with none in the config. */
function legacyClaude(config: DeployConfig): ProviderConfig {
  return {
    id: LEGACY_PERSONAL_PROVIDER_ID,
    harness: "claude-code",
    credentials: "personal",
    auth: "oauth-token",
    authMethods: ["oauth-token"],
    concurrency: config.personalCredentials.concurrency,
  };
}

/**
 * How a changed lgtmoose.config.json takes effect under docker compose: a pointer to the one
 * place the procedure lives. It re-checks the egress hosts and recreates the runner, the egress
 * proxy and (if used) the dashboard, which read the config and `.env` only at start.
 */
const COMPOSE_APPLY_CONFIG =
  'apply the config change as in docs/compose.md, "Applying a config change".';

/**
 * The personal provider a `--mine` command stores for, and the auth method: the one `--id`
 * names, or the only personal provider that takes one of `targets`. With none in the config,
 * `auth claude --mine` stores for the deprecated personal Claude provider, as before personal
 * providers, and says nothing uses it yet (`configured: false`).
 */
function pickPersonalProvider(
  config: DeployConfig,
  kind: MineKind,
  id: string | undefined,
  file: string,
  compose: boolean,
): { provider: ProviderConfig; auth: AuthMethod; configured: boolean } {
  const personal = personalProviders(config);
  const authFor = (provider: ProviderConfig) =>
    kind.targets.find(
      (t) => t.harness === provider.harness && provider.authMethods.includes(t.auth),
    )?.auth;
  if (id !== undefined) {
    const named = personal.find((provider) => provider.id === id);
    if (named === undefined) {
      const shared = config.providers.some((provider) => provider.id === id);
      // Under compose a shared credential is a file the runner reads, not a secret `auth` stores.
      const storeShared = compose
        ? `put its credential in deploy/compose/secrets/lgtmoose__provider__${id} (docs/compose.md, "Setting it up", step 2)`
        : "store its credential without --mine";
      throw new AuthError(
        shared
          ? `Provider "${id}" is shared: ${storeShared}.`
          : `${file} has no personal provider "${id}". Personal providers: ` +
              `${personal.map((p) => p.id).join(", ") || "none"}.`,
      );
    }
    const auth = authFor(named);
    if (auth === undefined) {
      throw new AuthError(
        `Provider "${id}" takes ${named.harness} with ${named.authMethods.join(" or ")}, which ` +
          `${kind.command} --mine doesn't store. It stores ${describeTargets(kind.targets)}.`,
      );
    }
    return { provider: named, auth, configured: true };
  }
  const matches = personal.filter((provider) => authFor(provider) !== undefined);
  const [only] = matches;
  if (only !== undefined && matches.length === 1) {
    return { provider: only, auth: authFor(only)!, configured: true };
  }
  if (matches.length > 1) {
    throw new AuthError(
      `Several personal providers take this: ${matches.map((p) => p.id).join(", ")}. ` +
        "Pick one with --id.",
    );
  }
  if (kind === MINE_KINDS.claude && personal.length === 0) {
    return { provider: legacyClaude(config), auth: "oauth-token", configured: false };
  }
  const target = kind.targets[0];
  if (compose) {
    // lgtmoose.config.json: JSON the runner reads at start, so the example is JSON too.
    const example = JSON.stringify({ id: target?.harness, ...target, credentials: "personal" });
    throw new AuthError(
      `No personal provider in ${file} takes ${kind.targets.map((t) => JSON.stringify(t)).join(" or ")}. ` +
        `Add one to "providers", for example ${example}, then ${COMPOSE_APPLY_CONFIG}`,
    );
  }
  throw new AuthError(
    `No personal provider in ${file} takes ${describeTargets(kind.targets)}. Add one ` +
      `with credentials: "personal", for example { id: "${target?.harness}", harness: ` +
      `"${target?.harness}", credentials: "personal", auth: "${target?.auth}" }, ` +
      `then run ${CLI} deploy.`,
  );
}

/**
 * ` --secrets-dir <dir>` when it was given, for the commands hints print: without it, the command
 * they copy reads lgtmoose.config.ts and Secrets Manager, not docker compose's.
 */
function secretsDirArg(flags: Flags): string {
  return flags.secretsDir === undefined ? "" : ` --secrets-dir ${shellQuote(flags.secretsDir)}`;
}

/** Where a person's credential is kept, for messages. */
function mineWhere(
  config: DeployConfig,
  flags: Flags,
  userId: number,
  providerId: string,
  account: number,
) {
  const name = personCredentialName(userId, providerId, account);
  return flags.secretsDir === undefined
    ? `${name} (${config.region})`
    : `the secrets directory as ${name.replaceAll("/", "__")}`;
}

/** The command that gives the compose runner files it can't read yet. */
function chownHint(paths: readonly string[]): string {
  return `Give it to the runner:\n  sudo chown ${COMPOSE_RUNNER_UID} ${paths.map(shellQuote).join(" ")}\n`;
}

/** What an account is called in a sentence: its name in quotes, or `Account <n>`. */
function called(one: Pick<PersonAccount, "account" | "name">): string {
  return one.name === undefined ? accountLabel(one) : `"${one.name}"`;
}

const calledAll = (accounts: readonly PersonAccount[]) => accounts.map(called).join(", ");

const countAccounts = (accounts: readonly unknown[]) =>
  `${accounts.length} account${accounts.length === 1 ? "" : "s"}`;

/** Said wherever a second account is stored, or one of several replaced. */
const OWN_ACCOUNTS =
  "Every account you store must be your own: never someone else's, or one you share.";

/** The one account `label` names, or undefined for none. Never quotes a label not stored. */
function namedAccount(
  accounts: readonly PersonAccount[],
  label: string,
): PersonAccount | undefined {
  const found = findAccounts(accounts, label);
  if (found.length > 1) {
    throw new AuthError(
      `You have several accounts with that name. Use ${found.map((one) => `"Account ${one.account}"`).join(" or ")} in its place.`,
    );
  }
  return found[0];
}

/** Which account a `--mine` store writes, and how that's said before the person agrees. */
interface ChosenAccount {
  /** Its number, or the one it'll likely get: an add takes the lowest that's free. */
  account: number;
  name?: string | undefined;
  adds: boolean;
  /** Whether messages name the account: it's not just the person's one credential. */
  several: boolean;
  says: string;
  asks: string;
}

/**
 * The account `--account <label>` names, to replace, or a new one with that name. Without it, the
 * first account, as before there were several.
 */
function chooseAccount(
  overview: AccountsOverview,
  providerId: string,
  label: string | undefined,
): ChosenAccount {
  const { accounts } = overview;
  const mine = `${countAccounts(accounts)} for ${providerId}: ${calledAll(accounts)}`;
  const inOrder =
    "Reviews use your accounts in order, moving on to the next when one reaches its limit; a new one goes last.";
  const existing =
    label === undefined ? accounts.find((one) => one.account === 1) : namedAccount(accounts, label);
  if (existing !== undefined) {
    const { account, name } = existing;
    const several = label !== undefined || accounts.length > 1;
    const other = `To keep it and add another account, use --account <name>.`;
    return {
      account,
      name,
      adds: false,
      several,
      says: several
        ? `You have ${mine}.\nThis replaces the credential of ${called(existing)}.${label === undefined ? ` ${other}` : ""}\n${OWN_ACCOUNTS}`
        : `This replaces the credential you have stored for ${providerId}. ${other}`,
      asks: `Replace ${called(existing)}?`,
    };
  }
  if (label !== undefined) {
    const check = checkAccountName(label);
    if (check !== true) throw new AuthError(`${check} Nothing stored.`);
  }
  if (!canAddAccount(overview)) {
    throw new AuthError(
      `${accountsFull(overview).message}\nYours for ${providerId}: ${calledAll(accounts)}. Replace one with --account <its name>. Nothing stored.`,
    );
  }
  if (label === undefined) {
    const several = accounts.length > 0;
    return {
      account: 1,
      adds: several,
      several,
      says: several
        ? `You have ${mine}.\nThis adds another, without a name. ${inOrder}\n${OWN_ACCOUNTS}`
        : "",
      asks: "Add another account?",
    };
  }
  const name = label.trim();
  return {
    account: 1,
    name,
    adds: true,
    several: true,
    says:
      accounts.length === 0
        ? `You have no account for ${providerId} yet. This adds "${name}".\n${OWN_ACCOUNTS}`
        : `You have ${mine}.\nThis adds another, "${name}". ${inOrder}\n${OWN_ACCOUNTS}`,
    asks: `Add "${name}"?`,
  };
}

/**
 * `auth <harness> --mine` (NIC-1230): stores the caller's own credential for one personal
 * provider, for the PRs they open. GitHub says who they are, from their GitHub token; it's stored
 * under their numeric GitHub user ID and nobody else's: no option names another person.
 */
async function authMine(kind: MineKind, flags: Flags, deps: AuthDeps): Promise<string> {
  const { config, file } = await loadMineConfig(flags, deps);
  // `--access-token` stores that and nothing else, even where a sign-in comes first.
  const wanted: MineKind =
    flags.accessToken && kind === MINE_KINDS.codex
      ? { ...kind, targets: kind.targets.filter((target) => target.auth === "access-token") }
      : kind;
  const { provider, auth, configured } = pickPersonalProvider(
    config,
    wanted,
    flags.id,
    file,
    flags.secretsDir !== undefined,
  );
  const me = await whoAmI(config.allowedOrgs, deps);
  deps.out(`GitHub says you're ${me.login} (user ID ${me.id}).\n`);
  const store = personStore(config, flags, deps);
  const overview = await store.overview(me.id, provider.id);
  const { accounts } = overview;
  const chosen = chooseAccount(overview, provider.id, flags.account);
  if (chosen.says !== "") deps.out(`${chosen.says}\n`);
  // Hints name the provider, so they act on this credential alone: always, but for the old
  // Claude one, which works without (and may not be configured to take `--id`).
  const named = flags.id !== undefined || provider.id !== LEGACY_PERSONAL_PROVIDER_ID;
  // The removal hint names the provider, and the secrets directory under compose.
  const target: RemoveTarget = {
    ...(named ? { providerId: provider.id } : {}),
    ...(chosen.several
      ? {
          // An account added without a name gets its number when it's stored.
          account:
            chosen.adds && chosen.name === undefined ? "<name>" : shellQuote(accountLabel(chosen)),
        }
      : {}),
    ...(flags.secretsDir === undefined ? {} : { secretsDir: shellQuote(flags.secretsDir) }),
  };
  deps.out(personalTokenWarning(CLI, { harness: provider.harness, auth, ...target }));
  const plan = isPlanCredential({ harness: provider.harness, auth });
  const what =
    provider.harness === "claude-code" && auth === "oauth-token" ? "token" : "credential";
  if (flags.acceptVendorTerms) {
    deps.out("Going on: --accept-vendor-terms was given.\n");
  } else {
    const terms = plan ? "Your plan's terms allow this use. " : "";
    const one = plan ? "" : ` for ${provider.id}`;
    const go = await deps.prompter.confirm({
      message: chosen.several
        ? `This account is your own. ${terms}${chosen.asks}`
        : `${terms}Store your ${what}${one}?`,
      default: false,
    });
    if (!go) throw new AuthError("Nothing stored.");
  }
  const credential: PersonCredential = {
    providerId: provider.id,
    harness: provider.harness,
    auth,
  };
  const value = await kind.obtain(auth, flags, deps, credential);
  const result = await (chosen.adds
    ? store.add(me.id, me.login, credential, value, { name: chosen.name })
    : store
        .store(me.id, me.login, credential, value, {
          account: chosen.account,
          // One of several, removed since: refused rather than stored anew.
          replace: chosen.several,
        })
        .then((stored) => ({ ...stored, account: chosen.account })));
  const { outcome, runnerCannotRead, tagged, dateTagged, firstStoredAt, account } = result;
  const { noun, short } =
    provider.id === LEGACY_PERSONAL_PROVIDER_ID
      ? mineNoun(provider.id)
      : { noun: `${provider.id} ${what}`, short: what };
  const yours = `your ${short}`;
  if (tagged === false) {
    // Stored all the same: only its tags may be out of date (the login, and when this token was
    // first stored, which then counts from now).
    deps.out(
      `Warning: ${yours} is stored, but its tags couldn't be updated (the login, ${me.login}, ` +
        `and when this ${short} was first stored, so its expiry counts from now). Storing the ` +
        `same ${short} again retries, and keeps the date it was first stored.\n`,
    );
  } else if (dateTagged === false) {
    // The login was tagged; only when it was first stored couldn't be read.
    deps.out(
      `Warning: ${yours} is stored, but when it was first stored couldn't be read, so its ` +
        `expiry counts from now. Storing the same ${short} again retries, and keeps the date it ` +
        "was first stored.\n",
    );
  }
  const verb = { created: "Stored", updated: "Replaced", restored: "Restored and replaced" }[
    outcome
  ];
  const where = mineWhere(config, flags, me.id, provider.id, account);
  const which = chosen.several
    ? ` --account ${shellQuote(accountLabel({ account, name: chosen.name }))}`
    : "";
  const remove = `Remove it with ${CLI} auth remove --mine${named ? ` --id ${provider.id}` : ""}${which}${secretsDirArg(flags)}.\n`;
  const label = `your ${noun}${chosen.several ? ` (${called({ account, name: chosen.name })})` : ""}`;
  if (runnerCannotRead !== undefined && runnerCannotRead.length > 0) {
    // Compose: written as this user, mode 0600, so the runner (uid 10001) can't read it yet.
    return (
      `${verb} ${label} in ${where}, but the runner (uid ${COMPOSE_RUNNER_UID}) can't read it yet, ` +
      `so reviews don't use it. ${chownHint(runnerCannotRead)}${remove}`
    );
  }
  let off =
    "Reviews of the pull requests you open use it from now on; a limit or refusal on it moves them on to the next credential.\n";
  if (!configured) {
    const none = `personalCredentials.claude is off and ${file} has no personal provider, so nothing uses it until one is added`;
    off =
      flags.secretsDir === undefined
        ? `${none} and deployed.\n`
        : `${none}. Then ${COMPOSE_APPLY_CONFIG}\n`;
  } else if (accounts.some((other) => other.account !== account)) {
    off =
      "Reviews of the pull requests you open use your accounts in order, moving on to the next when one reaches its limit. " +
      `See the order with ${CLI} auth list --mine${secretsDirArg(flags)}.\n`;
  } else if (provider.id === LEGACY_PERSONAL_PROVIDER_ID) {
    off =
      "Reviews of the pull requests you open use it from now on; a limit or refusal on it moves them to the configured providers.\n";
  }
  // The same token stored again keeps when it was first stored, which its expiry counts from.
  const first =
    firstStoredAt === undefined
      ? ""
      : ` (first stored ${firstStoredAt.toISOString().slice(0, 16).replace("T", " ")} UTC)`;
  return `${verb} ${label} in ${where}${first}.\n${off}${remove}`;
}

/** A stored harness tag, by today's name: `cursor-agent` was renamed `grok-build`. */
function storedHarness(harness: string): string {
  return harness === "cursor-agent" ? "grok-build" : harness;
}

/** The personal providers `list --mine` and `remove --mine` look at: the config's, or the old Claude one. */
function minePersonalIds(config: DeployConfig): string[] {
  const ids = personalProviders(config).map((provider) => provider.id);
  return ids.length === 0 ? [LEGACY_PERSONAL_PROVIDER_ID] : ids;
}

/**
 * Whether the person still has a credential under the deprecated personal Claude provider
 * (`lgtmoose/person/<id>`, or its own name) while the config doesn't list it: then `--mine`
 * lists and removes it too, so it's never left behind.
 */
async function strayLegacy(
  config: DeployConfig,
  store: PersonAccountStore,
  userId: number,
): Promise<boolean> {
  if (minePersonalIds(config).includes(LEGACY_PERSONAL_PROVIDER_ID)) return false;
  return (await store.list(userId, LEGACY_PERSONAL_PROVIDER_ID)).length > 0;
}

/** `--id` names no personal provider in the config, and nothing is stored for it either. */
function nothingFor(config: DeployConfig, file: string, id: string): AuthError {
  return new AuthError(
    `${file} has no personal provider "${id}", and you have nothing stored ` +
      `for it. Personal providers: ${minePersonalIds(config).join(", ")}.`,
  );
}

const inConfig = (config: DeployConfig, id: string) =>
  id === LEGACY_PERSONAL_PROVIDER_ID ||
  personalProviders(config).some((provider) => provider.id === id);

/**
 * The provider whose accounts a command changes: `--id`'s, which may be gone from the config
 * since, or the only personal provider.
 */
function oneMineId(flags: Flags, config: DeployConfig): string {
  if (flags.id !== undefined) return flags.id;
  const [only, ...others] = minePersonalIds(config);
  if (others.length > 0) {
    throw new AuthError(
      `You have several personal providers: ${minePersonalIds(config).join(", ")}. Pick one with --id.`,
    );
  }
  return only!;
}

/** The command that stores a personal provider's credential, for hints (`mineCommand`). */
function mineCommandFor(provider: Pick<ProviderConfig, "id" | "harness" | "authMethods">): string {
  return mineCommand(provider, mineAuthMethod(provider) ?? "oauth-token");
}

/**
 * `auth list --mine`: which personal providers the caller has stored a credential for, and their
 * accounts for each. With `--id`, one, even a provider the config no longer has.
 */
async function authListMine(flags: Flags, deps: AuthDeps): Promise<string> {
  const { config, file } = await loadMineConfig(flags, deps);
  const me = await whoAmI(undefined, deps);
  const store = personStore(config, flags, deps);
  const providers = personalProviders(config);
  const known =
    flags.id === LEGACY_PERSONAL_PROVIDER_ID ||
    providers.length === 0 ||
    (await strayLegacy(config, store, me.id))
      ? [...providers.filter(({ id }) => id !== LEGACY_PERSONAL_PROVIDER_ID), legacyClaude(config)]
      : providers;
  const ids = flags.id === undefined ? known.map((provider) => provider.id) : [flags.id];
  const width = Math.max(...ids.map((id) => id.length));
  const lines = [`Your credentials (GitHub user ${me.login}, ${me.id}):`];
  for (const id of ids) {
    const provider = known.find((one) => one.id === id);
    const accounts = await store.list(me.id, id);
    const head = `  ${id.padEnd(width)}`;
    const [only] = accounts;
    if (only === undefined) {
      if (provider === undefined) throw nothingFor(config, file, id);
      // The old Claude provider is stored without `--id`, which a config that doesn't list it
      // would refuse.
      const command = mineCommandFor(provider);
      const add = providers.some((one) => one.id === id)
        ? command
        : command.replace(` --id ${id}`, "");
      lines.push(`${head}  nothing stored: ${add}${secretsDirArg(flags)}`);
      continue;
    }
    const what = (info: PersonAccount) => {
      const kind = `${provider === undefined ? "" : `${provider.harness}/`}${info.auth ?? "?"}`;
      const when =
        info.storedAt === undefined ? "" : `, stored ${info.storedAt.toISOString().slice(0, 10)}`;
      const old =
        info.legacy === true
          ? ` (the old name: ${CLI} migrate person-secrets${secretsDirArg(flags)} moves it)`
          : "";
      return `${kind}${when}${old}`;
    };
    if (accounts.length === 1 && only.account === 1 && only.name === undefined) {
      lines.push(`${head}  ${what(only)}`);
      continue;
    }
    lines.push(
      `${head}  ${countAccounts(accounts)}${accounts.length > 1 ? ", used in this order" : ""}:`,
    );
    for (const [i, one] of accounts.entries()) {
      const number = one.name === undefined ? "" : ` (Account ${one.account})`;
      lines.push(`    ${i + 1}. ${accountLabel(one)}${number}: ${what(one)}`);
    }
  }
  if (providers.length === 0) {
    lines.push("", `No personal provider is in ${file}, so nothing uses these.`);
  } else if (flags.id !== undefined && !providers.some((one) => one.id === flags.id)) {
    lines.push("", `${file} has no personal provider "${flags.id}", so nothing uses these.`);
  }
  return `${lines.join("\n")}\n`;
}

/** The caller's accounts for one provider, for a command that changes them: at least one. */
async function mineAccounts(flags: Flags, deps: AuthDeps) {
  const { config, file } = await loadMineConfig(flags, deps);
  const id = oneMineId(flags, config);
  const me = await whoAmI(undefined, deps);
  const store = personStore(config, flags, deps);
  const accounts = await store.list(me.id, id);
  if (accounts.length === 0) {
    throw inConfig(config, id)
      ? new AuthError(`You have nothing stored for ${id}. Nothing changed.`)
      : nothingFor(config, file, id);
  }
  return { id, me, store, accounts };
}

const UNTIL_DELETED = `Until it's deleted, it still counts toward the ${MAX_PERSON_ACCOUNTS} accounts a provider takes.`;

/** No account of the caller's has the name they gave. */
function noSuchAccount(accounts: readonly PersonAccount[], id: string, changed: string): AuthError {
  return new AuthError(
    `You have no account with that name for ${id}. Yours: ${calledAll(accounts) || "none"}. ${changed}`,
  );
}

/** `auth order --mine <name>...`: sets the order reviews use the caller's accounts in. */
async function authOrderMine(flags: Flags, deps: AuthDeps): Promise<string> {
  const { id, me, store, accounts } = await mineAccounts(flags, deps);
  const wanted = flags.positionals.slice(1).map((label) => {
    const one = namedAccount(accounts, label);
    if (one === undefined) throw noSuchAccount(accounts, id, "Nothing changed.");
    return one;
  });
  if (new Set(wanted).size !== wanted.length) {
    throw new AuthError("Name each account once. Nothing changed.");
  }
  const left = accounts.filter((one) => !wanted.includes(one));
  if (left.length > 0) {
    throw new AuthError(`Name every account: ${calledAll(left)} is missing. Nothing changed.`);
  }
  const result = await store.reorder(
    me.id,
    id,
    wanted.map((one) => one.account),
  );
  const order = result.accounts.map((one, i) => `  ${i + 1}. ${accountLabel(one)}\n`).join("");
  const blocked = result.runnerCannotRead ?? [];
  const chown = blocked.length === 0 ? "" : `The runner can't read it yet. ${chownHint(blocked)}`;
  if (result.failed !== undefined) {
    throw new PartlyFailed(
      `The order was only partly changed: ${errorMessage(result.failed)}\nRun the same command again to finish it.`,
      `Your ${id} accounts are now in this order:\n${order}${chown}`,
    );
  }
  return `Reviews of the pull requests you open use your ${id} accounts in this order from now on:\n${order}${chown}`;
}

/** `auth rename --mine --account <name> --name <new name>`. */
async function authRenameMine(flags: Flags, deps: AuthDeps): Promise<string> {
  const { id, me, store, accounts } = await mineAccounts(flags, deps);
  const one = namedAccount(accounts, flags.account!);
  if (one === undefined) throw noSuchAccount(accounts, id, "Nothing changed.");
  const { runnerCannotRead = [] } = await store.rename(me.id, id, one.account, flags.name!);
  return (
    `Your ${id} account ${called(one)} is now called "${flags.name!.trim()}".\n` +
    (runnerCannotRead.length === 0 ? "" : chownHint(runnerCannotRead))
  );
}

/** A path as one shell word: as is when it's plain, else single-quoted. */
function shellQuote(path: string): string {
  return /^[A-Za-z0-9_./-]+$/.test(path) ? path : `'${path.replaceAll("'", `'\\''`)}'`;
}

/** What a person's credential for `providerId` is called in messages. */
function mineNoun(providerId: string): { noun: string; short: string } {
  return providerId === LEGACY_PERSONAL_PROVIDER_ID
    ? { noun: "Claude token", short: "token" }
    : { noun: `${providerId} credential`, short: "credential" };
}

/** Removing a credential from LGTMoose doesn't revoke it: only its vendor can. */
function revokeAdvice(ids: readonly string[]): string {
  return ids.every((id) => id === LEGACY_PERSONAL_PROVIDER_ID)
    ? "If the token may have leaked, revoke it with Anthropic too, in your claude.ai settings."
    : "If one may have leaked, revoke it with its vendor too (for a Claude token, in your claude.ai settings).";
}

/**
 * `auth remove --mine` (NIC-1230): removes the caller's own credentials, and only theirs: every
 * personal provider's, or the one `--id` names. It needs only who they are, not a membership:
 * someone who left the org can still take theirs back.
 */
async function authRemoveMine(flags: Flags, deps: AuthDeps): Promise<string> {
  const { config, file } = await loadMineConfig(flags, deps);
  const me = await whoAmI(undefined, deps);
  const store = personStore(config, flags, deps);
  let ids = flags.id === undefined ? minePersonalIds(config) : [flags.id];
  if (flags.account !== undefined) {
    ids = [oneMineId(flags, config)];
  } else if (flags.id === undefined && (await strayLegacy(config, store, me.id))) {
    ids = [...ids, LEGACY_PERSONAL_PROVIDER_ID];
  }
  const stored: { id: string; accounts: PersonAccount[] }[] = [];
  for (const id of ids) stored.push({ id, accounts: await store.list(me.id, id) });
  if (flags.id !== undefined && !inConfig(config, flags.id) && stored[0]!.accounts.length === 0) {
    // Not one in the config, and nothing stored for it (a provider since taken out still is).
    throw nothingFor(config, file, flags.id);
  }
  const several = stored.filter(({ accounts }) => accounts.length > 1);
  if (several.length > 0 && !flags.all && flags.account === undefined) {
    throw new AuthError(
      `${several.map(({ id, accounts }) => `You have ${countAccounts(accounts)} for ${id}: ${calledAll(accounts)}.`).join("\n")}\n` +
        `Nothing removed. Say which with ${flags.id === undefined ? "--id <provider id> " : ""}--account <name>, or remove every one with --all.`,
    );
  }
  const targets = stored.flatMap(({ id, accounts }) => {
    const target = (one: Pick<PersonAccount, "account" | "name">) => ({
      id,
      account: one.account,
      name: personCredentialName(me.id, id, one.account),
      // Said only where it isn't just the person's one credential.
      label:
        accounts.length > 1 || one.account !== 1 || one.name !== undefined
          ? ` (${called(one)})`
          : "",
      others: accounts.length > 1 && !flags.all,
    });
    if (flags.account !== undefined) {
      // By number, one that's removed too: its secret's deletion may still need scheduling.
      const number = accountNumber(flags.account);
      const one =
        namedAccount(accounts, flags.account) ??
        (number === undefined ? undefined : { account: number });
      if (one === undefined) throw noSuchAccount(accounts, id, "Nothing removed.");
      return [target(one)];
    }
    // With nothing stored, the first, which says so, or that it's already removed.
    return accounts.length === 0 ? [target({ account: 1 })] : accounts.map(target);
  });
  const names = targets.map((target) => target.name);
  const all =
    targets.length === 1 ? `${mineNoun(targets[0]!.id).noun}${targets[0]!.label}` : "credentials";
  if (!flags.yes) {
    const go = await deps.prompter.confirm({
      message: `Delete your ${all} (${names.join(", ")}, GitHub user ${me.login})?`,
      default: false,
    });
    if (!go) throw new AuthError("Nothing deleted.");
  }
  const againWith = (which: string) =>
    `${CLI} auth remove --mine${flags.id === undefined ? "" : ` --id ${flags.id}`}${which}${secretsDirArg(flags)}`;
  let which = flags.all ? " --all" : "";
  if (flags.account !== undefined) which = ` --account ${shellQuote(flags.account)}`;
  const again = againWith(which);
  const lines: string[] = [];
  const failed: string[] = [];
  let removed = false;
  for (const { id, account, name, label, others } of targets) {
    const { short } = mineNoun(id);
    const noun = `${mineNoun(id).noun}${label}`;
    // Only the first account, with no other left, is stored again in the same secret.
    const counts = others || account !== 1;
    let result: Awaited<ReturnType<typeof store.remove>>;
    try {
      result = await store.remove(me.id, id, { account });
    } catch (error) {
      // One --id: as before. Every one: the others still go, and this one is reported.
      if (flags.id !== undefined && targets.length === 1) throw error;
      failed.push(`${name} wasn't removed: ${errorMessage(error)}`);
      continue;
    }
    switch (result.status) {
      case "missing":
        break;
      case "already-removed":
        lines.push(
          `${name} was already scheduled for deletion, so LGTMoose doesn't use it. ` +
            (counts
              ? UNTIL_DELETED
              : `If you store a new ${short} before it's deleted, the secret is kept for it, and the removed ` +
                `${short}'s version stays in it, though LGTMoose never uses it.`),
        );
        break;
      default: {
        removed = true;
        if (flags.secretsDir !== undefined) {
          lines.push(`Deleted your ${noun} from the secrets directory.`);
          break;
        }
        const legacy = id === LEGACY_PERSONAL_PROVIDER_ID;
        const stopped =
          `LGTMoose no longer uses your ${noun}: reviews of your pull requests use the ` +
          `${legacy && !others ? "configured providers" : "next credential"} from now on.`;
        // The tombstone landed, but the delete didn't.
        if (result.scheduled === false) {
          lines.push(
            `${stopped} ${name} couldn't be scheduled for deletion: run ` +
              // By number: with nothing stored there any more, it has no name.
              `${label === "" ? again : againWith(`${flags.id === undefined ? ` --id ${id}` : ""} --account 'Account ${account}'`)} ` +
              "again to schedule it.",
          );
          break;
        }
        const when =
          result.deletionDate === undefined
            ? `after ${PERSON_RECOVERY_DAYS} days`
            : `on ${result.deletionDate.toISOString().slice(0, 16).replace("T", " ")} UTC`;
        lines.push(
          `${stopped} ${name}, with every version, is deleted ${when}. ` +
            (counts
              ? UNTIL_DELETED
              : `If you store a new ${short} before then${legacy ? ` (${CLI} auth claude --mine)` : ""}, the secret is kept, and the removed ${short}'s version stays ` +
                "in it, though LGTMoose never uses it."),
        );
      }
    }
  }
  const done =
    lines.length === 0 ? "" : `${lines.join("\n")}${removed ? ` ${revokeAdvice(ids)}` : ""}\n`;
  if (failed.length > 0) {
    throw new PartlyFailed(`${failed.join("\n")}\nRun ${again} again to retry.`, done);
  }
  if (lines.length === 0) {
    throw new AuthError(`You have no ${all} stored (${names.join(", ")}).`);
  }
  return done;
}

async function authClaude(flags: Flags, deps: AuthDeps): Promise<string> {
  if (flags.mine) return authMine(MINE_KINDS.claude, flags, deps);
  const config = await loadConfig(deps);
  const provider = pickProvider(
    config,
    [{ harness: "claude-code", auth: "oauth-token" }],
    flags.id,
    "auth claude",
  );
  await confirmPlanCredential(provider, flags, deps);
  await runSetupToken(flags, deps);
  return store(config, provider, await ask(KINDS.claudeOauth, deps), deps, flags);
}

async function authCodex(flags: Flags, deps: AuthDeps): Promise<string> {
  if (flags.mine) return authMine(MINE_KINDS.codex, flags, deps);
  const config = await loadConfig(deps);
  const auth: AuthMethod = flags.accessToken ? "access-token" : "chatgpt-login";
  const provider = pickProvider(config, [{ harness: "codex", auth }], flags.id, "auth codex");
  await confirmPlanCredential(provider, flags, deps);
  if (flags.accessToken) {
    return store(config, provider, await ask(KINDS.codexAccessToken, deps), deps, flags);
  }
  return store(config, provider, await signInWithCodex(flags, deps), deps, flags);
}

/** Runs `codex login` in a temporary CODEX_HOME and returns its `auth.json`. */
async function signInWithCodex(flags: Flags, deps: AuthDeps): Promise<string> {
  deps.out(
    "\nRunning codex login in a temporary CODEX_HOME. It's deleted as soon as codex " +
      "finishes, whatever happens; the sign-in is uploaded from memory.\n\n",
  );
  return codexLogin({
    run: deps.run,
    trapSignals: deps.trapSignals,
    deviceAuth: flags.deviceAuth,
    ...(deps.tmpRoot === undefined ? {} : { tmpRoot: deps.tmpRoot }),
  }).catch((error: unknown) => {
    throw error instanceof CommandNotFound
      ? new AuthError(`${error.message} Install the Codex CLI (npm install -g @openai/codex).`)
      : error;
  });
}

async function authGrokBuild(flags: Flags, deps: AuthDeps): Promise<string> {
  if (flags.mine) return authMine(MINE_KINDS["grok-build"], flags, deps);
  const config = await loadConfig(deps);
  const provider = pickProvider(
    config,
    [
      { harness: "grok-build", auth: "api-key" },
      { harness: "grok-build", auth: "service-account" },
    ],
    flags.id,
    "auth grok-build",
  );
  await confirmPlanCredential(provider, flags, deps);
  return store(config, provider, await ask(KINDS.grokBuildKey, deps), deps, flags);
}

async function authApiKey(flags: Flags, deps: AuthDeps): Promise<string> {
  // checkFlags allows only these two.
  const vendor = flags.provider === "openai" ? "openai" : "anthropic";
  if (flags.mine) return authMine(MINE_KINDS[vendor], flags, deps);
  const config = await loadConfig(deps);
  const targets: Target[] =
    vendor === "anthropic"
      ? [
          { harness: "claude-code", auth: "api-key" },
          { harness: "agent-sdk", auth: "api-key" },
        ]
      : [{ harness: "codex", auth: "api-key" }];
  const provider = pickProvider(config, targets, flags.id, `auth api-key --provider ${vendor}`);
  const kind = vendor === "anthropic" ? KINDS.anthropicKey : KINDS.openaiKey;
  return store(config, provider, await ask(kind, deps), deps, flags);
}

/**
 * Stores the Linear API key for ticket coverage. The control task reads it to fetch the tickets
 * a PR names; no sandbox task can. A personal API key is read-only in effect: LGTMoose only
 * queries tickets, but the key carries its owner's access, so a key from an account that can
 * only read the relevant teams is best.
 */
async function authLinear(deps: AuthDeps): Promise<string> {
  const config = await loadConfig(deps);
  const value = await ask(KINDS.linearKey, deps);
  const { outcome } = await deps.credentials(config.region).putTicketKey(value);
  const verb = outcome === "created" ? "Stored" : "Replaced";
  const enabled =
    config.tickets?.provider === "linear"
      ? "Reviews from now on read the tickets each PR names."
      : `Ticket coverage is off: add tickets: { provider: "linear" } to lgtmoose.config.ts, then run ${CLI} deploy.`;
  return `${verb} the Linear API key in ${SECRET_NAMES.linearTickets} (${config.region}).\n${enabled}\n`;
}

/**
 * Stores a service-account key file's JSON. The sandbox writes it into the run's temporary home
 * with mode 0600 and points GOOGLE_APPLICATION_CREDENTIALS at it
 * (https://code.claude.com/docs/en/google-vertex-ai).
 */
async function authVertex(flags: Flags, deps: AuthDeps): Promise<string> {
  const config = await loadConfig(deps);
  const provider = pickProvider(
    config,
    [
      { harness: "claude-code", auth: "vertex" },
      { harness: "agent-sdk", auth: "vertex" },
    ],
    flags.id,
    "auth vertex",
  );
  // checkFlags makes sure the path is there.
  const path = flags.positionals[1] ?? "";
  let text: string;
  try {
    text = await deps.readKeyFile(path);
  } catch (error) {
    throw new AuthError(`Could not read ${path}: ${errorMessage(error)}`);
  }
  let key: unknown;
  try {
    key = JSON.parse(text);
  } catch {
    // Never echo the file: it holds a private key.
    throw new AuthError(`${path} isn't JSON. Download the service account's key as JSON.`);
  }
  const fields = typeof key === "object" && key !== null ? (key as Record<string, unknown>) : {};
  if (
    fields.type !== "service_account" ||
    typeof fields.private_key !== "string" ||
    typeof fields.client_email !== "string"
  ) {
    throw new AuthError(
      `${path} isn't a service-account key: it needs type "service_account", client_email and private_key.`,
    );
  }
  // Runs need a project: the config's, else the key's own.
  if (provider.vertex?.projectId === undefined && typeof fields.project_id !== "string") {
    throw new AuthError(
      `${path} has no project_id. Set ${provider.id}.vertex.projectId in lgtmoose.config.ts.`,
    );
  }
  return store(config, provider, JSON.stringify(key), deps, flags);
}

async function authBedrock(flags: Flags, deps: AuthDeps): Promise<{ text: string; ok: boolean }> {
  const config = await loadConfig(deps);
  const region = config.region;
  const bedrockProviders = config.providers.filter((p) => p.auth === "bedrock");
  if (flags.id !== undefined && !bedrockProviders.some((p) => p.id === flags.id)) {
    throw new AuthError(`No provider "${flags.id}" with bedrock auth in lgtmoose.config.ts.`);
  }
  const checked = bedrockProviders.filter((p) => flags.id === undefined || p.id === flags.id);
  const tiers = checked.flatMap((provider) =>
    TIERS.flatMap((tier) => {
      const configured = modelFor(provider, tier);
      return configured === undefined ? [] : [{ provider, tier, model: parseModel(configured) }];
    }),
  );

  deps.out(`Checking Anthropic model access on Bedrock in ${region}…\n`);
  // Legacy models cost a call each, so only the ones a tier pins are checked.
  const legacyToCheck = new Set(
    tiers.flatMap(({ model }) => (model.kind === "id" ? [model.id] : [])),
  );
  const bedrock = deps.bedrock(region);
  // One after the other: Bedrock's control plane throttles bursts, and if the profile listing
  // fails there's no point starting the availability checks.
  const profiles = await bedrock.inferenceProfiles();
  const models = await bedrock.anthropicModels({ legacyToCheck });
  const facts: BedrockFacts = { models, profiles, region, reach: reachOf(models, profiles) };
  const current = models.filter((model) => !model.legacy);
  // Usable means callable here too: access granted, and an id this region can call it by.
  const usable = current.filter((model) => model.usable);
  const callable = usable.filter((model) => (facts.reach.get(model.modelId)?.length ?? 0) > 0);
  const maybe = usable.filter((model) => facts.reach.get(model.modelId) === undefined);
  const lines = current
    .toSorted((a, b) => a.modelId.localeCompare(b.modelId))
    .map((model) => modelLine(model, facts));

  const tierLines: string[] = [];
  const problems: Problem[] = [];
  let anyChecked = false;
  let anyBlocked = false;
  for (const { provider, tier, model } of tiers) {
    const verdict = tierVerdict(model, provider.id, tier, facts);
    if (verdict.state !== "not checked") anyChecked = true;
    if (verdict.state === "blocked") {
      anyBlocked = true;
      problems.push(...verdict.problems);
    }
    tierLines.push(
      `  ${verdict.state.padEnd(11)}  ${provider.id} ${tier} (${model.configured}): ${verdictDetail(verdict)}`,
    );
  }

  const notes: string[] = [];
  if (bedrockProviders.length === 0) {
    notes.push(
      'No provider in lgtmoose.config.ts uses bedrock yet. Add { id: "bedrock", harness: ' +
        '"claude-code", auth: "bedrock" } to providers to use it.',
    );
  }
  // The tiers decide. With none to check, the best this can say is whether anything is usable.
  const nothingUsable = !anyChecked && callable.length === 0 && maybe.length === 0;
  const ok = !anyBlocked && !nothingUsable;
  if (nothingUsable) {
    notes.push(
      current.length === 0
        ? `Bedrock offers no Anthropic models in ${region}.`
        : "This account can't use any Anthropic model here.",
    );
    for (const model of current) problems.push(...reachProblems(model, facts));
  }
  if (profiles === undefined) {
    notes.push(
      "Couldn't list inference profiles (this AWS identity lacks bedrock:ListInferenceProfiles), " +
        "so profile ids weren't checked. On-demand ids were.",
    );
  }
  if (models.some((model) => model.usable && model.callerAuthorized === false)) {
    notes.push(
      "Your own AWS identity isn't allowed to invoke some of these models. That's about you, " +
        "not the sandbox: deploy gives the sandbox task role its own Bedrock access.",
    );
  }
  notes.push("Bedrock needs no stored secret: sandbox tasks sign in with their IAM role.");
  const tierBlock = tierLines.length > 0 ? ["", "Configured tiers:", ...tierLines] : [];
  // Each problem printed above has one fix; print each fix once.
  const fixes = [...new Set(problems.map((problem) => fixText(problem.fix, region)))];
  if (nothingUsable && current.length === 0) fixes.push(fixText({ kind: "region" }, region));
  // After the diagnosis notes, so what's wrong comes before what to do.
  const fixBlock = fixes.length > 0 ? ["", "To fix:", ...fixes.map((fix) => `  - ${fix}`)] : [];
  return {
    text: [
      "Anthropic models (ids to pin):",
      ...lines,
      ...tierBlock,
      "",
      ...notes,
      ...fixBlock,
      "",
    ].join("\n"),
    ok,
  };
}

type ParsedModel = { configured: string } & (
  | { kind: "alias"; families: readonly string[] }
  | { kind: "id"; id: string; prefix: string | undefined }
  | { kind: "unchecked"; why: string }
  | { kind: "invalid"; why: string }
);

/** What a tier's configured model value means under Bedrock auth. */
function parseModel(configured: string): ParsedModel {
  const value = configured.replace(MODEL_MODIFIER, "");
  const families = Object.hasOwn(MODEL_ALIAS_FAMILIES, value)
    ? MODEL_ALIAS_FAMILIES[value]
    : undefined;
  if (families !== undefined) return { configured, kind: "alias", families };
  if (value === "default") {
    return { configured, kind: "unchecked", why: "Claude Code's default model, chosen at runtime" };
  }
  if (value.startsWith("arn:")) {
    return { configured, kind: "unchecked", why: "an ARN, which this can't look up" };
  }
  const match = BEDROCK_MODEL_ID.exec(value);
  const id = match?.[2];
  if (id === undefined) {
    return {
      configured,
      kind: "invalid",
      why:
        "not a Bedrock model id: under bedrock auth, use anthropic.… or a profile id such as " +
        "us.anthropic.…",
    };
  }
  // A context-window variant (`…:0:200k`) shares its base model's access.
  return { configured, kind: "id", id: id.replace(CONTEXT_VARIANT, ""), prefix: match?.[1] };
}

/** Bedrock doesn't always say how a model is called; then assume it can be. */
const supports = (model: ModelAccess, type: string) =>
  model.inferenceTypes.length === 0 || model.inferenceTypes.includes(type);

const NEEDS_PROFILE_LIST = "needs bedrock:ListInferenceProfiles";

/**
 * The ids this region can call a model by: its own id when it's callable on demand, else the
 * system-defined inference profiles Bedrock lists for it here. Empty when there's no way to
 * call it here; undefined when the profiles couldn't be listed.
 */
function pinnableIds(
  model: ModelAccess,
  profiles: readonly InferenceProfile[] | undefined,
): string[] | undefined {
  if (supports(model, "ON_DEMAND")) return [model.modelId];
  if (profiles === undefined) return undefined;
  return profiles.filter((profile) => profile.modelId === model.modelId).map((p) => p.id);
}

/** Each model's pinnable ids, worked out once. */
function reachOf(
  models: readonly ModelAccess[],
  profiles: readonly InferenceProfile[] | undefined,
): ReadonlyMap<string, string[] | undefined> {
  return new Map(models.map((model) => [model.modelId, pinnableIds(model, profiles)]));
}

/**
 * One concrete reason a tier or model can't run here, as printed, and its one fix. The fix
 * comes straight from the problem, never from guessing at the reason.
 */
interface Problem {
  text: string;
  fix: Fix;
}

type Fix =
  | { kind: "access" }
  | { kind: "region" }
  | { kind: "recheck" }
  | { kind: "wait" }
  | { kind: "profiles" }
  | { kind: "id"; provider: string; tier: Tier };

/** The sentence a fix prints. Equal sentences are printed once. */
function fixText(fix: Fix, region: string): string {
  switch (fix.kind) {
    case "access":
      return (
        `Request model access (and accept its agreement) in the Bedrock console for ${region}, ` +
        "then run this again."
      );
    case "wait":
      return "Wait a few minutes for the model agreement to go through, then run this again.";
    case "region":
      return "Pick another region, or a model that has an inference profile here.";
    case "recheck":
      return "Run this again; if a model still can't be checked, pin a different one.";
    case "profiles":
      return "Grant bedrock:ListInferenceProfiles to check inference profile ids.";
    default:
      return `Fix the id in ${fix.provider}.models.${fix.tier}.`;
  }
}

/** Bedrock's own problems with a model, as tier or list problems. */
function modelProblems(model: ModelAccess): Problem[] {
  return model.problems.map((problem) => ({ text: problem.text, fix: { kind: problem.fix } }));
}

const NO_ROUTE = "no way to call it here (no on-demand use, no inference profile in this region)";
const PROFILE_ONLY: Problem = {
  text: `callable only through an inference profile (${NEEDS_PROFILE_LIST})`,
  fix: { kind: "profiles" },
};

/**
 * What stops a model being called here, most decisive first: not offered in this region, or
 * no way to call it here, is the only fix that matters, so access or agreement problems are
 * left out then. Otherwise Bedrock's own problems; for a usable model, whether its route is
 * known. Empty when it can be called.
 */
function reachProblems(model: ModelAccess, facts: BedrockFacts): Problem[] {
  const notHere = modelProblems(model).filter((problem) => problem.fix.kind === "region");
  if (notHere.length > 0) return notHere;
  const ids = facts.reach.get(model.modelId);
  if (ids?.length === 0) return [{ text: NO_ROUTE, fix: { kind: "region" } }];
  if (!model.usable) return modelProblems(model);
  return ids === undefined ? [PROFILE_ONLY] : [];
}

/** One line of the model list: whether it's usable here, and the ids to pin if so. */
function modelLine(model: ModelAccess, facts: BedrockFacts): string {
  const problems = reachProblems(model, facts);
  if (problems.length === 0) {
    return `  ok       ${(facts.reach.get(model.modelId) ?? []).join(" or ")}`;
  }
  // Callable, just through a route this identity can't list: not known to be blocked.
  const label = problems.every((p) => p === PROFILE_ONLY) ? "unknown" : "blocked";
  return `  ${label}  ${model.modelId}: ${problems.map((p) => p.text).join(", ")}`;
}

type Verdict =
  | { state: "ok"; detail: string }
  | { state: "not checked"; detail: string }
  /** A blocked tier always says what's wrong, which is also how its fixes are found. */
  | { state: "blocked"; subject: string; problems: readonly [Problem, ...Problem[]] };

function blocked(subject: string, problems: readonly Problem[]): Verdict {
  const [first, ...rest] = problems;
  if (first === undefined) throw new Error(`blocked without a problem: ${subject}`);
  return { state: "blocked", subject, problems: [first, ...rest] };
}

/** What a verdict prints after the tier's name. */
function verdictDetail(verdict: Verdict): string {
  if (verdict.state !== "blocked") return verdict.detail;
  const problems = verdict.problems.map((p) => p.text).join(", ");
  return verdict.subject === "" ? problems : `${verdict.subject}: ${problems}`;
}

interface BedrockFacts {
  models: readonly ModelAccess[];
  /** Undefined when they couldn't be listed. */
  profiles: readonly InferenceProfile[] | undefined;
  region: string;
  /** Each model's pinnable ids (`pinnableIds`). */
  reach: ReadonlyMap<string, string[] | undefined>;
}

/** Whether a tier's model can run on Bedrock here. "not checked" is reported, never failed. */
function tierVerdict(
  model: ParsedModel,
  provider: string,
  tier: Tier,
  facts: BedrockFacts,
): Verdict {
  switch (model.kind) {
    case "unchecked":
      return { state: "not checked", detail: model.why };
    case "invalid":
      return blocked("", [{ text: model.why, fix: { kind: "id", provider, tier } }]);
    case "alias":
      return familyVerdict(model.families, tier, facts);
    default:
      return idVerdict(model.id, model.prefix, { kind: "id", provider, tier }, facts);
  }
}

/**
 * Aliases can't be checked from here: Claude Code picks the model at runtime, perhaps not one
 * this would pick. So the verdict is informational, except that a family with no callable
 * model at all is certain to fail; then each member's own problems say why.
 */
function familyVerdict(families: readonly string[], tier: Tier, facts: BedrockFacts): Verdict {
  const hints: string[] = [];
  for (const family of families) {
    const pattern = new RegExp(`^anthropic\\.claude-(?:[\\d-]+-)?${family}(?:-|$)`);
    const members = facts.models.filter((m) => !m.legacy && pattern.test(m.modelId));
    const ids: string[] = [];
    let unknown = 0;
    for (const model of members) {
      if (!model.usable) continue;
      const pins = facts.reach.get(model.modelId);
      if (pins === undefined) unknown += 1;
      else ids.push(...pins);
    }
    if (ids.length === 0 && unknown === 0) {
      const subject = `no usable ${family} model in ${facts.region}`;
      if (members.length === 0) {
        return blocked(subject, [
          { text: `Bedrock offers no ${family} model here`, fix: { kind: "region" } },
        ]);
      }
      return blocked(
        subject,
        members.flatMap((model) =>
          reachProblems(model, facts).map((p) => ({ ...p, text: `${model.modelId} ${p.text}` })),
        ),
      );
    }
    const more = unknown > 0 ? ` (and ${unknown} more: ${NEEDS_PROFILE_LIST})` : "";
    hints.push(`usable ${family} ids here: ${ids.join(", ") || "none listed"}${more}`);
  }
  return {
    state: "not checked",
    detail:
      `Claude Code picks the ${families.join(" and ")} model at runtime. Pin a model id in ` +
      `models.${tier} to have it checked (${hints.join("; ")})`,
  };
}

/** A concrete id passes only if this region can call it exactly as written. */
function idVerdict(
  id: string,
  prefix: string | undefined,
  /** The fix for an id pinned the wrong way: this tier's entry in its provider's models. */
  idFix: Fix,
  facts: BedrockFacts,
): Verdict {
  const access = facts.models.find((candidate) => candidate.modelId === id);
  if (access === undefined) {
    return blocked(id, [{ text: `isn't offered in ${facts.region}`, fix: { kind: "region" } }]);
  }
  const subject = prefix === undefined ? id : `${prefix}.${id}`;
  const ids = facts.reach.get(access.modelId);
  // Not offered here, or no way to call it here: that alone decides, whatever else is wrong.
  let route = modelProblems(access).filter((problem) => problem.fix.kind === "region");
  if (route.length === 0 && ids?.length === 0)
    route = [{ text: NO_ROUTE, fix: { kind: "region" } }];
  if (route.length > 0) return blocked(subject, route);

  // The pin is checked whether or not access is granted, so both show in one run.
  const pin: Problem[] = [];
  const wrongPin = (text: string) => {
    if (ids === undefined) {
      pin.push({ text, fix: idFix }, { text: NEEDS_PROFILE_LIST, fix: { kind: "profiles" } });
    } else {
      pin.push({ text: `${text}; use ${ids.join(" or ")}`, fix: idFix });
    }
  };
  let unchecked = false;
  if (prefix === undefined) {
    if (!supports(access, "ON_DEMAND")) wrongPin("can only be called through an inference profile");
  } else if (!supports(access, "INFERENCE_PROFILE")) {
    // Bedrock says it has no profiles at all: any profile id is wrong, listed or not.
    wrongPin("has no inference profile");
  } else if (facts.profiles === undefined) {
    unchecked = true;
  } else if (!facts.profiles.some((profile) => profile.id === subject && profile.modelId === id)) {
    wrongPin(`isn't an inference profile ${facts.region} can call`);
  }

  const problems = [...(access.usable ? [] : modelProblems(access)), ...pin];
  if (problems.length > 0) return blocked(subject, problems);
  const legacy = access.legacy ? " (legacy: Bedrock is retiring it)" : "";
  if (unchecked)
    return { state: "not checked", detail: `${subject}${legacy}: ${NEEDS_PROFILE_LIST}` };
  return { state: "ok", detail: `${subject}${legacy}` };
}

async function authList(deps: AuthDeps): Promise<string> {
  const config = await loadConfig(deps);
  const stored = await deps.credentials(config.region).list();
  const byName = new Map(stored.map((secret) => [secret.name, secret]));
  const width = Math.max(...config.providers.map((p) => p.id.length));
  const date = (when: Date | undefined) =>
    when === undefined ? "" : `, changed ${when.toISOString().slice(0, 10)}`;

  const lines = [`Providers in lgtmoose.config.ts (${config.region}):`];
  for (const provider of config.providers) {
    const head = `  ${provider.id.padEnd(width)}  ${provider.harness}/${provider.auth}`;
    if (provider.credentials === "personal") {
      lines.push(
        `${head}  personal: each person stores their own ` + `(${mineCommandFor(provider)})`,
      );
      continue;
    }
    if (!providerNeedsSecret(provider)) {
      lines.push(`${head}  no secret needed: uses the task's IAM role`);
      continue;
    }
    const secret = byName.get(SECRET_NAMES.provider(provider.id));
    if (secret === undefined) {
      lines.push(`${head}  missing: run ${CLI} auth (see --help)`);
    } else if (
      (secret.auth !== undefined && secret.auth !== provider.auth) ||
      (secret.harness !== undefined && storedHarness(secret.harness) !== provider.harness)
    ) {
      lines.push(
        `${head}  stored for ${secret.harness ?? "?"}/${secret.auth ?? "?"}, not ` +
          `${provider.harness}/${provider.auth}: run auth for it again`,
      );
    } else {
      lines.push(`${head}  stored${date(secret.lastChanged)}`);
    }
  }
  const configured = new Set(sharedProviders(config).map((p) => SECRET_NAMES.provider(p.id)));
  const orphans = stored.filter((secret) => !configured.has(secret.name));
  if (orphans.length > 0) {
    lines.push("", "Stored, but no provider in lgtmoose.config.ts uses them:");
    for (const secret of orphans) {
      const what = secret.harness === undefined ? "" : ` (${secret.harness}/${secret.auth ?? "?"})`;
      lines.push(`  ${secret.name}${what}${date(secret.lastChanged)}`);
    }
  }
  return `${lines.join("\n")}\n`;
}

async function authRemove(flags: Flags, deps: AuthDeps): Promise<string> {
  if (flags.mine) return authRemoveMine(flags, deps);
  const id = flags.positionals[1] ?? "";
  const config = await loadConfig(deps);
  const name = SECRET_NAMES.provider(id);
  const inUse = sharedProviders(config).some((p) => p.id === id && providerNeedsSecret(p));
  if (inUse) {
    deps.out(
      `Provider "${id}" is still in lgtmoose.config.ts. Its reviews fail until you store a new ` +
        "credential or remove it from the config, and deploy refuses to run.\n",
    );
  }
  if (!flags.yes) {
    const go = await deps.prompter.confirm({
      message: `Delete ${name} in ${config.region}?`,
      default: false,
    });
    if (!go) throw new AuthError("Nothing deleted.");
  }
  const result = await deps.credentials(config.region).remove(id, RECOVERY_DAYS);
  const restore = `Running auth for "${id}" before then restores it with the new value.\n`;
  const utc = (date: Date) => `${date.toISOString().slice(0, 16).replace("T", " ")} UTC`;
  switch (result.status) {
    case "missing":
      throw new AuthError(`${name} doesn't exist in ${config.region}.`);
    case "scheduled": {
      const when =
        result.deletionDate === undefined
          ? `in ${RECOVERY_DAYS} days`
          : `on ${utc(result.deletionDate)}`;
      return `Scheduled ${name} for deletion ${when}. ${restore}`;
    }
    default: {
      // Secrets Manager only says when the earlier remove ran, not its recovery window.
      const since = result.scheduledSince === undefined ? "" : ` on ${utc(result.scheduledSince)}`;
      return (
        `${name} was already scheduled for deletion by an earlier remove${since}; that ` +
        `schedule still applies (Secrets Manager deletes it 7 to 30 days after). ${restore}`
      );
    }
  }
}

/** `lgtmoose auth`. */
export async function runAuth(
  argv: readonly string[],
  getDeps: () => Promise<AuthDeps>,
): Promise<CommandResult> {
  let flags: Flags;
  try {
    flags = parseFlags(argv);
    if (flags.help) return { exitCode: 0, stdout: AUTH_HELP, stderr: "" };
    if (flags.positionals[0] === undefined) return { exitCode: 1, stdout: "", stderr: AUTH_HELP };
    if (flags.positionals[0] === "cursor") {
      // Cursor is now Grok Build; the old method name points at the new one.
      return {
        exitCode: 1,
        stdout: "",
        stderr: `auth cursor is now auth grok-build (Cursor is now Grok Build): run ${CLI} auth grok-build.\n`,
      };
    }
    checkFlags(flags.positionals[0], flags);
  } catch (error) {
    if (error instanceof UsageError) {
      return { exitCode: 1, stdout: "", stderr: `${error.message}\n\n${AUTH_HELP}` };
    }
    throw error;
  }

  const method = flags.positionals[0];
  const deps = await getDeps();
  try {
    switch (method) {
      case "bedrock": {
        const { text, ok } = await authBedrock(flags, deps);
        return ok
          ? { exitCode: 0, stdout: text, stderr: "" }
          : { exitCode: 1, stdout: "", stderr: text };
      }
      case "claude":
        return ok(await authClaude(flags, deps));
      case "codex":
        return ok(await authCodex(flags, deps));
      case "grok-build":
        return ok(await authGrokBuild(flags, deps));
      case "api-key":
        return ok(await authApiKey(flags, deps));
      case "vertex":
        return ok(await authVertex(flags, deps));
      case "linear":
        return ok(await authLinear(deps));
      case "list":
        return ok(flags.mine ? await authListMine(flags, deps) : await authList(deps));
      case "order":
        return ok(await authOrderMine(flags, deps));
      case "rename":
        return ok(await authRenameMine(flags, deps));
      default:
        return ok(await authRemove(flags, deps));
    }
  } catch (error) {
    if (isPromptCancel(error) || error instanceof LoginInterrupted) {
      // A LoginInterrupted can say the temporary directory couldn't be removed.
      const detail = error instanceof LoginInterrupted ? ` ${error.message}` : "";
      return { exitCode: 130, stdout: "", stderr: `auth cancelled. Nothing stored.${detail}\n` };
    }
    if (error instanceof UsageError) {
      return { exitCode: 1, stdout: "", stderr: `${error.message}\n\n${AUTH_HELP}` };
    }
    if (error instanceof PartlyFailed) {
      return { exitCode: 1, stdout: error.stdout, stderr: `${error.message}\n` };
    }
    const message = errorMessage(error);
    return { exitCode: 1, stdout: "", stderr: `auth ${method} failed: ${message}\n` };
  }
}

function ok(stdout: string): CommandResult {
  return { exitCode: 0, stdout, stderr: "" };
}
