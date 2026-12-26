import { Fragment, useRef, useState, type ReactNode } from "react";
import { SignedOut, api, errorText, post } from "../api.js";
import { inputProps, Table } from "../components.js";
import {
  authLabel,
  expiryLabel,
  lastUseLabel,
  NOT_HERE,
  payerLabel,
  refillAfter,
  removeConfirmText,
  runsOnLabel,
  sameView,
  tokenChangeMessage,
  tokenFormState,
  tokenInputAttributes,
  tokenRefusal,
  tokenSubmission,
  when,
} from "../format.js";
import { usePage, type PageControls } from "../page.js";
import type {
  Contributors,
  CredentialStatus,
  OrphanedCredential,
  ProviderForms,
  Waiting,
} from "../types.js";
import { Badge, Button, Card, EmptyState, PageHeader } from "../ui/kit.js";
import { WaitingSection } from "./waiting.js";

export interface ContributorsData {
  data: Contributors;
  /** Owners only: PRs turned away for their author's credentials. */
  waiting: Waiting | undefined;
  /** Why `waiting` couldn't be loaded (NIC-2558). */
  waitingError?: string;
}

export async function loadContributors(): Promise<ContributorsData> {
  const data = await api<Contributors>("/api/contributors");
  if (!data.available || data.scope !== "owner") return { data, waiting: undefined };
  // A list that can't be read says so in its place; the rest of the page still shows.
  try {
    return { data, waiting: await api<Waiting>("/api/contributors/waiting") };
  } catch (error) {
    if (error instanceof SignedOut) throw error;
    return { data, waiting: undefined, waitingError: errorText(error) };
  }
}

/**
 * Sends a store or remove, then loads the page again and shows what the API said it did, but only
 * if the person is still where they sent it from: no other load ran meanwhile (a navigation away
 * and back), and the page is the same. Otherwise resolves to the API's refusal.
 */
async function change(
  page: PageControls,
  path: string,
  payload: Record<string, unknown>,
  message: (body: Record<string, unknown>) => string,
): Promise<{ done: true } | { done: false; code: number; body: Record<string, unknown> }> {
  const currentLocation = () => `${window.location.pathname ?? "/"}${window.location.search ?? ""}`;
  const sent = { renders: page.renders(), location: currentLocation() };
  const { status: code, body } = await post(path, payload);
  if (code !== 200) return { done: false, code, body };
  await page.reload();
  if (sameView(sent, { renders: page.renders(), location: currentLocation() })) {
    page.notify(message(body));
  }
  return { done: true };
}

/**
 * Your credentials for providers the config no longer has: no longer used, each with a Remove
 * button (`POST /api/me/credentials/<provider id>/remove`).
 */
function Orphaned({
  data,
  orphaned,
}: {
  data: Contributors;
  orphaned: readonly OrphanedCredential[];
}): ReactNode {
  const [status, setStatus] = useState("");
  return (
    <Card
      title="Credentials for providers no longer configured"
      description="LGTMoose no longer uses these: their providers aren't in the deployment's config. Remove them unless the provider is coming back."
    >
      <ul className="credential-list">
        {orphaned.map((credential) => (
          <OrphanedItem
            key={credential.providerId}
            data={data}
            credential={credential}
            say={setStatus}
          />
        ))}
      </ul>
      <p role="status" className="muted">
        {status}
      </p>
    </Card>
  );
}

function OrphanedItem({
  data,
  credential,
  say,
}: {
  data: Contributors;
  credential: OrphanedCredential;
  say: (message: string) => void;
}): ReactNode {
  const page = usePage();
  const [busy, setBusy] = useState(false);
  const what = {
    name: `your ${credential.providerId} credential`,
    harness: "unknown",
    ...(credential.auth === undefined ? {} : { auth: credential.auth }),
  };
  const remove = async (): Promise<void> => {
    setBusy(true);
    try {
      const path = `/api/me/credentials/${encodeURIComponent(credential.providerId)}/remove`;
      const result = await change(page, path, {}, (body) =>
        tokenChangeMessage("remove", body, {
          harness: what.harness,
          auth: credential.auth,
          removeCommand: credential.removeCommand,
        }),
      );
      if (!result.done) {
        const { code, body } = result;
        say(tokenRefusal(code, typeof body.error === "string" ? body.error : undefined));
      }
    } catch (error) {
      if (error instanceof SignedOut) {
        await page.reload();
        return;
      }
      say(errorText(error));
    } finally {
      setBusy(false);
    }
  };
  const label =
    credential.auth === undefined
      ? credential.providerId
      : `${credential.providerId} (${authLabel(credential.auth)})`;
  const stored = credential.storedAt === undefined ? "" : `, stored ${when(credential.storedAt)}`;
  return (
    <li>
      <span>{`${label}${stored}`}</span>
      <Button
        size="sm"
        variant="danger"
        disabled={busy}
        onClick={() => {
          if (!window.confirm(removeConfirmText(data.recoveryDays, what))) return;
          void remove();
        }}
      >
        Remove
      </Button>
    </li>
  );
}

