import {
  agentFindingsMarkdown,
  blockerText,
  isOwnFinding,
  type RunDecision,
} from "@lgtmoose/core/agent-markdown";
import { DASHBOARD_LIST_LIMITS } from "@lgtmoose/config/browser";
import { Fragment, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { SignedOut, api, errorText, post } from "../api.js";
import { A, PrLink, RouteLink } from "../components.js";
import {
  answerRefusal,
  answerState,
  DECLINE_REASON_LIMIT,
  declineReasonProblem,
  findingsQuery,
  pullRequestUrl,
  routeTitle,
  severityLabel,
} from "../format.js";
import { usePage } from "../page.js";
import type { Finding, PullRequestState } from "../types.js";
import { Button, Card, PageHeader } from "../ui/kit.js";
import { Ago, List, type Column, type Filter } from "./list.js";
import { CLOSED, LatestRuns, PullRequestStatus, type PullRequestRuns } from "./pull-request.js";
import { SeverityBadge } from "./review-badges.js";

export interface FindingsReply {
  findings: Finding[];
  /** One PR's latest decision (NIC-1145): null when none is recorded; absent from an older API. */
  decision?: RunDecision | null;
  /** Absent from an older API, or when it couldn't be read. */
  pullRequests?: PullRequestState[];
}

export function loadFindings(
  repo: string | undefined,
  pr: number | undefined,
): Promise<FindingsReply> {
  return api<FindingsReply>(`/api/findings${findingsQuery(repo, pr)}`);
}

type Answer = { outcome: "fixed" } | { outcome: "declined"; reason: string };

/** An answer given on this page: a fixed one keeps when it was claimed, as the API records it. */
type Answered = { outcome: "declined" } | { outcome: "fixed"; at: string };

/**
 * Fixed and Decline for one of LGTMoose's findings (NIC-1142). Fixed doesn't close it: the next
 * review's recheck does, if the problem is gone. Decline asks for a reason and closes it at once.
 * On success only this finding's row changes, never the whole page, so another finding's answer
 * in flight, its message and a reason being typed are left alone.
 */
export function AnswerControls({
  finding,
  onAnswered,
}: {
  finding: Finding;
  onAnswered: (outcome: Answer["outcome"]) => void;
}): ReactNode {
  const { reload } = usePage();
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState("");
  const [status, setStatus] = useState("");
  // Every control for this finding, all held while either answer is being sent.
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<Answer["outcome"]>();
  const reasonField = useRef<HTMLTextAreaElement>(null);
  // The button that sent the answer loses the keyboard while it's held, and goes once it's taken:
  // it gets the keyboard back after a refusal, else what was answered does.
  const sender = useRef<Element>(null);
  const said = useRef<HTMLParagraphElement>(null);
  useLayoutEffect(() => {
    if (sender.current === null || (busy && done === undefined)) return;
    const next = done === undefined ? sender.current : said.current;
    sender.current = null;
    if (document.activeElement === document.body || document.activeElement === null) {
      (next as HTMLElement | null)?.focus({ preventScroll: true });
    }
  }, [busy, done]);

  if (done !== undefined) {
    return (
      <div className="answer">
        <p ref={said} tabIndex={-1} className="muted">
          {done === "fixed"
            ? "Fixed: waiting for recheck. The next review checks it again."
            : "Declined: it no longer counts."}
        </p>
      </div>
    );
  }

  const send = async (payload: Answer): Promise<void> => {
    sender.current = document.activeElement;
    setBusy(true);
    try {
      const { status: code, body } = await post(
        `/api/findings/${encodeURIComponent(finding.id)}/ack`,
        payload,
      );
      if (code === 200) {
        onAnswered(payload.outcome);
        setDone(payload.outcome);
        return;
      }
      setStatus(answerRefusal(code, typeof body.error === "string" ? body.error : undefined));
    } catch (error) {
      if (error instanceof SignedOut) {
        await reload();
        return;
      }
      setStatus(errorText(error));
    }
    setBusy(false);
  };

  // No maxlength: a pasted reason is never cut short. `declineReasonProblem` refuses one that's
  // too long, by the same trimmed length the counter shows.
  const length = reason.trim().length;
  // Fixed only where a recheck can check it: the API refuses a claim on anything else.
  const canClaim = finding.recheckable === true;
  return (
    <div className="answer">
      <div className="answer__buttons">
        {canClaim ? (
          <Button size="sm" disabled={busy} onClick={() => void send({ outcome: "fixed" })}>
            Fixed
          </Button>
        ) : undefined}
        <Button
          size="sm"
          disabled={busy}
          onClick={() => {
            flushSync(() => setOpen(true));
            reasonField.current?.focus();
          }}
        >
          Decline
        </Button>
      </div>
      <div className="decline" hidden={!open}>
        <textarea
          ref={reasonField}
          className="field"
          rows={3}
          aria-label="Why this isn't a problem"
          placeholder="Why this isn't a problem"
          value={reason}
          disabled={busy}
          onChange={(event) => setReason(event.target.value)}
        />
        <div className="decline__actions">
          <Button
            variant="primary"
            size="sm"
            disabled={busy}
            onClick={() => {
              const problem = declineReasonProblem(reason);
              if (problem !== undefined) {
                setStatus(problem);
                return;
              }
              void send({ outcome: "declined", reason: reason.trim() });
            }}
          >
            Send decline
          </Button>
          <Button
            variant="ghost"
            size="sm"
            disabled={busy}
            onClick={() => {
              setOpen(false);
              setStatus("");
            }}
          >
            Cancel
          </Button>
          <span className="muted">
            {length > DECLINE_REASON_LIMIT ? (
              <span className="sev-blocking">{`${length} / ${DECLINE_REASON_LIMIT}: too long`}</span>
            ) : (
              `${length} / ${DECLINE_REASON_LIMIT}`
            )}
          </span>
        </div>
      </div>
      <span role="status" className="muted">
        {status}
      </span>
    </div>
  );
}

/** Copies `text`; where the Clipboard API isn't allowed, shows it selected to copy by hand. */
function CopyForAgent({ text, url }: { text: () => string; url: string | undefined }): ReactNode {
  // A new object for each fallback, so a second click selects the text again.
  const [said, setSaid] = useState<{ copied: true } | { fallback: string }>();
  const area = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    // Filled here, as a plain field is, then selected: the text stays out of the markup.
    if (said !== undefined && "fallback" in said && area.current !== null) {
      area.current.value = said.fallback;
      area.current.focus();
      area.current.select();
    }
  }, [said]);
  return (
    <div className="copy-for-agent">
      <Button
        variant="primary"
        size="sm"
        onClick={() => {
          const value = text();
          const fallback = () => setSaid({ fallback: value });
          if (navigator.clipboard === undefined) {
            fallback();
            return;
          }
          navigator.clipboard.writeText(value).then(
            () => setSaid({ copied: true }),
            () => fallback(),
          );
        }}
      >
        Copy for agent
      </Button>
      {url === undefined ? undefined : (
        <span>
          Checks, approvals and newer commits are{" "}
          <A href={url} rel="noopener noreferrer">
            on GitHub
          </A>
          .
        </span>
      )}
      <div role="status" className="copy-for-agent__status muted">
        {said !== undefined && "copied" in said ? "Copied." : undefined}
        {said !== undefined && "fallback" in said ? (
          <>
            Select all and copy:
            <textarea ref={area} rows={12} readOnly className="copy field" />
          </>
        ) : undefined}
      </div>
    </div>
  );
}

