/**
 * The Overview (NIC-1502): the home page after sign-in. First what needs a person, each line with
 * what they can do about it, then the numbers and the latest runs. It reads only what the other
 * pages read, from the same endpoints. Every call starts at once, and one that fails says so in
 * its place while the rest still shows. What the viewer can't see (a 403, or what a page shows
 * only to some) is left out.
 */
import { DASHBOARD_LIST_LIMITS } from "@lgtmoose/config/browser";
import { countedByGate } from "@lgtmoose/core/agent-markdown";
import { useEffect, useReducer, type ReactNode } from "react";
import { ApiError, SignedOut, api, errorText } from "../api.js";
import { A, LocalLink, RouteLink } from "../components.js";
import {
  count,
  lastUseLabel,
  money,
  percent,
  pullRequestUrl,
  routePath,
  until,
} from "../format.js";
import { usePage } from "../page.js";
import type { CredentialStatus, Finding, Learning, Me, Run } from "../types.js";
import { Button, EmptyState, PageHeader } from "../ui/kit.js";
import { Section } from "../ui/section.js";
import { loadContributors, type ContributorsData } from "./contributors.js";
import { loadFindings, type FindingsReply } from "./findings.js";
import { useFreshDates } from "./list.js";
import { LatestRuns } from "./pull-request.js";
import { isBlocking, Numbers, pullRequestsOf, Spent, type PullRequest } from "./repository.js";
import { loadRuns } from "./runs.js";
import { loadUsage, shareOf, type UsageData } from "./usage.js";

/** A load's outcome, so a failure waits for its place instead of rejecting unheard. */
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
  usage: Promise<Settled<UsageData>>;
  learnings: Promise<Settled<{ learnings: Learning[] }>>;
  contributors: Promise<Settled<ContributorsData>>;
}

type Source = keyof OverviewLoads;
type Replies = { [Key in Source]?: Awaited<OverviewLoads[Key]> };

/** Starts every load at once. */
export function loadOverview(): OverviewLoads {
  return {
    findings: settle(loadFindings(undefined, undefined)),
    runs: settle(loadRuns(undefined, undefined)),
    usage: settle(loadUsage()),
    learnings: settle(api<{ learnings: Learning[] }>("/api/learnings?status=pending")),
    contributors: settle(loadContributors()),
  };
}

const SOURCES: readonly Source[] = ["findings", "runs", "usage", "learnings", "contributors"];

/** How long the page waits for every reply before it shows the ones it has. */
export const WAIT_MS = 1000;

interface Arrivals {
  replies: Replies;
  /** The page is shown: every reply is in, or it has waited long enough. */
  shown: boolean;
  /** The replies that came after that, in the order they came. */
  late: readonly Source[];
}

function arrive({ replies, shown, late }: Arrivals, change: Replies | "waited"): Arrivals {
  if (change === "waited") return { replies, shown: true, late };
  const now = { ...replies, ...change };
  return {
    replies: now,
    shown: shown || SOURCES.every((source) => now[source] !== undefined),
    late: shown ? [...late, ...(Object.keys(change) as Source[])] : late,
  };
}

/** The replies as they come. */
function useArrivals(loads: OverviewLoads): Arrivals {
  const { reload } = usePage();
  const [arrivals, change] = useReducer(arrive, { replies: {}, shown: false, late: [] });
  useEffect(() => {
    let left = false;
    for (const source of SOURCES) {
      void loads[source].then((outcome) => {
        if (left) return;
        // Signed out since the page loaded: the router shows the sign-in.
        if (!outcome.ok && outcome.error instanceof SignedOut) void reload();
        else change({ [source]: outcome } as Replies);
      });
    }
    const timer = window.setTimeout(() => change("waited"), WAIT_MS);
    return () => {
      left = true;
      window.clearTimeout(timer);
    };
  }, [loads, reload]);
  return arrivals;
}

