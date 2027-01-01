import { describe, expect, it, vi } from "vitest";

import type { Principal, RunToken, ToolDescriptor } from "../contracts/index.js";
import {
  checkArguments,
  createGateway,
  NotConnectedError,
  createMcpSource,
  type AuditEntry,
  type GatewayConfig,
  type ToolSource,
  type WriteHold,
} from "./index.js";

const ana: Principal = {
  personId: "p-ana",
  chat: { platform: "slack", workspaceId: "T1", userId: "U-ana" },
};
const NOW = new Date("2026-12-11T12:00:00Z");

const token: RunToken = {
  runId: "run-1",
  principal: ana,
  allowedTools: ["linear__get_issue", "linear__save_issue", "sentry__get_replay"],
  expiresAt: "2026-12-11T12:05:00Z",
};

function tool(name: string, readOnly = true): ToolDescriptor {
  return { name, description: name, inputSchema: { type: "object" }, readOnly };
}

function setup(
  options: { runs?: RunToken[]; fail?: boolean; listFails?: boolean; source?: ToolSource } = {},
) {
  const calls: { principal: Principal; tool: string; args: unknown }[] = [];
  const audit: AuditEntry[] = [];
  const linear: ToolSource = {
    name: "linear",
    listTools: async () => {
      if (options.listFails) throw new Error("linear down");
      return [tool("get_issue"), tool("save_issue", false), tool("list_teams")];
    },
    call: async (principal, name, args) => {
      calls.push({ principal, tool: name, args });
      if (options.fail) throw Object.assign(new Error("linear down"), { code: 403 });
      return { title: "Fix login" };
    },
    label: (_principal, _tool, result) => [
      {
        path: "/title",
        value: (result as { title: string }).title,
        label: {
          source: "linear",
          readers: { kind: "workspace", workspace: { platform: "slack", workspaceId: "T1" } },
          trusted: false,
        },
      },
    ],
  };
  const sentry: ToolSource = {
    name: "sentry",
    listTools: async () => [tool("get_replay")],
    call: async () => ({}),
    label: () => [],
  };
  const log = vi.fn<NonNullable<GatewayConfig["log"]>>();
  const runs = new Map((options.runs ?? [token]).map((run) => [run.runId, run]));
  const gateway = createGateway({
    sources: [options.source ?? linear, sentry],
    runs: { get: async (runId) => runs.get(runId) },
    audit: { record: async (entry) => void audit.push(entry) },
    excluded: ["sentry__get_replay"],
    now: () => NOW,
    log,
  });
  return { gateway, calls, audit, log };
}

const getIssue = { name: "linear__get_issue", args: { id: "NIC-1" } };

