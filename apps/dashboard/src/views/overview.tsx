import { useEffect, useState, type ReactNode } from "react";
import { ApiError, SignedOut, api, errorText } from "../api.js";
import { RouteLink } from "../components.js";
import {
  count,
  expiryLabel,
  lastUseLabel,
  money,
  percent,
  severityLabel,
  when,
  type Route,
} from "../format.js";
import { usePage } from "../page.js";
import type { CredentialStatus, Learning, Run } from "../types.js";
import { Badge, EmptyState, PageHeader } from "../ui/kit.js";
import { Meter } from "../ui/meter.js";
import { loadContributors, type ContributorsData } from "./contributors.js";
import { loadFindings, type FindingsReply } from "./findings.js";
import { DecisionBadge, RunStatusBadge, severityTone } from "./review-badges.js";
import { loadRuns } from "./runs.js";
import { loadUsage, type UsageData } from "./usage.js";

/**
 * The Overview (NIC-1502): the home page after sign-in, a card per page with what needs looking
 * at, each linking to its full page. It reads only what those pages read, from the same
 * endpoints. Every call starts at once, and each card shows its own answer as it comes: one
 * that fails says so in its card, and the others still show. A card the viewer can't see (the
 * API answered 403, or the page itself only shows it to some) is left out.
 */

/** A load's outcome, so a failure waits for its card instead of rejecting unheard. */
type Settled<T> = { ok: true; value: T } | { ok: false; error: unknown };

function settle<T>(promise: Promise<T>): Promise<Settled<T>> {
  return promise.then(
    (value) => ({ ok: true, value }),
    (error: unknown) => ({ ok: false, error }),
  );
}

export interface OverviewLoads {
  findings: Promise<Settled<FindingsReply>>;
  runs: Promise<Settled<{ runs: Run[] }>>;
  /** Spend and the recorded cooldowns: both cards come from the Usage page's one call. */
  usage: Promise<Settled<UsageData>>;
  learnings: Promise<Settled<{ learnings: Learning[] }>>;
  contributors: Promise<Settled<ContributorsData>>;
}

/** Starts every card's load at once; the page shows each as it settles. */
export function loadOverview(): OverviewLoads {
  return {
    findings: settle(loadFindings(undefined, undefined)),
    runs: settle(loadRuns(undefined, undefined)),
    usage: settle(loadUsage()),
    learnings: settle(api<{ learnings: Learning[] }>("/api/learnings?status=pending")),
    contributors: settle(loadContributors()),
  };
}

/** A load's outcome once it has settled; undefined until then. */
function useSettled<T>(load: Promise<Settled<T>>): Settled<T> | undefined {
  const { reload } = usePage();
  const [settled, setSettled] = useState<Settled<T>>();
  useEffect(() => {
    let shown = true;
    void load.then((outcome) => {
      if (!shown) return;
      // Signed out since the page loaded: the router shows the sign-in.
      if (!outcome.ok && outcome.error instanceof SignedOut) void reload();
      else setSettled(outcome);
    });
    return () => {
      shown = false;
    };
  }, [load, reload]);
  return settled;
}

/**
 * One card: its title and a link to its full page, then its body once its load has settled.
 * `body` returns null for a viewer the full page doesn't show this to; a 403 is the same.
 */
function OverviewCard<T>({
  title,
  to,
  linkText,
  wide,
  settled,
  body,
}: {
  title: string;
  to: Route;
  linkText: string;
  wide?: boolean;
  settled: Settled<T> | undefined;
  body: (value: T) => ReactNode | null;
}): ReactNode {
  let content: ReactNode;
  if (settled === undefined) {
    content = (
      <p className="overview-card__loading muted" aria-busy="true">
        Loading…
      </p>
    );
  } else if (!settled.ok) {
    if (settled.error instanceof ApiError && settled.error.status === 403) return null;
    content = (
      <p role="alert" className="overview-card__error">
        {errorText(settled.error)}
      </p>
    );
  } else {
    content = body(settled.value);
    if (content === null) return null;
  }
  return (
    <section
      className={["card", "overview-card", wide === true ? "overview-card--wide" : ""]
        .filter(Boolean)
        .join(" ")}
      aria-label={title}
    >
      <header className="overview-card__header">
        <h2 className="overview-card__title">{title}</h2>
        <span className="overview-card__more">
          <RouteLink route={to}>{linkText}</RouteLink>
        </span>
      </header>
      {content}
    </section>
  );
}

const SEVERITIES = ["blocking", "should_fix", "nit"] as const;

