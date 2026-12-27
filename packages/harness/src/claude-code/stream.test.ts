import { describe, expect, it } from "vitest";
import { addUsage, withEarlierUsage } from "../usage.js";
import { HarnessError } from "../harness.js";
import { findResult, isAuthRetry, outputOf, requestsOf, usageOf } from "./stream.js";

describe("findResult", () => {
  it("finds the last result event and skips other lines", () => {
    const stdout = [
      '{"type":"system","subtype":"init"}',
      "not json",
      '{"type":"result","subtype":"success","result":"first"}',
      '{"type":"result","subtype":"success","result":"last"}',
      "",
    ].join("\n");
    expect(findResult(stdout)?.result).toBe("last");
  });

  it("returns undefined without a result", () => {
    expect(findResult('{"type":"system"}\n')).toBeUndefined();
  });
});

describe("outputOf", () => {
  it("prefers structured output", () => {
    expect(outputOf({ type: "result", subtype: "success", structured_output: { a: 1 } })).toEqual({
      ok: true,
      value: { a: 1 },
    });
  });

  it("parses plain or fenced JSON text", () => {
    expect(outputOf({ type: "result", subtype: "success", result: "[1]" })).toEqual({
      ok: true,
      value: [1],
    });
    expect(outputOf({ type: "result", subtype: "success", result: "```\n{}\n```" })).toEqual({
      ok: true,
      value: {},
    });
  });

  it("reports empty or broken answers", () => {
    expect(outputOf({ type: "result", subtype: "success", result: " " }).ok).toBe(false);
    expect(outputOf({ type: "result", subtype: "success", result: "{" }).ok).toBe(false);
  });
});

describe("usage", () => {
  it("maps the CLI's fields", () => {
    expect(
      usageOf({
        type: "result",
        subtype: "success",
        total_cost_usd: 0.1,
        usage: { input_tokens: 1, output_tokens: 2 },
      }),
    ).toEqual({ inputTokens: 1, outputTokens: 2, costUsd: 0.1 });
  });

  it("adds attempts, leaving unreported fields unset", () => {
    expect(addUsage({ inputTokens: 1, costUsd: 0.5 }, { inputTokens: 2 })).toEqual({
      inputTokens: 3,
      costUsd: 0.5,
    });
  });
});

describe("requestsOf (NIC-2612)", () => {
  const answer = (id: string, usage: object, model = "claude-sonnet-5-6") =>
    JSON.stringify({ type: "assistant", message: { id, model, usage } });
  const lines = [
    '{"type":"system","subtype":"init"}',
    answer("m1", { input_tokens: 3, cache_creation_input_tokens: 1000 }),
    answer("m1", { input_tokens: 3, cache_creation_input_tokens: 1000 }),
    '{"type":"user","message":{"content":"an \\"assistant\\" quoted"}}',
    answer("m2", { input_tokens: 1, cache_read_input_tokens: 1000, output_tokens: 9 }),
  ];
  // What Claude Code 2.1.332 prints itself when a limit ends the run.
  const synthetic = answer("x", { input_tokens: 0, cache_read_input_tokens: 0 }, "<synthetic>");

  it("counts each answer once, with the first and largest request's input", () => {
    const expected = { modelCalls: 2, firstRequestTokens: 1003, largestContextTokens: 1003 };
    expect(requestsOf(lines)).toEqual(expected);
    expect(requestsOf([...lines, synthetic])).toEqual(expected);
  });

  it("takes the larger size when an answer's blocks disagree", () => {
    const blocks = [answer("m1", { input_tokens: 9 }), answer("m1", { input_tokens: 4 })];
    expect(requestsOf(blocks)).toMatchObject({ modelCalls: 1, largestContextTokens: 9 });
  });

  it("says nothing it wasn't told", () => {
    expect(requestsOf(['{"type":"assistant","message":{"content":[]}}', synthetic])).toEqual({});
    expect(requestsOf([...lines, answer("m3", { input_tokens: 0 })])).toEqual({ modelCalls: 3 });
  });

  it("goes beside the result's usage, and never stands in for one", () => {
    const result = (usage: object) =>
      [...lines, JSON.stringify({ type: "result", subtype: "success", ...usage })].join("\n");
    expect(usageOf(findResult(result({ usage: { input_tokens: 4 } }))!)).toEqual({
      inputTokens: 4,
      modelCalls: 2,
      firstRequestTokens: 1003,
      largestContextTokens: 1003,
    });
    expect(usageOf(findResult(result({}))!)).toEqual({});
  });
});

describe("requests over two attempts (NIC-2612)", () => {
  const first = {
    inputTokens: 1,
    modelCalls: 4,
    firstRequestTokens: 100,
    largestContextTokens: 900,
  };
  const second = {
    inputTokens: 2,
    modelCalls: 2,
    firstRequestTokens: 500,
    largestContextTokens: 600,
  };

  it("adds the calls, keeps the first request and takes the larger context", () => {
    expect(addUsage(first, second)).toEqual({
      inputTokens: 3,
      modelCalls: 6,
      firstRequestTokens: 100,
      largestContextTokens: 900,
    });
  });

  it("leaves out what only one of them reported", () => {
    expect(addUsage(first, { inputTokens: 2 })).toEqual({
      inputTokens: 3,
      firstRequestTokens: 100,
    });
    expect(addUsage({ inputTokens: 2 }, second)).toEqual({ inputTokens: 4 });
  });

  it("takes the later turn's when the earlier one reported no usage", () => {
    expect(addUsage({}, second)).toEqual(second);
  });

  it("keeps the earlier turn's when the later one failed with no usage", () => {
    const failed = withEarlierUsage(new HarnessError("timeout", "Timed out."), first);
    expect(failed).toMatchObject({ kind: "timeout", usage: first });
  });
});

describe("isAuthRetry", () => {
  it("spots retries caused by the credential", () => {
    expect(
      isAuthRetry('{"type":"system","subtype":"api_retry","error":"authentication_failed"}'),
    ).toBe(true);
    expect(isAuthRetry('{"type":"system","subtype":"api_retry","error":"overloaded"}')).toBe(false);
    expect(isAuthRetry("garbage")).toBe(false);
  });
});
