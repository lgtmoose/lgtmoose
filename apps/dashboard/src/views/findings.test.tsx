// @vitest-environment jsdom
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DECLINE_REASON_LIMIT } from "../format.js";
import { fakeControls, renderPage, stubApi } from "../testing.js";
import type { Finding } from "../types.js";
import { Findings } from "./findings.js";

const ID = "6f0c7c55-1d2b-4c1e-9a43-6b0f2d6f1a01";
const OTHER = "6f0c7c55-1d2b-4c1e-9a43-6b0f2d6f1a02";

function finding(overrides: Partial<Finding> = {}): Finding {
  return {
    id: ID,
    repo: "acme/api",
    number: 7,
    severity: "blocking",
    ruleCategory: "security",
    title: "Token logged",
    body: "The token is written to the log.",
    path: "src/auth.ts",
    line: 12,
    status: "open",
    source: "self",
    sourceLogin: undefined,
    canAnswer: true,
    recheckable: true,
    ...overrides,
  };
}

function onePr(findings: Finding[]) {
  return <Findings repo="acme/api" pr={7} login="ada" reply={{ findings, decision: null }} />;
}

/** A finding's row in the list of many PRs, or its card on one PR's page. */
function rowOf(title: string): HTMLElement {
  return screen.getByText(title).closest("tr, .card") as HTMLElement;
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("the findings page", () => {
  it("links each of LGTMoose's findings to its PR's page, only in the list of many PRs", () => {
    renderPage(
      <Findings
        repo={undefined}
        pr={undefined}
        login="ada"
        reply={{
          findings: [
            finding(),
            finding({ id: OTHER, title: "Style", source: "human", sourceLogin: "bob" }),
          ],
        }}
      />,
    );
    expect(screen.getByRole("heading").textContent).toBe("Open findings");
    const own = within(rowOf("Token logged"));
    expect(own.getByRole("link", { name: "Just this PR" }).getAttribute("href")).toBe(
      "/findings?repo=acme%2Fapi&pr=7",
    );
    expect(own.getByText("LGTMoose")).toBeTruthy();
    expect(own.getByText("src/auth.ts:12")).toBeTruthy();
    const theirs = within(rowOf("Style"));
    expect(theirs.queryByRole("link", { name: "Just this PR" })).toBeNull();
    expect(theirs.getByText("bob")).toBeTruthy();
    // No answers outside one PR's page.
    expect(screen.queryByRole("button", { name: "Fixed" })).toBeNull();
  });

  it("shows each severity as a badge with its tone", () => {
    renderPage(
      <Findings
        repo={undefined}
        pr={undefined}
        login="ada"
        reply={{
          findings: [
            finding(),
            finding({ id: OTHER, title: "Style", severity: "nit", source: "human" }),
          ],
        }}
      />,
    );
    expect(within(rowOf("Token logged")).getByText("Blocking").className).toBe(
      "badge badge--danger",
    );
    expect(within(rowOf("Style")).getByText("Nit").className).toBe("badge badge--neutral");
  });

  it("gives each finding on one PR its own card, with its PR, place and who raised it", () => {
    renderPage(onePr([finding({ status: "outdated" })]));
    const card = within(rowOf("Token logged"));
    expect(card.getByRole("heading", { name: "Token logged" })).toBeTruthy();
    expect(card.getByText("src/auth.ts:12 (changed since)")).toBeTruthy();
    expect(card.getByRole("link", { name: "acme/api#7" }).getAttribute("href")).toBe(
      "https://github.com/acme/api/pull/7",
    );
    expect(card.getByText(/Raised by LGTMoose/)).toBeTruthy();
  });

  it("says when there are no open findings", () => {
    renderPage(<Findings repo={undefined} pr={undefined} login="ada" reply={{ findings: [] }} />);
    expect(screen.getByText("No open findings.")).toBeTruthy();
    expect(screen.queryByRole("table")).toBeNull();
  });

  it("shows the decision, and offers Fixed only where a recheck can check it", () => {
    renderPage(onePr([finding(), finding({ id: OTHER, title: "File-level", recheckable: false })]));
    expect(screen.getByText("No review has decided anything yet.")).toBeTruthy();
    expect(within(rowOf("Token logged")).getByRole("button", { name: "Fixed" })).toBeTruthy();
    const fileLevel = within(rowOf("File-level"));
    expect(fileLevel.queryByRole("button", { name: "Fixed" })).toBeNull();
    expect(fileLevel.getByRole("button", { name: "Decline" })).toBeTruthy();
  });

  it("marks a finding fixed in its row only, and copies it as claimed", async () => {
    const sent = stubApi({ [`POST /api/findings/${ID}/ack`]: { body: { ok: true } } });
    const writeText = vi.fn((_text: string) => Promise.resolve());
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const controls = fakeControls();
    renderPage(onePr([finding(), finding({ id: OTHER, title: "Other" })]), controls);
    fireEvent.click(within(rowOf("Token logged")).getByRole("button", { name: "Fixed" }));
    expect(
      await screen.findByText("Fixed: waiting for recheck. The next review checks it again."),
    ).toBeTruthy();
    expect(sent).toEqual([
      { method: "POST", path: `/api/findings/${ID}/ack`, body: { outcome: "fixed" } },
    ]);
    // The other row and the page stay as they were.
    expect(within(rowOf("Other")).getByRole("button", { name: "Fixed" })).toBeTruthy();
    expect(controls.reloads).toBe(0);
    fireEvent.click(screen.getByRole("button", { name: "Copy for agent" }));
    expect(await screen.findByText("Copied.")).toBeTruthy();
    expect(writeText.mock.calls[0]?.[0]).toContain("Answered: fixed by ada");
  });

  it("says above the copied findings when the pull request is closed, only when it's known", async () => {
    const writeText = vi.fn((_text: string) => Promise.resolve());
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const copied: (string | undefined)[] = [];
    for (const state of [{ closed: true }, {}]) {
      const pullRequests = [{ repo: "acme/api", number: 7, ...state }];
      renderPage(
        <Findings
          repo="acme/api"
          pr={7}
          login="ada"
          reply={{ findings: [finding()], decision: null, pullRequests }}
        />,
      );
      fireEvent.click(screen.getByRole("button", { name: "Copy for agent" }));
      expect(await screen.findByText("Copied.")).toBeTruthy();
      copied.push(writeText.mock.lastCall?.[0]);
      cleanup();
    }
    const [closed, unknown] = copied;
    expect(unknown).toMatch(/^# LGTMoose findings on acme\/api#7\n/);
    expect(closed).toBe(
      `This pull request is merged or closed, so LGTMoose won't review it unless it's reopened.\n\n${unknown ?? ""}`,
    );
  });

  it("names the organization in ack commands, only with several tenants (NIC-2509)", async () => {
    const writeText = vi.fn((_text: string) => Promise.resolve());
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const blocker = { reason: "not_rechecked", detail: "old_side" } as const;
    for (const multiTenant of [true, false]) {
      renderPage(
        <Findings
          repo="acme/api"
          pr={7}
          login="ada"
          multiTenant={multiTenant}
          reply={{ findings: [finding({ blocker })], decision: null }}
        />,
      );
      const org = multiTenant ? " --org acme" : "";
      const card = rowOf("Token logged").textContent;
      expect(card).toContain(`\`lgtmoose findings ack <id> fixed${org}\``);
      fireEvent.click(screen.getByRole("button", { name: "Copy for agent" }));
      expect(await screen.findByText("Copied.")).toBeTruthy();
      const copied = writeText.mock.lastCall?.[0];
      expect(copied).toContain(`findings ack <id> fixed${org}\`. The next review`);
      expect(copied).toContain(`declined --reason "<why>"${org}\``);
      cleanup();
    }
  });

  it("asks for a reason to decline, checks it, and leaves a declined finding out of the copy", async () => {
    const sent = stubApi({ [`POST /api/findings/${ID}/ack`]: { body: { ok: true } } });
    const writeText = vi.fn((_text: string) => Promise.resolve());
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    renderPage(onePr([finding()]));
    const row = within(rowOf("Token logged"));
    const reason = row.getByRole("textbox", { name: "Why this isn't a problem", hidden: true });
    expect(reason.closest(".decline")?.hasAttribute("hidden")).toBe(true);
    fireEvent.click(row.getByRole("button", { name: "Decline" }));
    expect(reason.closest(".decline")?.hasAttribute("hidden")).toBe(false);
    expect(document.activeElement).toBe(reason);
    fireEvent.click(row.getByRole("button", { name: "Send decline" }));
    expect(row.getByRole("status").textContent).not.toBe("");
    expect(sent).toEqual([]);
    fireEvent.change(reason, { target: { value: "x".repeat(DECLINE_REASON_LIMIT + 1) } });
    expect(
      row.getByText(`${DECLINE_REASON_LIMIT + 1} / ${DECLINE_REASON_LIMIT}: too long`),
    ).toBeTruthy();
    fireEvent.change(reason, { target: { value: "  A test fixture.  " } });
    expect(row.getByText(`15 / ${DECLINE_REASON_LIMIT}`)).toBeTruthy();
    fireEvent.click(row.getByRole("button", { name: "Send decline" }));
    expect(await screen.findByText("Declined: it no longer counts.")).toBeTruthy();
    expect(sent[0]?.body).toEqual({ outcome: "declined", reason: "A test fixture." });
    fireEvent.click(screen.getByRole("button", { name: "Copy for agent" }));
    await waitFor(() => expect(writeText).toHaveBeenCalled());
    expect(writeText.mock.calls[0]?.[0]).not.toContain("Token logged");
  });

  it("says why an answer wasn't taken, and gives the controls back", async () => {
    stubApi({ [`POST /api/findings/${ID}/ack`]: { status: 403, body: { error: "forbidden" } } });
    renderPage(onePr([finding()]));
    const fixed = within(rowOf("Token logged")).getByRole("button", { name: "Fixed" });
    fireEvent.click(fixed);
    await waitFor(() =>
      expect(within(rowOf("Token logged")).getByRole("status").textContent).not.toBe(""),
    );
    expect((fixed as HTMLButtonElement).disabled).toBe(false);
  });

  it("shows the text to copy by hand where the clipboard can't be used", async () => {
    vi.stubGlobal("navigator", {});
    renderPage(onePr([finding()]));
    fireEvent.click(screen.getByRole("button", { name: "Copy for agent" }));
    const area = await screen.findByRole("textbox", { name: "" });
    expect((area as HTMLTextAreaElement).value).toContain("Token logged");
    expect(document.activeElement).toBe(area);
    expect(screen.getByText("Select all and copy:")).toBeTruthy();
  });

  it("loads the page again when the API says signed out", async () => {
    stubApi({ [`POST /api/findings/${ID}/ack`]: { status: 401 } });
    const controls = fakeControls();
    renderPage(onePr([finding()]), controls);
    fireEvent.click(screen.getByRole("button", { name: "Fixed" }));
    await waitFor(() => expect(controls.reloads).toBe(1));
  });
});
