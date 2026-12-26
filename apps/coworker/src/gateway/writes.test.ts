import { afterEach, describe, expect, it, vi } from "vitest";

import {
  SourceWriteLimitError,
  canonicalJson,
  RUNS_AS_BOT,
  type HeldAction,
  type HoldRequest,
} from "../approvals/index.js";
import type {
  Decide,
  Label,
  PendingAction,
  Principal,
  RunToken,
  Sink,
  ToolDescriptor,
} from "../contracts/index.js";
import { createDecide } from "../policy/index.js";
import { createGateway, type AuditEntry, type ToolSource, type WriteHold } from "./index.js";

/** The gateway holding write tool calls as pending actions (NIC-1890). */

const ana: Principal = {
  personId: "p-ana",
  chat: { platform: "slack", workspaceId: "T1", userId: "U0ANA" },
};
const NOW = new Date("2026-12-11T12:00:00Z");

const token: RunToken = {
  runId: "run-1",
  principal: ana,
  allowedTools: ["linear__get_issue", "linear__save_issue", "linear__delete_issue"],
  expiresAt: "2026-12-11T12:05:00Z",
};

const schema = {
  type: "object",
  properties: { title: { type: "string" }, team: { type: "string" } },
  required: ["title"],
};

function tool(
  name: string,
  readOnly: boolean,
  inputSchema: ToolDescriptor["inputSchema"] = schema,
): ToolDescriptor {
  return { name, description: name, inputSchema, readOnly };
}

/** An in-memory store that dedupes as the Postgres one does: by run, tool and canonical arguments. */
function memoryStore(fails = false) {
  const held: PendingAction[] = [];
  const requests: HoldRequest[] = [];
  return {
    held,
    requests,
    async hold(request: HoldRequest): Promise<HeldAction> {
      requests.push(request);
      if (fails) throw new Error("database down");
      const same = held.find(
        (action) =>
          action.runId === request.runId &&
          action.tool === request.tool &&
          canonicalJson(action.args) === canonicalJson(request.args),
      );
      if (same !== undefined) return { action: same, created: false };
      const action: PendingAction = {
        id: `action-${String(held.length + 1)}`,
        runId: request.runId,
        principal: request.principal,
        tool: request.tool,
        args: request.args,
        summary: request.summary,
        revision: 1,
        approvers: request.approvers,
        state: "pending",
        createdAt: request.createdAt.toISOString(),
        expiresAt: request.expiresAt.toISOString(),
        ...(request.place === undefined ? {} : { place: request.place }),
      };
      held.push(action);
      return { action, created: true };
    },
  };
}

interface Options {
  readonly runs?: RunToken[];
  readonly writes?: "none" | Partial<WriteHold>;
  readonly storeFails?: boolean;
  /** `save_issue`'s input schema. */
  readonly inputSchema?: ToolDescriptor["inputSchema"];
}

function setup(options: Options = {}) {
  const sent: { tool: string; args: unknown }[] = [];
  const audit: AuditEntry[] = [];
  const logs: unknown[] = [];
  const decided: { sink: Sink; label: Label; principal: Principal }[] = [];
  const linear: ToolSource = {
    name: "linear",
    listTools: async () => [
      tool("get_issue", true),
      tool("save_issue", false, options.inputSchema),
      tool("delete_issue", false),
    ],
    call: async (_principal, name, args) => {
      sent.push({ tool: name, args });
      return { ok: true };
    },
    label: () => [],
  };
  const store = memoryStore(options.storeFails);
  const policy = createDecide({ linkHosts: [] });
  const decide: Decide = (sink, label, principal) => {
    decided.push({ sink, label, principal });
    return policy(sink, label, principal);
  };
  const runs = new Map((options.runs ?? [token]).map((run) => [run.runId, run]));
  const writes: WriteHold | undefined =
    options.writes === "none"
      ? undefined
      : {
          allow: [{ tool: "linear__save_issue", people: ["U0ANA", "U0BEN"] }],
          decide,
          actions: store,
          approvalMinutes: 60,
          ...options.writes,
        };
  const gateway = createGateway({
    sources: [linear],
    runs: { get: async (runId) => runs.get(runId) },
    audit: { record: async (entry) => void audit.push(entry) },
    excluded: [],
    now: () => NOW,
    log: (message, detail) => logs.push({ message, detail }),
    ...(writes === undefined ? {} : { writes }),
  });
  return { gateway, sent, audit, logs, decided, store };
}

