import type { ProviderConfig } from "./deploy.js";
import { REPO_FULL_NAME, VERIFY_ENVIRONMENT_NAME, VERIFY_VARIABLE_NAME } from "./verify-runs.js";

/**
 * Secrets Manager names. `lgtmoose setup` and `lgtmoose auth` write these; the CDK stacks only
 * reference them, so a redeploy never overwrites a credential.
 *
 * The names are fixed, so one AWS account and region holds one LGTMoose install: a second
 * install there would overwrite the first one's App credentials. NIC-852 adds a deployment
 * name to lift that.
 */
export const SECRET_NAMES = {
  /** JSON: { appId, slug, privateKey, clientId, clientSecret, webhookSecretSha256 } */
  githubApp: "lgtmoose/github-app",
  /**
   * The webhook HMAC secret, as plain text. Kept apart from the App's private key so the
   * internet-facing gateway can verify deliveries without being able to act as the App.
   */
  githubWebhook: "lgtmoose/github-webhook-secret",
  /**
   * JSON: { clientId, clientSecret }, the App's OAuth client for the dashboard's sign-in. A copy
   * kept apart from `githubApp`, so the dashboard API can sign people in without being able to
   * act as the App. `lgtmoose deploy` copies it from `githubApp` when the dashboard is on, and
   * again whenever the App's client changes.
   */
  githubAppOAuth: "lgtmoose/github-app-oauth",
  /**
   * One per provider that needs a stored credential, written by `lgtmoose auth`. The value is
   * the credential as plain text, exactly what the sandbox reads from
   * `LGTMOOSE_PROVIDER_CREDENTIAL`: a token or key, or for a Codex ChatGPT sign-in the whole
   * `auth.json`. Tagged with `PROVIDER_CREDENTIAL_TAGS`. See docs/credentials.md.
   */
  provider: (providerId: string) => `${PROVIDER_SECRET_PREFIX}${providerId}`,
  /**
   * The OpenAI API key for learnings embeddings (`learnings.embeddings.provider: openai`), as
   * plain text. Read by the control task only; sandbox tasks never see it.
   */
  openAiEmbeddings: "lgtmoose/embeddings/openai",
  /**
   * The Linear API key for ticket coverage (`tickets.provider: linear`), as plain text, written
   * by `lgtmoose auth linear`. Read by the control task only; sandbox tasks never see it.
   */
  linearTickets: "lgtmoose/tickets/linear",
  /**
   * One person's own Claude token (NIC-1230), from `lgtmoose auth claude --mine`, keyed by their
   * numeric GitHub user ID (a login can be renamed). The value is the `sk-ant-oat…` token as
   * plain text. Tagged like a provider credential, with `PERSON_CREDENTIAL_KIND`. Only the
   * credential broker reads it; no task definition or task role can.
   */
  person: (githubUserId: number) => `${PERSON_SECRET_PREFIX}${assertGitHubUserId(githubUserId)}`,
  /**
   * One person's own credential for one personal provider (`credentials: "personal"`), keyed by
   * their numeric GitHub user ID and the provider's id. The value is what that provider's auth
   * method stores (a token, an API key, a Codex `auth.json`), tagged with the method
   * (`PERSON_CREDENTIAL_TAGS.auth`). `person(id)` is the deprecated Claude-only name, read for
   * `LEGACY_PERSONAL_PROVIDER_ID` until it's migrated. This is the person's account 1; accounts 2
   * to `MAX_PERSON_ACCOUNTS` add their number: `lgtmoose/person/<id>/<provider>/<n>`. No provider
   * id has a `/`, so none can name another's account.
   */
  personProvider: (githubUserId: number, providerId: string, account = 1) =>
    `${PERSON_SECRET_PREFIX}${assertGitHubUserId(githubUserId)}/${assertProviderId(providerId)}` +
    (assertPersonAccount(account) === 1 ? "" : `/${account}`),
  /**
   * One verify environment (NIC-1319): the variables a verify run of `owner/name` gets, as a JSON
   * object of names to values, written by `lgtmoose verify env set`. Lowercased, as GitHub
   * compares names. Tagged with `VERIFY_ENVIRONMENT_TAGS`. Only the verify runner may read it
   * (NIC-1321): no review task, control task or Lambda role can.
   */
  verifyEnvironment: (repo: string, environment: string) =>
    `${verifyEnvironmentPrefix(repo)}${assertVerifyEnvironment(environment)}`,
  /**
   * One secret variable of a verify environment (NIC-1910), stored on its own: its value as plain
   * text, under its environment's name. An environment's name has no `/`, so this never names an
   * environment. Tagged with `VERIFY_ENVIRONMENT_TAGS`, `variable` among them. Only the control
   * task reads it, as it reads the environment's.
   */
  verifyVariable: (repo: string, environment: string, name: string) =>
    `${verifyVariablePrefix(repo, environment)}${assertVerifyVariable(name)}`,
} as const;

