import {
  agentFindingsMarkdown,
  blockerText,
  countsNote,
  decisionLine,
  isOwnFinding,
  type RunDecision,
} from "@lgtmoose/core/agent-markdown";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { SignedOut, api, errorText, post } from "../api.js";
import { PrLink, RouteLink, Table } from "../components.js";
import {
  answerRefusal,
  answerState,
  DECLINE_REASON_LIMIT,
  declineReasonProblem,
  findingsQuery,
} from "../format.js";
import { usePage } from "../page.js";
import type { Finding } from "../types.js";
import { Button, Card, EmptyState, PageHeader } from "../ui/kit.js";
import { SeverityBadge } from "./review-badges.js";

export interface FindingsReply {
  findings: Finding[];
  /** One PR's latest decision (NIC-1145): null when none is recorded; absent from an older API. */
  decision?: RunDecision | null;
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

  if (done !== undefined) {
    return (
      <div className="answer">
        <p className="muted">
          {done === "fixed"
            ? "Fixed: waiting for recheck. The next review checks it again."
            : "Declined: it no longer counts."}
        </p>
      </div>
    );
  }

  const send = async (payload: Answer): Promise<void> => {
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
function CopyForAgent({ text, repo }: { text: () => string; repo: string }): ReactNode {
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
      <RouteLink route={{ page: "findings", repo }}>{`All of ${repo}`}</RouteLink>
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

/** Where a finding is: "src/auth.ts:12", with " (changed since)" once outdated; "—" for none. */
function where(finding: Finding): string {
  if (finding.path === undefined) return "—";
  const line = finding.line === undefined ? "" : `:${finding.line}`;
  return `${finding.path}${line}${finding.status === "outdated" ? " (changed since)" : ""}`;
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

/** Open findings: everywhere, in one repository, or on one pull request, which can answer them. */
export function Findings({
  repo,
  pr,
  login,
  multiTenant,
  reply,
}: {
  repo: string | undefined;
  pr: number | undefined;
  login: string;
  multiTenant?: boolean;
  reply: FindingsReply;
}): ReactNode {
  const { findings } = reply;
  // With several tenants, `findings ack` needs the finding's organization (NIC-2509).
  const ackOrg = (of: string) => (multiTenant === true ? of.split("/")[0] : undefined);
  const onePr = repo !== undefined && pr !== undefined;
  const knowsDecision = reply.decision !== undefined;
  const decision = reply.decision ?? undefined;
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
  let heading = "Open findings";
  if (onePr) heading = `Findings on ${repo}#${pr}`;
  else if (repo !== undefined) heading = `Open findings in ${repo}`;
  const note = onePr && knowsDecision ? countsNote(decision, findings) : undefined;
  // The earlier answer's line, which a new answer replaces.
  const state = (finding: Finding): ReactNode =>
    answers.has(finding.id) ? (
      <div />
    ) : (
      <FindingState finding={finding} org={ackOrg(finding.repo)} />
    );
  let list: ReactNode;
  if (findings.length === 0) list = <EmptyState title="No open findings." />;
  else if (onePr) {
    list = (
      <div className="finding-cards">
        {findings.map((finding) => (
          <Card key={finding.id}>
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
        ))}
      </div>
    );
  } else {
    list = (
      <Table
        headings={["Severity", "Pull request", "Where", "Finding", "Raised by", ""]}
        rows={findings.map((finding) => [
          <SeverityBadge severity={finding.severity} />,
          // The PR view lists only LGTMoose's own, so only those link to it.
          isOwnFinding(finding) ? (
            <span className="pr-cell">
              <PrLink repo={finding.repo} number={finding.number} />
              <RouteLink route={{ page: "findings", repo: finding.repo, pr: finding.number }}>
                Just this PR
              </RouteLink>
            </span>
          ) : (
            <PrLink repo={finding.repo} number={finding.number} />
          ),
          <code className="finding-where">{where(finding)}</code>,
          <div className="finding-cell">
            <strong>{finding.title}</strong>
            <span className="muted">{` (${finding.ruleCategory})`}</span>
            <pre className="body">{finding.body}</pre>
          </div>,
          raisedBy(finding),
          state(finding),
        ])}
      />
    );
  }
  return (
    <>
      <PageHeader title={heading}>
        {onePr && knowsDecision ? (
          <nav className="page-links" aria-label="Related pages">
            <RouteLink route={{ page: "runs", repo, pr }}>All runs</RouteLink>
          </nav>
        ) : undefined}
      </PageHeader>
      {onePr && knowsDecision ? (
        <div className="decision-panel">
          <strong>{decisionLine(decision)}</strong>
          {note === undefined ? undefined : <p className="muted">{note}</p>}
        </div>
      ) : undefined}
      {onePr ? (
        <CopyForAgent
          repo={repo}
          // The same markdown as `lgtmoose findings <repo>#<pr> --format md`.
          text={() =>
            agentFindingsMarkdown({
              repo,
              number: pr,
              findings: forAgent(),
              org: ackOrg(repo),
              ...(knowsDecision ? { decision } : {}),
            })
          }
        />
      ) : undefined}
      {onePr ? (
        <p className="answer-help muted">
          Fixed doesn't close a finding: the next review checks it again and closes it if the
          problem is gone. Decline closes it at once, with your reason; a pull request's author
          can't decline a blocking or protected finding. Answering needs write access to the
          repository.
        </p>
      ) : undefined}
      {list}
    </>
  );
}
