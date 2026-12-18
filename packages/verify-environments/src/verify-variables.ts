import {
  VERIFY_ENVIRONMENT_LIMITS,
  VERIFY_LOGIN_PREFIX,
  VERIFY_SETTING_MAX_BYTES,
  VERIFY_VARIABLE_NAME,
} from "@lgtmoose/config";
import { putEnvironment, type StoredVerifyEnvironment, type VerifyEnvStore } from "./env-store.js";
import { putVariable, type VerifySecretStore, type VerifySettingStore } from "./variable-store.js";
import { checkVerifyVariables } from "./variables.js";

/**
 * One verify environment's variables across the three places they can live (NIC-1910): the
 * environment's own secret (legacy), settings and secret variables. A name lives in one place
 * only: a put checks the others first. Two writers racing can still leave a name in two places;
 * a run then refuses the environment, naming the variable (apps/control's `readEnvironment`).
 */
export interface VerifyVariableStores {
  environments: VerifyEnvStore;
  settings: VerifySettingStore;
  secrets: VerifySecretStore;
}

/** Where a variable lives. */
export type VerifyVariablePlace = "legacy" | "setting" | "secret";

/** A repository's environment, however its variables are stored. */
export interface ListedVerifyEnvironment {
  environment: string;
  /** Its own secret, the legacy way, when it has one. */
  legacy: StoredVerifyEnvironment | undefined;
  /** Its settings' names. */
  settings: string[];
  /** Its secret variables' names. */
  secrets: string[];
}

/**
 * Every environment of a repository, by name: those with their own secret, as
 * `VerifyEnvStore.list` gives them, and those that exist only as settings or secret variables.
 */
export async function listVerifyEnvironments(
  stores: VerifyVariableStores,
  repo: string,
): Promise<ListedVerifyEnvironment[]> {
  const [legacy, settings, secrets] = await Promise.all([
    stores.environments.list(repo),
    stores.settings.list(repo),
    stores.secrets.list(repo),
  ]);
  const found = new Map<string, ListedVerifyEnvironment>();
  const entry = (environment: string) => {
    let listed = found.get(environment);
    if (listed === undefined) {
      listed = { environment, legacy: undefined, settings: [], secrets: [] };
      found.set(environment, listed);
    }
    return listed;
  };
  for (const stored of legacy) entry(stored.environment).legacy = stored;
  for (const { environment, name } of settings) entry(environment).settings.push(name);
  for (const { environment, name } of secrets) entry(environment).secrets.push(name);
  return [...found.values()].sort((a, b) => a.environment.localeCompare(b.environment));
}

/**
 * Why `name` can't be stored as a `kind` with this value, from the name and value alone, or
 * `undefined` when it can. Never names the value, or the name.
 */
export function checkVerifyVariable(
  kind: "setting" | "secret",
  name: string,
  value: string,
): string | undefined {
  if (!VERIFY_VARIABLE_NAME.test(name)) {
    return "A variable's name is letters, digits and underscores, not starting with a digit.";
  }
  // Secrets Manager refuses an empty secret, and SSM Parameter Store an empty value.
  if (value === "") return `A ${kind} can't be empty.`;
  const bytes = Buffer.byteLength(value);
  if (kind === "setting") {
    if (name.startsWith(VERIFY_LOGIN_PREFIX)) {
      return `A ${VERIFY_LOGIN_PREFIX} variable is a sign-in detail: store it as a secret.`;
    }
    // SSM Parameter Store reads `{{ … }}` as a reference to another parameter, and refuses it.
    if (/\{\{[\s\S]*\}\}/.test(value)) return "A setting can't hold `{{` followed by `}}`.";
    if (bytes > VERIFY_SETTING_MAX_BYTES) {
      return `A setting takes at most ${VERIFY_SETTING_MAX_BYTES / 1024} KB.`;
    }
  } else if (bytes > VERIFY_ENVIRONMENT_LIMITS.bytes) {
    return `The value takes more than ${VERIFY_ENVIRONMENT_LIMITS.bytes / 1024} KB.`;
  }
  return undefined;
}

const PLACE_NAMES: Record<VerifyVariablePlace, string> = {
  legacy: "in the environment's own secret",
  setting: "a setting",
  secret: "a secret",
};

const alreadyIn = (place: VerifyVariablePlace) =>
  `That name is already ${PLACE_NAMES[place]} in this environment: remove it there first.`;

const PLACE_NAMES_PLURAL: Record<Exclude<VerifyVariablePlace, "legacy">, string> = {
  setting: "settings",
  secret: "secrets",
};

/** At most this many names in a whole-environment save's refusal; the rest are counted. */
const MAX_NAMED = 5;

