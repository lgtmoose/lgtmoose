// @vitest-environment jsdom
import { DASHBOARD_LIST_LIMITS } from "@lgtmoose/config/browser";
import { cleanup, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { renderPage } from "../testing.js";
import type { Finding, Run, Spend } from "../types.js";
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

function show(findings: Finding[], runs: Run[], spend: Spend | undefined = SPEND) {
  renderPage(<Repository repo="Acme/API" findings={findings} runs={runs} spend={spend} />);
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
        finding(1, { source: "human", severity: "blocking" }),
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
      "#1 · 1 should-fix · 1 nit · 1 from other reviewers (1 blocking)",
      "#2 · 1 should-fix",
      "#8running",
      "#6turned away: waiting for CI",
    ]);
    expect(screen.getByRole("link", { name: "#3" }).getAttribute("href")).toBe(
      "/findings?repo=Acme%2FAPI&pr=3",
    );
    expect(screen.getAllByText(/merged ones can still be listed/)).toHaveLength(1);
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
    expect(screen.queryByText(/merged/)).toBeNull();
  });

  it("says what else can hold approval or stop its reviews", () => {
    show([], [run(1)]);
    expect(pulls()).toEqual([]);
    expect(screen.getByText(/^Something not listed here, such as an outdated/)).toBeTruthy();
    expect(screen.getByText(/^Other spend caps can stop its reviews too/)).toBeTruthy();
    cleanup();
    show([], [], { ...SPEND, caps: {} });
    expect(screen.queryByText(/can hold approval too|Other spend caps/)).toBeNull();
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
