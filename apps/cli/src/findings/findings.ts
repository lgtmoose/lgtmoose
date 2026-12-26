import { parseArgs } from "node:util";
import {
  DASHBOARD_TOKEN_HEADER,
  STACK_NAMES,
  STACK_OUTPUTS,
  type DeployConfig,
} from "@lgtmoose/config";
import {
  agentFindingSchema,
  isOwnFinding,
  agentFindingsMarkdown,
  agentRunSchema,
  blockerText,
  commitShaSchema,
  countsNote,
  decisionCounts,
  decisionLine,
  outcomeLabel,
  plainLine,
  prStateSchema,
  runDecisionSchema,
  runStatusLabel,
  type AgentFinding,
  type AgentRun,
  type PrState,
  type RunDecision,
  type TurnedAwayReason,
  verifyPlanSchema,
} from "@lgtmoose/core";
import { renderVerifyPlan } from "@lgtmoose/summary";
import { z } from "zod";
import type { StackLookup } from "../deploy/aws-cloudformation.js";
import { errorMessage } from "../errors.js";
import { CLI } from "../paths.js";
import {
  DEFAULT_WAIT_MINUTES,
  MAX_WAIT_MINUTES,
  TIMEOUT_EXIT_CODE,
  waitForDecision,
  type Answer,
  type WaitIO,
} from "./wait.js";

export const FINDINGS_HELP = `Usage:
  ${CLI} findings <owner/repo>#<number> [--format md|json|text]
      [--gate [--wait [--head <sha>] [--timeout <minutes>]]]
  ${CLI} findings ack <id> fixed [--org <login>]
  ${CLI} findings ack <id> declined --reason "<why>" [--org <login>]

A pull request's open findings, and answers to them, through the deployment's dashboard API.
This works in shadow mode too, where findings aren't on GitHub. Nothing is posted to GitHub.

  <owner/repo>#<n>  List the PR's open findings, after the PR's latest decision (approve,
                    changes requested or comment, and whether it was in shadow mode). --format
                    md is written for a coding agent: paste it into its prompt. Needs read access
                    to the repository.
                    With --gate, the exit code says whether to stop: 0 when the latest decision
                    approves, at the PR's head; 2 when blocking or should-fix findings hold it;
                    1 otherwise: no decision, one at an older commit, an incomplete review with
                    nothing to fix, or shadow mode. A missing decision, or one on an old commit,
                    never gives 0.
                    With --gate --wait, it asks again, at most every 30 seconds, while there's no
                    decision at the PR's head, then prints and exits as --gate does. It stops at
                    once when the head's newest review failed or waits for a person (a label, a
                    trigger, a credential, a cap), or when the PR is closed, merged, not
                    found, or your token may not read it. A push while it waits: it goes by the new
                    head.
                    Right after a push, give the commit with --head "$(git rev-parse HEAD)":
                    GitHub can show the old head for some seconds, with its old decision.
                    ${TIMEOUT_EXIT_CODE} means the time was up first; Ctrl-C exits 130.
  ack <id> fixed    Say a finding is fixed. The next review checks it again first, and closes it
                    only if the problem is gone.
  ack <id> declined Say it isn't a problem, with --reason. It closes the finding at once, and
                    counts as a decline on its thread would. The PR's author can't decline a
                    blocking or protected finding.

Answering at all, fixed or declined, needs write access to the repository and a token that can
write, such as \`gh auth token\`.

Your GitHub token comes from GITHUB_TOKEN, GH_TOKEN or \`gh auth token\`. GitHub says who you are
and what you can do on the repository; the token isn't kept. You must be a member of the org that
owns it, so the token must be able to read your membership: \`gh auth token\` can, or a classic
token with read:org. One that can write is a classic token with repo (public_repo on a public
repository). A fine-grained token needs the org's Members permission (read) to list, and can't
answer, because GitHub doesn't report its permissions.

Options:
  --format <f>   md (default), json or text
  --gate         Exit 0, 1 or 2 by the latest decision, as above; why goes to stderr
  --wait         With --gate: wait for a decision at the PR's head; progress goes to stderr
  --head <sha>   With --wait: no answer counts until this commit (all 40 characters) has been the
                 PR's head
  --timeout <m>  With --wait: how many minutes at most, from 1 to ${MAX_WAIT_MINUTES} (default: ${DEFAULT_WAIT_MINUTES})
  --reason <r>   declined: why it isn't a problem (required)
  --org <login>  ack: the GitHub organization whose finding it is. Needed on LGTMoose Cloud, where
                 each has its own; refused on a deployment that keeps them together. A listing
                 doesn't take it: the repository says whose it is.
  --url <url>    The dashboard's URL. Default: LGTMOOSE_DASHBOARD_URL, or the deployed
                 ${STACK_NAMES.dashboard} stack's output (docker compose: http://localhost:<port>)
  -h, --help
`;

