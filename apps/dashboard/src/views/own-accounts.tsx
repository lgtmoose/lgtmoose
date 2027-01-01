import { Fragment, useEffect, useId, useRef, useState, type ReactNode } from "react";
import {
  accountDetails,
  accountsFullText,
  accountState,
  authLabel,
  ownCardMode,
  payerLabel,
  removeConfirmText,
  restReason,
  runsOnLabel,
  storedStatus,
  tokenChangeMessage,
  when,
} from "../format.js";
import { usePage } from "../page.js";
import type {
  ContributorRow,
  Contributors,
  OwnAccount,
  OwnAccounts,
  ProviderForms,
} from "../types.js";
import { Badge, Button, Card, TextField } from "../ui/kit.js";
import { lastUseText } from "./credential-status.js";
import {
  CardStatus,
  StoreForm,
  useFocusRefused,
  useSendChange,
  type AfterChange,
  type Refusal,
  type SendChange,
} from "./own-credential.js";

/** What removing an account needs of it. */
interface Removable {
  providerId: string;
  harness: string;
  account: number;
  /** What it's called, when there are several. */
  label?: string | undefined;
  auth?: string | undefined;
  removeCommand: string;
}

/**
 * Removes an account, once confirmed. `alone`: it's the person's only one, so when it's also the
 * first, the next one they store takes its secret back; any other counts until it's deleted.
 */
export function removeAccount(
  send: SendChange,
  recoveryDays: number | undefined,
  { providerId, harness, account, label, auth, removeCommand }: Removable,
  alone: boolean,
): void {
  const counts = !alone || account !== 1;
  const what = {
    name:
      label === undefined
        ? `your ${providerId} credential`
        : `your ${providerId} account "${label}"`,
    harness,
    counts,
    ...(auth === undefined ? {} : { auth }),
  };
  if (!window.confirm(removeConfirmText(recoveryDays, what))) return;
  void send(`${accountsPath(providerId)}/${account}/remove`, {}, (body) =>
    said(
      label,
      tokenChangeMessage("remove", body, {
        harness,
        auth,
        counts,
        removeCommand: counts ? `${removeCommand} --account 'Account ${account}'` : removeCommand,
      }),
    ),
  );
}

const accountsPath = (providerId: string) =>
  `/api/me/credentials/${encodeURIComponent(providerId)}/accounts`;

/** A message about one account, which says which when there are several. */
const said = (label: string | undefined, message: string) =>
  label === undefined ? message : `${label}: ${message}`;

/**
 * Your own credentials for one personal provider: none, one (NIC-1231), or several accounts in
 * the order reviews use them (NIC-2618).
 */
export function OwnCredential({
  data,
  you,
  provider,
  said: message,
}: {
  data: Contributors;
  /** Your own row: how reviews use what's stored. */
  you: ContributorRow | undefined;
  provider: ProviderForms;
  said: AfterChange | undefined;
}): ReactNode {
  const page = usePage();
  const own = data.own?.find(({ providerId }) => providerId === provider.providerId);
  const mode = ownCardMode(data, own);
  let content: ReactNode;
  if (mode === "cli") {
    // Docker compose: the dashboard never mounts people's credentials, so the CLI on the host
    // does it.
    content = (
      <>
        <p>
          Under docker compose, store your credential with the CLI, on the host LGTMoose runs on,
          from its repository.
        </p>
        <CliLines provider={provider} />
        <p>
          For another account of your own, add --account and a name for it. Reviews use them in
          order, the next when one hits a limit.
        </p>
        <p>To remove it:</p>
        <pre className="body">{provider.removeCommand}</pre>
        <p className="muted">
          The dashboard can't see stored credentials here, so it doesn't show when yours was stored
          or expires.
        </p>
      </>
    );
  } else if (mode === "sign-in-again") {
    content = (
      <p className="muted">
        Sign out and in again to add or change your credential: this session doesn't know your
        GitHub user ID.
      </p>
    );
  } else if (own === undefined) {
    content = (
      <>
        <CardStatus said={message} />
        <p>
          We couldn't check what you have stored for this provider just now, so nothing can be
          changed from here yet.
        </p>
        <div className="credential__actions">
          <Button onClick={() => void page.reload()}>Check again</Button>
        </div>
      </>
    );
  } else {
    content = (
      <>
        <CardStatus said={message} />
        {data.enabled ? undefined : (
          <p className="muted">
            This deployment doesn't use people's own credentials yet, so a stored one isn't used.
          </p>
        )}
        <Accounts data={data} provider={provider} own={own} />
      </>
    );
  }
  // The accounts below say when each can be used again.
  const saysRest = mode === "accounts" && own?.accounts.some(({ state }) => state !== "ready");
  const what = (own?.accounts.length ?? 0) > 1 ? "accounts" : "credential";
  return (
    <Card title={`Your ${provider.providerId} ${what} (${provider.harness})`}>
      <div className="credential">
        {you === undefined ? undefined : (
          <Use you={you} providerId={provider.providerId} withRest={saysRest !== true} />
        )}
        {content}
      </div>
    </Card>
  );
}

