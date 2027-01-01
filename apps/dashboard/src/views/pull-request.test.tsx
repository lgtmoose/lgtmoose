// @vitest-environment jsdom
import { agentFindingsMarkdown, type RunDecision } from "@lgtmoose/core/agent-markdown";
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SignedOut } from "../api.js";
import { renderPage, stubApi } from "../testing.js";
import type { Finding, Run } from "../types.js";
import { Findings } from "./findings.js";
import { loadPullRequestRuns, type PullRequestRuns } from "./pull-request.js";

const AGO = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString();

const DECISION: RunDecision = {
  runId: "decided",
  headSha: "158f4dc2".padEnd(40, "0"),
  decision: "request_changes",
  blocking: 1,
  shouldFix: 0,
  nits: 0,
  shadow: false,
  holds: [],
  finishedAt: AGO(2),
};
const APPROVED: RunDecision = { ...DECISION, decision: "approve", blocking: 0 };

const FINDING: Finding = {
  id: "f1",
  repo: "acme/api",
  number: 7,
  severity: "blocking",
  ruleCategory: "security",
  title: "Token logged",
  body: "The token is written to the log.",
  status: "open",
  source: "self",
  sourceLogin: undefined,
  canAnswer: true,
  recheckable: true,
};

function run(id: string, overrides: Partial<Run> = {}): Run {
  return {
    id,
    repo: "acme/api",
    number: 7,
    headSha: "9f8e7d6c".padEnd(40, "0"),
    kind: "incremental",
    status: "succeeded",
    costUsd: undefined,
    filesDone: 1,
    filesTotal: 1,
    providers: [],
    startedAt: AGO(1),
    finishedAt: undefined,
    createdAt: AGO(1),
    ...overrides,
  };
}
const DECIDED = run("decided", { decision: "request_changes" });

function show(
  decision: RunDecision | null | undefined,
  {
    findings = [],
    runs = { runs: [DECIDED] },
    closed,
  }: { findings?: Finding[]; runs?: PullRequestRuns; closed?: boolean } = {},
) {
  renderPage(
    <Findings
      repo="acme/api"
      pr={7}
      login="ada"
      reply={{
        findings,
        ...(decision === undefined ? {} : { decision }),
        ...(closed === undefined
          ? {}
          : { pullRequests: [{ repo: "acme/api", number: 7, ...(closed ? { closed } : {}) }] }),
      }}
      runs={runs}
    />,
  );
  return screen.getByRole("region", { name: "Status" });
}

