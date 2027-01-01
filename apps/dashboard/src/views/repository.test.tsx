// @vitest-environment jsdom
import { DASHBOARD_LIST_LIMITS } from "@lgtmoose/config/browser";
import { cleanup, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { renderPage } from "../testing.js";
import type { Finding, PullRequestState, Run, Spend } from "../types.js";
import { Repository } from "./repository.js";

const DAY = (day: number) => `2026-12-${String(day).padStart(2, "0")}T00:00:00.000Z`;

let ids = 0;
function finding(number: number, overrides: Partial<Finding> = {}): Finding {
  ids += 1;
  return {
    id: `f${ids}`,
    repo: "acme/api",
    number,
    severity: "should_fix",
    ruleCategory: "security",
    title: "Title",
    body: "Body",
    source: "self",
    sourceLogin: undefined,
    createdAt: DAY(1),
    ...overrides,
  };
}

function run(number: number, overrides: Partial<Run> = {}): Run {
  ids += 1;
  return {
    id: `r${ids}`,
    repo: "acme/api",
    number,
    headSha: "a".repeat(40),
    kind: "full",
    status: "succeeded",
    costUsd: undefined,
    filesDone: 1,
    filesTotal: 1,
    providers: [],
    startedAt: DAY(2),
    finishedAt: DAY(2),
    createdAt: DAY(2),
    ...overrides,
  };
}

const SPEND: Spend = {
  month: "2026-12",
  caps: { perRepoMonthlyUsd: 20 },
  repos: [{ repo: "acme/api", usd: 5 }],
};

function show(
  findings: Finding[],
  runs: Run[],
  spend: Spend | undefined = SPEND,
  pullRequests: PullRequestState[] = [],
) {
  const data = { findings, runs, spend, pullRequests };
  renderPage(<Repository repo="Acme/API" {...data} />);
}

const section = (name: RegExp) =>
  within(screen.getByRole("heading", { name }).closest("section") as HTMLElement);
const pulls = () =>
  section(/^Pull requests/)
    .queryAllByRole("listitem")
    .map((item) => item.textContent.replace(/ · [^·]*ago \(.*?\)/, ""));
const fact = (term: string) =>
  screen.getByText(term).closest("div")?.querySelector("dd")?.textContent;

afterEach(cleanup);

describe("a repository's page", () => {
  it("lists pull requests with findings or an unfinished review, blocking first, then newest", () => {
    show(
      [
        finding(3, { severity: "blocking" }),
        finding(1),
        finding(1, { severity: "nit" }),
        finding(1, { severity: "blocking" }),
        finding(2, { createdAt: DAY(9) }),
      ],
      [
        run(8, { status: "running" }),
        run(7, { decision: "approve" }),
        run(7, { status: "failed" }),
        run(6, { status: "turned_away", turnedAway: "checks", createdAt: DAY(1) }),
        run(5, { status: "turned_away", turnedAway: "not_a_trigger" }),
      ],
    );
    expect(pulls()).toEqual([
      "#31 blocking",
      "#1 · 1 should-fix · 1 nit1 blocking",
      "#2 · 1 should-fix",
      "#8running",
      "#6turned away: waiting for CI",
    ]);
    expect(screen.getByRole("link", { name: "#3" }).getAttribute("href")).toBe(
      "/findings?repo=Acme%2FAPI&pr=3",
    );
    expect(screen.getAllByText(/^Something not listed here can hold approval/)).toHaveLength(1);
  });

  it("leaves closed pull requests out, and says how many findings are on them", () => {
    const states = [2, 3, 5].map((number) => ({ repo: "acme/api", number, closed: true }));
    show(
      [finding(3, { severity: "blocking" }), finding(1), finding(2), finding(2)],
      [run(5, { status: "failed" }), run(4, { status: "failed" })],
      SPEND,
      [...states, { repo: "acme/api", number: 1 }],
    );
    expect(pulls()).toEqual(["#4failed", "#1 · 1 should-fix"]);
    expect(fact("Open findings")).toBe("43 on closed pull requests");
    expect(fact("Blocking")).toBe("11 on closed pull requests");
    // The latest runs are a record.
    expect(section(/^Latest runs/).getByRole("link", { name: "#5" })).toBeTruthy();
  });

  it("counts at least that many on closed ones when the list is cut off", () => {
    const most = Array.from({ length: DASHBOARD_LIST_LIMITS.findings }, (_, index) =>
      finding(index < 9 ? 1 : 2, index < 20 ? { severity: "blocking" } : {}),
    );
    show(most, [], SPEND, [{ repo: "acme/api", number: 1, closed: true }]);
    expect(fact("Open findings")).toBe("500+9+ on closed pull requests");
    expect(fact("Blocking")).toBe("209 on closed pull requests");
  });

  it("looks past a run that was turned away with nothing owed", () => {
    show(
      [],
      [
        run(4, { status: "turned_away", turnedAway: "not_a_trigger" }),
        run(4, { status: "failed" }),
      ],
    );
    expect(pulls()).toEqual(["#4failed"]);
  });

  it.each([
    [{ status: "failed" }, "#4failed"],
    [{ status: "turned_away", turnedAway: "trigger" }, "#4turned away: waiting for a trigger"],
  ])("looks past a run that only answered someone, which ends superseded (%#)", (review, row) => {
    const answer = run(4, { status: "superseded" });
    show([], [answer, run(4, review)]);
    expect(pulls()).toEqual([row]);
    cleanup();
    // And with a finding open.
    show([finding(4)], [answer, run(4, review)]);
    expect(pulls()).toEqual([row.replace("#4", "#4 · 1 should-fix")]);
    cleanup();
    show([], [answer, run(4, { decision: "approve" })]);
    expect(pulls()).toEqual([]);
  });

  it("counts what's open and what was spent, whatever the address's case", () => {
    show([finding(1, { severity: "blocking" }), finding(2)], []);
    expect(fact("Open findings")).toBe("2");
    expect(screen.getByRole("link", { name: "2" }).getAttribute("href")).toBe(
      "/findings?repo=Acme%2FAPI",
    );
    expect(fact("Blocking")).toBe("1");
    expect(screen.getByRole("link", { name: "1" }).getAttribute("href")).toBe(
      "/findings?repo=Acme%2FAPI&severity=blocking",
    );
    expect(fact("Last run")).toBe("—");
    expect(fact("Estimated spend this month")).toBe("$5.00 of $20.00 (25%)");
    cleanup();
    show([], [], { ...SPEND, repos: [] });
    expect(fact("Estimated spend this month")).toBe("Nothing yet");
    expect(screen.getByText("None.")).toBeTruthy();
    expect(screen.queryByText(/merged/i)).toBeNull();
  });

  it("says that something else can hold approval, once something was reviewed", () => {
    show([], [run(1)]);
    expect(pulls()).toEqual([]);
    expect(screen.getByText(/^Something not listed here can hold approval/)).toBeTruthy();
    cleanup();
    show([], []);
    expect(screen.queryByText(/can hold approval/)).toBeNull();
  });

  it("says another spend cap stopped a review only when the one shown didn't", () => {
    const note = () => screen.queryByText(/^A spend cap stopped a review/);
    const capped = run(1, { status: "turned_away", turnedAway: "spend_cap" });
    const spent = (usd: number, cap?: number): Spend => ({
      ...SPEND,
      caps: cap === undefined ? {} : { perRepoMonthlyUsd: cap },
      repos: usd === 0 ? [] : [{ repo: "acme/api", usd }],
    });
    for (const [runs, spend, expected] of [
      [[capped], spent(5, 20), true],
      [[run(2), capped], spent(5, 20), true],
      [[capped], spent(0, 20), true],
      [[run(1)], spent(5, 20), false],
      [[{ ...capped, createdAt: "2026-11-30T10:00:00.000Z" }], spent(5, 20), false],
      [[run(1), capped], spent(5, 20), false],
      [[capped], spent(20, 20), false],
      [[capped], spent(5), false],
      [[capped], spent(0, 0), false],
      [[capped], undefined, false],
    ] as [Run[], Spend | undefined, boolean][]) {
      renderPage(
        <Repository repo="acme/api" findings={[]} runs={runs} pullRequests={[]} spend={spend} />,
      );
      expect(note() !== null).toBe(expected);
      cleanup();
    }
    show([], [capped], spent(0, 0));
    expect(fact("Estimated spend this month")).toBe("$0.00 of $0.00 (100%)");
  });

  it("dates the last run as the list of runs does", () => {
    show([], [run(1, { createdAt: DAY(1), startedAt: DAY(2), status: "failed" })]);
    const shown = section(/^Latest runs$/).getByRole("listitem");
    const date = shown.querySelector("time")?.textContent;
    expect(fact("Last run")).toBe(date);
    expect(
      section(/^Pull requests/)
        .getByRole("listitem")
        .querySelector("time")?.textContent,
    ).toBe(date);
  });

  it("says where its lists stop", () => {
    const many = Array.from({ length: DASHBOARD_LIST_LIMITS.findings }, (_, index) =>
      finding(index + 1, { severity: "blocking" }),
    );
    show(many, []);
    expect(fact("Open findings")).toBe("500+");
    expect(fact("Blocking")).toBe("500+");
    expect(pulls()).toHaveLength(20);
    const rest = within(screen.getByText(/^The first 20 of 500, /));
    expect(rest.getByRole("link", { name: "Findings" }).getAttribute("href")).toBe(
      "/findings?repo=Acme%2FAPI",
    );
    expect(rest.getByRole("link", { name: "Runs" }).getAttribute("href")).toBe(
      "/runs?repo=Acme%2FAPI",
    );
    expect(screen.getByText(/^Some may be missing/)).toBeTruthy();
  });

  it("lists the latest five runs by pull request", () => {
    show(
      [],
      Array.from({ length: 6 }, (_, index) => run(index + 1)),
    );
    const latest = section(/^Latest runs$/);
    expect(latest.getAllByRole("listitem")).toHaveLength(5);
    expect(latest.getByRole("link", { name: "#1" }).getAttribute("href")).toBe(
      "/runs?repo=Acme%2FAPI&pr=1",
    );
    expect(latest.getByRole("link", { name: "All runs" }).getAttribute("href")).toBe(
      "/runs?repo=Acme%2FAPI",
    );
  });
});