/**
 * A whole-environment save's refusal: the names, sorted, that are already in `place`. Naming
 * them shows nothing new: each is a name already stored there, which listing shows.
 */
const alreadyInNamed = (place: Exclude<VerifyVariablePlace, "legacy">, names: string[]) => {
  const sorted = [...names].sort();
  const shown = sorted.slice(0, MAX_NAMED);
  const more = sorted.length - shown.length;
  const items = more > 0 ? [...shown, `${more} more`] : shown;
  const list =
    items.length === 1 ? items[0] : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;
  return sorted.length === 1
    ? `${list} is already ${PLACE_NAMES[place]} in this environment: remove it there first.`
    : `${list} are already ${PLACE_NAMES_PLURAL[place]} in this environment: remove them there first.`;
};

const TOO_MANY = `An environment holds at most ${VERIFY_ENVIRONMENT_LIMITS.variables} variables, counting its own secret's, its settings and its secret variables.`;

/**
 * Stores one variable as a setting or a secret, after `checkVerifyVariable`, and only when the
 * name isn't in another place in the environment and the environment stays within
 * `VERIFY_ENVIRONMENT_LIMITS.variables`. Replacing a variable in its own place is allowed. The
 * legacy secret's names are its tag's, which may not hold every name, so a name past the tag isn't
 * seen here; a run still refuses a name stored twice. A refusal never names the value.
 */
export async function putVerifyVariable(
  stores: VerifyVariableStores,
  kind: "setting" | "secret",
  repo: string,
  environment: string,
  name: string,
  value: string,
): Promise<{ refused: string } | { outcome: "created" | "updated" | "restored" }> {
  const problem = checkVerifyVariable(kind, name, value);
  if (problem !== undefined) return { refused: problem };
  const [legacyAll, settings, secrets] = await Promise.all([
    stores.environments.list(repo),
    stores.settings.list(repo, environment),
    stores.secrets.list(repo, environment),
  ]);
  const legacy = legacyAll.find((stored) => stored.environment === environment);
  const places: [VerifyVariablePlace, readonly string[]][] = [
    ["legacy", legacy?.keys ?? []],
    ["setting", settings.map((setting) => setting.name)],
    ["secret", secrets.map((secret) => secret.name)],
  ];
  for (const [place, names] of places) {
    if (place !== kind && names.includes(name)) {
      return { refused: alreadyIn(place) };
    }
  }
  const own = kind === "setting" ? settings : secrets;
  const count =
    (legacy === undefined ? 0 : Math.max(legacy.keyCount ?? 0, legacy.keys.length)) +
    settings.length +
    secrets.length;
  if (!own.some((stored) => stored.name === name) && count >= VERIFY_ENVIRONMENT_LIMITS.variables) {
    return { refused: TOO_MANY };
  }
  return kind === "setting"
    ? stores.settings[putVariable](repo, environment, name, value)
    : stores.secrets[putVariable](repo, environment, name, value);
}

/**
 * Replaces an environment's own secret with these variables (`lgtmoose verify env set` and the
 * dashboard's whole-environment save, NIC-1918), after `checkVerifyVariables`, and only when no
 * name is already a setting or a secret variable of the environment and the three places together
 * stay within `VERIFY_ENVIRONMENT_LIMITS.variables`. Its own secret's old names don't count: they
 * are replaced. A name already a setting or secret variable is refused by name (the settings'
 * first, sorted, at most `MAX_NAMED` named), since listing already shows it; `checkVerifyVariables`'
 * refusals still name no name, and no refusal names a value. A store that can't be listed throws,
 * as for `putVerifyVariable`: nothing is stored unchecked.
 */
export async function putVerifyEnvironment(
  stores: VerifyVariableStores,
  repo: string,
  environment: string,
  variables: Readonly<Record<string, string>>,
): Promise<{ refused: string } | { outcome: "created" | "updated" | "restored" }> {
  const problem = checkVerifyVariables(variables);
  if (problem !== undefined) return { refused: problem };
  const [settings, secrets] = await Promise.all([
    stores.settings.list(repo, environment),
    stores.secrets.list(repo, environment),
  ]);
  const names = Object.keys(variables);
  const places: [Exclude<VerifyVariablePlace, "legacy">, readonly string[]][] = [
    ["setting", settings.map((setting) => setting.name)],
    ["secret", secrets.map((secret) => secret.name)],
  ];
  for (const [place, stored] of places) {
    const clashing = stored.filter((name) => Object.hasOwn(variables, name));
    if (clashing.length > 0) return { refused: alreadyInNamed(place, clashing) };
  }
  if (names.length + settings.length + secrets.length > VERIFY_ENVIRONMENT_LIMITS.variables) {
    return { refused: TOO_MANY };
  }
  return stores.environments[putEnvironment](repo, environment, variables);
}
