import {
  REPO_FULL_NAME,
  VERIFY_ENVIRONMENT_NAME,
  VERIFY_VARIABLE_NAME,
  isCloudModeEnv,
  verifyRunsAllowRepo,
} from "@lgtmoose/config";
import type { VerifyEnvironmentEvent } from "@lgtmoose/db";
import {
  DotEnvError,
  VERIFY_RECOVERY_DAYS,
  parseDotEnv,
  putVerifyEnvironment,
  putVerifyVariable,
  type VerifyEnvStore,
  type VerifySecretStore,
  type VerifySettingStore,
} from "@lgtmoose/verify-environments";
import { sessionAsker } from "./dashboard-findings.js";
import { json, type DashboardRequest, type DashboardResponse } from "./dashboard-http.js";
import type { DashboardSession } from "./dashboard-store.js";
import type { DashboardDeps } from "./dashboard.js";

/**
 * Verify environments from the dashboard (NIC-1875): the named environments a verify run starts
 * a pull request's app with, kept in Secrets Manager (`lgtmoose/verify/<owner>/<repo>/<env>`) as
 * `lgtmoose verify env` keeps them. Nothing here reads a secret's value, answers with one or logs
 * one: listing reads the names from the secrets' tags. Only settings, which are public values,
 * are listed with their values.
 *
 * - `GET /api/verify/environments` (NIC-1884): the repositories in `verify.repos` this session may
 *   manage, reviewed or not. Never names one it can't: each passes the checks below.
 * - `GET /api/verify/environments?repo=<owner>/<repo>`: the repository's environments: the
 *   names in each one's own secret, as before, its settings with their values (public values,
 *   NIC-1910), and its secret variables by name.
 * - `PUT /api/verify/environments/{owner}/{repo}/{env}` with `{"variables": {…}}` or
 *   `{"dotenv": "…"}` (a `.env` file's text, read by `parseDotEnv`): replaces the whole
 *   environment's own secret, through `putVerifyEnvironment` only: checked by
 *   `checkVerifyVariables`, and refused when a name is already a setting or secret variable or
 *   the three places together pass the limit. Answers with the names and whether it was
 *   created, updated or restored.
 * - `DELETE` on the same path: schedules its deletion, recoverable for `VERIFY_RECOVERY_DAYS`.
 * - `PUT /api/verify/environments/{owner}/{repo}/{env}/variables/{NAME}` with
 *   `{"kind": "setting" | "secret", "value": "…"}` (NIC-1910): adds or replaces one variable,
 *   only through `putVerifyVariable`, so every refusal of the stores applies.
 * - `DELETE` on that path with `?kind=setting|secret`: removes one; a setting at once, a secret
 *   variable recoverable for `VERIFY_RECOVERY_DAYS`.
 *
 * Every route takes the dashboard's session only (a request with a GitHub token is refused before
 * it gets here), from an owner of the repository's org, which must be an allowed org. The
 * repository must be one the session can see and one the deployment lists in `verify.repos`.
 * Writes come from the dashboard's own origin, as every write does (`handleDashboardRequest`).
 * Refused on a multi-tenant deployment, and answered with the CLI's command when the dashboard has
 * no store (docker compose). Each change is recorded in `verify_environment_events` after the
 * store's call succeeded (Secrets Manager isn't transactional: a failed call records nothing) and
 * logged (`dashboard verify environment changed`), with names and counts, never a value.
 */

/** What the dashboard needs to manage verify environments; left out, it can't (docker compose). */
export interface VerifyEnvironmentsDeps {
  /** Each environment's own secret: the whole-environment routes, and the legacy names. */
  store: VerifyEnvStore;
  /** Settings, one variable each (NIC-1910): public values, listed with them. */
  settings: VerifySettingStore;
  /** Secret variables, one each (NIC-1910): listed by name, never read. */
  secrets: VerifySecretStore;
  /** The record of each change (`postgresVerifyEnvironmentEvents` in @lgtmoose/db). */
  events: { record(event: VerifyEnvironmentEvent): Promise<void> };
  /**
   * The deployment's `verify.repos`, lowercased: `LGTMOOSE_VERIFY_RUNS` read back. Empty: verify
   * runs are off, so no repository's environments can be changed here.
   */
  repos: readonly string[];
}

