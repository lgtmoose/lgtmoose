// @vitest-environment jsdom
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { fakeControls, openMenu, renderSettings, stubApi, stubRadixDom } from "../testing.js";
import type { ByoCredentialsState, OrgSettingsState, Setting } from "../types.js";
import { loadSettings, SettingsPage, type SettingsData } from "./settings.js";

const setting = (key: string, value: unknown): Setting => ({
  key,
  value,
  source: "file",
  default: null,
  description: "",
});
const SHADOW = setting("shadow", true);
const CAP = setting("budgets.monthlyUsd", 100);
const SETTINGS = [
  setting("providers.codex.models.fast", "gpt"),
  CAP,
  SHADOW,
  setting("commandAliases", []),
  setting("tickets.maxPerPullRequest", 3),
  setting("access.whenMissing", "block"),
  setting("future.flag", true),
];

const ORG: OrgSettingsState = {
  organization: { tenantId: "t1", login: "acme", plan: "pro", status: "active" },
  repositories: [{ repo: "acme/api", private: true, enabled: true }],
  availableRulePacks: [
    { id: "typescript", title: "TypeScript", description: "TS rules.", mandatory: false },
  ],
  selectedRulePacks: [],
  tickets: { linear: { configured: false, status: "none", teamKeys: [] } },
  spend: { monthlyUsd: 150, overageEnabled: false, overageUnitPriceUsd: 0.25 },
  members: [],
};
const KEYS: ByoCredentialsState = {
  plan: "pro",
  eligibility: { anthropic_api_key: true, openai_api_key: true, bedrock_assume_role: true },
  bedrockExternalId: "lgtmoose-t1",
  credentials: [],
  alerts: [],
};
const VERIFY: NonNullable<SettingsData["verify"]> = {
  repos: ["acme/web"],
  view: { repo: "acme/web", environments: [] },
};
const IGNORED = [{ key: "providers.old.models.fast", value: "x", reason: "not in the file" }];
const CLOUD = { settings: SETTINGS, org: ORG, byo: KEYS, verify: VERIFY, ignored: IGNORED };

const links = () =>
  within(screen.getByRole("navigation", { name: "Settings sections" })).getAllByRole("link");
const link = (name: string | RegExp) =>
  within(screen.getByRole("navigation", { name: "Settings sections" })).getByRole("link", { name });
/** The section shown, and its cards. */
const shown = () => ({
  section: screen.getByRole("region", { name: /^(?!Notifications)/ }).getAttribute("aria-label"),
  cards: screen.queryAllByRole("heading", { level: 2 }).map((heading) => heading.textContent),
});
const field = (name: string) => screen.getByLabelText(name) as HTMLInputElement;
/** The sections whose link says they have unsaved changes. */
const marked = () =>
  links()
    .map((one) => one.textContent)
    .filter((text) => text?.endsWith(" (unsaved changes)"))
    .map((text) => text?.replace(" (unsaved changes)", ""));

