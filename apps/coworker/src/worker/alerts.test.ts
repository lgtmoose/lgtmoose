import { describe, expect, it } from "vitest";

import { SlackApiError, type SlackCall } from "../chat/slack/index.js";
import { createSpendAlert, spendAlertText } from "./alerts.js";

function recorder(fail = false) {
  const calls: { method: string; body: Readonly<Record<string, unknown>> }[] = [];
  const call = (async (method: string, body: Readonly<Record<string, unknown>>) => {
    calls.push({ method, body });
    if (fail) throw new Error("Slack chat.postMessage failed: not_in_channel");
    return { ok: true };
  }) as SlackCall;
  const logs: { message: string; detail: Readonly<Record<string, unknown>> }[] = [];
  const log = (message: string, detail: Readonly<Record<string, unknown>>) => {
    logs.push({ message, detail });
  };
  return { call, calls, logs, log };
}

describe("spendAlertText", () => {
  it("names the percent and the cap", () => {
    expect(spendAlertText(75, 100)).toContain("at least 75% of this month's $100 spending limit");
    expect(spendAlertText(90, 12.5)).toContain(
      "at least 90% of this month's $12.50 spending limit",
    );
    expect(spendAlertText(90, 12.5)).toContain("until next month (UTC)");
  });
});

describe("createSpendAlert", () => {
  it("logs every threshold reached, and posts one message naming the highest", async () => {
    const r = recorder();
    await createSpendAlert(r.call, { channel: "C0ALERTS", capUsd: 100, log: r.log })([75, 90]);
    expect(r.calls).toEqual([
      { method: "chat.postMessage", body: { channel: "C0ALERTS", text: spendAlertText(90, 100) } },
    ]);
    expect(r.logs).toEqual([
      { message: "coworker: monthly spend alert", detail: { percents: [75, 90], capUsd: 100 } },
    ]);
  });

  it.each([
    ["an outage", ["http_503", "http_503"], true],
    ["a rate limit", ["ratelimited", "ratelimited"], true],
    ["a time-out, when Slack may have it", ["timeout"], false],
    ["a first try that Slack may have", ["invalid_response", "http_503"], false],
    ["a second try that Slack may have", ["http_503", "internal_error"], false],
    ["a channel the bot isn't in", ["not_in_channel", "not_in_channel"], false],
  ])(
    "after %s, leaves the alert to a later turn: %s, %s (NIC-2627)",
    async (_why, codes, again) => {
      const r = recorder();
      const offered: unknown[] = [];
      let tries = 0;
      const call = (async (method: string) => {
        tries += 1;
        throw new SlackApiError(method, codes[tries - 1] ?? "too_many_tries");
      }) as unknown as SlackCall;
      await createSpendAlert(call, {
        channel: "C0ALERTS",
        capUsd: 100,
        log: r.log,
        sleep: async () => undefined,
        offerAgain: async (percents) => {
          offered.push(percents);
          throw new Error("no database in this test");
        },
      })([75, 90]);
      expect(tries).toBe(codes.length);
      expect(offered).toEqual(again ? [[75, 90]] : []);
      expect(r.logs.at(-1)?.message).toBe(
        again
          ? "coworker: couldn't leave the spend alert to a later turn"
          : "coworker: couldn't post the spend alert",
      );
    },
  );

  it("only logs when no channel is set", async () => {
    const r = recorder();
    await createSpendAlert(r.call, { capUsd: 100, log: r.log })([75]);
    expect(r.calls).toEqual([]);
    expect(r.logs).toHaveLength(1);
  });

  it("writes the highest percent as a metric, with or without a channel (NIC-1669)", async () => {
    for (const channel of ["C0ALERTS", undefined]) {
      const r = recorder();
      const written: unknown[] = [];
      await createSpendAlert(r.call, {
        channel,
        capUsd: 100,
        log: r.log,
        metrics: (metrics) => written.push(metrics),
      })([75, 90]);
      expect(written).toEqual([{ SpendAlertPercent: { value: 90, unit: "Percent" } }]);
    }
  });

  it("does nothing for no percents", async () => {
    const r = recorder();
    const written: unknown[] = [];
    await createSpendAlert(r.call, {
      channel: "C0ALERTS",
      capUsd: 100,
      log: r.log,
      metrics: (metrics) => written.push(metrics),
    })([]);
    expect(r.calls).toEqual([]);
    expect(r.logs).toEqual([]);
    expect(written).toEqual([]);
  });

  it("posts again once after a short wait, but not after a timeout, late or in the next month (NIC-2400)", async () => {
    const noon = "2026-12-25T12:00:00Z";
    for (const [code, retryAfter, tries, at = noon, tookMs = 0] of [
      ["ratelimited", 2, 2],
      ["http_503", undefined, 2],
      ["ratelimited", 30, 1],
      ["timeout", undefined, 1],
      ["http_503", undefined, 1, noon, 4500],
      ["ratelimited", 5, 1, "2026-12-31T23:59:58Z"],
    ] as const) {
      let calls = 0;
      let clock = Date.parse(at);
      const waits: number[] = [];
      const call = (async (method: string) => {
        calls += 1;
        clock += tookMs;
        if (calls === 1) throw new SlackApiError(method, code, retryAfter);
        return { ok: true };
      }) as SlackCall;
      const { log, logs } = recorder();
      const sleep = async (ms: number) => void waits.push(ms);
      await createSpendAlert(call, {
        channel: "C0ALERTS",
        capUsd: 100,
        log,
        sleep,
        now: () => clock,
      })([75]);
      expect(calls).toBe(tries);
      expect(waits).toEqual(tries === 2 ? [(retryAfter ?? 1) * 1000] : []);
      expect(logs).toHaveLength(tries === 2 ? 1 : 2);
    }
  });

  it("logs a failed post instead of throwing", async () => {
    const r = recorder(true);
    await expect(
      createSpendAlert(r.call, {
        channel: "C0ALERTS",
        capUsd: 100,
        log: r.log,
        sleep: async () => undefined,
      })([75]),
    ).resolves.toBeUndefined();
    expect(r.logs[1]).toEqual({
      message: "coworker: couldn't post the spend alert",
      detail: { percent: 75, error: "Slack chat.postMessage failed: not_in_channel" },
    });
  });
});
