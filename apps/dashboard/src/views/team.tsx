import type { ReactNode } from "react";
import { authLabel, NOT_HERE, payerLabel, runsOnLabel, when } from "../format.js";
import type { ContributorRow, CredentialStatus } from "../types.js";
import { Badge, PageHeader } from "../ui/kit.js";
import { Section } from "../ui/section.js";
import {
  expiryText,
  lastUseText,
  needAttention,
  othersPulls,
  problemOf,
} from "./credential-status.js";
import type { ContributorsData } from "./contributors.js";
import { List, type Column } from "./list.js";
import { WaitingSection } from "./waiting.js";

/** The Team tab of Contributors, for owners: who has to store credentials, and everyone's status. */

/** One person's status for one provider. */
interface Row {
  id: string;
  person: ContributorRow;
  credential: CredentialStatus;
  attention: boolean;
}

/** A credential's provider in the table: its kind, and how many accounts the person has. */
function providerCell({ providerId, auth, accounts }: CredentialStatus): string {
  const kind = auth === undefined ? providerId : `${providerId} (${authLabel(auth)})`;
  return accounts === undefined ? kind : `${kind}, ${accounts} accounts`;
}

const runsOn = ({ person, credential }: Row): string => runsOnLabel({ ...person, ...credential });

const COLUMNS: readonly Column<Row>[] = [
  {
    key: "person",
    heading: "Person",
    cell: ({ person }) => person.login,
    sortBy: ({ person }) => person.login,
  },
  {
    key: "provider",
    heading: "Provider",
    cell: ({ credential }) => providerCell(credential),
    sortBy: ({ credential }) => providerCell(credential),
  },
  {
    key: "payer",
    heading: "Paid by",
    cell: ({ credential: { payer } }) =>
      payer === undefined ? "—" : <Badge>{payerLabel(payer)}</Badge>,
  },
  { key: "runs-on", heading: "Reviews run on", cell: runsOn, sortBy: runsOn },
  {
    key: "stored",
    heading: "Stored",
    cell: ({ credential }) =>
      credential.token === "unavailable" ? NOT_HERE : when(credential.storedAt),
    sortBy: ({ credential }) => credential.storedAt,
    descending: true,
  },
  {
    key: "expires",
    heading: "Expires",
    cell: ({ credential }) =>
      credential.token === "unavailable" ? NOT_HERE : expiryText(credential),
    sortBy: ({ credential }) => credential.expiresAt,
  },
  {
    key: "last-used",
    heading: "Last used",
    cell: ({ credential }) => when(credential.lastUsedAt),
    sortBy: ({ credential }) => credential.lastUsedAt,
    descending: true,
  },
  { key: "last-use", heading: "Last use", cell: ({ credential }) => lastUseText(credential) },
];

const FILTERS = [
  {
    key: "status",
    label: "Status",
    all: "Everyone",
    options: [{ value: "attention", label: "Needs attention" }],
    matches: ({ attention }: Row) => attention,
  },
];

const SEARCH = { label: "Search people", text: ({ person }: Row) => person.login };

/** Those who need attention first, then by name. */
function rowsOf({ data, waiting }: ContributorsData): Row[] {
  const needed = needAttention(data, waiting);
  return data.rows
    .filter(({ you }) => !you)
    .flatMap((person) => {
      const waits = !person.credentials.some((one) => problemOf(one) !== undefined);
      return person.credentials.map((credential) => ({
        id: `${person.userId ?? person.login} ${credential.providerId}`,
        person,
        credential,
        // Every provider of someone whose pull request waits; else the ones with a problem.
        attention:
          needed.has(person.login.toLowerCase()) && (waits || problemOf(credential) !== undefined),
      }));
    })
    .sort(
      (a, b) =>
        Number(b.attention) - Number(a.attention) || a.person.login.localeCompare(b.person.login),
    );
}

export function Team(props: ContributorsData): ReactNode {
  const { data, waiting, waitingError } = props;
  return (
    <>
      <PageHeader
        title="Team"
        description={`Everyone else who opened a pull request LGTMoose reviewed in ${data.ownerOrgs.join(", ")}'s repositories. As an owner you see each person's status, never a credential, and only they can store new ones. A token from claude setup-token lasts ${data.lifetimeDays} days; it's flagged from day ${data.warningDays}. API keys and access tokens show no expiry.`}
      />
      {/* PRs turned away for their author's credentials (the access gate); the first tab has yours. */}
      <WaitingSection
        data={waiting && { ...waiting, pulls: othersPulls(data, waiting) }}
        loadError={waitingError}
      />
      <Section
        title="Everyone else's credentials"
        description="A row per person and personal provider."
      >
        <List
          noun="row"
          rows={rowsOf(props)}
          filters={FILTERS}
          search={SEARCH}
          columns={COLUMNS}
          givenOrder="Needs attention first"
          empty="No one else's pull requests have been reviewed yet."
        />
      </Section>
    </>
  );
}
