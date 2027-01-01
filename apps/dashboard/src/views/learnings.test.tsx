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
    ).toEqual(["/learnings", "/learnings?status=retired"]);
  });

  const IDS = ["l1", "l2", "l3"];
  /** Three to decide, newest first. */
  const three = IDS.map((id, index) =>
    learning({ id, text: `Text ${id}`, createdAt: `2026-11-0${9 - index}T00:00:00Z` }),
  );
  const row = (id: string) => screen.getByText(`Text ${id}`).closest("tr") as HTMLElement;
  const button = (id: string, name: string) =>
    within(row(id)).getByRole("button", { name }) as HTMLButtonElement;
  const says = (id: string) => within(row(id)).getByRole("status").textContent;
  /** The text of each row shown, in order. */
  const shown = () => [...document.querySelectorAll(".list pre")].map((text) => text.textContent);
  /** As a key does in a browser; a pointer's click has a count. */
  const press = (id: string, name: string, detail = 0) => {
    button(id, name).focus();
    fireEvent.click(button(id, name), { detail });
    // Held until the answer, and a browser takes the focus off a disabled button.
    button(id, name).blur();
  };
  const done = (id: string, status: "active" | "retired", outcome = "done") => ({
    body: { outcome, learning: learning({ id, status }) },
  });
  const counted = () => document.querySelector(".list-count")?.firstChild?.textContent;

  it("decides learnings where they are, and goes on to the next", async () => {
    const sent = stubApi({
      "POST /api/learnings/l2/approve": done("l2", "active"),
      "POST /api/learnings/l3/reject": done("l3", "retired"),
      "POST /api/learnings/l1/approve": done("l1", "active"),
    });
    const controls = fakeControls();
    renderPage(<Learnings status="pending" learnings={three} activity={NO_ACTIVITY} />, controls);
    const focused = () => document.activeElement?.textContent;
    press("l2", "Approve");
    // Nothing is said before the API has answered.
    expect(says("l2")).toBe("");
    expect([button("l2", "Approve").disabled, button("l2", "Reject").disabled]).toEqual([
      true,
      true,
    ]);
    await waitFor(() => expect(says("l2")).toBe("Approved"));
    expect(within(row("l2")).queryByRole("button")).toBeNull();
    expect(focused()).toBe("Text l3");
    expect(counted()).toBe("3 learnings · 1 decided");
    press("l3", "Reject");
    await waitFor(() => expect(says("l3")).toBe("Rejected"));
    // The first again, the one left.
    expect(focused()).toBe("Text l1");
    press("l1", "Approve");
    await waitFor(() => expect(says("l1")).toBe("Approved"));
    expect(focused()).toBe("Text l1");
    expect(shown()).toEqual(IDS.map((id) => `Text ${id}`));
    expect(controls.reloads).toBe(0);
    expect(sent.map(({ method, path }) => `${method} ${path}`)).toEqual([
      "POST /api/learnings/l2/approve",
      "POST /api/learnings/l3/reject",
      "POST /api/learnings/l1/approve",
    ]);
  });

  it("scrolls only for a key, and only when the person hasn't scrolled on", async () => {
    stubApi({
      "POST /api/learnings/l1/approve": done("l1", "active"),
      "POST /api/learnings/l2/approve": { status: 403, body: { error: "needs write" } },
      "POST /api/learnings/l3/approve": done("l3", "active"),
    });
    const focus = vi.spyOn(HTMLElement.prototype, "focus");
    /** What was focused once `id` was answered, and whether it could scroll. */
    const after = async (id: string, detail: number, meanwhile = () => {}) => {
      cleanup();
      vi.stubGlobal("scrollY", 0);
      renderPage(<Learnings status="pending" learnings={three} activity={NO_ACTIVITY} />);
      press(id, "Approve", detail);
      focus.mockClear();
      meanwhile();
      await waitFor(() => expect(says(id)).not.toBe(""));
      const moved = focus.mock.contexts.map((element, index) => [
        (element as HTMLElement).textContent,
        focus.mock.calls[index]?.[0]?.preventScroll,
      ]);
      return moved;
    };
    const scrolled = () => vi.stubGlobal("scrollY", 900);
    expect(await after("l1", 0)).toEqual([["Text l2", false]]);
    expect(await after("l2", 0)).toEqual([["Approve", false]]);
    // The last one, whose next is the first.
    expect(await after("l3", 1)).toEqual([["Text l3", true]]);
    expect(await after("l2", 1)).toEqual([["Approve", true]]);
    expect(await after("l1", 0, scrolled)).toEqual([["Text l1", true]]);
    expect(await after("l1", 1, scrolled)).toEqual([["Text l1", true]]);
    // Moved on to something else meanwhile.
    expect(await after("l1", 0, () => button("l3", "Reject").focus())).toEqual([
      ["Reject", undefined],
    ]);
    expect(document.activeElement).toBe(button("l3", "Reject"));
  });

  it("says what a learning is when someone else decided it first", async () => {
    stubApi({
      "POST /api/learnings/l1/approve": done("l1", "retired", "unchanged"),
      // Deleted before the API looked again.
      "POST /api/learnings/l2/approve": { body: { outcome: "unchanged" } },
    });
    renderPage(<Learnings status="pending" learnings={three} activity={NO_ACTIVITY} />);
    press("l1", "Approve");
    await waitFor(() => expect(says("l1")).toBe("Already retired"));
    press("l2", "Approve");
    await waitFor(() =>
      expect(says("l2")).toBe("That learning isn't there any more, or isn't yours to see."),
    );
    expect(counted()).toBe("3 learnings · 1 decided");
  });

  it("says why a learning wasn't changed on its row, and gives the buttons back", async () => {
    stubApi({
      "POST /api/learnings/l1/reject": { status: 403, body: { error: "needs write (has read)" } },
    });
    const controls = fakeControls();
    renderPage(<Learnings status="active" learnings={three} activity={NO_ACTIVITY} />, controls);
    // Active: reject only.
    expect(screen.queryByRole("button", { name: "Approve" })).toBeNull();
    press("l1", "Reject");
    expect(button("l1", "Reject").disabled).toBe(true);
    await waitFor(() => expect(says("l1")).toBe("needs write (has read)"));
    expect(button("l1", "Reject").disabled).toBe(false);
    expect(document.activeElement).toBe(button("l1", "Reject"));
    expect(says("l2")).toBe("");
    expect(counted()).toBe("3 learnings");
    expect(controls.reloads).toBe(0);
  });

  it("shows the sign-in when the session has ended", async () => {
    stubApi({ "POST /api/learnings/l1/approve": { status: 401 } });
    const controls = fakeControls();
    renderPage(<Learnings status="pending" learnings={three} activity={NO_ACTIVITY} />, controls);
    press("l1", "Approve");
    await waitFor(() => expect(controls.reloads).toBe(1));
    expect(says("l1")).toBe("");
  });

  it("says that a change whose answer was lost may have been made", async () => {
    vi.stubGlobal("fetch", () => Promise.reject(new TypeError("Failed to fetch")));
    renderPage(<Learnings status="pending" learnings={three} activity={NO_ACTIVITY} />);
    press("l1", "Approve");
    await waitFor(() => expect(says("l1")).toContain("may or may not have been made"));
    expect(button("l1", "Approve").disabled).toBe(false);
  });

  it("gives the lists of lately what was decided since", async () => {
    stubApi({ "POST /api/learnings/l1/reject": done("l1", "retired") });
    const active = learning({ status: "active" });
    renderPage(
      <Learnings
        status="active"
        learnings={[active]}
        activity={{ days: 7, learned: [active], notFollowed: [{ ...active, notFollowed: 4 }] }}
      />,
    );
    const lately = () => screen.getByRole("heading", { name: /^Learned/ }).closest("section")!;
    expect(within(lately()).getByText("active")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Reject" }));
    await screen.findByText("Rejected");
    expect(within(lately()).getByText("retired")).toBeTruthy();
    expect(screen.getByText("None")).toBeTruthy();
  });

  it("filters, searches and sorts from the address, and says when older ones are left out", () => {
    window.history.replaceState(null, "", "/learnings?status=active&repo=acme%2Fweb");
    const learnings = [
      learning({ id: "a", text: "A", hits: 1, createdAt: "2026-11-01T00:00:00Z" }),
      learning({ id: "b", text: "B", repo: "acme/web", createdAt: "2026-11-02T00:00:00Z" }),
      learning({
        id: "c",
        text: "C",
        repo: undefined,
        scope: "org",
        kind: "context",
        author: "cy",
        hits: 9,
        createdAt: "2026-11-03T00:00:00Z",
      }),
    ];
    const show = (rows: typeof learnings) => {
      cleanup();
      renderPage(<Learnings status="active" learnings={rows} activity={NO_ACTIVITY} />);
    };
    show(learnings);
    expect(shown()).toEqual(["B"]);
    fireEvent.click(screen.getByRole("button", { name: "Clear filters" }));
    expect(shown()).toEqual(["C", "B", "A"]);
    expect(window.location.search).toBe("?status=active");
    fireEvent.click(screen.getByRole("button", { name: "Used" }));
    fireEvent.click(screen.getByRole("button", { name: "Used" }));
    expect(shown()).toEqual(["A", "B", "C"]);
    fireEvent.change(screen.getByRole("searchbox", { name: "Search learnings" }), {
      target: { value: "cy" },
    });
    expect(shown()).toEqual(["C"]);
    // An organization's own ones, by its name.
    window.history.replaceState(null, "", "/learnings?status=active&repo=acme&kind=context");
    show(learnings);
    expect(shown()).toEqual(["C"]);
    expect(screen.getByRole("combobox", { name: "Repository" }).textContent).toContain(
      "acme (organization)",
    );
    expect(screen.queryByRole("note")).toBeNull();
    window.history.replaceState(null, "", "/");
    show(Array.from({ length: 200 }, (_, index) => learning({ id: `n${index}` })));
    expect(screen.getByRole("note").textContent).toContain("This list stops at the newest 200");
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
    expect(screen.queryByRole("button", { name: /Approve|Reject/ })).toBeNull();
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
