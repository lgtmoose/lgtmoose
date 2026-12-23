import { describe, expect, it } from "vitest";
import { classifyFailure } from "../limits.js";
import { BWRAP_REFUSED, codexCommand } from "../testing/fake-codex.js";
import { parseCodexEvents } from "./stream.js";

const jsonl = (...events: unknown[]) => events.map((event) => JSON.stringify(event)).join("\n");

describe("parseCodexEvents", () => {
  it("reads the thread, the last agent message and the usage", () => {
    const run = parseCodexEvents(
      jsonl(
        { type: "thread.started", thread_id: "t-1" },
        { type: "turn.started" },
        { type: "item.completed", item: { id: "0", type: "reasoning", text: "thinking" } },
        { type: "item.completed", item: { id: "1", type: "agent_message", text: "first" } },
        { type: "item.completed", item: { id: "2", type: "agent_message", text: '{"ok":true}' } },
        {
          type: "turn.completed",
          usage: { input_tokens: 10, cached_input_tokens: 4, output_tokens: 3 },
        },
      ),
    );
    expect(run).toEqual({
      threadId: "t-1",
      lastMessage: '{"ok":true}',
      completed: true,
      items: expect.any(Array),
      usage: { inputTokens: 6, outputTokens: 3, cacheReadTokens: 4 },
    });
  });

  it.each([
    [
      { input_tokens: 100, cached_input_tokens: 40 },
      { inputTokens: 60, cacheReadTokens: 40 },
    ],
    [{ input_tokens: 100 }, { inputTokens: 100 }],
    [
      { input_tokens: 10, cached_input_tokens: 25 },
      { inputTokens: 0, cacheReadTokens: 25 },
    ],
    [{ cached_input_tokens: 40 }, { cacheReadTokens: 40 }],
    // Written to the cache: in the input too, and priced apart (NIC-1613).
    [
      { input_tokens: 100, cached_input_tokens: 40, cache_write_input_tokens: 50 },
      { inputTokens: 10, cacheReadTokens: 40, cacheWriteTokens: 50 },
    ],
    [
      { input_tokens: 100, cache_write_input_tokens: 60 },
      { inputTokens: 40, cacheWriteTokens: 60 },
    ],
    [
      { input_tokens: 100, cached_input_tokens: 40, cache_write_input_tokens: 0 },
      { inputTokens: 60, cacheReadTokens: 40, cacheWriteTokens: 0 },
    ],
  ])("reports input %j without the cached parts as %j", (usage, expected) => {
    const run = parseCodexEvents(jsonl({ type: "turn.completed", usage }));
    expect(run.usage).toEqual(expected);
  });

  it("takes the last turn.completed's usage: each is the thread's running total", () => {
    const run = parseCodexEvents(
      jsonl(
        { type: "turn.completed", usage: { input_tokens: 10, output_tokens: 3 } },
        { type: "turn.completed", usage: { input_tokens: 25, output_tokens: 7 } },
      ),
    );
    expect(run.usage).toEqual({ inputTokens: 25, outputTokens: 7 });
  });

  it("takes the failure from turn.failed, and ignores reconnect notices", () => {
    const run = parseCodexEvents(
      jsonl(
        { type: "error", message: "Reconnecting... 2/5 (stream disconnected)" },
        { type: "turn.failed", error: { message: "You've hit your usage limit." } },
      ),
    );
    expect(run.failure).toBe("You've hit your usage limit.");
    expect(run.completed).toBe(false);
  });

  it("falls back to the last error event when no turn ended, and skips junk lines", () => {
    const run = parseCodexEvents(
      `not json\n${jsonl({ type: "error", message: "unexpected status 401 Unauthorized" }, [1, 2])}`,
    );
    expect(run.failure).toBe("unexpected status 401 Unauthorized");
  });
});

describe("parseCodexEvents on a sandbox that can't start (NIC-2151)", () => {
  const sandboxFailure = (...events: unknown[]) =>
    parseCodexEvents(jsonl(...events)).sandboxFailure;

  it("reports bwrap's error when every command failed on it", () => {
    expect(
      sandboxFailure(
        codexCommand("cat a.ts", BWRAP_REFUSED, 1),
        codexCommand("grep x a.ts", BWRAP_REFUSED, 1),
      ),
    ).toBe(BWRAP_REFUSED.trim());
  });

  it("reports bwrap's other start failures", () => {
    const error = "bwrap: setting up uid map: Permission denied";
    expect(sandboxFailure(codexCommand("cat a.ts", `${error}\n`, 1))).toBe(error);
  });

  it.each([
    ["no command", []],
    ["a grep with no match", [codexCommand("grep nope a.ts", "", 1)]],
    ["a missing file", [codexCommand("cat b.ts", "cat: b.ts: No such file or directory\n", 1)]],
    ["a file that holds the text", [codexCommand("cat notes.md", BWRAP_REFUSED, 0)]],
    [
      "a failing command that prints the text while another works",
      [codexCommand("cat a.ts", "a\n", 0), codexCommand("cat notes.md b.ts", BWRAP_REFUSED, 1)],
    ],
    [
      "a failing search that finds the text in a file",
      [codexCommand("grep -rn bwrap . b", `notes.md:1:${BWRAP_REFUSED}`, 2)],
    ],
  ])("reports nothing for %s", (_name, events) => {
    expect(sandboxFailure(...events)).toBeUndefined();
  });
});

it("keeps each item once, a command still running when the turn ends included (NIC-2141)", () => {
  const first = { id: "0", type: "command_execution", command: "cat a.ts" };
  const second = { id: "1", type: "command_execution", command: "cat b.ts" };
  const { items } = parseCodexEvents(
    jsonl(
      { type: "item.started", item: first },
      { type: "item.completed", item: { ...first, exit_code: 0 } },
      { type: "item.started", item: second },
    ),
  );
  expect(items).toEqual([{ ...first, exit_code: 0 }, second]);
});

describe("classifyFailure", () => {
  it.each([
    ["You’ve hit your usage limit. Upgrade to Plus to continue using Codex", "plan_limit"],
    ["You hit your spend cap set in your workspace.", "plan_limit"],
    ["Quota exceeded. Check your plan and billing details.", "plan_limit"],
    ["error code: usage_not_included", "plan_limit"],
    ["exceeded retry limit, last status: 429 Too Many Requests", "rate_limit"],
    ["Rate limit reached for requests", "rate_limit"],
    ["unexpected status 401 Unauthorized", "auth"],
    ["Incorrect API key provided", "auth"],
    ["sandbox error: denied", undefined],
  ])("classifies %j as %s", (message, kind) => {
    expect(classifyFailure(message)?.kind).toBe(kind);
  });

  it("reads when to try again", () => {
    expect(classifyFailure("429 rate limit. Please try again in 2m")).toEqual({
      kind: "rate_limit",
      retryAfterSeconds: 120,
    });
    expect(
      classifyFailure("You've hit your usage limit. Try again at Nov 14, 2026 3:45 PM."),
    ).toEqual({
      kind: "plan_limit",
      resetsAt: "Nov 14, 2026 3:45 PM",
    });
  });
});