/** How answering works, for someone who can; else why there are no buttons. */
function AnswerHelp({ findings }: { findings: readonly Finding[] }): ReactNode {
  if (findings.length === 0) return undefined;
  if (!findings.some((finding) => finding.canAnswer === true)) {
    return (
      <p className="answer-help muted">
        You can read these findings. Answering them needs write access to the repository.
      </p>
    );
  }
  return (
    <details className="answer-help muted">
      <summary>How answering works</summary>
      <p>
        Fixed doesn't close a finding: the next review checks it again and closes it if the problem
        is gone. Decline closes it at once, with your reason; a pull request's author can't decline
        a blocking or protected finding.
      </p>
    </details>
  );
}

/** Where a finding is: "src/auth.ts:12", with " (changed since)" once outdated; "—" for none. */
function where(finding: Finding): string {
  if (finding.path === undefined) return "—";
  const line = finding.line === undefined ? "" : `:${finding.line}`;
  return `${finding.path}${line}${finding.status === "outdated" ? " (changed since)" : ""}`;
}

/** `where`, breaking only after a slash where there's no room. */
function Where({ finding }: { finding: Finding }): ReactNode {
  return (
    <code className="finding-where">
      {where(finding)
        .split(/(?<=\/)/)
        .map((part, index) => (
          <Fragment key={index}>
            {index === 0 ? undefined : <wbr />}
            {part}
          </Fragment>
        ))}
    </code>
  );
}

