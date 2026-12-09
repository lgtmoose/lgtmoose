import { useState, type ReactNode } from "react";
import { api } from "../api.js";
import { A, Table } from "../components.js";
import { count, learningRefusal, money, reviewCommentUrl, when } from "../format.js";
import type { Bootstrap, BootstrapItem, BootstrapSource } from "../types.js";
import { appliesTo, kindOf, LearningActions, LearningText, PostButton } from "./learnings.js";

export interface BootstrapData {
  enabled: boolean;
  bootstraps: Bootstrap[];
  items: BootstrapItem[];
  writeRepos?: string[];
  defaults?: { maxPrs: number };
  /** Why none can start in this deployment (only personal providers). */
  refusal?: string;
}

export function loadBootstrap(): Promise<BootstrapData> {
  return api<BootstrapData>("/api/bootstraps");
}

/** Any 2xx starts or settles one; 409 means one is already waiting or running. */
const started = (code: number) => code >= 200 && code < 300;
function startRefusal(code: number, error: string | undefined): string {
  return code === 409
    ? "One is already waiting or running for this repository."
    : learningRefusal(code, error);
}

/** A bootstrap action's button: it loads the page again, or says why not in `say`. */
function ActionButton({
  label,
  path,
  say,
}: {
  label: string;
  path: string;
  say: (message: string) => void;
}): ReactNode {
  return (
    <PostButton label={label} path={path} say={say} refusal={startRefusal} succeeded={started} />
  );
}

/** Where a proposed learning came from: links to the review comments, or the file it read. */
function Sources({
  repo,
  sources,
}: {
  repo: string;
  sources: readonly BootstrapSource[];
}): ReactNode {
  return (
    <span>
      {sources.flatMap((source, index) => {
        const separator = index === 0 ? [] : [", "];
        if ("file" in source) return [...separator, <code key={index}>{source.file}</code>];
        const url = reviewCommentUrl(repo, source.pr, source.commentId, source.path !== undefined);
        return [
          ...separator,
          url === undefined ? (
            `#${source.pr}`
          ) : (
            <A key={index} href={url} rel="noopener noreferrer">{`#${source.pr}`}</A>
          ),
        ];
      })}
    </span>
  );
}

/** One bootstrap's proposed learnings, to approve or reject one by one or all at once. */
function Proposed({
  id,
  repo,
  items,
}: {
  id: string;
  repo: string;
  items: BootstrapItem[];
}): ReactNode {
  const [message, setMessage] = useState("");
  return (
    <section>
      <p>
        <strong>{`${repo}: ${items.length} proposed`}</strong>{" "}
        <ActionButton
          label="Approve all"
          path={`/api/bootstraps/${encodeURIComponent(id)}/approve`}
          say={setMessage}
        />{" "}
        <ActionButton
          label="Reject all"
          path={`/api/bootstraps/${encodeURIComponent(id)}/reject`}
          say={setMessage}
        />{" "}
        <span role="status" className="muted">
          {message}
        </span>
      </p>
      <Table
        headings={["Learning", "Applies to", "Kind", "From", ""]}
        rows={items.map((item) => [
          <LearningText learning={item.learning} />,
          appliesTo(item.learning),
          kindOf(item.learning),
          <Sources repo={repo} sources={item.sources} />,
          <LearningActions learning={item.learning} approve />,
        ])}
      />
    </section>
  );
}

/**
 * Learning from review history (NIC-1080): start a bootstrap for a repository you can write to,
 * follow the bootstraps, and approve or reject what they proposed, one by one or all at once.
 */
export function BootstrapPage({ data }: { data: BootstrapData }): ReactNode {
  const [status, setStatus] = useState("");
  if (!data.enabled) {
    return (
      <>
        <h1>Learn from history</h1>
        <p className="muted">Not available in this deployment.</p>
      </>
    );
  }
  const byBootstrap = new Map<string, BootstrapItem[]>();
  for (const item of data.items) {
    byBootstrap.set(item.bootstrapId, [...(byBootstrap.get(item.bootstrapId) ?? []), item]);
  }
  const repoOf = new Map(data.bootstraps.map((bootstrap) => [bootstrap.id, bootstrap.repo]));
  const writeRepos = data.writeRepos ?? [];
  // Where to start one: nowhere in a deployment that can't run them, else your writable repos.
  let starts: ReactNode;
  if (data.refusal !== undefined) starts = <p className="muted">{data.refusal}</p>;
  else if (writeRepos.length === 0)
    starts = <p className="muted">You need write access to a repository to start one.</p>;
  else
    starts = (
      <Table
        headings={["Repository", ""]}
        rows={writeRepos.map((repo) => [
          repo,
          <span>
            <ActionButton
              label="Learn from history"
              path={`/api/bootstraps?repo=${encodeURIComponent(repo)}`}
              say={setStatus}
            />{" "}
            <ActionButton
              label="Read older PRs"
              path={`/api/bootstraps?repo=${encodeURIComponent(repo)}&resume=1`}
              say={setStatus}
            />
          </span>,
        ])}
      />
    );
  return (
    <>
      <h1>Learn from history</h1>
      <p className="muted">
        {`Reads the review comments of a repository's last ${data.defaults?.maxPrs ?? 200} merged pull requests, by people with write access, and proposes the team's rules as learnings. Nothing is used until someone with write access approves it. It spends model time, up to the deployment's cap.`}
      </p>
      <p role="status" className="muted">
        {status}
      </p>
      {starts}
      <h2>Bootstraps</h2>
      {data.bootstraps.length === 0 ? (
        <p className="muted">None yet. The reconciler starts one within its interval.</p>
      ) : (
        <Table
          headings={["Asked", "Repository", "By", "Status", "PRs", "Comments", "Proposed", "Cost"]}
          rows={data.bootstraps.map((bootstrap) => [
            when(bootstrap.createdAt),
            bootstrap.repo,
            bootstrap.requestedBy,
            bootstrap.error === undefined ? (
              `${bootstrap.status}${bootstrap.capped ? " (cost cap reached)" : ""}`
            ) : (
              <span>
                {`${bootstrap.status}: `}
                <span className="muted">{bootstrap.error}</span>
              </span>
            ),
            count(bootstrap.prsRead),
            count(bootstrap.commentsRead),
            count(bootstrap.proposed),
            money(bootstrap.costUsd),
          ])}
        />
      )}
      <h2>Waiting for approval</h2>
      {byBootstrap.size === 0 ? (
        <p className="muted">Nothing waiting.</p>
      ) : (
        <div>
          {[...byBootstrap.entries()].map(([id, items]) => (
            <Proposed
              key={id}
              id={id}
              repo={repoOf.get(id) ?? items[0]?.learning.repo ?? ""}
              items={items}
            />
          ))}
        </div>
      )}
    </>
  );
}
