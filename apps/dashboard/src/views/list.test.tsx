// @vitest-environment jsdom
import { act, cleanup, fireEvent, screen } from "@testing-library/react";
import { DASHBOARD_LIST_LIMITS } from "@lgtmoose/config/browser";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { fakeControls, openMenu, renderPage, stubApi, stubRadixDom } from "../testing.js";
import type { Run } from "../types.js";
import { Runs } from "./runs.js";

/** The Runs list: filters and sorting, and the address that holds them. */

const run = (id: string, overrides: Partial<Run> = {}): Run => ({
  id,
  repo: "acme/api",
  number: 7,
  headSha: "abc1234",
  kind: "full",
  status: "succeeded",
  costUsd: 1,
  filesDone: 1,
  filesTotal: 1,
  providers: [],
  startedAt: "2027-01-01T00:00:00Z",
  finishedAt: "2027-01-01T00:01:00Z",
  createdAt: "2027-01-01T00:00:00Z",
  ...overrides,
});

/** As the API sends them: the latest first. */
const RUNS = [
  run("r1", { number: 1, decision: "approve", costUsd: undefined }),
  run("r2", {
    number: 2,
    status: "queued",
    repo: "acme/web",
    createdAt: "2026-12-31T00:00:00Z",
    startedAt: undefined,
  }),
  run("r3", {
    number: 3,
    decision: "approve",
    costUsd: 2,
    kind: "first",
    startedAt: "2026-12-30T00:00:00Z",
  }),
  run("r4", { number: 4, decision: "approve", costUsd: 9, startedAt: "2026-12-29T00:00:00Z" }),
];

const at = (address: string) => window.history.replaceState(null, "", address);
const address = () => `${window.location.pathname}${window.location.search}`;

function showRuns(runs: Run[] = RUNS, repo?: string) {
  const controls = fakeControls();
  renderPage(<Runs repo={repo} pr={undefined} runs={runs} />, controls);
  return controls;
}