function assertProviderId(providerId: string): string {
  if (!/^[a-z][a-z0-9-]{0,31}$/.test(providerId)) {
    throw new Error(`not a provider id: ${JSON.stringify(providerId)}`);
  }
  return providerId;
}

/** Every person's token's name starts with this; the broker may read only these. */
export const PERSON_SECRET_PREFIX = "lgtmoose/person/";

/** How many accounts one person may store for one personal provider (NIC-2618). */
export const MAX_PERSON_ACCOUNTS = 5;

/** The numbers past the first a person's accounts for one provider may have. */
export const FURTHER_PERSON_ACCOUNTS: readonly number[] = Array.from(
  { length: MAX_PERSON_ACCOUNTS - 1 },
  (_, i) => i + 2,
);

/** An account's number: fixed when it's stored, whatever its place in the person's order. */
export function assertPersonAccount(account: number): number {
  if (!Number.isInteger(account) || account < 1 || account > MAX_PERSON_ACCOUNTS) {
    throw new Error(`Not a personal account's number: ${account}`);
  }
  return account;
}

/** The kind tag's value on a person's token (`PERSON_CREDENTIAL_TAGS.kind`). */
export const PERSON_CREDENTIAL_KIND = "person-credential";

/**
 * How long a removed person token can be restored on AWS: its deletion's recovery window
 * (storing a token again restores it). The dashboard's role may not delete one with less.
 */
export const PERSON_RECOVERY_DAYS = 7;

/**
 * What a removed person token's secret holds (NIC-1231): removing one first overwrites the value
 * with this, then schedules the deletion. So restoring the secret, which storing a new token
 * within `PERSON_RECOVERY_DAYS` does first, can only ever bring this back, never the old token.
 * Every reader takes it as no token (`isPersonTokenTombstone`).
 */
export const PERSON_TOKEN_TOMBSTONE = '{"removed":true}';

/**
 * The largest credential value a person may store, in bytes: a Codex `auth.json` is a few KB.
 * The handoff that carries one to a task is sized from it.
 */
export const MAX_PERSON_CREDENTIAL_BYTES = 16 * 1024;

/** The description a removed person token's secret carries, so it can be told apart unread. */
export const PERSON_REMOVED_DESCRIPTION =
  "Removed: holds no token. Scheduled for deletion by lgtmoose auth remove --mine or the dashboard.";

/** Whether a person token's stored value is the tombstone a removal leaves. */
export function isPersonTokenTombstone(value: string): boolean {
  return value.trim() === PERSON_TOKEN_TOMBSTONE;
}

/**
 * Tag keys on a person's token. They describe the secret without its value: `app` is
 * `lgtmoose`, `kind` is `PERSON_CREDENTIAL_KIND`, `person` the numeric GitHub user ID, `login`
 * their login when they stored it (logins can be renamed: the ID is what counts), `harness`
 * `claude-code` and `auth` `oauth-token`. `firstStored` is when this token was first stored, with
 * its fingerprint (`personFirstStoredTag`): storing the same token again keeps it, so its expiry
 * counts from then. Without it, from the current version's creation date. `order` is the account's
 * place among the person's accounts for the provider (`personAccountOrder`), and `name` what the
 * person calls it: shown to them alone, never logged.
 */
export const PERSON_CREDENTIAL_TAGS = {
  app: "app",
  kind: "lgtmoose:kind",
  person: "lgtmoose:person",
  login: "lgtmoose:login",
  harness: "lgtmoose:harness",
  auth: "lgtmoose:auth",
  /** The personal provider's id, on `personProvider` secrets. */
  provider: "lgtmoose:provider",
  firstStored: "lgtmoose:first-stored",
  order: "lgtmoose:order",
  name: "lgtmoose:name",
} as const;

/** The `order` tag's place, or undefined without a valid one: the account's number then counts. */
export function personAccountOrder(value: string | undefined): number | undefined {
  const text = value?.trim() ?? "";
  return /^[1-9]\d?$/.test(text) ? Number(text) : undefined;
}

/**
 * The `firstStored` tag's value: a token's fingerprint (12 hex characters of its SHA-256, never
 * the token), when it was first stored, and the version it was last written as, as
 * `<fingerprint>/<ISO date>/<version ID>`. A reader trusts the date only while that version is
 * current: a tag left from an earlier token (its update failed) is ignored.
 */
