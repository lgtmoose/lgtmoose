import {
  VERIFY_ENVIRONMENT_NAME,
  VERIFY_LOGIN_PREFIX,
  VERIFY_RECOVERY_DAYS,
} from "@lgtmoose/config";
import { useState, type ReactNode } from "react";
import { ApiError, SignedOut, api, errorText, send } from "../api.js";
import { Table } from "../components.js";
import { when } from "../format.js";
import { usePage } from "../page.js";
import type { RepoSummary, VerifyEnvironment, VerifyEnvironmentsView } from "../types.js";
import { Button, Card, TextField } from "../ui/kit.js";

/**
 * Verify environments in Settings (NIC-1875): a repository's named environments that verify runs
 * start a pull request's app with, through the dashboard API (`/api/verify/environments`, in
 * apps/control's dashboard-verify-envs.ts). The page sees variables' names only: values are typed
 * in, sent once with `PUT`, and dropped from the form's state once saved. They never go in the
 * URL, browser storage, a log or a message. Where the API refuses (verify runs off for the
 * repository, not an owner of its org, multi-tenant, docker compose), the section shows its
 * message and no form.
 */

/** The section's data: repositories to offer, and the first one's environments. */
export interface VerifyEnvironmentsData {
  repos: string[];
  view?: VerifyEnvironmentsView;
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
 * The repositories the person can see in orgs they own (only an owner may manage them), and the
 * first one's environments. A failed repository list offers none: a repository can be typed in.
 */
export async function loadVerifyEnvironments(
  ownerOrgs: readonly string[],
): Promise<VerifyEnvironmentsData> {
  let seen: string[] = [];
  try {
    seen = (await api<{ repos: RepoSummary[] }>("/api/repos")).repos.map((each) => each.repo);
  } catch (error) {
    if (error instanceof SignedOut) throw error;
  }
  const owned = new Set(ownerOrgs.map((org) => org.toLowerCase()));
  const repos = seen
    .filter((repo) => owned.has((repo.split("/")[0] ?? "").toLowerCase()))
    .sort((a, b) => a.localeCompare(b));
  const first = repos[0];
  return first === undefined ? { repos } : { repos, view: await verifyEnvironmentsOf(first) };
}

function refusal(status: number, body: Record<string, unknown>): string {
  return typeof body.error === "string" ? body.error : `The dashboard API answered ${status}.`;
}

function itemPath(repo: string, environment: string): string {
  const [owner = "", name = ""] = repo.split("/");
  return `/api/verify/environments/${[owner, name, environment].map(encodeURIComponent).join("/")}`;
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
  existing: readonly string[];
  /** While true, nothing can be changed or sent. */
  busy: boolean;
  onSave: (environment: string, payload: Record<string, unknown>) => Promise<boolean>;
}): ReactNode {
  const [environment, setEnvironment] = useState("");
  const [mode, setMode] = useState<"variables" | "dotenv">("variables");
  const [rows, setRows] = useState<Row[]>([EMPTY_ROW]);
  const [dotenv, setDotenv] = useState("");
  const [problem, setProblem] = useState("");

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
    if (
      existing.includes(name) &&
      !window.confirm(
        `Replace ${name} in ${repo}? It will hold only the variables entered here: any others it has now are removed.`,
      )
    ) {
      return;
    }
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
        Saving replaces the whole environment: any variable you don&apos;t enter here is removed.
        Values are never shown again, so to change one, enter all of them.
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

/** A variable list: the names it holds, and how many more when the tag couldn't hold them all. */
function Names({ environment }: { environment: VerifyEnvironment }): ReactNode {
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

/** One repository's environments, a Remove for each, and the form to save one. */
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

  /** Sends one change; its answer's body when the API took it, else undefined. */
  const change = async (
    method: "PUT" | "DELETE",
    environment: string,
    payload?: Record<string, unknown>,
  ): Promise<Record<string, unknown> | undefined> => {
    setSending(true);
    setNotice(undefined);
    try {
      const { status, body } = await send(method, itemPath(repo, environment), payload);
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
    const body = await change("PUT", environment, payload);
    if (body === undefined) return false;
    const names = Array.isArray(body.names)
      ? body.names.filter((name): name is string => typeof name === "string")
      : [];
    const saved: VerifyEnvironment = {
      environment,
      names,
      lastChanged: new Date().toISOString(),
    };
    setEnvironments((now) =>
      [...now.filter((each) => each.environment !== environment), saved].sort((a, b) =>
        a.environment.localeCompare(b.environment),
      ),
    );
    const outcome = typeof body.outcome === "string" ? OUTCOMES[body.outcome] : undefined;
    setNotice({
      ok: true,
      text: `Saved ${environment} in ${repo}${outcome === undefined ? "" : `: ${outcome}`}.`,
    });
    return true;
  };

  const remove = async (environment: string): Promise<void> => {
    if (
      !window.confirm(
        `Remove ${environment} from ${repo}? Verify runs can't use it after this. Saving an environment named ${environment} within ${VERIFY_RECOVERY_DAYS} days restores it, with the values entered then.`,
      )
    ) {
      return;
    }
    const body = await change("DELETE", environment);
    if (body === undefined) return;
    setEnvironments((now) => now.filter((each) => each.environment !== environment));
    const days = typeof body.recoveryDays === "number" ? body.recoveryDays : VERIFY_RECOVERY_DAYS;
    setNotice({
      ok: true,
      text:
        body.status === "already-scheduled"
          ? `${environment} was already removed; its earlier schedule still applies.`
          : `Removed ${environment} from ${repo}. It's deleted after ${days} days; saving ${environment} again before then restores it, with the values you enter.`,
    });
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
            <Button
              size="sm"
              variant="danger"
              disabled={busy}
              aria-label={`Remove ${environment.environment}`}
              onClick={() => void remove(environment.environment)}
            >
              Remove
            </Button>,
          ])}
        />
      )}
      <NoticeLine notice={notice} />
      <SaveEnvironmentForm
        repo={repo}
        existing={environments.map((each) => each.environment)}
        busy={busy}
        onSave={save}
      />
    </>
  );
}

/**
 * The Settings section: a repository to show, then its environments and the form, or the API's
 * reason it won't manage them.
 */
export function VerifyEnvironmentsSection({
  repos,
  view: initial,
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
    body = <p className="muted">Choose a repository as owner/repo to see its environments.</p>;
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
    <Card
      id="settings-verify-envs"
      title="Verify environments"
      description="The variables a verify run starts a pull request's app with, per repository. Only variables' names are shown: values are sent once and can't be read back."
    >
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
    </Card>
  );
}