/** The status's headings, without the exact times said to a screen reader. */
const title = (status: HTMLElement) =>
  within(status)
    .getByRole("heading", { level: 2 })
    .textContent.replace(/ \(.*\)/, "");

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("a pull request's page", () => {
  it.each([
    [APPROVED, "Approved at 158f4dc, 2 hours ago"],
    [{ ...APPROVED, shadow: true }, "Would approve at 158f4dc, 2 hours ago"],
    [{ ...APPROVED, holds: ["approve_disabled"] }, "Would approve at 158f4dc, 2 hours ago"],
    [{ ...APPROVED, holds: undefined }, "Decided to approve at 158f4dc, 2 hours ago"],
    [DECISION, "Changes requested at 158f4dc, 2 hours ago"],
    [{ ...DECISION, finishedAt: undefined }, "Changes requested at 158f4dc"],
  ] as [RunDecision, string][])("names the commit it decided about (%#)", (decision, words) => {
    const status = show(decision);
    expect(title(status)).toBe(words);
    expect(status.textContent).not.toMatch(/ready to merge|can be merged/i);
    expect(within(status).getByRole("link", { name: "on GitHub" }).getAttribute("href")).toBe(
      "https://github.com/acme/api/pull/7",
    );
  });

  it("says when it's merged or closed, and that what's left was to do", () => {
    const says =
      "This pull request is merged or closed, so LGTMoose won't review it unless it's reopened.";
    for (const decision of [DECISION, null, undefined]) {
      expect(show(decision, { findings: [FINDING], closed: true }).textContent).toContain(says);
      cleanup();
    }
    const closed = within(show(DECISION, { findings: [FINDING], closed: true }));
    expect(closed.getByRole("heading", { name: "What was left to do" })).toBeTruthy();
    cleanup();
    // Not known to be: it doesn't say that it's open either.
    for (const known of [false, undefined]) {
      const status = show(DECISION, known === undefined ? {} : { closed: known });
      expect(status.textContent).not.toMatch(/merged or closed|is open/);
      expect(within(status).getByRole("heading", { name: "What to do next" })).toBeTruthy();
      cleanup();
    }
  });

  it("leaves out the filters only when there's nothing to filter", () => {
    window.history.replaceState(null, "", "/findings?repo=acme%2Fapi&pr=7&severity=nit");
    show(APPROVED);
    expect(screen.getByText("None of LGTMoose's own findings are open.")).toBeTruthy();
    expect(screen.queryByRole("search")).toBeNull();
    cleanup();
    show(DECISION, { findings: [FINDING] });
    expect(screen.getByText("No open findings match these filters.")).toBeTruthy();
    expect(screen.getByRole("search")).toBeTruthy();
    window.history.replaceState(null, "", "/");
  });

  it("says there's nothing left to ask for only with no blocking finding and no hold", () => {
    const nothing = "LGTMoose has nothing left to ask for at that commit";
    expect(show(APPROVED).textContent).toContain(nothing);
    cleanup();
    expect(show(APPROVED, { findings: [FINDING] }).textContent).not.toContain(nothing);
    cleanup();
    const holds = ["a_newer_hold"] as unknown as RunDecision["holds"];
    const held = show({ ...APPROVED, holds });
    expect(held.textContent).not.toContain(nothing);
    expect(held.textContent).toContain("There's another reason approval is held");
  });

  it("says what to do next in the words Copy for agent copies, answers included", async () => {
    stubApi({ "POST /api/findings/f1/ack": { body: {} } });
    const copied = (findings: Finding[], decision: RunDecision) =>
      agentFindingsMarkdown({ repo: "acme/api", number: 7, findings, decision }).replaceAll(
        "`",
        "",
      );
    const decision: RunDecision = { ...DECISION, holds: ["incomplete", "draft"] };
    const steps = (status: HTMLElement) =>
      within(status)
        .getAllByRole("listitem")
        .map((item) => item.textContent);
    const all = steps(show(decision, { findings: [FINDING] }));
    expect(all).toHaveLength(4);
    for (const step of all) expect(copied([FINDING], decision)).toContain(step);
    cleanup();
    // Declining the finding raised since an approval leaves nothing to ask for.
    const status = show(APPROVED, { findings: [FINDING] });
    expect(steps(status).join()).toContain("every blocking finding below is fixed or declined");
    fireEvent.click(screen.getByRole("button", { name: "Decline" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Why this isn't a problem" }), {
      target: { value: "A fixture." },
    });
    fireEvent.click(screen.getByRole("button", { name: "Send decline" }));
    await waitFor(() => expect(steps(status).join()).toContain("nothing left to ask for"));
    expect(copied([], APPROVED)).toContain(steps(status).join());
  });

  it("says when a newer run may change the decision, or ended without one", () => {
    const text = (runs: Run[], decision: RunDecision | null = DECISION) => {
      const said = show(decision, { runs: { runs } }).textContent;
      cleanup();
      return said;
    };
    const running = run("new", { status: "running" });
    expect(text([running, DECIDED])).toContain("A newer run on 9f8e7d6 is running");
    const away = run("new", { status: "turned_away", turnedAway: "checks" });
    expect(text([away, running, DECIDED])).toContain("A newer run on 9f8e7d6 is running");
    expect(text([away, DECIDED])).toContain("was turned away: waiting for CI");
    // An answer to someone ends superseded, and leaves the review where it was.
    const answer = run("answer", { status: "superseded" });
    expect(text([answer, away, DECIDED])).toContain("was turned away: waiting for CI");
    expect(text([answer, run("new", { status: "failed" }), DECIDED])).toContain("failed");
    expect(text([answer, DECIDED])).not.toContain("newer run");
    expect(text([DECIDED, run("old", { status: "failed" })])).not.toContain("newer run");
    expect(text([run("new", { status: "covered" }), DECIDED])).not.toContain("newer run");
    expect(text([run("new", { status: "failed" })], null)).toContain("A run on 9f8e7d6 failed");
    expect(text([], null)).toContain("No run has started yet.");
  });

  it("points to GitHub when the decision can't be read", () => {
    const status = show(undefined, { runs: { runs: [run("new", { status: "failed" })] } });
    expect(title(status)).toBe(
      "What the latest review decided isn't known here: see the review on GitHub.",
    );
    expect(status.textContent).not.toContain("newer run on");
  });

  it("explains the buttons only to someone who has them", () => {
    show(DECISION, { findings: [FINDING] });
    expect(screen.getByText("How answering works")).toBeTruthy();
    cleanup();
    show(DECISION, { findings: [{ ...FINDING, canAnswer: false }] });
    expect(screen.queryByText("How answering works")).toBeNull();
    expect(screen.queryByRole("button", { name: "Decline" })).toBeNull();
    expect(screen.getByText(/^You can read these findings\./)).toBeTruthy();
  });

  it("lists the latest three runs, with a link to all of them", () => {
    show(DECISION, { runs: { runs: [DECIDED, run("2"), run("3"), run("4")] } });
    const section = screen.getByRole("heading", { name: "Latest runs" }).closest("section");
    const latest = within(section as HTMLElement);
    expect(latest.getAllByRole("listitem")).toHaveLength(3);
    expect(latest.getByRole("link", { name: "All runs" }).getAttribute("href")).toBe(
      "/runs?repo=acme%2Fapi&pr=7",
    );
  });

  it("shows the findings when the runs can't load, and signs in again when signed out", async () => {
    stubApi({ "GET /api/runs?repo=acme%2Fapi&pr=7": { status: 500 } });
    const status = show(DECISION, {
      findings: [FINDING],
      runs: await loadPullRequestRuns("acme/api", 7),
    });
    expect(status.textContent).toContain("The runs couldn't load, so there may be a newer one.");
    expect(screen.getByText("Token logged")).toBeTruthy();
    stubApi({ "GET /api/runs?repo=acme%2Fapi&pr=7": { status: 401 } });
    await expect(loadPullRequestRuns("acme/api", 7)).rejects.toBeInstanceOf(SignedOut);
  });
});
