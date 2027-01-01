// @vitest-environment jsdom
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { fakeControls, renderPage, renderSettings, stubApi, stubRadixDom } from "../testing.js";
import type { Setting } from "../types.js";
import { loadSettings, SettingsPage } from "./settings.js";

const MONTHLY = "budgets.monthlyUsd";
const VERIFY = "budgets.verifyPerRepoMonthlyUsd";
const RUNS = "budgets.perPullRequest.runsPerDay";

function settings(): Setting[] {
  return [
    {
      key: MONTHLY,
      value: 100,
      source: "file",
      default: null,
      description: "Most estimated model cost for the whole deployment per month, in USD.",
    },
    {
      key: VERIFY,
      value: 50,
      source: "database",
      default: 20,
      description: "Most runner compute for verify runs per repository per month, in USD.",
      updatedBy: "olga",
      updatedAt: "2026-12-01T10:00:00Z",
    },
    {
      key: RUNS,
      value: null,
      source: "file",
      default: null,
      description: "Most review runs that call a model, per PR per UTC day.",
    },
  ];
}

/** A setting's row (or price cell), by its key. */
function row(key: string): HTMLElement {
  const found = document.querySelector(`[data-setting="${key}"]`);
  if (!(found instanceof HTMLElement)) throw new Error(`no setting ${key}`);
  return found;
}

function field(key: string): HTMLInputElement {
  return within(row(key)).getByRole("spinbutton") as HTMLInputElement;
}

function button(key: string, name: string): HTMLButtonElement {
  return within(row(key)).getByRole("button", { name }) as HTMLButtonElement;
}

/** A row's effective value, default and source, as the page shows them. */
function shown(key: string): { current: string; default: string; source: string } {
  const text = (selector: string) => row(key).querySelector(selector)?.textContent ?? "";
  return {
    current: text("[data-current]"),
    default: text("[data-default]"),
    source: text("[data-source]"),
  };
}

function badge(key: string): HTMLElement | null {
  return within(row(key)).queryByText("Overridden");
}

/** Opens a select in a row and picks an option. */
function choose(key: string, option: string, name = `New value for ${key}`): void {
  fireEvent.click(within(row(key)).getByRole("combobox", { name }));
  fireEvent.click(screen.getByRole("option", { name: option }));
}

/** The cards of the section shown. */
const headings = () =>
  screen.getAllByRole("heading", { level: 2 }).map((heading) => heading.textContent);