/** What comes first: what stops LGTMoose's work, then pull requests, then what can wait a little. */
const RANKS = [
  "cap reached",
  "own credentials broken",
  "cooldown",
  "credentials broken",
  "waiting on credentials",
  "pull request",
  "should-fix findings",
  "own credentials",
  "credentials",
  "cap near",
  "learnings",
  "spend warning",
  "failed check",
] as const;

/** One thing to do: what's wrong, and a link to what the person can do about it. */
interface Todo {
  key: string;
  rank: (typeof RANKS)[number];
  what: ReactNode;
  tone?: "danger" | "neutral";
  /** `about` says which line it's for, to someone who hears only the link. */
  action?: { href: string; label: string; about?: string };
}

const CONTRIBUTORS = routePath({ page: "contributors" });
const USAGE = routePath({ page: "usage" });
const SETTINGS = routePath({ page: "settings" });

const plural = (value: number, one: string, many = `${one}s`): string =>
  `${count(value)} ${value === 1 ? one : many}`;

/** From this share of the cap, spend is something to look at: where its meter changes colour. */
const NEAR_CAP = 0.8;

/** An owner's spend once it's near its cap, or has reached it. */
function capTodos({ spend }: UsageData, me: Me): Todo[] {
  const usd = spend.deploymentUsd;
  const cap = spend.caps.monthlyUsd;
  if (usd === undefined || cap === undefined || shareOf(usd, cap) < NEAR_CAP) return [];
  const reached = shareOf(usd, cap) >= 1;
  return [
    {
      key: "cap",
      rank: reached ? "cap reached" : "cap near",
      ...(reached ? { tone: "danger" } : {}),
      what: reached
        ? `This month's spend has reached its cap: ${money(usd)} of ${money(cap)}.`
        : `This month's spend is at ${percent(shareOf(usd, cap))} of its cap of ${money(cap)}.`,
      // With several organizations the cap isn't one of the Settings page's.
      action:
        me.multiTenant === true
          ? { href: USAGE, label: "See what it went on" }
          : { href: SETTINGS, label: "Change the cap" },
    },
  ];
}

/** Recorded cooldowns, and for an owner the spend and what to know about it. */
function usageTodos(usage: UsageData, me: Me, owner: boolean): Todo[] {
  const cooldowns = usage.cooldowns.map(({ providerId, until: ends, reason }): Todo => ({
    key: `cooldown ${providerId}`,
    rank: "cooldown",
    what: (
      <>
        <strong>{providerId}</strong> {`isn't used until ${until(ends)}: ${reason}.`}
      </>
    ),
    action: { href: USAGE, label: "See provider usage", about: providerId },
  }));
  if (!owner) return cooldowns;
  const warnings = (usage.spend.spendWarnings ?? []).map(({ key, message }): Todo => ({
    key: `warning ${key}`,
    rank: "spend warning",
    what: message,
    action: { href: SETTINGS, label: "See the settings", about: key },
  }));
  return [...capTodos(usage, me), ...cooldowns, ...warnings];
}

interface Problem {
  /** It has stopped working, so reviews can't use it. */
  broken: boolean;
  /** After "credentials". */
  says: string;
  /** What to do about your own. */
  fix: string;
}

/** What's wrong with a credential, if anything. */
function problemOf(credential: CredentialStatus): Problem | undefined {
  const { expiry, expiresAt, runsOn, lastUse } = credential;
  const fix = "Store new ones";
  if (expiry === "expired" || runsOn === "expired") return { broken: true, says: "expired", fix };
  const says = `need a look. Last use: ${lastUseLabel(lastUse)}`;
  const outcome = lastUse?.outcome ?? "ok";
  if (outcome === "refused" || outcome === "failed") {
    return { broken: true, says, fix: "Check them" };
  }
  if (expiry === "soon") {
    const day =
      expiresAt === undefined
        ? "soon"
        : `on ${new Date(expiresAt).toLocaleDateString(undefined, { dateStyle: "medium" })}`;
    return { broken: false, says: `expire ${day}`, fix };
  }
  return outcome === "ok" ? undefined : { broken: false, says, fix: "Check them" };
}

