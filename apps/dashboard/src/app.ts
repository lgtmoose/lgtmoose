import {
  agentFindingsMarkdown,
  blockerText,
  countsNote,
  decisionCounts,
  decisionLine,
  isOwnFinding,
  outcomeLabel,
  runStatusLabel,
  type AgentFinding,
  type RunDecision,
  type RunOutcome,
} from "@lgtmoose/core/agent-markdown";
import { el, replace, table } from "./dom.js";
import { waitingSection, type Waiting } from "./waiting.js";
import {
  answerRefusal,
  answerState,
  authLabel,
  count,
  DECLINE_REASON_LIMIT,
  expiryLabel,
  lastUseLabel,
  NOT_HERE,
  runsOnLabel,
  refillAfter,
  removeConfirmText,
  sameView,
  tokenChangeMessage,
  tokenFormState,
  tokenInputAttributes,
  tokenRefusal,
  tokenSubmission,
  declineReasonProblem,
  findingsQuery,
  duration,
  LEARNING_STATUSES,
  learningRefusal,
  money,
  parseRoute,
  percent,
  pullRequestUrl,
  reviewCommentUrl,
  routeHash,
  runProvidersLabel,
  severityLabel,
  signInMessage,
  when,
  type LearningStatus,
  type Route,
} from "./format.js";

/**
 * The dashboard (NIC-840): open findings, review runs, learnings, provider usage and acceptance
 * for the repositories the signed-in person can see. Every call goes to /api on this same origin; the session is an HttpOnly cookie
 * this script never sees.
 */

interface Me {
  login: string;
  orgs: string[];
  repos: number;
  writeRepos: number;
  ownerOrgs: string[];
  expiresAt: string;
}

interface Learning {
  id: string;
  status: LearningStatus;
  kind: string;
  category: string | undefined;
  scope: string;
  org: string;
  repo: string | undefined;
  text: string;
  author: string;
  sourceRepo: string;
  sourcePr: number;
  hits: number;
  createdAt: string;
  lastUsedAt: string | undefined;
  retiredAt: string | undefined;
}

interface ProviderUse {
  providerId: string;
  batches: number;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  limitHits: number;
  fallbacks: number;
}

/** This month's estimated spend against the deploy config's caps (NIC-1079). */
interface Spend {
  month: string;
  caps: {
    monthlyUsd?: number;
    perRepoMonthlyUsd?: number;
    prCostPerDayUsd?: number;
    prRunsPerDay?: number;
  };
  /** Only for an owner of one of the deployment's orgs. */
  deploymentUsd?: number;
  repos: { repo: string; usd: number }[];
}

interface Cooldown {
  providerId: string;
  until: string;
  reason: string;
}

interface CategoryReport {
  category: string;
  protected: boolean;
  findings: number;
  fixed: number;
  declined: number;
  disputed: number;
  thumbsUp: number;
  thumbsDown: number;
  accepted: number;
  rejected: number;
  acceptance: number | null;
  flagged: boolean;
}

interface DeclinedFinding {
  repo: string;
  prNumber: number;
  path: string;
  line: number;
  category: string;
  severity: string;
  title: string;
}

interface FeedbackReport {
  generatedAt: string;
  windowDays: number;
  threshold: number;
  minSamples: number;
  categories: CategoryReport[];
  declined: DeclinedFinding[];
}

interface RepoSummary {
  repo: string;
  openFindings: number;
  blocking: number;
  lastRunAt: string | undefined;
}

/** One finding as `/api/findings` lists it: the agent markdown's fields, and the page's. */
interface Finding extends AgentFinding {
  source: "self" | "bot" | "human" | "verify";
  sourceLogin: string | undefined;
  /** Whether the page offers Fixed and Decline: a hint only, the answer route checks. */
  canAnswer?: boolean;
  /** Whether it can take Fixed: on a line of a file, either side, which a recheck can check. */
  recheckable?: boolean;
}

interface Run {
  id: string;
  repo: string;
  number: number;
  headSha: string;
  kind: string;
  status: string;
  /** Why a turned-away run never reviewed (NIC-1221); absent for any other run. */
  turnedAway?: string | undefined;
  costUsd: number | undefined;
  filesDone: number;
  filesTotal: number | undefined;
  /** The deployment's providers that ran it; never the PR author's own credential. */
  providers: string[];
  /**
   * The PR author's personal providers that ran it on their credential (NIC-1335): only for org
   * owners and the author.
   */
  personalProviders?: string[] | undefined;
  /** Whether the author's credential ran batches `personalProviders` doesn't name. */
  authorCredential?: boolean | undefined;
  startedAt: string | undefined;
  finishedAt: string | undefined;
  createdAt: string;
  /** What it decided (NIC-1145); absent for a run that decided nothing (covered, failed). */
  decision?: RunOutcome | undefined;
  blocking?: number | undefined;
  shouldFix?: number | undefined;
  nits?: number | undefined;
  /** In shadow mode; absent for a run that decided nothing. */
  shadow?: boolean | undefined;
}

class SignedOut extends Error {}

async function api<T>(path: string): Promise<T> {
  const response = await fetch(path, {
    credentials: "same-origin",
    headers: { accept: "application/json" },
  });
  if (response.status === 401) throw new SignedOut();
  if (!response.ok) throw new Error(`The dashboard API answered ${response.status}.`);
  return (await response.json()) as T;
}

