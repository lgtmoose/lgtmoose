import { describe, expect, it } from "vitest";

import type { ChatAccount, PendingAction } from "../contracts/index.js";
import { TeamTokenRefusedError, type McpCallResult, type McpConnection } from "../gateway/index.js";
import type { PrincipalResult } from "../identity/index.js";
import { IDEMPOTENCY_META_KEY, runApprovedAction, type ActionRunnerDeps } from "./execute.js";

const action: PendingAction = {
  id: "0b0c8d5e-6f0a-4c1b-9d2e-3f4a5b6c7d8e",
  runId: "run-1",
  principal: { personId: "p-ana", chat: { platform: "slack", workspaceId: "T1", userId: "U0ANA" } },
  tool: "linear__save_issue",
  args: { title: "Fix login" },
  summary: { title: "Run linear__save_issue", rows: [], consequences: [], destructive: true },
  revision: 1,
  approvers: ["p-ana"],
  state: "approved",
  createdAt: "2030-01-02T03:00:00.000Z",
  expiresAt: "2030-01-02T04:00:00.000Z",
  decidedBy: "p-ana",
  decidedAt: "2030-01-02T03:05:00.000Z",
};

interface Sent {
  name: string;
  args: Readonly<Record<string, unknown>>;
  meta?: Readonly<Record<string, string>>;
}

/** A runner whose checks all pass and whose Linear write answers `answer`. */
function setup(
  overrides: Partial<ActionRunnerDeps> = {},
  answer: () => Promise<McpCallResult> = async () => ({ content: [] }),
) {
  const sent: Sent[] = [];
  const logs: { message: string; detail: Readonly<Record<string, unknown>> }[] = [];
  let closed = 0;
  const connection: McpConnection = {
    listTools: async () => ({ tools: [] }),
    async callTool(name, args, meta) {
      sent.push({ name, args, ...(meta === undefined ? {} : { meta }) });
      return answer();
    },
    async close() {
      closed += 1;
    },
  };
  const resolved = (account: ChatAccount): PrincipalResult => ({
    ok: true,
    principal: { personId: "p-ana", chat: account },
  });
  const deps: ActionRunnerDeps = {
    allow: [{ tool: "linear__save_issue", people: ["U0ANA"] }],
    allowedTools: ["linear__save_issue"],
    resolve: async (account) => resolved(account),
    admitted: async () => true,
    paused: async () => false,
    writesOff: async () => false,
    writers: new Map([["linear", async () => connection]]),
    log: (message, detail) => logs.push({ message, detail }),
    ...overrides,
  };
  return { deps, sent, logs, closed: () => closed };
}