/** How many people a line names before it counts the rest. */
const NAMED = 2;

/** Other people's credentials, on one line. */
function othersTodo(theirs: readonly (Problem & { login: string; providerId: string })[]): Todo[] {
  const [first] = theirs;
  if (first === undefined) return [];
  const { broken, login, providerId, says } = first;
  const people = [...new Set(theirs.map((one) => one.login))];
  const rest = people.length > NAMED ? ` and ${count(people.length - NAMED)} more` : "";
  const many = `${people.slice(0, NAMED).join(", ")}${rest}: credentials that ${broken ? "stopped working" : "need a look soon"}.`;
  return [
    {
      key: `others ${broken}`,
      rank: broken ? "credentials broken" : "credentials",
      ...(broken ? { tone: "danger" } : {}),
      what: `${theirs.length === 1 ? `${login}'s ${providerId} credentials ${says}.` : many} Only they can store new ones.`,
      action: {
        href: CONTRIBUTORS,
        label: "See who to ask",
        about: broken ? "credentials that stopped working" : "credentials that need a look soon",
      },
    },
  ];
}

/**
 * Your own credentials that need looking at, each on its line; then other people's, which only
 * an owner is sent, and how many pull requests wait on someone's.
 */
function credentialTodos({ data, waiting, waitingError }: ContributorsData): Todo[] {
  if (!data.available) return [];
  const problems = data.rows.flatMap(({ login, you, credentials }) =>
    credentials.flatMap((credential) => {
      const problem = problemOf(credential);
      const { providerId } = credential;
      return problem === undefined ? [] : [{ login, you, providerId, ...problem }];
    }),
  );
  const own = problems
    .filter(({ you }) => you)
    .map(({ providerId, broken, says, fix }): Todo => ({
      key: `own ${providerId}`,
      rank: broken ? "own credentials broken" : "own credentials",
      ...(broken ? { tone: "danger" } : {}),
      what: (
        <>
          Your <strong>{providerId}</strong> {`credentials ${says}.`}
        </>
      ),
      action: { href: CONTRIBUTORS, label: fix, about: providerId },
    }));
  const others = problems.filter(({ you }) => !you);
  const pulls = waiting?.scope === "owner" && waiting.available ? waiting.pulls.length : 0;
  return [
    ...own,
    ...othersTodo(others.filter(({ broken }) => broken)),
    ...othersTodo(others.filter(({ broken }) => !broken)),
    ...(pulls === 0
      ? []
      : [
          {
            key: "waiting",
            rank: "waiting on credentials",
            what: `${plural(pulls, "pull request waits", "pull requests wait")} until ${pulls === 1 ? "its author stores" : "their authors store"} credentials.`,
            action: { href: CONTRIBUTORS, label: "See who to ask", about: "pull requests" },
          } satisfies Todo,
        ]),
    ...(waitingError === undefined
      ? []
      : [failedCheck("pull requests waiting on credentials", waitingError)]),
  ];
}

function failedCheck(what: string, message: string): Todo {
  return {
    key: `failed ${what}`,
    rank: "failed check",
    tone: "neutral",
    what: `Couldn't check ${what}: ${message}`,
  };
}

/** What a pull request's latest run left to do: in words, and the link for it. */
function reviewState(run: Run): { says: string; label: string; href: string } {
  const { repo, number, status, turnedAway } = run;
  const runs = { label: "See its runs", href: routePath({ page: "runs", repo, pr: number }) };
  const github = pullRequestUrl(repo, number);
  const ask = github === undefined ? runs : { label: "Ask for a review on GitHub", href: github };
  if (status === "queued") return { says: "a review is queued", ...runs };
  if (status === "running") return { says: "a review is running", ...runs };
  switch (turnedAway) {
    case "trigger":
      return { says: "its review waits until someone asks for it", ...ask };
    case "checks":
      return {
        says: "its review waits for CI",
        ...(github === undefined
          ? runs
          : { label: "See its checks on GitHub", href: `${github}/checks` }),
      };
    case "spend_cap":
      return { says: "a spend cap stopped its review", label: "See the spend", href: USAGE };
    case "size_limit":
      return { says: "it's too large for the free tier to review", ...runs };
    case "credentials_required":
      return {
        says: "its review waits until its author stores credentials",
        label: "Store yours if it's your pull request",
        href: CONTRIBUTORS,
      };
    default:
      return { says: "its latest review failed", ...ask };
  }
}

