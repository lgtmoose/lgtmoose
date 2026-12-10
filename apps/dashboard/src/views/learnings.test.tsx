// @vitest-environment jsdom
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fakeControls, learning, renderPage, stubApi } from "../testing.js";
import { Learnings } from "./learnings.js";

const NO_ACTIVITY = { days: 30, learned: [], notFollowed: [] };

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("the learnings page", () => {
  it("shows the status tabs, with the current one not a link", () => {
    renderPage(<Learnings status="active" learnings={[]} activity={NO_ACTIVITY} />);
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Active learnings");
    const tabs = screen.getByRole("navigation", { name: "Learning status" });
    expect([...tabs.children].map((tab) => tab.textContent)).toEqual([
      "pending",
      "active",
      "retired",
    ]);
    expect(within(tabs).getByText("active").getAttribute("aria-current")).toBe("page");
    expect(
      within(tabs)
        .getAllByRole("link")
        .map((link) => link.getAttribute("href")),
    ).toEqual(["#/learnings", "#/learnings?status=retired"]);
  });

  it("approves a pending learning, then loads the page again", async () => {
    const sent = stubApi({ "POST /api/learnings/l1/approve": { body: {} } });
    const controls = fakeControls();
    renderPage(
      <Learnings status="pending" learnings={[learning()]} activity={NO_ACTIVITY} />,
      controls,
    );
    fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    await waitFor(() => expect(controls.reloads).toBe(1));
    expect(sent[0]).toMatchObject({ method: "POST", path: "/api/learnings/l1/approve" });
  });

  it("says why a learning wasn't changed, and gives the button back", async () => {
    stubApi({ "POST /api/learnings/l1/reject": { status: 403, body: {} } });
    const controls = fakeControls();
    renderPage(
      <Learnings status="active" learnings={[learning()]} activity={NO_ACTIVITY} />,
      controls,
    );
    // Active: reject only.
    expect(screen.queryByRole("button", { name: "Approve" })).toBeNull();
    const reject = screen.getByRole("button", { name: "Reject" }) as HTMLButtonElement;
    fireEvent.click(reject);
    expect(reject.disabled).toBe(true);
    await waitFor(() => expect(screen.getByRole("status").textContent).not.toBe(""));
    expect(reject.disabled).toBe(false);
    expect(controls.reloads).toBe(0);
  });

  it("shows when a retired learning was retired, and no buttons", () => {
    renderPage(
      <Learnings
        status="retired"
        learnings={[learning({ status: "retired", retiredAt: "2026-11-02T00:00:00Z" })]}
        activity={NO_ACTIVITY}
      />,
    );
    expect(screen.getByRole("columnheader", { name: "Retired" })).toBeTruthy();
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("lists what was learned lately and learnings not followed", () => {
    renderPage(
      <Learnings
        status="pending"
        learnings={[]}
        activity={{
          days: 14,
          learned: [learning({ text: "Learned text" })],
          notFollowed: [{ ...learning({ text: "Ignored text" }), notFollowed: 4 }],
        }}
      />,
    );
    expect(screen.getByRole("heading", { name: "Learned in the last 14 days" })).toBeTruthy();
    expect(screen.getByText("Learned text").tagName).toBe("PRE");
    expect(
      within(screen.getByText("Ignored text").closest("tr") as HTMLElement).getByText("4"),
    ).toBeTruthy();
  });
});