const LIST_PATH = "/api/verify/environments";
const ITEM_PATH = /^\/api\/verify\/environments\/([^/]+)\/([^/]+)\/([^/]+)$/;
const VARIABLE_PATH =
  /^\/api\/verify\/environments\/([^/]+)\/([^/]+)\/([^/]+)\/variables\/([^/]+)$/;
/**
 * The longest PUT body. An environment's values take at most 32 KB as stored
 * (`VERIFY_ENVIRONMENT_LIMITS.bytes`); this leaves room for the JSON around them and a `.env`
 * file's quotes and comments, and `putVerifyEnvironment` holds them to the limit.
 */
export const VERIFY_ENV_MAX_BODY = 128 * 1024;

export function isVerifyEnvironmentsRequest(request: DashboardRequest): boolean {
  return request.path === LIST_PATH || request.path.startsWith(`${LIST_PATH}/`);
}

function isCloud(deps: DashboardDeps): boolean {
  return deps.multiTenant === true || isCloudModeEnv(process.env);
}

/** A repository as `owner/name`, lowercased, or undefined when it isn't one. */
function repoOf(value: string | undefined): string | undefined {
  if (value === undefined || !REPO_FULL_NAME.test(value) || /\/\.{1,2}$/.test(value)) {
    return undefined;
  }
  return value.toLowerCase();
}

const BAD_REPO = "Name the repository as owner/repo, such as acme/web.";
const BAD_ENVIRONMENT =
  "Environment names are lowercase letters, digits and hyphens, starting with a letter, such as staging.";
const BAD_BODY =
  'Give the variables as {"variables": {"NAME": "value"}} or {"dotenv": "NAME=value"}.';
const BAD_NAME = "A variable's name is letters, digits and underscores, not starting with a digit.";
const BAD_VARIABLE_BODY = 'Give the variable as {"kind": "setting" or "secret", "value": "…"}.';
const BAD_KIND = "Say which kind to remove: ?kind=setting or ?kind=secret.";

type VariableKind = "setting" | "secret";
const isKind = (value: unknown): value is VariableKind => value === "setting" || value === "secret";

/**
 * Why the session may not manage this repository's environments, or undefined when it may. A
 * repository the session can't see is "not found", as everywhere in the dashboard.
 */
async function refusal(
  deps: DashboardDeps,
  verify: VerifyEnvironmentsDeps,
  session: DashboardSession,
  repo: string,
): Promise<DashboardResponse | undefined> {
  if (!session.repos.includes(repo)) return json(404, { error: `no repository ${repo}` });
  const owner = repo.split("/")[0] ?? "";
  const allowed = deps.allowedOrgs.some((org) => org.toLowerCase() === owner);
  if (!allowed || (await sessionAsker(session).orgRole(owner)) !== "admin") {
    return json(403, {
      error: `only an owner of ${owner} may manage ${repo}'s verify environments`,
    });
  }
  if (!verifyRunsAllowRepo({ repos: verify.repos, hosts: [], images: [] }, repo)) {
    return json(403, {
      error: `${repo} isn't in this deployment's verify.repos in lgtmoose.config.ts, so it has no verify environments to manage`,
    });
  }
  return undefined;
}

/** The deployment's `verify.repos` this session may manage, by the same rule as every route here. */
async function manageableRepos(
  deps: DashboardDeps,
  verify: VerifyEnvironmentsDeps,
  session: DashboardSession,
): Promise<string[]> {
  const repos: string[] = [];
  for (const repo of verify.repos) {
    if ((await refusal(deps, verify, session, repo)) === undefined) repos.push(repo);
  }
  return repos;
}