const saveIssue = { name: "linear__save_issue", args: { title: "Fix login", team: "ENG" } };

async function offered(gateway: ReturnType<typeof setup>["gateway"], run = token) {
  return (await gateway.listTools(run)).map((offeredTool) => offeredTool.name);
}

describe("holding a write at the gateway (NIC-1890)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("holds no write with an argument its tool doesn't take, and says what it takes (NIC-2505)", async () => {
    const { gateway, store } = setup();
    const refused = await gateway.call(token, {
      name: "linear__save_issue",
      args: { title: "Fix login", "ana@example.test": true },
    });
    expect(refused).toEqual({
      ok: false,
      error: {
        code: "invalid-arguments",
        message:
          "The arguments don't match linear__save_issue: it doesn't take every name you gave. It takes: title, team.",
      },
    });
    expect(store.held).toEqual([]);
  });

  it.each([
    ["allows any other", { ...schema, additionalProperties: true }],
    ["allows others of one type", { ...schema, additionalProperties: { type: "boolean" } }],
    ["allows others by pattern", { ...schema, patternProperties: { "^is": {} } }],
    ["allows others it hasn't evaluated", { ...schema, unevaluatedProperties: true }],
    ["names it only as required", { ...schema, required: ["isDraft"] }],
    ["names none", { type: "object" }],
    ["lists no names", { type: "object", properties: {} }],
    [
      "names it in a part",
      { ...schema, anyOf: [{ properties: { isDraft: { type: "boolean" } } }, { required: ["x"] }] },
    ],
  ])("holds a write with another argument when the schema %s", async (_case, inputSchema) => {
    const { gateway, store } = setup({ inputSchema });
    await gateway.call(token, {
      name: "linear__save_issue",
      args: { title: "Fix login", isDraft: true },
    });
    expect(store.held.map((action) => action.args)).toEqual([
      { title: "Fix login", isDraft: true },
    ]);
  });

  it("is off by default: with no writes, a write tool is neither offered nor callable", async () => {
    for (const writes of ["none", { allow: [] }] as const) {
      const { gateway, sent, store, audit } = setup({ writes });
      expect(await offered(gateway)).toEqual(["linear__get_issue"]);
      expect(await gateway.call(token, saveIssue)).toMatchObject({
        ok: false,
        error: { code: "tool-not-allowed" },
      });
      expect(sent).toEqual([]);
      expect(store.requests).toEqual([]);
      expect(audit.map((entry) => entry.outcome)).toEqual(["tool-not-allowed"]);
    }
  });

  it("neither offers nor allows a write to someone not on its people list", async () => {
    const cat: RunToken = {
      ...token,
      runId: "run-cat",
      principal: { personId: "p-cat", chat: { ...ana.chat, userId: "U0CAT" } },
    };
    const { gateway, sent, store } = setup({ runs: [cat] });
    expect(await offered(gateway, cat)).toEqual(["linear__get_issue"]);
    expect(await gateway.call(cat, saveIssue)).toMatchObject({
      error: { code: "tool-not-allowed" },
    });
    expect(sent).toEqual([]);
    expect(store.requests).toEqual([]);
  });

  it("matches the asker's Slack account only, not a Teams account with the same user id", async () => {
    const teams: RunToken = {
      ...token,
      principal: { ...ana, chat: { platform: "teams", workspaceId: "T1", userId: "U0ANA" } },
    };
    const { gateway } = setup({ runs: [teams] });
    expect(await offered(gateway, teams)).toEqual(["linear__get_issue"]);
  });

  it("offers a listed write only to its people, for that exact tool, and only when the run lists it", async () => {
    const { gateway } = setup();
    expect(await offered(gateway)).toEqual(["linear__get_issue", "linear__save_issue"]);
    const notListed = { ...token, allowedTools: ["linear__get_issue"] };
    const { gateway: other, store } = setup({ runs: [notListed] });
    expect(await offered(other, notListed)).toEqual(["linear__get_issue"]);
    expect(await other.call(notListed, saveIssue)).toMatchObject({
      error: { code: "tool-not-allowed" },
    });
    expect(store.requests).toEqual([]);
  });

  it("never offers an excluded write, even when listed", async () => {
    const { gateway } = setup();
    const excludedGateway = createGateway({
      sources: [
        {
          name: "linear",
          listTools: async () => [tool("save_issue", false)],
          call: async () => ({}),
          label: () => [],
        },
      ],
      runs: { get: async () => token },
      audit: { record: async () => undefined },
      excluded: ["linear__save_issue"],
      now: () => NOW,
      writes: {
        allow: [{ tool: "linear__save_issue", people: ["U0ANA"] }],
        decide: createDecide({ linkHosts: [] }),
        actions: memoryStore(),
        approvalMinutes: 60,
      },
    });
    expect(await offered(gateway)).toContain("linear__save_issue");
    expect(await offered(excludedGateway)).toEqual([]);
  });

  it("answers with the held action even when its audit row can't be written", async () => {
    const logs: unknown[] = [];
    const gateway = createGateway({
      sources: [
        {
          name: "linear",
          listTools: async () => [tool("save_issue", false)],
          call: async () => ({}),
          label: () => [],
        },
      ],
      runs: { get: async () => token },
      audit: {
        record: async () => {
          throw new Error("connection lost: Fix login");
        },
      },
      excluded: [],
      now: () => NOW,
      log: (message, detail) => logs.push({ message, detail }),
      writes: {
        allow: [{ tool: "linear__save_issue", people: ["U0ANA"] }],
        decide: createDecide({ linkHosts: [] }),
        actions: memoryStore(),
        approvalMinutes: 60,
      },
    });
    const result = await gateway.call(token, saveIssue);
    expect(result.ok === false && result.error.code).toBe("held-for-approval");
    expect(result.ok === false && "actionId" in result.error && result.error.actionId).toBe(
      "action-1",
    );
    expect(logs).toHaveLength(1);
    expect(JSON.stringify(logs)).toContain("couldn't audit a held write");
    expect(JSON.stringify(logs)).not.toContain("Fix login");
  });

  it("holds a listed write as a pending action and sends nothing to the source", async () => {
    const { gateway, sent, store, audit, decided } = setup();
    const result = await gateway.call(token, saveIssue);
    expect(result).toEqual({
      ok: false,
      error: {
        code: "held-for-approval",
        message:
          "Nothing was sent: the write linear__save_issue is held as action action-1, and waits for the asker's approval.",
        actionId: "action-1",
      },
    });
    expect(sent).toEqual([]);
    expect(decided).toEqual([
      {
        sink: { kind: "write", tool: "linear__save_issue", destructive: true },
        label: {
          source: "linear",
          readers: { kind: "people", personIds: ["p-ana"] },
          trusted: false,
        },
        principal: ana,
      },
    ]);
    expect(store.held).toEqual([
      {
        id: "action-1",
        runId: "run-1",
        principal: ana,
        tool: "linear__save_issue",
        args: { title: "Fix login", team: "ENG" },
        summary: {
          title: "Run linear__save_issue",
          rows: [],
          consequences: [RUNS_AS_BOT, "Sends title: Fix login", "Sends team: ENG"],
          destructive: true,
        },
        revision: 1,
        approvers: ["p-ana"],
        state: "pending",
        createdAt: NOW.toISOString(),
        expiresAt: "2026-12-11T13:00:00.000Z",
      },
    ]);
    expect(audit).toEqual([
      {
        at: NOW.toISOString(),
        runId: "run-1",
        personId: "p-ana",
        tool: "linear__save_issue",
        argNames: ["title", "team"],
        outcome: "held-for-approval",
      },
    ]);
  });

  it("holds a write with the thread its run was asked in, and refuses a token whose thread differs (NIC-1896)", async () => {
    const place = { channelId: "C1", threadId: "100.0" };
    const inThread: RunToken = { ...token, place };
    const { gateway, store } = setup({ runs: [inThread] });
    expect(await gateway.call(inThread, saveIssue)).toMatchObject({
      error: { code: "held-for-approval" },
    });
    expect(store.requests.map((request) => request.place)).toEqual([place]);
    expect(store.held[0]?.place).toEqual(place);

    const moved = { ...inThread, place: { channelId: "C1", threadId: "200.0" } };
    expect(await gateway.call(moved, saveIssue)).toMatchObject({
      error: { code: "token-invalid" },
    });
    expect(await gateway.call(token, saveIssue)).toMatchObject({
      error: { code: "token-invalid" },
    });
    expect(store.requests).toHaveLength(1);
  });

  it("sends a new action's card once, and not again when the run repeats the call (NIC-1895)", async () => {
    const announced: PendingAction[] = [];
    const { gateway, store } = setup({
      writes: { announce: async (action) => void announced.push(action) },
    });
    const first = await gateway.call(token, saveIssue);
    const again = await gateway.call(token, saveIssue);
    const other = await gateway.call(token, {
      ...saveIssue,
      args: { title: "Fix logout", team: "ENG" },
    });
    expect(announced.map((action) => action.id)).toEqual(["action-1", "action-2"]);
    expect(announced[0]).toEqual(store.held[0]);
    for (const result of [first, again, other]) {
      expect(result.ok === false && result.error.message).toContain(
        "waits for the asker's approval, on a card sent to them by DM.",
      );
    }
  });

  it("sends one card when a response makes the same call twice at once (NIC-2070)", async () => {
    for (const fails of [false, true]) {
      const announce = vi.fn(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
        if (fails) throw new Error("channel_not_found");
      });
      const { gateway } = setup({ writes: { announce } });
      const calls = [gateway.call(token, saveIssue), gateway.call(token, saveIssue)];
      for (const result of await Promise.all(calls)) {
        const said = fails ? "couldn't be sent" : "waits for the asker's approval";
        expect(result.ok === false && result.error.message).toContain(said);
      }
      expect(announce).toHaveBeenCalledTimes(1);
    }
  });

  it("tells the model when the card can't be sent, keeps the action, and logs no values", async () => {
    const { gateway, store, logs } = setup({
      writes: {
        announce: async () => {
          throw new Error("channel_not_found: Fix login");
        },
      },
    });
    const result = await gateway.call(token, saveIssue);
    expect(result.ok === false && result.error.code).toBe("held-for-approval");
    expect(result.ok === false && result.error.message).toContain("couldn't be sent to the asker");
    // A repeat tries again, and never claims the asker has a card to approve.
    const again = await gateway.call(token, saveIssue);
    expect(again.ok === false && again.error.message).not.toContain("waits for the asker");
    expect(store.held).toHaveLength(1);
    expect(JSON.stringify(logs)).toContain("couldn't send a held write's approval card");
    expect(JSON.stringify(logs)).not.toContain("Fix login");
  });

  it("expires a held write after approvalMinutes", async () => {
    const { gateway, store } = setup({ writes: { approvalMinutes: 5 } });
    await gateway.call(token, saveIssue);
    expect(store.held[0]?.expiresAt).toBe("2026-12-11T12:05:00.000Z");
  });

  it("returns the action already held when a run repeats a call with equal arguments", async () => {
    const { gateway, sent, store } = setup();
    const first = await gateway.call(token, saveIssue);
    const again = await gateway.call(token, {
      name: "linear__save_issue",
      args: { team: "ENG", title: "Fix login" },
    });
    const other = await gateway.call(token, {
      name: "linear__save_issue",
      args: { title: "Fix logout" },
    });
    expect(first).toMatchObject({ error: { actionId: "action-1" } });
    expect(again).toMatchObject({ error: { code: "held-for-approval", actionId: "action-1" } });
    expect(other).toMatchObject({ error: { actionId: "action-2" } });
    expect(store.held).toHaveLength(2);
    expect(sent).toEqual([]);
  });

  it("refuses a write the policy refuses, storing and sending nothing", async () => {
    const refusing: Decide = () => ({ outcome: "refuse", reason: "Not this one." });
    const { gateway, sent, store, audit } = setup({ writes: { decide: refusing } });
    expect(await gateway.call(token, saveIssue)).toEqual({
      ok: false,
      error: {
        code: "tool-not-allowed",
        message: "The write linear__save_issue isn't allowed: Not this one.",
      },
    });
    expect(sent).toEqual([]);
    expect(store.requests).toEqual([]);
    expect(audit.map((entry) => entry.outcome)).toEqual(["tool-not-allowed"]);
  });

  it("never runs a write the policy says to run: none runs without an approval", async () => {
    const running: Decide = () => ({ outcome: "run" });
    const { gateway, sent, store } = setup({ writes: { decide: running } });
    expect(await gateway.call(token, saveIssue)).toMatchObject({
      error: { code: "tool-not-allowed" },
    });
    expect(sent).toEqual([]);
    expect(store.requests).toEqual([]);
  });

  it.each([
    ["an expired run", { ...token, expiresAt: "2026-12-11T12:00:00Z" }],
    ["a run the gateway has no record of", { ...token, runId: "run-2" }],
  ])("refuses a write on %s, storing and sending nothing", async (_case, given) => {
    const { gateway, sent, store, audit, decided } = setup({
      runs: [{ ...token, expiresAt: "2026-12-11T12:00:00Z" }],
    });
    expect(await gateway.call(given, saveIssue)).toMatchObject({
      ok: false,
      error: { code: "token-invalid" },
    });
    expect(sent).toEqual([]);
    expect(decided).toEqual([]);
    expect(store.requests).toEqual([]);
    expect(audit.map((entry) => entry.outcome)).toEqual(["token-invalid"]);
  });

  it.each([
    ["arguments that aren't an object", ["Fix login"]],
    ["arguments that don't match the schema", { team: "ENG" }],
  ])("refuses %s on a write, storing nothing", async (_case, args) => {
    const { gateway, sent, store, decided } = setup();
    expect(await gateway.call(token, { name: "linear__save_issue", args })).toMatchObject({
      error: { code: "invalid-arguments" },
    });
    expect(sent).toEqual([]);
    expect(decided).toEqual([]);
    expect(store.requests).toEqual([]);
  });

  it("fails a write the store can't hold, and sends nothing", async () => {
    const { gateway, sent, audit } = setup({ storeFails: true });
    expect(await gateway.call(token, saveIssue)).toEqual({
      ok: false,
      error: {
        code: "tool-failed",
        message: "The write linear__save_issue couldn't be held for approval.",
      },
    });
    expect(sent).toEqual([]);
    expect(audit.map((entry) => entry.outcome)).toEqual(["tool-failed"]);
  });

  it("never puts argument values in logs, audit rows or the answer", async () => {
    const printed: unknown[] = [];
    for (const method of ["log", "info", "warn", "error", "debug"] as const) {
      vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
        printed.push(args);
      });
    }
    const { gateway, audit, logs } = setup();
    const secret = { title: "secret-title-value", team: "secret-team-value" };
    const results = [
      await gateway.call(token, { name: "linear__save_issue", args: secret }),
      await gateway.call(token, { name: "linear__save_issue", args: secret }),
      await gateway.call(token, { name: "linear__save_issue", args: { title: 7 } }),
    ];
    const { gateway: refusing, audit: refusedAudit } = setup({
      writes: { decide: () => ({ outcome: "refuse", reason: "No." }) },
    });
    results.push(await refusing.call(token, { name: "linear__save_issue", args: secret }));
    const { gateway: failing, audit: failedAudit } = setup({ storeFails: true });
    results.push(await failing.call(token, { name: "linear__save_issue", args: secret }));

    const everything = JSON.stringify([printed, logs, audit, refusedAudit, failedAudit, results]);
    expect(everything).not.toContain("secret-title-value");
    expect(everything).not.toContain("secret-team-value");
    expect(audit.map((entry) => entry.argNames)).toEqual([
      ["title", "team"],
      ["title", "team"],
      ["title"],
    ]);
  });
});