/**
 * Whether the last decision holds approval for findings. In shadow mode nothing was posted, so
 * nothing is held.
 */
function heldForFindings({ decision, blocking = 0, shouldFix = 0, shadow }: Run): boolean {
  if (shadow === true || decision === "approve") return false;
  return decision === "request_changes" || blocking > 0 || shouldFix > 0;
}

interface PullTodos {
  todos: Todo[];
  /** Pull requests not in `todos`, with should-fix findings open: the gate doesn't approve them. */
  shouldFix: number;
}

/**
 * The pull requests that need someone, as the gate decides: with blocking findings, changes
 * requested, or a review that failed or waits. Blocking ones first, then newest, and those
 * held with no finding open last.
 */
function pullTodos(
  findings: readonly Finding[] | undefined,
  runs: readonly Run[],
  me: Me,
): PullTodos {
  const owned = (repo: string) =>
    me.ownerOrgs.some((org) => org.toLowerCase() === repo.split("/")[0]?.toLowerCase());
  const keyOf = ({ repo, number }: { repo: string; number: number }) => `${repo}#${number}`;
  const decided = new Map<string, Run>();
  // Newest first, as the API lists them.
  for (const run of runs) {
    if (run.decision !== undefined && !decided.has(keyOf(run))) decided.set(keyOf(run), run);
  }
  const pulls = new Map(pullRequestsOf(findings ?? [], runs).map((pull) => [keyOf(pull), pull]));
  // That a pull request has no finding open is known only from the whole list.
  const allFindings = findings !== undefined && findings.length < DASHBOARD_LIST_LIMITS.findings;
  if (allFindings) {
    for (const [key, { repo, number, createdAt: at }] of decided) {
      if (!pulls.has(key))
        pulls.set(key, { repo, number, findings: [], unfinished: undefined, at });
    }
  }

  const found: { pull: PullRequest; weight: number; todo: Todo }[] = [];
  let shouldFix = 0;
  for (const [about, pull] of pulls) {
    const { repo, number, unfinished } = pull;
    const last = decided.get(about);
    const blocking = pull.findings.filter(isBlocking);
    const counted = countedByGate(pull.findings).filter((one) => one.severity !== "nit");
    const requested = last?.decision === "request_changes" && counted.length > 0;
    const todo = { key: about, rank: "pull request" as const };
    const state = unfinished === undefined ? undefined : reviewState(unfinished);
    const name = <strong>{about}</strong>;
    if (blocking.length > 0 || requested) {
      const open = blocking.length > 0 ? blocking : counted;
      const what =
        blocking.length > 0
          ? ` has ${plural(blocking.length, "blocking finding")}`
          : ` has changes requested for ${plural(counted.length, "should-fix finding")}`;
      const answers = open.some((finding) => finding.canAnswer === true);
      found.push({
        pull,
        weight: blocking.length,
        todo: {
          ...todo,
          what: (
            <>
              {name}
              {`${what}${state === undefined ? "" : `, and ${state.says}`}.`}
            </>
          ),
          action: {
            label: answers ? "Fix or answer" : "See what to fix",
            href: routePath({ page: "findings", repo, pr: number }),
            about,
          },
        },
      });
      continue;
    }
    const active = unfinished?.status === "queued" || unfinished?.status === "running";
    const held =
      allFindings && counted.length === 0 && last !== undefined && heldForFindings(last)
        ? {
            // Declined or closed since, outdated, or never listed: its page tells them apart.
            says: "its last review still holds approval, though no finding open now does",
            label: "See why",
            href: routePath({ page: "findings", repo, pr: number }),
          }
        : undefined;
    // Contributors tells an owner which of theirs wait on credentials: one line counts those.
    const elsewhere = unfinished?.turnedAway === "credentials_required" && owned(repo);
    const next = active || elsewhere ? undefined : (state ?? held);
    if (next !== undefined) {
      const { says, label, href } = next;
      const what = (
        <>
          {name}
          {`: ${says}.`}
        </>
      );
      // Those with no finding open come last: one merged since stays here, and mustn't push others out.
      const weight = state === undefined ? -1 : 0;
      found.push({ pull, weight, todo: { ...todo, what, action: { label, href, about } } });
    } else if (counted.length > 0) shouldFix += 1;
  }
  found.sort(
    (a, b) =>
      b.weight - a.weight || b.pull.at.localeCompare(a.pull.at) || b.pull.number - a.pull.number,
  );
  return { todos: found.map(({ todo }) => todo), shouldFix };
}

