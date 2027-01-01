// @vitest-environment jsdom
import { act, cleanup, fireEvent, screen, within } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { fakeControls, openMenu, renderPage, stubApi, stubRadixDom } from "../testing.js";
import type { Finding } from "../types.js";
import { Findings } from "./findings.js";

/** The Findings list: its search, filters and sorting, and answers among them. `list.test.tsx` covers what every list does. */

const finding = (id: string, overrides: Partial<Finding> = {}): Finding => ({
  id,
  repo: "acme/api",
  number: 7,
  severity: "nit",
  ruleCategory: "naming",
  title: `Finding ${id}`,
  body: "Why.",
  path: `src/${id}.ts`,
  line: 1,
  status: "open",
  source: "self",
  sourceLogin: undefined,
  createdAt: "2027-01-01T00:00:00Z",
  ...overrides,
});

/** As the API sends them: the most severe first, then the newest. */
const FINDINGS = [
  finding("login", { severity: "blocking", createdAt: "2026-12-30T00:00:00Z" }),
  finding("cart", { severity: "blocking", number: 12, createdAt: "2026-12-01T00:00:00Z" }),
  finding("price", { severity: "should_fix", repo: "acme/web", fixClaimedAt: "2027-01-01" }),
  finding("name", { status: "outdated", path: undefined }),
];

const at = (address: string) => window.history.replaceState(null, "", address);
const address = () => `${window.location.pathname}${window.location.search}`;

function showFindings(findings: Finding[] = FINDINGS, repo?: string, pr?: number) {
  const controls = fakeControls();
  renderPage(<Findings repo={repo} pr={pr} login="ada" reply={{ findings }} />, controls);
  return controls;
}

/** The titles shown, in order. */
const titles = () =>
  [...document.querySelectorAll(".finding-cell__title")].map((title) => title.textContent);

function choose(filter: string, option: string): void {
  openMenu(screen.getByRole("combobox", { name: filter }));
  const choice = screen.getByRole("option", { name: option });
  choice.focus();
  fireEvent.keyDown(choice, { key: "Enter" });
}

beforeAll(stubRadixDom);

beforeEach(() => {
  stubApi({ "GET /api/repos": { body: { repos: [{ repo: "acme/quiet" }] } } });
  at("/findings");
});