describe("the tool gateway", () => {
  it("offers only read-only, listed, not-excluded tools, named by source", async () => {
    const { gateway } = setup();
    const names = (await gateway.listTools(token)).map((offered) => offered.name);
    expect(names).toEqual(["linear__get_issue"]);
  });

  it("lists a source's tools once for a run, and checks each call against them (NIC-2656)", async () => {
    let lists = 0;
    const source: ToolSource = {
      name: "linear",
      listTools: async () => {
        lists++;
        return [tool("get_issue"), tool("list_teams")];
      },
      call: async () => ({}),
      label: () => [],
    };
    const { gateway } = setup({ source });
    await gateway.listTools(token);
    expect(await gateway.call(token, getIssue)).toMatchObject({ ok: true });
    expect(await gateway.call(token, getIssue)).toMatchObject({ ok: true });
    expect(await gateway.call(token, { name: "linear__list_teams", args: {} })).toMatchObject({
      error: { code: "tool-not-allowed" },
    });
    expect(lists).toBe(1);
    // Another token of the same run has no list yet.
    await gateway.call({ ...token }, getIssue);
    expect(lists).toBe(2);
  });

  it("tells the model to have the asker connect again when their sign-in stops working (NIC-2401)", async () => {
    let connected = true;
    const logs: string[] = [];
    const crm: ToolSource = {
      name: "crm",
      listTools: async () => {
        if (!connected) throw new NotConnectedError("crm");
        return [tool("find")];
      },
      call: async () => {
        connected = false;
        throw new NotConnectedError("crm");
      },
      label: () => [],
    };
    const run = { ...token, allowedTools: ["crm__find"] };
    const gateway = createGateway({
      sources: [crm],
      runs: { get: async () => run },
      audit: { record: async () => undefined },
      excluded: [],
      now: () => NOW,
      log: (message) => logs.push(message),
    });
    // The first call hears of it from the source, the second before anything is sent.
    for (let i = 0; i < 2; i += 1) {
      expect(await gateway.call(run, { name: "crm__find", args: {} })).toEqual({
        ok: false,
        error: {
          code: "tool-failed",
          message:
            "The tool crm__find failed: the asker's sign-in to `crm` is missing or no longer works. Tell them to run `/coworker connect crm`.",
        },
      });
    }
    // It isn't a source that couldn't be reached: the turn's note names what isn't connected.
    expect(await gateway.listTools(run)).toEqual([]);
    expect(gateway.unanswered(run)).toEqual([]);
    expect(logs).toEqual([]);
  });

  it("still offers other sources' tools when one source fails to list", async () => {
    const source = (name: string, listTools: ToolSource["listTools"]): ToolSource => ({
      name,
      listTools,
      call: async () => ({}),
      label: () => [],
    });
    const run = { ...token, allowedTools: ["linear__get_issue", "sentry__get_issue"] };
    const logs: { message: string; detail: Readonly<Record<string, unknown>> }[] = [];
    const gateway = createGateway({
      sources: [
        source("linear", async () => {
          // As the MCP transport throws a refused request: the HTTP status in `code`, its body in the message.
          throw Object.assign(new Error("Streamable HTTP error: lin_secret is revoked"), {
            code: 401,
          });
        }),
        source("sentry", async () => [tool("get_issue")]),
      ],
      runs: { get: async () => run },
      audit: { record: async () => undefined },
      excluded: [],
      now: () => NOW,
      log: (message, detail) => logs.push({ message, detail }),
    });
    const names = (await gateway.listTools(run)).map((offered) => offered.name);
    expect(names).toEqual(["sentry__get_issue"]);
    // The failure is logged by source and kind, never with its message (NIC-1678).
    expect(logs).toEqual([
      {
        message: "coworker: a tool source failed to list its tools",
        detail: { source: "linear", error: "Error", code: 401 },
      },
    ]);
    // The turn can name it (NIC-2243), when the run lists one of its tools.
    expect(gateway.unanswered(run)).toEqual([{ name: "linear", refused: false }]);
    const other = { ...run, allowedTools: ["sentry__get_issue"] };
    expect(gateway.unanswered(other)).toEqual([]);
  });

  describe("tools the run lists that the source can't offer (NIC-2225)", () => {
    const message = "coworker: tools in allowedTools weren't offered for a question";

    function logging(tools: ToolDescriptor[], options: Partial<GatewayConfig> = {}) {
      const logs: { message: string; detail: Readonly<Record<string, unknown>> }[] = [];
      const run = {
        ...token,
        allowedTools: ["github__get_issue", "github__add_star", "github__list_issues"],
      };
      const github: ToolSource = {
        name: "github",
        listTools: async () => tools,
        call: async () => ({}),
        label: () => [],
      };
      const gateway = createGateway({
        sources: [github],
        runs: { get: async () => run },
        audit: { record: async () => undefined },
        excluded: [],
        now: () => NOW,
        log: (text, detail) => logs.push({ message: text, detail }),
        ...options,
      });
      return { gateway, run, logs };
    }
    const listed = [
      tool("issue_read"),
      tool("x".repeat(129)),
      tool("list_issues"),
      tool("add_star", false),
      tool("delete_file", false),
    ];

    it("logs them when a turn lists its tools and not on a call, with why and the names that would work", async () => {
      const { gateway, run, logs } = logging(listed);
      const names = (await gateway.listTools(run)).map((offered) => offered.name);
      await gateway.call(run, { name: "github__list_issues", args: {} });
      expect(names).toEqual(["github__list_issues"]);
      expect(logs).toEqual([
        {
          message,
          detail: {
            source: "github",
            notListedForAsker: ["github__get_issue"],
            notMarkedReadOnly: ["github__add_star"],
            readOnlyTools: ["github__issue_read", "github__list_issues"],
          },
        },
      ]);
    });

    it("leaves out a write that `writes` gives to someone else, and an excluded tool", async () => {
      const { gateway, run, logs } = logging(listed, {
        excluded: ["github__get_issue"],
        writes: {
          allow: [{ tool: "github__add_star", people: ["U-ben"] }],
          decide: () => ({ outcome: "refuse", reason: "a write" }),
          actions: {} as WriteHold["actions"],
          approvalMinutes: 60,
        },
      });
      await gateway.listTools(run);
      expect(logs).toEqual([]);
    });

    it("says nothing when the source lists no tools, as for a person who hasn't connected", async () => {
      const { gateway, run, logs } = logging([]);
      await gateway.listTools(run);
      expect(logs).toEqual([]);
    });
  });

  it("logs a source's network failure by its code, and no code that isn't a name (NIC-1679)", async () => {
    const logs: unknown[] = [];
    const failing = (error: unknown): ToolSource => ({
      name: "linear",
      listTools: async () => {
        throw error;
      },
      call: async () => ({}),
      label: () => [],
    });
    for (const error of [
      // As Node's fetch throws when the source can't be reached.
      new TypeError("fetch failed", {
        cause: Object.assign(new Error("connect"), { code: "ECONNREFUSED" }),
      }),
      // A TLS failure's code can be long.
      new TypeError("fetch failed", {
        cause: { code: "ERR_SSL_TLSV13_ALERT_CERTIFICATE_REQUIRED" },
      }),
      Object.assign(new Error("odd"), {
        code: "token lin_secret refused",
        cause: { code: "lin_secret" },
      }),
    ]) {
      const gateway = createGateway({
        sources: [failing(error)],
        runs: { get: async () => token },
        audit: { record: async () => undefined },
        excluded: [],
        now: () => NOW,
        log: (message, detail) => logs.push(detail),
      });
      await gateway.listTools(token);
    }
    expect(logs).toEqual([
      { source: "linear", error: "TypeError", cause: "ECONNREFUSED" },
      { source: "linear", error: "TypeError", cause: "ERR_SSL_TLSV13_ALERT_CERTIFICATE_REQUIRED" },
      { source: "linear", error: "Error" },
    ]);
  });

  it("calls the source as the run's principal and returns its labels", async () => {
    const { gateway, calls, audit } = setup();
    const result = await gateway.call(token, getIssue);
    expect(result).toMatchObject({ ok: true, fields: [{ path: "/title", value: "Fix login" }] });
    expect(calls).toEqual([{ principal: ana, tool: "get_issue", args: { id: "NIC-1" } }]);
    expect(audit).toEqual([
      {
        at: NOW.toISOString(),
        runId: "run-1",
        personId: "p-ana",
        tool: "linear__get_issue",
        argNames: ["id"],
        outcome: "ok",
        resultBytes: 21,
      },
    ]);
  });

  it.each([
    ["a run the gateway has no record of", { ...token, runId: "run-2" }],
    ["an expired run", { ...token, expiresAt: "2026-12-11T12:00:00Z" }],
    ["another person on the token", { ...token, principal: { ...ana, personId: "p-ben" } }],
    [
      "another chat account on the token",
      { ...token, principal: { ...ana, chat: { ...ana.chat, userId: "U-ben" } } },
    ],
    ["more tools on the token", { ...token, allowedTools: [...token.allowedTools, "x"] }],
    ["a later expiry on the token", { ...token, expiresAt: "2026-12-12T12:00:00Z" }],
  ])("refuses %s", async (_case, given) => {
    const expired = { ...token, expiresAt: "2026-12-11T12:00:00Z" };
    const { gateway, calls, audit } = setup({
      runs: [_case === "an expired run" ? expired : token],
    });
    expect(await gateway.call(given, getIssue)).toMatchObject({
      ok: false,
      error: { code: "token-invalid" },
    });
    expect(await gateway.listTools(given)).toEqual([]);
    expect(calls).toEqual([]);
    expect(audit[0]).toMatchObject({ outcome: "token-invalid", runId: given.runId });
  });

  it("refuses a stored run with an unreadable expiry", async () => {
    const bad = { ...token, expiresAt: "soon" };
    const { gateway } = setup({ runs: [bad] });
    expect(await gateway.call(bad, getIssue)).toMatchObject({ error: { code: "token-invalid" } });
  });

  it.each([
    ["a tool that isn't read-only, even when listed", "linear__save_issue"],
    ["a read-only tool the run doesn't list", "linear__list_teams"],
    ["an excluded tool, even when listed", "sentry__get_replay"],
    ["a tool without its source's prefix", "get_issue"],
    ["an unknown source", "github__get_issue"],
  ])("refuses %s", async (_case, name) => {
    const { gateway, calls, audit } = setup();
    expect(await gateway.call(token, { name, args: {} })).toMatchObject({
      ok: false,
      error: { code: "tool-not-allowed" },
    });
    expect(calls).toEqual([]);
    expect(audit[0]).toMatchObject({ outcome: "tool-not-allowed", personId: "p-ana" });
  });

  it.each([null, "NIC-1", ["NIC-1"]])(
    "refuses arguments that aren't an object: %j",
    async (args) => {
      const { gateway, calls } = setup();
      expect(await gateway.call(token, { name: "linear__get_issue", args })).toMatchObject({
        error: { code: "invalid-arguments" },
      });
      expect(calls).toEqual([]);
    },
  );

  it("reports a source failure without its message, audits it and logs its kind (NIC-2573)", async () => {
    const { gateway, audit, log } = setup({ fail: true });
    const result = await gateway.call(token, getIssue);
    expect(result).toEqual({
      ok: false,
      error: { code: "tool-failed", message: "The tool linear__get_issue failed." },
    });
    expect(audit[0]).toMatchObject({ outcome: "tool-failed" });
    const detail = { tool: "linear__get_issue", error: "Error", code: 403 };
    expect(log.mock.calls).toEqual([["coworker: a tool call failed", detail]]);
  });

  it("tells the model when the source answered with an error, without its text (NIC-2589)", async () => {
    const source = createMcpSource({
      name: "linear",
      connect: async () => ({
        listTools: async () => ({
          tools: [{ name: "get_issue", inputSchema: {}, annotations: { readOnlyHint: true } }],
        }),
        callTool: async () => ({
          isError: true,
          content: [{ type: "text", text: "No issue NIC-1" }],
        }),
        close: async () => {},
      }),
      label: () => [],
    });
    const { gateway, audit } = setup({ source });
    const result = await gateway.call(token, getIssue);
    expect(result).toMatchObject({
      error: {
        code: "tool-failed",
        message: expect.stringContaining(
          "the item may not exist, a value may be wrong, or the source may not allow it",
        ),
      },
    });
    expect(JSON.stringify(result)).not.toContain("No issue");
    expect(audit[0]).toMatchObject({ outcome: "tool-failed" });
  });

  it("fails a read whose audit row can't be written (NIC-2591)", async () => {
    const gateway = createGateway({
      sources: [
        {
          name: "linear",
          listTools: async () => [tool("get_issue")],
          call: async () => ({}),
          label: () => [],
        },
      ],
      runs: { get: async () => token },
      audit: {
        record: async () => {
          throw new Error("database down");
        },
      },
      excluded: [],
      now: () => NOW,
    });
    await expect(gateway.call(token, getIssue)).rejects.toThrow("database down");
  });

  it("audits a call whose source can't list its tools", async () => {
    const { gateway, calls, audit, log } = setup({ listFails: true });
    expect(await gateway.call(token, getIssue)).toMatchObject({ error: { code: "tool-failed" } });
    const detail = { source: "linear", error: "Error" };
    expect(log.mock.calls).toEqual([["coworker: a tool call failed", detail]]);
    expect(calls).toEqual([]);
    expect(audit[0]).toMatchObject({ outcome: "tool-failed", tool: "linear__get_issue" });
  });

  it("never logs argument values", async () => {
    const { gateway, audit } = setup();
    await gateway.call(token, { name: "linear__get_issue", args: { id: "secret-value" } });
    expect(JSON.stringify(audit)).not.toContain("secret-value");
  });
});