export function personFirstStoredTag(fingerprint: string, at: Date, versionId: string): string {
  return `${fingerprint}/${at.toISOString()}/${versionId}`;
}

/** The `firstStored` tag's parts, or undefined when it isn't one. */
export function parsePersonFirstStored(
  value: string | undefined,
): { fingerprint: string; at: Date; versionId: string } | undefined {
  const match =
    /^([0-9a-f]{12})\/(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z)\/([0-9A-Za-z-]{1,64})$/.exec(
      value ?? "",
    );
  if (match === null) return undefined;
  const at = new Date(match[2] ?? "");
  if (Number.isNaN(at.getTime())) return undefined;
  return { fingerprint: match[1] ?? "", at, versionId: match[3] ?? "" };
}

/**
 * When a person's current token was first stored: the `firstStored` tag's date, when the tag
 * names the current version; otherwise that version's creation date.
 */
export function personTokenFirstStored(
  tags: readonly { Key?: string | undefined; Value?: string | undefined }[] | undefined,
  currentVersion: string | undefined,
  currentSince: Date | undefined,
): Date | undefined {
  const tag = parsePersonFirstStored(
    tags?.find((t) => t.Key === PERSON_CREDENTIAL_TAGS.firstStored)?.Value,
  );
  return tag !== undefined && tag.versionId === currentVersion ? tag.at : currentSince;
}

/**
 * When the person stored the credential, by its `firstStored` tag, whichever version is current:
 * a sign-in's refresh writes a new version and leaves the tag.
 */
export function personStoredTag(
  tags: readonly { Key?: string | undefined; Value?: string | undefined }[] | undefined,
): Date | undefined {
  return parsePersonFirstStored(
    tags?.find((t) => t.Key === PERSON_CREDENTIAL_TAGS.firstStored)?.Value,
  )?.at;
}

/** Every person's token's cooldown key in `provider_cooldowns` starts with this. */
export const PERSON_COOLDOWN_PREFIX = "person:";

/** The cooldown key of a person's token in `provider_cooldowns` (NIC-1230). */
export function personCooldownKey(githubUserId: number): string {
  return `${PERSON_COOLDOWN_PREFIX}${assertGitHubUserId(githubUserId)}`;
}

/** The cooldown key of one person's credential for one personal provider: `person:<id>:<provider>`. */
export function personProviderCooldownKey(githubUserId: number, providerId: string): string {
  return `${personCooldownKey(githubUserId)}:${assertProviderId(providerId)}`;
}

/** A GitHub user ID: a positive whole number. Anything else never names a secret. */
export function assertGitHubUserId(id: number): number {
  if (!Number.isSafeInteger(id) || id <= 0) throw new Error(`Not a GitHub user ID: ${id}`);
  return id;
}

/**
 * Whether a value looks like a Claude Code OAuth token from `claude setup-token` (`sk-ant-oat…`):
 * one run of token characters. A person's token is checked with this before it's stored, and
 * again before the broker hands it to a review.
 */
export function isClaudeOauthToken(value: string): boolean {
  return /^sk-ant-oat[A-Za-z0-9_-]{10,500}$/.test(value.trim());
}

/** Every provider credential's name starts with this, so they can be listed together. */
export const PROVIDER_SECRET_PREFIX = "lgtmoose/provider/";

/**
 * Tag keys on each provider credential. They describe the secret without its value, so the
 * credential broker and `lgtmoose auth list` can tell what a secret holds without reading it.
 */
export const PROVIDER_CREDENTIAL_TAGS = {
  /** Always `lgtmoose`, on every secret LGTMoose writes. */
  app: "app",
  /** Always `PROVIDER_CREDENTIAL_KIND`. */
  kind: "lgtmoose:kind",
  /** The provider's `id` in lgtmoose.config.ts. */
  provider: "lgtmoose:provider",
  /** Its `harness`, such as `codex`. */
  harness: "lgtmoose:harness",
  /** Its `auth`, such as `chatgpt-login`. */
  auth: "lgtmoose:auth",
} as const;

export const PROVIDER_CREDENTIAL_KIND = "provider-credential";

/** Bedrock uses the task's IAM role; every other auth method needs a stored credential. */
export function providerNeedsSecret(provider: Pick<ProviderConfig, "auth">): boolean {
  return provider.auth !== "bedrock";
}

/** Every verify environment's name starts with this. */
export const VERIFY_SECRET_PREFIX = "lgtmoose/verify/";