/** How your reviews use a provider: of several accounts, the one they'd use now. */
function Use({
  you,
  providerId,
  withRest,
}: {
  you: ContributorRow;
  providerId: string;
  /** Whether to say until when it can't be used. */
  withRest: boolean;
}): ReactNode {
  const status = you.credentials.find((one) => one.providerId === providerId);
  if (status === undefined) return undefined;
  const facts: [string, ReactNode][] = [
    ["Reviews run on", runsOnLabel({ ...you, ...status })],
    // Each of several accounts says its own.
    [
      "Kind",
      status.auth === undefined || status.accounts !== undefined
        ? undefined
        : authLabel(status.auth),
    ],
    ["Paid by", status.payer === undefined ? undefined : payerLabel(status.payer)],
    ["Last used", status.lastUsedAt === undefined ? undefined : when(status.lastUsedAt)],
    ["Last use", status.lastUse === undefined ? undefined : lastUseText(status)],
    [
      "Cooling down",
      status.coolingDownUntil === undefined || !withRest
        ? undefined
        : `Until ${when(status.coolingDownUntil)} (${restReason(status.coolingDownReason)})`,
    ],
  ];
  return (
    <dl className="setting__meta credential__use">
      {facts.map(([term, value]) =>
        value === undefined ? undefined : (
          <div key={term}>
            <dt>{term}</dt>
            <dd>{value}</dd>
          </div>
        ),
      )}
    </dl>
  );
}

/** How to store the kinds the form doesn't take, such as a ChatGPT sign-in. */
function CliLines({
  provider,
  suffix = "",
}: {
  provider: ProviderForms;
  /** What to add to each command. */
  suffix?: string;
}): ReactNode {
  return provider.cli.map((entry) => (
    <Fragment key={entry.auth}>
      <p>{`${authLabel(entry.auth)}: store it with the CLI, on your own machine:`}</p>
      <pre className="body">{`${entry.command}${suffix}`}</pre>
    </Fragment>
  ));
}

/** What's open on the card besides its list: one form at a time. */
type Open = { form: "add" } | { form: "replace" | "rename"; account: number } | undefined;