/** Open findings by severity, each count linking to the findings. */
function FindingsBody({ reply }: { reply: FindingsReply }): ReactNode {
  const counts = new Map<string, number>();
  for (const finding of reply.findings) {
    counts.set(finding.severity, (counts.get(finding.severity) ?? 0) + 1);
  }
  const findingsRoute: Route = { page: "findings", repo: undefined };
  return (
    <ul className="severity-tiles">
      {SEVERITIES.map((severity) => {
        const value = counts.get(severity) ?? 0;
        return (
          <li key={severity}>
            <RouteLink route={findingsRoute}>
              <span className={`severity-tile severity-tile--${severityTone(severity)}`}>
                <span className="severity-tile__value">{count(value)}</span>
                <span className="severity-tile__label">{severityLabel(severity)}</span>
              </span>
            </RouteLink>
          </li>
        );
      })}
    </ul>
  );
}

const LATEST_RUNS = 5;

/** The latest runs, each linking to its pull request's runs. */
function RunsBody({ runs }: { runs: Run[] }): ReactNode {
  if (runs.length === 0) {
    return (
      <EmptyState title="No reviews yet">
        LGTMoose hasn't reviewed a pull request in the repositories you can see yet. Open one, and
        its review shows up here.
      </EmptyState>
    );
  }
  return (
    <ul className="overview-list">
      {runs.slice(0, LATEST_RUNS).map((run) => (
        <li key={run.id} className="overview-run">
          <span className="overview-run__what">
            <RouteLink route={{ page: "runs", repo: run.repo, pr: run.number }}>
              {`${run.repo}#${run.number}`}
            </RouteLink>
            <span className="muted">{`${run.kind} · ${when(run.startedAt ?? run.createdAt)}`}</span>
          </span>
          <span className="cell-badges">
            <RunStatusBadge run={run} />
            {run.decision === undefined ? undefined : (
              <DecisionBadge decision={run.decision} shadow={run.shadow === true} />
            )}
          </span>
        </li>
      ))}
    </ul>
  );
}

/** A share of a cap, as the Usage page's meter shows it: a cap of 0 is used up. */
function shareOf(usd: number, cap: number): number {
  return cap > 0 ? usd / cap : 1;
}

const TOP_REPOS = 3;

/**
 * This month's spend against the caps. The Overview renders the card only for an owner of one of
 * the deployment's orgs, the same people the API sends the deployment's total to.
 */
