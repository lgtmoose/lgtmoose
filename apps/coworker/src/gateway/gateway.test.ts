import { describe, expect, it } from "vitest";

import type { Principal, RunToken, ToolDescriptor } from "../contracts/index.js";
import { checkArguments, createGateway, type AuditEntry, type ToolSource } from "./index.js";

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

function setup(options: { runs?: RunToken[]; fail?: boolean; listFails?: boolean } = {}) {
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
      if (options.fail) throw new Error("linear down");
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
  const runs = new Map((options.runs ?? [token]).map((run) => [run.runId, run]));
  const gateway = createGateway({
    sources: [linear, sentry],
    runs: { get: async (runId) => runs.get(runId) },
    audit: { record: async (entry) => void audit.push(entry) },
    excluded: ["sentry__get_replay"],
    now: () => NOW,
  });
  return { gateway, calls, audit };
}

const getIssue = { name: "linear__get_issue", args: { id: "NIC-1" } };

describe("the tool gateway", () => {
  it("offers only read-only, listed, not-excluded tools, named by source", async () => {
    const { gateway } = setup();
    const names = (await gateway.listTools(token)).map((offered) => offered.name);
    expect(names).toEqual(["linear__get_issue"]);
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

  it("reports a source failure without its message, and audits it", async () => {
    const { gateway, audit } = setup({ fail: true });
    const result = await gateway.call(token, getIssue);
    expect(result).toEqual({
      ok: false,
      error: { code: "tool-failed", message: "The tool linear__get_issue failed." },
    });
    expect(audit[0]).toMatchObject({ outcome: "tool-failed" });
  });

  it("audits a call whose source can't list its tools", async () => {
    const { gateway, calls, audit } = setup({ listFails: true });
    expect(await gateway.call(token, getIssue)).toMatchObject({ error: { code: "tool-failed" } });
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

  it("names where each problem is, without the values", () => {
    const checked = checkArguments(schema, { id: "secret-value", limit: 99 });
    expect(checked.kind).toBe("mismatch");
    const problems = checked.kind === "mismatch" ? checked.problems : "";
    expect(problems).toMatch(/^id: .*; limit: Too big/);
    expect(problems).not.toContain("secret-value");
    expect(checkArguments({ type: "object", additionalProperties: false }, { b: "x" })).toEqual({
      kind: "mismatch",
      problems: '(the arguments): Unrecognized key: "b"',
    });
  });

  // Built from text: a literal object with a `then` key reads as a promise to the linter.
  const conditional = JSON.parse('{"type":"object","if":{},"then":{}}') as Record<string, unknown>;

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
    expect(checkArguments(four, { a: 1, b: 1, c: 1, d: 1 })).toMatchObject({
      problems: expect.stringMatching(/; and 1 more$/),
    });
  });

  it("can't read a schema with conditions or an external reference", () => {
    expect(checkArguments(conditional, {})).toEqual({ kind: "unreadable-schema" });
    expect(
      checkArguments({ type: "object", properties: { a: { $ref: "https://x.test/a" } } }, {}),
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
          inputSchema: conditional,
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
    expect(await gateway.call(run, { name: "linear__odd", args: {} })).toMatchObject({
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