function Accounts({
  data,
  provider,
  own,
}: {
  data: Contributors;
  provider: ProviderForms;
  own: OwnAccounts;
}): ReactNode {
  const { providerId } = provider;
  const { busy, send } = useSendChange(providerId);
  const [open, setOpen] = useState<Open>();
  // The control a form was opened from, to go back to when it's cancelled.
  const [back, setBack] = useState<string>();
  useEffect(() => {
    if (open !== undefined || back === undefined) return;
    const opener = [...document.querySelectorAll<HTMLButtonElement>("button[data-focus]")].find(
      (button) => button.dataset.focus === back,
    );
    opener?.focus();
    setBack(undefined);
  }, [open, back]);
  const [only] = own.accounts;
  const several = own.accounts.length > 1;
  const path = accountsPath(providerId);
  const focusId = (action: string, account?: number) =>
    [providerId, action, account].filter((part) => part !== undefined).join(":");
  const start = (what: Exclude<Open, undefined>, from: string) => {
    setOpen(what);
    setBack(from);
  };
  const cancel = () => setOpen(undefined);
  const stored = (label: string | undefined) => (body: Record<string, unknown>) =>
    said(label, tokenChangeMessage("store", body, { harness: provider.harness }));
  const remove = (one: OwnAccount) =>
    removeAccount(
      send,
      data.recoveryDays,
      {
        ...one,
        providerId,
        harness: provider.harness,
        label: several ? one.label : undefined,
        removeCommand: provider.removeCommand,
      },
      !several,
    );

  if (only === undefined) {
    return (
      <>
        <p>You haven't stored one for this provider.</p>
        <CliLines provider={provider} />
        {provider.forms.length === 0 ? undefined : (
          // Always adds: a tab that hasn't seen the one stored meanwhile never replaces it.
          <StoreForm
            provider={provider}
            save="Store token"
            busy={busy}
            onSend={(payload) => send(path, payload, stored(undefined))}
          />
        )}
      </>
    );
  }

  const adding = (
    <FormSection label="Add an account">
      <h3>Add an account</h3>
      <p>
        Every account must be your own. It goes last: reviews use it when the ones before it have
        hit a limit.
      </p>
      <CliLines provider={provider} suffix=" --account <name>" />
      {provider.forms.length === 0 ? (
        <div className="credential__actions">
          <Button onClick={cancel}>Close</Button>
        </div>
      ) : (
        <StoreForm
          provider={provider}
          save="Add account"
          busy={busy}
          named
          onSend={(payload) =>
            send(
              path,
              payload,
              (body) => `Account added. ${stored(undefined)(body)}`,
              focusId("add"),
            )
          }
          onCancel={cancel}
        />
      )}
    </FormSection>
  );
  const add = own.canAdd ? (
    <Button
      data-focus={focusId("add")}
      disabled={busy}
      onClick={() => start({ form: "add" }, focusId("add"))}
    >
      Add an account
    </Button>
  ) : undefined;
  const full = own.canAdd ? undefined : <p className="muted">{accountsFullText(own)}</p>;

  if (!several) {
    const state = accountState(only);
    const removeButton = (
      <Button variant="danger" disabled={busy} onClick={() => remove(only)}>
        Remove
      </Button>
    );
    return (
      <>
        <div>
          <p>{storedStatus(only)}</p>
          {only.state === "ready" ? undefined : (
            <p>
              <Badge tone={state.tone}>{state.badge}</Badge> {state.hint}
              {only.expiry === "expired" ? "" : " That's as of your last finished review."}
            </p>
          )}
        </div>
        {open?.form === "add" ? (
          adding
        ) : (
          <>
            <CliLines provider={provider} />
            {provider.forms.length === 0 ? (
              <div className="credential__actions">
                {removeButton}
                {add}
              </div>
            ) : (
              <StoreForm
                provider={provider}
                save="Replace token"
                busy={busy}
                onSend={(payload) => send(`${path}/${only.account}`, payload, stored(undefined))}
              >
                {removeButton}
                {add}
              </StoreForm>
            )}
            {full}
          </>
        )}
      </>
    );
  }

  const move = (index: number, by: -1 | 1) => {
    const order = own.accounts.map(({ account }) => account);
    const [moved] = order.splice(index, 1);
    if (moved === undefined) return;
    const to = index + by;
    order.splice(to, 0, moved);
    // The same button again, or at an end, where it's off, the other one.
    const atEnd = to === 0 || to === order.length;
    const way = by === -1 ? "up" : "down";
    const other = by === -1 ? "down" : "up";
    void send(
      `${path}/order`,
      { order },
      ({ ordered }) =>
        ordered === false
          ? "Only part of the new order was saved. This shows the order reviews use now."
          : `${own.accounts[index]?.label} is now number ${to + 1} of ${order.length}.`,
      focusId(atEnd ? other : way, moved),
    );
  };
  /** The form that's open on an account, in place of its buttons. */
  const openFor = (one: OwnAccount): ReactNode => {
    if (open === undefined || open.form === "add" || open.account !== one.account) return undefined;
    if (open.form === "rename") {
      return (
        <RenameForm
          one={one}
          busy={busy}
          onSend={(name) =>
            send(
              `${path}/${one.account}/name`,
              { name },
              () => `Renamed to ${name}.`,
              focusId("rename", one.account),
            )
          }
          onCancel={cancel}
        />
      );
    }
    return (
      <FormSection label={`Replace ${one.label}`}>
        <CliLines provider={provider} suffix={` --account 'Account ${one.account}'`} />
        {provider.forms.length === 0 ? (
          <div className="credential__actions">
            <Button onClick={cancel}>Close</Button>
          </div>
        ) : (
          <StoreForm
            provider={provider}
            save="Replace token"
            busy={busy}
            onSend={(payload) =>
              send(
                `${path}/${one.account}`,
                payload,
                stored(one.label),
                focusId("replace", one.account),
              )
            }
            onCancel={cancel}
          />
        )}
      </FormSection>
    );
  };
  return (
    <>
      <p>
        Reviews use these in order. One that hits a limit rests, and the next is used. What's
        resting is as of your last finished review.
      </p>
      <ol className="accounts">
        {own.accounts.map((one, index) => (
          <li key={one.account}>
            <AccountHead one={one} />
            {openFor(one) ?? (
              <div className="credential__actions">
                <Button
                  size="sm"
                  aria-label={`Move ${one.label} up`}
                  data-focus={focusId("up", one.account)}
                  disabled={busy || index === 0}
                  onClick={() => move(index, -1)}
                >
                  Move up
                </Button>
                <Button
                  size="sm"
                  aria-label={`Move ${one.label} down`}
                  data-focus={focusId("down", one.account)}
                  disabled={busy || index === own.accounts.length - 1}
                  onClick={() => move(index, 1)}
                >
                  Move down
                </Button>
                <Button
                  size="sm"
                  aria-label={`Rename ${one.label}`}
                  data-focus={focusId("rename", one.account)}
                  disabled={busy}
                  onClick={() =>
                    start({ form: "rename", account: one.account }, focusId("rename", one.account))
                  }
                >
                  Rename
                </Button>
                <Button
                  size="sm"
                  aria-label={`Replace ${one.label}`}
                  data-focus={focusId("replace", one.account)}
                  disabled={busy}
                  onClick={() =>
                    start(
                      { form: "replace", account: one.account },
                      focusId("replace", one.account),
                    )
                  }
                >
                  Replace
                </Button>
                <Button
                  size="sm"
                  variant="danger"
                  aria-label={`Remove ${one.label}`}
                  disabled={busy}
                  onClick={() => remove(one)}
                >
                  Remove
                </Button>
              </div>
            )}
          </li>
        ))}
      </ol>
      {open?.form === "add" ? (
        adding
      ) : (
        <>
          {add === undefined ? undefined : <div className="credential__actions">{add}</div>}
          {full}
        </>
      )}
    </>
  );
}

