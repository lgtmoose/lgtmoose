import { describe, expect, it } from "vitest";

import type { PendingAction } from "../contracts/index.js";
import {
  APPROVE_ACTION_ID,
  approvalCard,
  decidedCard,
  DENY_ACTION_ID,
  resultCard,
  UNDO_ACTION_ID,
} from "./card.js";

const action: PendingAction = {
  id: "0b0c8d5e-6f0a-4c1b-9d2e-3f4a5b6c7d8e",
  runId: "run-1",
  principal: { personId: "p-ana", chat: { platform: "slack", workspaceId: "T1", userId: "U0ANA" } },
  tool: "linear__save_issue",
  args: { title: "Fix login" },
  summary: {
    title: "Run linear__save_issue <!channel> *bold* <https://evil.example|click>",
    rows: [
      { label: "Title", before: "Old", after: "New" },
      { label: "Team", after: "ENG" },
    ],
    consequences: ["Sends title: <@U0BOB>"],
    destructive: false,
  },
  revision: 3,
  approvers: ["p-ana"],
  state: "pending",
  createdAt: "2030-01-02T03:00:00.000Z",
  expiresAt: "2030-01-02T04:00:00.000Z",
};

/** Every text object in the blocks, wherever it is. */
function texts(value: unknown): { type: string; text: string }[] {
  if (Array.isArray(value)) return value.flatMap(texts);
  if (typeof value !== "object" || value === null) return [];
  const object = value as Record<string, unknown>;
  const own =
    typeof object.type === "string" && typeof object.text === "string"
      ? [{ type: object.type, text: object.text }]
      : [];
  return [...own, ...Object.values(object).flatMap(texts)];
}

describe("the approval card (NIC-1891)", () => {
  it("draws every string as plain text, so no mention or link in the summary is live", () => {
    const card = approvalCard(action);
    const all = texts(card.blocks);
    expect(all.length).toBeGreaterThan(0);
    expect(all.every((text) => text.type === "plain_text")).toBe(true);
    expect(JSON.stringify(card.blocks)).not.toContain("mrkdwn");
    expect(all.map((text) => text.text).join("\n")).toContain("<!channel>");
    for (const message of [card, decidedCard(action, "approved")]) {
      expect(message.text).not.toMatch(/[<>&]/);
      // The title's own words. The text names the tool itself (NIC-2432).
      expect(message.text).not.toMatch(/Run|bold|evil/);
    }
  });

  it("shows Now and After for each row, and the consequences", () => {
    const shown = texts(approvalCard(action).blocks)
      .map((text) => text.text)
      .join("\n");
    expect(shown).toContain("Title\nNow: Old\nAfter: New");
    expect(shown).toContain("Team\nNow: (new)\nAfter: ENG");
    expect(shown).toContain("• Sends title: <@U0BOB>");
  });

  it("lists every argument, over more sections when one can't hold them (NIC-2177)", () => {
    const consequences = Array.from({ length: 9 }, (_, i) => `Sends a${i}: ${"x".repeat(900)}`);
    const { blocks } = approvalCard({ ...action, summary: { ...action.summary, consequences } });
    const all = texts(blocks).map((text) => text.text);
    expect(all.every((text) => text.length <= 3000)).toBe(true);
    const sections = blocks.filter((block) => block.type === "section");
    expect(sections.every((block) => block.expand === true)).toBe(true);
    expect(all.join("\n")).toContain(consequences.map((line) => `• ${line}`).join("\n"));
  });

  it("shows one long argument whole, marking where it goes on (NIC-2259)", () => {
    const value = Array.from({ length: 1000 }, (_, i) => `😀word${i}`).join("");
    const consequences = [`Sends body: ${value}`, "Sends team: ENG"];
    const { blocks } = approvalCard({ ...action, summary: { ...action.summary, consequences } });
    const all = texts(blocks).map((text) => text.text);
    expect(all.every((text) => text.length <= 3000)).toBe(true);
    const parts = all.filter((text) => /^(• Sends|\(continued\) )/.test(text));
    expect(parts.length).toBeGreaterThan(2);
    expect(parts.slice(1).every((text) => text.startsWith("(continued) "))).toBe(true);
    expect(parts.map((text) => text.replace(/^\(continued\) /, "")).join("")).toBe(
      `• Sends body: ${value}\n• Sends team: ENG`,
    );
  });

  it("puts only the action's id and revision on its buttons", () => {
    const actions = approvalCard(action).blocks.find((block) => block.type === "actions") as {
      elements: { action_id: string; value: string; style?: string }[];
    };
    expect(actions.elements.map((button) => button.action_id)).toEqual([
      APPROVE_ACTION_ID,
      DENY_ACTION_ID,
    ]);
    expect(actions.elements.map((button) => button.value)).toEqual([
      `${action.id}:3`,
      `${action.id}:3`,
    ]);
    expect(actions.elements[0]?.style).toBe("primary");
  });

  it("styles a destructive change as a danger", () => {
    const card = approvalCard({ ...action, summary: { ...action.summary, destructive: true } });
    expect(JSON.stringify(card.blocks)).toContain('"style":"danger"');
    expect(texts(card.blocks)[0]?.text).toMatch(/^Destructive change: /);
  });

  it("drops the buttons once decided, and says an expired card expired", () => {
    const card = decidedCard(action, "expired");
    expect(card.blocks.some((block) => block.type === "actions")).toBe(false);
    expect(card.text).toContain("Expired: no one approved it in time.");
  });

  it("names the tool in the text a follow-up reads, and never says an approved write hasn't run (NIC-2432)", () => {
    const text = (tool: string) => decidedCard({ ...action, tool }, "approved").text;
    expect(text("linear__save_issue")).toBe(
      "A change you asked for (`linear__save_issue`): Approved. How it went comes as a new message in this DM, outside this card's thread.",
    );
    expect(text("a`<!channel>*b*")).toContain("(`achannelb`)");
    expect(approvalCard(action).text).toContain(
      `(\`linear__save_issue\`) waits for your approval until ${action.expiresAt}.`,
    );
  });

  it("says a run ran, or failed and why in fixed wording (NIC-1899)", () => {
    const last = (card: ReturnType<typeof decidedCard>) =>
      JSON.stringify(card.blocks[card.blocks.length - 1]);
    expect(last(decidedCard(action, "done"))).toContain("Approved, and it ran.");
    const failed = decidedCard(action, "failed", "source-failed");
    // The notification and a question asked under the card read only this (NIC-2506).
    expect(failed.text).toBe(
      "A change you asked for (`linear__save_issue`): Approved, but it failed when it ran. The source answered with an error, or didn't answer in time. If it didn't answer, the change may have been made: check before you ask again.",
    );
    expect(last(failed)).toContain("The source answered with an error, or didn't answer in time.");
    expect(last(decidedCard(action, "failed", "interrupted"))).toContain("It won't run again");
    // A newer version's code, read during a deploy or after going back (NIC-2712).
    const unknown = last(decidedCard(action, "failed", "new-reason" as never));
    expect(unknown).toContain("it failed when it ran. I can't tell why");
    // A failure code only shows on a failed card.
    expect(last(decidedCard(action, "done", "paused"))).not.toContain("paused");
  });

  it("cuts a long summary to what Slack takes in a section", () => {
    const long = approvalCard({
      ...action,
      summary: { ...action.summary, title: "x".repeat(5000) },
    });
    expect(texts(long.blocks).every((text) => text.text.length <= 3000)).toBe(true);
  });
});

