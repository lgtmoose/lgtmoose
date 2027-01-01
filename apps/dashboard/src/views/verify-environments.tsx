import {
  VERIFY_ENVIRONMENT_NAME,
  VERIFY_LOGIN_PREFIX,
  VERIFY_RECOVERY_DAYS,
} from "@lgtmoose/config/browser";
import { useEffect, useState, type ReactNode } from "react";
import { ApiError, SignedOut, api, errorText, send } from "../api.js";
import { Table } from "../components.js";
import { when } from "../format.js";
import { usePage } from "../page.js";
import type { RepoSummary, VerifyEnvironment, VerifyEnvironmentsView } from "../types.js";
import { Button, TextField } from "../ui/kit.js";
import { FoundCard, useFormState, type CardText } from "./settings-sections.js";

/**
 * Verify environments in Settings (NIC-1875): a repository's named environments that verify runs
 * start a pull request's app with, through the dashboard API (`/api/verify/environments`, in
 * apps/control's dashboard-verify-envs.ts). The page sees the names of an environment's own
 * secret and of its secret variables only, and settings with their values, which are public
 * (NIC-1910). Secret values are typed in, sent once with `PUT`, and dropped from the form's state
 * once sent. They never go in the URL, browser storage, a log or a message. Where the API refuses
 * (verify runs off for the repository, not an owner of its org, multi-tenant, docker compose),
 * the section shows its message and no form.
 */

/** The section's data: repositories to offer, and the first one's environments. */
export interface VerifyEnvironmentsData {
  repos: string[];
  view?: VerifyEnvironmentsView;
  /** Why there are no repositories to offer, when loading them failed (NIC-2558). */
  listError?: string;
}

/** A repository's environments, or the API's refusal as the page shows it. */
export async function verifyEnvironmentsOf(repo: string): Promise<VerifyEnvironmentsView> {
  try {
    const list = await api<{ repo: string; environments: VerifyEnvironment[] }>(
      `/api/verify/environments?repo=${encodeURIComponent(repo)}`,
    );
    return { repo: list.repo, environments: list.environments };
  } catch (error) {
    if (error instanceof SignedOut) throw error;
    if (error instanceof ApiError && typeof error.body.error === "string") {
      return { repo, refused: error.body.error };
    }
    return { repo, refused: errorText(error) };
  }
}

/**
 * `load`'s repositories, or none when it fails: a repository can still be typed in. `failed` gets
 * why, but for a refusal, such as an older API's.
 */
async function orNone(
  load: () => Promise<string[]>,
  failed: (why: string) => void,
): Promise<string[]> {
  try {
    return await load();
  } catch (error) {
    if (error instanceof SignedOut) throw error;
    if (!(error instanceof ApiError && error.status < 500)) failed(errorText(error));
    return [];
  }
}

/**
 * The repositories to offer, and the first one's environments: the ones in `verify.repos` the
 * person may manage (NIC-1884). When the API lists none (verify runs off, an older API), the
 * reviewed ones in orgs they own, so the section still shows the API's reason for the first.
 */
export async function loadVerifyEnvironments(
  ownerOrgs: readonly string[],
): Promise<VerifyEnvironmentsData> {
  let listError: string | undefined;
  const failed = (why: string): void => {
    listError = why;
  };
  let repos = await orNone(
    async () => (await api<{ repos: string[] }>("/api/verify/environments")).repos,
    failed,
  );
  if (repos.length === 0) {
    const owned = new Set(ownerOrgs.map((org) => org.toLowerCase()));
    const seen = await orNone(
      async () =>
        (await api<{ repos: RepoSummary[] }>("/api/repos")).repos.map((each) => each.repo),
      failed,
    );
    repos = seen.filter((repo) => owned.has((repo.split("/")[0] ?? "").toLowerCase()));
  }
  repos = [...repos].sort((a, b) => a.localeCompare(b));
  const first = repos[0];
  if (first !== undefined) return { repos, view: await verifyEnvironmentsOf(first) };
  return { repos, ...(listError === undefined ? {} : { listError }) };
}

function refusal(status: number, body: Record<string, unknown>): string {
  return typeof body.error === "string" ? body.error : `The dashboard API answered ${status}.`;
}

function itemPath(repo: string, environment: string): string {
  const [owner = "", name = ""] = repo.split("/");
  return `/api/verify/environments/${[owner, name, environment].map(encodeURIComponent).join("/")}`;
}

