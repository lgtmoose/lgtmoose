// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "./router.js";
import { openMenu, stubApi, stubRadixDom, learning } from "./testing.js";

const ME = { login: "ada", orgs: ["acme"], repos: 1, writeRepos: 1, ownerOrgs: [], expiresAt: "" };
const REPOS = {
  repos: [{ repo: "acme/api", openFindings: 3, blocking: 1, lastRunAt: undefined }],
};

let nav: HTMLElement;
let account: HTMLElement;

/** The menu's links, in order. */
const links = () => [...nav.querySelectorAll("a")].map((link) => link.getAttribute("href"));

/** index.html's header and main, with the app in them. */
function start() {
  nav = document.createElement("nav");
  account = document.createElement("div");
  const main = document.createElement("main");
  document.body.append(nav, account, main);
  return render(<App nav={nav} account={account} />, { container: main });
}

function go(location: string) {
  act(() => {
    window.history.pushState(null, "", location);
    window.dispatchEvent(new PopStateEvent("popstate"));
  });
}

beforeAll(stubRadixDom);

beforeEach(() => {
  window.history.replaceState(null, "", "/");
});

afterEach(() => {
  window.history.replaceState(null, "", "/");
  cleanup();
  document.body.replaceChildren();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("the router", () => {
  it("shows Loading until the first page is loaded, then the page the pathname names", async () => {
    stubApi({ "GET /api/me": { body: ME }, "GET /api/repos": { body: REPOS } });
    window.history.replaceState(null, "", "/repos");
    start();
    expect(screen.getByText("Loading…")).toBeTruthy();
    expect(await screen.findByRole("heading", { name: "Repositories" })).toBeTruthy();
    expect(screen.getByText("acme/api")).toBeTruthy();
    // The navigation and account, in the header's own elements.
    expect(links()).toEqual([
      "/",
      "/runs",
      "/findings",
      "/learnings",
      "/repos",
      "/usage",
      "/acceptance",
      "/contributors",
    ]);
    expect(within(account).getByRole("button", { name: "Account: ada" })).toBeTruthy();
    // The page shown is the current one.
    const current = nav.querySelectorAll("[aria-current='page']");
    expect([...current].map((link) => link.textContent)).toEqual(["Repositories"]);
  });

  it("lands on the Overview at /, and first in the navigation", async () => {
    stubApi({
      "GET /api/me": { body: ME },
      "GET /api/learnings?status=pending": { body: { learnings: [learning()] } },
    });
    start();
    expect(await screen.findByRole("heading", { name: "Overview" })).toBeTruthy();
    expect(nav.querySelector("a")?.textContent).toBe("Overview");
    const current = nav.querySelectorAll("[aria-current='page']");
    expect([...current].map((link) => link.textContent)).toEqual(["Overview"]);
    // Each reply shows its own answer: the other calls have none here.
    expect(await screen.findByText("1 learning waits for approval.")).toBeTruthy();
    expect(screen.getByText(/^Couldn't check open findings:/)).toBeTruthy();
  });

  it("keeps an unknown path on Repositories, as before the Overview", async () => {
    window.history.replaceState(null, "", "/whatever");
    stubApi({ "GET /api/me": { body: ME }, "GET /api/repos": { body: REPOS } });
    start();
    expect(await screen.findByRole("heading", { name: "Repositories" })).toBeTruthy();
    const current = nav.querySelectorAll("[aria-current='page']");
    expect([...current].map((link) => link.textContent)).toEqual(["Repositories"]);
  });

  it("marks the page a navigation names as current", async () => {
    stubApi({
      "GET /api/me": { body: ME },
      "GET /api/repos": { body: REPOS },
      "GET /api/usage": { status: 500 },
    });
    window.history.replaceState(null, "", "/repos");
    start();
    await screen.findByRole("heading", { name: "Repositories" });
    go("/usage");
    await screen.findByRole("alert");
    const current = nav.querySelectorAll("[aria-current='page']");
    expect([...current].map((link) => link.textContent)).toEqual(["Usage"]);
  });

  it("navigates cleanly on link click via pushState without a full reload", async () => {
    stubApi({
      "GET /api/me": { body: ME },
      "GET /api/repos": { body: REPOS },
      "GET /api/runs": { body: { runs: [] } },
    });
    window.history.replaceState(null, "", "/repos");
    start();
    await screen.findByRole("heading", { name: "Repositories" });
    const runsLink = nav.querySelector('a[href="/runs"]') as HTMLAnchorElement;
    fireEvent.click(runsLink);
    expect(await screen.findByRole("heading", { name: "Review runs" })).toBeTruthy();
    expect(window.location.pathname).toBe("/runs");
  });

  it("normalizes legacy #/... links via replaceState and ignores in-page #anchors", async () => {
    const sent = stubApi({
      "GET /api/me": { body: ME },
      "GET /api/repos": { body: REPOS },
    });
    window.history.replaceState(null, "", "/#/repos");
    start();
    expect(await screen.findByRole("heading", { name: "Repositories" })).toBeTruthy();
    expect(window.location.pathname).toBe("/repos");
    expect(window.location.hash).toBe("");
    const callsBefore = sent.length;
    act(() => {
      window.location.hash = "#settings-byo";
      window.dispatchEvent(new HashChangeEvent("hashchange"));
    });
    expect(sent).toHaveLength(callsBefore);
  });

  it("loads the page a popstate navigation names", async () => {
    const sent = stubApi({
      "GET /api/me": { body: ME },
      "GET /api/repos": { body: REPOS },
      "GET /api/runs?repo=acme%2Fapi&pr=7": { body: { runs: [] } },
    });
    window.history.replaceState(null, "", "/repos");
    start();
    await screen.findByRole("heading", { name: "Repositories" });
    go("/runs?repo=acme/api&pr=7");
    expect(await screen.findByRole("heading", { name: "Review runs on acme/api#7" })).toBeTruthy();
    expect(sent.map((request) => request.path)).toContain("/api/runs?repo=acme%2Fapi&pr=7");
  });

  it("shows the sign-in, without the navigation, when the API says signed out", async () => {
    stubApi({ "GET /api/me": { status: 401 } });
    start();
    expect(await screen.findByRole("link", { name: "Sign in with GitHub" })).toBeTruthy();
    expect(nav.childElementCount).toBe(0);
    expect(account.childElementCount).toBe(0);
  });

  it("shows the sign-in's error on /signed-out without asking the API", async () => {
    const sent = stubApi({});
    window.history.replaceState(null, "", "/signed-out?error=not-member");
    start();
    expect((await screen.findByRole("alert")).textContent).toBe(
      "Your GitHub account isn't a member of an organization this LGTMoose reviews for.",
    );
    expect(sent).toEqual([]);
  });

  it("says what went wrong when a page can't load, and keeps the navigation", async () => {
    stubApi({ "GET /api/me": { body: ME }, "GET /api/usage": { status: 500 } });
    window.history.replaceState(null, "", "/usage");
    start();
    expect((await screen.findByRole("alert")).textContent).toBe("The dashboard API answered 500.");
    expect(links()).toHaveLength(8);
  });

  it("shows a page that throws while it renders as its error, keeps the navigation, and recovers on another page", async () => {
    // React reports an error a boundary caught on the console; keep the test output quiet.
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    stubApi({
      "GET /api/me": { body: ME },
      // A reply missing a field the page reads.
      "GET /api/usage": { body: { days: 30, providers: [], cooldowns: [] } },
      "GET /api/repos": { body: REPOS },
    });
    window.history.replaceState(null, "", "/usage");
    start();
    expect((await screen.findByRole("alert")).textContent).toBe(
      "Cannot destructure property 'caps' of 'spend' as it is undefined.",
    );
    expect(links()).toHaveLength(8);
    expect(within(account).getByRole("button", { name: "Account: ada" })).toBeTruthy();
    go("/repos");
    expect(await screen.findByRole("heading", { name: "Repositories" })).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("drops a load another has overtaken", async () => {
    let answerRepos: (value: Response) => void = () => undefined;
    const fetch = vi.fn((path: string) => {
      if (path === "/api/me") return Promise.resolve(Response.json(ME));
      if (path === "/api/repos") return new Promise<Response>((resolve) => (answerRepos = resolve));
      return Promise.resolve(Response.json({ report: null }));
    });
    vi.stubGlobal("fetch", fetch);
    window.history.replaceState(null, "", "/repos");
    start();
    await waitFor(() => expect(fetch).toHaveBeenCalledWith("/api/repos", expect.anything()));
    go("/acceptance");
    await screen.findByRole("heading", { name: "Acceptance by rule category" });
    await act(async () => answerRepos(Response.json(REPOS)));
    expect(screen.queryByRole("heading", { name: "Repositories" })).toBeNull();
  });

  it("links Settings only for an org owner, and shows anyone else the values only", async () => {
    const SETTINGS = {
      settings: [
        { key: "budgets.monthlyUsd", value: 100, source: "file", default: null, description: "" },
      ],
    };
    stubApi({
      "GET /api/me": { body: { ...ME, ownerOrgs: ["acme"] } },
      "GET /api/repos": { body: REPOS },
    });
    window.history.replaceState(null, "", "/repos");
    start();
    await screen.findByRole("heading", { name: "Repositories" });
    expect(nav.querySelector('a[href="/settings"]')?.textContent).toBe("Settings");
    cleanup();
    document.body.replaceChildren();
    // A member who isn't an owner, at the page's address.
    stubApi({ "GET /api/me": { body: ME }, "GET /api/settings": { body: SETTINGS } });
    window.history.replaceState(null, "", "/settings");
    start();
    expect(await screen.findByRole("heading", { name: "Settings" })).toBeTruthy();
    expect(nav.querySelector('a[href="/settings"]')).toBeNull();
    expect(screen.getByRole("note").textContent).toBe("Only org owners can change settings.");
    expect(screen.getByText("budgets.monthlyUsd")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Save" })).toBeNull();
  });

  it("signs out, then shows the sign-in", async () => {
    const sent = stubApi({
      "GET /api/me": { body: ME },
      "GET /api/repos": { body: REPOS },
      "POST /api/auth/logout": { body: {} },
    });
    const reload = vi.fn();
    const replaceState = vi.spyOn(window.history, "replaceState");
    // A stand-in location: jsdom can't reload the page.
    vi.stubGlobal("location", {
      origin: window.location.origin,
      pathname: "/repos",
      search: "",
      hash: "",
      reload,
    });
    start();
    openMenu(await screen.findByRole("button", { name: "Account: ada" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Sign out" }));
    await waitFor(() => expect(reload).toHaveBeenCalled());
    expect(sent.at(-1)).toMatchObject({ method: "POST", path: "/api/auth/logout" });
    expect(replaceState).toHaveBeenCalledWith(null, "", "/signed-out");
  });

  it("renders extension nav items with requiresOwner gating and isolates extension page errors in PageBoundary", async () => {
    const extension = {
      id: "workspace-insights",
      navItems: [
        { id: "summary", label: "Summary", href: "/insights", requiresOwner: false },
        { id: "admin", label: "Org Admin", href: "/insights/admin", requiresOwner: true },
      ],
      matchesRoute: (pathname: string) =>
        pathname === "/insights" || pathname.startsWith("/insights/"),
      loadPage: async (pathname: string) => {
        if (pathname === "/insights/crash") {
          const Crash = () => {
            throw new Error("extension boom");
          };
          return <Crash />;
        }
        return (
          <section>
            <h1>Extension View</h1>
            <p>{pathname}</p>
          </section>
        );
      },
    };

    // Non-owner sees only requiresOwner: false nav item, and visiting its path renders the extension page.
    stubApi({ "GET /api/me": { body: ME }, "GET /api/repos": { body: REPOS } });
    window.history.replaceState(null, "", "/insights");
    nav = document.createElement("nav");
    account = document.createElement("div");
    const main = document.createElement("main");
    document.body.append(nav, account, main);
    render(<App nav={nav} account={account} extensions={[extension]} />, { container: main });

    expect(await screen.findByRole("heading", { name: "Extension View" })).toBeTruthy();
    expect(nav.querySelector('a[href="/insights"]')?.getAttribute("aria-current")).toBe("page");
    expect(nav.querySelector('a[href="/insights/admin"]')).toBeNull();

    // Render error in an extension page stays contained inside PageBoundary without removing nav.
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    go("/insights/crash");
    expect((await screen.findByRole("alert")).textContent).toBe("extension boom");
    expect(nav.querySelector('a[href="/insights"]')).toBeTruthy();

    // Recovers cleanly when navigating back to a built-in route.
    go("/repos");
    expect(await screen.findByRole("heading", { name: "Repositories" })).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();

    // Org owner sees both requiresOwner: false and requiresOwner: true extension nav items.
    cleanup();
    document.body.replaceChildren();
    stubApi({
      "GET /api/me": { body: { ...ME, ownerOrgs: ["acme"] } },
      "GET /api/repos": { body: REPOS },
    });
    window.history.replaceState(null, "", "/repos");
    nav = document.createElement("nav");
    account = document.createElement("div");
    const ownerMain = document.createElement("main");
    document.body.append(nav, account, ownerMain);
    render(<App nav={nav} account={account} extensions={[extension]} />, { container: ownerMain });
    await screen.findByRole("heading", { name: "Repositories" });
    expect(nav.querySelector('a[href="/insights"]')?.textContent).toBe("Summary");
    expect(nav.querySelector('a[href="/insights/admin"]')?.textContent).toBe("Org Admin");

    // Unsafe extension nav links fall back to "/" instead of emitting protocol-relative or backslash hrefs.
    cleanup();
    document.body.replaceChildren();
    nav = document.createElement("nav");
    account = document.createElement("div");
    const unsafeMain = document.createElement("main");
    document.body.append(nav, account, unsafeMain);
    render(
      <App
        nav={nav}
        account={account}
        extensions={[
          {
            id: "ext-unsafe",
            navItems: [
              { id: "bad-hash", label: "BadHash", href: "#//evil.com", requiresOwner: false },
              { id: "bad-slash", label: "BadSlash", href: "///", requiresOwner: false },
            ],
            matchesRoute: () => false,
            loadPage: async () => <p>noop</p>,
          },
        ]}
      />,
      { container: unsafeMain },
    );
    await screen.findByRole("heading", { name: "Repositories" });
    expect(nav.querySelector('a[href="//evil.com"]')).toBeNull();
    expect(nav.querySelector('a[href="///"]')).toBeNull();
    expect(
      Array.from(nav.querySelectorAll("a"))
        .filter((a) => a.textContent === "BadHash")[0]
        ?.getAttribute("href"),
    ).toBe("/");
    expect(
      Array.from(nav.querySelectorAll("a"))
        .filter((a) => a.textContent === "BadSlash")[0]
        ?.getAttribute("href"),
    ).toBe("/");
  });

  it("renders Organization switcher for multi-tenant users and reloads active tenant role and data on switch (NIC-1556)", async () => {
    let activeTenantId = "tenant-a";
    const tenants = [
      { tenantId: "tenant-a", login: "acme", role: "owner" as const },
      { tenantId: "tenant-b", login: "beta", role: "member" as const },
    ];
    const seenSwitches: string[] = [];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string, init?: RequestInit) => {
        if (input === "/api/me") {
          const active = tenants.find((t) => t.tenantId === activeTenantId)!;
          return Response.json({
            login: "ada",
            orgs: [active.login],
            repos: 1,
            writeRepos: active.role === "owner" ? 1 : 0,
            ownerOrgs: active.role === "owner" ? [active.login] : [],
            expiresAt: "",
            multiTenant: true,
            activeTenantId: active.tenantId,
            activeRole: active.role,
            tenants,
          });
        }
        if (input === "/api/tenant" && init?.method === "POST") {
          const raw = typeof init.body === "string" ? init.body : "{}";
          const body = JSON.parse(raw) as { tenantId: string };
          seenSwitches.push(body.tenantId);
          activeTenantId = body.tenantId;
          return Response.json({ activeTenantId });
        }
        if (input === "/api/repos") {
          const repo = activeTenantId === "tenant-a" ? "acme/api" : "beta/docs";
          return Response.json({
            repos: [{ repo, openFindings: 1, blocking: 0, lastRunAt: undefined }],
          });
        }
        return new Response("not found", { status: 404 });
      }),
    );

    window.history.replaceState(null, "", "/repos");
    nav = document.createElement("nav");
    account = document.createElement("div");
    const main = document.createElement("main");
    document.body.append(nav, account, main);
    render(<App nav={nav} account={account} />, { container: main });

    expect(await screen.findByText("acme/api")).toBeTruthy();
    // Tenant A is owner -> Settings link visible; Organization switcher present.
    expect(nav.querySelector('a[href="/settings"]')).toBeTruthy();
    openMenu(within(account).getByRole("button", { name: "Organization: acme" }));
    const choices = screen.getAllByRole("menuitemradio");
    expect(choices.map((choice) => [choice.textContent, choice.ariaChecked])).toEqual([
      ["acme", "true"],
      ["beta", "false"],
    ]);

    // Switch to Tenant B (member) -> calls POST /api/tenant, reloads data, and hides Settings link.
    fireEvent.click(screen.getByRole("menuitemradio", { name: "beta" }));
    expect(await screen.findByText("beta/docs")).toBeTruthy();
    expect(seenSwitches).toEqual(["tenant-b"]);
    expect(within(account).getByRole("button", { name: "Organization: beta" })).toBeTruthy();
    expect(nav.querySelector('a[href="/settings"]')).toBeNull();
  });
});

describe("the sections of Settings", () => {
  const CAP = "budgets.monthlyUsd";
  const setting = (key: string, value: unknown) => ({
    key,
    value,
    source: "file",
    default: null,
    description: "",
  });
  const tenants = [
    { tenantId: "tenant-a", login: "acme", role: "owner" },
    { tenantId: "tenant-b", login: "beta", role: "owner" },
  ];
  /** An owner of two organizations at an address of Settings; what was asked for is in `sent`. */
  async function at(address: string) {
    let active = "tenant-a";
    const sent = stubApi({
      "GET /api/me": () => ({
        body: {
          ...ME,
          ownerOrgs: ["acme"],
          multiTenant: true,
          activeTenantId: active,
          activeRole: "owner",
          tenants,
        },
      }),
      "GET /api/settings": {
        body: { settings: [setting(CAP, 100), setting("shadow", true)] },
      },
      "POST /api/tenant": ({ body }) => {
        active = (body as { tenantId: string }).tenantId;
        return { body: {} };
      },
    });
    vi.stubGlobal("scrollTo", () => undefined);
    window.history.replaceState(null, "", address);
    start();
    await screen.findByRole("navigation", { name: "Settings sections" });
    return sent;
  }
  const field = () => screen.getByRole("spinbutton") as HTMLInputElement;
  const shown = () =>
    screen.getByRole("region", { name: /^(?!Notifications)/ }).getAttribute("aria-label");
  const section = (name: RegExp) =>
    fireEvent.click(
      within(screen.getByRole("navigation", { name: "Settings sections" })).getByRole("link", {
        name,
      }),
    );
  /** The browser's own Back and Forward. */
  const step = async (by: 1 | -1) => {
    const moved = new Promise((resolve) =>
      window.addEventListener("popstate", resolve, { once: true }),
    );
    await act(async () => {
      window.history.go(by);
      await moved;
    });
  };

  it("open at their address, and keep unsaved edits through links, Back and Forward", async () => {
    const sent = await at("/settings?section=spend");
    expect(shown()).toBe("Spend");
    expect(document.title).toBe("Spend · Settings · LGTMoose");
    const asked = sent.length;
    fireEvent.change(field(), { target: { value: "250" } });

    section(/^Reviews/);
    expect(window.location.search).toBe("?section=reviews");
    expect(shown()).toBe("Reviews");
    await step(-1);
    expect(shown()).toBe("Spend");
    expect(field().value).toBe("250");
    await step(1);
    expect(shown()).toBe("Reviews");
    expect(document.title).toBe("Reviews · Settings · LGTMoose");
    await step(-1);
    expect(field().value).toBe("250");

    // The menu's own link, with no section: the first one.
    fireEvent.click(nav.querySelector('a[href="/settings"]')!);
    expect(shown()).toBe("Spend");
    expect(field().value).toBe("250");
    // None of it loaded anything.
    expect(sent).toHaveLength(asked);
  });

  it("show the one chosen in Go to or the menu though it's shown already, with nothing loaded", async () => {
    const sent = await at("/settings");
    const settingsAsked = () => sent.filter(({ path }) => path === "/api/settings").length;
    expect(shown()).toBe("Spend");
    fireEvent.change(field(), { target: { value: "250" } });
    const box = () =>
      screen.getByRole("searchbox", { name: "Search settings" }) as HTMLInputElement;
    const goTo = async (text: string) => {
      fireEvent.keyDown(document.activeElement!, { key: "k", ctrlKey: true });
      const combobox = await screen.findByRole("combobox");
      fireEvent.change(combobox, { target: { value: text } });
      fireEvent.keyDown(combobox, { key: "Enter" });
    };
    const menu = () => fireEvent.click(nav.querySelector('a[href="/settings"]')!);
    const choices: [() => unknown, string][] = [
      [menu, ""],
      // From plain /settings, where it's the one shown, and again at its own address.
      [() => goTo("spend"), "?section=spend"],
      [() => goTo("spend"), "?section=spend"],
      [menu, ""],
      [() => goTo("settings"), ""],
    ];
    for (const [choose, address] of choices) {
      box().focus();
      fireEvent.change(box(), { target: { value: "shadow" } });
      expect(shown()).toBe("Reviews");
      await choose();
      await waitFor(() => expect(shown()).toBe("Spend"));
      await waitFor(() =>
        expect(document.activeElement).toBe(screen.getByRole("region", { name: "Spend" })),
      );
      expect(window.location.search).toBe(address);
      expect(box().value).toBe("");
      expect(field().value).toBe("250");
    }
    expect(settingsAsked()).toBe(1);
  });

  it("have the keyboard when Go to shows one", async () => {
    await at("/settings?section=reviews");
    expect(document.activeElement).toBe(document.body);
    fireEvent.keyDown(document.body, { key: "k", ctrlKey: true });
    fireEvent.change(await screen.findByRole("combobox"), { target: { value: "settings" } });
    fireEvent.keyDown(screen.getByRole("combobox"), { key: "Enter" });
    await waitFor(() => expect(shown()).toBe("Spend"));
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole("region", { name: "Spend" })),
    );
  });

  it("load again with nothing typed after an organization switch, at the same address", async () => {
    const sent = await at("/settings?section=reviews");
    section(/^Spend/);
    fireEvent.change(field(), { target: { value: "250" } });
    openMenu(within(account).getByRole("button", { name: "Organization: acme" }));
    fireEvent.click(screen.getByRole("menuitemradio", { name: "beta" }));
    await waitFor(() => expect(field().value).toBe("100"));
    expect(within(account).getByRole("button", { name: "Organization: beta" })).toBeTruthy();
    expect(shown()).toBe("Spend");
    expect(screen.queryByText("(unsaved changes)")).toBeNull();
    expect(sent.filter(({ path }) => path === "/api/settings")).toHaveLength(2);
    // Nor does going back bring the last organization's page.
    await step(-1);
    expect(shown()).toBe("Reviews");
    section(/^Spend/);
    expect(field().value).toBe("100");
  });

  it("load with another organization's when the address also named a repository", async () => {
    const sent = await at("/settings?section=spend&repo=acme%2Fapi");
    fireEvent.change(field(), { target: { value: "250" } });
    openMenu(within(account).getByRole("button", { name: "Organization: acme" }));
    fireEvent.click(screen.getByRole("menuitemradio", { name: "beta" }));
    await waitFor(() => expect(field().value).toBe("100"));
    expect(sent.filter(({ path }) => path === "/api/settings")).toHaveLength(2);
  });
});

describe("the tabs of Contributors", () => {
  const person = (login: string, credential: object = {}) => ({
    login,
    you: login === "ada",
    bot: false,
    token: "stored",
    runsOn: "own",
    credentials: [{ providerId: "claude", token: "stored", runsOn: "own", ...credential }],
  });
  const answers = (owner: boolean) => ({
    "GET /api/me": { body: { ...ME, ownerOrgs: owner ? ["acme"] : [] } },
    "GET /api/contributors": {
      body: {
        scope: owner ? "owner" : "self",
        ownerOrgs: owner ? ["acme"] : [],
        available: true,
        enabled: true,
        canChange: true,
        manage: "dashboard",
        lifetimeDays: 365,
        warningDays: 330,
        providers: [
          {
            providerId: "claude",
            harness: "claude-code",
            authMethods: ["oauth-token"],
            forms: [{ auth: "oauth-token", warning: "Token warning." }],
            cli: [],
            removeCommand: "",
          },
        ],
        own: [{ providerId: "claude", accounts: [], canAdd: true, removed: 0 }],
        rows: [
          person("ada", { expiry: "expired" }),
          ...(owner ? [person("bob", { expiry: "expired" }), person("cy")] : []),
        ],
      },
    },
    "GET /api/contributors/waiting": {
      body: {
        scope: "owner",
        available: true,
        pulls: [{ repo: "acme/api", number: 9, author: "dee", since: "2026-11-01T00:00:00Z" }],
      },
    },
  });
  const tabs = () => screen.queryByRole("navigation", { name: "Contributors" });
  const token = () => screen.findByRole<HTMLInputElement>("textbox", { name: /Claude token/ });

  it("say how many of an owner's team need attention, and keep no typed credential", async () => {
    const sent = stubApi(answers(true));
    window.history.replaceState(null, "", "/contributors");
    start();
    fireEvent.change(await token(), { target: { value: "sk-ant-oat01-test" } });
    const team = await within(tabs()!).findByRole("link", { name: "Team 2 need attention" });
    fireEvent.click(team);
    expect(await screen.findByRole("heading", { level: 1, name: "Team" })).toBeTruthy();
    expect(window.location.search).toBe("?view=team");
    expect(document.title).toBe("Team · LGTMoose");
    expect(document.body.innerHTML).not.toContain("sk-ant-oat01-test");
    expect([...document.querySelectorAll("input")].map(({ value }) => value)).toEqual([""]);
    // The same link, still focusable, and now the current one.
    expect(team.getAttribute("aria-current")).toBe("page");
    fireEvent.click(within(tabs()!).getByRole("link", { name: "Your credentials" }));
    expect((await token()).value).toBe("");
    go("/contributors?view=team");
    await screen.findByRole("heading", { level: 1, name: "Team" });
    go("/contributors");
    expect((await token()).value).toBe("");
    expect(sent.every(({ method }) => method === "GET")).toBe(true);
  });

  it("aren't there for anyone else, who sees their own at either address", async () => {
    const sent = stubApi(answers(false));
    window.history.replaceState(null, "", "/contributors?view=team");
    start();
    expect(await token()).toBeTruthy();
    expect(document.title).toBe("Your credentials · LGTMoose");
    expect(tabs()).toBeNull();
    expect(sent.map(({ path }) => path)).toEqual(["/api/me", "/api/contributors"]);
  });

  it("don't show one organization's count for the next, even when its page can't load", async () => {
    let active = "tenant-a";
    const tenants = [
      { tenantId: "tenant-a", login: "acme", role: "owner" },
      { tenantId: "tenant-b", login: "beta", role: "owner" },
    ];
    const owner = answers(true);
    stubApi({
      ...owner,
      "GET /api/me": () => ({
        body: {
          ...owner["GET /api/me"].body,
          multiTenant: true,
          activeTenantId: active,
          activeRole: "owner",
          tenants,
        },
      }),
      "POST /api/tenant": () => {
        active = "tenant-b";
        return { body: { activeTenantId: active } };
      },
      "GET /api/contributors": () =>
        active === "tenant-a" ? owner["GET /api/contributors"] : { status: 500 },
    });
    window.history.replaceState(null, "", "/contributors");
    start();
    await token();
    expect(tabs()?.textContent).toContain("2 need attention");
    openMenu(within(account).getByRole("button", { name: "Organization: acme" }));
    fireEvent.click(screen.getByRole("menuitemradio", { name: "beta" }));
    await within(account).findByRole("button", { name: "Organization: beta" });
    await screen.findByText("The dashboard API answered 500.");
    expect(tabs()?.textContent).toBe("Your credentialsTeam");
  });

  it("aren't there when personal credentials aren't set up, nor is Team in the title", async () => {
    const owner = answers(true);
    const { body } = owner["GET /api/contributors"];
    stubApi({ ...owner, "GET /api/contributors": { body: { ...body, available: false } } });
    window.history.replaceState(null, "", "/contributors?view=team");
    start();
    await screen.findByText("Not set up");
    expect(document.title).toBe("Your credentials · LGTMoose");
    expect(tabs()).toBeNull();
  });

  it("have the first one in the account's menu", async () => {
    stubApi({ ...answers(false), "GET /api/repos": { body: REPOS } });
    window.history.replaceState(null, "", "/repos");
    start();
    await screen.findByRole("heading", { name: "Repositories" });
    openMenu(within(account).getByRole("button", { name: "Account: ada" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Your credentials" }));
    expect(await token()).toBeTruthy();
    expect(window.location.pathname).toBe("/contributors");
    expect(screen.queryByRole("menu")).toBeNull();
  });
});

describe("a change's message on the contributors page", () => {
  /** One person, you, with a Claude token stored. */
  const contributors = () => ({
    scope: "self",
    ownerOrgs: [],
    available: true,
    enabled: true,
    canChange: true,
    manage: "dashboard",
    lifetimeDays: 365,
    warningDays: 330,
    providers: [
      {
        providerId: "claude",
        harness: "claude-code",
        authMethods: ["oauth-token"],
        forms: [{ auth: "oauth-token", warning: "Token warning." }],
        cli: [],
        removeCommand: "pnpm lgtmoose auth remove --mine --id claude",
      },
    ],
    own: [
      {
        providerId: "claude",
        accounts: [{ account: 1, label: "Account 1", state: "ready" }],
        canAdd: true,
        removed: 0,
      },
    ],
    rows: [
      {
        login: "ada",
        you: true,
        bot: false,
        token: "stored",
        runsOn: "own",
        credentials: [{ providerId: "claude", token: "stored", runsOn: "own" }],
      },
    ],
  });
  const STORE = "POST /api/me/credentials/claude/accounts/1";
  const confirmBox = () => screen.getByRole("checkbox") as HTMLInputElement;

  beforeEach(() => {
    window.history.replaceState(null, "", "/contributors");
  });

  async function store() {
    const field = await screen.findByRole("textbox", { name: /Claude token/ });
    fireEvent.change(field, { target: { value: "sk-ant-oat01-test" } });
    fireEvent.click(confirmBox());
    fireEvent.submit(field.closest("form") as HTMLFormElement);
  }

  it("shows what the API did above the page loaded again", async () => {
    stubApi({
      "GET /api/me": { body: ME },
      "GET /api/contributors": { body: contributors() },
      [STORE]: { body: {} },
    });
    start();
    await store();
    expect((await screen.findByText("Your token is stored.")).getAttribute("role")).toBe("status");
    // In the card it was made in, and focused: nowhere else to go back to.
    expect(document.activeElement).toBe(screen.getByText("Your token is stored."));
    // A new page: the form is as new.
    expect(confirmBox().checked).toBe(false);
  });

  it("doesn't show it on another page the person went to while it was sent", async () => {
    let answer: () => void = () => undefined;
    stubApi({
      "GET /api/me": { body: ME },
      "GET /api/contributors": { body: contributors() },
      "GET /api/usage": {
        body: {
          days: 30,
          providers: [],
          cooldowns: [],
          spend: { month: "2026-12", caps: {}, repos: [] },
        },
      },
    });
    const stubbed = globalThis.fetch;
    vi.stubGlobal(
      "fetch",
      vi.fn((path: string, init?: RequestInit) =>
        path === "/api/me/credentials/claude/accounts/1"
          ? new Promise<Response>((resolve) => (answer = () => resolve(Response.json({}))))
          : stubbed(path, init),
      ),
    );
    start();
    await store();
    go("/usage");
    await screen.findByRole("heading", { name: "Provider usage" });
    await act(async () => answer());
    await waitFor(() =>
      expect(screen.getByRole("heading", { name: "Provider usage" })).toBeTruthy(),
    );
    expect(screen.queryByText("Your token is stored.")).toBeNull();
  });

  it("shows a prominent BYO auth-error banner on non-settings routes and clears it when verified in Settings", async () => {
    const credId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const alerts = [
      {
        credentialId: credId,
        kind: "anthropic_api_key",
        reason: "Anthropic rejected the API key (HTTP 401).",
        fallbackToPool: false,
        paused: true,
        updatedAt: "2026-12-12T10:00:00Z",
      },
    ];
    stubApi({
      "GET /api/me": {
        body: {
          ...ME,
          ownerOrgs: ["acme"],
          multiTenant: true,
          activeTenantId: "11111111-1111-4111-8111-111111111111",
          activeRole: "owner",
          byoAlerts: alerts,
        },
      },
      "GET /api/repos": { body: REPOS },
      "GET /api/settings": { body: { settings: [], priceWarnings: [] } },
      "GET /api/byo-credentials": {
        body: {
          plan: "pro",
          eligibility: {
            anthropic_api_key: true,
            openai_api_key: true,
            bedrock_assume_role: false,
          },
          bedrockExternalId: "lgtmoose-11111111-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
          credentials: [
            {
              id: credId,
              kind: "anthropic_api_key",
              fingerprint: "sk-ant-...wxyz",
              roleArn: null,
              externalId: null,
              region: null,
              fallbackToPool: false,
              status: "error",
              lastError: "Anthropic rejected the API key (HTTP 401).",
              lastVerifiedAt: null,
              createdAt: "2026-12-12T09:00:00Z",
              updatedAt: "2026-12-12T10:00:00Z",
            },
          ],
          alerts,
        },
      },
      [`POST /api/byo-credentials/${credId}/verify`]: {
        body: {
          ok: true,
          message: "Anthropic API key verified.",
          credential: {
            id: credId,
            kind: "anthropic_api_key",
            fingerprint: "sk-ant-...wxyz",
            roleArn: null,
            externalId: null,
            region: null,
            fallbackToPool: false,
            status: "active",
            lastError: null,
            lastVerifiedAt: "2026-12-12T12:00:00Z",
            createdAt: "2026-12-12T09:00:00Z",
            updatedAt: "2026-12-12T12:00:00Z",
          },
        },
      },
    });
    window.history.replaceState(null, "", "/repos");
    start();

    expect(await screen.findByRole("heading", { name: "Repositories" })).toBeTruthy();
    const banner = await screen.findByText(/Model credential alert/);
    expect(banner.closest(".byo-banner")?.textContent).toContain(
      "paused reviews (pool fallback is off)",
    );
    const link = screen.getByRole("link", { name: "Review model keys in Settings" });
    expect(link.getAttribute("href")).toBe("/settings?section=models");

    // Navigate to Settings and verify -> banner disappears live.
    fireEvent.click(link);
    expect(await screen.findByRole("heading", { name: "Model keys (BYO)" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Test connection" }));
    await waitFor(() => expect(screen.queryByText(/Model credential alert/)).toBeNull());
  });

  it("treats activeRole='member' as non-owner in ByoErrorBanner and Settings even when ownerOrgs is non-empty", async () => {
    const sent = stubApi({
      "GET /api/me": {
        body: {
          ...ME,
          ownerOrgs: ["org-a"],
          multiTenant: true,
          activeTenantId: "22222222-2222-4222-8222-222222222222",
          activeRole: "member",
          byoAlerts: [
            {
              credentialId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
              kind: "anthropic_api_key",
              reason: "Invalid key.",
              fallbackToPool: false,
              paused: true,
              updatedAt: "2026-12-12T10:00:00Z",
            },
          ],
        },
      },
      "GET /api/settings": { body: { settings: [], priceWarnings: [] } },
    });
    window.history.replaceState(null, "", "/settings");
    start();

    expect(await screen.findByText("Only org owners can change settings.")).toBeTruthy();
    expect(
      screen.getByText("Ask an organization owner to update the model key in Settings."),
    ).toBeTruthy();
    expect(screen.queryByRole("link", { name: "Review model keys in Settings" })).toBeNull();
    expect(nav.querySelector('a[href="/settings"]')).toBeNull();
    expect(sent.map((req) => req.path)).not.toContain("/api/byo-credentials");
  });

  it("names the organization in the findings page's ack commands, with several tenants (NIC-2509)", async () => {
    window.history.replaceState(null, "", "/findings?repo=acme%2Fapi&pr=7");
    const finding = {
      id: "6f0c7c55-1d2b-4c1e-9a43-6b0f2d6f1a01",
      repo: "acme/api",
      number: 7,
      severity: "blocking",
      ruleCategory: "security",
      title: "Token logged",
      body: "The token is written to the log.",
      status: "open",
      source: "self",
      blocker: { reason: "not_rechecked", detail: "old_side" },
    };
    stubApi({
      "GET /api/me": { body: { ...ME, multiTenant: true, activeRole: "member" } },
      "GET /api/findings?repo=acme%2Fapi&pr=7": { body: { findings: [finding], decision: null } },
    });
    start();
    expect(await screen.findByText(/findings ack <id> fixed --org acme`/)).toBeTruthy();
  });

  it.each([
    ["/findings?repo=acme%2Fapi.js&q=a+b", "/findings?repo=acme%2Fapi.js&q=a+b"],
    ["/#/findings?repo=acme/api", "/findings?repo=acme/api"],
  ])("signs in back to %s (NIC-2716)", async (opened, returned) => {
    window.history.replaceState(null, "", opened);
    stubApi({ "GET /api/me": { status: 401 } });
    start();
    const link = await screen.findByRole("link", { name: "Sign in with GitHub" });
    expect(
      new URL(link.getAttribute("href") ?? "", "https://d.example").searchParams.get("next"),
    ).toBe(returned);
  });

  it("signs in back to the page a session ended on, with the filters it has now (NIC-2716)", async () => {
    window.history.replaceState(null, "", "/runs");
    const me = { status: 200, body: { login: "dev", orgs: ["acme"], ownerOrgs: [] } };
    const answers: Parameters<typeof stubApi>[0] = {
      "GET /api/me": me,
      "GET /api/runs": { body: { runs: [] } },
    };
    stubApi(answers);
    start();
    await screen.findByRole("heading", { name: "Review runs" });
    stubApi({ "GET /api/me": { status: 401 } });
    window.history.replaceState(null, "", "/runs?outcome=approve");
    window.dispatchEvent(new PopStateEvent("popstate"));
    const link = await screen.findByRole("link", { name: "Sign in with GitHub" });
    expect(link.getAttribute("href")).toBe("/api/auth/login?next=%2Fruns%3Foutcome%3Dapprove");
  });

  it("keeps OAuth next continuity on /welcome when signed out and renders Welcome in multiTenant mode", async () => {
    window.history.replaceState(null, "", "/welcome");
    stubApi({ "GET /api/me": { status: 401 } });
    start();

    const signInButton = await screen.findByRole("link", { name: "Sign in with GitHub" });
    expect(signInButton.getAttribute("href")).toBe("/api/auth/login?next=%2Fwelcome");
    expect(window.location.pathname).toBe("/welcome");

    cleanup();
    document.body.replaceChildren();
    stubApi({
      "GET /api/me": {
        body: { ...ME, multiTenant: true, ownerOrgs: ["acme"], activeRole: "owner" },
      },
      "GET /api/onboarding": {
        body: {
          organization: {
            tenantId: "11111111-1111-4111-8111-111111111111",
            login: "acme",
            status: "trial",
            activeRole: "owner",
          },
          defaults: {
            shadow: false,
            incrementalReviews: true,
            statusLabels: true,
            commercialPool: true,
            rulepacks: ["generic", "security"],
          },
          repositories: [{ repo: "acme/api", private: true, enabled: true }],
          availableRulePacks: [
            { id: "generic", title: "Generic", description: "Always on.", mandatory: true },
          ],
          selectedRulePacks: ["generic", "security"],
          bootstrapAvailable: true,
          bootstraps: [],
          candidateOpenPulls: [],
          checklist: {
            orgConfirmed: true,
            reposConfigured: true,
            rulePacksConfigured: false,
            bootstrapTriggered: false,
            sampleReviewTriggered: false,
          },
        },
      },
    });
    start();
    expect(await screen.findByRole("heading", { name: "Welcome to LGTMoose Cloud" })).toBeTruthy();
    expect(nav.querySelector('a[href="/welcome"]')?.textContent).toBe("Welcome");
  });
});
