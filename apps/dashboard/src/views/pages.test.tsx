// @vitest-environment jsdom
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
      "#/runs?repo=acme%2Fapi",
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
    expect(screen.getByText("The whole deployment: $25.00 of $100.00 (25%).")).toBeTruthy();
    expect(screen.getByText("$5.00 of $10.00 (50%)")).toBeTruthy();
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
    expect(screen.getByText(/No per-PR cap\./)).toBeTruthy();
  });

  it("says when there's no feedback report yet", () => {
    renderPage(<Acceptance report={null} />);
    expect(
      screen.getByText("No feedback report yet. The reconciler writes one each day."),
    ).toBeTruthy();
  });
});
