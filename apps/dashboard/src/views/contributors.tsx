import { useEffect, type ReactNode } from "react";
import { SignedOut, api, errorText } from "../api.js";
import { Table } from "../components.js";
import {
  authLabel,
  expiryLabel,
  lastUseLabel,
  NOT_HERE,
  payerLabel,
  runsOnLabel,
  when,
} from "../format.js";
import { usePage } from "../page.js";
import type { Contributors, CredentialStatus, OrphanedCredential, Waiting } from "../types.js";
import { Badge, Button, Card, EmptyState, PageHeader } from "../ui/kit.js";
import { OwnCredential, removeAccount } from "./own-accounts.js";
import { CardStatus, takeAfterChange, useSendChange, type AfterChange } from "./own-credential.js";
import { WaitingSection } from "./waiting.js";

export interface ContributorsData {
  data: Contributors;
  /** Owners only: PRs turned away for their author's credentials. */
  waiting: Waiting | undefined;
  /** Why `waiting` couldn't be loaded (NIC-2558). */
  waitingError?: string;
  /** What the change this load follows did, for its card to say. */
  said?: AfterChange;
}

export async function loadContributors(): Promise<ContributorsData> {
  const data = await api<Contributors>("/api/contributors");
  const change = takeAfterChange();
  const said = change === undefined ? {} : { said: change };
  if (!data.available || data.scope !== "owner") return { data, waiting: undefined, ...said };
  // A list that can't be read says so in its place; the rest of the page still shows.
  try {
    return { data, waiting: await api<Waiting>("/api/contributors/waiting"), ...said };
  } catch (error) {
    if (error instanceof SignedOut) throw error;
    return { data, waiting: undefined, waitingError: errorText(error), ...said };
  }
}

/** The card for credentials of providers the config no longer has: not a provider id. */
const ORPHANED = "(orphaned)";

/** Your credentials for providers the config no longer has: no longer used, to remove. */
function Orphaned({
  data,
  orphaned,
  said,
}: {
  data: Contributors;
  orphaned: readonly OrphanedCredential[];
  said: AfterChange | undefined;
}): ReactNode {
  const { busy, send } = useSendChange(ORPHANED);
  return (
    <Card
      title="Credentials for providers no longer configured"
      description="LGTMoose no longer uses these: their providers aren't in the deployment's config. Remove them unless the provider is coming back."
    >
      <CardStatus said={said} />
      <ul className="credential-list">
        {orphaned.map((credential) => {
          const { providerId, account, label, auth, storedAt } = credential;
          const alone = orphaned.filter((one) => one.providerId === providerId).length === 1;
          const name = label === undefined ? providerId : `${providerId}, ${label}`;
          const kind = auth === undefined ? "" : ` (${authLabel(auth)})`;
          const stored = storedAt === undefined ? "" : `, stored ${when(storedAt)}`;
          return (
            <li key={`${providerId}:${account}`}>
              <span>{`${name}${kind}${stored}`}</span>
              <Button
                size="sm"
                variant="danger"
                disabled={busy}
                onClick={() =>
                  removeAccount(
                    send,
                    data.recoveryDays,
                    { ...credential, harness: "unknown" },
                    alone,
                  )
                }
              >
                Remove
              </Button>
            </li>
          );
        })}
      </ul>
    </Card>
  );
}

/** A credential's provider in the table: its kind, and how many accounts the person has. */
function providerCell({ providerId, auth, accounts }: CredentialStatus): string {
  const kind = auth === undefined ? providerId : `${providerId} (${authLabel(auth)})`;
  return accounts === undefined ? kind : `${kind}, ${accounts} accounts`;
}

/** Who opened reviewed pull requests, their credentials' status, and your own credentials. */
export function ContributorsPage({
  data,
  waiting,
  waitingError,
  said,
}: ContributorsData): ReactNode {
  const page = usePage();
  const providers = data.providers ?? [];
  const orphaned = data.canChange ? (data.orphaned ?? []) : [];
  // The last credential for a provider no longer configured was removed, and its card with it.
  const homeless =
    said !== undefined &&
    !(said.card === ORPHANED
      ? orphaned.length > 0
      : providers.some(({ providerId }) => providerId === said.card));
  useEffect(() => {
    if (homeless) page.notify(said.text);
  }, [homeless, page, said]);
  const saidIn = (card: string) => (said?.card === card ? said : undefined);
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
              providerCell(credential),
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
          <OwnCredential
            key={provider.providerId}
            data={data}
            provider={provider}
            said={saidIn(provider.providerId)}
          />
        ))}
        {orphaned.length === 0 ? undefined : (
          <Orphaned data={data} orphaned={orphaned} said={saidIn(ORPHANED)} />
        )}
      </div>
      {/* Owners: PRs turned away for their author's credentials (the access gate). */}
      <WaitingSection data={waiting} loadError={waitingError} />
    </>
  );
}
