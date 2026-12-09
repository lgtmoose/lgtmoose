import type { ReactNode } from "react";
import { api } from "../api.js";
import { RouteLink, Table } from "../components.js";
import { when } from "../format.js";
import type { RepoSummary } from "../types.js";

export function loadRepos(): Promise<{ repos: RepoSummary[] }> {
  return api<{ repos: RepoSummary[] }>("/api/repos");
}

/** The repositories the signed-in person can see, with their open findings. */
export function Repos({ repos }: { repos: RepoSummary[] }): ReactNode {
  return (
    <>
      <h1>Repositories</h1>
      {repos.length === 0 ? (
        <p className="muted">No reviews yet in the repositories you can see.</p>
      ) : (
        <Table
          headings={["Repository", "Open findings", "Blocking", "Last review", ""]}
          rows={repos.map((repo) => [
            repo.repo,
            <span className="num">{String(repo.openFindings)}</span>,
            <span className={repo.blocking > 0 ? "sev-blocking" : ""}>
              {String(repo.blocking)}
            </span>,
            when(repo.lastRunAt),
            <span>
              <RouteLink route={{ page: "findings", repo: repo.repo }}>Findings</RouteLink>
              {" · "}
              <RouteLink route={{ page: "runs", repo: repo.repo }}>Runs</RouteLink>
            </span>,
          ])}
        />
      )}
    </>
  );
}