/** The header the dashboard API reads the token from (`dashboard-findings.ts`). */
export const TOKEN_HEADER = DASHBOARD_TOKEN_HEADER;

export interface FindingsDeps {
  loadConfig(): Promise<DeployConfig | undefined>;
  stacks(region: string): StackLookup;
  env: Readonly<Record<string, string | undefined>>;
  /** A GitHub token, or undefined when there's none. */
  githubToken(): Promise<string | undefined>;
  fetch(url: string, init: RequestInit): Promise<Response>;
  /** What `--wait` waits with. */
  wait: WaitIO;
}

export interface CommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export class UsageError extends Error {}

/** The dashboard couldn't answer for now (the network, a rate limit, a 5xx): it may later. */
class UnavailableError extends UsageError {
  constructor(
    message: string,
    /** The reply's Retry-After, as sent. */
    readonly retryAfter?: string,
  ) {
    super(message);
  }
}

const fail = (message: string, exitCode = 1): CommandResult => ({
  exitCode,
  stdout: "",
  stderr: `${message}\n`,
});

const PR_TARGET = /^([\w.-]+\/[\w.-]+)#(\d+)$/;
const FINDING_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** An https URL, or http on this machine (docker compose), with no path. */
function dashboardOrigin(value: string): string | undefined {
  try {
    const url = new URL(value);
    const local = url.hostname === "localhost" || url.hostname === "127.0.0.1";
    if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) return undefined;
    return url.origin;
  } catch {
    return undefined;
  }
}

export async function dashboardUrl(deps: FindingsDeps, given: string | undefined): Promise<string> {
  const explicit = given ?? deps.env.LGTMOOSE_DASHBOARD_URL;
  if (explicit !== undefined && explicit.trim() !== "") {
    const origin = dashboardOrigin(explicit.trim());
    if (origin === undefined) {
      throw new UsageError(
        "The dashboard URL must be https://, or http://localhost for docker compose.",
      );
    }
    return origin;
  }
  const config = await deps.loadConfig();
  if (config === undefined) {
    throw new UsageError(
      `No config found. Run ${CLI} setup first, or give the dashboard's URL with --url.`,
    );
  }
  const stack = await deps.stacks(config.region).describe(STACK_NAMES.dashboard);
  const url = stack?.outputs[STACK_OUTPUTS.dashboard.dashboardUrl];
  const origin = url === undefined ? undefined : dashboardOrigin(url);
  if (origin === undefined) {
    throw new UsageError(
      `No deployed ${STACK_NAMES.dashboard} stack in ${config.region}. Deploy with the dashboard on, or give its URL with --url.`,
    );
  }
  return origin;
}

const errorReply = z.object({ error: z.string() });