/** Who raised it: LGTMoose, or the reviewer's login. */
function raisedBy(finding: Finding): string {
  return isOwnFinding(finding) ? "LGTMoose" : (finding.sourceLogin ?? finding.source);
}

/** Why it can't close yet, and who can unblock it (NIC-1202): the CLI's words. */
function FindingState({ finding, org }: { finding: Finding; org: string | undefined }): ReactNode {
  const said = answerState(finding);
  const blocker = finding.blocker === undefined ? undefined : blockerText(finding.blocker, org);
  return (
    <div>
      {said === undefined ? undefined : <p className="muted">{said}</p>}
      {blocker === undefined ? undefined : (
        <p className="blocker">
          <strong>Still open: </strong>
          {blocker.why} <strong>Who can unblock it: </strong>
          {blocker.unblock}
        </p>
      )}
    </div>
  );
}

const SEVERITIES = ["nit", "should_fix", "blocking"] as const;

const FILTERS: readonly Filter<Finding>[] = [
  {
    key: "severity",
    label: "Severity",
    all: "All severities",
    options: [...SEVERITIES].reverse().map((value) => ({ value, label: severityLabel(value) })),
    matches: (finding, value) => finding.severity === value,
  },
  {
    key: "state",
    label: "State",
    all: "All states",
    options: [
      { value: "unanswered", label: "Not marked fixed" },
      { value: "fixed", label: "Marked fixed" },
      { value: "changed", label: "Line changed since" },
    ],
    matches: (finding, value) =>
      value === "changed"
        ? finding.status === "outdated"
        : (finding.fixClaimedAt !== undefined) === (value === "fixed"),
  },
];

const SEARCH = {
  label: "Search titles and paths",
  text: (finding: Finding) => `${finding.title} ${finding.path ?? ""}`,
};