/** A change the API makes: same origin, JSON, and the session cookie. */
async function post(
  path: string,
  payload: Record<string, unknown> = {},
): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await fetch(path, {
    method: "POST",
    credentials: "same-origin",
    headers: { accept: "application/json", "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  if (response.status === 401) throw new SignedOut();
  const body = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  return { status: response.status, body };
}

const main = () => document.getElementById("main") as HTMLElement;

function link(route: Route, text: string): HTMLAnchorElement {
  return el("a", { href: routeHash(route) }, text);
}

function prLink(repo: string, number: number): Node {
  const url = pullRequestUrl(repo, number);
  return url === undefined
    ? document.createTextNode(`#${number}`)
    : el("a", { href: url, rel: "noopener noreferrer" }, `${repo}#${number}`);
}

function renderNav(me: Me | undefined): void {
  const nav = document.getElementById("nav") as HTMLElement;
  const account = document.getElementById("account") as HTMLElement;
  if (me === undefined) {
    replace(nav);
    replace(account);
    return;
  }
  replace(
    nav,
    link({ page: "repos" }, "Repositories"),
    link({ page: "findings", repo: undefined }, "Open findings"),
    link({ page: "runs", repo: undefined }, "Review runs"),
    link({ page: "learnings", status: "pending" }, "Learnings"),
    link({ page: "bootstrap" }, "Learn from history"),
    link({ page: "usage" }, "Usage"),
    link({ page: "acceptance" }, "Acceptance"),
    link({ page: "contributors" }, "Contributors"),
  );
  const signOut = el("button", { type: "button" }, "Sign out");
  signOut.addEventListener("click", () => {
    void fetch("/api/auth/logout", {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json" },
      body: "{}",
    }).finally(() => {
      window.location.hash = "#/signed-out";
      window.location.reload();
    });
  });
  replace(account, el("span", { class: "muted" }, `${me.login} `), signOut);
}

function renderSignIn(error: string | undefined): void {
  const message = signInMessage(error);
  replace(
    main(),
    el("h1", {}, "LGTMoose"),
    message === undefined ? undefined : el("p", { role: "alert" }, message),
    el("p", {}, el("a", { href: "/api/auth/login" }, "Sign in with GitHub")),
    el(
      "p",
      { class: "muted" },
      "Only members of the organizations this LGTMoose reviews for can sign in. You see the repositories you can see on GitHub.",
    ),
  );
}

async function renderRepos(): Promise<void> {
  const { repos } = await api<{ repos: RepoSummary[] }>("/api/repos");
  replace(
    main(),
    el("h1", {}, "Repositories"),
    repos.length === 0
      ? el("p", { class: "muted" }, "No reviews yet in the repositories you can see.")
      : table(
          ["Repository", "Open findings", "Blocking", "Last review", ""],
          repos.map((repo) => [
            repo.repo,
            el("span", { class: "num" }, String(repo.openFindings)),
            el("span", { class: repo.blocking > 0 ? "sev-blocking" : "" }, String(repo.blocking)),
            when(repo.lastRunAt),
            el(
              "span",
              {},
              link({ page: "findings", repo: repo.repo }, "Findings"),
              " · ",
              link({ page: "runs", repo: repo.repo }, "Runs"),
            ),
          ]),
        ),
  );
}

type Answer = { outcome: "fixed" } | { outcome: "declined"; reason: string };

/**
 * Sends an answer. On success it updates only this finding's row (`done`), never the whole page,
 * so another finding's answer in flight, its message and a reason being typed are left alone.
 * Otherwise it says why in `status`.
 */
async function sendAnswer(
  finding: Finding,
  payload: Answer,
  status: HTMLElement,
  controls: readonly (HTMLButtonElement | HTMLTextAreaElement)[],
  done: (outcome: Answer["outcome"]) => void,
): Promise<void> {
  for (const control of controls) control.disabled = true;
  try {
    const { status: code, body } = await post(
      `/api/findings/${encodeURIComponent(finding.id)}/ack`,
      payload,
    );
    if (code === 200) {
      done(payload.outcome);
      return undefined;
    }
    replace(status, answerRefusal(code, typeof body.error === "string" ? body.error : undefined));
  } catch (error) {
    if (error instanceof SignedOut) return render();
    replace(status, error instanceof Error ? error.message : "Something went wrong.");
  }
  for (const control of controls) control.disabled = false;
  return undefined;
}

/**
 * Fixed and Decline for one of LGTMoose's findings (NIC-1142). Fixed doesn't close it: the next
 * review's recheck does, if the problem is gone. Decline asks for a reason and closes it at once.
 */
function answerControls(
  finding: Finding,
  answered: (outcome: Answer["outcome"]) => void,
): HTMLElement {
  const status = el("span", { role: "status", class: "muted" });
  const fixed = el("button", { type: "button" }, "Fixed");
  const decline = el("button", { type: "button" }, "Decline");
  const form = el("div", { class: "decline", hidden: "" });
  // No maxlength: a pasted reason is never cut short. `declineReasonProblem` refuses one that's
  // too long, by the same trimmed length the counter shows.
  const reason = el("textarea", {
    rows: "3",
    "aria-label": "Why this isn't a problem",
    placeholder: "Why this isn't a problem",
  });
  const counter = el("span", { class: "muted" }, `0 / ${DECLINE_REASON_LIMIT}`);
  const send = el("button", { type: "button" }, "Send decline");
  const cancel = el("button", { type: "button" }, "Cancel");
  form.append(reason, el("div", {}, send, " ", cancel, " ", counter));
  const showLength = (): void => {
    const length = reason.value.trim().length;
    replace(
      counter,
      length > DECLINE_REASON_LIMIT
        ? el("span", { class: "sev-blocking" }, `${length} / ${DECLINE_REASON_LIMIT}: too long`)
        : `${length} / ${DECLINE_REASON_LIMIT}`,
    );
  };
  reason.addEventListener("input", showLength);
  // Every control for this finding, all held while either answer is being sent.
  const controls = [fixed, decline, send, cancel, reason];
  const container = el("div", { class: "answer" });
  const done = (outcome: Answer["outcome"]): void => {
    answered(outcome);
    replace(
      container,
      el(
        "p",
        { class: "muted" },
        outcome === "fixed"
          ? "Fixed: waiting for recheck. The next review checks it again."
          : "Declined: it no longer counts.",
      ),
    );
  };
  fixed.addEventListener("click", () => {
    void sendAnswer(finding, { outcome: "fixed" }, status, controls, done);
  });
  decline.addEventListener("click", () => {
    form.hidden = false;
    reason.focus();
  });
  cancel.addEventListener("click", () => {
    form.hidden = true;
    replace(status);
  });
  send.addEventListener("click", () => {
    const problem = declineReasonProblem(reason.value);
    if (problem !== undefined) {
      replace(status, problem);
      return;
    }
    void sendAnswer(
      finding,
      { outcome: "declined", reason: reason.value.trim() },
      status,
      controls,
      done,
    );
  });
  // Fixed only where a recheck can check it: the API refuses a claim on anything else.
  const canClaim = finding.recheckable === true;
  container.append(
    el("div", {}, canClaim ? fixed : undefined, canClaim ? " " : undefined, decline),
    form,
    status,
  );
  return container;
}

/** Copies `text`; where the Clipboard API isn't allowed, shows it selected to copy by hand. */
function copyButton(label: string, text: () => string, status: HTMLElement): HTMLButtonElement {
  const button = el("button", { type: "button" }, label);
  button.addEventListener("click", () => {
    const value = text();
    const fallback = () => {
      const area = el("textarea", { rows: "12", readonly: "", class: "copy" });
      area.value = value;
      replace(status, "Select all and copy:", area);
      area.focus();
      area.select();
    };
    if (navigator.clipboard === undefined) {
      fallback();
      return;
    }
    navigator.clipboard.writeText(value).then(
      () => replace(status, "Copied."),
      () => fallback(),
    );
  });
  return button;
}

async function renderFindings(
  repo: string | undefined,
  pr: number | undefined,
  login: string,
): Promise<void> {
  const reply = await api<{ findings: Finding[]; decision?: RunDecision | null }>(
    `/api/findings${findingsQuery(repo, pr)}`,
  );
  const { findings } = reply;
  const onePr = repo !== undefined && pr !== undefined;
  // One PR's latest decision (NIC-1145): null when none is recorded; absent from an older API.
  const knowsDecision = reply.decision !== undefined;
  const decision = reply.decision ?? undefined;
  // Answers given on this page, so Copy for agent matches what the page now shows without
  // fetching the list again: a declined finding is left out, a fixed one is marked claimed.
  const declined = new Set<string>();
  // `state` is the row's earlier answer line, which the new answer replaces.
  const answered = (finding: Finding, state: HTMLElement) => (outcome: Answer["outcome"]) => {
    replace(state);
    if (outcome === "declined") {
      declined.add(finding.id);
      return;
    }
    // As the API records it: the claim is now this person's.
    finding.fixClaimedAt = new Date().toISOString();
    finding.fixClaimedBy = login;
    // No run has looked at this claim yet (NIC-1202): the API gives no reason until one has.
    delete finding.blocker;
  };
  const copied = el("div", { role: "status", class: "muted" });
  let heading = "Open findings";
  if (onePr) heading = `Findings on ${repo}#${pr}`;
  else if (repo !== undefined) heading = `Open findings in ${repo}`;
  replace(
    main(),
    el("h1", {}, heading),
    onePr && knowsDecision
      ? el(
          "p",
          {},
          el("strong", {}, decisionLine(decision)),
          " ",
          link({ page: "runs", repo, pr }, "All runs"),
        )
      : undefined,
    onePr && knowsDecision && countsNote(decision, findings) !== undefined
      ? el("p", { class: "muted" }, countsNote(decision, findings))
      : undefined,
    onePr
      ? el(
          "p",
          {},
          copyButton(
            "Copy for agent",
            // The same markdown as `lgtmoose findings <repo>#<pr> --format md`.
            () =>
              agentFindingsMarkdown({
                repo,
                number: pr,
                findings: findings.filter((finding) => !declined.has(finding.id)),
                ...(knowsDecision ? { decision } : {}),
              }),
            copied,
          ),
          " ",
          link({ page: "findings", repo }, `All of ${repo}`),
          copied,
        )
      : undefined,
    onePr
      ? el(
          "p",
          { class: "muted" },
          "Fixed doesn't close a finding: the next review checks it again and closes it if the problem is gone. Decline closes it at once, with your reason; a pull request's author can't decline a blocking or protected finding. Answering needs write access to the repository.",
        )
      : undefined,
    findings.length === 0
      ? el("p", { class: "muted" }, "No open findings.")
      : table(
          ["Severity", "Pull request", "Where", "Finding", "Raised by", ""],
          findings.map((finding) => {
            const said = answerState(finding);
            // Why it can't close yet, and who can unblock it (NIC-1202): the CLI's words.
            const blocker =
              finding.blocker === undefined ? undefined : blockerText(finding.blocker);
            const state = el(
              "div",
              {},
              said === undefined ? undefined : el("p", { class: "muted" }, said),
              blocker === undefined
                ? undefined
                : el(
                    "p",
                    { class: "blocker" },
                    el("strong", {}, "Still open: "),
                    blocker.why,
                    " ",
                    el("strong", {}, "Who can unblock it: "),
                    blocker.unblock,
                  ),
            );
            return [
              el("span", { class: `sev-${finding.severity}` }, severityLabel(finding.severity)),
              // The PR view lists only LGTMoose's own, so only those link to it.
              onePr || !isOwnFinding(finding)
                ? prLink(finding.repo, finding.number)
                : el(
                    "span",
                    {},
                    prLink(finding.repo, finding.number),
                    " ",
                    link(
                      { page: "findings", repo: finding.repo, pr: finding.number },
                      "Just this PR",
                    ),
                  ),
              finding.path === undefined
                ? "—"
                : `${finding.path}${finding.line === undefined ? "" : `:${finding.line}`}${finding.status === "outdated" ? " (changed since)" : ""}`,
              el(
                "div",
                {},
                el("strong", {}, finding.title),
                el("span", { class: "muted" }, ` (${finding.ruleCategory})`),
                el("pre", { class: "body" }, finding.body),
              ),
              isOwnFinding(finding) ? "LGTMoose" : (finding.sourceLogin ?? finding.source),
              el(
                "div",
                {},
                state,
                onePr && finding.canAnswer === true
                  ? answerControls(finding, answered(finding, state))
                  : undefined,
              ),
            ];
          }),
        ),
  );
}

/** A run's decision for its row (NIC-1145): "Comment (shadow)" and its counts, or "—". */
function decisionCell(run: Run): HTMLElement | string {
  if (run.decision === undefined) return "—";
  const counts = decisionCounts(run);
  return el(
    "div",
    {},
    el("span", {}, outcomeLabel(run.decision, run.shadow === true)),
    counts === undefined ? undefined : el("div", { class: "muted" }, counts),
  );
}

async function renderRuns(repo: string | undefined, pr: number | undefined): Promise<void> {
  const { runs } = await api<{ runs: Run[] }>(`/api/runs${findingsQuery(repo, pr)}`);
  const onePr = repo !== undefined && pr !== undefined;
  let heading = "Review runs";
  if (onePr) heading = `Review runs on ${repo}#${pr}`;
  else if (repo !== undefined) heading = `Review runs in ${repo}`;
  replace(
    main(),
    el("h1", {}, heading),
    onePr
      ? el(
          "p",
          {},
          link({ page: "findings", repo, pr }, "Findings on this PR"),
          " ",
          link({ page: "runs", repo }, `All of ${repo}`),
        )
      : undefined,
    runs.length === 0
      ? el("p", { class: "muted" }, "No review runs yet.")
      : table(
          [
            "Started",
            "Pull request",
            "Kind",
            "Status",
            "Decision",
            "Files",
            "Took",
            "Cost",
            "Providers",
          ],
          runs.map((run) => [
            when(run.startedAt ?? run.createdAt),
            onePr
              ? prLink(run.repo, run.number)
              : el(
                  "span",
                  {},
                  prLink(run.repo, run.number),
                  " ",
                  link({ page: "runs", repo: run.repo, pr: run.number }, "Just this PR"),
                ),
            run.kind,
            // A turned-away run says why: "turned away: waiting for CI" (NIC-1221).
            runStatusLabel(run),
            decisionCell(run),
            run.filesTotal === undefined
              ? String(run.filesDone)
              : `${run.filesDone}/${run.filesTotal}`,
            duration(run.startedAt, run.finishedAt),
            money(run.costUsd),
            runProvidersLabel(run),
          ]),
        ),
  );
}

const STATUS_HEADINGS: Record<LearningStatus, string> = {
  pending: "Learnings waiting for approval",
  active: "Active learnings",
  retired: "Retired learnings",
};

/** Approve or reject (retire) one learning, then show the list again or say why not. */
function learningButton(
  learning: Learning,
  action: "approve" | "reject",
  status: HTMLElement,
): HTMLButtonElement {
  const button = el("button", { type: "button" }, action === "approve" ? "Approve" : "Reject");
  button.addEventListener("click", () => {
    button.disabled = true;
    void post(`/api/learnings/${encodeURIComponent(learning.id)}/${action}`)
      .then(({ status: code, body }) => {
        if (code === 200) return render();
        const reason = typeof body.error === "string" ? body.error : undefined;
        replace(status, learningRefusal(code, reason));
        button.disabled = false;
        return undefined;
      })
      .catch((error: unknown) => {
        if (error instanceof SignedOut) return render();
        replace(status, error instanceof Error ? error.message : "Something went wrong.");
        button.disabled = false;
        return undefined;
      });
  });
  return button;
}

/** What LGTMoose learned lately (NIC-1081): new learnings, and ones a decline wasn't covered by. */
function learningActivity(activity: {
  days: number;
  learned: Learning[];
  notFollowed: (Learning & { notFollowed: number })[];
}): HTMLElement[] {
  // Untrusted text: always a text node, preformatted so nothing is reflowed into markup.
  const text = (learning: Learning) => el("pre", { class: "body" }, learning.text);
  const where = (learning: Learning) => `${learning.repo ?? learning.org} (${learning.scope})`;
  return [
    el("h2", {}, `Learned in the last ${activity.days} days`),
    activity.learned.length === 0
      ? el("p", { class: "muted" }, "Nothing new.")
      : table(
          ["Learning", "Applies to", "Status", "From"],
          activity.learned.map((learning) => [
            text(learning),
            where(learning),
            learning.status,
            el(
              "span",
              {},
              `${learning.author} in `,
              prLink(learning.sourceRepo, learning.sourcePr),
            ),
          ]),
        ),
    el("h2", {}, "Learnings not followed"),
    el(
      "p",
      { class: "muted" },
      `Active learnings that were in a review's prompt, yet a finding of their category was declined anyway, in the last ${activity.days} days. Sharpen the text with a new learning, or reject one that no longer holds.`,
    ),
    activity.notFollowed.length === 0
      ? el("p", { class: "muted" }, "None.")
      : table(
          ["Learning", "Applies to", "Not followed"],
          activity.notFollowed.map((learning) => [
            text(learning),
            where(learning),
            count(learning.notFollowed),
          ]),
        ),
  ];
}

async function renderLearnings(status: LearningStatus): Promise<void> {
  const [{ learnings }, activity] = await Promise.all([
    api<{ learnings: Learning[] }>(`/api/learnings?status=${encodeURIComponent(status)}`),
    api<{ days: number; learned: Learning[]; notFollowed: (Learning & { notFollowed: number })[] }>(
      "/api/learnings/activity",
    ),
  ]);
  const tabs = el(
    "p",
    {},
    ...LEARNING_STATUSES.flatMap((each, index) => [
      index === 0 ? undefined : " · ",
      each === status ? el("strong", {}, each) : link({ page: "learnings", status: each }, each),
    ]),
  );
  replace(
    main(),
    el("h1", {}, STATUS_HEADINGS[status]),
    tabs,
    el(
      "p",
      { class: "muted" },
      "Approving needs write access to the repository, or owning the organization for an org-wide learning, as GitHub said when you signed in. Rejecting retires a learning; its history stays.",
    ),
    learnings.length === 0
      ? el("p", { class: "muted" }, "None.")
      : table(
          ["Learning", "Applies to", "Kind", "From", "Used", status === "retired" ? "Retired" : ""],
          learnings.map((learning) => {
            const message = el("span", { role: "status", class: "muted" });
            const actions =
              status === "retired"
                ? when(learning.retiredAt)
                : el(
                    "span",
                    {},
                    status === "pending" ? learningButton(learning, "approve", message) : undefined,
                    " ",
                    learningButton(learning, "reject", message),
                    " ",
                    message,
                  );
            return [
              // Untrusted: always a text node, and preformatted so nothing is reflowed into markup.
              el("pre", { class: "body" }, learning.text),
              `${learning.repo ?? learning.org} (${learning.scope})`,
              learning.category === undefined
                ? learning.kind
                : `${learning.kind}, ${learning.category}`,
              el(
                "span",
                {},
                `${learning.author} in `,
                prLink(learning.sourceRepo, learning.sourcePr),
              ),
              `${count(learning.hits)}${learning.lastUsedAt === undefined ? "" : `, last ${when(learning.lastUsedAt)}`}`,
              actions,
            ];
          }),
        ),
    ...learningActivity(activity),
  );
}

interface Bootstrap {
  id: string;
  repo: string;
  status: string;
  requestedBy: string;
  prsRead: number;
  commentsRead: number;
  proposed: number;
  costUsd: number;
  capped: boolean;
  error: string | undefined;
  createdAt: string;
  finishedAt: string | undefined;
}

type BootstrapSource = { pr: number; commentId: number; path?: string } | { file: string };

interface BootstrapItem {
  bootstrapId: string;
  learning: Learning;
  sources: BootstrapSource[];
}

/** A button that POSTs `path`, then shows the page again or says why not. */
function actionButton(label: string, path: string, status: HTMLElement): HTMLButtonElement {
  const button = el("button", { type: "button" }, label);
  button.addEventListener("click", () => {
    button.disabled = true;
    void post(path)
      .then(({ status: code, body }) => {
        if (code >= 200 && code < 300) return render();
        replace(
          status,
          code === 409
            ? "One is already waiting or running for this repository."
            : learningRefusal(code, typeof body.error === "string" ? body.error : undefined),
        );
        button.disabled = false;
        return undefined;
      })
      .catch((error: unknown) => {
        if (error instanceof SignedOut) return render();
        replace(status, error instanceof Error ? error.message : "Something went wrong.");
        button.disabled = false;
        return undefined;
      });
  });
  return button;
}

/** Where a proposed learning came from: links to the review comments, or the file it read. */
function sourcesOf(repo: string, sources: readonly BootstrapSource[]): HTMLElement {
  return el(
    "span",
    {},
    ...sources.flatMap((source, index) => {
      const separator = index === 0 ? undefined : ", ";
      if ("file" in source) return [separator, el("code", {}, source.file)];
      const url = reviewCommentUrl(repo, source.pr, source.commentId, source.path !== undefined);
      return [
        separator,
        url === undefined
          ? `#${source.pr}`
          : el("a", { href: url, rel: "noopener noreferrer" }, `#${source.pr}`),
      ];
    }),
  );
}

/**
 * Learning from review history (NIC-1080): start a bootstrap for a repository you can write to,
 * follow the bootstraps, and approve or reject what they proposed, one by one or all at once.
 */
async function renderBootstrap(): Promise<void> {
  const data = await api<{
    enabled: boolean;
    bootstraps: Bootstrap[];
    items: BootstrapItem[];
    writeRepos?: string[];
    defaults?: { maxPrs: number };
    /** Why none can start in this deployment (only personal providers). */
    refusal?: string;
  }>("/api/bootstraps");
  if (!data.enabled) {
    replace(
      main(),
      el("h1", {}, "Learn from history"),
      el("p", { class: "muted" }, "Not available in this deployment."),
    );
    return;
  }
  const status = el("p", { role: "status", class: "muted" });
  const byBootstrap = new Map<string, BootstrapItem[]>();
  for (const item of data.items) {
    byBootstrap.set(item.bootstrapId, [...(byBootstrap.get(item.bootstrapId) ?? []), item]);
  }
  const repoOf = new Map(data.bootstraps.map((bootstrap) => [bootstrap.id, bootstrap.repo]));
  // Where to start one: nowhere in a deployment that can't run them, else your writable repos.
  let starts: HTMLElement;
  if (data.refusal !== undefined) starts = el("p", { class: "muted" }, data.refusal);
  else
    starts =
      (data.writeRepos ?? []).length === 0
        ? el("p", { class: "muted" }, "You need write access to a repository to start one.")
        : table(
            ["Repository", ""],
            (data.writeRepos ?? []).map((repo) => [
              repo,
              el(
                "span",
                {},
                actionButton(
                  "Learn from history",
                  `/api/bootstraps?repo=${encodeURIComponent(repo)}`,
                  status,
                ),
                " ",
                actionButton(
                  "Read older PRs",
                  `/api/bootstraps?repo=${encodeURIComponent(repo)}&resume=1`,
                  status,
                ),
              ),
            ]),
          );
  replace(
    main(),
    el("h1", {}, "Learn from history"),
    el(
      "p",
      { class: "muted" },
      `Reads the review comments of a repository's last ${data.defaults?.maxPrs ?? 200} merged pull requests, by people with write access, and proposes the team's rules as learnings. Nothing is used until someone with write access approves it. It spends model time, up to the deployment's cap.`,
    ),
    status,
    starts,
    el("h2", {}, "Bootstraps"),
    data.bootstraps.length === 0
      ? el("p", { class: "muted" }, "None yet. The reconciler starts one within its interval.")
      : table(
          ["Asked", "Repository", "By", "Status", "PRs", "Comments", "Proposed", "Cost"],
          data.bootstraps.map((bootstrap) => [
            when(bootstrap.createdAt),
            bootstrap.repo,
            bootstrap.requestedBy,
            bootstrap.error === undefined
              ? `${bootstrap.status}${bootstrap.capped ? " (cost cap reached)" : ""}`
              : el(
                  "span",
                  {},
                  `${bootstrap.status}: `,
                  el("span", { class: "muted" }, bootstrap.error),
                ),
            count(bootstrap.prsRead),
            count(bootstrap.commentsRead),
            count(bootstrap.proposed),
            money(bootstrap.costUsd),
          ]),
        ),
    el("h2", {}, "Waiting for approval"),
    byBootstrap.size === 0
      ? el("p", { class: "muted" }, "Nothing waiting.")
      : el(
          "div",
          {},
          ...[...byBootstrap.entries()].map(([id, items]) => {
            const repo = repoOf.get(id) ?? items[0]?.learning.repo ?? "";
            const message = el("span", { role: "status", class: "muted" });
            return el(
              "section",
              {},
              el(
                "p",
                {},
                el("strong", {}, `${repo}: ${items.length} proposed`),
                " ",
                actionButton(
                  "Approve all",
                  `/api/bootstraps/${encodeURIComponent(id)}/approve`,
                  message,
                ),
                " ",
                actionButton(
                  "Reject all",
                  `/api/bootstraps/${encodeURIComponent(id)}/reject`,
                  message,
                ),
                " ",
                message,
              ),
              table(
                ["Learning", "Applies to", "Kind", "From", ""],
                items.map((item) => {
                  const one = el("span", { role: "status", class: "muted" });
                  return [
                    // Untrusted: always a text node, preformatted.
                    el("pre", { class: "body" }, item.learning.text),
                    `${item.learning.repo ?? item.learning.org} (${item.learning.scope})`,
                    item.learning.category === undefined
                      ? item.learning.kind
                      : `${item.learning.kind}, ${item.learning.category}`,
                    sourcesOf(repo, item.sources),
                    el(
                      "span",
                      {},
                      learningButton(item.learning, "approve", one),
                      " ",
                      learningButton(item.learning, "reject", one),
                      " ",
                      one,
                    ),
                  ];
                }),
              ),
            );
          }),
        ),
  );
}

async function renderUsage(): Promise<void> {
  const { days, providers, cooldowns, spend } = await api<{
    days: number;
    providers: ProviderUse[];
    cooldowns: Cooldown[];
    spend: Spend;
  }>("/api/usage");
  replace(
    main(),
    el("h1", {}, "Provider usage"),
    el("p", { class: "muted" }, `Review batches in your repositories over the last ${days} days.`),
    providers.length === 0
      ? el("p", { class: "muted" }, "No provider use yet.")
      : table(
          [
            "Provider",
            "Batches",
            "Input tokens",
            "Output tokens",
            "Cost",
            "Limit hits",
            "Fell back",
          ],
          providers.map((use) => [
            use.providerId,
            count(use.batches),
            count(use.inputTokens),
            count(use.outputTokens),
            money(use.costUsd),
            el("span", { class: use.limitHits > 0 ? "sev-should_fix" : "" }, count(use.limitHits)),
            count(use.fallbacks),
          ]),
        ),
    ...spendSection(spend),
    el("h2", {}, "Sitting out now"),
    el(
      "p",
      { class: "muted" },
      "Providers skipped by every review after a rate limit, a used-up plan or a rejected credential.",
    ),
    cooldowns.length === 0
      ? el("p", { class: "muted" }, "None: every provider is available.")
      : table(
          ["Provider", "Until", "Why"],
          cooldowns.map((cooldown) => [cooldown.providerId, when(cooldown.until), cooldown.reason]),
        ),
  );
}

/** Spend this month against the caps: a share of a cap, or just the amount without one. */
function spendSection(spend: Spend): HTMLElement[] {
  const { caps } = spend;
  const against = (usd: number, cap: number | undefined) =>
    cap === undefined
      ? money(usd)
      : `${money(usd)} of ${money(cap)} (${percent(cap > 0 ? usd / cap : 1)})`;
  const perPr = [
    ...(caps.prCostPerDayUsd === undefined ? [] : [`${money(caps.prCostPerDayUsd)} a day`]),
    ...(caps.prRunsPerDay === undefined ? [] : [`${count(caps.prRunsPerDay)} runs a day`]),
  ];
  return [
    el("h2", {}, `Spend in ${spend.month}`),
    el(
      "p",
      { class: "muted" },
      `Estimated model cost, from each batch's tokens at its tier's price (UTC month). ${
        perPr.length === 0 ? "No per-PR cap." : `Per PR: ${perPr.join(", ")}.`
      } A repository's .lgtmoose.yaml can lower its own caps; those aren't shown.`,
    ),
    ...(spend.deploymentUsd === undefined
      ? []
      : [el("p", {}, `The whole deployment: ${against(spend.deploymentUsd, caps.monthlyUsd)}.`)]),
    spend.repos.length === 0
      ? el("p", { class: "muted" }, "No spend in your repositories this month.")
      : table(
          ["Repository", "This month"],
          spend.repos.map((entry) => [entry.repo, against(entry.usd, caps.perRepoMonthlyUsd)]),
        ),
  ];
}

async function renderAcceptance(): Promise<void> {
  const { report } = await api<{ report: FeedbackReport | null }>("/api/acceptance");
  if (report === null) {
    replace(
      main(),
      el("h1", {}, "Acceptance by rule category"),
      el("p", { class: "muted" }, "No feedback report yet. The reconciler writes one each day."),
    );
    return;
  }
  replace(
    main(),
    el("h1", {}, "Acceptance by rule category"),
    el(
      "p",
      { class: "muted" },
      `Across every repository LGTMoose reviews, findings raised in the ${report.windowDays} days to ${when(report.generatedAt)}. Flagged: below ${percent(report.threshold)} with at least ${report.minSamples} answers.`,
    ),
    report.categories.length === 0
      ? el("p", { class: "muted" }, "No findings in the window.")
      : table(
          ["Category", "Findings", "Fixed", "Declined", "Disputed", "👍 / 👎", "Acceptance", ""],
          report.categories.map((category) => [
            category.protected ? `${category.category} (protected)` : category.category,
            count(category.findings),
            count(category.fixed),
            count(category.declined),
            count(category.disputed),
            `${count(category.thumbsUp)} / ${count(category.thumbsDown)}`,
            percent(category.acceptance ?? undefined),
            category.flagged ? el("span", { class: "sev-should_fix" }, "Flagged") : "",
          ]),
        ),
    el("h2", {}, "Declined in your repositories"),
    report.declined.length === 0
      ? el("p", { class: "muted" }, "None.")
      : table(
          ["Pull request", "Where", "Category", "Severity", "Finding"],
          report.declined.map((entry) => [
            prLink(entry.repo, entry.prNumber),
            `${entry.path}:${entry.line}`,
            entry.category,
            el("span", { class: `sev-${entry.severity}` }, severityLabel(entry.severity)),
            entry.title,
          ]),
        ),
  );
}

/** One person's credential for one personal provider. Never a value: the API has none. */
interface CredentialStatus {
  providerId: string;
  /**
   * Whether they've stored one: `unknown` when no user ID is recorded for them yet or it
   * couldn't be checked, `unavailable` under docker compose, where the dashboard can't see them.
   */
  token: "stored" | "none" | "unknown" | "unavailable";
  /** Whether their reviews run on it now; `unknown` where it can't be seen. */
  runsOn: "own" | "shared" | "unknown" | "expired";
  auth?: string;
  storedAt?: string;
  /** Only a Claude token from claude setup-token expires. */
  expiresAt?: string;
  expiry?: "ok" | "soon" | "expired";
  lastUsedAt?: string;
  lastUse?: { outcome: string; fellBackTo?: string; reason?: string };
  coolingDownUntil?: string;
  coolingDownReason?: string;
}

/** One person on the Contributors page (NIC-1231), with a status per personal provider. */
interface ContributorRow {
  login: string;
  userId?: number;
  you: boolean;
  bot: boolean;
  lastReviewedAt?: string;
  /** Over their providers: whether any is stored, and whether their reviews run on one. */
  token: CredentialStatus["token"];
  runsOn: CredentialStatus["runsOn"];
  credentials: CredentialStatus[];
}

/** A personal provider, and what the page can take for it. */
interface ProviderForms {
  providerId: string;
  harness: string;
  authMethods: string[];
  /** The auth methods the form takes, each with the warning the CLI shows for it. */
  forms: { auth: string; warning: string }[];
  /** The ones stored with the CLI instead, such as a ChatGPT sign-in, and the command. */
  cli: { auth: string; command: string }[];
  removeCommand: string;
}

interface Contributors {
  scope: "owner" | "self";
  ownerOrgs: string[];
  available: boolean;
  enabled: boolean;
  canChange: boolean;
  /** `cli` under docker compose: people manage their credentials with the CLI on the host. */
  manage?: "dashboard" | "cli";
  cliCommand?: string;
  cliRemoveCommand?: string;
  lifetimeDays: number;
  warningDays: number;
  /** How long a removed credential can be recovered (AWS). */
  recoveryDays?: number;
  providers?: ProviderForms[];
  rows: ContributorRow[];
  /** Your credentials for providers the config no longer has, to remove. */
  orphaned?: OrphanedCredential[];
}

/** A credential you stored for a provider the config no longer has. */
interface OrphanedCredential {
  providerId: string;
  auth?: string;
  storedAt?: string;
  removeCommand: string;
}

/**
 * Your credentials for providers the config no longer has: no longer used, each with a Remove
 * button (`POST /api/me/credentials/<provider id>/remove`).
 */
function orphanedSection(data: Contributors, orphaned: readonly OrphanedCredential[]): HTMLElement {
  const status = el("p", { role: "status", class: "muted" });
  const items = orphaned.map((credential) => {
    const remove = el("button", { type: "button" }, "Remove");
    const what = {
      name: `your ${credential.providerId} credential`,
      harness: "unknown",
      ...(credential.auth === undefined ? {} : { auth: credential.auth }),
    };
    remove.addEventListener("click", () => {
      if (!window.confirm(removeConfirmText(data.recoveryDays, what))) return;
      void (async () => {
        remove.disabled = true;
        try {
          const sent = { renders, hash: window.location.hash };
          const path = `/api/me/credentials/${encodeURIComponent(credential.providerId)}/remove`;
          const { status: code, body } = await post(path, {});
          if (code === 200) {
            await render();
            if (sameView(sent, { renders, hash: window.location.hash })) {
              main().prepend(
                el(
                  "p",
                  { role: "status" },
                  tokenChangeMessage("remove", body, {
                    harness: what.harness,
                    auth: credential.auth,
                    removeCommand: credential.removeCommand,
                  }),
                ),
              );
            }
            return;
          }
          replace(
            status,
            tokenRefusal(code, typeof body.error === "string" ? body.error : undefined),
          );
        } catch (error) {
          if (error instanceof SignedOut) {
            await render();
            return;
          }
          replace(status, error instanceof Error ? error.message : "Something went wrong.");
        } finally {
          remove.disabled = false;
        }
      })();
    });
    const label =
      credential.auth === undefined
        ? credential.providerId
        : `${credential.providerId} (${authLabel(credential.auth)})`;
    const stored = credential.storedAt === undefined ? "" : `, stored ${when(credential.storedAt)}`;
    return el("li", {}, `${label}${stored} `, remove);
  });
  return el(
    "section",
    { class: "token-form" },
    el("h2", {}, "Credentials for providers no longer configured"),
    el(
      "p",
      { class: "muted" },
      "LGTMoose no longer uses these: their providers aren't in the deployment's config. Remove them unless the provider is coming back.",
    ),
    el("ul", {}, ...items),
    status,
  );
}

/**
 * The form for your own credential for one personal provider (NIC-1231): add or replace it, for
 * each auth method the dashboard takes, after confirming that method's warning, or remove it.
 * The value is only ever in the masked field, which is cleared as soon as it's sent; the API
 * never sends it back. Methods the form doesn't take (a ChatGPT sign-in's auth.json) show the CLI
 * command instead.
 */
function credentialForm(
  data: Contributors,
  provider: ProviderForms,
  own: CredentialStatus | undefined,
): HTMLElement {
  const status = el("p", { role: "status", class: "muted" });
  const section = el(
    "section",
    { class: "token-form" },
    el("h2", {}, `Your ${provider.providerId} credential (${provider.harness})`),
  );
  const state = tokenFormState(data, own);
  const cliLines = provider.cli.flatMap((entry) => [
    el("p", {}, `${authLabel(entry.auth)}: store it with the CLI, on your own machine:`),
    el("pre", { class: "body" }, entry.command),
  ]);
  if (state.mode === "cli") {
    // Docker compose: the dashboard never mounts people's credentials, so the CLI on the host
    // does it.
    section.append(
      el(
        "p",
        {},
        "Under docker compose, store your credential with the CLI, on the host LGTMoose runs on, from its repository.",
      ),
      ...cliLines,
      el("p", {}, "To remove it:"),
      el("pre", { class: "body" }, provider.removeCommand),
      el(
        "p",
        { class: "muted" },
        "The dashboard can't see stored credentials here, so it doesn't show when yours was stored or expires.",
      ),
    );
    return section;
  }
  if (state.mode === "sign-in-again") {
    section.append(
      el(
        "p",
        { class: "muted" },
        "Sign out and in again to add or change your credential: this session doesn't know your GitHub user ID.",
      ),
    );
    return section;
  }
  section.append(
    el(
      "div",
      {},
      el("p", {}, state.status),
      data.enabled
        ? undefined
        : el(
            "p",
            { class: "muted" },
            "This deployment doesn't use people's own credentials yet, so a stored one isn't used.",
          ),
    ),
    ...cliLines,
  );
  const remove = el("button", { type: "button" }, "Remove");
  const removePath = `/api/me/credentials/${encodeURIComponent(provider.providerId)}/remove`;
  const send = async (
    action: "store" | "remove",
    path: string,
    payload: Record<string, unknown>,
    controls: readonly { disabled: boolean }[],
    input?: HTMLInputElement,
  ): Promise<void> => {
    for (const control of controls) control.disabled = true;
    try {
      // Where the person is as the change goes out: a navigation while it's pending renders
      // another page, and the message isn't shown there.
      const sent = { renders, hash: window.location.hash };
      const { status: code, body } = await post(path, payload);
      if (code === 200) {
        await render();
        // What the API said it did, only if the person is still where they sent it from: no other
        // render ran meanwhile (a navigation away and back), and the page is the same.
        if (sameView(sent, { renders, hash: window.location.hash })) {
          main().prepend(
            el(
              "p",
              { role: "status" },
              tokenChangeMessage(action, body, {
                harness: provider.harness,
                auth:
                  action === "store" && typeof payload.auth === "string" ? payload.auth : own?.auth,
                removeCommand: provider.removeCommand,
              }),
            ),
          );
        }
        return undefined;
      }
      // A refused paste goes back in the field, to fix rather than paste again.
      if (action === "store" && refillAfter(code) && typeof payload.token === "string") {
        if (input !== undefined) input.value = payload.token;
      }
      // The API's reason for a refused credential never quotes it (NIC-1230's checks).
      const reason = typeof body.reason === "string" ? body.reason : undefined;
      replace(
        status,
        reason ?? tokenRefusal(code, typeof body.error === "string" ? body.error : undefined),
      );
    } catch (error) {
      if (error instanceof SignedOut) return render();
      replace(status, error instanceof Error ? error.message : "Something went wrong.");
    } finally {
      for (const control of controls) control.disabled = false;
    }
    return undefined;
  };
  if (provider.forms.length > 0) {
    // One form, with a choice of method when the provider takes more than one here.
    const choice = el("select", { "aria-label": "Kind of credential" });
    for (const entry of provider.forms) {
      choice.append(el("option", { value: entry.auth }, authLabel(entry.auth)));
    }
    const warning = el("p", { class: "warning" }, provider.forms[0]?.warning ?? "");
    // A masked text field, not a password one, so browsers don't offer to save it.
    let input = el("input", tokenInputAttributes(provider.forms[0]?.auth));
    const confirmId = `confirm-terms-${provider.providerId}`;
    const confirm = el("input", { type: "checkbox", id: confirmId });
    const save = el("button", { type: "submit" }, state.save);
    choice.addEventListener("change", () => {
      const picked = provider.forms.find((entry) => entry.auth === choice.value);
      replace(warning, picked?.warning ?? "");
      // A new field for the new method: what was typed for the other one doesn't carry over.
      const next = el("input", tokenInputAttributes(choice.value));
      input.replaceWith(next);
      input = next;
      confirm.checked = false;
    });
    const form = el(
      "form",
      {},
      provider.forms.length > 1 ? choice : undefined,
      warning,
      el(
        "p",
        { class: "muted" },
        "It's stored under your GitHub user ID and used only for your own pull requests.",
      ),
      input,
      el(
        "label",
        { for: confirmId },
        confirm,
        " I've read the warning, and my plan's or account's terms allow this use.",
      ),
      el(
        "div",
        {},
        save,
        state.offerRemove ? " " : undefined,
        state.offerRemove ? remove : undefined,
      ),
    );
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      const submission = tokenSubmission(input.value, confirm.checked);
      if (!submission.send) {
        // The paste stays in the field: ticking the box shouldn't mean pasting it again.
        replace(status, submission.problem);
        return;
      }
      const field = input;
      // Sent: out of the page at once, whatever the API says.
      field.value = "";
      void send(
        "store",
        `/api/me/credentials/${encodeURIComponent(provider.providerId)}`,
        { token: submission.token, auth: choice.value, confirm: true },
        [field, confirm, save, remove, choice],
        field,
      );
    });
    section.append(form);
  } else if (state.offerRemove) {
    section.append(el("div", {}, remove));
  }
  remove.addEventListener("click", () => {
    const what = {
      name: `your ${provider.providerId} credential`,
      harness: provider.harness,
      ...(own?.auth === undefined ? {} : { auth: own.auth }),
    };
    if (!window.confirm(removeConfirmText(data.recoveryDays, what))) return;
    void send("remove", removePath, {}, [remove]);
  });
  section.append(status);
  return section;
}

