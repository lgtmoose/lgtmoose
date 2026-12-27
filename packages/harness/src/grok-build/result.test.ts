import { describe, expect, it } from "vitest";
import {
  classifyGrokBuildFailure,
  grokBuildUsage,
  findGrokBuildResult,
  isGrokBuildKeyRefusal,
} from "./result.js";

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

/** What the CLI writes to stderr when it refuses its key, as its bundled code writes it. */
const INVALID_KEY_STDERR =
  "\u001b[33m⚠ Warning: The provided API key is invalid.\u001b[0m\n" +
  "The API key was loaded from the GROK_BUILD_API_KEY or CURSOR_API_KEY environment variable.\n" +
  "Please check you have the right key, create a new one, or authenticate without it.\n";
const NO_AUTH_STDERR =
  "Error: Authentication required. Run 'agent login', pass --api-key/--auth-token, or set CURSOR_API_KEY/CURSOR_AUTH_TOKEN.\n";

describe("classifyGrokBuildFailure's reset (NIC-2616)", () => {
  it.each([
    ["It resets in 5 days.", 5 * 86_400],
    ["It resets in 1 day.", 86_400],
    ["It resets in 3 hours.", 3 * 3600],
    ["It resets in 1 hour.", 3600],
    ["It resets in 45 minutes.", 45 * 60],
    ["It resets in 1 minute.", 60],
    ["It resets soon.", undefined],
    ["It resets in 5 daylight hours.", undefined],
  ])("reads %j", (reset, seconds) => {
    expect(classifyGrokBuildFailure(`Weekly usage limit reached. ${reset} Buy credits.`)).toEqual({
      kind: "plan_limit",
      ...(seconds === undefined ? {} : { retryAfterSeconds: seconds }),
    });
  });
});

describe("isGrokBuildKeyRefusal", () => {
  it("matches the CLI's refusals of its key", () => {
    expect(isGrokBuildKeyRefusal(INVALID_KEY_STDERR)).toBe(true);
    expect(isGrokBuildKeyRefusal(NO_AUTH_STDERR)).toBe(true);
    expect(isGrokBuildKeyRefusal(`warning: update available\n${NO_AUTH_STDERR}`)).toBe(true);
  });

  it.each([
    "",
    "segfault",
    "Authentication required. Run agent login or set CURSOR_API_KEY.",
    "Error: authentication required for the MCP server",
    "Invalid API key",
    "The provided API key is valid",
    "Error: [unauthenticated] token revoked",
  ])("doesn't match %j", (stderr) => {
    expect(isGrokBuildKeyRefusal(stderr)).toBe(false);
  });
});
