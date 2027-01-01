// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../router.js";
import { openMenu, stubApi, stubRadixDom } from "../testing.js";
import type { Me } from "../types.js";
import { navGroups } from "./nav.js";
import { applyStoredSidebar } from "./sidebar.js";

/** What's around every page: the menu, the drawer, the breadcrumbs, the tabs and loading. */

const ME: Me = {
  login: "ada",
  orgs: ["acme"],
  repos: 1,
  writeRepos: 1,
  ownerOrgs: [],
  expiresAt: "",
};
const REPOS = { repos: [{ repo: "acme/api", openFindings: 3, blocking: 1 }] };

/** index.html's elements, with the app in them. */
function start() {
  const slot = (tag: string, id: string) => {
    const element = document.createElement(tag);
    element.id = id;
    document.body.append(element);
    return element;
  };
  const tools = slot("div", "tools");
  const organization = slot("div", "organization");
  const nav = slot("nav", "nav");
  const account = slot("div", "account");
  const main = slot("main", "main");
  main.tabIndex = -1;
  render(<App nav={nav} account={account} organization={organization} tools={tools} />, {
    container: main,
  });
  return { nav, account, organization, main };
}

/** A `fetch` that answers `/api/me`, and holds every other call until `answer` is given it. */
function heldApi() {
  const held = new Map<string, (response: Response) => void>();
  vi.stubGlobal(
    "fetch",
    vi.fn((path: string) =>
      path === "/api/me"
        ? Promise.resolve(Response.json(ME))
        : new Promise<Response>((resolve) => held.set(path, resolve)),
    ),
  );
  return async (path: string, body: unknown) => {
    await waitFor(() => expect(held.has(path)).toBe(true));
    await act(async () => held.get(path)?.(Response.json(body)));
  };
}

beforeAll(stubRadixDom);

beforeEach(() => {
  window.localStorage.clear();
  window.history.replaceState(null, "", "/repos");
});

