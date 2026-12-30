// @vitest-environment jsdom
import { cleanup, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fakeControls, learning, renderPage, stubApi } from "../testing.js";
import type { Run } from "../types.js";
import { loadOverview, Overview } from "./overview.js";

function finding(severity: string, id: string) {
  return {
    id,
    repo: "acme/api",
    number: 7,
    severity,
    ruleCategory: "security",
    title: "Token logged",
    body: "The token is written to the log.",
    path: "src/auth.ts",
    line: 12,
    status: "open",
    source: "self",
    sourceLogin: undefined,
  };
}

function run(number: number, overrides: Partial<Run> = {}): Run {
  return {
    id: `run-${number}`,
    repo: "acme/api",
    number,
    headSha: "abc1234",
    kind: "review",
    status: "succeeded",
    costUsd: 0.5,
    filesDone: 3,
    filesTotal: 3,
    providers: ["bedrock"],
    startedAt: "2026-12-01T10:00:00Z",
    finishedAt: "2026-12-01T10:02:00Z",
    createdAt: "2026-12-01T10:00:00Z",
    ...overrides,
  };
}

const USAGE = {
  days: 30,
  providers: [],
  cooldowns: [{ providerId: "claude", until: "2026-12-10T18:00:00Z", reason: "rate limit" }],
  spend: {
    month: "2026-12",
    caps: { monthlyUsd: 100, perRepoMonthlyUsd: 20 },
    deploymentUsd: 25,
    repos: [
      { repo: "acme/web", usd: 5 },
      { repo: "acme/api", usd: 15 },
    ],
  },
};

const CONTRIBUTORS = {
  scope: "owner",
  ownerOrgs: ["acme"],
  available: true,
  enabled: true,
  canChange: true,
  lifetimeDays: 365,
  warningDays: 330,
  rows: [
    {
      login: "ada",
      you: true,
      bot: false,
      token: "stored",
      runsOn: "own",
      credentials: [{ providerId: "claude", token: "stored", runsOn: "own", expiry: "ok" }],
    },
    {
      login: "bob",
      you: false,
      bot: false,
      token: "stored",
      runsOn: "own",
      credentials: [
        {
          providerId: "claude",
          token: "stored",
          runsOn: "own",
          expiresAt: "2026-12-20T00:00:00Z",
          expiry: "soon",
        },
      ],
    },
  ],
};

const WAITING = {
  scope: "owner",
  available: true,
  pulls: [{ repo: "acme/api", number: 9, author: "carol", since: "2026-12-09T00:00:00Z" }],
};

/** Every endpoint the Overview reads, answered; `overrides` replaces some. */
function stubAll(overrides: Record<string, { status?: number; body?: unknown }> = {}) {
  return stubApi({
    "GET /api/findings": {
      body: {
        findings: [
          finding("blocking", "f1"),
          finding("blocking", "f2"),
          finding("should_fix", "f3"),
        ],
      },
    },
    "GET /api/runs": { body: { runs: [1, 2, 3, 4, 5, 6].map((n) => run(n)) } },
    "GET /api/usage": { body: USAGE },
    "GET /api/learnings?status=pending": {
      body: { learnings: [learning(), learning({ id: "l2" })] },
    },
    "GET /api/contributors": { body: CONTRIBUTORS },
    "GET /api/contributors/waiting": { body: WAITING },
    ...overrides,
  });
}

/** A card by its title, once it has loaded. */
async function card(title: string): Promise<HTMLElement> {
  const element = await screen.findByRole("region", { name: title });
  await waitFor(() => expect(element.querySelector("[aria-busy]")).toBeNull());
  return element;
}