afterEach(() => {
  cleanup();
  at("/");
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("the Findings list", () => {
  it("shows the blocking findings first, and says how many there are", () => {
    showFindings();
    expect(titles()).toEqual(["Finding login", "Finding cart", "Finding price", "Finding name"]);
    expect(screen.getByRole("status").textContent).toContain("4 open findings");
    expect(screen.getByRole("columnheader", { name: "Severity" }).ariaSort).toBe("descending");
    expect(screen.queryByRole("button", { name: "Clear filters" })).toBeNull();
  });

  it("keeps filters, search and sorting in the address, which shows the same list again", () => {
    at("/findings?utm=x");
    showFindings();
    const steps = window.history.length;
    choose("Severity", "Blocking");
    fireEvent.click(screen.getByRole("button", { name: "Raised" }));
    fireEvent.click(screen.getByRole("button", { name: "Raised" }));
    const search = screen.getByRole("searchbox", { name: "Search titles and paths" });
    fireEvent.change(search, { target: { value: "TS src finding" } });
    fireEvent.blur(search);
    const shown = titles();
    expect(shown).toEqual(["Finding cart", "Finding login"]);
    expect(screen.getByRole("status").textContent).toBe(
      "2 of 4 open findings match, sorted by Raised, ascending",
    );
    expect(address()).toBe("/findings?utm=x&severity=blocking&sort=raised&q=TS+src+finding");
    expect(window.history.length).toBe(steps);
    cleanup();
    showFindings();
    expect(titles()).toEqual(shown);
    expect(screen.getByRole("combobox", { name: "Severity" }).textContent).toBe("Blocking");
  });

  it("puts the search in the address once typing pauses, and never in the next page's", () => {
    vi.useFakeTimers();
    showFindings();
    const search = screen.getByRole("searchbox");
    fireEvent.change(search, { target: { value: "ca" } });
    fireEvent.change(search, { target: { value: "cart" } });
    expect(titles()).toEqual(["Finding cart"]);
    expect(address()).toBe("/findings");
    act(() => {
      vi.runOnlyPendingTimers();
    });
    expect(address()).toBe("/findings?q=cart");
    fireEvent.change(search, { target: { value: "carts" } });
    at("/runs");
    cleanup();
    vi.runAllTimers();
    expect(address()).toBe("/runs");
  });

  it("filters by state", () => {
    at("/findings?state=fixed");
    showFindings();
    expect(titles()).toEqual(["Finding price"]);
    choose("State", "Line changed since");
    expect(titles()).toEqual(["Finding name"]);
    choose("State", "Not marked fixed");
    expect(titles()).toHaveLength(3);
  });

  it("keeps a card's answer, its reason and the keyboard's place on one pull request", async () => {
    const mine = { canAnswer: true, recheckable: true, severity: "blocking" } as const;
    stubApi({
      "POST /api/findings/login/ack": { body: {} },
      "POST /api/findings/cart/ack": { status: 409, body: { error: "Not now." } },
    });
    at("/findings?repo=acme%2Fapi&pr=7&severity=blocking");
    showFindings([finding("login", mine), finding("cart", mine), finding("name")], "acme/api", 7);
    const card = (title: string) => screen.getByText(title).closest(".card") as HTMLElement;
    const fixed = within(card("Finding login")).getByRole("button", { name: "Fixed" });
    fixed.focus();
    fireEvent.click(fixed);
    const said = await screen.findByText(/^Fixed: waiting for recheck/);
    expect(document.activeElement).toBe(said);
    const refused = within(card("Finding cart")).getByRole("button", { name: "Fixed" });
    refused.focus();
    fireEvent.click(refused);
    expect(await screen.findByText("Not now.")).toBeTruthy();
    expect(document.activeElement).toBe(refused);
    expect(address()).toBe("/findings?repo=acme%2Fapi&pr=7&severity=blocking");
    expect(screen.getByRole("heading", { name: "Finding login" })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Finding name" })).toBeNull();
    // Filtered out and back: still answered.
    choose("Severity", "Nit");
    expect(screen.queryByRole("heading", { name: "Finding login" })).toBeNull();
    choose("Severity", "Blocking");
    expect(within(card("Finding login")).queryByRole("button", { name: "Fixed" })).toBeNull();
  });

  it("clears the search with the filters, and breaks a path only after a slash", () => {
    at("/findings?severity=blocking&q=nothing&sort=where");
    showFindings([...FINDINGS, finding("z", { path: "apps/web/cart.ts" })]);
    fireEvent.click(screen.getAllByRole("button", { name: "Clear filters" })[0] as HTMLElement);
    expect(address()).toBe("/findings?sort=where");
    expect(screen.getByText("apps/web/cart.ts:1").innerHTML).toBe("apps/<wbr>web/<wbr>cart.ts:1");
    // No path goes last.
    expect(titles()[0]).toBe("Finding z");
    expect(titles().at(-1)).toBe("Finding name");
  });

  it("leaves a finding's open details open when its dates change", () => {
    vi.useFakeTimers({ now: Date.parse("2026-12-30T02:00:00Z") });
    showFindings();
    const details = document.querySelector("details") as HTMLDetailsElement;
    expect(details.open).toBe(false);
    details.open = true;
    act(() => {
      vi.advanceTimersByTime(3_600_000);
    });
    expect(screen.getByText("3 hours ago")).toBeTruthy();
    expect(document.querySelector("details")?.open).toBe(true);
  });

  it("shows each explanation from the start on one pull request", () => {
    showFindings(FINDINGS.slice(0, 1), "acme/api", 7);
    expect(screen.getByText("Why.").closest("details")).toBeNull();
  });
});
