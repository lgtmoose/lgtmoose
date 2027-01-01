import { DASHBOARD_LIST_LIMITS } from "@lgtmoose/config/browser";
import { decisionCounts, outcomeLabel } from "@lgtmoose/core/agent-markdown";
import type { ReactNode } from "react";
import { api } from "../api.js";
import { PrLink, RouteLink } from "../components.js";
import { duration, findingsQuery, money, routeTitle, runProvidersLabel, when } from "../format.js";
import type { PullRequestState, Run } from "../types.js";
import { Card, PageHeader } from "../ui/kit.js";
import { Ago, List, type Column, type Filter } from "./list.js";
import { DecisionBadge, RunStatusBadge } from "./review-badges.js";

export interface RunsReply {
  runs: Run[];
  /** Absent from an older API, or when it couldn't be read. */
  pullRequests?: PullRequestState[];
}

export function loadRuns(repo: string | undefined, pr: number | undefined): Promise<RunsReply> {
  return api<RunsReply>(`/api/runs${findingsQuery(repo, pr)}`);
}

/** Why a run was turned away when a review is still owed; the other reasons leave nothing to do. */
const WAITING: readonly (string | undefined)[] = [
  "trigger",
  "checks",
  "spend_cap",
  "size_limit",
  "credentials_required",
];

export const unfinished = (run: Run): boolean =>
  ["queued", "running", "failed"].includes(run.status) ||
  (run.status === "turned_away" && WAITING.includes(run.turnedAway));

/**
 * Whether a run says nothing of where the pull request's review stands, so the one before it does:
 * turned away with nothing owed, or superseded. A run that only answers someone ends superseded;
 * one a push stopped has that push's run after it.
 */
export const leavesReview = (run: Run): boolean =>
  run.status === "superseded" || (run.status === "turned_away" && !unfinished(run));

/** A run's decision (NIC-1145): "Comment (shadow)" as a badge and its counts, or "—". */
function Decision({ run }: { run: Run }): ReactNode {
  if (run.decision === undefined) return "—";
  const counts = decisionCounts(run);
  return (
    <div className="run-decision">
      <DecisionBadge decision={run.decision} shadow={run.shadow === true} />
      {counts === undefined ? undefined : <div className="muted">{counts}</div>}
    </div>
  );
}

function files(run: Run): string {
  return run.filesTotal === undefined
    ? String(run.filesDone)
    : `${run.filesDone}/${run.filesTotal}`;
}

/** One run on its pull request's page, as a card: the same facts as a row of the list. */
function RunCard({ run }: { run: Run }): ReactNode {
  const facts: [string, ReactNode][] = [
    ["Pull request", <PrLink repo={run.repo} number={run.number} />],
    ["Decision", <Decision run={run} />],
    ["Files", files(run)],
    ["Took", duration(run.startedAt, run.finishedAt)],
    ["Cost", money(run.costUsd)],
    ["Providers", runProvidersLabel(run)],
  ];
  return (
    <Card>
      <header className="run-card__header">
        <div>
          <h2 className="card__title">{when(run.startedAt ?? run.createdAt)}</h2>
          <p className="run-card__kind muted">{run.kind}</p>
        </div>
        {/* A turned-away run says why: "turned away: waiting for CI" (NIC-1221). */}
        <RunStatusBadge run={run} />
      </header>
      <dl className="facts">
        {facts.map(([term, value]) => (
          <div key={term} className="facts__item">
            <dt>{term}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>
    </Card>
  );
}

const DECISIONS = ["request_changes", "approve", "comment"] as const;

const FILTERS: readonly Filter<Run>[] = [
  {
    key: "outcome",
    label: "Outcome",
    all: "All outcomes",
    options: [
      ...DECISIONS.map((value) => ({ value, label: outcomeLabel(value, false) })),
      { value: "running", label: "Queued or running" },
      { value: "failed", label: "Failed" },
      { value: "turned_away", label: "Turned away" },
      { value: "covered", label: "Covered" },
      { value: "superseded", label: "Superseded" },
    ],
    matches: (run, value) =>
      run.decision === value ||
      run.status === value ||
      (value === "running" && run.status === "queued"),
  },
  {
    key: "kind",
    label: "Kind",
    all: "All kinds",
    options: ["first", "incremental", "full", "comments"].map((value) => ({ value, label: value })),
    matches: (run, value) => run.kind === value,
  },
];

const started = (run: Run) => run.startedAt ?? run.createdAt;

const COLUMNS: readonly Column<Run>[] = [
  {
    key: "started",
    heading: "Started",
    sortBy: started,
    descending: true,
    cell: (run) => <Ago iso={started(run)} />,
  },
  {
    key: "pr",
    heading: "Pull request",
    sortBy: (run) => `${run.repo}#${run.number}`,
    cell: (run) => (
      <span className="pr-cell">
        <PrLink repo={run.repo} number={run.number} />
        <RouteLink route={{ page: "runs", repo: run.repo, pr: run.number }}>Just this PR</RouteLink>
      </span>
    ),
  },
  { key: "kind", heading: "Kind", cell: (run) => run.kind },
  // A turned-away run says why: "turned away: waiting for CI" (NIC-1221).
  { key: "status", heading: "Status", cell: (run) => <RunStatusBadge run={run} /> },
  {
    key: "decision",
    heading: "Decision",
    cell: (run) => (run.decision === undefined ? "—" : <Decision run={run} />),
  },
  {
    key: "files",
    heading: "Files",
    cell: (run) => (
      <>
        {files(run)}
        {/* Only on a card, which has no heading to say it. */}
        <span className="list__unit">
          {(run.filesTotal ?? run.filesDone) === 1 ? " file" : " files"}
        </span>
      </>
    ),
  },
  {
    key: "took",
    heading: "Took",
    descending: true,
    sortBy: ({ startedAt, finishedAt }) =>
      startedAt === undefined || finishedAt === undefined
        ? undefined
        : Date.parse(finishedAt) - Date.parse(startedAt),
    cell: (run) => duration(run.startedAt, run.finishedAt),
  },
  {
    key: "cost",
    heading: "Cost",
    descending: true,
    sortBy: (run) => run.costUsd,
    cell: (run) => money(run.costUsd),
  },
  { key: "providers", heading: "Providers", cell: runProvidersLabel },
];

/** Review runs: everywhere, in one repository, or on one pull request, as cards. */
export function Runs({
  repo,
  pr,
  runs,
}: {
  repo: string | undefined;
  pr: number | undefined;
  runs: Run[];
}): ReactNode {
  const onePr = repo !== undefined && pr !== undefined;
  return (
    <>
      <PageHeader title={routeTitle({ page: "runs", repo, pr }) ?? ""} />
      <List
        noun="review run"
        rows={runs}
        limit={onePr ? DASHBOARD_LIST_LIMITS.prRuns : DASHBOARD_LIST_LIMITS.runs}
        kept="latest"
        byRepo
        repo={repo}
        filters={FILTERS}
        columns={COLUMNS}
        defaultSort="-started"
        card={onePr ? (run) => <RunCard run={run} /> : undefined}
        empty="No review runs yet."
      />
    </>
  );
}