/** How many pull requests the page lists. */
const SHOWN = 5;

/** The ones with only should-fix findings, on one line: they hold approval, but can wait longest. */
function shouldFixTodos(pulls: number): Todo[] {
  if (pulls === 0) return [];
  return [
    {
      key: "should-fix",
      rank: "should-fix findings",
      tone: "neutral",
      what: `${plural(pulls, "pull request has", "pull requests have")} should-fix findings open. They don't block, but they hold approval.`,
      action: {
        href: `${routePath({ page: "findings", repo: undefined })}?severity=should_fix`,
        label: "See them",
      },
    },
  ];
}

function learningTodos(learnings: readonly Learning[], me: Me): Todo[] {
  if (learnings.length === 0 || me.writeRepos === 0) return [];
  return [
    {
      key: "learnings",
      rank: "learnings",
      tone: "neutral",
      what: `${plural(learnings.length, "learning waits", "learnings wait")} for approval.`,
      action: {
        href: routePath({ page: "learnings", status: "pending" }),
        label: "Approve or reject",
      },
    },
  ];
}

const isForbidden = (settled: Settled<unknown> | undefined): boolean =>
  settled?.ok === false && settled.error instanceof ApiError && settled.error.status === 403;

const valueOf = <T,>(settled: Settled<T> | undefined): T | undefined =>
  settled?.ok === true ? settled.value : undefined;

/** What a reply leaves to do, or that it couldn't be checked; nothing for what isn't shown. */
function check<T>(
  name: string,
  settled: Settled<T> | undefined,
  find: (value: T) => Todo[],
): Todo[] {
  if (settled === undefined || isForbidden(settled)) return [];
  return settled.ok ? find(settled.value) : [failedCheck(name, errorText(settled.error))];
}

function TodoItem({ todo: { what, tone, action, rank } }: { todo: Todo }): ReactNode {
  const { reload } = usePage();
  const Link = action?.href.startsWith("https:") === true ? A : LocalLink;
  return (
    <li className={tone === undefined ? undefined : `todo__item--${tone}`}>
      <span className="todo__what" role={rank === "failed check" ? "alert" : undefined}>
        {what}
      </span>
      {action === undefined ? (
        <Button size="sm" onClick={() => void reload()}>
          Try again
        </Button>
      ) : (
        <span className="todo__do">
          <Link href={action.href}>
            {action.label}
            {action.about === undefined ? undefined : (
              <span className="sr-only">{`: ${action.about}`}</span>
            )}
          </Link>
        </span>
      )}
    </li>
  );
}