/**
 * The form for your own credential for one personal provider (NIC-1231): add or replace it, for
 * each auth method the dashboard takes, after confirming that method's warning, or remove it.
 * The value is only ever in the masked field, which is cleared as soon as it's sent; the API
 * never sends it back. Methods the form doesn't take (a ChatGPT sign-in's auth.json) show the CLI
 * command instead.
 */
export function CredentialForm({
  data,
  provider,
  own,
}: {
  data: Contributors;
  provider: ProviderForms;
  own: CredentialStatus | undefined;
}): ReactNode {
  const page = usePage();
  const [status, setStatus] = useState("");
  // The auth method picked: the only one, or the first until another is chosen.
  const [method, setMethod] = useState(provider.forms[0]?.auth ?? "");
  // The field, uncontrolled as a plain field is: what's pasted is never copied into React's state
  // or into the field's value attribute.
  const field = useRef<HTMLInputElement>(null);
  const [confirmed, setConfirmed] = useState(false);
  // While a store is out every control is held; while a remove is, only Remove.
  const [storing, setStoring] = useState(false);
  const [removing, setRemoving] = useState(false);
  const state = tokenFormState(data, own);
  const title = `Your ${provider.providerId} credential (${provider.harness})`;
  const cliLines = provider.cli.map((entry) => (
    <Fragment key={entry.auth}>
      <p>{`${authLabel(entry.auth)}: store it with the CLI, on your own machine:`}</p>
      <pre className="body">{entry.command}</pre>
    </Fragment>
  ));
  if (state.mode === "cli") {
    // Docker compose: the dashboard never mounts people's credentials, so the CLI on the host
    // does it.
    return (
      <Card title={title}>
        <div className="credential">
          <p>
            Under docker compose, store your credential with the CLI, on the host LGTMoose runs on,
            from its repository.
          </p>
          {cliLines}
          <p>To remove it:</p>
          <pre className="body">{provider.removeCommand}</pre>
          <p className="muted">
            The dashboard can't see stored credentials here, so it doesn't show when yours was
            stored or expires.
          </p>
        </div>
      </Card>
    );
  }
  if (state.mode === "sign-in-again") {
    return (
      <Card title={title}>
        <div className="credential">
          <p className="muted">
            Sign out and in again to add or change your credential: this session doesn't know your
            GitHub user ID.
          </p>
        </div>
      </Card>
    );
  }

  const send = async (
    action: "store" | "remove",
    path: string,
    payload: Record<string, unknown>,
  ): Promise<void> => {
    const hold = action === "store" ? setStoring : setRemoving;
    hold(true);
    try {
      const result = await change(page, path, payload, (body) =>
        tokenChangeMessage(action, body, {
          harness: provider.harness,
          auth: action === "store" && typeof payload.auth === "string" ? payload.auth : own?.auth,
          removeCommand: provider.removeCommand,
        }),
      );
      if (result.done) return;
      const { code, body } = result;
      // A refused paste goes back in the field, to fix rather than paste again.
      if (action === "store" && refillAfter(code) && typeof payload.token === "string") {
        if (field.current !== null) field.current.value = payload.token;
      }
      // The API's reason for a refused credential never quotes it (NIC-1230's checks).
      const reason = typeof body.reason === "string" ? body.reason : undefined;
      setStatus(
        reason ?? tokenRefusal(code, typeof body.error === "string" ? body.error : undefined),
      );
    } catch (error) {
      if (error instanceof SignedOut) {
        await page.reload();
        return;
      }
      setStatus(errorText(error));
    } finally {
      hold(false);
    }
  };

  const remove = (
    <Button
      variant="danger"
      disabled={storing || removing}
      onClick={() => {
        const what = {
          name: `your ${provider.providerId} credential`,
          harness: provider.harness,
          ...(own?.auth === undefined ? {} : { auth: own.auth }),
        };
        if (!window.confirm(removeConfirmText(data.recoveryDays, what))) return;
        void send(
          "remove",
          `/api/me/credentials/${encodeURIComponent(provider.providerId)}/remove`,
          {},
        );
      }}
    >
      Remove
    </Button>
  );
  const confirmId = `confirm-terms-${provider.providerId}`;
  let controls: ReactNode;
  if (provider.forms.length > 0) {
    // One form, with a choice of method when the provider takes more than one here.
    controls = (
      <form
        onSubmit={(event) => {
          event.preventDefault();
          const submission = tokenSubmission(field.current?.value ?? "", confirmed);
          if (!submission.send) {
            // The paste stays in the field: ticking the box shouldn't mean pasting it again.
            setStatus(submission.problem);
            return;
          }
          // Sent: out of the page at once, whatever the API says.
          if (field.current !== null) field.current.value = "";
          void send("store", `/api/me/credentials/${encodeURIComponent(provider.providerId)}`, {
            token: submission.token,
            auth: method,
            confirm: true,
          });
        }}
      >
        {provider.forms.length > 1 ? (
          <select
            aria-label="Kind of credential"
            value={method}
            disabled={storing}
            onChange={(event) => {
              // A new field for the new method: what was typed for the other one doesn't carry
              // over.
              setMethod(event.target.value);
              setConfirmed(false);
            }}
          >
            {provider.forms.map((entry) => (
              <option key={entry.auth} value={entry.auth}>
                {authLabel(entry.auth)}
              </option>
            ))}
          </select>
        ) : undefined}
        <p className="warning">
          {provider.forms.find((entry) => entry.auth === method)?.warning ?? ""}
        </p>
        <p className="muted">
          It's stored under your GitHub user ID and used only for your own pull requests.
        </p>
        {/* A masked text field, not a password one, so browsers don't offer to save it. */}
        <input
          key={method}
          ref={field}
          {...inputProps(tokenInputAttributes(method))}
          disabled={storing}
        />
        <label htmlFor={confirmId}>
          <input
            type="checkbox"
            id={confirmId}
            checked={confirmed}
            disabled={storing}
            onChange={(event) => setConfirmed(event.target.checked)}
          />{" "}
          I've read the warning, and my plan's or account's terms allow this use.
        </label>
        <div className="credential__actions">
          <Button type="submit" variant="primary" disabled={storing}>
            {state.save}
          </Button>
          {state.offerRemove ? remove : undefined}
        </div>
      </form>
    );
  } else if (state.offerRemove) {
    controls = <div className="credential__actions">{remove}</div>;
  }
  return (
    <Card title={title}>
      <div className="credential">
        <div>
          <p>{state.status}</p>
          {data.enabled ? undefined : (
            <p className="muted">
              This deployment doesn't use people's own credentials yet, so a stored one isn't used.
            </p>
          )}
        </div>
        {cliLines}
        {controls}
        <p role="status" className="muted">
          {status}
        </p>
      </div>
    </Card>
  );
}