describe("a done write's card (NIC-1912)", () => {
  it("is the done card with no buttons when it can't be undone", () => {
    expect(resultCard(action, { state: "done" })).toEqual(decidedCard(action, "done"));
  });

  it("says when it is sent again, so it isn't taken for a second change (NIC-2624)", () => {
    const card = resultCard(action, { state: "done" }, undefined, true);
    expect(card.text).toContain(
      "Approved, and it ran. This is about a change you already approved",
    );
    expect(JSON.stringify(card.blocks)).toContain("may not have reached you");
  });

  it("adds until when it may be undone and an Undo button carrying only the write's id", () => {
    const card = resultCard(
      action,
      { state: "done" },
      { writeId: action.id, until: new Date("2030-01-02T04:10:00.000Z") },
    );
    // A question asked under it reads only this (NIC-2638).
    expect(card.text).toBe(
      `${decidedCard(action, "done").text} You can undo it until 2030-01-02T04:10:00.000Z, with this message's Undo button.`,
    );
    expect(card.blocks.slice(0, -2)).toEqual(decidedCard(action, "done").blocks);
    expect(card.blocks.at(-2)).toEqual({
      type: "context",
      elements: [{ type: "plain_text", text: "You can undo it until 2030-01-02T04:10:00.000Z." }],
    });
    expect(card.blocks.at(-1)).toEqual({
      type: "actions",
      elements: [
        {
          type: "button",
          action_id: UNDO_ACTION_ID,
          text: { type: "plain_text", text: "Undo" },
          value: action.id,
        },
      ],
    });
    // Nothing from the summary is drawn as mrkdwn.
    expect(texts(card.blocks).every((text) => text.type === "plain_text")).toBe(true);
  });
});
