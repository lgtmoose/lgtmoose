import { decisionCounts } from "@lgtmoose/core/agent-markdown";
import type { ReactNode } from "react";
import { api } from "../api.js";
import { PrLink, RouteLink, Table } from "../components.js";
import { duration, findingsQuery, money, runProvidersLabel, when } from "../format.js";
import type { Run } from "../types.js";
import { Card, EmptyState, PageHeader } from "../ui/kit.js";
import { DecisionBadge, RunStatusBadge } from "./review-badges.js";

export function loadRuns(
  repo: string | undefined,
  pr: number | undefined,
): Promise<{ runs: Run[] }> {
  return api<{ runs: Run[] }>(`/api/runs${findingsQuery(repo, pr)}`);
}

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
  let heading = "Review runs";
  if (onePr) heading = `Review runs on ${repo}#${pr}`;
  else if (repo !== undefined) heading = `Review runs in ${repo}`;
  let list: ReactNode;
  if (runs.length === 0) list = <EmptyState title="No review runs yet." />;
  else if (onePr) {
    list = (
      <div className="run-cards">
        {runs.map((run) => (
          <RunCard key={run.id} run={run} />
        ))}
      </div>
    );
  } else {
    list = (
      <Table
        headings={[
          "Started",
          "Pull request",
          "Kind",
          "Status",
          "Decision",
          "Files",
          "Took",
          "Cost",
          "Providers",
        ]}
        rows={runs.map((run) => [
          <span className="nowrap">{when(run.startedAt ?? run.createdAt)}</span>,
          <span className="pr-cell">
            <PrLink repo={run.repo} number={run.number} />
            <RouteLink route={{ page: "runs", repo: run.repo, pr: run.number }}>
              Just this PR
            </RouteLink>
          </span>,
          run.kind,
          // A turned-away run says why: "turned away: waiting for CI" (NIC-1221).
          <RunStatusBadge run={run} />,
          <Decision run={run} />,
          files(run),
          <span className="nowrap">{duration(run.startedAt, run.finishedAt)}</span>,
          money(run.costUsd),
          runProvidersLabel(run),
        ])}
      />
    );
  }
  return (
    <>
      <PageHeader title={heading}>
        {onePr ? (
          <nav className="page-links" aria-label="Related pages">
            <RouteLink route={{ page: "findings", repo, pr }}>Findings on this PR</RouteLink>
            <RouteLink route={{ page: "runs", repo }}>{`All of ${repo}`}</RouteLink>
          </nav>
        ) : undefined}
      </PageHeader>
      {list}
    </>
  );
}