/** Open findings: everywhere, in one repository, or on one pull request, which can answer them. */
export function Findings({
  repo,
  pr,
  login,
  multiTenant,
  reply,
  runs,
}: {
  repo: string | undefined;
  pr: number | undefined;
  login: string;
  multiTenant?: boolean;
  reply: FindingsReply;
  /** One pull request's runs, for its page. */
  runs?: PullRequestRuns;
}): ReactNode {
  const { findings } = reply;
  // With several tenants, `findings ack` needs the finding's organization (NIC-2509).
  const ackOrg = (of: string) => (multiTenant === true ? of.split("/")[0] : undefined);
  const onePr = repo !== undefined && pr !== undefined;
  const { decision, pullRequests } = reply;
  const closed = pullRequests?.some((pull) => pull.closed === true) === true;
  // Answers given on this page, so Copy for agent matches what the page now shows without
  // fetching the list again: a declined finding is left out, a fixed one is marked claimed.
  const [answers, setAnswers] = useState<ReadonlyMap<string, Answered>>(new Map());
  const answer = (finding: Finding) => (outcome: Answer["outcome"]) => {
    const answered: Answered =
      outcome === "fixed" ? { outcome, at: new Date().toISOString() } : { outcome };
    setAnswers((before) => new Map(before).set(finding.id, answered));
  };
  const forAgent = (): Finding[] =>
    findings.flatMap((finding) => {
      const answered = answers.get(finding.id);
      if (answered === undefined) return [finding];
      if (answered.outcome === "declined") return [];
      // As the API records it: the claim is now this person's, and no run has looked at it yet
      // (NIC-1202), so the API gives no reason until one has.
      const claimed: Finding = { ...finding, fixClaimedAt: answered.at, fixClaimedBy: login };
      delete claimed.blocker;
      return [claimed];
    });
  // The earlier answer's line, which a new answer replaces.
  const state = (finding: Finding): ReactNode =>
    answers.has(finding.id) ? (
      <div />
    ) : (
      <FindingState finding={finding} org={ackOrg(finding.repo)} />
    );
  const card = (finding: Finding): ReactNode => (
    <Card>
      <header className="finding-card__header">
        <SeverityBadge severity={finding.severity} />
        <code className="finding-card__where">{where(finding)}</code>
        <span className="finding-card__by muted">
          <PrLink repo={finding.repo} number={finding.number} />
          {` · Raised by ${raisedBy(finding)}`}
        </span>
      </header>
      <h2 className="finding-card__title">{finding.title}</h2>
      <span className="muted">{finding.ruleCategory}</span>
      <pre className="body">{finding.body}</pre>
      <div className="finding-card__answer">
        {state(finding)}
        {finding.canAnswer === true ? (
          <AnswerControls finding={finding} onAnswered={answer(finding)} />
        ) : undefined}
      </div>
    </Card>
  );
  const columns: Column<Finding>[] = [
    {
      key: "severity",
      heading: "Severity",
      sortBy: (finding) => SEVERITIES.indexOf(finding.severity),
      descending: true,
      cell: (finding) => <SeverityBadge severity={finding.severity} />,
    },
    {
      key: "finding",
      heading: "Finding",
      sortBy: (finding) => finding.title,
      cell: (finding) => (
        <div className="finding-cell">
          <strong className="finding-cell__title">{finding.title}</strong>
          <span className="muted">{finding.ruleCategory}</span>
          {state(finding)}
          <details>
            <summary>Details</summary>
            <pre className="body">{finding.body}</pre>
          </details>
        </div>
      ),
    },
    {
      key: "where",
      heading: "Where",
      sortBy: (finding) => finding.path && where(finding),
      cell: (finding) => <Where finding={finding} />,
    },
    {
      key: "pr",
      heading: "Pull request",
      sortBy: (finding) => `${finding.repo}#${finding.number}`,
      cell: (finding) => (
        <span className="pr-cell">
          <PrLink repo={finding.repo} number={finding.number} />
          {/* The PR view lists only LGTMoose's own, so only those link to it. */}
          {isOwnFinding(finding) ? (
            <RouteLink route={{ page: "findings", repo: finding.repo, pr: finding.number }}>
              Just this PR
            </RouteLink>
          ) : undefined}
        </span>
      ),
    },
    {
      key: "raised",
      heading: "Raised",
      sortBy: (finding) => finding.createdAt,
      descending: true,
      cell: (finding) => (
        <div className="raised-cell">
          <Ago iso={finding.createdAt} />
          <span className="muted">{raisedBy(finding)}</span>
        </div>
      ),
    },
  ];
  return (
    <>
      <PageHeader title={routeTitle({ page: "findings", repo, pr }) ?? ""} />
      {onePr ? (
        <>
          <PullRequestStatus
            decision={decision}
            closed={closed}
            findings={forAgent()}
            runs={runs ?? { runs: [] }}
          >
            <CopyForAgent
              url={pullRequestUrl(repo, pr)}
              // The same markdown as `lgtmoose findings <repo>#<pr> --format md`, under a line that
              // says so when the pull request is closed.
              text={() =>
                (closed ? `${CLOSED}\n\n` : "") +
                agentFindingsMarkdown({
                  repo,
                  number: pr,
                  findings: forAgent(),
                  org: ackOrg(repo),
                  ...(decision === undefined ? {} : { decision: decision ?? undefined }),
                })
              }
            />
          </PullRequestStatus>
          <AnswerHelp findings={findings} />
        </>
      ) : undefined}
      <List
        noun="open finding"
        rows={findings}
        limit={onePr ? DASHBOARD_LIST_LIMITS.prFindings : DASHBOARD_LIST_LIMITS.findings}
        kept="most severe"
        byRepo
        repo={repo}
        filters={FILTERS}
        search={SEARCH}
        columns={columns}
        defaultSort="-severity"
        card={onePr ? card : undefined}
        empty={onePr ? "None of LGTMoose's own findings are open." : "No open findings."}
      />
      {onePr && runs !== undefined ? <LatestRuns repo={repo} pr={pr} runs={runs} /> : undefined}
    </>
  );
}