/** Calls the dashboard API with the person's token; a refusal becomes a readable message. */
export async function call(
  deps: FindingsDeps,
  base: string,
  path: string,
  init: { method: "GET" | "POST" | "PUT" | "DELETE"; body?: unknown; signal?: AbortSignal },
): Promise<unknown> {
  const token = await deps.githubToken();
  if (token === undefined) {
    throw new UsageError("No GitHub token: set GITHUB_TOKEN or GH_TOKEN, or sign in with `gh`.");
  }
  const timeout = AbortSignal.timeout(30_000);
  let response: Response;
  let text: string;
  try {
    response = await deps.fetch(`${base}${path}`, {
      method: init.method,
      headers: {
        accept: "application/json",
        [TOKEN_HEADER]: token,
        ...(init.body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
      // Never followed: a redirect would carry the token header to another origin.
      redirect: "error",
      signal: init.signal === undefined ? timeout : AbortSignal.any([timeout, init.signal]),
    });
    text = await response.text();
  } catch (error) {
    throw new UnavailableError(errorMessage(error));
  }
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    body = undefined;
  }
  if (!response.ok) {
    const reason = errorReply.safeParse(body);
    const why = reason.success ? reason.data.error : `HTTP ${response.status}`;
    if (response.status === 401) {
      throw new UsageError(`GitHub didn't accept your token (${why}).`);
    }
    const retryAfter = response.headers.get("retry-after") ?? undefined;
    if (response.status === 429) {
      throw new UnavailableError(
        `The dashboard is busy: wait a moment and try again (${why}).`,
        retryAfter,
      );
    }
    if (response.status === 503) {
      throw new UnavailableError(
        `GitHub couldn't be asked about your access just now: ${why}. Try again.`,
        retryAfter,
      );
    }
    if (response.status >= 500) {
      throw new UnavailableError(`The dashboard refused: ${why}.`, retryAfter);
    }
    throw new UsageError(`The dashboard refused: ${why}.`);
  }
  return body;
}

/**
 * JSON with every control (C0 and C1), format (bidi, zero-width) and line-separator character
 * written as a `\uXXXX` escape, so a terminal never sees one raw. Still the same JSON: these
 * only occur inside strings, where an escape means the same thing. A raw newline is left alone:
 * `JSON.stringify` escapes those in strings, so one in its output is layout.
 */
export function terminalSafeJson(json: string): string {
  return json.replace(
    /[^\P{Cc}\n]|[\p{Cf}\u2028\u2029]/gu,
    // Each UTF-16 half: one above U+FFFF (a tag character) is a surrogate pair, two escapes.
    (char) =>
      Array.from(
        { length: char.length },
        (_, i) => `\\u${char.charCodeAt(i).toString(16).padStart(4, "0")}`,
      ).join(""),
  );
}

/**
 * The PR's latest decision as the findings reply gives it: `known` false when the dashboard gave
 * none at all (one from before it did), so nothing is claimed either way.
 */
interface ReplyDecision {
  known: boolean;
  decision: RunDecision | undefined;
}

/** The findings as a short plain list, for a person at a terminal, after the PR's decision. */
function formatText(
  repo: string,
  number: number,
  findings: readonly AgentFinding[],
  decision: ReplyDecision,
  org: string | undefined,
): string {
  const note = decision.known ? countsNote(decision.decision, findings) : undefined;
  const head = decision.known
    ? `${decisionLine(decision.decision)}\n${note === undefined ? "" : `${note}\n`}`
    : "";
  if (findings.length === 0) return `${head}No open findings on ${repo}#${number}.\n`;
  const lines = findings.map((finding) => {
    const where =
      finding.path === undefined
        ? ""
        : ` ${plainLine(finding.path)}${finding.line === undefined ? "" : `:${finding.line}`}`;
    // With a reason (NIC-1202), it says what a claim waits for; without, it waits for a recheck.
    let claimed = "";
    if (finding.fixClaimedAt !== undefined && finding.blocker === undefined) {
      claimed = " (fixed: waiting for recheck)";
    } else if (finding.fixClaimedAt !== undefined) {
      claimed =
        finding.fixClaimedBy === undefined
          ? " (marked fixed)"
          : ` (marked fixed by ${plainLine(finding.fixClaimedBy)})`;
    }
    const head = `${plainLine(finding.id)}  ${finding.severity}${where}  ${plainLine(finding.title)}${claimed}`;
    if (finding.blocker === undefined) return head;
    const { why, unblock } = blockerText(finding.blocker, org);
    return `${head}\n    Still open: ${why}\n    Who can unblock it: ${unblock}`;
  });
  return `${head}${lines.join("\n")}\n`;
}

/**
 * The PR's latest decision from a findings reply. Null is "none recorded yet"; a missing or
 * unreadable one (a dashboard from before it was given) claims nothing either way.
 */
function replyDecision(reply: { decision?: unknown }): ReplyDecision {
  if (reply.decision === null) return { known: true, decision: undefined };
  const parsed = runDecisionSchema.safeParse(reply.decision);
  return parsed.success
    ? { known: true, decision: parsed.data }
    : { known: false, decision: undefined };
}

/** What `findings --gate` exits with (NIC-1244), and why. */
interface GateResult {
  exitCode: 0 | 1 | 2;
  reason: string;
}

const short = (sha: string) => sha.slice(0, 7);

/**
 * The gate for a coding agent's or CI's loop (NIC-1244): 0 when the latest decision approves at
 * the PR's head, 2 when blocking or should-fix findings hold it there, 1 for anything else. A
 * decision the reply doesn't show to be at the PR's head (none, an older commit, no head given)
 * never gives 0, nor does one in shadow mode or from a review that didn't finish. A review that
 * didn't finish but counted findings to fix still gives 2: fixing them is the next step either way.
 * The counts are the run's, and include what the list never shows (ticket gaps, other reviewers'
 * findings), so they decide. When none of them is listed as open, the reason says that only a new
 * review can clear it: declining a finding makes no new decision.
 */
function gateResult(
  decision: ReplyDecision,
  head: string | undefined,
  prState: PrState | undefined,
  findings: readonly AgentFinding[],
): GateResult {
  const latest = decision.decision;
  if (prState === "not_found") {
    return {
      exitCode: 1,
      reason: "GitHub has no such pull request (an issue's number isn't one)",
    };
  }
  if (prState === "no_permission") {
    return {
      exitCode: 1,
      reason:
        "your token can't read the repository's pull requests: give it the Pull requests permission (read), or use `gh auth token`",
    };
  }
  let also = "";
  if (prState === "closed" || prState === "merged") also = `, and the PR is ${prState}`;
  if (prState === "unreadable") also = ", and the dashboard couldn't read the PR on GitHub";
  if (!decision.known) return { exitCode: 1, reason: "the dashboard gave no decision" };
  if (latest === undefined) return { exitCode: 1, reason: `no decision recorded yet${also}` };
  if (head === undefined) {
    return {
      exitCode: 1,
      reason: `the dashboard ${prState === "unreadable" ? "couldn't read the PR's head on GitHub" : "didn't give the PR's head"}, so the decision may be on an old commit`,
    };
  }
  if (latest.headSha !== head) {
    return {
      exitCode: 1,
      reason: `the latest decision is at ${short(latest.headSha)}, not at the PR's head ${short(head)}${also}`,
    };
  }
  if (latest.shadow) return { exitCode: 1, reason: "the latest decision was in shadow mode" };
  const { blocking, shouldFix } = latest;
  const counted = (blocking ?? 0) > 0 || (shouldFix ?? 0) > 0;
  // A run from before counts were kept that didn't approve: findings were what held it.
  const older = blocking === undefined && latest.holds === undefined;
  if (latest.decision !== "approve" && (counted || older)) {
    const open = findings.filter(
      (finding) => finding.severity !== "nit" && finding.status !== "outdated",
    ).length;
    const what = counted
      ? `counted ${blocking ?? 0} blocking and ${shouldFix ?? 0} should-fix`
      : `${latest.decision === "request_changes" ? "requested changes" : "commented"} without counts`;
    if (open === 0) {
      return {
        exitCode: 2,
        reason: `the latest review at ${short(head)} ${what}; none is listed as open (ticket gaps and declined findings aren't listed). A new review is needed to clear it`,
      };
    }
    return {
      exitCode: 2,
      reason: counted
        ? `${blocking ?? 0} blocking and ${shouldFix ?? 0} should-fix findings hold it at ${short(head)}`
        : `the latest review at ${short(head)} ${what}, and ${open} blocking or should-fix ${open === 1 ? "finding is" : "findings are"} open`,
    };
  }
  if (latest.holds?.includes("incomplete") === true) {
    return { exitCode: 1, reason: "the latest review didn't finish" };
  }
  if (latest.holds?.includes("draft") === true) {
    return {
      exitCode: 1,
      reason: `no finding holds it at ${short(head)}, but it was a draft: LGTMoose decides again once it's marked ready for review`,
    };
  }
  if (latest.holds?.includes("human_approval_required") === true) {
    return {
      exitCode: 1,
      reason: `no finding holds it at ${short(head)}, but a person needs to approve it (gate.human_approval)`,
    };
  }
  if (latest.decision === "approve") {
    return { exitCode: 0, reason: `approved at ${short(head)}` };
  }
  return {
    exitCode: 1,
    reason: `not approved at ${short(head)}, and no blocking or should-fix finding holds it`,
  };
}

/** Turned-away runs that decide nothing about their head: the run before one says how it stands. */
const PASSED_OVER: ReadonlySet<TurnedAwayReason | undefined> = new Set([
  "not_a_trigger",
  "conversation_credentials",
  "credentials_reviewed_head",
  "nothing_to_recheck",
  "full_review_done",
]);
/** Why a head stays unreviewed until a person acts. Waiting for CI (`checks`) isn't one. */
const NEEDS_PERSON: ReadonlySet<TurnedAwayReason | undefined> = new Set([
  "trigger",
  "spend_cap",
  "size_limit",
  "credentials_required",
  "bot_or_fork",
]);

/**
 * Why waiting won't get `head` a decision, from the PR's runs, newest first: its newest review
 * run failed, or was turned away until a person acts. Undefined when one is still to come, or the
 * runs don't say.
 */
function stuck(runs: readonly AgentRun[], head: string): string | undefined {
  const here = runs.filter((run) => run.headSha === head);
  // One that decided since the findings were read shows in the next answer.
  if (here.some((run) => ["queued", "running"].includes(run.status) || run.decision)) {
    return undefined;
  }
  const newest = here.find(
    (run) =>
      run.kind !== "comments" &&
      !["succeeded", "covered"].includes(run.status) &&
      !(run.status === "turned_away" && PASSED_OVER.has(run.turnedAway)),
  );
  if (newest === undefined) return undefined;
  const ended =
    newest.status === "failed" ||
    (newest.status === "turned_away" && NEEDS_PERSON.has(newest.turnedAway));
  return ended ? runStatusLabel(newest) : undefined;
}

/** A PR's runs, newest first; one we can't read is left out rather than shown half-right. */
async function fetchRuns(
  deps: FindingsDeps,
  base: string,
  query: string,
  signal?: AbortSignal,
): Promise<AgentRun[]> {
  const reply = z.object({ runs: z.array(z.unknown()) }).parse(
    await call(deps, base, `/api/runs?${query}`, {
      method: "GET",
      ...(signal === undefined ? {} : { signal }),
    }),
  );
  return reply.runs.flatMap((entry) => {
    const parsed = agentRunSchema.safeParse(entry);
    return parsed.success ? [parsed.data] : [];
  });
}

async function list(
  deps: FindingsDeps,
  target: string,
  format: "md" | "json" | "text",
  url: string | undefined,
  gate: boolean,
  wait: WaitFlags | undefined,
): Promise<CommandResult> {
  const match = PR_TARGET.exec(target);
  if (match === null) throw new UsageError(`Give the pull request as owner/repo#123.`);
  const repo = (match[1] ?? "").toLowerCase();
  const number = Number(match[2]);
  const base = await dashboardUrl(deps, url);
  const query = new URLSearchParams({ repo, pr: String(number) }).toString();
  const ask = async (signal?: AbortSignal) => {
    const reply = z
      .object({
        findings: z.array(z.unknown()),
        decision: z.unknown().optional(),
        // The PR's head (NIC-1244): one we can't read is none.
        headSha: commitShaSchema.optional().catch(undefined),
        // None from an older dashboard; one this version doesn't know is none too.
        prState: prStateSchema.optional().catch(undefined),
        // Several tenants (NIC-2509): an answer must say whose finding it is.
        multiTenant: z.boolean().optional().catch(undefined),
      })
      .parse(
        await call(deps, base, `/api/findings?${query}`, {
          method: "GET",
          ...(signal === undefined ? {} : { signal }),
        }),
      );
    const decision = replyDecision(reply);
    // Only LGTMoose's own: other reviewers' are on GitHub, answered there.
    const findings = reply.findings.flatMap((entry) => {
      const parsed = agentFindingSchema.safeParse(entry);
      return parsed.success && isOwnFinding(parsed.data) ? [parsed.data] : [];
    });
    const org = reply.multiTenant === true ? repo.split("/")[0] : undefined;
    const formats = {
      json: () => {
        // The decision only when the reply gave one we can read: null is "none recorded yet";
        // left out, nothing is claimed (an older dashboard, or one that didn't parse).
        const out = decision.known
          ? { decision: decision.decision ?? null, findings }
          : { findings };
        return `${terminalSafeJson(JSON.stringify(out, null, 2))}\n`;
      },
      text: () => formatText(repo, number, findings, decision, org),
      md: () =>
        agentFindingsMarkdown({
          repo,
          number,
          findings,
          ...(decision.known ? { decision: decision.decision } : {}),
          cli: CLI,
          org,
        }),
    };
    return {
      stdout: formats[format](),
      decision,
      head: reply.headSha,
      prState: reply.prState,
      findings,
    };
  };
  const gated = (listing: Awaited<ReturnType<typeof ask>>) => {
    const { stdout, decision, head, prState, findings } = listing;
    const { exitCode, reason } = gateResult(decision, head, prState, findings);
    return { result: { exitCode, stdout, stderr: `Gate ${exitCode}: ${reason}.\n` }, reason };
  };
  if (!gate) return { exitCode: 0, stdout: (await ask()).stdout, stderr: "" };
  if (wait === undefined) return gated(await ask()).result;

  const { minutes, head: pushed } = wait;
  let shown = pushed === undefined;
  const poll = async (signal: AbortSignal): Promise<Answer> => {
    try {
      const listing = await ask(signal);
      const { decision, head, prState } = listing;
      const { result, reason } = gated(listing);
      shown ||= head === pushed;
      const over = prState === "closed" || prState === "merged";
      if (!shown && pushed !== undefined && head !== undefined) {
        if (over) {
          // Never the old head's result: its decision isn't the pushed commit's.
          const stderr = `Gate 1: the PR is ${prState}, and its head is ${short(head)}, not ${short(pushed)}.\n`;
          const ended = { exitCode: 1, stdout: listing.stdout, stderr };
          return { result: ended, head: pushed, waitingFor: undefined };
        }
        // The head from before the push: `pushed` is the one waited for, so it's no new head later.
        const waitingFor = `GitHub doesn't show ${short(pushed)} as the head yet`;
        return { result, head: pushed, waitingFor };
      }
      // A PR that's over, isn't one or isn't the token's to read, a decision this version can't read, or one at the head:
      // more waiting won't change it.
      const settled =
        over ||
        prState === "not_found" ||
        prState === "no_permission" ||
        (shown && !decision.known) ||
        (head !== undefined && decision.decision?.headSha === head);
      if (settled) return { result, head, waitingFor: undefined };
      if (head === undefined) {
        return { result, head, waitingFor: "the dashboard couldn't read the PR's head on GitHub" };
      }
      const ended = stuck(await fetchRuns(deps, base, query, signal), head);
      if (ended === undefined) return { result, head, waitingFor: reason };
      deps.wait.progress(
        `Not waiting: the newest review run at ${short(head)} ended without a decision (${ended}).\n`,
      );
      return { result, head, waitingFor: undefined };
    } catch (error) {
      if (!(error instanceof UnavailableError)) throw error;
      return { unavailable: error.message, retryAfter: error.retryAfter };
    }
  };
  return waitForDecision(poll, `${repo}#${number}`, minutes, deps.wait);
}

interface WaitFlags {
  minutes: number;
  /** The commit that must have been the PR's head before any answer counts. */
  head: string | undefined;
}

/** What `--wait` was given; undefined without it. */
function waitFlags(values: {
  gate?: boolean | undefined;
  wait?: boolean | undefined;
  timeout?: string | undefined;
  head?: string | undefined;
}): WaitFlags | undefined {
  if (values.wait !== true) {
    if (values.timeout !== undefined) throw new UsageError("--timeout goes with --wait only.");
    if (values.head !== undefined) throw new UsageError("--head goes with --wait only.");
    return undefined;
  }
  if (values.gate !== true) throw new UsageError("--wait goes with --gate only.");
  const head = values.head?.toLowerCase();
  if (head !== undefined && !/^[0-9a-f]{40}$/.test(head)) {
    throw new UsageError(
      "--head is a full 40-character commit SHA, as `git rev-parse HEAD` gives.",
    );
  }
  const given = values.timeout ?? String(DEFAULT_WAIT_MINUTES);
  const minutes = /^\d+$/.test(given) ? Number(given) : 0;
  if (minutes < 1 || minutes > MAX_WAIT_MINUTES) {
    throw new UsageError(`--timeout is whole minutes, from 1 to ${MAX_WAIT_MINUTES}.`);
  }
  return { minutes, head };
}

async function ack(
  deps: FindingsDeps,
  args: readonly string[],
  reason: string | undefined,
  url: string | undefined,
  org: string | undefined,
): Promise<CommandResult> {
  const [rawId, outcome, ...extra] = args;
  const id = rawId?.toLowerCase();
  if (id === undefined || !FINDING_ID.test(id) || extra.length > 0) {
    throw new UsageError(
      `Usage: ${CLI} findings ack <id> fixed|declined [--reason "<why>"] [--org <login>]`,
    );
  }
  if (outcome !== "fixed" && outcome !== "declined") {
    throw new UsageError("Answer with fixed or declined.");
  }
  if (outcome === "declined" && (reason === undefined || reason.trim() === "")) {
    throw new UsageError('A decline needs --reason "<why>".');
  }
  if (outcome === "fixed" && reason !== undefined) {
    throw new UsageError("--reason goes with declined only.");
  }
  const base = await dashboardUrl(deps, url);
  const query = org === undefined ? "" : `?org=${encodeURIComponent(org)}`;
  await call(deps, base, `/api/findings/${id}/ack${query}`, {
    method: "POST",
    body: outcome === "fixed" ? { outcome } : { outcome, reason: reason?.trim() },
  });
  return {
    exitCode: 0,
    stdout:
      outcome === "fixed"
        ? `Marked ${id} fixed. The next review checks it again first, and closes it if the problem is gone.\n`
        : `Declined ${id}.\n`,
    stderr: "",
  };
}

export async function runFindings(
  argv: readonly string[],
  getDeps: () => Promise<FindingsDeps>,
): Promise<CommandResult> {
  let parsed;
  try {
    parsed = parseArgs({
      args: [...argv],
      strict: true,
      allowPositionals: true,
      options: {
        format: { type: "string" },
        reason: { type: "string" },
        org: { type: "string" },
        url: { type: "string" },
        gate: { type: "boolean" },
        wait: { type: "boolean" },
        timeout: { type: "string" },
        head: { type: "string" },
        help: { type: "boolean", short: "h" },
      },
    });
  } catch (error) {
    return fail(`${errorMessage(error)}\n\n${FINDINGS_HELP}`);
  }
  const { values, positionals } = parsed;
  const [first, ...rest] = positionals;
  if (values.help === true || first === undefined) {
    return { exitCode: 0, stdout: FINDINGS_HELP, stderr: "" };
  }
  try {
    if (first === "ack") {
      if (values.format !== undefined) throw new UsageError("--format goes with a listing only.");
      if (values.gate === true) throw new UsageError("--gate goes with a listing only.");
      if (values.wait === true || values.timeout !== undefined || values.head !== undefined) {
        throw new UsageError("--wait, --timeout and --head go with a listing only.");
      }
      return await ack(await getDeps(), rest, values.reason, values.url, values.org);
    }
    if (rest.length > 0) throw new UsageError(`Unexpected: ${rest.join(" ")}`);
    if (values.reason !== undefined) throw new UsageError("--reason goes with ack only.");
    if (values.org !== undefined) {
      throw new UsageError("--org goes with ack only: a listing's repository says whose it is.");
    }
    const format = values.format ?? "md";
    if (format !== "md" && format !== "json" && format !== "text") {
      throw new UsageError("--format is md, json or text.");
    }
    const wait = waitFlags(values);
    return await list(await getDeps(), first, format, values.url, values.gate === true, wait);
  } catch (error) {
    if (error instanceof UsageError) return fail(error.message);
    return fail(errorMessage(error));
  }
}

export const RUNS_HELP = `Usage:
  ${CLI} runs <owner/repo>#<number> [--format text|json]

A pull request's recent review runs, newest first, through the deployment's dashboard API: when
each ran, the commit, the kind of review, how it ended, what it decided (approve, changes
requested or comment), the open findings it counted, its cost, and whether it was in shadow
mode, where nothing is posted to GitHub. A covered, superseded, turned away or failed run decided
nothing. A run its trigger, the wait for CI or a spend cap turned away says which: "turned away:
waiting for a trigger", "turned away: waiting for CI" or "turned away: spend cap".

Your GitHub token and the access it needs are as for \`${CLI} findings\`: read access to the
repository, as a member of the org that owns it.

Options:
  --format <f>   text (default) or json
  --url <url>    The dashboard's URL. Default: LGTMOOSE_DASHBOARD_URL, or the deployed
                 ${STACK_NAMES.dashboard} stack's output (docker compose: http://localhost:<port>)
  -h, --help
`;

/** One run on a line: when, commit, kind, status, decision and counts, cost, shadow. */
function runLine(run: AgentRun): string {
  const decided = run.decision === undefined ? "—" : outcomeLabel(run.decision, false);
  const counts = decisionCounts(run);
  const cost = run.costUsd === undefined ? "" : `  $${run.costUsd.toFixed(2)}`;
  return [
    // When it started, as the dashboard shows it, else when it was queued.
    plainLine(run.startedAt ?? run.createdAt),
    run.headSha.slice(0, 7),
    plainLine(run.kind),
    // A turned-away run says why: "turned away: waiting for CI" (NIC-1221).
    plainLine(runStatusLabel(run)),
    `${decided}${counts === undefined ? "" : ` (${counts})`}`,
  ]
    .join("  ")
    .concat(cost, run.shadow ? "  shadow" : "", `  run ${run.id.slice(0, 8)}`);
}

async function listRuns(
  deps: FindingsDeps,
  target: string,
  format: "text" | "json",
  url: string | undefined,
): Promise<CommandResult> {
  const match = PR_TARGET.exec(target);
  if (match === null) throw new UsageError(`Give the pull request as owner/repo#123.`);
  const repo = (match[1] ?? "").toLowerCase();
  const number = Number(match[2]);
  const base = await dashboardUrl(deps, url);
  const query = new URLSearchParams({ repo, pr: String(number) });
  const runs = await fetchRuns(deps, base, query.toString());
  if (format === "json") {
    return {
      exitCode: 0,
      stdout: `${terminalSafeJson(JSON.stringify(runs, null, 2))}\n`,
      stderr: "",
    };
  }
  const text =
    runs.length === 0
      ? `No review runs on ${repo}#${number}.\n`
      : `${runs.map(runLine).join("\n")}\n`;
  return { exitCode: 0, stdout: text, stderr: "" };
}

export async function runRuns(
  argv: readonly string[],
  getDeps: () => Promise<FindingsDeps>,
): Promise<CommandResult> {
  let parsed;
  try {
    parsed = parseArgs({
      args: [...argv],
      strict: true,
      allowPositionals: true,
      options: {
        format: { type: "string" },
        url: { type: "string" },
        help: { type: "boolean", short: "h" },
      },
    });
  } catch (error) {
    return fail(`${errorMessage(error)}\n\n${RUNS_HELP}`);
  }
  const { values, positionals } = parsed;
  const [target, ...rest] = positionals;
  if (values.help === true || target === undefined) {
    return { exitCode: 0, stdout: RUNS_HELP, stderr: "" };
  }
  try {
    if (rest.length > 0) throw new UsageError(`Unexpected: ${rest.join(" ")}`);
    const format = values.format ?? "text";
    if (format !== "text" && format !== "json") throw new UsageError("--format is text or json.");
    return await listRuns(await getDeps(), target, format, values.url);
  } catch (error) {
    if (error instanceof UsageError) return fail(error.message);
    return fail(errorMessage(error));
  }
}

export const PLAN_HELP = `Usage:
  ${CLI} plan <owner/repo>#<number> [--format md|json]

The verification plan for a pull request's head commit, through the deployment's dashboard API: a
few scenarios to confirm the change works, each with steps and the expected result, marked as
covered by an existing test or manual. It's a suggested plan, never a result: nothing in it was
run, and it doesn't affect the decision. --format md is written for a coding agent, and is the same
plan the summary shows for that commit.

Only on a repository whose \`.lgtmoose.yaml\` at the PR's base has \`verify_plan.enabled: true\`.
This reads the plan stored for the head and never makes one: when there's none yet, it says so
and exits 1. Comment \`@lgtmoose verify-plan\` on the PR, or push, to make one.

Your GitHub token and the access it needs are as for \`${CLI} findings\`: read access to the
repository, as a member of the org that owns it.

Options:
  --format <f>   md (default) or json
  --url <url>    The dashboard's URL. Default: LGTMOOSE_DASHBOARD_URL, or the deployed
                 ${STACK_NAMES.dashboard} stack's output (docker compose: http://localhost:<port>)
  -h, --help
`;

/** Invisible characters out of rendered Markdown, newlines kept: a terminal or agent never sees one raw. */
function terminalSafeText(text: string): string {
  // What `terminalSafeJson` escapes, dropped: control characters but the newline, format
  // characters (zero-width, bidi, tag characters U+E0000-E007F) but the word joiner `inline`
  // puts after `@` and `#`, and the line and paragraph separators. None would show to a person,
  // and a coding agent would read them as hidden text.
  return text.replace(/[^\P{Cc}\n]|[^\P{Cf}\u2060]|[\u2028\u2029]/gu, "");
}

/**
 * The head's verification plan (NIC-1284), as the summary renders it: escaped and capped, under a
 * heading that says it's a suggested plan. No plan yet is exit 1, with how to make one.
 */
async function showPlan(
  deps: FindingsDeps,
  target: string,
  format: "md" | "json",
  url: string | undefined,
): Promise<CommandResult> {
  const match = PR_TARGET.exec(target);
  if (match === null) throw new UsageError(`Give the pull request as owner/repo#123.`);
  const repo = (match[1] ?? "").toLowerCase();
  const number = Number(match[2]);
  const base = await dashboardUrl(deps, url);
  const query = new URLSearchParams({ repo, pr: String(number) });
  const reply = z
    .object({
      headSha: commitShaSchema,
      // Model output, checked again here: one that doesn't validate is none.
      plan: verifyPlanSchema.nullable().catch(null),
    })
    .parse(await call(deps, base, `/api/verify-plan?${query.toString()}`, { method: "GET" }));
  const { headSha, plan } = reply;
  if (plan === null) {
    return fail(
      `No plan yet for ${short(headSha)}; comment \`@lgtmoose verify-plan\` or push to make one.`,
    );
  }
  if (format === "json") {
    return {
      exitCode: 0,
      stdout: `${terminalSafeJson(JSON.stringify({ headSha, plan }, null, 2))}\n`,
      stderr: "",
    };
  }
  const head = `Verification plan for ${repo}#${number} at ${short(headSha)}.`;
  return {
    exitCode: 0,
    stdout: `${terminalSafeText(`${head}\n\n${renderVerifyPlan(plan)}`)}\n`,
    stderr: "",
  };
}

export async function runPlan(
  argv: readonly string[],
  getDeps: () => Promise<FindingsDeps>,
): Promise<CommandResult> {
  let parsed;
  try {
    parsed = parseArgs({
      args: [...argv],
      strict: true,
      allowPositionals: true,
      options: {
        format: { type: "string" },
        url: { type: "string" },
        help: { type: "boolean", short: "h" },
      },
    });
  } catch (error) {
    return fail(`${errorMessage(error)}\n\n${PLAN_HELP}`);
  }
  const { values, positionals } = parsed;
  const [target, ...rest] = positionals;
  if (values.help === true || target === undefined) {
    return { exitCode: 0, stdout: PLAN_HELP, stderr: "" };
  }
  try {
    if (rest.length > 0) throw new UsageError(`Unexpected: ${rest.join(" ")}`);
    const format = values.format ?? "md";
    if (format !== "md" && format !== "json") throw new UsageError("--format is md or json.");
    return await showPlan(await getDeps(), target, format, values.url);
  } catch (error) {
    if (error instanceof UsageError) return fail(error.message);
    return fail(errorMessage(error));
  }
}