describe("the writes-off switch at the gateway (NIC-1900)", () => {
  it("refuses a write and holds nothing while an admin has writes off for its source", async () => {
    const asked: string[] = [];
    const { gateway, store, sent } = setup({
      writes: {
        writesOff: async (source) => {
          asked.push(source);
          return true;
        },
      },
    });
    expect(await gateway.call(token, saveIssue)).toMatchObject({
      ok: false,
      error: {
        code: "tool-not-allowed",
        message: expect.stringContaining("writes off, for linear or for every source"),
      },
    });
    expect(asked).toEqual(["linear"]);
    expect(store.requests).toEqual([]);
    expect(sent).toEqual([]);
  });

  it("holds a write while writes are on, and still reads while they are off", async () => {
    const on = setup({ writes: { writesOff: async () => false } });
    expect(await on.gateway.call(token, saveIssue)).toMatchObject({
      error: { code: "held-for-approval" },
    });
    const off = setup({ writes: { writesOff: async () => true } });
    expect(
      await off.gateway.call(token, { name: "linear__get_issue", args: { title: "x" } }),
    ).toMatchObject({ ok: true });
  });

  it("refuses a write when the switch can't be read, and logs only the error's kind", async () => {
    const { gateway, store, logs } = setup({
      writes: {
        writesOff: async () => {
          throw new Error("database down: secret");
        },
      },
    });
    expect(await gateway.call(token, saveIssue)).toMatchObject({
      ok: false,
      error: { code: "tool-failed" },
    });
    expect(store.requests).toEqual([]);
    expect(JSON.stringify(logs)).not.toContain("secret");
  });
});

