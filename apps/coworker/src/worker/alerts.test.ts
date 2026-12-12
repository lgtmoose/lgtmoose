import { describe, expect, it } from "vitest";

import type { SlackCall } from "../chat/slack/index.js";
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
    expect(spendAlertText(75, 100)).toContain("75% of this month's $100 spending limit");
    expect(spendAlertText(90, 12.5)).toContain("90% of this month's $12.50 spending limit");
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

  it("only logs when no channel is set", async () => {
    const r = recorder();
    await createSpendAlert(r.call, { capUsd: 100, log: r.log })([75]);
    expect(r.calls).toEqual([]);
    expect(r.logs).toHaveLength(1);
  });

  it("does nothing for no percents", async () => {
    const r = recorder();
    await createSpendAlert(r.call, { channel: "C0ALERTS", capUsd: 100, log: r.log })([]);
    expect(r.calls).toEqual([]);
    expect(r.logs).toEqual([]);
  });

  it("logs a failed post instead of throwing", async () => {
    const r = recorder(true);
    await expect(
      createSpendAlert(r.call, { channel: "C0ALERTS", capUsd: 100, log: r.log })([75]),
    ).resolves.toBeUndefined();
    expect(r.logs[1]).toEqual({
      message: "coworker: couldn't post the spend alert",
      detail: { percent: 75, error: "Slack chat.postMessage failed: not_in_channel" },
    });
  });
});