/** The card's link to its full page. */
function moreLink(element: HTMLElement): string | null {
  return element.querySelector(".overview-card__more a")?.getAttribute("href") ?? null;
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("the Overview", () => {
  it("starts every card's load at once", () => {
    const sent = stubAll();
    void loadOverview();
    expect(sent.map((request) => request.path)).toEqual([
      "/api/findings",
      "/api/runs",
      "/api/usage",
      "/api/learnings?status=pending",
      "/api/contributors",
    ]);
  });

  it("shows each card from what the pages' endpoints return, each linking to its page", async () => {
    stubAll();
    renderPage(<Overview loads={loadOverview()} owner />);

    const findings = await card("Open findings");
    expect(moreLink(findings)).toBe("/findings");
    const tiles = [...findings.querySelectorAll(".severity-tiles a")];
    expect(tiles.map((tile) => tile.textContent)).toEqual(["2Blocking", "1Should fix", "0Nit"]);
    expect(tiles.map((tile) => tile.getAttribute("href"))).toEqual([
      "/findings",
      "/findings",
      "/findings",
    ]);

    const runs = await card("Latest review runs");
    expect(moreLink(runs)).toBe("/runs");
    const runLinks = within(runs).getAllByRole("link", { name: /^acme\/api#/ });
    // The latest five, each to its pull request's runs.
    expect(runLinks.map((link) => link.textContent)).toEqual([
      "acme/api#1",
      "acme/api#2",
      "acme/api#3",
      "acme/api#4",
      "acme/api#5",
    ]);
    expect(runLinks[0]?.getAttribute("href")).toBe("/runs?repo=acme%2Fapi&pr=1");
    expect(within(runs).getAllByText("succeeded")).toHaveLength(5);

    const spend = await card("Spend this month");
    expect(moreLink(spend)).toBe("/usage");
    expect(within(spend).getByText("$25.00")).toBeTruthy();
    expect(within(spend).getByRole("meter", { name: "25% of the monthly cap" })).toBeTruthy();
    // Most spent first.
    expect([...spend.querySelectorAll(".overview-spend__repo")].map((e) => e.textContent)).toEqual([
      "acme/api",
      "acme/web",
    ]);

    const cooldowns = await card("Recorded cooldowns");
    expect(moreLink(cooldowns)).toBe("/usage");
    expect(within(cooldowns).getByText("claude")).toBeTruthy();
    expect(within(cooldowns).getByText("rate limit")).toBeTruthy();

    const learnings = await card("Learnings waiting for approval");
    expect(moreLink(learnings)).toBe("/learnings");
    expect(learnings.querySelector(".stat__value")?.textContent).toBe("2");

    const credentials = await card("Credentials needing attention");
    expect(moreLink(credentials)).toBe("/contributors");
    expect(within(credentials).getByText("1 pull request waiting on credentials")).toBeTruthy();
    // Bob's expiring token; not Ada's, which is fine.
    expect(within(credentials).getByText("bob")).toBeTruthy();
    expect(within(credentials).queryByText("ada (you)")).toBeNull();
  });

  it("shows a card that fails as its error, and the others still", async () => {
    stubAll({ "GET /api/findings": { status: 500 } });
    renderPage(<Overview loads={loadOverview()} owner />);
    const findings = await card("Open findings");
    expect(within(findings).getByRole("alert").textContent).toBe("The dashboard API answered 500.");
    const runs = await card("Latest review runs");
    expect(within(runs).getAllByRole("link", { name: /^acme\/api#/ })).toHaveLength(5);
    expect(await card("Learnings waiting for approval")).toBeTruthy();
  });

  it("says that the pull requests waiting on credentials couldn't be loaded, not that nothing needs attention (NIC-2558)", async () => {
    stubAll({
      "GET /api/contributors": { body: { ...CONTRIBUTORS, rows: [] } },
      "GET /api/contributors/waiting": { status: 500 },
    });
    renderPage(<Overview loads={loadOverview()} owner />);
    const credentials = await card("Credentials needing attention");
    expect(within(credentials).getByRole("alert").textContent).toBe(
      "Pull requests waiting on credentials: The dashboard API answered 500.",
    );
    expect(within(credentials).queryByText("Nothing needs attention.")).toBeNull();
  });

  it("still shows the credentials needing attention when the waiting list fails (NIC-2558)", async () => {
    stubAll({ "GET /api/contributors/waiting": { status: 500 } });
    renderPage(<Overview loads={loadOverview()} owner />);
    const credentials = await card("Credentials needing attention");
    expect(within(credentials).getByRole("alert")).toBeTruthy();
    expect(within(credentials).getByText("bob")).toBeTruthy();
  });

  it("shows the sign-in when the session ended before the waiting list loaded (NIC-2558)", async () => {
    stubAll({ "GET /api/contributors/waiting": { status: 401 } });
    const controls = fakeControls();
    renderPage(<Overview loads={loadOverview()} owner />, controls);
    await waitFor(() => expect(controls.reloads).toBe(1));
  });

  it("leaves out a card the viewer can't see: a 403, spend for a member, credentials not set up", async () => {
    stubAll({
      "GET /api/learnings?status=pending": { status: 403 },
      "GET /api/usage": {
        body: { ...USAGE, spend: { month: "2026-12", caps: {}, repos: [] } },
      },
      "GET /api/contributors": {
        body: { ...CONTRIBUTORS, scope: "self", available: false, rows: [] },
      },
    });
    renderPage(<Overview loads={loadOverview()} owner={false} />);
    await card("Recorded cooldowns");
    await card("Latest review runs");
    await waitFor(() => expect(screen.queryAllByText("Loading…")).toHaveLength(0));
    expect(screen.queryByRole("region", { name: "Spend this month" })).toBeNull();
    expect(screen.queryByRole("region", { name: "Learnings waiting for approval" })).toBeNull();
    expect(screen.queryByRole("region", { name: "Credentials needing attention" })).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  describe("the spend card, for an owner and for anyone else (NIC-1505)", () => {
    /** Usage as the API sends it to someone who isn't an owner: no deployment total. */
    const MEMBER_USAGE = { ...USAGE, spend: { month: "2026-12", caps: {}, repos: [] } };

    it("shows an owner the spend when the usage call answers", async () => {
      stubAll();
      renderPage(<Overview loads={loadOverview()} owner />);
      expect(within(await card("Spend this month")).getByText("$25.00")).toBeTruthy();
    });

    it("shows an owner the spend card's error when the usage call fails, and the cooldowns' too", async () => {
      stubAll({ "GET /api/usage": { status: 503 } });
      renderPage(<Overview loads={loadOverview()} owner />);
      for (const title of ["Spend this month", "Recorded cooldowns"]) {
        expect(within(await card(title)).getByRole("alert").textContent).toBe(
          "The dashboard API answered 503.",
        );
      }
    });

    it("leaves the spend card out for anyone else when the usage call answers", async () => {
      stubAll({ "GET /api/usage": { body: MEMBER_USAGE } });
      renderPage(<Overview loads={loadOverview()} owner={false} />);
      await card("Recorded cooldowns");
      expect(screen.queryByRole("region", { name: "Spend this month" })).toBeNull();
    });

    it("leaves the spend card out for anyone else when the usage call fails, and still shows the cooldowns' error", async () => {
      stubAll({ "GET /api/usage": { status: 503 } });
      renderPage(<Overview loads={loadOverview()} owner={false} />);
      const cooldowns = await card("Recorded cooldowns");
      expect(within(cooldowns).getByRole("alert").textContent).toBe(
        "The dashboard API answered 503.",
      );
      expect(screen.queryByRole("region", { name: "Spend this month" })).toBeNull();
      expect(screen.getAllByRole("alert")).toHaveLength(1);
    });

    it("shows a spend card loading only to an owner", async () => {
      stubAll();
      const loads = { ...loadOverview(), usage: new Promise<never>(() => {}) };
      const { unmount } = renderPage(<Overview loads={loads} owner={false} />);
      await card("Open findings");
      expect(screen.queryByRole("region", { name: "Spend this month" })).toBeNull();
      // The cooldowns card is still loading: it waits on the same call.
      expect(screen.getByRole("region", { name: "Recorded cooldowns" }).textContent).toContain(
        "Loading…",
      );
      unmount();
      renderPage(<Overview loads={loads} owner />);
      expect(screen.getByRole("region", { name: "Spend this month" }).textContent).toContain(
        "Loading…",
      );
    });
  });

  it("says what a new install looks like: no runs, no findings, no cooldown recorded", async () => {
    stubAll({
      "GET /api/findings": { body: { findings: [] } },
      "GET /api/runs": { body: { runs: [] } },
      "GET /api/usage": { body: { ...USAGE, cooldowns: [] } },
      "GET /api/learnings?status=pending": { body: { learnings: [] } },
      "GET /api/contributors": { body: { ...CONTRIBUTORS, rows: [] } },
      "GET /api/contributors/waiting": { body: { ...WAITING, pulls: [] } },
    });
    renderPage(<Overview loads={loadOverview()} owner />);
    const runs = await card("Latest review runs");
    expect(within(runs).getByText("No reviews yet")).toBeTruthy();
    const findings = await card("Open findings");
    expect(
      [...findings.querySelectorAll(".severity-tile__value")].map((e) => e.textContent),
    ).toEqual(["0", "0", "0"]);
    expect(
      within(await card("Recorded cooldowns")).getByText(/^No cooldown is recorded\./),
    ).toBeTruthy();
    expect(
      within(await card("Credentials needing attention")).getByText("Nothing needs attention."),
    ).toBeTruthy();
  });

  it("loads the page again when a card finds the session ended, so the router shows the sign-in", async () => {
    stubAll({ "GET /api/runs": { status: 401 } });
    const controls = fakeControls();
    renderPage(<Overview loads={loadOverview()} owner />, controls);
    await card("Open findings");
    await waitFor(() => expect(controls.reloads).toBe(1));
  });
});