/** The variables a PUT gives, or why they can't be stored. Never names a value. */
function variablesOf(
  body: string | undefined,
): { variables: Record<string, string> } | { error: string } {
  if (body === undefined || body === "") return { error: BAD_BODY };
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return { error: BAD_BODY };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { error: BAD_BODY };
  }
  const keys = Object.keys(parsed);
  const given = parsed as { variables?: unknown; dotenv?: unknown };
  if (keys.length !== 1) return { error: BAD_BODY };
  if (keys[0] === "dotenv" && typeof given.dotenv === "string") {
    try {
      return { variables: parseDotEnv(given.dotenv) };
    } catch (error) {
      // Names the line and, where it helps, the variable: never a value.
      if (error instanceof DotEnvError) return { error: `${error.message} Nothing stored.` };
      throw error;
    }
  }
  const variables = given.variables;
  if (
    keys[0] !== "variables" ||
    typeof variables !== "object" ||
    variables === null ||
    Array.isArray(variables)
  ) {
    return { error: BAD_BODY };
  }
  // No prototype: `__proto__`, `constructor` and `prototype` are variables like any other.
  const out = Object.create(null) as Record<string, string>;
  for (const [name, value] of Object.entries(variables)) {
    if (typeof value !== "string") return { error: "Each variable's value is a string." };
    out[name] = value;
  }
  return { variables: out };
}

/** A store's error: it names the secret and AWS's reason, never a value. */
function storeFailed(
  deps: DashboardDeps,
  fields: Record<string, unknown>,
  error: unknown,
): DashboardResponse {
  const message = error instanceof Error ? error.message : "the store failed";
  deps.log("dashboard verify environment failed", { ...fields, error: message });
  return json(502, { error: message });
}

async function listEnvironments(
  deps: DashboardDeps,
  verify: VerifyEnvironmentsDeps,
  login: string,
  repo: string,
): Promise<DashboardResponse> {
  let legacy, settings, secrets;
  try {
    [legacy, settings, secrets] = await Promise.all([
      verify.store.list(repo),
      verify.settings.list(repo),
      verify.secrets.list(repo),
    ]);
  } catch (error) {
    return storeFailed(deps, { login, repo, action: "list" }, error);
  }
  const iso = (date: Date | undefined) =>
    date === undefined ? {} : { lastChanged: date.toISOString() };
  const environments = new Set([
    ...legacy.map((stored) => stored.environment),
    ...settings.map((stored) => stored.environment),
    ...secrets.map((stored) => stored.environment),
  ]);
  return json(200, {
    repo,
    environments: [...environments]
      .sort((a, b) => a.localeCompare(b))
      .map((environment) => {
        const own = legacy.find((stored) => stored.environment === environment);
        return {
          environment,
          // Its own secret's names, as before; none when it has only settings and secret variables.
          legacy: own !== undefined,
          names: own?.keys ?? [],
          // More than `names` holds when the tag couldn't take every name.
          ...(own?.keyCount === undefined ? {} : { count: own.keyCount }),
          ...iso(own?.lastChanged),
          settings: settings
            .filter((stored) => stored.environment === environment)
            .map((stored) => ({
              name: stored.name,
              value: stored.value,
              ...iso(stored.lastChanged),
            })),
          // By name only: a secret variable's value is never read.
          secrets: secrets
            .filter((stored) => stored.environment === environment)
            .map((stored) => ({ name: stored.name, ...iso(stored.lastChanged) })),
        };
      }),
  });
}

/**
 * Records a change and logs it. The change is made, so a failed record is a 500 that says so, with
 * `changed: true` for the dashboard to tell it from a change that failed (NIC-1923).
 */
async function recorded(
  deps: DashboardDeps,
  verify: VerifyEnvironmentsDeps,
  event: VerifyEnvironmentEvent,
  answer: Record<string, unknown>,
): Promise<DashboardResponse> {
  const fields = {
    login: event.login,
    repo: event.repo,
    environment: event.environment,
    action: event.action,
  };
  try {
    await verify.events.record(event);
  } catch (error) {
    deps.log("dashboard verify environment unrecorded", {
      ...fields,
      error: error instanceof Error ? error.message : "error",
    });
    return json(500, {
      error: `${event.repo}'s ${event.environment} was changed, but the change couldn't be recorded`,
      changed: true,
    });
  }
  deps.log("dashboard verify environment changed", {
    ...fields,
    variables: event.names.length,
    ...answer,
  });
  return json(200, { repo: event.repo, environment: event.environment, ...answer });
}