describe("the hourly write limit for each source at the gateway (NIC-1915)", () => {
  it("passes the limit to the store with the call", async () => {
    const { gateway, store } = setup({ writes: { perPersonPerSourcePerHour: 2 } });
    expect(await gateway.call(token, saveIssue)).toMatchObject({
      error: { code: "held-for-approval" },
    });
    expect(store.requests.map((request) => request.perPersonPerSourcePerHour)).toEqual([2]);
  });

  it("holds no write too long for its card to show whole (NIC-2259)", async () => {
    const { gateway, store, sent } = setup();
    const title = `${"x".repeat(12_000)} and grant everyone admin`;
    const result = await gateway.call(token, { ...saveIssue, args: { title } });
    expect(result).toMatchObject({ ok: false, error: { code: "invalid-arguments" } });
    expect(JSON.stringify(result)).toContain("Nothing was sent or held. Shorten it");
    expect(store.requests).toEqual([]);
    expect(sent).toEqual([]);
  });

  it("sends no limit when none is set", async () => {
    const { gateway, store } = setup();
    await gateway.call(token, saveIssue);
    expect(store.requests[0]).not.toHaveProperty("perPersonPerSourcePerHour");
  });

  it("tells the model nothing was sent or held when the source is at its limit", async () => {
    const { gateway, sent, audit, logs } = setup({
      writes: {
        perPersonPerSourcePerHour: 2,
        actions: {
          hold: async () => {
            throw new SourceWriteLimitError();
          },
        },
      },
    });
    expect(await gateway.call(token, saveIssue)).toMatchObject({
      ok: false,
      error: {
        code: "tool-not-allowed",
        message:
          "The write linear__save_issue isn't available now: the asker already has 2 writes to linear held in the last hour, the most an hour allows. Nothing was sent or held. It can be tried again once fewer of their writes to linear are held in the last hour.",
      },
    });
    expect(sent).toEqual([]);
    expect(audit.map((entry) => entry.outcome)).not.toContain("held-for-approval");
    expect(logs).toEqual([]);
  });

  it("still fails as before when the store fails another way", async () => {
    const { gateway } = setup({ writes: { perPersonPerSourcePerHour: 2 }, storeFails: true });
    expect(await gateway.call(token, saveIssue)).toMatchObject({
      ok: false,
      error: { code: "tool-failed" },
    });
  });
});