beforeAll(stubRadixDom);

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("the settings page", () => {
  it("puts settings in sections, with each one's value, default, source and badge", () => {
    renderPage(<SettingsPage settings={settings()} owner={true} login="ada" />);
    expect(
      screen.getAllByRole("heading", { level: 2 }).map((heading) => heading.textContent),
    ).toEqual(["Budgets and prices"]);
    // A link per section.
    const toc = screen.getByRole("navigation", { name: "Settings sections" });
    const link = within(toc).getByRole("link", { name: "Spend" });
    expect(link.getAttribute("href")).toBe("/settings?section=spend");
    expect(link.getAttribute("aria-current")).toBe("page");
    expect(within(row(MONTHLY)).getByText("Monthly cap")).toBeTruthy();
    expect(within(row(MONTHLY)).getByText(MONTHLY)).toBeTruthy();
    expect(shown(MONTHLY)).toEqual({
      current: "100",
      default: "not set",
      source: "from the deploy file",
    });
    const date = new Date("2026-12-01T10:00:00Z").toLocaleDateString();
    expect(shown(VERIFY)).toEqual({
      current: "50",
      default: "20",
      source: `set by olga on ${date}`,
    });
    // A number field holding the value; the badge and Reset only where an override is set.
    expect(field(MONTHLY).value).toBe("100");
    expect(field(RUNS).value).toBe("");
    expect(badge(MONTHLY)).toBeNull();
    expect(badge(VERIFY)?.getAttribute("title")).toBe(`set by olga on ${date}`);
    expect(within(row(MONTHLY)).queryByRole("button", { name: "Reset to file" })).toBeNull();
    expect(button(VERIFY, "Reset to file")).toBeTruthy();
  });

  it("shows a non-owner the values, why they can't change them, and no controls", () => {
    renderPage(<SettingsPage settings={settings()} owner={false} login="mo" />);
    expect(screen.getByRole("note").textContent).toBe("Only org owners can change settings.");
    expect(screen.queryByRole("spinbutton")).toBeNull();
    expect(screen.queryByRole("button", { name: "Save" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Reset to file" })).toBeNull();
    expect(shown(MONTHLY).current).toBe("100");
    expect(badge(VERIFY)).toBeTruthy();
  });

  it("saves a value with PUT, and updates only that row", async () => {
    const sent = stubApi({
      [`PUT /api/settings/${MONTHLY}`]: {
        body: { key: MONTHLY, value: 250, source: "database" },
      },
    });
    const controls = fakeControls();
    renderPage(<SettingsPage settings={settings()} owner={true} login="ada" />, controls);
    fireEvent.change(field(MONTHLY), { target: { value: "250" } });
    fireEvent.click(button(MONTHLY, "Save"));
    await waitFor(() => expect(shown(MONTHLY).current).toBe("250"));
    expect(sent).toEqual([
      { method: "PUT", path: `/api/settings/${MONTHLY}`, body: { value: 250 } },
    ]);
    const date = new Date().toLocaleDateString();
    expect(shown(MONTHLY).source).toBe(`set by ada on ${date}`);
    expect(badge(MONTHLY)).toBeTruthy();
    expect(button(MONTHLY, "Reset to file")).toBeTruthy();
    expect(await screen.findByText(`Saved ${MONTHLY}.`)).toBeTruthy();
    // The other rows are as they were, and the page wasn't loaded again.
    expect(shown(RUNS).source).toBe("from the deploy file");
    expect(controls.reloads).toBe(0);
  });

  it("shows the API's validation message in the row, and keeps what was typed", async () => {
    const refusal = "✖ Too small: expected number to be >=0\n  → at budgets.monthlyUsd";
    stubApi({ [`PUT /api/settings/${MONTHLY}`]: { status: 400, body: { error: refusal } } });
    renderPage(<SettingsPage settings={settings()} owner={true} login="ada" />);
    fireEvent.change(field(MONTHLY), { target: { value: "5" } });
    fireEvent.click(button(MONTHLY, "Save"));
    const alert = await within(row(MONTHLY)).findByRole("alert");
    expect(alert.textContent).toBe(refusal);
    expect(field(MONTHLY).value).toBe("5");
    expect(shown(MONTHLY).current).toBe("100");
    expect(button(MONTHLY, "Save").disabled).toBe(false);
  });

  it("keeps a number within the schema's range and step, without sending it", () => {
    const sent = stubApi({});
    renderPage(<SettingsPage settings={settings()} owner={true} login="ada" />);
    expect(field(MONTHLY).min).toBe("0");
    expect(field(MONTHLY).max).toBe("1000000");
    expect(within(row(MONTHLY)).getByText("$")).toBeTruthy();
    expect(within(row(MONTHLY)).getByText("$0 to $1,000,000")).toBeTruthy();
    fireEvent.change(field(MONTHLY), { target: { value: "-5" } });
    fireEvent.click(button(MONTHLY, "Save"));
    expect(within(row(MONTHLY)).getByRole("alert").textContent).toBe(
      "Enter a number from 0 to 1000000.",
    );
    expect(field(RUNS).step).toBe("1");
    fireEvent.change(field(RUNS), { target: { value: "1.5" } });
    fireEvent.click(button(RUNS, "Save"));
    expect(within(row(RUNS)).getByRole("alert").textContent).toBe("Enter a whole number.");
    fireEvent.change(field(RUNS), { target: { value: "1001" } });
    fireEvent.click(button(RUNS, "Save"));
    expect(within(row(RUNS)).getByRole("alert").textContent).toBe("Enter a number from 1 to 1000.");
    expect(sent).toEqual([]);
  });

  it("doesn't send an empty number", () => {
    const sent = stubApi({});
    renderPage(<SettingsPage settings={settings()} owner={true} login="ada" />);
    fireEvent.click(button(RUNS, "Save"));
    expect(within(row(RUNS)).getByRole("alert").textContent).toBe("Enter a number.");
    expect(sent).toEqual([]);
  });

  it("resets to the file's value with DELETE after a confirm", async () => {
    const sent = stubApi({
      [`DELETE /api/settings/${VERIFY}`]: { body: { key: VERIFY, value: 20, source: "file" } },
    });
    const confirm = vi.fn(() => false);
    vi.stubGlobal("confirm", confirm);
    renderPage(<SettingsPage settings={settings()} owner={true} login="ada" />);
    // Cancelled: nothing sent.
    fireEvent.click(button(VERIFY, "Reset to file"));
    expect(confirm).toHaveBeenCalledWith(`Reset ${VERIFY} to the deploy file's value?`);
    expect(sent).toEqual([]);
    confirm.mockReturnValue(true);
    fireEvent.click(button(VERIFY, "Reset to file"));
    await waitFor(() => expect(shown(VERIFY).source).toBe("from the deploy file"));
    expect(sent).toEqual([{ method: "DELETE", path: `/api/settings/${VERIFY}`, body: undefined }]);
    expect(field(VERIFY).value).toBe("20");
    expect(badge(VERIFY)).toBeNull();
    expect(within(row(VERIFY)).queryByRole("button", { name: "Reset to file" })).toBeNull();
    expect(await screen.findByText(`Reset ${VERIFY} to the deploy file's value.`)).toBeTruthy();
  });

  it("disables only that row's controls while its request is out", async () => {
    let answer: (value: Response) => void = () => undefined;
    vi.stubGlobal(
      "fetch",
      vi.fn(() => new Promise<Response>((resolve) => (answer = resolve))),
    );
    renderPage(<SettingsPage settings={settings()} owner={true} login="ada" />);
    fireEvent.change(field(VERIFY), { target: { value: "60" } });
    fireEvent.click(button(VERIFY, "Save"));
    expect(field(VERIFY).disabled).toBe(true);
    expect(button(VERIFY, "Save").disabled).toBe(true);
    expect(button(VERIFY, "Reset to file").disabled).toBe(true);
    expect(field(MONTHLY).disabled).toBe(false);
    expect(button(MONTHLY, "Save").disabled).toBe(false);
    await act(async () => answer(Response.json({ key: VERIFY, value: 60, source: "database" })));
    expect(field(VERIFY).disabled).toBe(false);
    expect(button(VERIFY, "Save").disabled).toBe(false);
  });

  it("loads the page again on 401, which shows the sign-in", async () => {
    stubApi({ [`PUT /api/settings/${MONTHLY}`]: { status: 401 } });
    const controls = fakeControls();
    renderPage(<SettingsPage settings={settings()} owner={true} login="ada" />, controls);
    fireEvent.change(field(MONTHLY), { target: { value: "5" } });
    fireEvent.click(button(MONTHLY, "Save"));
    await waitFor(() => expect(controls.reloads).toBe(1));
    expect(within(row(MONTHLY)).queryByRole("alert")).toBeNull();
  });

  it("says when there are no settings", () => {
    renderPage(<SettingsPage settings={[]} owner={true} login="ada" />);
    expect(screen.getByText("No runtime settings")).toBeTruthy();
  });
});

describe("a setting that is on or off", () => {
  const SHADOW = "shadow";
  const DETAILS = "tickets.detailsOnPublicRepos";
  const switches = (): Setting[] => [
    {
      key: SHADOW,
      value: true,
      source: "file",
      default: true,
      description: "Record reviews instead of posting them.",
    },
    // Ticket coverage is off in the file: no value, a boolean default.
    {
      key: DETAILS,
      value: null,
      source: "file",
      default: false,
      description: "Show ticket text on public repositories.",
    },
    ...settings(),
  ];
  const toggle = (key: string) => within(row(key)).getByRole("switch");

  it("gets a switch holding its value, in its section", () => {
    const { goTo } = renderSettings(
      <SettingsPage settings={switches()} owner={true} login="ada" />,
      "reviews",
    );
    expect(headings()).toEqual(["Mode"]);
    expect(toggle(SHADOW).getAttribute("aria-checked")).toBe("true");
    expect(within(row(SHADOW)).queryByRole("spinbutton")).toBeNull();
    goTo("tickets");
    expect(headings()).toEqual(["Ticket checks"]);
    expect(toggle(DETAILS).getAttribute("aria-checked")).toBe("false");
    // Numbers keep their number field.
    goTo("spend");
    expect(headings()).toEqual(["Budgets and prices"]);
    expect(field(MONTHLY).value).toBe("100");
  });

  it("toggles, and saves true or false with PUT", async () => {
    const sent = stubApi({
      [`PUT /api/settings/${SHADOW}`]: { body: { key: SHADOW, value: false, source: "database" } },
    });
    renderSettings(<SettingsPage settings={switches()} owner={true} login="ada" />, "reviews");
    fireEvent.click(toggle(SHADOW));
    expect(toggle(SHADOW).getAttribute("aria-checked")).toBe("false");
    // Nothing is sent until Save.
    expect(sent).toEqual([]);
    fireEvent.click(button(SHADOW, "Save"));
    await waitFor(() => expect(shown(SHADOW).current).toBe("false"));
    expect(sent).toEqual([
      { method: "PUT", path: `/api/settings/${SHADOW}`, body: { value: false } },
    ]);
    expect(toggle(SHADOW).getAttribute("aria-checked")).toBe("false");
    expect(button(SHADOW, "Reset to file")).toBeTruthy();
  });

  it("shows the API's refusal, such as for tickets with coverage off", async () => {
    const refusal = "✖ Invalid option\n  → at tickets.provider";
    stubApi({ [`PUT /api/settings/${DETAILS}`]: { status: 400, body: { error: refusal } } });
    renderSettings(<SettingsPage settings={switches()} owner={true} login="ada" />, "tickets");
    fireEvent.click(toggle(DETAILS));
    fireEvent.click(button(DETAILS, "Save"));
    expect((await within(row(DETAILS)).findByRole("alert")).textContent).toBe(refusal);
    expect(toggle(DETAILS).getAttribute("aria-checked")).toBe("true");
  });

  it("shows a non-owner no switch", () => {
    renderPage(<SettingsPage settings={switches()} owner={false} login="mo" />);
    expect(screen.queryByRole("switch", { hidden: true })).toBeNull();
    expect(shown(SHADOW)).toMatchObject({ current: "true", default: "true" });
  });
});

describe("a provider's settings (NIC-1469)", () => {
  const MODEL = "providers.claude-api.models.standard";
  const EFFORT = "providers.claude-api.effort.deep";
  const CAP = "providers.claude-api.thinkingTokens.fast";
  const CODEX = "providers.codex.models.fast";
  const providers = (): Setting[] => [
    ...settings(),
    { key: MODEL, value: null, source: "file", default: "sonnet", description: "Model." },
    {
      key: EFFORT,
      value: "max",
      source: "database",
      default: "xhigh",
      description: "Effort.",
      updatedBy: "olga",
      updatedAt: "2026-12-01T10:00:00Z",
    },
    { key: CAP, value: null, source: "file", default: null, description: "Thinking cap." },
    { key: CODEX, value: null, source: "file", default: null, description: "Model." },
  ];

  it("puts them under their provider, with a control for each", () => {
    renderPage(<SettingsPage settings={providers()} owner={true} login="ada" />);
    expect(headings()).toEqual(["Models and providers"]);
    const subheadings = screen.getAllByRole("heading", { level: 3 }).map((h) => h.textContent);
    expect(subheadings).toEqual(["claude-api", "codex"]);
    expect(within(row(MODEL)).getByText("Standard model")).toBeTruthy();
    expect(shown(MODEL)).toMatchObject({ current: "not set", default: "sonnet" });
    // A Claude model and an effort are selects; Codex takes a model name; a cap is a number.
    const model = within(row(MODEL)).getByRole("combobox", { name: `New value for ${MODEL}` });
    expect(model.textContent).toBe("Harness default");
    expect(within(row(EFFORT)).getByRole("combobox").textContent).toBe("max");
    expect(within(row(CODEX)).getByRole("textbox")).toBeTruthy();
    expect(within(row(CODEX)).queryByRole("combobox")).toBeNull();
    expect(field(CAP).min).toBe("1024");
    expect(field(CAP).max).toBe("128000");
    expect(within(row(CAP)).getByText("tokens")).toBeTruthy();
  });

  it("offers Claude's aliases and Custom… for a model, and saves the choice", async () => {
    const sent = stubApi({
      [`PUT /api/settings/${MODEL}`]: ({ body }) => ({
        body: { key: MODEL, value: (body as { value: unknown }).value, source: "database" },
      }),
    });
    renderPage(<SettingsPage settings={providers()} owner={true} login="ada" />);
    fireEvent.click(within(row(MODEL)).getByRole("combobox", { name: `New value for ${MODEL}` }));
    expect(screen.getAllByRole("option").map((option) => option.textContent)).toEqual([
      "haiku",
      "sonnet",
      "opus",
      "best",
      "opusplan",
      "default",
      "Custom…",
    ]);
    fireEvent.click(screen.getByRole("option", { name: "opus" }));
    fireEvent.click(button(MODEL, "Save"));
    await waitFor(() => expect(shown(MODEL).current).toBe("opus"));
    // Custom… shows a field for any name, which is sent trimmed.
    choose(MODEL, "Custom…");
    const custom = within(row(MODEL)).getByRole("textbox", { name: `Custom model for ${MODEL}` });
    fireEvent.change(custom, { target: { value: " claude-sonnet-5 " } });
    fireEvent.click(button(MODEL, "Save"));
    await waitFor(() => expect(shown(MODEL).current).toBe("claude-sonnet-5"));
    // A saved custom name opens as Custom…, with its field.
    expect(within(row(MODEL)).getByRole("combobox").textContent).toBe("Custom…");
    expect(sent.map((request) => request.body)).toEqual([
      { value: "opus" },
      { value: "claude-sonnet-5" },
    ]);
  });

  it("doesn't send an empty model", () => {
    const sent = stubApi({});
    renderPage(<SettingsPage settings={providers()} owner={true} login="ada" />);
    fireEvent.click(button(CODEX, "Save"));
    expect(within(row(CODEX)).getByRole("alert").textContent).toMatch(/Enter a value/);
    choose(MODEL, "Custom…");
    fireEvent.click(button(MODEL, "Save"));
    expect(within(row(MODEL)).getByRole("alert").textContent).toMatch(/Enter a value/);
    expect(sent).toEqual([]);
  });

  it("clears a select to its placeholder when a reset brings back no value", async () => {
    const warnings = [vi.spyOn(console, "error"), vi.spyOn(console, "warn")];
    const FAST_EFFORT = "providers.codex.effort.fast";
    const answer =
      (key: string) =>
      ({ body }: { body: unknown }) => ({
        body: { key, value: (body as { value: unknown }).value, source: "database" },
      });
    stubApi({
      [`PUT /api/settings/${FAST_EFFORT}`]: answer(FAST_EFFORT),
      [`DELETE /api/settings/${FAST_EFFORT}`]: {
        body: { key: FAST_EFFORT, value: null, source: "file" },
      },
      [`PUT /api/settings/${MODEL}`]: answer(MODEL),
      [`DELETE /api/settings/${MODEL}`]: { body: { key: MODEL, value: null, source: "file" } },
    });
    vi.stubGlobal("confirm", () => true);
    const effort: Setting = {
      key: FAST_EFFORT,
      value: null,
      source: "file",
      default: null,
      description: "Effort.",
    };
    renderPage(<SettingsPage settings={[...providers(), effort]} owner={true} login="ada" />);
    const trigger = (key: string) => within(row(key)).getByRole("combobox");
    const saveThenReset = async (key: string, saved: string) => {
      fireEvent.click(button(key, "Save"));
      await waitFor(() => expect(shown(key).current).toBe(saved));
      fireEvent.click(button(key, "Reset to file"));
      await waitFor(() => expect(shown(key).current).toBe("not set"));
    };

    choose(FAST_EFFORT, "high");
    await saveThenReset(FAST_EFFORT, "high");
    expect(trigger(FAST_EFFORT).textContent).toBe("Not set");

    // A Claude model: an alias, then a custom name, each cleared by a reset.
    choose(MODEL, "opus");
    await saveThenReset(MODEL, "opus");
    expect(trigger(MODEL).textContent).toBe("Harness default");
    choose(MODEL, "Custom…");
    fireEvent.change(within(row(MODEL)).getByRole("textbox"), {
      target: { value: "claude-sonnet-5" },
    });
    await saveThenReset(MODEL, "claude-sonnet-5");
    expect(trigger(MODEL).textContent).toBe("Harness default");
    expect(within(row(MODEL)).queryByRole("textbox")).toBeNull();

    const said = warnings.flatMap((spy) => spy.mock.calls.map((call) => call.join(" ")));
    expect(said.filter((text) => /uncontrolled|controlled/i.test(text))).toEqual([]);
  });

  it("offers the effort levels, and shows the API's refusal", async () => {
    const sent = stubApi({
      [`PUT /api/settings/${EFFORT}`]: { status: 400, body: { error: "✖ Invalid option" } },
    });
    renderPage(<SettingsPage settings={providers()} owner={true} login="ada" />);
    fireEvent.click(within(row(EFFORT)).getByRole("combobox"));
    expect(screen.getAllByRole("option").map((option) => option.textContent)).toEqual([
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
    ]);
    fireEvent.click(screen.getByRole("option", { name: "high" }));
    fireEvent.click(button(EFFORT, "Save"));
    expect((await within(row(EFFORT)).findByRole("alert")).textContent).toBe("✖ Invalid option");
    expect(sent).toEqual([
      { method: "PUT", path: `/api/settings/${EFFORT}`, body: { value: "high" } },
    ]);
  });
});

describe("access, command aliases and the batch stagger (NIC-1470)", () => {
  const ALIASES = "commandAliases";
  const MISSING = "access.whenMissing";
  const BOTS = "access.bots";
  const STAGGER = "batchStaggerSeconds";
  const more = (): Setting[] => [
    ...settings(),
    { key: ALIASES, value: ["lgtmoose"], source: "file", default: [], description: "Aliases." },
    { key: STAGGER, value: 30, source: "file", default: 30, description: "Stagger." },
    { key: MISSING, value: "block", source: "file", default: "block", description: "Missing." },
    { key: BOTS, value: "skip", source: "file", default: "skip", description: "Bots." },
  ];
  const tagField = () =>
    within(row(ALIASES)).getByRole("textbox", {
      name: `New value for ${ALIASES}`,
    }) as HTMLInputElement;

  it("puts each in its section, with a choice for access and tags for the aliases", () => {
    const { goTo } = renderSettings(
      <SettingsPage settings={more()} owner={true} login="ada" />,
      "commands",
    );
    expect(headings()).toEqual(["Commands"]);
    expect(within(row(ALIASES)).getByText("lgtmoose")).toBeTruthy();
    goTo("access");
    expect(headings()).toEqual(["Access"]);
    expect(within(row(MISSING)).getByRole("combobox").textContent).toBe("block");
    expect(within(row(BOTS)).getByRole("combobox").textContent).toBe("skip");
    goTo("reviews");
    expect(headings()).toEqual(["Pipeline and batching"]);
    expect(field(STAGGER).max).toBe("120");
    expect(within(row(STAGGER)).getByText("seconds")).toBeTruthy();
  });

  it("adds and removes tags, and saves the list, what's typed included", async () => {
    const sent = stubApi({
      [`PUT /api/settings/${ALIASES}`]: ({ body }) => ({
        body: { key: ALIASES, value: (body as { value: unknown }).value, source: "database" },
      }),
    });
    renderSettings(<SettingsPage settings={more()} owner={true} login="ada" />, "commands");
    fireEvent.change(tagField(), { target: { value: "reviewer" } });
    fireEvent.keyDown(tagField(), { key: "Enter" });
    expect(tagField().value).toBe("");
    expect(within(row(ALIASES)).getByText("reviewer")).toBeTruthy();
    fireEvent.click(within(row(ALIASES)).getByRole("button", { name: "Remove lgtmoose" }));
    expect(within(row(ALIASES)).queryByText("lgtmoose")).toBeNull();
    // A duplicate isn't added twice; Backspace in the empty field removes the last.
    fireEvent.change(tagField(), { target: { value: "reviewer, bot-one" } });
    fireEvent.keyDown(tagField(), { key: "Enter" });
    fireEvent.keyDown(tagField(), { key: "Backspace" });
    expect(within(row(ALIASES)).queryByText("bot-one")).toBeNull();
    fireEvent.change(tagField(), { target: { value: "lgtm-bot" } });
    fireEvent.click(button(ALIASES, "Save"));
    await waitFor(() => expect(shown(ALIASES).current).toBe('["reviewer","lgtm-bot"]'));
    // An empty list is a value: none.
    fireEvent.click(within(row(ALIASES)).getByRole("button", { name: "Remove reviewer" }));
    fireEvent.click(within(row(ALIASES)).getByRole("button", { name: "Remove lgtm-bot" }));
    fireEvent.click(button(ALIASES, "Save"));
    await waitFor(() => expect(shown(ALIASES).current).toBe("[]"));
    expect(sent.map((request) => request.body)).toEqual([
      { value: ["reviewer", "lgtm-bot"] },
      { value: [] },
    ]);
  });

  it("stops adding tags at the schema's most", () => {
    renderSettings(<SettingsPage settings={more()} owner={true} login="ada" />, "commands");
    fireEvent.change(tagField(), { target: { value: "a1, a2, a3, a4" } });
    fireEvent.keyDown(tagField(), { key: "Enter" });
    expect(tagField().disabled).toBe(true);
    expect(tagField().placeholder).toBe("Up to 5");
  });

  it("saves an access choice from its select", async () => {
    const sent = stubApi({
      [`PUT /api/settings/${MISSING}`]: {
        body: { key: MISSING, value: "notify", source: "database" },
      },
    });
    renderSettings(<SettingsPage settings={more()} owner={true} login="ada" />, "access");
    fireEvent.click(within(row(MISSING)).getByRole("combobox"));
    expect(screen.getAllByRole("option").map((option) => option.textContent)).toEqual([
      "block",
      "notify",
    ]);
    fireEvent.click(screen.getByRole("option", { name: "notify" }));
    fireEvent.click(button(MISSING, "Save"));
    await waitFor(() => expect(button(MISSING, "Reset to file")).toBeTruthy());
    expect(sent).toEqual([
      { method: "PUT", path: `/api/settings/${MISSING}`, body: { value: "notify" } },
    ]);
  });
});

describe("the prices", () => {
  const price = (tier: string, field: string, value: number | null): Setting => ({
    key: `budgets.prices.${tier}.${field}`,
    value,
    source: value === null ? "file" : "database",
    default: null,
    description: "USD per million tokens.",
  });
  const prices = (): Setting[] => [
    ...settings(),
    price("fast", "input", null),
    price("fast", "output", 6),
    price("deep", "input", null),
    price("deep", "output", null),
  ];

  it("are a table of tiers by kind of token, each saved on its own", async () => {
    const sent = stubApi({
      "PUT /api/settings/budgets.prices.deep.input": {
        body: { key: "budgets.prices.deep.input", value: 4.5, source: "database" },
      },
    });
    renderPage(<SettingsPage settings={prices()} owner={true} login="ada" />);
    const table = screen.getByRole("table");
    expect(
      within(table)
        .getAllByRole("columnheader")
        .map((cell) => cell.textContent),
    ).toEqual(["Tier", "Input", "Output"]);
    expect(
      within(table)
        .getAllByRole("rowheader")
        .map((cell) => cell.textContent),
    ).toEqual(["fast", "deep"]);
    expect(badge("budgets.prices.fast.output")).toBeTruthy();
    expect(badge("budgets.prices.fast.input")).toBeNull();
    expect(field("budgets.prices.fast.output").value).toBe("6");
    fireEvent.change(field("budgets.prices.deep.input"), { target: { value: "4.5" } });
    fireEvent.click(button("budgets.prices.deep.input", "Save"));
    await waitFor(() => expect(badge("budgets.prices.deep.input")).toBeTruthy());
    expect(sent).toEqual([
      { method: "PUT", path: "/api/settings/budgets.prices.deep.input", body: { value: 4.5 } },
    ]);
  });
});

describe("spend warnings (NIC-2606)", () => {
  const noCap = { key: MONTHLY, message: "Monthly spend cap: None is set." };
  const shown = () => document.querySelector("[data-spend-warning]")?.textContent;

  it("shows an owner each one, until a change's answer has it no more", async () => {
    stubApi({
      [`PUT /api/settings/${MONTHLY}`]: {
        body: { key: MONTHLY, value: 5, source: "database", spendWarnings: [] },
      },
    });
    renderPage(
      <SettingsPage settings={settings()} spendWarnings={[noCap]} owner={true} login="ada" />,
    );
    expect(shown()).toBe(noCap.message);
    fireEvent.change(field(MONTHLY), { target: { value: "5" } });
    fireEvent.click(button(MONTHLY, "Save"));
    await waitFor(() => expect(shown()).toBeUndefined());
  });

  it("shows a non-owner none", () => {
    renderPage(
      <SettingsPage settings={settings()} spendWarnings={[noCap]} owner={false} login="mo" />,
    );
    expect(shown()).toBeUndefined();
  });
});

describe("price warnings (NIC-1501)", () => {
  const MODEL = "providers.claude-api.models.standard";
  const PRICE = "budgets.prices.standard.input";
  const warning = (providerId: string, model: string) => ({
    providerId,
    tier: "standard",
    model,
    message: `${providerId}'s standard tier runs ${model}, but its spend is priced as sonnet. Set budgets.prices.standard.`,
  });
  const page = (): Setting[] => [
    ...settings(),
    { key: MODEL, value: "opus", source: "database", default: "sonnet", description: "Model." },
    { key: PRICE, value: null, source: "file", default: null, description: "USD." },
  ];
  const warned = (place: string) =>
    [...row(place).querySelectorAll("[data-price-warning]")].map((note) => note.textContent);

  it("shows each by its model's setting, or by the prices when the model has none", () => {
    renderPage(
      <SettingsPage
        settings={page()}
        priceWarnings={[warning("claude-api", "opus"), warning("bedrock", "claude-opus-5-5")]}
        owner={false}
        login="mo"
      />,
    );
    expect(warned(MODEL)).toEqual([warning("claude-api", "opus").message]);
    const table = document.querySelector(".price-table");
    expect(
      [...(table?.querySelectorAll("[data-price-warning]") ?? [])].map((note) => note.textContent),
    ).toEqual([warning("bedrock", "claude-opus-5-5").message]);
  });

  it("follows a change's answer: shown after the model changes, gone once the tier is priced", async () => {
    stubApi({
      [`PUT /api/settings/${MODEL}`]: {
        body: {
          key: MODEL,
          value: "opus",
          source: "database",
          priceWarnings: [{ ...warning("claude-api", "opus"), created: true }],
        },
      },
      [`PUT /api/settings/${PRICE}`]: {
        body: { key: PRICE, value: 5, source: "database", priceWarnings: [] },
      },
    });
    const { goTo } = renderSettings(
      <SettingsPage settings={page()} owner={true} login="ada" />,
      "models",
    );
    expect(warned(MODEL)).toEqual([]);
    fireEvent.click(button(MODEL, "Save"));
    await waitFor(() => expect(warned(MODEL)).toEqual([warning("claude-api", "opus").message]));
    goTo("spend");
    fireEvent.change(field(PRICE), { target: { value: "5" } });
    fireEvent.click(button(PRICE, "Save"));
    await waitFor(() => expect(warned(MODEL)).toEqual([]));
  });
});

describe("overrides the deployment ignores (NIC-1474)", () => {
  const KEY = "providers.codex.models.standard";
  const ignored = [
    {
      key: KEY,
      value: "<img src=x onerror=alert(1)>",
      reason: "provider not in deploy file",
      updatedBy: "olga",
      updatedAt: "2026-12-01T10:00:00Z",
    },
    {
      key: "providers.codex.effort.deep",
      value: { old: 1 },
      reason: "provider not in deploy file",
    },
  ];
  const ignoredRow = (key: string) =>
    screen.getByText(key).closest("[data-ignored]") as HTMLElement;

  it("lists each for an owner, its value as text, apart from the settings", () => {
    renderSettings(
      <SettingsPage settings={settings()} ignored={ignored} owner={true} login="ada" />,
      "ignored",
    );
    expect(screen.getByRole("heading", { name: "Ignored overrides" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "Ignored overrides" })).toBeTruthy();
    const text = ignoredRow(KEY).textContent;
    expect(text).toContain("<img src=x onerror=alert(1)>");
    expect(text).toContain("Ignored: provider not in deploy file");
    expect(text).toContain("set by olga");
    expect(document.querySelector("img")).toBeNull();
    expect(ignoredRow("providers.codex.effort.deep").textContent).toContain('{"old":1}');
    expect(row(MONTHLY)).toBeTruthy();
  });

  it("unsets one with DELETE after a confirm, then loads the page again", async () => {
    const sent = stubApi({
      [`DELETE /api/settings/${KEY}`]: { body: { key: KEY, value: null, source: "file" } },
    });
    const confirm = vi.fn(() => true);
    vi.stubGlobal("confirm", confirm);
    const controls = fakeControls();
    renderPage(
      <SettingsPage settings={settings()} ignored={ignored} owner={true} login="ada" />,
      Object.assign(controls, { section: "ignored" as const }),
    );
    fireEvent.click(within(ignoredRow(KEY)).getByRole("button", { name: `Unset ${KEY}` }));
    await waitFor(() => expect(controls.reloads).toBe(1));
    expect(confirm).toHaveBeenCalledWith(`Unset ${KEY}? The deployment already ignores it.`);
    expect(sent).toEqual([{ method: "DELETE", path: `/api/settings/${KEY}`, body: undefined }]);
  });

  it("shows nothing when there are none, when an older API sends none, or to a member", () => {
    for (const props of [
      { ignored: [], owner: true },
      { owner: true },
      { ignored, owner: false },
    ]) {
      renderPage(<SettingsPage settings={settings()} {...props} login="ada" />);
      expect(screen.queryByText("Ignored overrides")).toBeNull();
      cleanup();
    }
  });
});

describe("when a stored override is invalid (NIC-1452)", () => {
  const ERROR =
    "the stored settings are invalid, so none can be shown: ✖ Too small (overrides stored: budgets.monthlyUsd, shadow)";
  const STORED = ["budgets.monthlyUsd", "shadow"];

  async function loaded() {
    stubApi({ "GET /api/settings": { status: 409, body: { error: ERROR, stored: STORED } } });
    return loadSettings();
  }

  const storedRow = (key: string) => screen.getByText(key).closest("tr") as HTMLElement;

  it("shows the API's message and, for an owner, a Reset per stored override", async () => {
    renderPage(<SettingsPage {...await loaded()} owner={true} login="ada" />);
    expect(screen.getByRole("alert").textContent).toBe(ERROR);
    expect(screen.getAllByRole("button", { name: "Reset to file" })).toHaveLength(2);
    for (const key of STORED) {
      expect(within(storedRow(key)).getByRole("button", { name: "Reset to file" })).toBeTruthy();
    }
    // No settings, only the stored overrides.
    expect(
      screen.getAllByRole("heading", { level: 2 }).map((heading) => heading.textContent),
    ).toEqual(["Stored overrides"]);
  });

  it("shows anyone else the message and the stored overrides, with no buttons", async () => {
    renderPage(<SettingsPage {...await loaded()} owner={false} login="mo" />);
    expect(screen.getByRole("alert").textContent).toBe(ERROR);
    for (const key of STORED) expect(storedRow(key)).toBeTruthy();
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("resets one with DELETE after a confirm, then loads the page again", async () => {
    const data = await loaded();
    const sent = stubApi({
      "DELETE /api/settings/shadow": { body: { key: "shadow", value: true, source: "file" } },
    });
    const confirm = vi.fn(() => true);
    vi.stubGlobal("confirm", confirm);
    const controls = fakeControls();
    renderPage(<SettingsPage {...data} owner={true} login="ada" />, controls);
    fireEvent.click(within(storedRow("shadow")).getByRole("button", { name: "Reset to file" }));
    await waitFor(() => expect(controls.reloads).toBe(1));
    expect(confirm).toHaveBeenCalledWith("Reset shadow to the deploy file's value?");
    expect(sent).toEqual([{ method: "DELETE", path: "/api/settings/shadow", body: undefined }]);
  });

  it("shows the API's refusal of a reset, and doesn't load again", async () => {
    const data = await loaded();
    stubApi({ "DELETE /api/settings/shadow": { status: 403, body: { error: "owners only" } } });
    vi.stubGlobal("confirm", () => true);
    const controls = fakeControls();
    renderPage(<SettingsPage {...data} owner={true} login="ada" />, controls);
    fireEvent.click(within(storedRow("shadow")).getByRole("button", { name: "Reset to file" }));
    expect((await within(storedRow("shadow")).findByRole("alert")).textContent).toBe("owners only");
    expect(controls.reloads).toBe(0);
  });

  it("shows the message of a failure that sends no stored keys, with no list", async () => {
    stubApi({ "GET /api/settings": { status: 500, body: { error: "the database is down" } } });
    renderPage(<SettingsPage {...await loadSettings()} owner={true} login="ada" />);
    expect(screen.getByRole("alert").textContent).toBe("the database is down");
    expect(screen.queryByRole("table")).toBeNull();
  });

  it("still fails the load, with the status, when the API sends no message", async () => {
    stubApi({ "GET /api/settings": { status: 502, body: {} } });
    await expect(loadSettings()).rejects.toThrow("The dashboard API answered 502.");
  });
});