/** Under the pull requests: where the rest are, and what this page can't know. */
function PullNotes({
  pulls,
  shouldFix,
  allRuns,
}: {
  pulls: number;
  shouldFix: number;
  allRuns: boolean;
}): ReactNode {
  const unknown = [
    pulls + shouldFix === 0
      ? ""
      : "This page can't tell which pull requests are merged, so merged ones can still be listed.",
    allRuns
      ? ""
      : `Failed and waiting reviews are from the latest ${DASHBOARD_LIST_LIMITS.runs} runs.`,
  ].filter(Boolean);
  return (
    <>
      {pulls > SHOWN ? (
        <p className="muted">
          {`${plural(pulls - SHOWN, "more pull request is", "more pull requests are")} in `}
          <RouteLink route={{ page: "findings", repo: undefined }}>Findings</RouteLink>
          {" and "}
          <RouteLink route={{ page: "runs", repo: undefined }}>Runs</RouteLink>.
        </p>
      ) : undefined}
      {unknown.length === 0 ? undefined : <p className="muted">{unknown.join(" ")}</p>}
    </>
  );
}

/** In place of a number that hasn't come, or couldn't. */
function Missing({ settled }: { settled: unknown }): ReactNode {
  return <span className="muted">{settled === undefined ? "Loading…" : "Couldn't load"}</span>;
}

/** Open findings and their severities, each linking to its list, and an owner's spend. */
function OverviewNumbers({ replies, owner }: { replies: Replies; owner: boolean }): ReactNode {
  const findings = valueOf(replies.findings)?.findings;
  const spend = valueOf(replies.usage)?.spend;
  const all = routePath({ page: "findings", repo: undefined });
  const capped = (findings?.length ?? 0) >= DASHBOARD_LIST_LIMITS.findings;
  const link = (severity?: string) => {
    if (findings === undefined) return <Missing settled={replies.findings} />;
    const listed = findings.filter((one) => severity === undefined || one.severity === severity);
    // The most severe come first, so a list cut off only misses some of its last severity, or less.
    const atLeast =
      capped && (severity === undefined || findings.at(-1)?.severity === severity) ? "+" : "";
    return (
      <LocalLink href={severity === undefined ? all : `${all}?severity=${severity}`}>
        {`${count(listed.length)}${atLeast}`}
      </LocalLink>
    );
  };
  const facts: [string, ReactNode][] = isForbidden(replies.findings)
    ? []
    : [
        ["Open findings", link()],
        ["Blocking", link("blocking")],
        ["Should fix", link("should_fix")],
      ];
  if (spend?.deploymentUsd !== undefined && owner) {
    facts.push([
      "Spent this month",
      <Spent usd={spend.deploymentUsd} cap={spend.caps.monthlyUsd} />,
    ]);
  } else if (spend === undefined && owner && !isForbidden(replies.usage)) {
    facts.push(["Spent this month", <Missing settled={replies.usage} />]);
  }
  return facts.length === 0 ? undefined : <Numbers facts={facts} />;
}

/** What to do first, where nothing has been reviewed yet. */
function StartHere({ me, owner }: { me: Me; owner: boolean }): ReactNode {
  const where = me.repos === 1 ? "the repository" : `one of the ${count(me.repos)} repositories`;
  return (
    <Section title="Start here">
      {me.repos === 0 ? (
        <EmptyState title="Give LGTMoose a repository">
          LGTMoose has no repository you can see yet. Install its GitHub App on one, or ask an owner
          of your organization to, then sign in again.
        </EmptyState>
      ) : (
        <EmptyState title="Open a pull request">
          {`No reviews yet. Open a pull request in ${where} you can see, and its review shows up here.`}
        </EmptyState>
      )}
      {me.multiTenant === true ? (
        <p>
          <RouteLink route={{ page: "welcome" }}>Finish setting up in Welcome</RouteLink>
        </p>
      ) : undefined}
      {me.multiTenant !== true && owner ? (
        <p>
          <RouteLink route={{ page: "settings" }}>Check the settings first</RouteLink>
        </p>
      ) : undefined}
    </Section>
  );
}

