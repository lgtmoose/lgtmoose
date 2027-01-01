/**
 * What a pull request's page says around its findings: what the last run decided and at which
 * commit, what's holding approval, what to do next, and the latest runs. It says what LGTMoose
 * decided about a commit, never whether the pull request can be merged: GitHub knows that.
 */
import {
  countsNote,
  decisionCounts,
  decisionMeaning,
  runStatusLabel,
  type RunDecision,
} from "@lgtmoose/core/agent-markdown";
import { Fragment, type ReactNode } from "react";
import { SignedOut, errorText } from "../api.js";
import { RouteLink } from "../components.js";
import type { Finding, Run } from "../types.js";
import { Section } from "../ui/section.js";
import { Ago, useFreshDates } from "./list.js";
import { DecisionBadge, outcomeTone, RunStatusBadge } from "./review-badges.js";
import { leavesReview, loadRuns } from "./runs.js";

/** A pull request's runs, newest first, or why they couldn't load: its findings show anyway. */
export type PullRequestRuns = { runs: Run[] } | { failed: string };

export async function loadPullRequestRuns(repo: string, pr: number): Promise<PullRequestRuns> {
  try {
    return await loadRuns(repo, pr);
  } catch (error) {
    if (error instanceof SignedOut) throw error;
    return { failed: errorText(error) };
  }
}

const shortSha = (sha: string): string => sha.slice(0, 7);

/** What it decided, as it was posted: "Would approve" when no approval was. */
function decidedWords({ decision, shadow, holds }: RunDecision): string {
  if (decision === "approve") {
    if (shadow || holds?.includes("approve_disabled") === true) return "Would approve";
    // An older run may have posted a comment, and holds the API can't read are left out.
    return holds === undefined ? "Decided to approve" : "Approved";
  }
  if (decision === "request_changes") return shadow ? "Would request changes" : "Changes requested";
  return shadow ? "Would comment" : "Commented";
}

/** Text with its `code` between backticks shown as code. */
function Prose({ text }: { text: string }): ReactNode {
  return text
    .split("`")
    .map((part, index) => (
      <Fragment key={index}>{index % 2 === 1 ? <code>{part}</code> : part}</Fragment>
    ));
}

/** What a merged or closed pull request's page says, and the text copied from it for an agent. */
export const CLOSED =
  "This pull request is merged or closed, so LGTMoose won't review it unless it's reopened.";

/** A run since the decision that may change it, or that ended without deciding anything. */
function Newer({
  decision,
  runs,
}: {
  decision: RunDecision | undefined;
  runs: readonly Run[];
}): ReactNode {
  const decided = runs.findIndex((run) => run.id === decision?.runId);
  const since = decided === -1 ? runs : runs.slice(0, decided);
  const active = since.find((run) => run.status === "running" || run.status === "queued");
  const run = active ?? since.find((one) => !leavesReview(one)) ?? since[0];
  if (run === undefined) return decision === undefined ? <p>No run has started yet.</p> : undefined;
  if (active === undefined && run.status !== "failed" && run.status !== "turned_away") {
    return undefined;
  }
  return (
    <p>
      {decision === undefined ? "A run on " : "A newer run on "}
      <code>{shortSha(run.headSha)}</code>
      {active === undefined
        ? ` ${run.status === "failed" ? "failed" : `was ${runStatusLabel(run)}`}, `
        : ` is ${run.status}, so this may change. It was queued `}
      <Ago iso={run.createdAt} />.
    </p>
  );
}

/** The top of a pull request's page: what was decided, what holds it, and what to do next. */
export function PullRequestStatus({
  decision,
  closed = false,
  findings,
  runs,
  children,
}: {
  /** Null when no run has decided yet; undefined when the API couldn't read what one did. */
  decision: RunDecision | null | undefined;
  /** It's known to be merged or closed; which one isn't. */
  closed?: boolean;
  /** As the page shows them, with the answers given on it. */
  findings: readonly Finding[];
  runs: PullRequestRuns;
  children: ReactNode;
}): ReactNode {
  useFreshDates();
  const counts = decision ? decisionCounts(decision) : undefined;
  const note = decision ? countsNote(decision, findings) : undefined;
  const unknown =
    decision === undefined
      ? "What the latest review decided isn't known here: see the review on GitHub."
      : "No review has decided anything yet.";
  return (
    <section
      className={`pr-status pr-status--${decision ? outcomeTone(decision.decision) : "neutral"}`}
      aria-label="Status"
    >
      {decision ? (
        <>
          <h2 className="pr-status__title">
            {`${decidedWords(decision)} at `}
            <code>{shortSha(decision.headSha)}</code>
            {decision.finishedAt === undefined ? undefined : (
              <>
                , <Ago iso={decision.finishedAt} />
              </>
            )}
          </h2>
          {counts === undefined ? undefined : <p className="pr-status__counts">{counts}</p>}
          {decision.shadow ? <p>Shadow mode: nothing was posted to GitHub.</p> : undefined}
          {note === undefined ? undefined : <p className="muted">{note}</p>}
        </>
      ) : (
        <h2 className="pr-status__title">{unknown}</h2>
      )}
      {closed ? <p>{CLOSED}</p> : undefined}
      {"failed" in runs ? (
        <p>{`The runs couldn't load, so there may be a newer one. ${runs.failed}`}</p>
      ) : (
        // Without a decision to compare them with, which runs are newer isn't known.
        decision !== undefined && <Newer decision={decision ?? undefined} runs={runs.runs} />
      )}
      {decision ? (
        <>
          <h3 className="pr-status__next">{closed ? "What was left to do" : "What to do next"}</h3>
          <ul>
            {decisionMeaning(decision, findings).map((line) => (
              <li key={line}>
                <Prose text={line} />
              </li>
            ))}
          </ul>
        </>
      ) : undefined}
      {children}
    </section>
  );
}

/** The latest few runs of a pull request, a repository or all of them, and the way to the rest. */
export function LatestRuns({
  repo,
  pr,
  runs,
  count = 3,
}: {
  repo: string | undefined;
  pr?: number;
  runs: PullRequestRuns;
  count?: number;
}): ReactNode {
  if ("failed" in runs || runs.runs.length === 0) return undefined;
  return (
    <Section
      title="Latest runs"
      actions={<RouteLink route={{ page: "runs", repo, pr }}>All runs</RouteLink>}
    >
      <ul className="latest-runs">
        {runs.runs.slice(0, count).map((run) => (
          <li key={run.id}>
            <span>
              {pr === undefined ? (
                <>
                  <RouteLink route={{ page: "runs", repo: repo ?? run.repo, pr: run.number }}>
                    {`${repo === undefined ? run.repo : ""}#${run.number}`}
                  </RouteLink>
                  {" · "}
                </>
              ) : undefined}
              <code>{shortSha(run.headSha)}</code> · {run.kind}{" "}
              <span className="latest-runs__when">
                · <Ago iso={run.startedAt ?? run.createdAt} />
              </span>
            </span>
            {run.decision === undefined ? (
              <RunStatusBadge run={run} />
            ) : (
              <DecisionBadge decision={run.decision} shadow={run.shadow === true} />
            )}
          </li>
        ))}
      </ul>
    </Section>
  );
}