function variablePath(repo: string, environment: string, name: string): string {
  return `${itemPath(repo, environment)}/variables/${encodeURIComponent(name)}`;
}

type VariableKind = "setting" | "secret";

const KIND_LABELS: Readonly<Record<VariableKind, string>> = {
  setting: "setting",
  secret: "secret variable",
};

/** Whether it has its own secret: an API from before NIC-1910 doesn't say, and lists only those. */
function hasOwnSecret(environment: VerifyEnvironment): boolean {
  return environment.legacy !== false;
}

function hasVariables(environment: VerifyEnvironment): boolean {
  return (environment.settings?.length ?? 0) + (environment.secrets?.length ?? 0) > 0;
}

function byName<T extends { name: string }>(list: readonly T[]): T[] {
  return [...list].sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * The list with one environment changed: `change` gets it as listed, or an empty one, and its
 * answer replaces it. One left with neither its own secret nor a variable is no longer listed.
 */
function withEnvironment(
  list: readonly VerifyEnvironment[],
  environment: string,
  change: (was: VerifyEnvironment) => VerifyEnvironment,
): VerifyEnvironment[] {
  const was = list.find((each) => each.environment === environment) ?? {
    environment,
    legacy: false,
    names: [],
  };
  const next = change(was);
  const rest = list.filter((each) => each.environment !== environment);
  const kept = hasOwnSecret(next) || hasVariables(next) ? [...rest, next] : rest;
  return kept.sort((a, b) => a.environment.localeCompare(b.environment));
}

/** What the page asks before the whole-environment form saves over one that exists. */
function replaceQuestion(repo: string, stored: VerifyEnvironment): string {
  const name = stored.environment;
  if (!hasOwnSecret(stored)) {
    return `${name} in ${repo} has only settings and secret variables. Saving here adds a secret of its own beside them, holding the variables entered here; its settings and secret variables stay as they are. To add or replace one variable, use "Add or replace a variable" instead. Save anyway?`;
  }
  if (hasVariables(stored)) {
    return `Replace ${name}'s own secret in ${repo}? It will hold only the variables entered here: any others in it now are removed. Its settings and secret variables stay as they are.`;
  }
  return `Replace ${name} in ${repo}? It will hold only the variables entered here: any others it has now are removed.`;
}

const OUTCOMES: Readonly<Record<string, string>> = {
  created: "created",
  updated: "replaced",
  restored: "restored from its removal",
};

type Notice = { ok: boolean; text: string } | undefined;

function NoticeLine({ notice }: { notice: Notice }): ReactNode {
  return notice === undefined ? undefined : (
    <p
      role={notice.ok ? "status" : "alert"}
      className={notice.ok ? "byo-feedback" : "byo-feedback byo-feedback--error"}
    >
      {notice.text}
    </p>
  );
}

/** A variable row: its name and value, as typed. */
interface Row {
  name: string;
  value: string;
}

const EMPTY_ROW: Row = { name: "", value: "" };

/** What a save sends, or why it can't be sent. Never names a variable or a value. */
function payloadOf(
  mode: "variables" | "dotenv",
  rows: readonly Row[],
  dotenv: string,
): { payload: Record<string, unknown> } | { problem: string } {
  if (mode === "dotenv") {
    return dotenv.trim() === ""
      ? { problem: "Paste the text of a .env file." }
      : { payload: { dotenv } };
  }
  const filled = rows.filter((row) => row.name.trim() !== "" || row.value !== "");
  if (filled.length === 0) return { problem: "Enter at least one variable." };
  // No prototype: `__proto__` is a variable's name like any other.
  const variables = Object.create(null) as Record<string, string>;
  for (const row of filled) {
    const name = row.name.trim();
    if (name === "") return { problem: "Give each variable a name, or clear its row." };
    if (Object.hasOwn(variables, name)) return { problem: "Two variables have the same name." };
    variables[name] = row.value;
  }
  return { payload: { variables } };
}

/**
 * The form that creates or replaces one environment: its name, then its variables as rows or as
 * a pasted `.env` file. Once a save succeeds every field is emptied, values first.
 */
function SaveEnvironmentForm({
  repo,
  existing,
  busy,
  onSave,
}: {
  /** The repository it writes to, named in its heading and its confirm. */
  repo: string;
  existing: readonly VerifyEnvironment[];
  /** While true, nothing can be changed or sent. */
  busy: boolean;
  onSave: (environment: string, payload: Record<string, unknown>) => Promise<boolean>;
}): ReactNode {
  const [environment, setEnvironment] = useState("");
  const [mode, setMode] = useState<"variables" | "dotenv">("variables");
  const [rows, setRows] = useState<Row[]>([EMPTY_ROW]);
  const [dotenv, setDotenv] = useState("");
  const [problem, setProblem] = useState("");

  useFormState(
    environment.trim() !== "" ||
      dotenv.trim() !== "" ||
      rows.some((row) => row.name.trim() !== "" || row.value !== ""),
  );

  const setRow = (index: number, row: Row) =>
    setRows((now) => now.map((each, at) => (at === index ? row : each)));

  const submit = async (): Promise<void> => {
    if (busy) return;
    const name = environment.trim();
    if (!VERIFY_ENVIRONMENT_NAME.test(name)) {
      setProblem(
        "Environment names are lowercase letters, digits and hyphens, starting with a letter, such as staging.",
      );
      return;
    }
    const next = payloadOf(mode, rows, dotenv);
    if ("problem" in next) {
      setProblem(next.problem);
      return;
    }
    const stored = existing.find((each) => each.environment === name);
    if (stored !== undefined && !window.confirm(replaceQuestion(repo, stored))) return;
    setProblem("");
    if (await onSave(name, next.payload)) {
      setRows([EMPTY_ROW]);
      setDotenv("");
      setEnvironment("");
    }
  };

  return (
    <form
      className="byo-form verify-env-form"
      aria-label="Save a verify environment"
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <h3 className="subgroup">Add or replace an environment in {repo}</h3>
      <p role="note" className="callout callout--warning verify-env-form__replace">
        Saving replaces the environment&apos;s own secret: any variable in it you don&apos;t enter
        here is removed, and since its values are never shown again, changing one means entering all
        of them. Its settings and secret variables stay as they are; to add or replace one variable,
        use the form above.
      </p>
      <div className="byo-form__row">
        <label className="byo-form__label" htmlFor="verify-env-name">
          Environment
        </label>
        <TextField
          id="verify-env-name"
          placeholder="staging"
          autoComplete="off"
          spellCheck={false}
          value={environment}
          disabled={busy}
          onChange={(event) => setEnvironment(event.target.value)}
        />
      </div>
      <fieldset className="verify-env-form__mode" disabled={busy}>
        <legend className="byo-form__label">Variables</legend>
        <label>
          <input
            type="radio"
            name="verify-env-mode"
            checked={mode === "variables"}
            onChange={() => setMode("variables")}
          />{" "}
          One by one
        </label>
        <label>
          <input
            type="radio"
            name="verify-env-mode"
            checked={mode === "dotenv"}
            onChange={() => setMode("dotenv")}
          />{" "}
          Paste a .env file
        </label>
      </fieldset>
      {mode === "variables" ? (
        <div className="verify-env-rows">
          {rows.map((row, index) => (
            <div className="verify-env-row" key={index}>
              <TextField
                aria-label={`Variable ${index + 1} name`}
                placeholder="NAME"
                autoComplete="off"
                spellCheck={false}
                value={row.name}
                disabled={busy}
                onChange={(event) => setRow(index, { ...row, name: event.target.value })}
              />
              <TextField
                type="password"
                aria-label={`Variable ${index + 1} value`}
                placeholder="value"
                // Not "off": browsers ignore that on a password field and offer to save it.
                autoComplete="new-password"
                spellCheck={false}
                // Password-manager extensions that read these leave the field alone too, as
                // the token field does (`tokenInputAttributes`).
                data-1p-ignore="true"
                data-lpignore="true"
                data-form-type="other"
                value={row.value}
                disabled={busy}
                onChange={(event) => setRow(index, { ...row, value: event.target.value })}
              />
              <Button
                size="sm"
                variant="ghost"
                disabled={busy || rows.length === 1}
                aria-label={`Remove variable ${index + 1}`}
                onClick={() => setRows((now) => now.filter((_, at) => at !== index))}
              >
                Remove
              </Button>
            </div>
          ))}
          <span>
            <Button
              size="sm"
              variant="secondary"
              disabled={busy}
              onClick={() => setRows((now) => [...now, EMPTY_ROW])}
            >
              Add variable
            </Button>
          </span>
        </div>
      ) : (
        <div className="byo-form__row">
          <textarea
            className="field masked verify-env-form__dotenv"
            aria-label=".env file"
            placeholder={"NAME=value\nOTHER=value"}
            autoComplete="off"
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck={false}
            // Password-manager extensions that read these leave the field alone too, as
            // the token field does (`tokenInputAttributes`).
            data-1p-ignore="true"
            data-lpignore="true"
            data-form-type="other"
            rows={6}
            value={dotenv}
            disabled={busy}
            onChange={(event) => setDotenv(event.target.value)}
          />
        </div>
      )}
      <p className="muted verify-env-form__hint">
        Scenarios can sign in to the app with variables whose names start with{" "}
        <code>{VERIFY_LOGIN_PREFIX}</code>, such as <code>{VERIFY_LOGIN_PREFIX}EMAIL</code> and{" "}
        <code>{VERIFY_LOGIN_PREFIX}PASSWORD</code>. Use a test account&apos;s, with only the rights
        the scenarios need (&ldquo;Signing in&rdquo; in docs/verify.md).
      </p>
      <div className="byo-form__footer">
        <Button type="submit" size="sm" variant="primary" disabled={busy}>
          Save environment
        </Button>
      </div>
      {problem === "" ? undefined : (
        <p role="alert" className="byo-feedback byo-feedback--error">
          {problem}
        </p>
      )}
    </form>
  );
}

/** A variable the Replace on its row puts in the variable form. */
interface VariablePreset {
  environment: string;
  name: string;
  kind: VariableKind;
}

/**
 * The form that adds or replaces one setting or secret variable (NIC-1910), leaving the others
 * alone. A secret's value is a password field, emptied as soon as it's sent, whether or not the
 * API takes it; a setting's is shown as typed, and kept when refused so it can be fixed. Changing
 * the kind empties the value, so a secret typed in is never shown as a setting's.
 */
function SaveVariableForm({
  repo,
  environments,
  busy,
  preset,
  onSave,
}: {
  repo: string;
  environments: readonly VerifyEnvironment[];
  busy: boolean;
  preset: VariablePreset | undefined;
  onSave: (
    environment: string,
    name: string,
    kind: VariableKind,
    value: string,
  ) => Promise<boolean>;
}): ReactNode {
  const [environment, setEnvironment] = useState(preset?.environment ?? "");
  const [name, setName] = useState(preset?.name ?? "");
  const [kind, setKind] = useState<VariableKind>(preset?.kind ?? "setting");
  const [value, setValue] = useState("");
  const [problem, setProblem] = useState("");

  // Replace on a row fills in the rest: only the value is left to type.
  useEffect(() => {
    if (preset !== undefined) document.getElementById("verify-var-value")?.focus();
  }, [preset]);

  useFormState(environment.trim() !== "" || name.trim() !== "" || value !== "");

  const changeKind = (next: VariableKind) => {
    setKind(next);
    setValue("");
  };

  const submit = async (): Promise<void> => {
    if (busy) return;
    const target = environment.trim();
    if (!VERIFY_ENVIRONMENT_NAME.test(target)) {
      setProblem(
        "Environment names are lowercase letters, digits and hyphens, starting with a letter, such as staging.",
      );
      return;
    }
    const variable = name.trim();
    if (variable === "") {
      setProblem("Give the variable a name.");
      return;
    }
    if (kind === "setting" && variable.startsWith(VERIFY_LOGIN_PREFIX)) {
      setProblem(
        `${VERIFY_LOGIN_PREFIX} variables are sign-in details, which are never settings: add ${variable} as a secret variable.`,
      );
      return;
    }
    const stored = environments.find((each) => each.environment === target);
    const listed = kind === "setting" ? stored?.settings : stored?.secrets;
    if (
      listed?.some((each) => each.name === variable) === true &&
      !window.confirm(`Replace the ${KIND_LABELS[kind]} ${variable} in ${target} in ${repo}?`)
    ) {
      return;
    }
    setProblem("");
    const sent = value;
    // Not kept once sent, even when refused: it's typed again.
    if (kind === "secret") setValue("");
    if (await onSave(target, variable, kind, sent)) {
      setValue("");
      setName("");
      setEnvironment("");
    }
  };

  return (
    <form
      className="byo-form verify-env-form"
      aria-label="Save a verify variable"
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <h3 className="subgroup">Add or replace a variable in {repo}</h3>
      <div className="byo-form__row">
        <label className="byo-form__label" htmlFor="verify-var-env">
          In environment
        </label>
        <TextField
          id="verify-var-env"
          placeholder="staging"
          autoComplete="off"
          spellCheck={false}
          value={environment}
          disabled={busy}
          onChange={(event) => setEnvironment(event.target.value)}
        />
      </div>
      <div className="byo-form__row">
        <label className="byo-form__label" htmlFor="verify-var-name">
          Name
        </label>
        <TextField
          id="verify-var-name"
          placeholder="NAME"
          autoComplete="off"
          spellCheck={false}
          value={name}
          disabled={busy}
          onChange={(event) => setName(event.target.value)}
        />
      </div>
      <fieldset className="verify-env-form__mode" disabled={busy}>
        <legend className="byo-form__label">Kind</legend>
        <label>
          <input
            type="radio"
            name="verify-var-kind"
            checked={kind === "setting"}
            onChange={() => changeKind("setting")}
          />{" "}
          Setting
        </label>
        <label>
          <input
            type="radio"
            name="verify-var-kind"
            checked={kind === "secret"}
            onChange={() => changeKind("secret")}
          />{" "}
          Secret variable
        </label>
      </fieldset>
      {kind === "setting" ? (
        <p role="note" className="callout callout--warning verify-env-form__replace">
          A setting&apos;s value is public: anyone who can manage {repo}&apos;s verify environments
          sees it here. Use a secret variable for a password, token or key.
        </p>
      ) : (
        <p className="muted verify-env-form__hint">
          A secret variable&apos;s value is sent once and never shown again. Use a test or staging
          credential.
        </p>
      )}
      <div className="byo-form__row">
        <label className="byo-form__label" htmlFor="verify-var-value">
          Value
        </label>
        {kind === "setting" ? (
          <TextField
            id="verify-var-value"
            autoComplete="off"
            spellCheck={false}
            value={value}
            disabled={busy}
            onChange={(event) => setValue(event.target.value)}
          />
        ) : (
          <TextField
            id="verify-var-value"
            type="password"
            // Not "off": browsers ignore that on a password field and offer to save it.
            autoComplete="new-password"
            spellCheck={false}
            data-1p-ignore="true"
            data-lpignore="true"
            data-form-type="other"
            value={value}
            disabled={busy}
            onChange={(event) => setValue(event.target.value)}
          />
        )}
      </div>
      <div className="byo-form__footer">
        <Button type="submit" size="sm" variant="primary" disabled={busy}>
          Save variable
        </Button>
      </div>
      {problem === "" ? undefined : (
        <p role="alert" className="byo-feedback byo-feedback--error">
          {problem}
        </p>
      )}
    </form>
  );
}

/** Every environment's settings, with their values, and secret variables, by name only. */
function VariablesTable({
  environments,
  busy,
  onReplace,
  onRemove,
}: {
  environments: readonly VerifyEnvironment[];
  busy: boolean;
  onReplace: (preset: VariablePreset) => void;
  onRemove: (preset: VariablePreset) => void;
}): ReactNode {
  const rows = environments.flatMap((environment) => [
    ...byName(environment.settings ?? []).map((each) => ({
      environment: environment.environment,
      kind: "setting" as const,
      name: each.name,
      value: <code className="verify-env-value">{each.value}</code>,
      lastChanged: each.lastChanged,
    })),
    ...byName(environment.secrets ?? []).map((each) => ({
      environment: environment.environment,
      kind: "secret" as const,
      name: each.name,
      value: <span className="muted">Not shown</span>,
      lastChanged: each.lastChanged,
    })),
  ]);
  if (rows.length === 0) return undefined;
  return (
    <>
      <h3 className="subgroup">Settings and secret variables</h3>
      <Table
        headings={["Environment", "Name", "Kind", "Value", "Last changed", ""]}
        rows={rows.map((row) => {
          const preset = { environment: row.environment, name: row.name, kind: row.kind };
          const label = `${KIND_LABELS[row.kind]} ${row.name} in ${row.environment}`;
          return [
            <code>{row.environment}</code>,
            <code>{row.name}</code>,
            row.kind === "setting" ? "Setting" : "Secret variable",
            row.value,
            when(row.lastChanged),
            <span className="verify-env-names">
              <Button
                size="sm"
                variant="secondary"
                disabled={busy}
                aria-label={`Replace ${label}`}
                onClick={() => onReplace(preset)}
              >
                Replace
              </Button>
              <Button
                size="sm"
                variant="danger"
                disabled={busy}
                aria-label={`Remove ${label}`}
                onClick={() => onRemove(preset)}
              >
                Remove
              </Button>
            </span>,
          ];
        })}
      />
    </>
  );
}

/** A variable list: the names it holds, and how many more when the tag couldn't hold them all. */
function Names({ environment }: { environment: VerifyEnvironment }): ReactNode {
  if (!hasOwnSecret(environment)) {
    return <span className="muted">No secret of its own: settings and secret variables only</span>;
  }
  const more = environment.count === undefined ? 0 : environment.count - environment.names.length;
  return (
    <span className="verify-env-names">
      {environment.names.map((name) => (
        <code key={name}>{name}</code>
      ))}
      {more > 0 ? <span className="muted">and {more} more</span> : undefined}
    </span>
  );
}

/**
 * One repository's environments, a Remove for each that has its own secret, its settings and
 * secret variables, and the forms to save a variable or a whole environment.
 */
function EnvironmentsPanel({
  repo,
  initial,
  other,
}: {
  repo: string;
  initial: readonly VerifyEnvironment[];
  /**
   * Another repository typed in the Repository field but not yet shown: nothing can be changed
   * until it is, so nothing typed for one repository is sent to another.
   */
  other: string | undefined;
}): ReactNode {
  const { reload } = usePage();
  const [environments, setEnvironments] = useState<VerifyEnvironment[]>([...initial]);
  const [sending, setSending] = useState(false);
  const busy = sending || other !== undefined;
  const [notice, setNotice] = useState<Notice>();
  useFormState(false, notice?.ok === false ? notice : undefined);
  // Which form the notice goes under: a variable's (also for its row's buttons) or the
  // whole environment's, where it was before NIC-1910.
  const [noticeAt, setNoticeAt] = useState<"variable" | "environment">("environment");
  // A new variable form for each Replace pressed, filled in with that variable.
  const [preset, setPreset] = useState<{ key: number; variable?: VariablePreset }>({ key: 0 });

  /**
   * Sends one change; its answer's body when the API took it, "unrecorded" when it made the change
   * but couldn't record it, else undefined. For an unrecorded change the notice says `done` (what
   * was done) and that it wasn't recorded, and the list is loaded again (NIC-1923).
   */
  const change = async (
    at: "variable" | "environment",
    done: string,
    method: "PUT" | "DELETE",
    path: string,
    payload?: Record<string, unknown>,
  ): Promise<Record<string, unknown> | "unrecorded" | undefined> => {
    setSending(true);
    setNotice(undefined);
    setNoticeAt(at);
    try {
      const { status, body } = await send(method, path, payload);
      // The API's 500 for a change it made but couldn't record: `changed: true` tells it apart.
      if (status === 500 && body.changed === true) {
        const listed = await verifyEnvironmentsOf(repo);
        const reloaded = "environments" in listed;
        if (reloaded) setEnvironments([...listed.environments]);
        setNotice({
          ok: true,
          text: `${done}, but the change couldn't be recorded.${
            reloaded ? "" : " Press Show to see the environments as they are now."
          }`,
        });
        return "unrecorded";
      }
      if (status !== 200) {
        setNotice({ ok: false, text: refusal(status, body) });
        return undefined;
      }
      return body;
    } catch (error) {
      if (error instanceof SignedOut) {
        await reload();
        return undefined;
      }
      setNotice({ ok: false, text: errorText(error) });
      return undefined;
    } finally {
      setSending(false);
    }
  };

  const save = async (environment: string, payload: Record<string, unknown>): Promise<boolean> => {
    const body = await change(
      "environment",
      `Saved ${environment} in ${repo}`,
      "PUT",
      itemPath(repo, environment),
      payload,
    );
    if (body === undefined) return false;
    if (body === "unrecorded") return true;
    const names = Array.isArray(body.names)
      ? body.names.filter((name): name is string => typeof name === "string")
      : [];
    // Its own secret is replaced; its settings and secret variables stay.
    setEnvironments((now) =>
      withEnvironment(now, environment, (was) => ({
        environment,
        legacy: true,
        names,
        lastChanged: new Date().toISOString(),
        settings: was.settings ?? [],
        secrets: was.secrets ?? [],
      })),
    );
    const outcome = typeof body.outcome === "string" ? OUTCOMES[body.outcome] : undefined;
    setNotice({
      ok: true,
      text: `Saved ${environment} in ${repo}${outcome === undefined ? "" : `: ${outcome}`}.`,
    });
    return true;
  };

  const remove = async (stored: VerifyEnvironment): Promise<void> => {
    const { environment } = stored;
    // Removing its own secret leaves its settings and secret variables, which runs still use.
    const kept = hasVariables(stored);
    if (
      !window.confirm(
        kept
          ? `Remove ${environment}'s own secret from ${repo}? Its settings and secret variables stay, and verify runs still use them. Saving an environment named ${environment} within ${VERIFY_RECOVERY_DAYS} days restores it, with the values entered then.`
          : `Remove ${environment} from ${repo}? Verify runs can't use it after this. Saving an environment named ${environment} within ${VERIFY_RECOVERY_DAYS} days restores it, with the values entered then.`,
      )
    ) {
      return;
    }
    const body = await change(
      "environment",
      kept
        ? `Removed ${environment}'s own secret from ${repo}`
        : `Removed ${environment} from ${repo}`,
      "DELETE",
      itemPath(repo, environment),
    );
    if (body === undefined || body === "unrecorded") return;
    setEnvironments((now) =>
      withEnvironment(now, environment, (was) => ({
        environment,
        legacy: false,
        names: [],
        settings: was.settings ?? [],
        secrets: was.secrets ?? [],
      })),
    );
    const days = typeof body.recoveryDays === "number" ? body.recoveryDays : VERIFY_RECOVERY_DAYS;
    let text = `Removed ${environment} from ${repo}. It's deleted after ${days} days; saving ${environment} again before then restores it, with the values you enter.`;
    if (body.status === "already-scheduled") {
      text = `${environment} was already removed; its earlier schedule still applies.`;
    } else if (kept) {
      text = `Removed ${environment}'s own secret from ${repo}; its settings and secret variables stay. It's deleted after ${days} days; saving ${environment} again before then restores it, with the values you enter.`;
    }
    setNotice({ ok: true, text });
  };

  const saveVariable = async (
    environment: string,
    name: string,
    kind: VariableKind,
    value: string,
  ): Promise<boolean> => {
    const body = await change(
      "variable",
      `Saved the ${KIND_LABELS[kind]} ${name} in ${environment}`,
      "PUT",
      variablePath(repo, environment, name),
      { kind, value },
    );
    if (body === undefined) return false;
    if (body === "unrecorded") return true;
    const lastChanged = new Date().toISOString();
    setEnvironments((now) =>
      withEnvironment(now, environment, (was) =>
        kind === "setting"
          ? {
              ...was,
              settings: byName([
                ...(was.settings ?? []).filter((each) => each.name !== name),
                // A setting's value is public: the list shows it, as the API does.
                { name, value, lastChanged },
              ]),
            }
          : {
              ...was,
              secrets: byName([
                ...(was.secrets ?? []).filter((each) => each.name !== name),
                { name, lastChanged },
              ]),
            },
      ),
    );
    const outcome = typeof body.outcome === "string" ? OUTCOMES[body.outcome] : undefined;
    setNotice({
      ok: true,
      text: `Saved the ${KIND_LABELS[kind]} ${name} in ${environment}${outcome === undefined ? "" : `: ${outcome}`}.`,
    });
    return true;
  };

  const removeVariable = async ({ environment, name, kind }: VariablePreset): Promise<void> => {
    if (
      !window.confirm(
        kind === "setting"
          ? `Remove the setting ${name} from ${environment} in ${repo}? It's deleted at once.`
          : `Remove the secret variable ${name} from ${environment} in ${repo}? It's deleted after ${VERIFY_RECOVERY_DAYS} days; adding ${name} again as a secret variable before then restores it, with the value you enter.`,
      )
    ) {
      return;
    }
    const body = await change(
      "variable",
      `Removed the ${KIND_LABELS[kind]} ${name} from ${environment}`,
      "DELETE",
      `${variablePath(repo, environment, name)}?kind=${kind}`,
    );
    if (body === undefined || body === "unrecorded") return;
    setEnvironments((now) =>
      withEnvironment(now, environment, (was) =>
        kind === "setting"
          ? { ...was, settings: (was.settings ?? []).filter((each) => each.name !== name) }
          : { ...was, secrets: (was.secrets ?? []).filter((each) => each.name !== name) },
      ),
    );
    const days = typeof body.recoveryDays === "number" ? body.recoveryDays : VERIFY_RECOVERY_DAYS;
    let text = `Removed the setting ${name} from ${environment}.`;
    if (body.status === "already-scheduled") {
      text = `The secret variable ${name} was already removed; its earlier schedule still applies.`;
    } else if (kind === "secret") {
      text = `Removed the secret variable ${name} from ${environment}. It's deleted after ${days} days; adding it again before then restores it, with the value you enter.`;
    }
    setNotice({ ok: true, text });
  };

  return (
    <>
      {other === undefined ? undefined : (
        <p role="note" className="callout callout--warning verify-env-other">
          These are {repo}&apos;s environments. Press Show to load {other}&apos;s; what&apos;s typed
          in the form below is then cleared.
        </p>
      )}
      {environments.length === 0 ? (
        <p className="muted">{repo} has no verify environments yet.</p>
      ) : (
        <Table
          headings={["Environment", "Variables", "Last changed", ""]}
          rows={environments.map((environment) => [
            <code>{environment.environment}</code>,
            <Names environment={environment} />,
            when(environment.lastChanged),
            // One with no secret of its own has nothing for the whole-environment Remove.
            hasOwnSecret(environment) ? (
              <Button
                size="sm"
                variant="danger"
                disabled={busy}
                aria-label={`Remove ${environment.environment}`}
                onClick={() => void remove(environment)}
              >
                Remove
              </Button>
            ) : undefined,
          ])}
        />
      )}
      <VariablesTable
        environments={environments}
        busy={busy}
        onReplace={(variable) => setPreset((now) => ({ key: now.key + 1, variable }))}
        onRemove={(variable) => void removeVariable(variable)}
      />
      <SaveVariableForm
        key={preset.key}
        repo={repo}
        environments={environments}
        busy={busy}
        preset={preset.variable}
        onSave={saveVariable}
      />
      <NoticeLine notice={noticeAt === "variable" ? notice : undefined} />
      <NoticeLine notice={noticeAt === "environment" ? notice : undefined} />
      <SaveEnvironmentForm repo={repo} existing={environments} busy={busy} onSave={save} />
    </>
  );
}

export const VERIFY_CARD: CardText = {
  title: "Verify environments",
  description:
    "The variables a verify run starts a pull request's app with, per repository. Settings are public and shown with their values; secret values are sent once and can't be read back, so only their names are shown.",
  fields:
    "Repository. In environment. Name. Kind. Setting. Secret variable. Value. Variables. One by one. Paste a .env file.",
};

/**
 * The Settings section: a repository to show, then its environments and the form, or the API's
 * reason it won't manage them.
 */
export function VerifyEnvironmentsSection({
  repos,
  view: initial,
  listError,
}: VerifyEnvironmentsData): ReactNode {
  const { reload } = usePage();
  const [repo, setRepo] = useState(initial?.repo ?? repos[0] ?? "");
  const [view, setView] = useState(initial);
  const [loading, setLoading] = useState(false);

  const show = async (): Promise<void> => {
    const wanted = repo.trim();
    if (wanted === "") return;
    setLoading(true);
    try {
      setView(await verifyEnvironmentsOf(wanted));
    } catch (error) {
      // Only a sign-out gets here: the router shows the sign-in.
      if (error instanceof SignedOut) await reload();
    } finally {
      setLoading(false);
    }
  };

  let body: ReactNode;
  if (view === undefined) {
    body = (
      <>
        {listError === undefined ? undefined : (
          <p role="alert">{`The repositories couldn't be loaded: ${listError}`}</p>
        )}
        <p className="muted">Choose a repository as owner/repo to see its environments.</p>
      </>
    );
  } else if ("refused" in view) {
    body = (
      <p className="callout callout--danger verify-env-refused" role="alert">
        {view.refused}
      </p>
    );
  } else {
    // A new panel per repository, so nothing typed for one is saved to another.
    // The API answers with the repository lowercased.
    const typed = repo.trim().toLowerCase();
    body = (
      <EnvironmentsPanel
        key={view.repo}
        repo={view.repo}
        initial={view.environments}
        other={typed === view.repo ? undefined : repo.trim()}
      />
    );
  }

  return (
    <FoundCard {...VERIFY_CARD}>
      <div className="byo-keys">
        <form
          className="verify-env-repo"
          noValidate
          onSubmit={(event) => {
            event.preventDefault();
            void show();
          }}
        >
          <label className="byo-form__label" htmlFor="verify-env-repo">
            Repository
          </label>
          <TextField
            id="verify-env-repo"
            list="verify-env-repos"
            placeholder="owner/repo"
            autoComplete="off"
            spellCheck={false}
            value={repo}
            disabled={loading}
            onChange={(event) => setRepo(event.target.value)}
          />
          <datalist id="verify-env-repos">
            {repos.map((each) => (
              <option key={each} value={each} />
            ))}
          </datalist>
          <Button type="submit" size="sm" variant="secondary" disabled={loading}>
            Show
          </Button>
        </form>
        {body}
      </div>
    </FoundCard>
  );
}