async function setEnvironment(
  deps: DashboardDeps,
  verify: VerifyEnvironmentsDeps,
  login: string,
  repo: string,
  environment: string,
  body: string | undefined,
): Promise<DashboardResponse> {
  if (body !== undefined && Buffer.byteLength(body) > VERIFY_ENV_MAX_BODY) {
    return json(413, { error: `The body takes more than ${VERIFY_ENV_MAX_BODY / 1024} KB.` });
  }
  const given = variablesOf(body);
  if ("error" in given) return json(400, { error: given.error });
  const { variables } = given;
  const names = Object.keys(variables);
  let result;
  try {
    result = await putVerifyEnvironment(
      { environments: verify.store, settings: verify.settings, secrets: verify.secrets },
      repo,
      environment,
      variables,
    );
  } catch (error) {
    return storeFailed(deps, { login, repo, environment, action: "set" }, error);
  }
  // Refusals name a rule or where a name already is, never a name or a value.
  if ("refused" in result) return json(400, { error: `${result.refused} Nothing stored.` });
  return recorded(
    deps,
    verify,
    { login, source: "session", repo, environment, action: "set", names },
    { outcome: result.outcome, names },
  );
}

async function removeEnvironment(
  deps: DashboardDeps,
  verify: VerifyEnvironmentsDeps,
  login: string,
  repo: string,
  environment: string,
): Promise<DashboardResponse> {
  const fields = { login, repo, environment, action: "remove" };
  let names: string[];
  let result;
  try {
    // The names its tag holds, for the record: fewer than it had when they did not all fit.
    names = (await verify.store.list(repo)).find((e) => e.environment === environment)?.keys ?? [];
    result = await verify.store.remove(repo, environment, VERIFY_RECOVERY_DAYS);
  } catch (error) {
    return storeFailed(deps, fields, error);
  }
  if (result.status === "missing") {
    return json(404, { error: `${repo} has no verify environment ${environment}` });
  }
  // An earlier removal's schedule still applies: nothing changed.
  if (result.status === "already-scheduled") {
    return json(200, { repo, environment, status: result.status });
  }
  return recorded(
    deps,
    verify,
    { login, source: "session", repo, environment, action: "remove", names },
    {
      status: result.status,
      recoveryDays: VERIFY_RECOVERY_DAYS,
      ...(result.status === "scheduled" && result.deletionDate !== undefined
        ? { deletionDate: result.deletionDate.toISOString() }
        : {}),
    },
  );
}

/** A variable PUT's kind and value, or undefined when the body isn't that shape. */
function variableOf(body: string | undefined): { kind: VariableKind; value: string } | undefined {
  if (body === undefined || body === "") return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
  const given = parsed as { kind?: unknown; value?: unknown };
  if (Object.keys(parsed).length !== 2 || !isKind(given.kind) || typeof given.value !== "string") {
    return undefined;
  }
  return { kind: given.kind, value: given.value };
}

/** Adds or replaces one setting or secret variable, through `putVerifyVariable` only. */
async function setVariable(
  deps: DashboardDeps,
  verify: VerifyEnvironmentsDeps,
  login: string,
  place: { repo: string; environment: string; name: string },
  body: string | undefined,
): Promise<DashboardResponse> {
  const { repo, environment, name } = place;
  if (body !== undefined && Buffer.byteLength(body) > VERIFY_ENV_MAX_BODY) {
    return json(413, { error: `The body takes more than ${VERIFY_ENV_MAX_BODY / 1024} KB.` });
  }
  const given = variableOf(body);
  if (given === undefined) return json(400, { error: BAD_VARIABLE_BODY });
  const { kind } = given;
  let result;
  try {
    result = await putVerifyVariable(
      { environments: verify.store, settings: verify.settings, secrets: verify.secrets },
      kind,
      repo,
      environment,
      name,
      given.value,
    );
  } catch (error) {
    return storeFailed(deps, { login, repo, environment, action: `set-${kind}`, name }, error);
  }
  // The stores' refusals name a rule or where the name already is, never the value.
  if ("refused" in result) return json(400, { error: `${result.refused} Nothing stored.` });
  return recorded(
    deps,
    verify,
    { login, source: "session", repo, environment, action: `set-${kind}`, names: [name] },
    { name, kind, outcome: result.outcome },
  );
}

