// @vitest-environment jsdom
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fakeControls, renderPage, stubApi } from "../testing.js";
import type { Setting } from "../types.js";
import { loadSettings, SettingsPage } from "./settings.js";

const MONTHLY = "budgets.monthlyUsd";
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
      key: "budgets.verifyPerRepoMonthlyUsd",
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

function row(key: string): HTMLElement {
  return screen.getByText(key).closest("tr") as HTMLElement;
}

function field(key: string): HTMLInputElement {
  return within(row(key)).getByRole("spinbutton") as HTMLInputElement;
}

function button(key: string, name: string): HTMLButtonElement {
  return within(row(key)).getByRole("button", { name }) as HTMLButtonElement;
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("the settings page", () => {
  it("groups settings by key prefix, with each one's value, source and default", () => {
    renderPage(<SettingsPage settings={settings()} owner={true} login="ada" />);
    expect(
      screen.getAllByRole("heading", { level: 2 }).map((heading) => heading.textContent),
    ).toEqual(["budgets", "budgets.perPullRequest"]);
    const cells = (key: string) =>
      [...row(key).querySelectorAll("td")].slice(0, 5).map((cell) => cell.textContent);
    expect(cells(MONTHLY)).toEqual([
      MONTHLY,
      "Most estimated model cost for the whole deployment per month, in USD.",
      "100",
      "from the deploy file",
      "not set",
    ]);
    const date = new Date("2026-12-01T10:00:00Z").toLocaleDateString();
    expect(cells("budgets.verifyPerRepoMonthlyUsd").slice(2)).toEqual([
      "50",
      `set by olga on ${date}`,
      "20",
    ]);
    // A number field, holding the value; Reset only where an override is set.
    expect(field(MONTHLY).value).toBe("100");
    expect(field(RUNS).value).toBe("");
    expect(within(row(MONTHLY)).queryByRole("button", { name: "Reset to file" })).toBeNull();
    expect(button("budgets.verifyPerRepoMonthlyUsd", "Reset to file")).toBeTruthy();
  });

  it("shows a non-owner the values, why they can't change them, and no form", () => {
    renderPage(<SettingsPage settings={settings()} owner={false} login="mo" />);
    expect(screen.getByRole("note").textContent).toBe("Only org owners can change settings.");
    expect(screen.queryByRole("spinbutton")).toBeNull();
    expect(screen.queryByRole("button")).toBeNull();
    expect(screen.queryByRole("columnheader", { name: "Change" })).toBeNull();
    expect(within(row(MONTHLY)).getByText("100")).toBeTruthy();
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
    await waitFor(() => expect(within(row(MONTHLY)).getByText("250")).toBeTruthy());
    expect(sent).toEqual([
      { method: "PUT", path: `/api/settings/${MONTHLY}`, body: { value: 250 } },
    ]);
    const date = new Date().toLocaleDateString();
    expect(within(row(MONTHLY)).getByText(`set by ada on ${date}`)).toBeTruthy();
    expect(button(MONTHLY, "Reset to file")).toBeTruthy();
    // The other rows are as they were, and the page wasn't loaded again.
    expect(within(row(RUNS)).getByText("from the deploy file")).toBeTruthy();
    expect(controls.reloads).toBe(0);
  });

  it("shows the API's validation message in the row, and keeps what was typed", async () => {
    const refusal = "✖ Too small: expected number to be >=0\n  → at budgets.monthlyUsd";
    stubApi({ [`PUT /api/settings/${MONTHLY}`]: { status: 400, body: { error: refusal } } });
    renderPage(<SettingsPage settings={settings()} owner={true} login="ada" />);
    fireEvent.change(field(MONTHLY), { target: { value: "-5" } });
    fireEvent.click(button(MONTHLY, "Save"));
    const alert = await within(row(MONTHLY)).findByRole("alert");
    expect(alert.textContent).toBe(refusal);
    expect(field(MONTHLY).value).toBe("-5");
    expect(within(row(MONTHLY)).getByText("100")).toBeTruthy();
    expect(button(MONTHLY, "Save").disabled).toBe(false);
  });

  it("doesn't send an empty number", () => {
    const sent = stubApi({});
    renderPage(<SettingsPage settings={settings()} owner={true} login="ada" />);
    fireEvent.click(button(RUNS, "Save"));
    expect(within(row(RUNS)).getByRole("alert").textContent).toBe("Enter a number.");
    expect(sent).toEqual([]);
  });

  it("resets to the file's value with DELETE after a confirm", async () => {
    const key = "budgets.verifyPerRepoMonthlyUsd";
    const sent = stubApi({
      [`DELETE /api/settings/${key}`]: { body: { key, value: 20, source: "file" } },
    });
    const confirm = vi.fn(() => false);
    vi.stubGlobal("confirm", confirm);
    renderPage(<SettingsPage settings={settings()} owner={true} login="ada" />);
    // Cancelled: nothing sent.
    fireEvent.click(button(key, "Reset to file"));
    expect(confirm).toHaveBeenCalledWith(`Reset ${key} to the deploy file's value?`);
    expect(sent).toEqual([]);
    confirm.mockReturnValue(true);
    fireEvent.click(button(key, "Reset to file"));
    await waitFor(() => expect(within(row(key)).getByText("from the deploy file")).toBeTruthy());
    expect(sent).toEqual([{ method: "DELETE", path: `/api/settings/${key}`, body: undefined }]);
    expect(field(key).value).toBe("20");
    expect(within(row(key)).queryByRole("button", { name: "Reset to file" })).toBeNull();
  });

  it("disables only that row's controls while its request is out", async () => {
    let answer: (value: Response) => void = () => undefined;
    vi.stubGlobal(
      "fetch",
      vi.fn(() => new Promise<Response>((resolve) => (answer = resolve))),
    );
    const key = "budgets.verifyPerRepoMonthlyUsd";
    renderPage(<SettingsPage settings={settings()} owner={true} login="ada" />);
    fireEvent.change(field(key), { target: { value: "60" } });
    fireEvent.click(button(key, "Save"));
    expect(field(key).disabled).toBe(true);
    expect(button(key, "Save").disabled).toBe(true);
    expect(button(key, "Reset to file").disabled).toBe(true);
    expect(field(MONTHLY).disabled).toBe(false);
    expect(button(MONTHLY, "Save").disabled).toBe(false);
    await act(async () => answer(Response.json({ key, value: 60, source: "database" })));
    expect(field(key).disabled).toBe(false);
    expect(button(key, "Save").disabled).toBe(false);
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
  const checkbox = (key: string) => within(row(key)).getByRole("checkbox") as HTMLInputElement;

  it("gets a checkbox holding its value, under general for a key with no dot", () => {
    renderPage(<SettingsPage settings={switches()} owner={true} login="ada" />);
    expect(screen.getAllByRole("heading", { level: 2 })[0]?.textContent).toBe("general");
    expect(checkbox(SHADOW).checked).toBe(true);
    expect(checkbox(DETAILS).checked).toBe(false);
    expect(within(row(SHADOW)).queryByRole("spinbutton")).toBeNull();
    // Numbers keep their number field.
    expect(field(MONTHLY).value).toBe("100");
  });

  it("saves true or false with PUT", async () => {
    const sent = stubApi({
      [`PUT /api/settings/${SHADOW}`]: { body: { key: SHADOW, value: false, source: "database" } },
    });
    renderPage(<SettingsPage settings={switches()} owner={true} login="ada" />);
    fireEvent.click(checkbox(SHADOW));
    fireEvent.click(button(SHADOW, "Save"));
    await waitFor(() => expect(within(row(SHADOW)).getByText("false")).toBeTruthy());
    expect(sent).toEqual([
      { method: "PUT", path: `/api/settings/${SHADOW}`, body: { value: false } },
    ]);
    expect(checkbox(SHADOW).checked).toBe(false);
    expect(button(SHADOW, "Reset to file")).toBeTruthy();
  });

  it("shows the API's refusal, such as for tickets with coverage off", async () => {
    const refusal = "✖ Invalid option\n  → at tickets.provider";
    stubApi({ [`PUT /api/settings/${DETAILS}`]: { status: 400, body: { error: refusal } } });
    renderPage(<SettingsPage settings={switches()} owner={true} login="ada" />);
    fireEvent.click(checkbox(DETAILS));
    fireEvent.click(button(DETAILS, "Save"));
    expect((await within(row(DETAILS)).findByRole("alert")).textContent).toBe(refusal);
    expect(checkbox(DETAILS).checked).toBe(true);
  });

  it("shows a non-owner no checkbox", () => {
    renderPage(<SettingsPage settings={switches()} owner={false} login="mo" />);
    expect(screen.queryByRole("checkbox")).toBeNull();
    // Its value and its default.
    expect(within(row(SHADOW)).getAllByText("true")).toHaveLength(2);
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
  const text = (key: string) => within(row(key)).getByRole("textbox") as HTMLInputElement;

  it("groups them by provider, with the value, its source and the default", () => {
    renderPage(<SettingsPage settings={providers()} owner={true} login="ada" />);
    const headings = screen.getAllByRole("heading", { level: 2 }).map((h) => h.textContent);
    expect(headings).toEqual([
      "budgets",
      "budgets.perPullRequest",
      "providers.claude-api",
      "providers.codex",
    ]);
    expect(within(row(MODEL)).getByText("sonnet")).toBeTruthy();
    expect(within(row(EFFORT)).getByText("set by olga on 12/1/2026")).toBeTruthy();
    expect(within(row(EFFORT)).getByText("xhigh")).toBeTruthy();
    // A model and an effort take text; a thinking cap is a number.
    expect(text(MODEL).value).toBe("");
    expect(text(EFFORT).value).toBe("max");
    expect(field(CAP)).toBeTruthy();
  });

  it("saves a model as text with PUT, and shows the API's refusal", async () => {
    const sent = stubApi({
      [`PUT /api/settings/${MODEL}`]: {
        body: { key: MODEL, value: "claude-sonnet-5", source: "database" },
      },
      [`PUT /api/settings/${EFFORT}`]: { status: 400, body: { error: "✖ Invalid option" } },
    });
    renderPage(<SettingsPage settings={providers()} owner={true} login="ada" />);
    fireEvent.change(text(MODEL), { target: { value: " claude-sonnet-5 " } });
    fireEvent.click(button(MODEL, "Save"));
    await waitFor(() => expect(button(MODEL, "Reset to file")).toBeTruthy());
    fireEvent.change(text(EFFORT), { target: { value: "extreme" } });
    fireEvent.click(button(EFFORT, "Save"));
    expect((await within(row(EFFORT)).findByRole("alert")).textContent).toBe("✖ Invalid option");
    expect(sent).toEqual([
      { method: "PUT", path: `/api/settings/${MODEL}`, body: { value: "claude-sonnet-5" } },
      { method: "PUT", path: `/api/settings/${EFFORT}`, body: { value: "extreme" } },
    ]);
  });

  it("doesn't send an empty model", () => {
    const sent = stubApi({});
    renderPage(<SettingsPage settings={providers()} owner={true} login="ada" />);
    fireEvent.click(button(CODEX, "Save"));
    expect(within(row(CODEX)).getByRole("alert").textContent).toMatch(/Enter a value/);
    expect(sent).toEqual([]);
  });
});

describe("access, command aliases and the batch stagger (NIC-1470)", () => {
  const ALIASES = "commandAliases";
  const MISSING = "access.whenMissing";
  const STAGGER = "batchStaggerSeconds";
  const more = (): Setting[] => [
    ...settings(),
    { key: ALIASES, value: ["lgtmoose"], source: "file", default: [], description: "Aliases." },
    { key: STAGGER, value: 30, source: "file", default: 30, description: "Stagger." },
    { key: MISSING, value: "block", source: "file", default: "block", description: "Missing." },
  ];
  const text = (key: string) => within(row(key)).getByRole("textbox") as HTMLInputElement;

  it("groups access on its own, and shows the aliases comma-separated", () => {
    renderPage(<SettingsPage settings={more()} owner={true} login="ada" />);
    const headings = screen.getAllByRole("heading", { level: 2 }).map((h) => h.textContent);
    expect(headings).toEqual(["budgets", "budgets.perPullRequest", "general", "access"]);
    expect(text(ALIASES).value).toBe("lgtmoose");
    expect(text(MISSING).value).toBe("block");
    expect(field(STAGGER)).toBeTruthy();
  });

  it("saves the aliases as a list, none when empty, and an access choice as text", async () => {
    const sent = stubApi({
      [`PUT /api/settings/${ALIASES}`]: {
        body: { key: ALIASES, value: [], source: "database" },
      },
      [`PUT /api/settings/${MISSING}`]: {
        body: { key: MISSING, value: "notify", source: "database" },
      },
    });
    renderPage(<SettingsPage settings={more()} owner={true} login="ada" />);
    fireEvent.change(text(ALIASES), { target: { value: "lgtmoose, reviewer" } });
    fireEvent.click(button(ALIASES, "Save"));
    await waitFor(() => expect(button(ALIASES, "Reset to file")).toBeTruthy());
    fireEvent.change(text(ALIASES), { target: { value: " " } });
    fireEvent.click(button(ALIASES, "Save"));
    fireEvent.change(text(MISSING), { target: { value: "notify" } });
    fireEvent.click(button(MISSING, "Save"));
    await waitFor(() => expect(button(MISSING, "Reset to file")).toBeTruthy());
    expect(sent).toEqual([
      {
        method: "PUT",
        path: `/api/settings/${ALIASES}`,
        body: { value: ["lgtmoose", "reviewer"] },
      },
      { method: "PUT", path: `/api/settings/${ALIASES}`, body: { value: [] } },
      { method: "PUT", path: `/api/settings/${MISSING}`, body: { value: "notify" } },
    ]);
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

  it("shows the API's message and, for an owner, a Reset per stored override", async () => {
    renderPage(<SettingsPage {...await loaded()} owner={true} login="ada" />);
    expect(screen.getByRole("alert").textContent).toBe(ERROR);
    expect(screen.getAllByRole("button", { name: "Reset to file" })).toHaveLength(2);
    for (const key of STORED) expect(button(key, "Reset to file")).toBeTruthy();
    expect(screen.queryByRole("heading", { level: 2 })).toBeNull();
  });

  it("shows anyone else the message and the stored overrides, with no buttons", async () => {
    renderPage(<SettingsPage {...await loaded()} owner={false} login="mo" />);
    expect(screen.getByRole("alert").textContent).toBe(ERROR);
    for (const key of STORED) expect(row(key)).toBeTruthy();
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
    fireEvent.click(button("shadow", "Reset to file"));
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
    fireEvent.click(button("shadow", "Reset to file"));
    expect((await within(row("shadow")).findByRole("alert")).textContent).toBe("owners only");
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
