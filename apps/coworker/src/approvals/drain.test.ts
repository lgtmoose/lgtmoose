import { describe, expect, it } from "vitest";

import type { PendingAction } from "../contracts/index.js";
import type { McpConnection } from "../gateway/index.js";
import { ACTION_RESERVE_MS, runApprovedActions, type ApprovedActionsDeps } from "./drain.js";
import type { ActionRunnerDeps } from "./execute.js";
import { CLAIM_TIMEOUT_MS, type ActionOutcome, type ActionRuns } from "./runs.js";

const now = new Date("2030-01-02T03:10:00.000Z");

function approved(id: string): PendingAction {
  return {
    id,
    runId: "run-1",
    principal: {
      personId: "p-ana",
      chat: { platform: "slack", workspaceId: "T1", userId: "U0ANA" },
    },
    tool: "linear__save_issue",
    args: { title: `Fix ${id}` },
    summary: { title: "Run linear__save_issue", rows: [], consequences: [], destructive: false },
    revision: 1,
    approvers: ["p-ana"],
    state: "approved",
    createdAt: "2030-01-02T03:00:00.000Z",
    expiresAt: "2030-01-02T04:00:00.000Z",
    decidedBy: "p-ana",
    decidedAt: "2030-01-02T03:05:00.000Z",
  };
}

/** Runs over the given approved actions, recording each call, and a source that answers ok. */
function setup(
  waiting: PendingAction[],
  options: {
    abandoned?: PendingAction[];
    /** Ended actions whose askers are owed the result. */
    untold?: PendingAction[];
    finished?: boolean;
    /** How many tries to record an outcome fail first. */
    finishFails?: number;
    remainingMs?: () => number;
    tell?: ApprovedActionsDeps["tell"];
    wakeAgain?: ApprovedActionsDeps["wakeAgain"];
    writers?: ActionRunnerDeps["writers"];
  } = {},
) {
  const log: string[] = [];
  let finishFails = options.finishFails ?? 0;
  const told: [string, ActionOutcome][] = [];
  const logs: string[] = [];
  const runs: ActionRuns = {
    claim: async () => {
      const action = waiting.shift();
      log.push(`claim ${action?.id ?? "none"}`);
      return action;
    },
    finish: async (id, outcome) => {
      log.push(`finish ${id} ${outcome.state === "done" ? "done" : outcome.failure}`);
      if (finishFails > 0) {
        finishFails -= 1;
        throw new Error("connection lost");
      }
      return options.finished ?? true;
    },
    failAbandoned: async (claimedBefore, at) => {
      log.push(`sweep ${String(at.getTime() - claimedBefore.getTime())}`);
      return options.abandoned ?? [];
    },
    told: async () => undefined,
    untold: async () => {
      const action = options.untold?.shift();
      return action === undefined ? undefined : { action, outcome: { state: "done" } };
    },
    stalled: async () => false,
    waiting: async () => {
      log.push(`waiting ${String(waiting.length)}`);
      return waiting.length > 0;
    },
  };
  const connection: McpConnection = {
    listTools: async () => ({ tools: [] }),
    callTool: async (name, args) => {
      log.push(`call ${name} ${String(args.title)}`);
      return { content: [] };
    },
    close: async () => undefined,
  };
  const deps: ApprovedActionsDeps = {
    runs,
    runner: {
      allow: [{ tool: "linear__save_issue", people: ["U0ANA"] }],
      allowedTools: ["linear__save_issue"],
      resolve: async (account) => ({ ok: true, principal: { personId: "p-ana", chat: account } }),
      admitted: async () => true,
      paused: async () => false,
      writesOff: async () => false,
      writers: options.writers ?? new Map([["linear", async () => connection]]),
      log: (message) => logs.push(message),
    },
    tell:
      options.tell ??
      (async (action, outcome) => {
        told.push([action.id, outcome]);
      }),
    now: () => now,
    wait: async () => undefined,
    remainingMs: options.remainingMs ?? (() => 10 * 60_000),
    log: (message) => logs.push(message),
    ...(options.wakeAgain === undefined ? {} : { wakeAgain: options.wakeAgain }),
  };
  return { deps, log, told, logs };
}