beforeAll(stubRadixDom);

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("the Settings page's sections", () => {
  it("are, for an owner of a Cloud organization, each card's with one shown at a time", () => {
    const { goTo } = renderSettings(<SettingsPage {...CLOUD} owner={true} login="ada" />);
    expect(links().map((one) => [one.textContent, one.getAttribute("href")])).toEqual([
      ["Repositories and rules", "/settings?section=repositories"],
      ["Models and keys", "/settings?section=models"],
      ["Spend", "/settings?section=spend"],
      ["Reviews", "/settings?section=reviews"],
      ["Commands", "/settings?section=commands"],
      ["Tickets", "/settings?section=tickets"],
      ["Access", "/settings?section=access"],
      ["Verify environments", "/settings?section=verify"],
      ["Ignored overrides", "/settings?section=ignored"],
      ["Other", "/settings?section=other"],
    ]);
    // With no section in the address, the first.
    expect(shown()).toEqual({
      section: "Repositories and rules",
      cards: ["Repositories in scope", "Rule packs"],
    });
    for (const [id, cards] of [
      ["models", ["Models and providers", "Model keys (BYO)"]],
      ["spend", ["Spend & overage caps", "Plan & billing", "Budgets and prices"]],
      ["reviews", ["Mode"]],
      ["commands", ["Commands"]],
      ["tickets", ["Ticket provider (Linear)", "Ticket checks"]],
      ["access", ["Access", "Members & roles"]],
      ["verify", ["Verify environments"]],
      ["ignored", ["Ignored overrides"]],
      ["other", ["Other"]],
    ] as const) {
      goTo(id);
      expect(shown().cards, id).toEqual(cards);
    }
    expect(screen.getByText(/doesn't know by name/)).toBeTruthy();
  });

  it("are only the settings anyone may read, for a member", () => {
    const { goTo } = renderSettings(
      <SettingsPage {...CLOUD} owner={false} login="mo" />,
      // Sections a member doesn't have: the first is shown, and nothing says there are more.
      "verify",
    );
    const names = ["Models", "Spend", "Reviews", "Commands", "Tickets", "Access", "Other"];
    expect(links().map((one) => one.textContent)).toEqual(names);
    expect(shown()).toEqual({ section: "Models", cards: ["Models and providers"] });
    expect(link("Models").getAttribute("aria-current")).toBe("page");
    expect(document.title).toBe("Models · Settings · LGTMoose");
    goTo("repositories");
    expect(shown().section).toBe("Models");
    goTo("access");
    expect(shown().cards).toEqual(["Access"]);
  });

  it("are those that don't need the list, under its error, when it can't be given", async () => {
    stubApi({
      "GET /api/settings": { status: 409, body: { error: "invalid", stored: ["shadow"] } },
      "GET /api/org/settings": { body: ORG },
    });
    const data = await loadSettings({ org: true });
    const { goTo } = renderSettings(<SettingsPage {...data} owner={true} login="ada" />, "reviews");
    expect(links().map((one) => one.textContent)).toEqual([
      "Repositories and rules",
      "Spend",
      "Tickets",
      "Access",
    ]);
    for (const id of ["repositories", "access"] as const) {
      goTo(id);
      expect(screen.getByRole("alert").textContent).toBe("invalid");
      expect(screen.getByRole("button", { name: "Reset to file" })).toBeTruthy();
    }
  });

  it("don't hide that the organization's settings couldn't be loaded", () => {
    renderSettings(
      <SettingsPage settings={SETTINGS} orgError="It's down." owner={true} login="ada" />,
      "commands",
    );
    expect(screen.getByRole("alert").textContent).toBe(
      "The organization's settings couldn't be loaded: It's down.",
    );
    expect(shown().section).toBe("Commands");
  });

  it("take focus and the title when shown, but not on the first", () => {
    const controls = fakeControls();
    const { goTo } = renderSettings(
      <SettingsPage {...CLOUD} owner={true} login="ada" />,
      undefined,
      controls,
    );
    expect(document.activeElement).toBe(document.body);
    fireEvent.click(link("Spend"));
    expect(controls.navigations).toEqual(["/settings?section=spend"]);
    goTo("spend");
    expect(document.activeElement).toBe(screen.getByRole("region", { name: "Spend" }));
    expect(document.title).toBe("Spend · Settings · LGTMoose");
    // Its own link only goes to it: following it would load the page again.
    link("Spend").focus();
    fireEvent.click(link("Spend"));
    expect(controls.navigations).toHaveLength(1);
    expect(document.activeElement).toBe(screen.getByRole("region", { name: "Spend" }));
  });
});

describe("a list left open in a section", () => {
  it("closes as another one shows, with nothing chosen or sent, and doesn't open again", () => {
    const sent = stubApi({});
    const member = {
      id: "m2",
      githubUserId: 2,
      login: "bob",
      githubRole: "member",
      dashboardRole: "member",
      lastSeenAt: "2026-11-01T00:00:00Z",
      updatedAt: "2026-11-01T00:00:00Z",
    } as const;
    const { goTo } = renderSettings(
      <SettingsPage {...CLOUD} org={{ ...ORG, members: [member] }} owner={true} login="ada" />,
      "access",
    );
    openMenu(screen.getByRole("combobox", { name: "Dashboard role for bob" }));
    expect(screen.getByRole("option", { name: "Owner" })).toBeTruthy();
    // As Back does.
    goTo("spend");
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole("region", { name: "Spend" }));
    goTo("access");
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(screen.getByRole("combobox", { name: "Dashboard role for bob" }).textContent).toBe(
      "Member",
    );
    expect(sent).toEqual([]);
  });
});

describe("unsaved changes in a section", () => {
  it("are kept in another one, and marked on the section's link until saved or undone", async () => {
    stubApi({
      "PUT /api/settings/budgets.monthlyUsd": {
        body: { key: CAP.key, value: 250, source: "database" },
      },
    });
    const { goTo } = renderSettings(<SettingsPage {...CLOUD} owner={true} login="ada" />, "spend");
    expect(marked()).toEqual([]);
    fireEvent.change(field(`New value for ${CAP.key}`), { target: { value: "250" } });
    expect(marked()).toEqual(["Spend"]);
    goTo("reviews");
    fireEvent.click(screen.getByRole("switch", { name: "New value for shadow" }));
    expect(marked()).toEqual(["Spend", "Reviews"]);
    fireEvent.click(screen.getByRole("switch", { name: "New value for shadow" }));
    expect(marked()).toEqual(["Spend"]);
    goTo("spend");
    expect(field(`New value for ${CAP.key}`).value).toBe("250");
    fireEvent.submit(field(`New value for ${CAP.key}`));
    await waitFor(() => expect(marked()).toEqual([]));
  });

  it("are marked for the organization's cards, model keys and verify environments too", () => {
    const { goTo } = renderSettings(<SettingsPage {...CLOUD} owner={true} login="ada" />);
    /** Changes a field there and back: marked, then not. */
    const both = (section: string, change: () => void, undo: () => void = change) => {
      change();
      expect(marked()).toEqual([section]);
      undo();
      expect(marked()).toEqual([]);
    };
    const typing = (name: string, was = "") => {
      const type = (value: string) => () => fireEvent.change(field(name), { target: { value } });
      return [type("something"), type(was)] as const;
    };
    both("Repositories and rules", () =>
      fireEvent.click(screen.getByRole("checkbox", { name: /acme\/api/ })),
    );
    both("Repositories and rules", () =>
      fireEvent.click(screen.getByRole("checkbox", { name: /TypeScript/ })),
    );
    goTo("models");
    both("Models and keys", ...typing("Anthropic API key"));
    both("Models and keys", ...typing("Bedrock IAM Role ARN"));
    goTo("spend");
    both("Spend", ...typing("Monthly spend cap (USD)", "150"));
    goTo("tickets");
    both("Tickets", ...typing("Linear API key"));
    both("Tickets", ...typing("Team keys (comma-separated, optional)"));
    goTo("verify");
    both("Verify environments", ...typing("In environment"));
    both("Verify environments", ...typing("Value"));
    both("Verify environments", ...typing("Variable 1 value"));
  });
});

describe("a change that's refused after its section was left", () => {
  const notMade = () => screen.queryAllByRole("alert").map((alert) => alert.textContent);

  it("says so where the person is, with a link, until they go back", async () => {
    let answer: (value: Response) => void = () => undefined;
    vi.stubGlobal(
      "fetch",
      vi.fn(() => new Promise<Response>((resolve) => (answer = resolve))),
    );
    const controls = fakeControls();
    const { goTo } = renderSettings(
      <SettingsPage {...CLOUD} owner={true} login="ada" />,
      "spend",
      controls,
    );
    fireEvent.change(field(`New value for ${CAP.key}`), { target: { value: "5" } });
    fireEvent.submit(field(`New value for ${CAP.key}`));
    goTo("commands");
    await act(async () => answer(Response.json({ error: "Too small." }, { status: 400 })));
    expect(notMade()).toEqual(["Spend: that didn't work.Too small."]);
    expect(marked()).toEqual(["Spend"]);
    fireEvent.click(within(screen.getByRole("alert")).getByRole("link", { name: "Spend" }));
    expect(controls.navigations).toEqual(["/settings?section=spend"]);
    goTo("spend");
    // Under the field, as it is when they never left.
    expect(notMade()).toEqual(["Too small."]);
    goTo("commands");
    expect(notMade()).toEqual([]);
  });

  it("does too for the organization's cards, model keys and verify environments", async () => {
    const no = { status: 400, body: { error: "No." } };
    stubApi({
      "POST /api/org/settings/repositories": no,
      "POST /api/byo-credentials": no,
      "PUT /api/verify/environments/acme%2Fweb/staging/variables/PORT": no,
    });
    const { goTo } = renderSettings(<SettingsPage {...CLOUD} owner={true} login="ada" />);
    fireEvent.click(screen.getByRole("checkbox", { name: /acme\/api/ }));
    fireEvent.click(screen.getByRole("button", { name: "Save repositories" }));
    goTo("models");
    await waitFor(() => expect(notMade()).toEqual([expect.stringMatching(/^Repositories.*No\.$/)]));
    fireEvent.change(field("Anthropic API key"), { target: { value: "sk-ant-12345678" } });
    fireEvent.submit(field("Anthropic API key"));
    goTo("repositories");
    await waitFor(() => expect(notMade()).toEqual([expect.stringMatching(/^Models.*No\.$/)]));
    goTo("verify");
    fireEvent.change(field("In environment"), { target: { value: "staging" } });
    fireEvent.change(field("Name"), { target: { value: "PORT" } });
    fireEvent.submit(field("Name"));
    goTo("models");
    await waitFor(() => expect(notMade()).toContainEqual(expect.stringMatching(/^Verify.*$/)));
  });
});

describe("the search over the sections", () => {
  const box = () => screen.getByRole("searchbox", { name: "Search settings" }) as HTMLInputElement;
  const search = (text: string) => fireEvent.change(box(), { target: { value: text } });
  const count = () => within(screen.getByRole("search")).getByRole("status").textContent;
  /** What's shown: each section, its cards, and the settings in them. */
  const found = () =>
    screen.queryAllByRole("region", { name: /^(?!Notifications)/ }).map((region) => {
      const [title, ...cards] = within(region).getAllByRole("heading", { level: 2 });
      const settings = [...region.querySelectorAll("[data-setting]")]
        .filter((row) => row.closest("[hidden]") === null)
        .map((row) => row.getAttribute("data-setting"));
      return [title?.textContent, cards.map((card) => card.textContent), settings];
    });
  const start = (owner = true, section: "spend" | undefined = "spend") => {
    const controls = fakeControls();
    const settings = [
      ...SETTINGS,
      { ...setting("learnings.maxActive", 50), description: "How many rules a review reads." },
      setting("budgets.prices.fast.input", 1),
      setting("budgets.prices.fast.output", 5),
    ];
    const page = <SettingsPage {...CLOUD} settings={settings} owner={owner} login="ada" />;
    return { controls, ...renderSettings(page, section, controls) };
  };

  beforeEach(() => {
    vi.spyOn(window, "scrollTo").mockImplementation(() => undefined);
  });

  it("shows each section's matches in place, by name, key, help or heading, and then the section again", () => {
    start();
    const before = shown();
    expect(count()).toBe("");
    search("SHADOW");
    expect(found()).toEqual([["Reviews", ["Mode"], ["shadow"]]]);
    expect(count()).toBe("1 result");
    // No section is the one shown.
    expect(links().some((one) => one.hasAttribute("aria-current"))).toBe(false);
    // Words in any order, from a setting's help and its heading.
    search("reads learnings");
    expect(found()).toEqual([["Reviews", ["Pipeline and batching"], ["learnings.maxActive"]]]);
    // In several sections, with the organization's cards, which are found as a whole.
    search("monthly");
    expect(found()).toEqual([
      ["Spend", ["Spend & overage caps", "Budgets and prices"], ["budgets.monthlyUsd"]],
    ]);
    search("model");
    expect(found().map(([title]) => title)).toEqual([
      "Models and keys",
      "Spend",
      "Ignored overrides",
    ]);
    // The prices, as one.
    search("prices output");
    expect(found()).toEqual([
      [
        "Spend",
        ["Budgets and prices"],
        ["budgets.prices.fast.input", "budgets.prices.fast.output"],
      ],
    ]);
    expect(count()).toBe("1 result");
    // A section's own name finds all that's in it.
    search("verify env");
    expect(found()).toEqual([["Verify environments", ["Verify environments"], []]]);
    search("  ");
    expect(shown()).toEqual(before);
    expect(count()).toBe("");
  });

  it("says when nothing matches, which values never do, and empties on Escape", () => {
    start();
    // The value of a setting, and a repository of the organization's.
    for (const text of ["gpt", "acme/api"]) {
      search(text);
      expect(found(), text).toEqual([]);
      expect(count()).toBe(`Nothing here matches “${text}”.`);
    }
    fireEvent.keyDown(box(), { key: "Escape" });
    expect(box().value).toBe("");
    expect(shown().section).toBe("Spend");
  });

  it("finds nothing of the owners' cards for a member", () => {
    start(false, undefined);
    search("linear");
    expect(found()).toEqual([]);
    search("monthlyUsd");
    expect(found()).toEqual([["Spend", ["Budgets and prices"], ["budgets.monthlyUsd"]]]);
    expect(screen.queryByRole("textbox", { name: /New value/ })).toBeNull();
  });

  it("goes to a section from its name over the results, or from the list", () => {
    const { controls, goTo } = start();
    search("usd");
    // The section it was in already: no address to go to.
    fireEvent.click(within(screen.getByRole("heading", { name: "Spend" })).getByRole("link"));
    expect(controls.navigations).toEqual([]);
    expect(box().value).toBe("");
    expect(shown().section).toBe("Spend");
    expect(document.activeElement).toBe(screen.getByRole("region", { name: "Spend" }));
    search("shadow");
    fireEvent.click(link("Reviews"));
    expect(controls.navigations).toEqual(["/settings?section=reviews"]);
    goTo("reviews");
    expect(box().value).toBe("");
    expect(shown().section).toBe("Reviews");
    expect(document.activeElement).toBe(screen.getByRole("region", { name: "Reviews" }));
  });

  it("counts what it shows, for every word a card says it's for", () => {
    start();
    /** What a card says it's for: its heading's own box. */
    const heads = [...document.querySelectorAll("section[id^=settings-] .card h2")].map((h) => ({
      card: h.closest(".card")!,
      words: [...h.parentElement!.children].flatMap(
        ({ textContent }) => textContent?.toLowerCase().match(/[a-z][a-z-]{3,}/g) ?? [],
      ),
    }));
    expect(heads).toHaveLength(17);
    const seen = (element: Element) => element.closest("[hidden]") === null;
    // The organization's cards, the keys and the like: those that aren't a list of settings.
    const whole = heads.filter(({ card }) => card.querySelector("[data-setting]") === null);
    expect(whole.length).toBeGreaterThan(7);
    const words = new Set([...heads.flatMap((head) => head.words), "openai", "anthropic"]);
    expect([...words]).toEqual(expect.arrayContaining(["encrypted", "unit", "bedrock"]));
    for (const word of words) {
      search(word);
      const settings = [...document.querySelectorAll("[data-setting]")].filter(seen);
      const prices = settings.filter((one) =>
        one.getAttribute("data-setting")!.startsWith("budgets.prices."),
      );
      const cards = whole.filter(({ card }) => seen(card));
      const shownNow = settings.length - prices.length + Math.min(prices.length, 1) + cards.length;
      expect([word, Number.parseInt(count()!, 10) || 0]).toEqual([word, shownNow]);
      // No section's name over nothing, and no card with nothing in it.
      for (const [title, inIt] of found())
        expect(inIt, `${word}: ${String(title)}`).not.toEqual([]);
      // What a card says finds it.
      const says = whole.filter((head) => head.words.includes(word)).map(({ card }) => card);
      expect(says.every(seen), word).toBe(true);
    }
  });

  it("drops a refused change's message when its own form saves, not when another does", async () => {
    let refuse = true;
    const answer = (): { status?: number; body: unknown } =>
      refuse ? { status: 400, body: { error: "No." } } : { body: ORG };
    stubApi({
      "POST /api/org/settings/spend": answer,
      "POST /api/org/settings/repositories": answer,
      "POST /api/org/settings/rule-packs": { status: 400, body: { error: "Packs." } },
      [`PUT /api/settings/${CAP.key}`]: () =>
        refuse
          ? { status: 400, body: { error: "Too small." } }
          : { body: { value: 7, source: "database" } },
    });
    start();
    const alerts = () =>
      screen
        .queryAllByRole("alert")
        .map((alert) => alert.textContent)
        .filter((text) => text?.includes("that didn't work"));
    const press = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
    const cap = () => field(`New value for ${CAP.key}`);
    // Each is refused once the search hides it.
    const capSays = "Spend: that didn't work.Too small.";
    const spend = "Spend: that didn't work.No.";
    const repos = "Repositories and rules: that didn't work.No.";
    const packs = "Repositories and rules: that didn't work.Packs.";
    const says = (...expected: string[]) => waitFor(() => expect(alerts()).toEqual(expected));
    search("budgets.monthlyUsd");
    fireEvent.change(cap(), { target: { value: "7" } });
    fireEvent.submit(cap());
    search("shadow");
    await says(capSays);
    search("overage");
    fireEvent.click(screen.getByRole("switch", { name: "Allow pay-as-you-go overage" }));
    press("Save spend caps");
    search("shadow");
    await says(capSays, spend);
    search("repositories scope");
    fireEvent.click(screen.getByRole("checkbox", { name: /acme\/api/ }));
    press("Save repositories");
    search("shadow");
    await says(repos, capSays, spend);
    search("rule packs");
    press("Save rule packs");
    search("shadow");
    await says(repos, packs, capSays, spend);

    refuse = false;
    search("budgets.monthlyUsd");
    fireEvent.submit(cap());
    await says(repos, packs, spend);
    search("overage");
    press("Save spend caps");
    await says(repos, packs);
    search("repositories scope");
    press("Save repositories");
    await says(packs);
  });

  it("keeps what's typed, and says above the results when a change it hides is refused", async () => {
    let answer: (value: Response) => void = () => undefined;
    vi.stubGlobal(
      "fetch",
      vi.fn(() => new Promise<Response>((resolve) => (answer = resolve))),
    );
    start();
    const alerts = () => screen.queryAllByRole("alert").map((alert) => alert.textContent);
    const cap = () => field(`New value for ${CAP.key}`);
    search("budgets.monthlyUsd");
    fireEvent.change(cap(), { target: { value: "5" } });
    fireEvent.submit(cap());
    // Another card of the same section.
    search("billing portal");
    expect(found()).toEqual([["Spend", ["Plan & billing"], []]]);
    await act(async () => answer(Response.json({ error: "Too small." }, { status: 400 })));
    expect(alerts()).toEqual(["Spend: that didn't work.Too small."]);
    expect(marked()).toEqual(["Spend"]);
    fireEvent.click(within(screen.getByRole("alert")).getByRole("link", { name: "Spend" }));
    // Under the field only, once it's in view.
    expect(alerts()).toEqual(["Too small."]);
    expect(cap().value).toBe("5");
    // And only there when the search still shows it.
    search("budgets.monthlyUsd");
    fireEvent.submit(cap());
    await act(async () => answer(Response.json({ error: "Still." }, { status: 400 })));
    expect(alerts()).toEqual(["Still."]);
  });
});
