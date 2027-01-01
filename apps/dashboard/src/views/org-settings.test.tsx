// @vitest-environment jsdom
import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { fakeControls, openMenu, renderSettings, stubApi, stubRadixDom } from "../testing.js";
import type { OrgSettingsState, Setting } from "../types.js";
import { SettingsPage } from "./settings.js";

beforeAll(stubRadixDom);
afterEach(cleanup);

function makeOrg(overrides: Partial<OrgSettingsState> = {}): OrgSettingsState {
  return {
    organization: {
      tenantId: "11111111-1111-4111-8111-111111111111",
      login: "acme",
      plan: "pro",
      status: "active",
      billingUrl: "https://lgtmoose.dev/billing",
    },
    repositories: [
      { repo: "acme/api", private: true, enabled: true },
      { repo: "acme/web", private: false, enabled: true },
    ],
    availableRulePacks: [
      { id: "generic", title: "Generic", description: "Always on.", mandatory: true },
      { id: "security", title: "Security", description: "Always on.", mandatory: true },
      { id: "typescript", title: "TypeScript", description: "TS rules.", mandatory: false },
    ],
    selectedRulePacks: ["generic", "security"],
    tickets: {
      linear: { configured: false, status: "none", teamKeys: [] },
    },
    spend: {
      monthlyUsd: 150,
      perRepoMonthlyUsd: 50,
      overageEnabled: false,
      overageUnitPriceUsd: 0.25,
    },
    members: [
      {
        id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        githubUserId: 101,
        login: "alice",
        githubRole: "owner",
        dashboardRole: "owner",
        lastSeenAt: "2026-12-14T10:00:00Z",
        updatedAt: "2026-12-14T10:00:00Z",
      },
      {
        id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
        githubUserId: 102,
        login: "bob",
        githubRole: "member",
        dashboardRole: "member",
        lastSeenAt: "2026-12-14T11:00:00Z",
        updatedAt: "2026-12-14T11:00:00Z",
      },
    ],
    ...overrides,
  };
}

