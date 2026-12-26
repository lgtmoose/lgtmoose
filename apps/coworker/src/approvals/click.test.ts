import { describe, expect, it } from "vitest";

import type { PendingAction } from "../contracts/index.js";
import {
  handleApprovalClick,
  handleUndoClick,
  type ApprovalClick,
  type ClickAnswer,
  type UndoClick,
} from "./click.js";
import type { DecisionResult } from "./decide.js";
import type { UndoRequest, UndoResult } from "./undo.js";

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
    expect(JSON.stringify(answers[0])).toContain(
      "Approved. How it went comes as a new message in this DM",
    );
  });

  it("replaces the card with the stored outcome on a double click", async () => {
    const { answers } = await answer({
      kind: "already-decided",
      action: { ...action, state: "denied" },
    });
    expect(JSON.stringify(answers[0])).toContain("Denied. Nothing was sent.");
  });

  it("says why the run failed on a later click (NIC-2506)", async () => {
    const { answers } = await answer({
      kind: "already-decided",
      action: { ...action, state: "failed" },
      failure: "source-failed",
    });
    expect(JSON.stringify(answers[0])).toContain("the change may have been made");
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

describe("an Undo click's answer (NIC-1912)", () => {
  const undoClick: UndoClick = { actionId: action.id, by: click.by };
  const undo = {
    ...action,
    id: "1b0c8d5e-6f0a-4c1b-9d2e-3f4a5b6c7d8e",
    tool: "linear__delete_issue",
    summary: { ...action.summary, title: "Undo: Run linear__save_issue" },
  } as PendingAction;

  async function undoAnswer(result: UndoResult, respondFails = false) {
    const answers: ClickAnswer[] = [];
    const requests: UndoRequest[] = [];
    const logs: unknown[] = [];
    const undoTool = () => "linear__delete_issue";
    const returned = await handleUndoClick(undoClick, {
      undos: {
        undo: async (request) => {
          requests.push(request);
          return result;
        },
        offer: async () => undefined,
      },
      undoTool,
      undoMinutes: 7,
      now: () => new Date("2030-01-02T03:30:00Z"),
      respond: async (sent) => {
        answers.push(sent);
        if (respondFails) throw new Error("hooks down");
      },
      log: (message, detail) => logs.push({ message, detail }),
    });
    return { returned, answers, requests, logs, undoTool };
  }

  it("asks for the undo by the account that clicked, with the rules deployed now", async () => {
    const { requests, undoTool } = await undoAnswer({ kind: "held", undo });
    expect(requests).toEqual([
      {
        actionId: action.id,
        by: click.by,
        undoTool,
        undoMinutes: 7,
        now: new Date("2030-01-02T03:30:00Z"),
      },
    ]);
  });

  it("shows an undo an earlier click stored as it stands now: ran, or failed", async () => {
    for (const [state, said] of [
      ["done", "Approved, and it ran."],
      ["failed", "Approved, but it failed when it ran."],
    ] as const) {
      const { answers } = await undoAnswer({ kind: "already-held", undo: { ...undo, state } });
      expect(answers[0]?.kind).toBe("replace");
      const text = JSON.stringify(answers[0]);
      expect(text).toContain(said);
      expect(text).not.toContain("Nothing has run yet");
      expect(text).not.toContain('"button"');
    }
  });

  it("says why an undo stored before failed (NIC-2261)", async () => {
    const { answers } = await undoAnswer({
      kind: "already-held",
      undo: { ...undo, state: "failed" },
      failure: "source-failed",
    });
    expect(JSON.stringify(answers[0])).toContain("The source answered with an error");
  });

  it("replaces the message with the undo's card, approved and not yet run, with no buttons", async () => {
    for (const kind of ["held", "already-held"] as const) {
      const { answers } = await undoAnswer({ kind, undo });
      expect(answers[0]?.kind).toBe("replace");
      const text = JSON.stringify(answers[0]);
      expect(text).toContain("Undo: Run linear__save_issue");
      expect(text).toContain("Approved. How it went comes as a new message in this DM");
      expect(text).not.toContain('"button"');
    }
  });

  it("tells only the clicker when it is too late, can't be undone, isn't theirs or isn't found", async () => {
    const results: [UndoResult, string][] = [
      [{ kind: "too-late", action }, "Too late"],
      [{ kind: "not-undoable", action }, "can't be undone"],
      [{ kind: "not-asker" }, "Only the person who asked"],
      [{ kind: "not-found" }, "can't find this change"],
    ];
    for (const [result, text] of results) {
      const { answers } = await undoAnswer(result);
      expect(answers).toHaveLength(1);
      expect(answers[0]?.kind).toBe("tell-clicker");
      expect(JSON.stringify(answers[0])).toContain(text);
    }
  });

  it("keeps the undo when the answer can't be sent, and logs no text", async () => {
    const { returned, logs } = await undoAnswer({ kind: "held", undo }, true);
    expect(returned.kind).toBe("held");
    expect(logs).toHaveLength(1);
    expect(JSON.stringify(logs)).not.toContain("hooks down");
  });
});
