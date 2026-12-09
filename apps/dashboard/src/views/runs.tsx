import { decisionCounts, outcomeLabel, runStatusLabel } from "@lgtmoose/core/agent-markdown";
import type { ReactNode } from "react";
import { api } from "../api.js";
import { PrLink, RouteLink, Table } from "../components.js";
import { duration, findingsQuery, money, runProvidersLabel, when } from "../format.js";
import type { Run } from "../types.js";

export function loadRuns(
  repo: string | undefined,
  pr: number | undefined,
): Promise<{ runs: Run[] }> {
  return api<{ runs: Run[] }>(`/api/runs${findingsQuery(repo, pr)}`);
}

/** A run's decision for its row (NIC-1145): "Comment (shadow)" and its counts, or "—". */
function decisionCell(run: Run): ReactNode {
  if (run.decision === undefined) return "—";
  const counts = decisionCounts(run);
  return (
    <div>
      <span>{outcomeLabel(run.decision, run.shadow === true)}</span>
      {counts === undefined ? undefined : <div className="muted">{counts}</div>}
    </div>
  );
}

/** Review runs: everywhere, in one repository, or on one pull request. */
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
  return (
    <>
      <h1>{heading}</h1>
      {onePr ? (
        <p>
          <RouteLink route={{ page: "findings", repo, pr }}>Findings on this PR</RouteLink>{" "}
          <RouteLink route={{ page: "runs", repo }}>{`All of ${repo}`}</RouteLink>
        </p>
      ) : undefined}
      {runs.length === 0 ? (
        <p className="muted">No review runs yet.</p>
      ) : (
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
            when(run.startedAt ?? run.createdAt),
            onePr ? (
              <PrLink repo={run.repo} number={run.number} />
            ) : (
              <span>
                <PrLink repo={run.repo} number={run.number} />{" "}
                <RouteLink route={{ page: "runs", repo: run.repo, pr: run.number }}>
                  Just this PR
                </RouteLink>
              </span>
            ),
            run.kind,
            // A turned-away run says why: "turned away: waiting for CI" (NIC-1221).
            runStatusLabel(run),
            decisionCell(run),
            run.filesTotal === undefined
              ? String(run.filesDone)
              : `${run.filesDone}/${run.filesTotal}`,
            duration(run.startedAt, run.finishedAt),
            money(run.costUsd),
            runProvidersLabel(run),
          ])}
        />
      )}
    </>
  );
}
