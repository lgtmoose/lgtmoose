// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../router.js";
import { openMenu, stubApi, stubRadixDom } from "../testing.js";
import type { Me } from "../types.js";
import { placesFor, type Searched } from "./go-to-results.js";
import { contributorPlaces, navGroups, settingsPlaces } from "./nav.js";

const ME: Me = {
  login: "ada",
  orgs: ["acme"],
  repos: 3,
  writeRepos: 3,
  ownerOrgs: [],
  expiresAt: "",
};
const SEARCHED: Searched = {
  repos: ["acme/api", "acme/storefront", "acme/old-storefront"],
  pulls: [
    { repo: "acme/storefront", number: 418 },
    { repo: "acme/api", number: 7 },
    { repo: "acme/storefront", number: 418 },
  ],
};

describe("what Go to finds", () => {
  const menu = navGroups(ME, [], undefined);
  const find = (text: string, searched: Searched | undefined = SEARCHED, current?: string) =>
    placesFor(text, menu, searched, current).flatMap(({ places }) => places);
  const hrefs = (...args: Parameters<typeof find>) => find(...args).map(({ href }) => href);
  const pull = (repo: string, number: number) =>
    `/findings?repo=${encodeURIComponent(repo)}&pr=${number}`;

  it("lists the latest five pull requests, the menu's pages, then the repositories, before anything is typed", () => {
    const found = placesFor("", menu, SEARCHED, undefined);
    expect(found.map(({ label, places }) => [label, places.length])).toEqual([
      ["Latest pull requests", 2],
      ["Pages", 8],
      ["Repositories", 3],
    ]);
    const pulls = [9, 8, 8, 7, 6, 5, 4].map((number) => ({ repo: "acme/api", number }));
    const [latest] = placesFor("", menu, { repos: [], pulls }, undefined);
    expect(latest?.places.map(({ label }) => label)).toEqual(
      [9, 8, 7, 6, 5].map((number) => `acme/api#${number}`),
    );
    // Only an owner has Settings, here as in the menu.
    expect(hrefs("settings")).toEqual([]);
  });

  it("finds the parts of Contributors by their names, an owner's team too", () => {
    const places = (me: Me, text: string) =>
      placesFor(text, navGroups(me, [], undefined), SEARCHED, undefined, [], contributorPlaces(me))
        .filter(({ label }) => label === "Pages")
        .flatMap((group) => group.places.map(({ label, href }) => [label, href]))
        .filter(([, href]) => href?.startsWith("/contributors"));
    const owner: Me = { ...ME, orgs: ["acme"], ownerOrgs: ["acme"] };
    expect(places(ME, "cred")).toEqual([["Your credentials", "/contributors"]]);
    expect(places(ME, "team")).toEqual([]);
    expect(places(owner, "team")).toEqual([["Team", "/contributors?view=team"]]);
    expect(places(owner, "")).toEqual([["Contributors", "/contributors"]]);
    expect(contributorPlaces(owner, false).map(({ label }) => label)).toEqual(["Your credentials"]);
  });

  it("finds an owner's sections of Settings by their names, once something is typed", () => {
    const places = (me: Me, text: string) =>
      placesFor(text, navGroups(me, [], undefined), SEARCHED, undefined, settingsPlaces(me))
        .filter(({ label }) => label === "Settings")
        .flatMap((group) => group.places.map(({ label, href }) => [label, href]));
    const owner: Me = { ...ME, orgs: ["acme"], ownerOrgs: ["acme"] };
    const cloud: Me = {
      ...owner,
      multiTenant: true,
      activeTenantId: "t1",
      activeRole: "owner",
    };
    expect(places(owner, "spe")).toEqual([["Spend", "/settings?section=spend"]]);
    expect(places(owner, "settings verify")).toEqual([
      ["Verify environments", "/settings?section=verify"],
    ]);
    // The page itself, and nothing typed, list none of them.
    expect(places(owner, "settings")).toEqual([]);
    expect(places(owner, "")).toEqual([]);
    // Only Cloud has the organization's repositories and model keys there.
    expect(places(owner, "models")).toEqual([["Models", "/settings?section=models"]]);
    expect(places(owner, "rules")).toEqual([]);
    expect(places(cloud, "keys")).toEqual([["Models and keys", "/settings?section=models"]]);
    expect(places(cloud, "rules")).toEqual([
      ["Repositories and rules", "/settings?section=repositories"],
    ]);
    // Those that are there only with something in them aren't offered.
    expect(places(cloud, "ignored")).toEqual([]);
    expect(places(ME, "spend")).toEqual([]);
    expect(places({ ...cloud, activeRole: "member" }, "spend")).toEqual([]);
  });

  it("finds pages and repositories by any words of their names, those starting with them first", () => {
    expect(hrefs("FIND")).toEqual(["/findings"]);
    expect(find("storefront").map(({ label }) => label)).toEqual([
      "acme/storefront",
      "acme/old-storefront",
      "acme/storefront#418",
    ]);
    expect(hrefs("front old")).toEqual(["/repos?repo=acme%2Fold-storefront"]);
  });

  it("finds a repository's latest three pull requests by its name, after the repository", () => {
    const of = (repo: string, ...numbers: number[]) => numbers.map((number) => ({ repo, number }));
    const pulls = [...of("acme/storefront", 9, 8, 9, 7, 6), ...of("acme/api", 5)];
    const labels = (text: string) => find(text, { ...SEARCHED, pulls }).map(({ label }) => label);
    expect(labels("acme/sto")).toEqual([
      "acme/storefront",
      "acme/storefront#9",
      "acme/storefront#8",
      "acme/storefront#7",
    ]);
    // Three of each, when a name finds several.
    expect(labels("acme").slice(3)).toEqual([
      "acme/storefront#9",
      "acme/storefront#8",
      "acme/storefront#7",
      "acme/api#5",
    ]);
    // Once each, when the number in a name is a pull request's too.
    const named: Searched = { repos: ["acme/app 7"], pulls: of("acme/app 7", 7) };
    expect(find("7", named).map(({ label }) => label)).toEqual(["acme/app 7#7", "acme/app 7"]);
  });

  it("finds a pull request by its number, its repository's name, or its whole name", () => {
    expect(hrefs("418")).toEqual([pull("acme/storefront", 418)]);
    expect(hrefs("#7")).toEqual([pull("acme/api", 7)]);
    // The repository shown first, though no recent run has that number.
    expect(hrefs("418", SEARCHED, "acme/api")).toEqual([
      pull("acme/api", 418),
      pull("acme/storefront", 418),
    ]);
    const both = [pull("acme/storefront", 9), pull("acme/old-storefront", 9)];
    expect(hrefs("storefront 9")).toEqual(both);
    expect(hrefs("storefront #9")).toEqual(both);
    expect(hrefs("Acme/Storefront#9")).toEqual([pull("acme/storefront", 9)]);
    expect(hrefs("acme/unlisted#9")).toEqual([pull("acme/unlisted", 9)]);
    for (const none of ["99", "0", "9999999999", "nowhere 9"]) expect(hrefs(none)).toEqual([]);
  });

  it("opens the dashboard's page for a pasted GitHub link, never the link", () => {
    for (const link of [
      "https://github.com/acme/storefront/pull/418",
      " https://github.com/Acme/Storefront/pull/418/files?w=1#diff-1 ",
      "github.com/acme/storefront/pull/418",
    ]) {
      expect(hrefs(link)).toEqual([pull("acme/storefront", 418)]);
    }
    for (const other of [
      "https://github.com/acme/storefront/issues/418",
      "https://evil.example/acme/storefront/pull/418",
      "https://github.com.evil.example/acme/storefront/pull/418",
      "https://github.com/acme/<b>/pull/418",
      "javascript:alert(1)",
      "//evil.example",
    ]) {
      expect(hrefs(other)).toEqual([]);
    }
  });

  it("answers what it can before the repositories load, and waits with the rest", () => {
    const loading = (text: string) =>
      placesFor(text, menu, undefined, "acme/api").flatMap(({ places }) => places).length;
    expect(loading("usage")).toBe(1);
    expect(loading("https://github.com/acme/storefront/pull/418")).toBe(1);
    expect(loading("418")).toBe(1);
    expect(loading("storefront 418")).toBe(0);
  });

  it("lists eight repositories and says how many more match", () => {
    const repos = Array.from({ length: 30 }, (_, index) => `acme/service-${index}`);
    const [group] = placesFor("service", menu, { repos, pulls: [] }, undefined);
    expect([group?.places.length, group?.more]).toEqual([8, 22]);
  });
});