describe("running an approved action (NIC-1898)", () => {
  it("sends the stored call once, with the write connection and the action id as its key", async () => {
    const { deps, sent, closed } = setup();
    expect(await runApprovedAction(action, deps)).toEqual({ state: "done" });
    expect(sent).toEqual([
      {
        name: "save_issue",
        args: { title: "Fix login" },
        meta: { [IDEMPOTENCY_META_KEY]: action.id },
      },
    ]);
    expect(closed()).toBe(1);
  });

  describe("checks the write rule again, and sends nothing when it no longer holds", () => {
    const cases: [string, Partial<ActionRunnerDeps>, string][] = [
      ["the kill switch is on", { paused: async () => true }, "paused"],
      [
        "an admin turned writes off for its source (NIC-1900)",
        { writesOff: async (source) => source === "linear" },
        "writes-off",
      ],
      ["the asker was taken off writes.allow", { allow: [] }, "not-allowed"],
      [
        "writes.allow lists someone else for the tool",
        { allow: [{ tool: "linear__save_issue", people: ["U0BEN"] }] },
        "not-allowed",
      ],
      [
        "writes.allow lists the asker for another tool",
        { allow: [{ tool: "linear__create_comment", people: ["U0ANA"] }] },
        "not-allowed",
      ],
      ["allowedTools no longer lists the tool", { allowedTools: [] }, "not-allowed"],
      [
        "the account is now a guest, or no longer in the coworker's workspace",
        { admitted: async () => false },
        "not-allowed",
      ],
      [
        "the account is deactivated",
        {
          resolve: async () => ({ ok: false, reason: "deactivated", reply: "" }),
        },
        "not-allowed",
      ],
      [
        "the account now resolves to another person",
        {
          resolve: async (account) => ({
            ok: true,
            principal: { personId: "p-other", chat: account },
          }),
        },
        "not-allowed",
      ],
      ["the source has no write token", { writers: new Map() }, "no-write-token"],
    ];
    for (const [name, overrides, failure] of cases) {
      it(name, async () => {
        const { deps, sent } = setup(overrides);
        expect(await runApprovedAction(action, deps)).toEqual({ state: "failed", failure });
        expect(sent).toEqual([]);
      });
    }
  });

  it("runs while writes are off only for another source (NIC-1900)", async () => {
    const asked: string[] = [];
    const { deps, sent } = setup({
      writesOff: async (source) => {
        asked.push(source);
        return source === "github";
      },
    });
    expect(await runApprovedAction(action, deps)).toEqual({ state: "done" });
    expect(asked).toEqual(["linear"]);
    expect(sent).toHaveLength(1);
  });

  it("refuses an excluded tool, a non-Slack asker, a tool name with no source, and an action not approved", async () => {
    const { deps, sent } = setup({
      allow: [{ tool: "sentry__get_replay_details", people: ["U0ANA"] }],
      allowedTools: ["sentry__get_replay_details"],
    });
    const excluded = { ...action, tool: "sentry__get_replay_details" };
    expect(await runApprovedAction(excluded, deps)).toMatchObject({ failure: "not-allowed" });
    const plain = setup({ allow: [{ tool: "save_issue", people: ["U0ANA"] }] });
    expect(await runApprovedAction({ ...action, tool: "save_issue" }, plain.deps)).toMatchObject({
      failure: "not-allowed",
    });
    const teams = {
      ...action,
      principal: {
        ...action.principal,
        chat: { ...action.principal.chat, platform: "teams" as const },
      },
    };
    expect(await runApprovedAction(teams, setup().deps)).toMatchObject({ failure: "not-allowed" });
    for (const state of ["pending", "denied", "expired", "done", "failed"] as const) {
      expect(await runApprovedAction({ ...action, state }, deps)).toMatchObject({
        failure: "not-allowed",
      });
    }
    expect(sent).toEqual([]);
    expect(plain.sent).toEqual([]);
  });

  it("fails as check-failed when the check itself fails, logging only the error's kind", async () => {
    const { deps, sent, logs } = setup({
      resolve: async () => {
        throw new Error("users.info failed for Fix login");
      },
    });
    expect(await runApprovedAction(action, deps)).toEqual({
      state: "failed",
      failure: "check-failed",
    });
    const paused = setup({
      paused: async () => {
        throw new Error("database down");
      },
    });
    expect(await runApprovedAction(action, paused.deps)).toMatchObject({ failure: "check-failed" });
    const admission = setup({
      admitted: async () => {
        throw new Error("users.info failed");
      },
    });
    expect(await runApprovedAction(action, admission.deps)).toMatchObject({
      failure: "check-failed",
    });
    expect([...sent, ...paused.sent, ...admission.sent]).toEqual([]);
    expect(JSON.stringify(logs)).toContain("couldn't check an approved write's rule again");
    expect(JSON.stringify(logs)).not.toContain("Fix login");
  });

  describe("when a check meets the chat app's rate limit (NIC-2450)", () => {
    const busy = new Error("ratelimited");
    const waits = (waitMs: number, more: Parameters<typeof setup>[0] = {}) => {
      const waited: number[] = [];
      const run = setup({
        rateLimitMs: (error) => (error === busy ? waitMs : undefined),
        wait: async (ms) => waited.push(ms),
        admitted: async () => {
          if (waited.length === 0) throw busy;
          return true;
        },
        ...more,
      });
      return { ...run, waited };
    };

    it("waits, checks again and sends the write once", async () => {
      const { deps, sent, waited } = waits(10_000);
      expect(await runApprovedAction(action, deps)).toEqual({ state: "done" });
      expect(waited).toEqual([10_000]);
      expect(sent).toHaveLength(1);
    });

    it("sends nothing when writes are turned off during the wait", async () => {
      const off = async () => run.waited.length > 0;
      const run = waits(10_000, { writesOff: off });
      expect(await runApprovedAction(action, run.deps)).toMatchObject({ failure: "writes-off" });
      expect(run.sent).toEqual([]);
    });

    it("fails once the waits would take over 20 seconds", async () => {
      const always = async () => {
        throw busy;
      };
      const { deps, sent, waited } = waits(8000, { admitted: always });
      expect(await runApprovedAction(action, deps)).toMatchObject({ failure: "check-failed" });
      expect(waited).toEqual([8000, 8000]);
      expect(sent).toEqual([]);
    });
  });

  it("fails as source-failed when the source errs or throws, and closes the connection; as not-connected when it can't be reached", async () => {
    const isError = setup({}, async () => ({
      isError: true,
      content: [{ type: "text", text: "Team ENG is archived: Fix login" }],
    }));
    expect(await runApprovedAction(action, isError.deps)).toEqual({
      state: "failed",
      failure: "source-failed",
    });
    expect(isError.sent).toHaveLength(1);
    expect(isError.closed()).toBe(1);

    const thrown = setup({}, async () => {
      throw new Error("timeout: Fix login");
    });
    expect(await runApprovedAction(action, thrown.deps)).toMatchObject({
      failure: "source-failed",
    });
    expect(thrown.closed()).toBe(1);

    const unreachable = setup({
      writers: new Map([
        [
          "linear",
          async () => {
            throw new Error("ECONNREFUSED");
          },
        ],
      ]),
    });
    expect(await runApprovedAction(action, unreachable.deps)).toMatchObject({
      failure: "not-connected",
    });
    expect(unreachable.sent).toEqual([]);
    for (const { logs } of [isError, thrown, unreachable]) {
      expect(logs).toHaveLength(1);
      expect(JSON.stringify(logs)).not.toContain("Fix login");
    }
  });

  it("fails as token-refused when the source refuses the write token, at any request (NIC-2686)", async () => {
    const refuse = async () => {
      throw new TeamTokenRefusedError("linear");
    };
    const connecting = setup({ writers: new Map([["linear", refuse]]) });
    const calling = setup({}, refuse);
    for (const { deps } of [connecting, calling]) {
      expect(await runApprovedAction(action, deps)).toMatchObject({ failure: "token-refused" });
    }
  });

  it("answers done even when closing the connection fails", async () => {
    const { deps } = setup();
    const writer = deps.writers.get("linear");
    const failingClose = new Map([
      [
        "linear",
        async () => {
          const connection = await writer!();
          return {
            ...connection,
            close: async () => {
              throw new Error("close failed");
            },
          };
        },
      ],
    ]);
    expect(await runApprovedAction(action, { ...deps, writers: failingClose })).toEqual({
      state: "done",
    });
  });
});