/** The numbers of the pull requests shown, in order. */
const shown = () =>
  screen
    .getAllByRole("link", { name: /^acme\/\w+#/ })
    .map((link) => Number(link.textContent?.split("#")[1]));

const status = () => screen.getByRole("status").textContent;

function choose(filter: string, option: string): void {
  openMenu(screen.getByRole("combobox", { name: filter }));
  const choice = screen.getByRole("option", { name: option });
  choice.focus();
  fireEvent.keyDown(choice, { key: "Enter" });
}

beforeAll(stubRadixDom);

beforeEach(() => {
  stubApi({ "GET /api/repos": { body: { repos: [{ repo: "acme/quiet" }] } } });
  at("/runs");
});

afterEach(() => {
  cleanup();
  at("/");
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("a list", () => {
  it("shows the latest first, and says how many there are", () => {
    showRuns();
    expect(shown()).toEqual([1, 2, 3, 4]);
    expect(status()).toContain("4 review runs");
    expect(screen.getByRole("columnheader", { name: "Started" }).ariaSort).toBe("descending");
    expect(screen.queryByRole("button", { name: "Clear filters" })).toBeNull();
  });

  it("keeps filters and sorting in the address, which shows the same list again", () => {
    at("/runs?utm=x");
    showRuns();
    const steps = window.history.length;
    choose("Outcome", "Approve");
    fireEvent.click(screen.getByRole("button", { name: "Cost" }));
    // The run with no cost is last, either way round.
    expect(shown()).toEqual([4, 3, 1]);
    fireEvent.click(screen.getByRole("button", { name: "Cost" }));
    expect(shown()).toEqual([3, 4, 1]);
    expect(status()).toBe("3 of 4 review runs match, sorted by Cost, ascending");
    expect(address()).toBe("/runs?utm=x&outcome=approve&sort=cost");
    expect(window.history.length).toBe(steps);
    cleanup();
    showRuns();
    expect(shown()).toEqual([3, 4, 1]);
    expect(screen.getByRole("combobox", { name: "Outcome" }).textContent).toBe("Approve");
    choose("Kind", "first");
    expect(shown()).toEqual([3]);
    choose("Kind", "All kinds");
    choose("Outcome", "Queued or running");
    expect(shown()).toEqual([2]);
  });

  it("ignores a value it doesn't know", () => {
    at("/runs?outcome=great&kind=<x>&sort=-nothing&repo=acme%2Fapi");
    showRuns(RUNS, "acme/api");
    expect(shown()).toEqual([1, 2, 3, 4]);
    expect(screen.getByRole("combobox", { name: "Kind" }).textContent).toBe("All kinds");
  });

  it("loads the repository chosen, of all that were reviewed, with the other filters kept", async () => {
    at("/runs?kind=full");
    const controls = showRuns();
    // The repositories have been answered.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    openMenu(screen.getByRole("combobox", { name: "Repository" }));
    const option = screen.getByRole("option", { name: "acme/quiet" });
    option.focus();
    fireEvent.keyDown(option, { key: "Enter" });
    expect(controls.navigations).toEqual(["/runs?kind=full&repo=acme%2Fquiet"]);
  });

  it("clears every filter at once, and keeps the sort and the keyboard's place", () => {
    at("/runs?outcome=failed&kind=first&sort=-cost");
    showRuns();
    expect(screen.getByText("No review runs match these filters.")).toBeTruthy();
    expect(screen.queryByRole("table")).toBeNull();
    fireEvent.click(screen.getAllByRole("button", { name: "Clear filters" })[0] as HTMLElement);
    expect(address()).toBe("/runs?sort=-cost");
    expect(shown()).toHaveLength(4);
    expect(document.activeElement).toBe(screen.getByRole("search"));
    cleanup();
    at("/runs?repo=acme%2Fapi&kind=full&sort=-cost");
    const controls = showRuns(RUNS, "acme/api");
    fireEvent.click(screen.getByRole("button", { name: "Clear filters" }));
    expect(controls.navigations).toEqual(["/runs?sort=-cost"]);
  });

  it("says when the API may have cut the list off, and counts only what it has", () => {
    const many = Array.from({ length: DASHBOARD_LIST_LIMITS.runs }, (_, index) =>
      run(`r${index}`, { kind: index < 2 ? "first" : "full" }),
    );
    showRuns(many);
    expect(screen.getByRole("note").textContent).toBe(
      "This list stops at the latest 100, and there may be more. Sorting and filters cover only those. Choose a repository to load its own 100.",
    );
    expect(status()).toMatch(/^Showing the latest 100 review runs,/);
    choose("Kind", "first");
    expect(status()).toMatch(/^2 of the latest 100 review runs match,/);
    cleanup();
    showRuns(many.slice(1));
    expect(screen.queryByRole("note")).toBeNull();
  });

  it("names each value for the cards on a narrow screen, and stays a table there", () => {
    showRuns(RUNS.slice(0, 1));
    const cells = screen.getAllByRole("cell");
    expect(cells.slice(0, 3).map((cell) => cell.dataset["label"])).toEqual([
      "Started",
      "Pull request",
      "Kind",
    ]);
    // What a card leaves out: a run with no cost.
    const none = cells.filter((cell) => cell.classList.contains("list__none"));
    expect(none.map((cell) => [cell.dataset["label"], cell.textContent])).toContainEqual([
      "Cost",
      "—",
    ]);
    expect(none.every((cell) => cell.textContent === "—")).toBe(true);
    // Said outright: a browser drops the built-in role of a table that CSS lays out as cards.
    for (const part of document.querySelectorAll("table, thead, tbody, tr, th, td")) {
      expect(part.getAttribute("role")).toBeTruthy();
    }
  });

  it("counts a run's files on a card, one of them as a file", () => {
    showRuns([
      run("r1"),
      run("r2", { filesTotal: undefined }),
      run("r3", { filesTotal: 2 }),
      run("r4", { filesDone: 0, filesTotal: undefined }),
    ]);
    const cells = screen.getAllByRole("cell").filter((cell) => cell.dataset["label"] === "Files");
    expect(cells.map((cell) => cell.textContent)).toEqual([
      "1/1 file",
      "1 file",
      "1/2 files",
      "0 files",
    ]);
  });

  it("sorts from the one control of a narrow screen as from the headings", () => {
    showRuns();
    choose("Sort by", "Cost");
    expect(address()).toBe("/runs?sort=-cost");
    expect(shown()).toEqual([4, 3, 2, 1]);
    fireEvent.click(screen.getByRole("button", { name: "Sort ascending" }));
    expect(address()).toBe("/runs?sort=cost");
    expect(screen.getByRole("columnheader", { name: "Cost" }).ariaSort).toBe("ascending");
    fireEvent.click(screen.getByRole("button", { name: "Sort descending" }));
    choose("Sort by", "Started");
    expect(address()).toBe("/runs");
    cleanup();
    showRuns([]);
    expect(screen.queryByRole("combobox", { name: "Sort by" })).toBeNull();
  });

  it("gives a date's exact time on hover and to a screen reader", () => {
    showRuns();
    const time = document.querySelector("time");
    const exact = new Date("2027-01-01T00:00:00Z").toLocaleString();
    expect(time?.title).toBe(exact);
    expect(time?.textContent).toContain(`(${exact})`);
  });

  describe("left open", () => {
    const said = () => document.querySelector("time")?.firstChild?.textContent;
    const minute = () =>
      act(() => {
        vi.advanceTimersByTime(60_000);
      });

    beforeEach(() => {
      vi.useFakeTimers({ now: Date.parse("2027-01-01T00:07:00Z") });
    });

    it("keeps its dates true with one timer, which stops in a hidden tab and with the page", () => {
      let hidden = false;
      vi.spyOn(document, "hidden", "get").mockImplementation(() => hidden);
      const show = (now: boolean) => {
        hidden = !now;
        fireEvent(document, new Event("visibilitychange"));
      };
      showRuns();
      expect(vi.getTimerCount()).toBe(1);
      expect(said()).toBe("7 minutes ago");
      minute();
      expect(said()).toBe("8 minutes ago");
      show(false);
      expect(vi.getTimerCount()).toBe(0);
      vi.setSystemTime(Date.parse("2027-01-01T03:07:00Z"));
      show(true);
      expect(said()).toBe("3 hours ago");
      expect(vi.getTimerCount()).toBe(1);
      cleanup();
      expect(vi.getTimerCount()).toBe(0);
      show(true);
      expect(vi.getTimerCount()).toBe(0);
    });

    it("leaves an open menu, the keyboard's place and what's announced alone", () => {
      showRuns();
      openMenu(screen.getByRole("combobox", { name: "Kind" }));
      const option = screen.getByRole("option", { name: "first" });
      option.focus();
      const announced = new MutationObserver(() => undefined);
      const count = document.querySelector('[role="status"]') as Element;
      announced.observe(count, { childList: true, characterData: true, subtree: true });
      minute();
      expect(said()).toBe("8 minutes ago");
      expect(announced.takeRecords()).toEqual([]);
      expect(document.activeElement).toBe(option);
    });
  });
});