/** Who opened reviewed pull requests, their credentials' status, and your own credentials. */
export function ContributorsPage({ data, waiting, waitingError }: ContributorsData): ReactNode {
  if (!data.available) {
    return (
      <>
        <PageHeader title="Contributors" />
        <EmptyState title="Not set up">
          People's own credentials aren't set up in this deployment.
        </EmptyState>
      </>
    );
  }
  const own = data.rows.find((row) => row.you);
  const providers = data.providers ?? [];
  return (
    <>
      <PageHeader
        title="Contributors"
        description={`${
          data.scope === "owner"
            ? `Everyone who opened a pull request LGTMoose reviewed in ${data.ownerOrgs.join(", ")}'s repositories, and you, with a row per personal provider. As an owner you see each person's status, never a credential.`
            : "Your own status, per personal provider. Owners of your organization see everyone's."
        } A token from claude setup-token lasts ${data.lifetimeDays} days; it's flagged from day ${data.warningDays}. API keys and access tokens show no expiry.`}
      />
      <Table
        headings={[
          "Person",
          "Provider",
          "Paid by",
          "Reviews run on",
          "Stored",
          "Expires",
          "Last used",
          "Last use",
          "Cooling down",
        ]}
        rows={data.rows.flatMap((row) =>
          row.credentials.map((credential) => {
            const status = { ...row, ...credential };
            return [
              row.you ? `${row.login} (you)` : row.login,
              credential.auth === undefined
                ? credential.providerId
                : `${credential.providerId} (${authLabel(credential.auth)})`,
              credential.payer === undefined ? "—" : <Badge>{payerLabel(credential.payer)}</Badge>,
              runsOnLabel(status),
              credential.token === "unavailable" ? NOT_HERE : when(credential.storedAt),
              credential.token === "unavailable" ? (
                NOT_HERE
              ) : (
                <span
                  className={
                    credential.expiry === "ok" || credential.expiry === undefined
                      ? ""
                      : "sev-should_fix"
                  }
                >
                  {expiryLabel(credential.expiresAt, credential.expiry)}
                </span>
              ),
              when(credential.lastUsedAt),
              <span
                className={
                  credential.lastUse === undefined || credential.lastUse.outcome === "ok"
                    ? ""
                    : "sev-should_fix"
                }
              >
                {lastUseLabel(credential.lastUse)}
              </span>,
              credential.coolingDownUntil === undefined ? (
                "—"
              ) : (
                <span className="cell-badges">
                  {`Until ${when(credential.coolingDownUntil)}`}
                  <Badge tone="warning">{credential.coolingDownReason ?? "limit"}</Badge>
                </span>
              ),
            ];
          }),
        )}
      />
      <div className="credentials">
        {providers.map((provider) => (
          <CredentialForm
            key={provider.providerId}
            data={data}
            provider={provider}
            own={own?.credentials.find(
              (credential) => credential.providerId === provider.providerId,
            )}
          />
        ))}
        {data.orphaned === undefined ||
        data.orphaned.length === 0 ||
        !data.canChange ? undefined : (
          <Orphaned data={data} orphaned={data.orphaned} />
        )}
      </div>
      {/* Owners: PRs turned away for their author's credentials (the access gate). */}
      <WaitingSection data={waiting} loadError={waitingError} />
    </>
  );
}