/**
 * `owner`: the viewer owns one of the deployment's orgs (`me.ownerOrgs`), the rule the API uses
 * to send the deployment's total. Anyone else never sees its spend: not loading, not on a failed
 * call.
 *
 * Once the list is shown, its lines stay where they are: a slower reply's go under them, in the
 * place of the line that said it was still being checked.
 */
export function Overview({
  loads,
  me,
  owner,
}: {
  loads: OverviewLoads;
  me: Me;
  owner: boolean;
}): ReactNode {
  useFreshDates();
  const { replies, shown, late } = useArrivals(loads);
  if (!shown) {
    return (
      <>
        <PageHeader title="Overview" />
        <p className="muted" aria-busy="true">
          Loading…
        </p>
      </>
    );
  }

  const findings = valueOf(replies.findings)?.findings;
  const runs = valueOf(replies.runs)?.runs;
  const pulls = pullTodos(findings, runs ?? [], me);
  const usageName = owner ? "spend and provider cooldowns" : "provider cooldowns";
  const checks: { name: string; sources: readonly Source[]; todos: Todo[] }[] = [
    {
      name: usageName,
      sources: ["usage"],
      todos: check(usageName, replies.usage, (usage) => usageTodos(usage, me, owner)),
    },
    {
      name: "credentials",
      sources: ["contributors"],
      todos: check("credentials", replies.contributors, credentialTodos),
    },
    {
      // Both, so a pull request is listed once, with all there is to say about it.
      name: "pull requests",
      sources: ["findings", "runs"],
      todos: [
        ...pulls.todos.slice(0, SHOWN),
        ...shouldFixTodos(pulls.shouldFix),
        ...check("open findings", replies.findings, () => []),
        ...check("review runs", replies.runs, () => []),
      ],
    },
    {
      name: "learnings",
      sources: ["learnings"],
      todos: check("learnings", replies.learnings, (reply) => learningTodos(reply.learnings, me)),
    },
  ];
  const isIn = ({ sources }: { sources: readonly Source[] }) =>
    sources.every((source) => replies[source] !== undefined);
  const pending = checks.filter((one) => !isIn(one));
  const todos = checks
    .filter(isIn)
    .flatMap(({ sources, todos: found }) => {
      // When its last reply came after the list was shown; -1 for one that was in it.
      const at = Math.max(...sources.map((source) => late.indexOf(source)));
      return found.map((todo) => ({ todo, at }));
    })
    .sort((a, b) => a.at - b.at || RANKS.indexOf(a.todo.rank) - RANKS.indexOf(b.todo.rank))
    .map(({ todo }) => todo);
  const pullsIn = isIn({ sources: ["findings", "runs"] });

  const nothingYet = findings?.length === 0 && runs?.length === 0;
  const calm = todos.length === 0 && pending.length === 0;
  return (
    <>
      <PageHeader title="Overview" />
      {nothingYet ? <StartHere me={me} owner={owner} /> : undefined}
      {nothingYet && calm ? undefined : (
        <Section title="Needs attention">
          {todos.length === 0 ? undefined : (
            <ul className="todo">
              {todos.map((todo) => (
                <TodoItem key={todo.key} todo={todo} />
              ))}
            </ul>
          )}
          {calm ? <p className="calm">Nothing needs you right now.</p> : undefined}
          {pending.length === 0 && late.length === 0 ? undefined : (
            <p role="status" className="muted">
              {pending.length === 0
                ? "Everything else is checked."
                : `Still checking ${pending.map(({ name }) => name).join(", ")}…`}
            </p>
          )}
          {pullsIn ? (
            <PullNotes
              pulls={pulls.todos.length}
              shouldFix={pulls.shouldFix}
              allRuns={(runs?.length ?? 0) < DASHBOARD_LIST_LIMITS.runs}
            />
          ) : undefined}
        </Section>
      )}
      {nothingYet ? undefined : (
        <>
          <OverviewNumbers replies={replies} owner={owner} />
          {runs === undefined ? undefined : (
            <LatestRuns repo={undefined} runs={{ runs }} count={5} />
          )}
        </>
      )}
    </>
  );
}