afterEach(() => {
  cleanup();
  document.body.replaceChildren();
  delete document.documentElement.dataset.sidebar;
  delete document.documentElement.dataset.theme;
  window.history.replaceState(null, "", "/");
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("the menu", () => {
  const shape = (me: Me) =>
    navGroups(me, [], undefined).map((group) => [
      group.label,
      ...group.items.map((item) => item.label),
    ]);

  it("groups the pages, without the ones only an owner or several tenants have", () => {
    expect(shape(ME)).toEqual([
      [undefined, "Overview"],
      ["Reviews", "Runs", "Findings", "Learnings", "Repositories"],
      ["Insights", "Usage", "Acceptance"],
      ["Organization", "Contributors"],
    ]);
    const owner: Me = { ...ME, ownerOrgs: ["acme"], multiTenant: true, activeRole: "owner" };
    expect(shape(owner)[0]).toEqual([undefined, "Overview", "Welcome"]);
    expect(shape(owner)[3]).toEqual(["Organization", "Contributors", "Settings"]);
    // Not an owner of the organization shown, whatever else they own.
    expect(shape({ ...owner, activeRole: "member" })[3]).toEqual(["Organization", "Contributors"]);
  });

  it("marks Learnings as the page shown on Learn from history", () => {
    const current = navGroups(ME, [], { page: "bootstrap" })
      .flatMap((group) => group.items)
      .filter((item) => item.current);
    expect(current.map((item) => item.label)).toEqual(["Learnings"]);
  });

  it("collapses to icons, and keeps that and the links' names", async () => {
    stubApi({ "GET /api/me": { body: ME }, "GET /api/repos": { body: REPOS } });
    const { nav } = start();
    fireEvent.click(await screen.findByRole("button", { name: "Collapse sidebar" }));
    expect(document.documentElement.dataset.sidebar).toBe("collapsed");
    expect(within(nav).getByRole("link", { name: "Runs" })).toBeTruthy();
    delete document.documentElement.dataset.sidebar;
    applyStoredSidebar();
    expect(document.documentElement.dataset.sidebar).toBe("collapsed");
    fireEvent.click(screen.getByRole("button", { name: "Expand sidebar" }));
    applyStoredSidebar();
    expect(document.documentElement.dataset.sidebar).toBeUndefined();
  });

  it("opens in a drawer, which Escape closes and a link closes as it goes", async () => {
    stubApi({
      "GET /api/me": { body: ME },
      "GET /api/repos": { body: REPOS },
      "GET /api/runs": { body: { runs: [] } },
    });
    start();
    const button = await screen.findByRole("button", { name: "Open menu" });
    button.focus();
    fireEvent.click(button);
    const drawer = screen.getByRole("dialog", { name: "Menu" });
    expect(drawer.contains(document.activeElement)).toBe(true);
    fireEvent.keyDown(drawer, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(button));
    fireEvent.click(button);
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("link", { name: "Runs" }));
    expect(await screen.findByRole("heading", { name: "Review runs" })).toBeTruthy();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("changes the theme from the account menu, and back to the system's", async () => {
    stubApi({ "GET /api/me": { body: ME }, "GET /api/repos": { body: REPOS } });
    start();
    openMenu(await screen.findByRole("button", { name: "Account: ada" }));
    fireEvent.click(screen.getByRole("menuitemradio", { name: "Dark" }));
    expect(document.documentElement.dataset.theme).toBe("dark");
    expect(window.localStorage.getItem("lgtmoose.theme")).toBe("dark");
    // Still open, to see the change and choose again.
    fireEvent.click(screen.getByRole("menuitemradio", { name: "System" }));
    expect(document.documentElement.dataset.theme).toBeUndefined();
    expect(window.localStorage.getItem("lgtmoose.theme")).toBeNull();
  });

  it("names the one organization someone is in, without a menu", async () => {
    const tenants = [{ tenantId: "t1", login: "acme", role: "member" }];
    stubApi({
      "GET /api/me": { body: { ...ME, multiTenant: true, activeTenantId: "t1", tenants } },
      "GET /api/repos": { body: REPOS },
    });
    const { organization } = start();
    await waitFor(() => expect(organization.textContent).toContain("Organization: acme"));
    expect(within(organization).queryByRole("button")).toBeNull();
  });
});

describe("around a page", () => {
  it("links a pull request's runs to what's above it and to its findings", async () => {
    window.history.replaceState(null, "", "/runs?repo=acme%2Fapi&pr=7");
    stubApi({
      "GET /api/me": { body: ME },
      "GET /api/runs?repo=acme%2Fapi&pr=7": { body: { runs: [] } },
    });
    start();
    const crumbs = within(await screen.findByRole("navigation", { name: "Breadcrumbs" }));
    expect(crumbs.getAllByRole("listitem").map((item) => item.textContent)).toEqual([
      "Reviews",
      "Runs",
      "acme/api",
      "#7",
    ]);
    expect(crumbs.getAllByRole("link").map((link) => link.getAttribute("href"))).toEqual([
      "/runs",
      "/runs?repo=acme%2Fapi",
    ]);
    const tabs = within(screen.getByRole("navigation", { name: "acme/api#7" }));
    expect(tabs.getByRole("link", { name: "Findings" }).getAttribute("href")).toBe(
      "/findings?repo=acme%2Fapi&pr=7",
    );
    expect(tabs.getByRole("link", { name: "Runs" }).getAttribute("aria-current")).toBe("page");
    await waitFor(() => expect(document.title).toBe("Review runs on acme/api#7 · LGTMoose"));
  });

  it("puts a repository's summary first in its tabs, and a pull request's without one", async () => {
    window.history.replaceState(null, "", "/repos?repo=acme%2Fapi");
    const sent = stubApi({
      "GET /api/me": { body: ME },
      "GET /api/findings?repo=acme%2Fapi": { body: { findings: [] } },
      "GET /api/runs?repo=acme%2Fapi": { body: { runs: [] } },
      // Spend that can't load leaves the page standing.
      "GET /api/usage": { status: 500 },
    });
    start();
    expect(await screen.findByRole("heading", { level: 1, name: "acme/api" })).toBeTruthy();
    expect(screen.getByText("Couldn't load")).toBeTruthy();
    const tabs = within(screen.getByRole("navigation", { name: "acme/api" }));
    expect(tabs.getAllByRole("link").map((link) => link.textContent)).toEqual([
      "Summary",
      "Findings",
      "Runs",
    ]);
    expect(tabs.getByRole("link", { name: "Summary" }).getAttribute("aria-current")).toBe("page");
    const crumbs = within(screen.getByRole("navigation", { name: "Breadcrumbs" }));
    expect(crumbs.getByRole("link", { name: "Repositories" }).getAttribute("href")).toBe("/repos");
    expect(sent.filter(({ path }) => path.includes("repo=")).length).toBe(2);
  });

  it("shows the next page's outline at once, and a page loading itself again until it's done", async () => {
    const answer = heldApi();
    const { nav, main } = start();
    await answer("/api/repos", REPOS);
    expect(screen.getByText("acme/api")).toBeTruthy();
    // The same page again: it stays.
    fireEvent.click(within(nav).getByRole("link", { name: "Repositories" }));
    expect(screen.getByText("acme/api")).toBeTruthy();
    await answer("/api/repos", REPOS);
    // Another: its outline, and the menu on it, before its answer.
    fireEvent.click(within(nav).getByRole("link", { name: "Runs" }));
    expect(screen.queryByText("acme/api")).toBeNull();
    expect(main.querySelector(".skeleton")?.textContent).toBe("Review runs");
    expect(within(nav).getByRole("link", { current: "page" }).textContent).toBe("Runs");
    expect(screen.getByRole("status").textContent).toBe("Loading…");
    await answer("/api/runs", { runs: [] });
    expect(screen.getByRole("heading", { name: "Review runs" })).toBeTruthy();
    expect(main.querySelector(".skeleton")).toBeNull();
    expect(screen.getByRole("status").textContent).toBe("Review runs");
  });

  it("keeps a failed page's title, and loads it again with Try again", async () => {
    let status = 500;
    stubApi({
      "GET /api/me": { body: ME },
      "GET /api/repos": () => ({ status, body: REPOS }),
    });
    const { main } = start();
    expect((await screen.findByRole("alert")).textContent).toBe("The dashboard API answered 500.");
    expect(screen.getByRole("heading", { level: 1, name: "Repositories" })).toBeTruthy();
    status = 200;
    const retry = screen.getByRole("button", { name: "Try again" });
    retry.focus();
    // Where the keyboard is as the page appears, before anything React does after that.
    let focused: Element | null | undefined;
    const observer = new MutationObserver(() => {
      if (screen.queryByText("acme/api") !== null) focused ??= document.activeElement;
    });
    observer.observe(main, { childList: true, subtree: true });
    fireEvent.click(retry);
    expect(await screen.findByText("acme/api")).toBeTruthy();
    observer.disconnect();
    expect(focused).toBe(main);
    expect(screen.queryByRole("alert")).toBeNull();
    // The button is gone: the keyboard goes on from the page.
    expect(document.activeElement).toBe(main);
  });

  it("starts a page at its top, and goes back to where the last one was scrolled", async () => {
    stubApi({
      "GET /api/me": { body: ME },
      "GET /api/repos": { body: REPOS },
      "GET /api/runs": { body: { runs: [] } },
    });
    let scrollY = 0;
    vi.spyOn(window, "scrollY", "get").mockImplementation(() => scrollY);
    vi.stubGlobal("scrollTo", (_x: number, y: number) => (scrollY = y));
    const { nav } = start();
    await screen.findByText("acme/api");
    scrollY = 600;
    fireEvent.click(within(nav).getByRole("link", { name: "Runs" }));
    await screen.findByRole("heading", { name: "Review runs" });
    expect(scrollY).toBe(0);
    act(() => window.history.back());
    await screen.findByText("acme/api");
    expect(scrollY).toBe(600);
  });

  it("goes back to a list's filters, and where it was scrolled", async () => {
    window.history.replaceState(null, "", "/runs?repo=acme%2Fapi");
    const run = {
      id: "r",
      repo: "acme/api",
      number: 7,
      kind: "full",
      providers: [],
      status: "failed",
    };
    stubApi({
      "GET /api/me": { body: ME },
      "GET /api/repos": { body: REPOS },
      "GET /api/runs?repo=acme%2Fapi": {
        body: { runs: [run, { ...run, id: "s", kind: "first" }] },
      },
    });
    let scrollY = 0;
    vi.spyOn(window, "scrollY", "get").mockImplementation(() => scrollY);
    vi.stubGlobal("scrollTo", (_x: number, y: number) => (scrollY = y));
    const { nav } = start();
    openMenu(await screen.findByRole("combobox", { name: "Kind" }));
    const first = screen.getByRole("option", { name: "first" });
    first.focus();
    fireEvent.keyDown(first, { key: "Enter" });
    scrollY = 300;
    fireEvent.click(within(nav).getByRole("link", { name: "Repositories", hidden: true }));
    await screen.findByRole("heading", { name: "Repositories" });
    act(() => window.history.back());
    await screen.findByText("1 of 2 review runs match");
    expect(window.location.search).toBe("?repo=acme%2Fapi&kind=first");
    expect(scrollY).toBe(300);
  });

  it("leaves the last organization's repository out of the next one's list", async () => {
    const tenants = ["acme", "beta"].map((login) => ({ tenantId: login, login, role: "member" }));
    window.history.replaceState(null, "", "/findings?repo=acme%2Fapi&pr=7&severity=nit&q=x");
    stubApi({
      "GET /api/me": { body: { ...ME, multiTenant: true, activeTenantId: "acme", tenants } },
      "GET /api/repos": { body: REPOS },
      "GET /api/findings?repo=acme%2Fapi&pr=7": { body: { findings: [] } },
      "GET /api/findings": { body: { findings: [] } },
      "POST /api/tenant": { body: { activeTenantId: "beta" } },
    });
    start();
    await screen.findByRole("heading", { name: "acme/api#7" });
    openMenu(screen.getByRole("button", { name: "Organization: acme" }));
    fireEvent.click(screen.getByRole("menuitemradio", { name: "beta" }));
    await screen.findByRole("heading", { name: "Open findings" });
    expect(screen.getByText("No open findings.")).toBeTruthy();
    expect(window.location.search).toBe("?severity=nit&q=x");
  });

  it("stays where it's scrolled when a notice shows, after going back", async () => {
    const tenants = ["acme", "beta"].map((login) => ({ tenantId: login, login, role: "member" }));
    stubApi({
      "GET /api/me": { body: { ...ME, multiTenant: true, activeTenantId: "acme", tenants } },
      "GET /api/repos": { body: REPOS },
      "GET /api/runs": { body: { runs: [] } },
      "POST /api/tenant": { status: 403, body: { error: "You can't open beta." } },
    });
    let scrollY = 0;
    vi.spyOn(window, "scrollY", "get").mockImplementation(() => scrollY);
    vi.stubGlobal("scrollTo", (_x: number, y: number) => (scrollY = y));
    const { nav } = start();
    await screen.findByText("acme/api");
    scrollY = 200;
    fireEvent.click(within(nav).getByRole("link", { name: "Runs" }));
    await screen.findByRole("heading", { name: "Review runs" });
    act(() => window.history.back());
    await screen.findByText("acme/api");
    expect(scrollY).toBe(200);
    scrollY = 700;
    openMenu(screen.getByRole("button", { name: "Organization: acme" }));
    fireEvent.click(screen.getByRole("menuitemradio", { name: "beta" }));
    expect(await screen.findByText("You can't open beta.")).toBeTruthy();
    expect(scrollY).toBe(700);
  });

  describe("the focus after an organization switch (NIC-2718)", () => {
    const REFUSED = { status: 403, body: { error: "You can't open beta." } };
    /** Starts the app, where a switch gets `reply` once `come` is called. */
    async function startSwitching(reply: { status?: number; body: unknown } = REFUSED) {
      const tenants = ["acme", "beta"].map((login) => ({ tenantId: login, login, role: "member" }));
      stubApi({
        "GET /api/me": { body: { ...ME, multiTenant: true, activeTenantId: "acme", tenants } },
        "GET /api/repos": { body: REPOS },
        "POST /api/tenant": reply,
      });
      let come = (): void => undefined;
      const held = new Promise<void>((resolve) => {
        come = resolve;
      });
      const answer = window.fetch;
      vi.stubGlobal("fetch", async (path: string, init?: RequestInit) => {
        if (path === "/api/tenant") await held;
        return answer(path, init);
      });
      const slots = start();
      await screen.findByText("acme/api");
      return { ...slots, come: () => act(() => come()) };
    }
    const organizationButton = () => screen.getByRole("button", { name: "Organization: acme" });
    /** Picks the other organization with the keyboard, and waits for the menu to close. */
    async function pick() {
      openMenu(organizationButton());
      const beta = screen.getByRole("menuitemradio", { name: "beta" });
      beta.focus();
      fireEvent.keyDown(beta, { key: "Enter" });
      await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
      await waitFor(() => expect((organizationButton() as HTMLButtonElement).disabled).toBe(true));
    }

    it("is on the new page after one that worked", async () => {
      const { main, come } = await startSwitching({ body: {} });
      await pick();
      come();
      await waitFor(() => expect((organizationButton() as HTMLButtonElement).disabled).toBe(false));
      expect(document.activeElement).toBe(main);
    });

    it("is back on the organization button after a refused one", async () => {
      const { come } = await startSwitching();
      await pick();
      come();
      await screen.findByText("You can't open beta.");
      await waitFor(() => expect(document.activeElement).toBe(organizationButton()));
    });

    it("stays where the person has moved it", async () => {
      const { nav, come } = await startSwitching();
      await pick();
      const runs = within(nav).getByRole("link", { name: "Runs" });
      runs.focus();
      come();
      await screen.findByText("You can't open beta.");
      expect(document.activeElement).toBe(runs);
    });

    it("is on the button that opens the menu after a refused one, on a phone", async () => {
      const { come } = await startSwitching();
      const open = screen.getByRole("button", { name: "Open menu" });
      fireEvent.click(open);
      await screen.findByRole("dialog", { name: "Menu" });
      await pick();
      come();
      await screen.findByText("You can't open beta.");
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      await waitFor(() => expect(document.activeElement).toBe(open));
    });
  });
});
