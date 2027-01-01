/**
 * One repository's page: how many findings are open and what it has spent, then its pull requests
 * that need someone, and its latest runs. Everything is from the lists the other pages read, so
 * it can't say more than they do, and it stops where they stop.
 */
import { DASHBOARD_LIST_LIMITS } from "@lgtmoose/config/browser";
import { isOwnFinding } from "@lgtmoose/core/agent-markdown";
import type { ReactNode } from "react";
import { SignedOut } from "../api.js";
import { LocalLink, RouteLink } from "../components.js";
import { count, money, percent, routePath } from "../format.js";
import type { Finding, Run, Spend } from "../types.js";
import { Badge, PageHeader } from "../ui/kit.js";
import { Meter } from "../ui/meter.js";
import { Section } from "../ui/section.js";
import { loadFindings } from "./findings.js";
import { Ago, useFreshDates } from "./list.js";
import { LatestRuns } from "./pull-request.js";
import { RunStatusBadge } from "./review-badges.js";
import { loadRuns } from "./runs.js";
import { loadUsage, shareOf } from "./usage.js";

export interface RepositoryData {
  findings: Finding[];
  runs: Run[];
  /** Undefined when it couldn't load: the rest of the page shows anyway. */
  spend: Spend | undefined;
}

export async function loadRepository(repo: string): Promise<RepositoryData> {
  const [{ findings }, { runs }, spend] = await Promise.all([
    loadFindings(repo, undefined),
    loadRuns(repo, undefined),
    loadUsage().then(
      (usage) => usage.spend,
      (error: unknown) => {
        if (error instanceof SignedOut) throw error;
        return undefined;
      },
    ),
  ]);
  return { findings, runs, spend };
}

/** Why a run was turned away when a review is still owed; the other reasons leave nothing to do. */
const WAITING: readonly (string | undefined)[] = [
  "trigger",
  "checks",
  "spend_cap",
  "size_limit",
  "credentials_required",
];

const unfinished = (run: Run): boolean =>
  ["queued", "running", "failed"].includes(run.status) ||
  (run.status === "turned_away" && WAITING.includes(run.turnedAway));

export interface PullRequest {
  repo: string;
  number: number;
  findings: Finding[];
  /** Its latest run, when that one didn't finish a review. */
  unfinished: Run | undefined;
  /** When something last happened: its latest run, or its newest finding. */
  at: string;
}

/** The pull requests with open findings or an unfinished review: blocking first, then newest. */
export function pullRequestsOf(findings: readonly Finding[], runs: readonly Run[]): PullRequest[] {
  const pulls = new Map<string, PullRequest>();
  const keyOf = (row: { repo: string; number: number }) => `${row.repo}#${row.number}`;
  const pull = (row: { repo: string; number: number }): PullRequest => {
    const { repo, number } = row;
    const none = { repo, number, findings: [], unfinished: undefined, at: "" };
    const known = pulls.get(keyOf(row)) ?? none;
    pulls.set(keyOf(row), known);
    return known;
  };
  for (const finding of findings) {
    const one = pull(finding);
    one.findings.push(finding);
    if ((finding.createdAt ?? "") > one.at) one.at = finding.createdAt ?? "";
  }
  const seen = new Set<string>();
  // Newest first, as the API lists them.
  for (const run of runs) {
    if (seen.has(keyOf(run)) || (run.status === "turned_away" && !unfinished(run))) continue;
    seen.add(keyOf(run));
    if (!unfinished(run) && !pulls.has(keyOf(run))) continue;
    const one = pull(run);
    if (unfinished(run)) one.unfinished = run;
    if (run.createdAt > one.at) one.at = run.createdAt;
  }
  const blocking = (one: PullRequest) => one.findings.filter(isBlocking).length;
  return [...pulls.values()].sort(
    (a, b) => blocking(b) - blocking(a) || b.at.localeCompare(a.at) || b.number - a.number,
  );
}

export const isBlocking = (finding: Finding): boolean => finding.severity === "blocking";

/** "1 should-fix · 2 nits · 1 from other reviewers", without the blocking ones or what's zero. */
function otherCounts(findings: readonly Finding[]): string {
  const own = findings.filter(isOwnFinding);
  const shouldFix = own.filter((finding) => finding.severity === "should_fix").length;
  const nits = own.filter((finding) => finding.severity === "nit").length;
  const others = findings.length - own.length;
  return [
    shouldFix > 0 ? `${shouldFix} should-fix` : "",
    nits > 0 ? `${nits} ${nits === 1 ? "nit" : "nits"}` : "",
    others > 0 ? `${others} from other reviewers` : "",
  ]
    .filter(Boolean)
    .join(" · ");
}

/** How many pull requests the page lists; the tabs have everything. */
const SHOWN = 20;