/**
 * How long a removed verify environment can be restored on AWS, as for provider credentials. The
 * dashboard's role may not delete one with less (NIC-1875).
 */
export const VERIFY_RECOVERY_DAYS = 7;

/** The kind tag's value on a verify environment. */
export const VERIFY_ENVIRONMENT_KIND = "verify-environment";

/** Tag keys on a verify environment: what it is for, never its values. */
export const VERIFY_ENVIRONMENT_TAGS = {
  app: "app",
  kind: "lgtmoose:kind",
  /** `owner/name`, lowercased. */
  repo: "lgtmoose:repo",
  environment: "lgtmoose:environment",
  /**
   * The variables' names, space-separated, as many as fit in a tag (256 characters), so listing
   * them never reads the secret. Never their values.
   */
  keys: "lgtmoose:keys",
  /** How many variables there are, for when `keys` couldn't hold every name. */
  keyCount: "lgtmoose:key-count",
  /**
   * The names that start with `VERIFY_LOGIN_PREFIX`, space-separated, cut to fit as `keys` is:
   * what the verification planner may have scenarios type (NIC-1874). Never their values. A
   * secret stored before this tag has only `keys`.
   */
  loginKeys: "lgtmoose:login-keys",
  /**
   * On a secret variable stored on its own (`SECRET_NAMES.verifyVariable`, NIC-1910): its name.
   * A secret with this tag is never an environment.
   */
  variable: "lgtmoose:variable",
} as const;

/**
 * The prefix of a verify environment's variables that a scenario may type into the app
 * (`fromEnv`, NIC-1874): test accounts' sign-in details.
 */
export const VERIFY_LOGIN_PREFIX = "VERIFY_LOGIN_";

function assertRepo(repo: string): string {
  if (!REPO_FULL_NAME.test(repo) || /\/\.{1,2}$/.test(repo)) {
    throw new Error(`not a repository: ${JSON.stringify(repo)}`);
  }
  return repo.toLowerCase();
}

function assertVerifyEnvironment(environment: string): string {
  if (!VERIFY_ENVIRONMENT_NAME.test(environment)) {
    throw new Error(`not a verify environment name: ${JSON.stringify(environment)}`);
  }
  return environment;
}

function assertVerifyVariable(name: string): string {
  if (!VERIFY_VARIABLE_NAME.test(name)) throw new Error("not a verify variable name");
  return name;
}

/**
 * The start of every secret variable's name in one verify environment (NIC-1910):
 * `lgtmoose/verify/<owner>/<name>/<environment>/`.
 */
export function verifyVariablePrefix(repo: string, environment: string): string {
  return `${SECRET_NAMES.verifyEnvironment(repo, environment)}/`;
}

/** Every verify setting's SSM parameter name starts with this (NIC-1910). */
export const VERIFY_SETTING_PREFIX = "/lgtmoose/verify/";

/**
 * The SSM parameter path of one verify environment's settings (NIC-1910), its public variables:
 * `/lgtmoose/verify/<owner>/<name>/<environment>`, one `String` parameter per setting under it.
 */
export function verifySettingPath(repo: string, environment: string): string {
  return `${verifySettingRepoPath(repo)}/${assertVerifyEnvironment(environment)}`;
}

/** The SSM parameter path of every verify environment's settings for one repository. */
export function verifySettingRepoPath(repo: string): string {
  return `${VERIFY_SETTING_PREFIX}${assertRepo(repo)}`;
}

/** One verify setting's SSM parameter name: its environment's path, then its name. */
export function verifySettingParameter(repo: string, environment: string, name: string): string {
  return `${verifySettingPath(repo, environment)}/${assertVerifyVariable(name)}`;
}

/**
 * The most bytes one verify setting's value takes: an SSM standard parameter's limit. Settings
 * are public values, such as URLs and feature flags, so this is plenty.
 */
export const VERIFY_SETTING_MAX_BYTES = 4096;

/** The start of every verify environment's name for one repository: `lgtmoose/verify/<owner>/<name>/`. */
export function verifyEnvironmentPrefix(repo: string): string {
  return `${VERIFY_SECRET_PREFIX}${assertRepo(repo)}/`;
}

/**
 * A verify environment's file under docker compose, in `secrets/verify/`: its secret's name with
 * `/` written as `__`, as for every compose secret. An environment name has no `_`, and an owner
 * none either, so the name splits back unambiguously.
 */
export function verifySecretFile(repo: string, environment: string): string {
  return SECRET_NAMES.verifyEnvironment(repo, environment).replaceAll("/", "__");
}