async function renderContributors(): Promise<void> {
  const data = await api<Contributors>("/api/contributors");
  if (!data.available) {
    replace(
      main(),
      el("h1", {}, "Contributors"),
      el("p", { class: "muted" }, "People's own credentials aren't set up in this deployment."),
    );
    return;
  }
  const own = data.rows.find((row) => row.you);
  const providers = data.providers ?? [];
  // A list that can't be read leaves the rest of the page as it is.
  const waiting =
    data.scope === "owner"
      ? await api<Waiting>("/api/contributors/waiting").catch(() => undefined)
      : undefined;
  replace(
    main(),
    el("h1", {}, "Contributors"),
    el(
      "p",
      { class: "muted" },
      data.scope === "owner"
        ? `Everyone who opened a pull request LGTMoose reviewed in ${data.ownerOrgs.join(", ")}'s repositories, and you, with a row per personal provider. As an owner you see each person's status, never a credential.`
        : "Your own status, per personal provider. Owners of your organization see everyone's.",
      ` A token from claude setup-token lasts ${data.lifetimeDays} days; it's flagged from day ${data.warningDays}. API keys and access tokens show no expiry.`,
    ),
    table(
      [
        "Person",
        "Provider",
        "Reviews run on",
        "Stored",
        "Expires",
        "Last used",
        "Last use",
        "Cooling down",
      ],
      data.rows.flatMap((row) =>
        row.credentials.map((credential) => {
          const status = { ...row, ...credential };
          return [
            row.you ? `${row.login} (you)` : row.login,
            credential.auth === undefined
              ? credential.providerId
              : `${credential.providerId} (${authLabel(credential.auth)})`,
            runsOnLabel(status),
            credential.token === "unavailable" ? NOT_HERE : when(credential.storedAt),
            credential.token === "unavailable"
              ? NOT_HERE
              : el(
                  "span",
                  {
                    class:
                      credential.expiry === "ok" || credential.expiry === undefined
                        ? ""
                        : "sev-should_fix",
                  },
                  expiryLabel(credential.expiresAt, credential.expiry),
                ),
            when(credential.lastUsedAt),
            el(
              "span",
              {
                class:
                  credential.lastUse === undefined || credential.lastUse.outcome === "ok"
                    ? ""
                    : "sev-should_fix",
              },
              lastUseLabel(credential.lastUse),
            ),
            credential.coolingDownUntil === undefined
              ? "—"
              : `Until ${when(credential.coolingDownUntil)} (${credential.coolingDownReason ?? "limit"})`,
          ];
        }),
      ),
    ),
    ...providers.map((provider) =>
      credentialForm(
        data,
        provider,
        own?.credentials.find((credential) => credential.providerId === provider.providerId),
      ),
    ),
    data.orphaned === undefined || data.orphaned.length === 0 || !data.canChange
      ? undefined
      : orphanedSection(data, data.orphaned),
    // Owners: PRs turned away for their author's credentials (the access gate).
    waiting === undefined ? undefined : waitingSection(waiting),
  );
}

/** How many renders have started: a page's own render tells whether another ran meanwhile. */
let renders = 0;

async function render(): Promise<void> {
  renders += 1;
  const route = parseRoute(window.location.hash);
  if (route.page === "signed-out") {
    renderNav(undefined);
    renderSignIn(route.error);
    return;
  }
  try {
    const me = await api<Me>("/api/me");
    renderNav(me);
    if (route.page === "findings") await renderFindings(route.repo, route.pr, me.login);
    else if (route.page === "runs") await renderRuns(route.repo, route.pr);
    else if (route.page === "learnings") await renderLearnings(route.status);
    else if (route.page === "usage") await renderUsage();
    else if (route.page === "acceptance") await renderAcceptance();
    else if (route.page === "bootstrap") await renderBootstrap();
    else if (route.page === "contributors") await renderContributors();
    else await renderRepos();
  } catch (error) {
    if (error instanceof SignedOut) {
      renderNav(undefined);
      renderSignIn(undefined);
      return;
    }
    replace(
      main(),
      el("p", { role: "alert" }, error instanceof Error ? error.message : "Something went wrong."),
    );
  }
}

window.addEventListener("hashchange", () => void render());
void render();
