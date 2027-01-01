import type { ReactNode } from "react";
import { api } from "../api.js";
import { RouteLink, Table } from "../components.js";
import { when } from "../format.js";
import type { RepoSummary } from "../types.js";
import { EmptyState, PageHeader } from "../ui/kit.js";

export function loadRepos(): Promise<{ repos: RepoSummary[] }> {
  return api<{ repos: RepoSummary[] }>("/api/repos");
}

/** The repositories the signed-in person can see, with their open findings. */
export function Repos({ repos }: { repos: RepoSummary[] }): ReactNode {
  return (
    <>
      <PageHeader title="Repositories" />
      {repos.length === 0 ? (
        <EmptyState title="No repositories yet">
          No reviews yet in the repositories you can see.
        </EmptyState>
      ) : (
        <Table
          headings={["Repository", "Open findings", "Blocking", "Last review", ""]}
          rows={repos.map((repo) => [
            <strong>
              <RouteLink route={{ page: "repos", repo: repo.repo }}>{repo.repo}</RouteLink>
            </strong>,
            <span className="num">{String(repo.openFindings)}</span>,
            <span className={repo.blocking > 0 ? "sev-blocking" : "muted"}>
              {String(repo.blocking)}
            </span>,
            when(repo.lastRunAt),
            <span className="row-links">
              <RouteLink route={{ page: "findings", repo: repo.repo }}>Findings</RouteLink>
              <RouteLink route={{ page: "runs", repo: repo.repo }}>Runs</RouteLink>
            </span>,
          ])}
        />
      )}
    </>
  );
}