describe("runApprovedActions (NIC-1899)", () => {
  it("records an outcome again after a database error, and tells the asker once (NIC-2384)", async () => {
    const { deps, log, told } = setup([approved("a")], { finishFails: 2 });
    expect(await runApprovedActions(deps)).toBe(1);
    expect(log.filter((line) => line.startsWith("call"))).toHaveLength(1);
    expect(log.filter((line) => line === "finish a done")).toHaveLength(3);
    expect(told).toEqual([["a", { state: "done" }]]);
  });

  it("throws a database error that lasts, after three tries (NIC-2384)", async () => {
    const { deps, log, told } = setup([approved("a")], { finishFails: 3 });
    await expect(runApprovedActions(deps)).rejects.toThrow("connection lost");
    expect(log.filter((line) => line === "finish a done")).toHaveLength(3);
    expect(told).toEqual([]);
  });

  it("runs each approved action once, records it and tells its asker, until none is left", async () => {
    const { deps, log, told } = setup([approved("a"), approved("b")]);
    expect(await runApprovedActions(deps)).toBe(2);
    expect(log).toEqual([
      `sweep ${String(CLAIM_TIMEOUT_MS)}`,
      "claim a",
      "call save_issue Fix a",
      "finish a done",
      "claim b",
      "call save_issue Fix b",
      "finish b done",
      "claim none",
    ]);
    expect(told).toEqual([
      ["a", { state: "done" }],
      ["b", { state: "done" }],
    ]);
  });

  it("tells the asker of a failed run why it failed, and sends nothing", async () => {
    const { deps, log, told } = setup([approved("a")], { writers: new Map() });
    expect(await runApprovedActions(deps)).toBe(1);
    expect(log).not.toContainEqual(expect.stringMatching(/^call/));
    expect(told).toEqual([["a", { state: "failed", failure: "no-write-token" }]]);
  });

  it("tells the askers of claims a crash left that they were interrupted, and runs them never", async () => {
    const { deps, log, told } = setup([], { abandoned: [approved("crashed")] });
    expect(await runApprovedActions(deps)).toBe(0);
    expect(told).toEqual([["crashed", { state: "failed", failure: "interrupted" }]]);
    expect(log).not.toContainEqual(expect.stringMatching(/^call/));
  });

  it("claims nothing more once too little time is left for a run", async () => {
    let left = ACTION_RESERVE_MS + 1;
    const { deps, log } = setup([approved("a"), approved("b")], {
      remainingMs: () => {
        const was = left;
        left = ACTION_RESERVE_MS - 1;
        return was;
      },
    });
    expect(await runApprovedActions(deps)).toBe(1);
    expect(log).not.toContain("claim b");
  });

  it("wakes another worker when it runs out of time with actions still waiting (NIC-1907)", async () => {
    let wakes = 0;
    const wakeAgain = async () => {
      wakes += 1;
    };
    // Time for one run: "b" still waits, so a fresh wake-up goes out.
    let left = ACTION_RESERVE_MS + 1;
    const short = setup([approved("a"), approved("b")], {
      wakeAgain,
      remainingMs: () => {
        const was = left;
        left = ACTION_RESERVE_MS - 1;
        return was;
      },
    });
    expect(await runApprovedActions(short.deps)).toBe(1);
    expect(short.log.at(-1)).toBe("waiting 1");
    expect(wakes).toBe(1);

    // None left: no wake-up.
    let last = ACTION_RESERVE_MS + 1;
    const done = setup([approved("a")], {
      wakeAgain,
      remainingMs: () => {
        const was = last;
        last = ACTION_RESERVE_MS - 1;
        return was;
      },
    });
    await runApprovedActions(done.deps);
    expect(wakes).toBe(1);

    // Nothing claimed for want of time: no wake-up, so a worker never wakes itself in a loop.
    const none = setup([approved("a")], { wakeAgain, remainingMs: () => ACTION_RESERVE_MS - 1 });
    expect(await runApprovedActions(none.deps)).toBe(0);
    expect(none.log).not.toContainEqual(expect.stringMatching(/^waiting/));
    expect(wakes).toBe(1);

    // Every action claimed, the rest passed over for a busy source: that source's runner goes on.
    const passedOver = setup([approved("a")], { wakeAgain });
    await runApprovedActions(passedOver.deps);
    expect(passedOver.log).not.toContainEqual(expect.stringMatching(/^waiting/));
    expect(wakes).toBe(1);
  });

  it("sends at most five owed results a wake-up, after the actions, while time is left (NIC-2624)", async () => {
    const owed = ["a", "b", "c", "d", "e", "f"].map(approved);
    const sent: string[] = [];
    const tell: ApprovedActionsDeps["tell"] = async (action, _outcome, when) => {
      sent.push(`${when} ${action.id}`);
      if (when === "again") throw new Error("Slack is down");
    };
    const { deps } = setup([approved("new")], { untold: owed, tell });
    expect(await runApprovedActions(deps)).toBe(1);
    expect(sent).toEqual(["ran new", "again a", "again b", "again c", "again d", "again e"]);
    await runApprovedActions({ ...deps, remainingMs: () => ACTION_RESERVE_MS - 1 });
    expect(sent).toHaveLength(6);
  });

  it("doesn't tell an outcome a sweep recorded first", async () => {
    const { deps, told, logs } = setup([approved("a")], { finished: false });
    await runApprovedActions(deps);
    expect(told).toEqual([]);
    expect(logs).toContain(
      "coworker: an approved write's outcome was recorded before its run ended",
    );
  });

  it("logs a result message it can't send, and goes on to the next action", async () => {
    const { deps, log, logs } = setup([approved("a"), approved("b")], {
      tell: async () => {
        throw new Error("Slack is down");
      },
    });
    expect(await runApprovedActions(deps)).toBe(2);
    expect(log).toContain("finish b done");
    expect(logs).toContain("coworker: couldn't tell an asker how their approved write ended");
  });
});
