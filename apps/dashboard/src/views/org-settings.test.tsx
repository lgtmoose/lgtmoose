// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { PageProvider } from "../page.js";
import { stubApi } from "../testing.js";
import type { OrgSettingsState } from "../types.js";
import { SettingsPage } from "./settings.js";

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

    render(
      <PageProvider
        value={{
          navigate: () => undefined,
          replace: () => undefined,
          reload: async () => undefined,
          renders: () => 1,
          notify: () => undefined,
        }}
      >
        <SettingsPage settings={[]} owner={true} login="alice" org={initial} />
      </PageProvider>,
    );

    expect(screen.getByRole("link", { name: /Manage plan/ }).getAttribute("href")).toBe(
      "https://lgtmoose.dev/billing",
    );

    // Toggle acme/web and save.
    fireEvent.click(screen.getByRole("checkbox", { name: /acme\/web/ }));
    fireEvent.click(screen.getByRole("button", { name: "Save repositories" }));
    expect(await screen.findByText("Saved repositories in scope.")).toBeTruthy();

    // Save TypeScript rule pack.
    fireEvent.click(screen.getByRole("checkbox", { name: /TypeScript/ }));
    fireEvent.click(screen.getByRole("button", { name: "Save rule packs" }));
    expect(await screen.findByText("Saved default rule packs.")).toBeTruthy();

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
    render(<SettingsPage settings={[]} owner={true} login="alice" org={initial} />);
    const monthly = screen.getByLabelText("Monthly spend cap (USD)") as HTMLInputElement;
    const teams = screen.getByLabelText(
      "Team keys (comma-separated, optional)",
    ) as HTMLInputElement;
    const typescript = screen.getByRole("checkbox", { name: /TypeScript/ }) as HTMLInputElement;
    const web = screen.getByRole("checkbox", { name: /acme\/web/ }) as HTMLInputElement;
    fireEvent.change(monthly, { target: { value: "300" } });
    fireEvent.click(screen.getByRole("switch", { name: "Allow pay-as-you-go overage" }));
    fireEvent.change(teams, { target: { value: "ENG" } });
    fireEvent.click(typescript);

    fireEvent.click(screen.getByRole("button", { name: "Save repositories" }));
    expect(await screen.findByText("Saved repositories in scope.")).toBeTruthy();
    expect(monthly.value).toBe("300");
    expect(
      screen
        .getByRole("switch", { name: "Allow pay-as-you-go overage" })
        .getAttribute("aria-checked"),
    ).toBe("true");
    expect(teams.value).toBe("ENG");
    expect(typescript.checked).toBe(true);

    // And a save still sends its whole card, then shows what the API stored.
    fireEvent.click(web);
    fireEvent.click(screen.getByRole("button", { name: "Save spend caps" }));
    expect(await screen.findByText("Saved organization spend caps.")).toBeTruthy();
    expect(sent.at(-1)?.body).toEqual({
      monthlyUsd: 300,
      perRepoMonthlyUsd: 50,
      overageCapUsd: null,
      overageEnabled: true,
    });
    expect(monthly.value).toBe("150");
    expect(web.checked).toBe(false);
    expect(typescript.checked).toBe(true);
  });

  it("never renders org settings sections for non-owners", () => {
    render(
      <PageProvider
        value={{
          navigate: () => undefined,
          replace: () => undefined,
          reload: async () => undefined,
          renders: () => 1,
          notify: () => undefined,
        }}
      >
        <SettingsPage settings={[]} owner={false} login="bob" org={makeOrg()} />
      </PageProvider>,
    );
    expect(screen.queryByText("Repositories in scope")).toBeNull();
    expect(screen.queryByText("Ticket provider (Linear)")).toBeNull();
  });
});