/** A form opened in the card, focused in place of the button that opened it. */
function FormSection({ label, children }: { label: string; children: ReactNode }): ReactNode {
  const section = useRef<HTMLElement>(null);
  useEffect(() => section.current?.focus(), []);
  return (
    <section ref={section} tabIndex={-1} className="credential__form" aria-label={label}>
      {children}
    </section>
  );
}

/** One account of several: its name, what's stored, and whether it's resting. */
function AccountHead({ one }: { one: OwnAccount }): ReactNode {
  const { badge, tone, hint } = accountState(one);
  return (
    <div>
      <p className="accounts__name">
        <strong>{one.label}</strong>
        <Badge tone={tone}>{badge}</Badge>
      </p>
      <p className="muted">{accountDetails(one)}</p>
      {hint === undefined ? undefined : <p>{hint}</p>}
    </div>
  );
}

function RenameForm({
  one,
  busy,
  onSend,
  onCancel,
}: {
  one: OwnAccount;
  busy: boolean;
  onSend: (name: string) => Promise<Refusal | undefined>;
  onCancel: () => void;
}): ReactNode {
  const id = useId();
  const [name, setName] = useState(/^Account \d+$/.test(one.label) ? "" : one.label);
  const field = useRef<HTMLInputElement>(null);
  const [refused, setRefused] = useState<Refusal>();
  useFocusRefused(busy, refused, field);
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        if (busy) return;
        setRefused(undefined);
        void onSend(name.trim()).then(setRefused);
      }}
    >
      <div className="credential__name">
        <label htmlFor={id}>{`New name for ${one.label} (not shown to others in LGTMoose)`}</label>
        <TextField
          ref={field}
          id={id}
          value={name}
          required
          maxLength={32}
          autoComplete="off"
          // Opened by the person's own click on Rename, for this field.
          autoFocus
          disabled={busy}
          onChange={(event) => setName(event.target.value)}
        />
      </div>
      <div className="credential__actions">
        <Button type="submit" size="sm" variant="primary" disabled={busy}>
          Save name
        </Button>
        <Button size="sm" disabled={busy} onClick={onCancel}>
          Cancel
        </Button>
      </div>
      <p role="status" className="credential__status">
        {refused?.text}
      </p>
    </form>
  );
}
