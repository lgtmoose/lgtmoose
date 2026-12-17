import { describe, expect, it } from "vitest";

import type { PendingAction } from "../contracts/index.js";
import { handleApprovalClick, type ApprovalClick, type ClickAnswer } from "./click.js";
import type { DecisionResult } from "./decide.js";

const action = {
  id: "0b0c8d5e-6f0a-4c1b-9d2e-3f4a5b6c7d8e",
  summary: { title: "Run linear__save_issue", rows: [], consequences: [], destructive: false },
  tool: "linear__save_issue",
  state: "approved",
} as unknown as PendingAction;

const click: ApprovalClick = {
  actionId: action.id,
  revision: 1,
  decision: "approved",
  by: { platform: "slack", workspaceId: "T1", userId: "U0ANA" },
};

async function answer(result: DecisionResult, respondFails = false) {
  const answers: ClickAnswer[] = [];
  const logs: unknown[] = [];
  const returned = await handleApprovalClick(click, {
    decisions: { decide: async () => result },
    now: () => new Date("2030-01-02T03:30:00Z"),
    respond: async (sent) => {
      answers.push(sent);
      if (respondFails) throw new Error("hooks down");
    },
    log: (message, detail) => logs.push({ message, detail }),
  });
  return { returned, answers, logs };
}

describe("an approval click's answer (NIC-1891)", () => {
  it("replaces the card with its outcome once decided", async () => {
    const { answers } = await answer({ kind: "decided", action });
    expect(answers[0]?.kind).toBe("replace");
    expect(JSON.stringify(answers[0])).toContain("Approved. Nothing has run yet.");
  });

  it("replaces the card with the stored outcome on a double click", async () => {
    const { answers } = await answer({
      kind: "already-decided",
      action: { ...action, state: "denied" },
    });
    expect(JSON.stringify(answers[0])).toContain("Denied. Nothing was sent.");
  });

  it("says an expired card expired", async () => {
    const { answers } = await answer({ kind: "expired", action: { ...action, state: "pending" } });
    expect(JSON.stringify(answers[0])).toContain("Expired");
  });

  it("tells only the clicker about an old revision, and someone who may not decide", async () => {
    for (const kind of ["stale", "not-approver"] as const) {
      const result: DecisionResult = kind === "stale" ? { kind, action } : { kind: "not-approver" };
      const { answers } = await answer(result);
      expect(answers[0]?.kind).toBe("tell-clicker");
    }
  });

  it("keeps the decision when the answer can't be sent, and logs no text", async () => {
    const { returned, logs } = await answer({ kind: "decided", action }, true);
    expect(returned.kind).toBe("decided");
    expect(JSON.stringify(logs)).not.toContain("hooks down");
  });
});
