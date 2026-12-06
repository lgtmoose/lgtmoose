import { describe, expect, it } from "vitest";
import { grokBuildUsage, findGrokBuildResult } from "./result.js";

describe("findGrokBuildResult", () => {
  it("reads the result object and ignores unknown fields and other lines", () => {
    const stdout = [
      "warning: something",
      JSON.stringify({ type: "result", subtype: "success", result: "{}", extra: 1 }),
      "",
    ].join("\n");
    expect(findGrokBuildResult(stdout)).toEqual({
      type: "result",
      subtype: "success",
      result: "{}",
    });
  });

  it("returns undefined without a result object", () => {
    expect(findGrokBuildResult("")).toBeUndefined();
    expect(findGrokBuildResult('{"type":"assistant"}\nnot json')).toBeUndefined();
  });
});

describe("grokBuildUsage", () => {
  it("maps the camelCase token counts", () => {
    expect(
      grokBuildUsage({
        type: "result",
        subtype: "success",
        usage: { inputTokens: 1, outputTokens: 2, cacheReadTokens: 3 },
      }),
    ).toEqual({ inputTokens: 1, outputTokens: 2, cacheReadTokens: 3 });
    expect(grokBuildUsage(undefined)).toEqual({});
  });
});