describe("checking arguments against the tool's schema", () => {
  const schema = {
    type: "object",
    properties: {
      id: { type: "string", pattern: "^NIC-\\d+$" },
      limit: { type: "integer", maximum: 50 },
    },
    required: ["id"],
  };

  it("accepts arguments that match, extra keys included unless the schema forbids them", () => {
    expect(checkArguments({ type: "object" }, { anything: 1 })).toEqual({ kind: "ok" });
    expect(checkArguments(schema, { id: "NIC-1", extra: true })).toEqual({ kind: "ok" });
  });

  const problemsOf = (inputSchema: Record<string, unknown>, args: Record<string, unknown>) => {
    const checked = checkArguments(inputSchema, args);
    return checked.kind === "mismatch" ? checked.problems : checked.kind;
  };

  it("names where each problem is and the rule it breaks, without the values", () => {
    const problems = problemsOf(schema, { id: "secret-value", limit: 99 });
    expect(problems).toBe(
      'id: breaks the schema\'s "pattern" rule; limit: breaks the schema\'s "maximum" rule',
    );
    expect(problemsOf(schema, {})).toBe('(the arguments): is missing "id"');
  });

  it("hides keys in the arguments that the schema doesn't name", () => {
    const map = {
      type: "object",
      properties: { m: { type: "object", additionalProperties: { type: "number" } } },
    };
    expect(problemsOf(map, { m: { "ssn-123-45-6789": "v" } })).toBe(
      'm.<key>: breaks the schema\'s "type" rule',
    );
    expect(
      problemsOf({ type: "object", additionalProperties: false }, { "user@example.com": 1 }),
    ).toBe("<key>: is not allowed");
    expect(problemsOf(map, { m: { "4111111111111111": "v" } })).toBe(
      'm.<key>: breaks the schema\'s "type" rule',
    );
    const list = {
      type: "object",
      properties: { l: { type: "array", items: { type: "number" } } },
    };
    expect(problemsOf(list, { l: [1, "x"] })).toBe('l.1: breaks the schema\'s "type" rule');
  });

  it("reads the schema forms MCP tools use", () => {
    const either = {
      type: "object",
      properties: { id: { type: "string" }, name: { type: "string" } },
      oneOf: [{ required: ["id"] }, { required: ["name"] }],
    };
    expect(checkArguments(either, { id: "x" })).toEqual({ kind: "ok" });
    expect(checkArguments(either, {}).kind).toBe("mismatch");
    expect(checkArguments({ type: "object", required: ["a"] }, {}).kind).toBe("mismatch");
    const defined = {
      $schema: "http://json-schema.org/draft-07/schema#",
      type: "object",
      properties: { a: { $ref: "#/definitions/E" }, b: { $ref: "#/properties/a" } },
      definitions: { E: { enum: ["x", "y"] } },
    };
    expect(checkArguments(defined, { a: "x", b: "y" })).toEqual({ kind: "ok" });
    expect(problemsOf(defined, { b: "z" })).toBe('b: breaks the schema\'s "enum" rule');
  });

  it("names at most three problems", () => {
    const four = {
      type: "object",
      properties: {
        a: { type: "string" },
        b: { type: "string" },
        c: { type: "string" },
        d: { type: "string" },
      },
    };
    expect(problemsOf(four, { a: 1, b: 1, c: 1, d: 1 })).toMatch(/; and 1 more$/);
  });

  it("can't read a schema that refers to another document", () => {
    expect(
      checkArguments({ type: "object", properties: { a: { $ref: "https://x.test/a" } } }, { a: 1 }),
    ).toEqual({ kind: "unreadable-schema" });
  });

  it("sends nothing to the source when the arguments don't match, or the schema can't be read", async () => {
    const calls: unknown[] = [];
    const audit: AuditEntry[] = [];
    const linear: ToolSource = {
      name: "linear",
      listTools: async () => [
        { name: "get_issue", description: "", inputSchema: schema, readOnly: true },
        {
          name: "odd",
          description: "",
          inputSchema: { type: "object", properties: { a: { $ref: "https://x.test/a" } } },
          readOnly: true,
        },
      ],
      call: async (_principal, _tool, args) => {
        calls.push(args);
        return {};
      },
      label: () => [],
    };
    const run = { ...token, allowedTools: ["linear__get_issue", "linear__odd"] };
    const gateway = createGateway({
      sources: [linear],
      runs: { get: async () => run },
      audit: { record: async (entry) => void audit.push(entry) },
      excluded: [],
      now: () => NOW,
    });

    expect(await gateway.call(run, { name: "linear__get_issue", args: { id: 7 } })).toMatchObject({
      ok: false,
      error: { code: "invalid-arguments" },
    });
    expect(await gateway.call(run, { name: "linear__odd", args: { a: 1 } })).toMatchObject({
      ok: false,
      error: { code: "tool-failed" },
    });
    expect(calls).toEqual([]);
    expect(audit.map((entry) => entry.outcome)).toEqual(["invalid-arguments", "tool-failed"]);
    expect((await gateway.call(run, { name: "linear__get_issue", args: { id: "NIC-7" } })).ok).toBe(
      true,
    );
    expect(calls).toEqual([{ id: "NIC-7" }]);
  });
});