describe("Cloud Organization Settings UI (NIC-1566)", () => {
  it("renders repositories, rule packs, Linear ticket key save/remove, spend caps, billing link, and members", async () => {
    const initial = makeOrg();
    const afterRepos = makeOrg({
      repositories: [
        { repo: "acme/api", private: true, enabled: true },
        { repo: "acme/web", private: false, enabled: false },
      ],
    });
    const afterPacks = makeOrg({
      ...afterRepos,
      selectedRulePacks: ["generic", "security", "typescript"],
    });
    const afterLinear = makeOrg({
      ...afterPacks,
      tickets: {
        linear: {
          configured: true,
          status: "active",
          keyLast4: "9876",
          teamKeys: ["ENG", "OPS"],
        },
      },
    });
    const afterSpend = makeOrg({
      ...afterLinear,
      spend: {
        monthlyUsd: 300,
        perRepoMonthlyUsd: 75,
        overageCapUsd: 100,
        overageEnabled: true,
        overageUnitPriceUsd: 0.25,
      },
    });
    const afterLinearRemove = makeOrg({
      ...afterSpend,
      tickets: { linear: { configured: false, status: "removed", teamKeys: [] } },
    });

    const sent = stubApi({
      "GET /api/settings": { body: { settings: [], priceWarnings: [] } },
      "POST /api/org/settings/repositories": { body: afterRepos },
      "POST /api/org/settings/rule-packs": {
        body: { rulepacks: ["generic", "security", "typescript"], state: afterPacks },
      },
      "POST /api/org/settings/tickets/linear": { body: afterLinear },
      "POST /api/org/settings/spend": { body: afterSpend },
      "POST /api/org/settings/tickets/linear/remove": { body: afterLinearRemove },
    });

    const { goTo } = renderSettings(
      <SettingsPage settings={[]} owner={true} login="alice" org={initial} />,
      "spend",
    );

    expect(screen.getByRole("link", { name: /Manage plan/ }).getAttribute("href")).toBe(
      "https://lgtmoose.dev/billing",
    );

    // Toggle acme/web and save.
    goTo("repositories");
    fireEvent.click(screen.getByRole("checkbox", { name: /acme\/web/ }));
    fireEvent.click(screen.getByRole("button", { name: "Save repositories" }));
    expect(await screen.findByText("Saved repositories in scope.")).toBeTruthy();

    // Save TypeScript rule pack.
    fireEvent.click(screen.getByRole("checkbox", { name: /TypeScript/ }));
    fireEvent.click(screen.getByRole("button", { name: "Save rule packs" }));
    expect(await screen.findByText("Saved default rule packs.")).toBeTruthy();

    goTo("tickets");
    // Save Linear API key + teams -> displays masked lin_api_...9876 and clears input.
    fireEvent.change(screen.getByLabelText("Linear API key"), {
      target: { value: "lin_api_test_secret_value_9876" },
    });
    fireEvent.change(screen.getByLabelText("Team keys (comma-separated, optional)"), {
      target: { value: "eng, ops" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save Linear credentials" }));
    expect(await screen.findByText("lin_api_...9876")).toBeTruthy();
    expect((screen.getByLabelText("Linear API key") as HTMLInputElement).value).toBe("");

    // Enable pay-as-you-go overage and update spend & overage caps.
    goTo("spend");
    fireEvent.click(screen.getByRole("switch", { name: "Allow pay-as-you-go overage" }));
    fireEvent.change(screen.getByLabelText("Monthly spend cap (USD)"), {
      target: { value: "300" },
    });
    fireEvent.change(screen.getByLabelText("Per-repo monthly cap (USD)"), {
      target: { value: "75" },
    });
    fireEvent.change(screen.getByLabelText("Overage cap (USD)"), {
      target: { value: "100" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save spend caps" }));
    expect(await screen.findByText("Saved organization spend caps.")).toBeTruthy();

    // Remove Linear credentials.
    goTo("tickets");
    fireEvent.click(screen.getByRole("button", { name: "Remove Linear credentials" }));
    await waitFor(() => expect(screen.queryByText("lin_api_...9876")).toBeNull());

    expect(sent.map((r) => `${r.method} ${r.path}`)).toEqual([
      "POST /api/org/settings/repositories",
      "POST /api/org/settings/rule-packs",
      "POST /api/org/settings/tickets/linear",
      "GET /api/settings",
      "POST /api/org/settings/spend",
      "POST /api/org/settings/tickets/linear/remove",
      "GET /api/settings",
    ]);
  });

  it("keeps what's typed in the other cards when one is saved", async () => {
    const initial = makeOrg();
    const sent = stubApi({
      "POST /api/org/settings/repositories": { body: initial },
      "POST /api/org/settings/rule-packs": { body: { rulepacks: [], state: initial } },
      "POST /api/org/settings/spend": { body: initial },
    });
    const { goTo } = renderSettings(
      <SettingsPage settings={[]} owner={true} login="alice" org={initial} />,
      "spend",
    );
    const monthly = screen.getByLabelText("Monthly spend cap (USD)") as HTMLInputElement;
    const teams = screen.getByLabelText(
      "Team keys (comma-separated, optional)",
    ) as HTMLInputElement;
    const checkbox = (name: RegExp) =>
      screen.getByRole("checkbox", { name, hidden: true }) as HTMLInputElement;
    const typescript = checkbox(/TypeScript/);
    const web = checkbox(/acme\/web/);
    fireEvent.change(monthly, { target: { value: "300" } });
    fireEvent.click(screen.getByRole("switch", { name: "Allow pay-as-you-go overage" }));
    goTo("tickets");
    fireEvent.change(teams, { target: { value: "ENG" } });
    goTo("repositories");
    fireEvent.click(typescript);

    fireEvent.click(checkbox(/acme\/api/));
    fireEvent.click(screen.getByRole("button", { name: "Save repositories" }));
    expect(await screen.findByText("Saved repositories in scope.")).toBeTruthy();
    goTo("spend");
    expect(monthly.value).toBe("300");
    expect(
      screen
        .getByRole("switch", { name: "Allow pay-as-you-go overage" })
        .getAttribute("aria-checked"),
    ).toBe("true");
    expect(teams.value).toBe("ENG");
    expect(typescript.checked).toBe(true);

    // And a save sends its own card's edits, then shows what the API stored.
    goTo("repositories");
    fireEvent.click(web);
    goTo("spend");
    fireEvent.click(screen.getByRole("button", { name: "Save spend caps" }));
    expect(await screen.findByText("Saved organization spend caps.")).toBeTruthy();
    expect(sent.at(-1)?.body).toEqual({
      monthlyUsd: 300,
      overageCapUsd: null,
      overageEnabled: true,
    });
    expect(monthly.value).toBe("150");
    expect(web.checked).toBe(false);
    expect(typescript.checked).toBe(true);
  });

  const cap = () => screen.getByLabelText("Monthly spend cap (USD)") as HTMLInputElement;
  const perRepo = () => screen.getByLabelText("Per-repo monthly cap (USD)") as HTMLInputElement;
  const unsaved = () => screen.queryAllByText("(unsaved changes)").length;

  it("sends only the repositories and spend caps that were changed, so another owner's changes stay", async () => {
    // More than one save may name.
    const repositories = Array.from({ length: 501 }, (_, index) => ({
      repo: `acme/r${index}`,
      private: true,
      enabled: true,
    }));
    const initial = makeOrg({ repositories });
    const sent = stubApi({
      "POST /api/org/settings/repositories": { body: initial },
      "POST /api/org/settings/spend": { body: initial },
    });
    const { goTo } = renderSettings(
      <SettingsPage settings={[]} owner={true} login="alice" org={initial} />,
      "repositories",
    );
    const box = (name: string) => screen.getByText(name).closest("label")!;
    const save = (name: string) => fireEvent.click(screen.getByText(name));
    save("Save repositories");
    expect(screen.getByText("No changes to save.")).toBeTruthy();
    fireEvent.click(box("acme/r3"));
    fireEvent.click(box("acme/r3"));
    fireEvent.click(box("acme/r500"));
    save("Save repositories");
    await screen.findByText("Saved repositories in scope.");

    goTo("spend");
    save("Save spend caps");
    expect(screen.getByText("No changes to save.")).toBeTruthy();
    // Blank takes a cap away.
    fireEvent.change(perRepo(), { target: { value: "" } });
    save("Save spend caps");
    await screen.findByText("Saved organization spend caps.");
    fireEvent.click(screen.getByRole("switch", { name: "Allow pay-as-you-go overage" }));
    save("Save spend caps");
    await waitFor(() => expect(sent).toHaveLength(3));
    expect(sent.map(({ body }) => body)).toEqual([
      { repositories: [{ repo: "acme/r500", enabled: false }] },
      { perRepoMonthlyUsd: null },
      { overageCapUsd: null, overageEnabled: true },
    ]);
  });

  it("sends overage and its cap together, as shown, when either was changed", async () => {
    const overage = (overageCapUsd: number) =>
      makeOrg({ spend: { overageCapUsd, overageEnabled: false, overageUnitPriceUsd: 0.25 } });
    const sent = stubApi({ "POST /api/org/settings/spend": { body: overage(100) } });
    renderSettings(
      <SettingsPage settings={[]} owner={true} login="alice" org={overage(100)} />,
      "spend",
    );
    const save = async (count: number) => {
      fireEvent.click(screen.getByText("Save spend caps"));
      await waitFor(() => expect(sent).toHaveLength(count));
      await screen.findByText("Saved organization spend caps.");
    };
    fireEvent.click(screen.getByRole("switch", { name: "Allow pay-as-you-go overage" }));
    await save(1);
    fireEvent.change(screen.getByLabelText("Overage cap (USD)"), { target: { value: "200" } });
    await save(2);
    expect(sent.map(({ body }) => body)).toEqual([
      { overageCapUsd: 100, overageEnabled: true },
      { overageCapUsd: 200, overageEnabled: false },
    ]);
  });

  it.each([
    ["the connection drops", "lost"],
    ["the API answers 502", 502],
    ["the API refuses it", 400],
  ] as const)(
    "sends a save's fields again after %s, unless nothing was stored",
    async (_, answer) => {
      const initial = makeOrg();
      const sent = stubApi({
        "POST /api/org/settings/repositories": { body: initial },
        "POST /api/org/settings/spend": { body: initial },
      });
      const working = globalThis.fetch;
      const fail = () =>
        vi.stubGlobal("fetch", () =>
          answer === "lost"
            ? Promise.reject(new TypeError("Failed to fetch"))
            : Promise.resolve(new Response(JSON.stringify({ error: "No." }), { status: answer })),
        );
      const { goTo } = renderSettings(
        <SettingsPage settings={[]} owner={true} login="alice" org={initial} />,
        "spend",
      );
      const again = answer === 400 ? 0 : 1;
      const message = answer === "lost" ? "Failed to fetch" : "No.";

      fail();
      fireEvent.change(cap(), { target: { value: "300" } });
      fireEvent.click(screen.getByText("Save spend caps"));
      await screen.findByText(message);
      vi.stubGlobal("fetch", working);
      // Back to what was stored before that save.
      fireEvent.change(cap(), { target: { value: "150" } });
      expect(unsaved()).toBe(again);
      fireEvent.click(screen.getByText("Save spend caps"));
      await screen.findByText(again ? "Saved organization spend caps." : "No changes to save.");
      expect(unsaved()).toBe(0);

      goTo("repositories");
      const api = () => screen.getByRole("checkbox", { name: /acme\/api/ });
      fail();
      fireEvent.click(api());
      fireEvent.click(screen.getByText("Save repositories"));
      await screen.findByText(message);
      vi.stubGlobal("fetch", working);
      fireEvent.click(api());
      expect(unsaved()).toBe(again);
      fireEvent.click(screen.getByText("Save repositories"));
      if (again) await screen.findByText("Saved repositories in scope.");
      else expect(screen.getAllByText("No changes to save.")).toHaveLength(2);
      expect(unsaved()).toBe(0);

      expect(sent.map(({ body }) => body)).toEqual(
        again ? [{ monthlyUsd: 150 }, { repositories: [{ repo: "acme/api", enabled: true }] }] : [],
      );
      // Once a save succeeded, a value put back is no edit again.
      fireEvent.click(api());
      fireEvent.click(api());
      expect(unsaved()).toBe(0);
    },
  );

  it("holds nothing typed and put back, so another owner's change shows as stored", async () => {
    // The answer to one card's save has what someone else changed in the others.
    const theirs = makeOrg({
      repositories: [
        { repo: "acme/api", private: true, enabled: false },
        { repo: "acme/web", private: false, enabled: true },
      ],
      selectedRulePacks: ["generic", "security", "typescript"],
      tickets: { linear: { configured: true, status: "active", teamKeys: ["OPS"] } },
      spend: { monthlyUsd: 900, overageEnabled: false, overageUnitPriceUsd: 0.25 },
    });
    stubApi({ "POST /api/org/settings/members": { body: theirs } });
    const { goTo } = renderSettings(
      <SettingsPage settings={[]} owner={true} login="alice" org={makeOrg()} />,
      "repositories",
    );
    const twice = (name: RegExp) => {
      fireEvent.click(screen.getByRole("checkbox", { name }));
      fireEvent.click(screen.getByRole("checkbox", { name }));
    };
    twice(/acme\/api/);
    twice(/TypeScript/);
    goTo("spend");
    fireEvent.change(cap(), { target: { value: "1500" } });
    fireEvent.change(cap(), { target: { value: "150" } });
    goTo("access");
    openMenu(screen.getByRole("combobox", { name: "Dashboard role for bob" }));
    fireEvent.keyDown(screen.getByRole("option", { name: "Owner" }), { key: "Enter" });
    await screen.findByText("Updated bob to owner.");
    expect(unsaved()).toBe(0);
    goTo("spend");
    expect(cap().value).toBe("900");
    expect(perRepo().value).toBe("");
    goTo("repositories");
    const checked = (name: RegExp) =>
      (screen.getByRole("checkbox", { name }) as HTMLInputElement).checked;
    expect(checked(/acme\/api/)).toBe(false);
    expect(checked(/TypeScript/)).toBe(true);
  });

  it("shows what the runtime settings are now after Linear is saved, and keeps what's typed in them", async () => {
    const setting = (key: string, value: unknown): Setting => ({
      key,
      value,
      source: "file",
      default: null,
      description: "",
    });
    const org = makeOrg();
    stubApi({
      "POST /api/org/settings/tickets/linear": { body: org },
      // Changed meanwhile, in another tab or with the CLI.
      "GET /api/settings": {
        body: {
          settings: [
            setting("shadow", false),
            setting("budgets.monthlyUsd", 70),
            setting("budgets.perRepoMonthlyUsd", 7),
            setting("budgets.prices.fast.input", 2),
          ],
        },
      },
    });
    const before = [
      setting("shadow", true),
      setting("budgets.monthlyUsd", 50),
      setting("budgets.perRepoMonthlyUsd", 5),
      setting("budgets.prices.fast.input", 1),
    ];
    const { goTo } = renderSettings(
      <SettingsPage settings={before} owner={true} login="alice" org={org} />,
      "spend",
    );
    const value = (key: string) =>
      (screen.getByLabelText(`New value for ${key}`) as HTMLInputElement).value;
    fireEvent.change(screen.getByLabelText("New value for budgets.perRepoMonthlyUsd"), {
      target: { value: "6" },
    });
    goTo("tickets");
    fireEvent.change(screen.getByLabelText("Linear API key"), {
      target: { value: "lin_api_test_secret_value" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save Linear credentials" }));
    await waitFor(() => expect(value("budgets.monthlyUsd")).toBe("70"));
    expect(value("budgets.prices.fast.input")).toBe("2");
    expect(value("budgets.perRepoMonthlyUsd")).toBe("6");
    // Spend, for the one that was typed; not Reviews.
    expect(unsaved()).toBe(1);
    goTo("reviews");
    expect(
      screen.getByRole("switch", { name: "New value for shadow" }).getAttribute("aria-checked"),
    ).toBe("false");
  });

  it("keeps your ticks over the stored rule packs when they changed since the page loaded", async () => {
    const org = makeOrg({
      availableRulePacks: ["generic", "security", "typescript", "react", "node-api"].map((id) => ({
        id,
        title: `${id} pack`,
        description: "",
        mandatory: id === "generic" || id === "security",
      })),
      selectedRulePacks: ["generic", "security", "react"],
    });
    const store = (rulepacks: string[]) => ({
      status: 409,
      body: { error: "The rule packs were changed since this page loaded.", rulepacks },
    });
    const show = (rulepacks: string[]) => {
      cleanup();
      const sent = stubApi({ "POST /api/org/settings/rule-packs": store(rulepacks) });
      renderSettings(
        <SettingsPage settings={[]} owner={true} login="alice" org={org} />,
        "repositories",
      );
      return sent;
    };
    const box = (id: string) =>
      screen.getByRole("checkbox", { name: new RegExp(id) }) as HTMLInputElement;
    const ticked = () => org.availableRulePacks.map(({ id }) => id).filter((id) => box(id).checked);
    const save = () => fireEvent.click(screen.getByRole("button", { name: "Save rule packs" }));

    // Someone ticked node-api meanwhile; here, typescript is ticked and react unticked.
    const sent = show(["generic", "security", "react", "node-api"]);
    fireEvent.click(box("typescript"));
    fireEvent.click(box("react"));
    save();
    expect(await screen.findByText(/yours weren't saved.*Save again to keep them/)).toBeTruthy();
    expect(ticked()).toEqual(["generic", "security", "typescript", "node-api"]);
    save();
    await waitFor(() => expect(sent).toHaveLength(2));
    const bodies = sent.map(({ body }) => body as { rulepacks: string[]; was: string[] });
    expect(bodies.map(({ was }) => was)).toEqual([
      ["generic", "security", "react"],
      ["generic", "security", "react", "node-api"],
    ]);
    expect([...(bodies[1]?.rulepacks ?? [])].sort()).toEqual([
      "generic",
      "node-api",
      "security",
      "typescript",
    ]);

    // They did the same, or this page's own save was stored and its answer lost.
    show(["generic", "security", "react", "typescript"]);
    fireEvent.click(box("typescript"));
    save();
    expect(await screen.findByText(/it has all your changes/)).toBeTruthy();
    expect(ticked()).toEqual(["generic", "security", "typescript", "react"]);
  });

  it("keeps saying which rule packs yours started from when another card's save loads new ones", async () => {
    const org = makeOrg({
      availableRulePacks: ["generic", "security", "typescript", "react"].map((id) => ({
        id,
        title: `${id} pack`,
        description: "",
        mandatory: false,
      })),
    });
    const theirs = ["generic", "security", "react"];
    const sent = stubApi({
      // Someone else ticked react meanwhile.
      "POST /api/org/settings/repositories": { body: { ...org, selectedRulePacks: theirs } },
      "POST /api/org/settings/rule-packs": { status: 409, body: { rulepacks: theirs } },
    });
    renderSettings(
      <SettingsPage settings={[]} owner={true} login="alice" org={org} />,
      "repositories",
    );
    const box = (name: RegExp) => screen.getByRole("checkbox", { name }) as HTMLInputElement;
    fireEvent.click(box(/typescript/));
    fireEvent.click(box(/acme\/api/));
    fireEvent.click(screen.getByRole("button", { name: "Save repositories" }));
    await screen.findByText("Saved repositories in scope.");
    fireEvent.click(screen.getByRole("button", { name: "Save rule packs" }));
    await screen.findByText(/Save again to keep them/);
    expect(sent.at(-1)?.body).toMatchObject({ was: ["generic", "security"] });
    expect([box(/typescript/).checked, box(/react/).checked]).toEqual([true, true]);
  });

  it.each([
    ["nothing else", [], ["generic", "security"]],
    ["another ticked", ["react"], ["generic", "security", "react"]],
  ])(
    "doesn't bring back a rule pack unticked after a save whose answer was lost, with %s",
    async (_name, also, want) => {
      const org = makeOrg({
        availableRulePacks: ["generic", "security", "typescript", "react", "node-api"].map(
          (id) => ({ id, title: `${id} pack`, description: "", mandatory: false }),
        ),
      });
      const inOrder = (list: readonly string[]) => [...list].sort((a, b) => a.localeCompare(b));
      let stored = org.selectedRulePacks;
      let lose: "throw" | 502 | undefined;
      // The API: one list, changed when `was` is the stored one. The answer can be lost after.
      vi.stubGlobal("fetch", (_path: string, { body }: { body: string }) => {
        const { rulepacks, was } = JSON.parse(body) as { rulepacks: string[]; was: string[] };
        const fits = inOrder(was).join() === inOrder(stored).join();
        if (fits) stored = rulepacks;
        if (lose === "throw") return Promise.reject(new TypeError("Failed to fetch"));
        if (lose !== undefined) return Promise.resolve(new Response("{}", { status: lose }));
        return Promise.resolve(
          fits
            ? Response.json({ rulepacks, state: { ...org, selectedRulePacks: stored } })
            : Response.json({ error: "changed", rulepacks: stored }, { status: 409 }),
        );
      });
      const box = (id: string) =>
        screen.getByRole("checkbox", { name: new RegExp(id) }) as HTMLInputElement;
      const ticked = () =>
        org.availableRulePacks.map(({ id }) => id).filter((id) => box(id).checked);
      const save = async (says: RegExp) => {
        fireEvent.click(screen.getByRole("button", { name: "Save rule packs" }));
        await screen.findByText("Saving…");
        await waitFor(() => expect(screen.queryByText("Saving…")).toBeNull());
        expect(screen.getByText(says)).toBeTruthy();
      };
      /** Ticks typescript and saves it, loses the answer, then unticks it. */
      const start = async (how: "throw" | 502) => {
        cleanup();
        stored = org.selectedRulePacks;
        renderSettings(
          <SettingsPage settings={[]} owner={true} login="alice" org={org} />,
          "repositories",
        );
        fireEvent.click(box("typescript"));
        lose = how;
        await save(/Failed to fetch|502/);
        expect(stored).toContain("typescript");
        fireEvent.click(box("typescript"));
        for (const id of also) fireEvent.click(box(id));
      };
      for (const how of ["throw", 502] as const) {
        await start(how);
        // Nobody else changed anything, so this one is saved at once.
        lose = undefined;
        await save(/Saved default rule packs/);
        expect(ticked()).toEqual(want);
        expect(inOrder(stored)).toEqual(inOrder(want));

        // The next answer is lost too, for a list that wasn't stored.
        await start(how);
        await save(/Failed to fetch|502/);
        lose = undefined;
        await save(/Saved default rule packs/);
        expect(inOrder(stored)).toEqual(inOrder(want));

        // Someone else added one to the list that was stored meanwhile.
        await start(how);
        lose = undefined;
        stored = [...stored, "node-api"];
        await save(/Save again to keep them/);
        expect(ticked()).toEqual([...want, "node-api"]);
        await save(/Saved default rule packs/);
        expect(inOrder(stored)).toEqual(inOrder([...want, "node-api"]));
      }
    },
  );

  it("shows the sign-in when a card is saved after the session has ended (NIC-2722)", async () => {
    // Every request is answered 401.
    vi.stubGlobal("fetch", () => Promise.resolve(new Response("{}", { status: 401 })));
    const controls = fakeControls();
    const { goTo } = renderSettings(
      <SettingsPage settings={[]} owner={true} login="alice" org={makeOrg()} />,
      "repositories",
      controls,
    );
    const press = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
    const change = (label: string, value: string) =>
      fireEvent.change(screen.getByLabelText(label), { target: { value } });
    const saves = [
      () => {
        fireEvent.click(screen.getByRole("checkbox", { name: /acme\/api/ }));
        press("Save repositories");
      },
      () => press("Save rule packs"),
      () => {
        goTo("tickets");
        change("Linear API key", "lin_api_test");
        press("Save Linear credentials");
      },
      () => {
        goTo("spend");
        change("Monthly spend cap (USD)", "300");
        press("Save spend caps");
      },
      () => {
        goTo("access");
        openMenu(screen.getByRole("combobox", { name: "Dashboard role for bob" }));
        fireEvent.keyDown(screen.getByRole("option", { name: "Owner" }), { key: "Enter" });
      },
    ];
    for (const [index, save] of saves.entries()) {
      save();
      // The router's reload is what shows the sign-in.
      await waitFor(() => expect(controls.reloads).toBe(index + 1));
      await waitFor(() => expect(screen.queryByText("Saving…")).toBeNull());
    }
  });

  it("never renders org settings sections for non-owners", () => {
    renderSettings(<SettingsPage settings={[]} owner={false} login="bob" org={makeOrg()} />);
    expect(screen.queryByText("Repositories in scope")).toBeNull();
    expect(screen.queryByText("Ticket provider (Linear)")).toBeNull();
  });
});
