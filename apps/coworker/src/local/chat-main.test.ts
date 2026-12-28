import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createRetrier, EXPORT_RETRY_MS, localChatDeps } from "./chat-main.js";

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("retrying an export run under Compose (NIC-1926)", () => {
  it("runs again after each delay while it throws, and stops once it succeeds", async () => {
    const run = vi
      .fn<() => Promise<void>>()
      .mockRejectedValueOnce(new Error("the chat secret couldn't be read"))
      .mockResolvedValue(undefined);
    const retrier = createRetrier("an export request", [1_000, 2_000]);
    retrier.run(run);
    await vi.advanceTimersByTimeAsync(0);
    expect(run).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(999);
    expect(run).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(run).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("gives up after the last delay, and logs that it did", async () => {
    const run = vi.fn(() => Promise.reject(new Error("no settings")));
    const retrier = createRetrier("an export request", [1_000, 2_000]);
    retrier.run(run);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(run).toHaveBeenCalledTimes(3);
    // Each run after the first is told that it is one.
    expect(run.mock.calls).toEqual([[false], [true], [true]]);
    expect(console.error).toHaveBeenLastCalledWith(
      "coworker: an export request failed, and won't be tried again",
      expect.anything(),
    );
  });

  it("on close, drops the retries still waiting and starts no others", async () => {
    const run = vi.fn(() => Promise.reject(new Error("no settings")));
    const retrier = createRetrier("an export request", [1_000]);
    retrier.run(run);
    await vi.advanceTimersByTimeAsync(0);
    retrier.close();
    retrier.run(run);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("retries a forget whose run throws", async () => {
    // No database or chat secret is named, so every run of the export handler throws.
    const deps = localChatDeps({ COWORKER_CONFIG: "{}" });
    const forget = JSON.stringify({ kind: "person-forget", userId: "UADMIN", subject: "UPERSON" });
    await deps.sendExport("in-process", forget);
    const total = EXPORT_RETRY_MS.reduce((sum, delay) => sum + delay, 0);
    await vi.advanceTimersByTimeAsync(total);
    const tries = vi
      .mocked(console.error)
      .mock.calls.filter(([message]) => String(message).startsWith("coworker: an export request"));
    expect(tries.map(([message]) => message)).toEqual([
      ...EXPORT_RETRY_MS.map(() => "coworker: an export request failed; trying again"),
      "coworker: an export request failed, and won't be tried again",
    ]);
    await deps.close();
  });
});