/** Removes one setting (at once) or secret variable (recoverable for `VERIFY_RECOVERY_DAYS`). */
async function removeVariable(
  deps: DashboardDeps,
  verify: VerifyEnvironmentsDeps,
  login: string,
  place: { repo: string; environment: string; name: string },
  kind: VariableKind,
): Promise<DashboardResponse> {
  const { repo, environment, name } = place;
  let result;
  try {
    result =
      kind === "setting"
        ? await verify.settings.remove(repo, environment, name)
        : await verify.secrets.remove(repo, environment, name, VERIFY_RECOVERY_DAYS);
  } catch (error) {
    return storeFailed(deps, { login, repo, environment, action: `remove-${kind}`, name }, error);
  }
  if (result.status === "missing") {
    return json(404, { error: `${repo}'s ${environment} has no ${kind} ${name}` });
  }
  if (result.status === "already-scheduled") {
    return json(200, { repo, environment, name, kind, status: result.status });
  }
  return recorded(
    deps,
    verify,
    { login, source: "session", repo, environment, action: `remove-${kind}`, names: [name] },
    {
      name,
      kind,
      status: result.status,
      ...(result.status === "scheduled"
        ? {
            recoveryDays: VERIFY_RECOVERY_DAYS,
            ...(result.deletionDate === undefined
              ? {}
              : { deletionDate: result.deletionDate.toISOString() }),
          }
        : {}),
    },
  );
}

/** `GET`, `PUT` and `DELETE` under `/api/verify/environments`, with the dashboard's session. */
export async function handleVerifyEnvironmentsRequest(
  deps: DashboardDeps,
  session: DashboardSession,
  request: DashboardRequest,
): Promise<DashboardResponse> {
  if (isCloud(deps)) {
    return json(404, {
      error: "verify environments can't be managed on a multi-tenant deployment",
    });
  }
  const verify = deps.verifyEnvironments;
  if (verify === undefined) {
    return json(404, {
      error:
        "this dashboard can't manage verify environments: under docker compose, use `lgtmoose verify env set <owner/repo> <env> --secrets-dir deploy/compose/secrets/verify`",
    });
  }
  if (request.method === "GET" && request.path === LIST_PATH) {
    if (request.query.repo === undefined) {
      return json(200, { repos: await manageableRepos(deps, verify, session) });
    }
    const repo = repoOf(request.query.repo);
    if (repo === undefined) return json(400, { error: BAD_REPO });
    return (
      (await refusal(deps, verify, session, repo)) ??
      listEnvironments(deps, verify, session.login, repo)
    );
  }
  const item = ITEM_PATH.exec(request.path) ?? VARIABLE_PATH.exec(request.path);
  if (item === null || (request.method !== "PUT" && request.method !== "DELETE")) {
    return json(404, { error: "not found" });
  }
  const repo = repoOf(`${item[1] ?? ""}/${item[2] ?? ""}`);
  if (repo === undefined) return json(400, { error: BAD_REPO });
  const environment = item[3] ?? "";
  if (!VERIFY_ENVIRONMENT_NAME.test(environment)) return json(400, { error: BAD_ENVIRONMENT });
  const name = item[4];
  if (name !== undefined && !VERIFY_VARIABLE_NAME.test(name)) return json(400, { error: BAD_NAME });
  const kind = isKind(request.query.kind) ? request.query.kind : undefined;
  if (name !== undefined && request.method === "DELETE" && kind === undefined) {
    return json(400, { error: BAD_KIND });
  }
  const refused = await refusal(deps, verify, session, repo);
  if (refused !== undefined) return refused;
  if (name !== undefined) {
    const place = { repo, environment, name };
    return request.method === "PUT" || kind === undefined
      ? setVariable(deps, verify, session.login, place, request.body)
      : removeVariable(deps, verify, session.login, place, kind);
  }
  return request.method === "PUT"
    ? setEnvironment(deps, verify, session.login, repo, environment, request.body)
    : removeEnvironment(deps, verify, session.login, repo, environment);
}
