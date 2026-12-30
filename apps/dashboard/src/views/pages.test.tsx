// @vitest-environment jsdom
import { PAYERS } from "@lgtmoose/config";
import { cleanup, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { renderPage } from "../testing.js";
import type { Run } from "../types.js";
import { Acceptance } from "./acceptance.js";
import { Repos } from "./repos.js";
import { Runs } from "./runs.js";
import { SignIn } from "./sign-in.js";
import { Usage } from "./usage.js";

afterEach(cleanup);

const RUN: Run = {
  id: "r1",
  repo: "acme/api",
  number: 7,
  headSha: "abc1234",
  kind: "review",
  status: "done",
  costUsd: 0.42,
  filesDone: 3,
  filesTotal: 4,
  providers: ["claude"],
  startedAt: "2026-12-01T10:00:00Z",
  finishedAt: "2026-12-01T10:02:00Z",
  createdAt: "2026-12-01T09:59:00Z",
  decision: "comment",
  shadow: true,
  blocking: 0,
  shouldFix: 1,
  nits: 0,
};

describe("the simpler pages", () => {
  it("links to sign in, never to anything but the API", () => {
    renderPage(<SignIn error={undefined} />);
    expect(screen.getByRole("link", { name: "Sign in with GitHub" }).getAttribute("href")).toBe(
      "/api/auth/login",
    );
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("marks a repository with blocking findings", () => {
    renderPage(
      <Repos repos={[{ repo: "acme/api", openFindings: 3, blocking: 2, lastRunAt: undefined }]} />,
    );
    expect(screen.getByText("2").className).toBe("sev-blocking");
    expect(screen.getByRole("link", { name: "Runs" }).getAttribute("href")).toBe(
      "/runs?repo=acme%2Fapi",
    );
  });

  it("shows a run's decision in shadow mode, and links to its PR's runs only in a list of many", () => {
    renderPage(<Runs repo={undefined} pr={undefined} runs={[RUN]} />);
    const row = screen.getByText("review").closest("tr") as HTMLElement;
    expect(within(row).getByText("Comment (shadow)")).toBeTruthy();
    expect(within(row).getByText("3/4")).toBeTruthy();
    expect(within(row).getByRole("link", { name: "Just this PR" })).toBeTruthy();
    cleanup();
    renderPage(<Runs repo="acme/api" pr={7} runs={[RUN]} />);
    expect(screen.queryByRole("link", { name: "Just this PR" })).toBeNull();
    expect(screen.getByRole("link", { name: "Findings on this PR" })).toBeTruthy();
  });

  it("shows a run's status and decision as badges with their tones", () => {
    renderPage(
      <Runs
        repo={undefined}
        pr={undefined}
        runs={[
          RUN,
          {
            ...RUN,
            id: "r2",
            kind: "recheck",
            status: "turned_away",
            turnedAway: "checks",
            decision: "request_changes",
            shadow: false,
          },
        ]}
      />,
    );
    const done = within(screen.getByText("review").closest("tr") as HTMLElement);
    expect(done.getByText("done").className).toBe("badge badge--neutral");
    expect(done.getByText("Comment (shadow)").className).toBe("badge badge--neutral");
    expect(done.getByText("0 blocking · 1 should-fix · 0 nits")).toBeTruthy();
    const turned = within(screen.getByText("recheck").closest("tr") as HTMLElement);
    expect(turned.getByText(/^turned away/).className).toBe("badge badge--warning");
    expect(turned.getByText("Changes requested").className).toBe("badge badge--warning");
  });

  it("shows each run on one PR as a card with the list's facts", () => {
    renderPage(<Runs repo="acme/api" pr={7} runs={[RUN]} />);
    expect(screen.queryByRole("table")).toBeNull();
    const card = within(screen.getByText("review").closest(".card") as HTMLElement);
    expect(card.getByText("Comment (shadow)")).toBeTruthy();
    expect(card.getByText("3/4")).toBeTruthy();
    expect(card.getByText("2m 0s")).toBeTruthy();
    expect(card.getByText("$0.4200")).toBeTruthy();
    expect(card.getByText("claude")).toBeTruthy();
    expect(card.getByRole("link", { name: "acme/api#7" })).toBeTruthy();
  });

  it("says when there are no review runs", () => {
    renderPage(<Runs repo={undefined} pr={undefined} runs={[]} />);
    expect(screen.getByText("No review runs yet.")).toBeTruthy();
  });

  it("says who pays for each provider, and that its cost is an estimate (NIC-1499)", () => {
    const use = { batches: 1, inputTokens: 10, outputTokens: 5, limitHits: 0, fallbacks: 0 };
    renderPage(
      <Usage
        days={30}
        providers={[
          { ...use, providerId: "claude-max", costUsd: 0.36, payer: PAYERS.plan },
          { ...use, providerId: "bedrock", costUsd: 1.2, payer: PAYERS.aws },
          { ...use, providerId: "anthropic", costUsd: 2, payer: PAYERS.vendor },
          { ...use, providerId: "vertex", costUsd: 2.5, payer: PAYERS.gcp },
          { ...use, providerId: "removed", costUsd: 3 },
        ]}
        cooldowns={[]}
        spend={{ month: "2026-12", caps: {}, repos: [] }}
      />,
    );
    const headings = screen.getAllByRole("columnheader").map((cell) => cell.textContent);
    expect(headings).toContain("Paid by");
    expect(headings).toContain("Est. cost");
    expect(headings).not.toContain("Cost");
    const paidBy = (provider: string) =>
      screen.getByText(provider).closest("tr")?.querySelector(".badge")?.textContent;
    expect(paidBy("claude-max")).toBe("Person's plan");
    expect(paidBy("bedrock")).toBe("Billed to AWS");
    expect(paidBy("anthropic")).toBe("Billed by the vendor");
    expect(paidBy("vertex")).toBe("Billed to Google Cloud");
    // A provider the deploy config no longer has.
    expect(paidBy("removed")).toBe("Unknown");
  });

  it("warns in the spend section about each tier priced for another model (NIC-1501)", () => {
    const message =
      "bedrock's standard tier runs claude-opus-5-5, but its spend is priced as sonnet ($3 input, $15 output per million tokens). Set budgets.prices.standard to claude-opus-5-5's price, or the spend caps count it at the wrong price.";
    renderPage(
      <Usage
        days={30}
        providers={[]}
        cooldowns={[]}
        spend={{
          month: "2026-12",
          caps: {},
          repos: [],
          priceWarnings: [
            { providerId: "bedrock", tier: "standard", model: "claude-opus-5-5", message },
          ],
        }}
      />,
    );
    const note = screen.getByRole("note");
    expect(note.textContent).toBe(message);
    expect(note.closest("section")?.textContent).toMatch(/Spend in 2026-12/);
  });

  it("shows spend against its caps, and the whole deployment's only to an owner", () => {
    renderPage(
      <Usage
        days={30}
        providers={[]}
        cooldowns={[]}
        spend={{
          month: "2026-12",
          caps: { monthlyUsd: 100, perRepoMonthlyUsd: 10, prRunsPerDay: 5 },
          deploymentUsd: 25,
          repos: [{ repo: "acme/api", usd: 5 }],
        }}
      />,
    );
    expect(screen.getByText("The whole deployment")).toBeTruthy();
    expect(screen.getByText("$25.00")).toBeTruthy();
    expect(screen.getByText("25% of $100.00")).toBeTruthy();
    const deployment = screen.getByRole("meter", { name: "25% of the monthly cap" });
    expect((deployment as HTMLMeterElement).value).toBe(0.25);
    expect(screen.getByText("$5.00 of $10.00 (50%)")).toBeTruthy();
    expect((screen.getByRole("meter", { name: "50% of the cap" }) as HTMLMeterElement).value).toBe(
      0.5,
    );
    expect(screen.getByText(/Per PR: 5 runs a day\./)).toBeTruthy();
    cleanup();
    renderPage(
      <Usage
        days={30}
        providers={[]}
        cooldowns={[]}
        spend={{ month: "2026-12", caps: {}, repos: [] }}
      />,
    );
    expect(screen.queryByText(/The whole deployment/)).toBeNull();
    expect(screen.queryByRole("meter")).toBeNull();
    expect(screen.getByText(/No per-PR cap\./)).toBeTruthy();
  });

  it("fills a repository's meter at its cap, and past it", () => {
    renderPage(
      <Usage
        days={30}
        providers={[]}
        cooldowns={[]}
        spend={{
          month: "2026-12",
          caps: { perRepoMonthlyUsd: 10 },
          repos: [{ repo: "acme/api", usd: 15 }],
        }}
      />,
    );
    expect(screen.getByText("$15.00 of $10.00 (150%)")).toBeTruthy();
    expect((screen.getByRole("meter", { name: "150% of the cap" }) as HTMLMeterElement).value).toBe(
      1,
    );
  });

  it("shows the whole deployment's spend without a meter when there's no monthly cap", () => {
    renderPage(
      <Usage
        days={30}
        providers={[]}
        cooldowns={[]}
        spend={{
          month: "2026-12",
          caps: {},
          deploymentUsd: 25,
          repos: [],
          spendWarnings: [{ key: "budgets.monthlyUsd", message: "None is set." }],
        }}
      />,
    );
    expect(screen.getByRole("note").textContent).toBe("None is set.");
    const card = screen.getByText("The whole deployment").closest(".card") as HTMLElement;
    expect(within(card).getByText("$25.00")).toBeTruthy();
    expect(within(card).getByText("No monthly cap.")).toBeTruthy();
    expect(within(card).queryByRole("meter")).toBeNull();
  });

  it("shows a repository's cap of 0 as used up", () => {
    renderPage(
      <Usage
        days={30}
        providers={[]}
        cooldowns={[]}
        spend={{
          month: "2026-12",
          caps: { perRepoMonthlyUsd: 0 },
          repos: [{ repo: "acme/api", usd: 5 }],
        }}
      />,
    );
    expect(screen.getByText("$5.00 of $0.0000 (100%)")).toBeTruthy();
    expect((screen.getByRole("meter", { name: "100% of the cap" }) as HTMLMeterElement).value).toBe(
      1,
    );
  });

  it("doesn't say every provider is available when no cooldown is recorded", () => {
    renderPage(
      <Usage
        days={30}
        providers={[]}
        cooldowns={[]}
        spend={{ month: "2026-12", caps: {}, repos: [] }}
      />,
    );
    expect(screen.getByRole("heading", { name: "Recorded cooldowns" })).toBeTruthy();
    expect(screen.getByText("No cooldown is recorded.")).toBeTruthy();
    expect(screen.getByText(/its limits count under Limit hits above/)).toBeTruthy();
    expect(screen.queryByText(/provider is available/)).toBeNull();
  });

  it("marks limit hits and says why a provider sits out", () => {
    renderPage(
      <Usage
        days={30}
        providers={[
          {
            providerId: "claude",
            batches: 4,
            inputTokens: 1000,
            outputTokens: 200,
            costUsd: 1.5,
            limitHits: 2,
            fallbacks: 1,
          },
        ]}
        cooldowns={[{ providerId: "claude", until: "2026-12-01T10:00:00Z", reason: "rate_limit" }]}
        spend={{ month: "2026-12", caps: {}, repos: [] }}
      />,
    );
    expect(screen.getByText("2").className).toBe("badge badge--warning");
    expect(screen.getByText("rate_limit").className).toBe("badge badge--warning");
  });

  it("marks a flagged category and a protected one", () => {
    renderPage(
      <Acceptance
        report={{
          generatedAt: "2026-12-01T00:00:00Z",
          windowDays: 30,
          threshold: 0.5,
          minSamples: 5,
          categories: [
            {
              category: "security",
              protected: true,
              findings: 10,
              fixed: 2,
              declined: 6,
              disputed: 0,
              thumbsUp: 1,
              thumbsDown: 3,
              accepted: 2,
              rejected: 6,
              acceptance: 0.25,
              flagged: true,
            },
          ],
          declined: [],
        }}
      />,
    );
    const row = screen.getByText("security").closest("tr") as HTMLElement;
    expect(within(row).getByText("Protected").className).toBe("badge badge--neutral");
    expect(within(row).getByText("Flagged").className).toBe("badge badge--warning");
    expect(within(row).getByText("25%")).toBeTruthy();
  });

  it("says when there's no feedback report yet", () => {
    renderPage(<Acceptance report={null} />);
    expect(screen.getByText("No feedback report yet")).toBeTruthy();
    expect(screen.getByText("The reconciler writes one each day.")).toBeTruthy();
  });

  it("renders Cloud allowance, burst headroom, live review queue, and organization copy in Cloud mode (NIC-1566, NIC-1067)", () => {
    renderPage(
      <Usage
        days={30}
        providers={[]}
        cooldowns={[]}
        multiTenant={true}
        spend={{
          month: "2026-12",
          caps: { monthlyUsd: 300, overageCapUsd: 100 },
          deploymentUsd: 45,
          repos: [{ repo: "acme/api", usd: 45 }],
        }}
        cloud={{
          plan: "pro",
          allowance: {
            billingPeriod: "2026-12",
            monthlyUnitsLimit: 500,
            monthlyUnitsUsed: 120,
            monthlyUnitsReserved: 10,
            monthlyUnitsRemaining: 370,
            resetsAt: "2027-01-01T00:00:00Z",
          },
          burst: {
            capacity: 100,
            usedToday: 25,
            reserved: 10,
            remaining: 75,
            isWorkingDay: true,
            resetsAt: "2026-12-15T00:00:00Z",
          },
          overage: {
            enabled: true,
            unitPriceUsd: 0.25,
            capUsd: 100,
            unitsCap: 400,
            unitsUsed: 50,
            unitsReserved: 0,
            unitsRemaining: 350,
            usdUsed: 12.5,
          },
          concurrency: { active: 2, limit: 4 },
          queue: [
            {
              id: "q1",
              repo: "acme/api",
              prNumber: 77,
              headSha: "a".repeat(40),
              lane: 1,
              laneLabel: "Human command",
              position: 1,
              estimatedWaitSeconds: 45,
              estimatedStartAt: "2026-12-14T15:00:45Z",
              status: "queued",
              actor: "alice",
              enqueuedAt: "2026-12-14T15:00:00Z",
            },
          ],
          activeContributors: { billingPeriod: "2026-12", count: 8 },
        }}
      />,
    );
    expect(screen.getByText("Your organization")).toBeTruthy();
    expect(screen.queryByText("The whole deployment")).toBeNull();
    expect(screen.getByText("370 left")).toBeTruthy();
    expect(screen.getByText("75 left")).toBeTruthy();
    expect(screen.getByText("2 / 4")).toBeTruthy();
    expect(screen.getByText("8")).toBeTruthy();
    expect(screen.getByText("$12.50")).toBeTruthy();
    expect(screen.getByText(/50 of 400 units/)).toBeTruthy();
    expect(screen.getByRole("link", { name: "acme/api#77" })).toBeTruthy();
    expect(screen.getByText("Human command")).toBeTruthy();
    expect(screen.getByText("#1")).toBeTruthy();
    expect(screen.getByText(/overage cap \$100\.00/)).toBeTruthy();

    cleanup();
    renderPage(
      <Acceptance
        multiTenant={true}
        report={{
          generatedAt: "2026-12-14T00:00:00Z",
          windowDays: 30,
          threshold: 0.5,
          minSamples: 5,
          categories: [],
          declined: [],
        }}
      />,
    );
    expect(screen.getByText(/Across your organization's repositories/)).toBeTruthy();
  });
});