function PullRequests({ repo, pulls }: { repo: string; pulls: readonly PullRequest[] }): ReactNode {
  return (
    <ul className="latest-runs">
      {pulls.slice(0, SHOWN).map((pull) => {
        const blocking = pull.findings.filter(
          (finding) => isBlocking(finding) && isOwnFinding(finding),
        ).length;
        const rest = otherCounts(pull.findings);
        return (
          <li key={pull.number}>
            <span>
              <RouteLink route={{ page: "findings", repo, pr: pull.number }}>
                {`#${pull.number}`}
              </RouteLink>
              {rest === "" ? undefined : ` · ${rest}`}{" "}
              <span className="latest-runs__when">
                · <Ago iso={pull.at} />
              </span>
            </span>
            <span className="cell-badges">
              {blocking === 0 ? undefined : <Badge tone="danger">{`${blocking} blocking`}</Badge>}
              {pull.unfinished === undefined ? undefined : <RunStatusBadge run={pull.unfinished} />}
            </span>
          </li>
        );
      })}
    </ul>
  );
}

/** An amount spent, against its cap when there is one. */
export function Spent({ usd, cap }: { usd: number; cap: number | undefined }): ReactNode {
  // Nothing spent yet reads as $0.00, not money()'s four places for small amounts.
  const amount = usd === 0 ? "$0.00" : money(usd);
  if (cap === undefined) return amount;
  const share = shareOf(usd, cap);
  return (
    <>
      {amount} <span className="muted">{`of ${money(cap)} (${percent(share)})`}</span>
      <Meter share={share} label={`${percent(share)} of the cap`} />
    </>
  );
}

/** The repository's estimated spend this month. */
function RepositorySpend({ repo, spend }: { repo: string; spend: Spend | undefined }): ReactNode {
  if (spend === undefined) return <span className="muted">Couldn&apos;t load</span>;
  const spent = spend.repos.find((entry) => entry.repo.toLowerCase() === repo.toLowerCase());
  if (spent === undefined) return <span className="muted">Nothing yet</span>;
  return <Spent usd={spent.usd} cap={spend.caps.perRepoMonthlyUsd} />;
}

/** The numbers at the top of a page, each larger than its label. */
export function Numbers({ facts }: { facts: readonly [string, ReactNode][] }): ReactNode {
  return (
    <dl className="facts repo-facts">
      {facts.map(([term, value]) => (
        <div key={term} className="facts__item">
          <dt>{term}</dt>
          <dd>{value}</dd>
        </div>
      ))}
    </dl>
  );
}

/** One repository: what's open, what needs someone, and what ran last. */
export function Repository({
  repo,
  findings,
  runs,
  spend,
}: RepositoryData & { repo: string }): ReactNode {
  useFreshDates();
  const pulls = pullRequestsOf(findings, runs);
  const allFindings = findings.length < DASHBOARD_LIST_LIMITS.findings;
  const allRuns = runs.length < DASHBOARD_LIST_LIMITS.runs;
  const atLeast = (value: number) => `${count(value)}${allFindings ? "" : "+"}`;
  const blocking = findings.filter(isBlocking).length;
  const all = routePath({ page: "findings", repo });
  const facts: [string, ReactNode][] = [
    ["Open findings", <LocalLink href={all}>{atLeast(findings.length)}</LocalLink>],
    [
      "Blocking",
      <LocalLink href={`${all}&severity=blocking`}>
        {/* The most severe come first, so only a list that's all blocking can miss some. */}
        {blocking === findings.length ? atLeast(blocking) : count(blocking)}
      </LocalLink>,
    ],
    ["Last run", <Ago iso={runs[0]?.createdAt} />],
    ["Spent this month", <RepositorySpend repo={repo} spend={spend} />],
  ];
  return (
    <>
      <PageHeader title={repo} />
      <Numbers facts={facts} />
      <Section
        title="Pull requests with open findings or unfinished reviews"
        {...(pulls.length === 0
          ? {}
          : {
              description:
                "This page can't tell which are merged, so merged ones can still be listed.",
            })}
      >
        {pulls.length === 0 ? (
          <p className="muted">None.</p>
        ) : (
          <PullRequests repo={repo} pulls={pulls} />
        )}
        {pulls.length > SHOWN ? (
          <p className="muted">
            {`The first ${SHOWN} of ${pulls.length}, blocking first. The rest are in `}
            <RouteLink route={{ page: "findings", repo }}>Findings</RouteLink>
            {" and "}
            <RouteLink route={{ page: "runs", repo }}>Runs</RouteLink>.
          </p>
        ) : undefined}
        {allFindings && allRuns ? undefined : (
          <p className="muted">
            {`Some may be missing: this reads the ${DASHBOARD_LIST_LIMITS.findings} most severe open findings and the latest ${DASHBOARD_LIST_LIMITS.runs} runs.`}
          </p>
        )}
      </Section>
      <LatestRuns repo={repo} runs={{ runs }} count={5} />
    </>
  );
}