describe("Go to", () => {
  const API = {
    "GET /api/me": { body: ME },
    "GET /api/repos": {
      body: {
        repos: SEARCHED.repos.map((repo) => ({ repo, openFindings: 0, blocking: 0 })),
      },
    },
    "GET /api/runs": { body: { runs: [] } },
    "GET /api/acceptance": { body: { days: 30, categories: [], repos: [] } },
  };

  /** index.html's elements, with the app in them. */
  async function start(replies: Parameters<typeof stubApi>[0] = {}) {
    const sent = stubApi({ ...API, ...replies });
    const slot = (tag: string, id: string) => {
      const element = document.createElement(tag);
      element.id = id;
      document.body.append(element);
      return element;
    };
    const slots = {
      tools: slot("div", "tools"),
      search: slot("div", "search"),
      organization: slot("div", "organization"),
      nav: slot("nav", "nav"),
      account: slot("div", "account"),
    };
    const main = slot("main", "main");
    main.tabIndex = -1;
    render(<App {...slots} />, { container: main });
    const button = await within(slots.search).findByRole("button", { name: "Go to" });
    await screen.findByRole("heading", { level: 1, name: "Repositories" });
    return { sent, button, main };
  }
  const press = (key: string, more = {}, on: Element = document.activeElement ?? document.body) =>
    fireEvent.keyDown(on, { key, ...more });
  const field = () => screen.getByRole("combobox", { name: /^Go to/ });
  const closed = () => expect(screen.queryByRole("dialog")).toBeNull();
  const type = (value: string) => fireEvent.change(field(), { target: { value } });
  const active = () =>
    document.getElementById(field().getAttribute("aria-activedescendant") ?? "")?.textContent;
  const platform = (name: string) =>
    vi.spyOn(window.navigator, "platform", "get").mockReturnValue(name);

  beforeAll(stubRadixDom);

  beforeEach(() => {
    window.history.replaceState(null, "", "/repos");
    vi.spyOn(window, "scrollTo").mockImplementation(() => undefined);
    platform("Linux x86_64");
  });

  afterEach(() => {
    cleanup();
    document.body.replaceChildren();
    window.history.replaceState(null, "", "/");
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("opens from its button with the field focused, and gives focus back on Escape", async () => {
    const { button } = await start();
    fireEvent.click(button);
    expect(screen.getByRole("dialog", { name: "Go to" })).toBeTruthy();
    expect(document.activeElement).toBe(field());
    type("usage");
    press("Escape");
    await waitFor(closed);
    await waitFor(() => expect(document.activeElement).toBe(button));
    // It starts empty each time.
    fireEvent.click(button);
    expect((field() as HTMLInputElement).value).toBe("");
  });

  it("opens and closes with Ctrl+K, and with Cmd+K on a Mac, where Ctrl+K is the field's", async () => {
    await start();
    expect(press("k", { metaKey: true })).toBe(true);
    closed();
    expect(press("k", { ctrlKey: true })).toBe(false);
    expect(field()).toBeTruthy();
    press("k", { ctrlKey: true });
    await waitFor(closed);
    platform("MacIntel");
    expect(press("k", { ctrlKey: true })).toBe(true);
    closed();
    expect(press("k", { metaKey: true })).toBe(false);
    expect(field()).toBeTruthy();
  });

  it.each([
    ["Russian", "л", "KeyK", true],
    ["Greek", "κ", "KeyK", true],
    ["Dvorak, by its letter", "k", "KeyV", true],
    ["Dvorak, where K's place types T", "t", "KeyK", false],
    ["Russian, another key", "м", "KeyV", false],
  ])("opens with Ctrl+K on another layout: %s", async (_, key, code, opens) => {
    await start();
    expect(press(key, { code, ctrlKey: true })).toBe(!opens);
    expect(screen.queryAllByRole("dialog")).toHaveLength(opens ? 1 : 0);
  });

  it("opens nothing while the Enter that opened it is still held", async () => {
    const { button } = await start();
    fireEvent.click(button);
    await screen.findByText("11 results.");
    expect(active()).toBe("Overview");
    expect(press("Enter", { repeat: true })).toBe(false);
    expect(field()).toBeTruthy();
    expect(window.location.pathname).toBe("/repos");
    press("Enter");
    await waitFor(closed);
    expect(window.location.pathname).toBe("/");
  });

  it("leaves the shortcut alone while a menu or another dialog is open", async () => {
    await start();
    fireEvent.click(screen.getByRole("button", { name: "Open menu" }));
    expect(press("k", { ctrlKey: true })).toBe(true);
    expect(screen.getAllByRole("dialog")).toEqual([screen.getByRole("dialog", { name: "Menu" })]);
    press("Escape");
    await waitFor(closed);
    openMenu(screen.getByRole("button", { name: "Account: ada" }));
    expect(press("k", { ctrlKey: true })).toBe(true);
    closed();
  });

  it("moves through the results with the arrows, round both ends, and opens one with Enter", async () => {
    await start();
    press("k", { ctrlKey: true });
    await screen.findByText("11 results.");
    expect(active()).toBe("Overview");
    press("ArrowUp");
    expect(active()).toBe("acme/old-storefront");
    press("ArrowDown");
    press("ArrowDown");
    expect(active()).toBe("Runs");
    type("storefront 418");
    expect(active()).toBe("acme/storefront#418");
    // Enter that ends an input method's word isn't for the list.
    press("Enter", { isComposing: true });
    expect(field()).toBeTruthy();
    // As Safari sends it: after the word, and only its key code says so.
    press("Enter", { keyCode: 229 });
    expect(field()).toBeTruthy();
    press("Enter");
    await waitFor(closed);
    expect(window.location.pathname + window.location.search).toBe(
      "/findings?repo=acme%2Fstorefront&pr=418",
    );
  });

  it("opens one with a click, and leaves a click for a new tab to the browser", async () => {
    await start();
    press("k", { ctrlKey: true });
    const usage = () => screen.getByRole("option", { name: "Acceptance" });
    // jsdom can't follow it, which is all this stops.
    const stop = (event: Event) => event.preventDefault();
    window.addEventListener("click", stop);
    fireEvent.click(usage(), { ctrlKey: true });
    window.removeEventListener("click", stop);
    expect(window.location.pathname).toBe("/repos");
    fireEvent.click(usage());
    await waitFor(closed);
    expect(window.location.pathname).toBe("/acceptance");
  });

  it("waits for the latest pull requests, and keeps what was chosen while they load", async () => {
    const runs = [{ repo: "acme/storefront", number: 418 }];
    const { button } = await start({ "GET /api/runs": { body: { runs } } });
    let come = (): void => undefined;
    const held = new Promise<void>((resolve) => {
      come = resolve;
    });
    const answer = window.fetch;
    vi.stubGlobal("fetch", async (path: string) => {
      if (path === "/api/runs") await held;
      return answer(path);
    });
    fireEvent.click(button);
    expect(screen.getByText("Loading pull requests…")).toBeTruthy();
    // Nothing is chosen yet, so Enter can't open the wrong place.
    expect(active()).toBeUndefined();
    press("Enter");
    expect(field()).toBeTruthy();
    press("ArrowDown");
    expect(active()).toBe("Overview");
    come();
    await screen.findByRole("option", { name: "acme/storefront#418" });
    expect(active()).toBe("Overview");
    press("ArrowUp");
    expect(active()).toBe("acme/storefront#418");
  });

  it("shows how many it found once something is typed, and tells a screen reader always", async () => {
    await start();
    press("k", { ctrlKey: true });
    const status = await screen.findByText("11 results.");
    expect(status.className).toBe("sr-only");
    expect(status.getAttribute("role")).toBe("status");
    expect(screen.getByText("No pull requests yet.")).toBeTruthy();
    type("sto");
    expect(screen.getByText("2 results.").className).toBe("go-to__status");
  });

  it("asks for repositories and runs only once it's opened, and once", async () => {
    const { sent, button } = await start();
    const asked = () => sent.filter(({ path }) => path === "/api/runs").length;
    expect(asked()).toBe(0);
    fireEvent.click(button);
    await screen.findByText("11 results.");
    press("Escape");
    await waitFor(closed);
    fireEvent.click(button);
    expect(screen.getByText("11 results.")).toBeTruthy();
    expect(asked()).toBe(1);
  });

  it("still finds pages when they can't load, says so, and asks again the next time", async () => {
    let status = 500;
    const { button } = await start({ "GET /api/runs": () => ({ status, body: { runs: [] } }) });
    fireEvent.click(button);
    await screen.findByText(
      "8 results. Couldn't load repositories and pull requests: The dashboard API answered 500.",
    );
    press("Escape");
    await waitFor(closed);
    status = 200;
    fireEvent.click(button);
    await screen.findByText("11 results.");
  });

  it("shows the sign-in page when the session has ended", async () => {
    let status = 200;
    const { button } = await start({
      "GET /api/me": () => ({ status, body: ME }),
      "GET /api/runs": () => ({ status: 401 }),
    });
    status = 401;
    fireEvent.click(button);
    await waitFor(() => expect(document.title).toContain("Sign in"));
    closed();
  });

  it("closes when the back button changes the page", async () => {
    const { button } = await start();
    fireEvent.click(button);
    fireEvent.popState(window);
    await waitFor(closed);
  });

  it("asks again in another organization", async () => {
    const tenants = [
      { tenantId: "t1", login: "acme" },
      { tenantId: "t2", login: "globex" },
    ];
    let activeTenantId = "t1";
    const repos = { t1: "acme/api", t2: "globex/web" } as Record<string, string>;
    const { button } = await start({
      "GET /api/me": () => ({ body: { ...ME, multiTenant: true, tenants, activeTenantId } }),
      "POST /api/tenant": ({ body }) => {
        ({ tenantId: activeTenantId } = body as { tenantId: string });
        return { body: {} };
      },
      "GET /api/repos": () => ({ body: { repos: [{ repo: repos[activeTenantId] }] } }),
    });
    fireEvent.click(button);
    expect(await screen.findByRole("option", { name: "acme/api" })).toBeTruthy();
    press("Escape");
    await waitFor(closed);
    openMenu(screen.getByRole("button", { name: "Organization: acme" }));
    fireEvent.click(screen.getByRole("menuitemradio", { name: "globex" }));
    await screen.findByRole("button", { name: "Organization: globex" });
    press("k", { ctrlKey: true });
    expect(await screen.findByRole("option", { name: "globex/web" })).toBeTruthy();
    expect(screen.queryByRole("option", { name: "acme/api" })).toBeNull();
  });
});