function spendBody(usage: UsageData): ReactNode | null {
  const { spend } = usage;
  if (spend.deploymentUsd === undefined) return null;
  const cap = spend.caps.monthlyUsd;
  const share = cap === undefined ? undefined : shareOf(spend.deploymentUsd, cap);
  const perRepo = spend.caps.perRepoMonthlyUsd;
  const top = [...spend.repos].sort((a, b) => b.usd - a.usd).slice(0, TOP_REPOS);
  return (
    <>
      {/* Nothing spent yet reads as $0.00, not money()'s four places for small amounts. */}
      <p className="stat__value">
        {spend.deploymentUsd === 0 ? "$0.00" : money(spend.deploymentUsd)}
      </p>
      {share === undefined ? (
        <p className="stat__caption">{`Spent in ${spend.month}. No monthly cap.`}</p>
      ) : (
        <>
          <Meter share={share} label={`${percent(share)} of the monthly cap`} />
          <p className="stat__caption">{`${percent(share)} of ${money(cap)} in ${spend.month}`}</p>
        </>
      )}
      {top.length === 0 ? undefined : (
        <ul className="overview-list overview-spend">
          {top.map((entry) => (
            <li key={entry.repo}>
              <span className="overview-spend__repo">{entry.repo}</span>
              {perRepo === undefined ? (
                <span>{money(entry.usd)}</span>
              ) : (
                <span className="overview-spend__against">
                  <Meter
                    share={shareOf(entry.usd, perRepo)}
                    label={`${entry.repo}: ${percent(shareOf(entry.usd, perRepo))} of its cap`}
                  />
                  <span>{`${money(entry.usd)} of ${money(perRepo)}`}</span>
                </span>
              )}
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

/** Recorded provider cooldowns: everyone signed in sees them, as on Usage. */
function CooldownsBody({ usage }: { usage: UsageData }): ReactNode {
  if (usage.cooldowns.length === 0) {
    return (
      <p className="overview-card__calm">
        No cooldown is recorded. A shared provider's limits show on Usage, under Limit hits.
      </p>
    );
  }
  return (
    <ul className="overview-list">
      {usage.cooldowns.map((cooldown) => (
        <li key={cooldown.providerId}>
          <span className="overview-run__what">
            <strong>{cooldown.providerId}</strong>
            <span className="muted">{`Until ${when(cooldown.until)}`}</span>
          </span>
          <Badge tone="warning">{cooldown.reason}</Badge>
        </li>
      ))}
    </ul>
  );
}

/** How many learnings wait for approval. */
function LearningsBody({ learnings }: { learnings: Learning[] }): ReactNode {
  return (
    <>
      <p className="stat__value">{count(learnings.length)}</p>
      <p className="stat__caption">
        {learnings.length === 0
          ? "Nothing waiting. New learnings show up here for approval."
          : "Proposed from your team's answers, waiting for someone with write access."}
      </p>
    </>
  );
}

/** A credential that needs looking at: expiring, expired, or its last use didn't go through. */
function needsAttention(credential: CredentialStatus): boolean {
  return (
    credential.expiry === "soon" ||
    credential.expiry === "expired" ||
    credential.runsOn === "expired" ||
    (credential.lastUse !== undefined && credential.lastUse.outcome !== "ok")
  );
}

function attentionText(credential: CredentialStatus): string {
  if (credential.expiry === "soon" || credential.expiry === "expired") {
    return expiryLabel(credential.expiresAt, credential.expiry);
  }
  if (credential.runsOn === "expired") return "Expired token: not used";
  return `Last use: ${lastUseLabel(credential.lastUse)}`;
}

/**
 * The credentials the Contributors page shows the viewer that need looking at (everyone's for an
 * owner, your own otherwise), and, for an owner, the pull requests waiting on credentials, or why
 * those couldn't be loaded. Left out where the page says they aren't set up.
 */
function credentialsBody(data: ContributorsData): ReactNode | null {
  if (!data.data.available) return null;
  const items = data.data.rows.flatMap((row) =>
    row.credentials.filter(needsAttention).map((credential) => ({
      key: `${row.login}/${credential.providerId}`,
      who: row.you ? `${row.login} (you)` : row.login,
      provider: credential.providerId,
      text: attentionText(credential),
    })),
  );
  const waiting =
    data.waiting !== undefined && data.waiting.scope === "owner" && data.waiting.available
      ? data.waiting.pulls.length
      : 0;
  const failed =
    data.waitingError === undefined ? undefined : (
      <p role="alert" className="overview-card__error">
        {`Pull requests waiting on credentials: ${data.waitingError}`}
      </p>
    );
  if (items.length === 0 && waiting === 0) {
    return failed ?? <p className="overview-card__calm">Nothing needs attention.</p>;
  }
  const list = (
    <ul className="overview-list">
      {waiting === 0 ? undefined : (
        <li>
          <strong>
            {waiting === 1
              ? "1 pull request waiting on credentials"
              : `${count(waiting)} pull requests waiting on credentials`}
          </strong>
        </li>
      )}
      {items.map((item) => (
        <li key={item.key}>
          <span className="overview-run__what">
            <strong>{item.who}</strong>
            <span className="muted">{item.provider}</span>
          </span>
          <span className="overview-attention">{item.text}</span>
        </li>
      ))}
    </ul>
  );
  return (
    <>
      {failed}
      {list}
    </>
  );
}

/**
 * `owner`: the viewer owns one of the deployment's orgs (`me.ownerOrgs`), the rule the API uses
 * to send the deployment's total. Anyone else never sees the spend card: not loading, not on a
 * failed call.
 */
export function Overview({ loads, owner }: { loads: OverviewLoads; owner: boolean }): ReactNode {
  const findings = useSettled(loads.findings);
  const runs = useSettled(loads.runs);
  const usage = useSettled(loads.usage);
  const learnings = useSettled(loads.learnings);
  const contributors = useSettled(loads.contributors);
  return (
    <>
      <PageHeader
        title="Overview"
        description="What needs looking at in the repositories you can see."
      />
      <div className="overview">
        <OverviewCard
          title="Open findings"
          to={{ page: "findings", repo: undefined }}
          linkText="All findings"
          wide
          settled={findings}
          body={(reply) => <FindingsBody reply={reply} />}
        />
        <OverviewCard
          title="Latest review runs"
          to={{ page: "runs", repo: undefined }}
          linkText="All runs"
          wide
          settled={runs}
          body={(reply) => <RunsBody runs={reply.runs} />}
        />
        {owner ? (
          <OverviewCard
            title="Spend this month"
            to={{ page: "usage" }}
            linkText="Usage"
            settled={usage}
            body={spendBody}
          />
        ) : undefined}
        <OverviewCard
          title="Recorded cooldowns"
          to={{ page: "usage" }}
          linkText="Usage"
          settled={usage}
          body={(value) => <CooldownsBody usage={value} />}
        />
        <OverviewCard
          title="Learnings waiting for approval"
          to={{ page: "learnings", status: "pending" }}
          linkText="Learnings"
          settled={learnings}
          body={(reply) => <LearningsBody learnings={reply.learnings} />}
        />
        <OverviewCard
          title="Credentials needing attention"
          to={{ page: "contributors" }}
          linkText="Contributors"
          settled={contributors}
          body={credentialsBody}
        />
      </div>
    </>
  );
}
