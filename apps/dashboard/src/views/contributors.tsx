import { Fragment, useEffect, type ReactNode } from "react";
import { SignedOut, api, errorText } from "../api.js";
import { RouteLink } from "../components.js";
import { authLabel, count, when } from "../format.js";
import { usePage } from "../page.js";
import type { Contributors, OrphanedCredential, Waiting } from "../types.js";
import { Button, Card, EmptyState, PageHeader } from "../ui/kit.js";
import { othersPulls, ownPulls } from "./credential-status.js";
import { OwnCredential, removeAccount } from "./own-accounts.js";
import { CardStatus, takeAfterChange, useSendChange, type AfterChange } from "./own-credential.js";
import { Team } from "./team.js";
import { PullLink } from "./waiting.js";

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

/** An owner's line about their own pull requests that wait: the API sends only owners any. */
function YoursWait({ data, waiting }: ContributorsData): ReactNode {
  const pulls = ownPulls(data, waiting);
  if (pulls.length === 0) return undefined;
  return (
    <p>
      {pulls.length === 1 ? "Your pull request " : "Your pull requests "}
      {pulls.map((pull, index) => (
        <Fragment key={`${pull.repo}#${pull.number}`}>
          {index === 0 ? "" : ", "}
          <PullLink repo={pull.repo} number={pull.number} />
        </Fragment>
      ))}
      {pulls.length === 1 ? " waits" : " wait"} until you store credentials.
    </p>
  );
}

/** An owner's line about pull requests that wait on someone else's credentials. */
function OthersWait({ data, waiting, waitingError }: ContributorsData): ReactNode {
  const pulls = othersPulls(data, waiting).length;
  if (pulls === 0 && waitingError === undefined) return undefined;
  const wait =
    pulls === 1
      ? "1 pull request waits until its author stores credentials."
      : `${count(pulls)} pull requests wait until their authors store credentials.`;
  return (
    <p>
      {waitingError === undefined
        ? wait
        : "Couldn't check whether pull requests wait on credentials."}{" "}
      <RouteLink route={{ page: "contributors", view: "team" }}>
        {waitingError === undefined ? "See who to ask" : "See why"}
      </RouteLink>
    </p>
  );
}

/** Your own credentials, or everyone else's status for an owner who asked for `view`. */
export function ContributorsPage({
  view,
  ...props
}: ContributorsData & { view?: "team" | undefined }): ReactNode {
  const { data, said } = props;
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
        <PageHeader title="Your credentials" />
        <EmptyState title="Not set up">
          People's own credentials aren't set up in this deployment.
        </EmptyState>
      </>
    );
  }
  const owner = data.scope === "owner";
  if (owner && view === "team") return <Team {...props} />;
  const you = data.rows.find((row) => row.you);
  return (
    <>
      <PageHeader
        title="Your credentials"
        description={`For reviews of your own pull requests, per personal provider. ${
          owner
            ? "Everyone else's status is under Team."
            : "Owners of your organization see everyone's status, never a credential."
        } A token from claude setup-token lasts ${data.lifetimeDays} days; it's flagged from day ${data.warningDays}. API keys and access tokens show no expiry.`}
      />
      <YoursWait {...props} />
      {owner ? <OthersWait {...props} /> : undefined}
      <div className="credentials">
        {providers.map((provider) => (
          <OwnCredential
            key={provider.providerId}
            data={data}
            you={you}
            provider={provider}
            said={saidIn(provider.providerId)}
          />
        ))}
        {orphaned.length === 0 ? undefined : (
          <Orphaned data={data} orphaned={orphaned} said={saidIn(ORPHANED)} />
        )}
      </div>
    </>
  );
}
