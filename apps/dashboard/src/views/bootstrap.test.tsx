// @vitest-environment jsdom
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fakeControls, learning, renderPage, stubApi } from "../testing.js";
import type { Bootstrap, BootstrapItem } from "../types.js";
import { BootstrapPage, type BootstrapData } from "./bootstrap.js";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const BOOTSTRAP: Bootstrap = {
  id: "b1",
  repo: "acme/api",
  status: "done",
  requestedBy: "ada",
  prsRead: 20,
  commentsRead: 80,
  proposed: 1,
  costUsd: 1.5,
  capped: true,
  error: undefined,
  createdAt: "2026-11-01T00:00:00Z",
  finishedAt: undefined,
};

const ITEM: BootstrapItem = {
  bootstrapId: "b1",
  learning: learning({ id: "l2", text: "Proposed text" }),
  sources: [{ pr: 3, commentId: 99, path: "src/a.ts" }, { file: "CONTRIBUTING.md" }],
};

function bootstrapData(overrides: Partial<BootstrapData> = {}): BootstrapData {
  return {
    enabled: true,
    bootstraps: [BOOTSTRAP],
    items: [ITEM],
    writeRepos: ["acme/api"],
    ...overrides,
  };
}

describe("the learn from history page", () => {
  it("says it isn't available where bootstraps are off", () => {
    renderPage(<BootstrapPage data={bootstrapData({ enabled: false })} />);
    expect(screen.getByText("Not available in this deployment.")).toBeTruthy();
  });

  it("shows the deployment's refusal, or that starting one needs write access", () => {
    renderPage(<BootstrapPage data={bootstrapData({ refusal: "Only personal providers." })} />);
    expect(screen.getByText("Only personal providers.")).toBeTruthy();
    cleanup();
    renderPage(<BootstrapPage data={bootstrapData({ writeRepos: [] })} />);
    expect(screen.getByText("You need write access to a repository to start one.")).toBeTruthy();
  });

  it("lists bootstraps and what each proposed, with where each came from", () => {
    renderPage(<BootstrapPage data={bootstrapData()} />);
    const status = screen.getByText("done").closest("td") as HTMLElement;
    expect(within(status).getByText("done").className).toBe("badge badge--accent");
    expect(within(status).getByText("cost cap reached")).toBeTruthy();
    expect(screen.getByText("acme/api: 1 proposed")).toBeTruthy();
    const from = screen.getByText("CONTRIBUTING.md").closest("span") as HTMLElement;
    expect(from.textContent).toBe("#3, CONTRIBUTING.md");
    expect(within(from).getByRole("link").getAttribute("href")).toBe(
      "https://github.com/acme/api/pull/3#discussion_r99",
    );
  });

  it("shows a failed bootstrap's error beside its status", () => {
    renderPage(
      <BootstrapPage
        data={bootstrapData({
          bootstraps: [{ ...BOOTSTRAP, status: "failed", capped: false, error: "No access." }],
          items: [],
        })}
      />,
    );
    const status = screen.getByText("failed").closest("td") as HTMLElement;
    expect(status.textContent).toBe("failedNo access.");
    expect(within(status).getByText("failed").className).toBe("badge badge--warning");
    expect(screen.getByText("Nothing waiting")).toBeTruthy();
  });

  it("starts one, and says when one is already waiting", async () => {
    const sent = stubApi({
      "POST /api/bootstraps?repo=acme%2Fapi": { status: 202, body: {} },
      "POST /api/bootstraps?repo=acme%2Fapi&resume=1": { status: 409, body: {} },
    });
    const controls = fakeControls();
    renderPage(<BootstrapPage data={bootstrapData()} />, controls);
    fireEvent.click(screen.getByRole("button", { name: "Learn from history" }));
    await waitFor(() => expect(controls.reloads).toBe(1));
    fireEvent.click(screen.getByRole("button", { name: "Read older PRs" }));
    expect(
      await screen.findByText("One is already waiting or running for this repository."),
    ).toBeTruthy();
    expect(sent.map((request) => request.path)).toEqual([
      "/api/bootstraps?repo=acme%2Fapi",
      "/api/bootstraps?repo=acme%2Fapi&resume=1",
    ]);
  });

  it("approves all of a bootstrap's proposals at once", async () => {
    const sent = stubApi({ "POST /api/bootstraps/b1/approve": { body: {} } });
    const controls = fakeControls();
    renderPage(<BootstrapPage data={bootstrapData()} />, controls);
    fireEvent.click(screen.getByRole("button", { name: "Approve all" }));
    await waitFor(() => expect(controls.reloads).toBe(1));
    expect(sent[0]?.path).toBe("/api/bootstraps/b1/approve");
  });
});
