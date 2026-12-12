import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";

import type { SpendReport } from "../../model/index.js";
import {
  handleSlackCommands,
  SPEND_EXPORT_QUEUED_TEXT,
  SPEND_EXPORT_REFUSED_TEXT,
  SPEND_HELP_TEXT,
  spendReportText,
} from "./commands.js";

const secret = "test-signing-secret";
const now = new Date("2026-12-11T00:00:00.000Z");
const nowSeconds = String(now.getTime() / 1000);

function signed(fields: Record<string, string>, key = secret) {
  const rawBody = new URLSearchParams(fields).toString();
  const digest = createHmac("sha256", key).update(`v0:${nowSeconds}:${rawBody}`).digest("hex");
  return { timestamp: nowSeconds, signature: `v0=${digest}`, rawBody };
}

/** Ten days into December: $30 used, $5 of it held by a running turn. */
const report: SpendReport = {
  period: "2026-12",
  asOf: now,
  settledUsd: 25,
  openUsd: 5,
  turns: 40,
  topChannels: [
    { workspaceId: "T1", channelId: "C-general", costUsd: 20 },
    { workspaceId: "T1", channelId: "C-random", costUsd: 10 },
  ],
  topPeople: [{ workspaceId: "T1", userId: "U-ana", costUsd: 18 }],
};

function deps(options: { admins?: string[]; fail?: boolean } = {}) {
  let reads = 0;
  const exports: string[] = [];
  return {
    reads: () => reads,
    exports,
    deps: {
      signingSecret: secret,
      now: () => now,
      enqueue: async () => {
        throw new Error("a command never enqueues");
      },
      spendReport: async () => {
        reads += 1;
        if (options.fail) throw new Error("no database in this test");
        return report;
      },
      capUsd: 100,
      admins: new Set(options.admins ?? ["U-admin"]),
      requestSpendExport: async (userId: string) => {
        if (options.fail) throw new Error("no queue in this test");
        exports.push(userId);
      },
    },
  };
}

function replyText(response: { body: string }): string {
  const body = JSON.parse(response.body) as { response_type: string; text: string };
  expect(body.response_type).toBe("ephemeral");
  return body.text;
}

describe("handleSlackCommands (NIC-1633)", () => {
  it("refuses a request it can't verify, and reads nothing", async () => {
    const { deps: d, reads } = deps();
    const response = await handleSlackCommands(
      signed({ command: "/coworker", text: "spend", user_id: "U-admin" }, "other"),
      d,
    );
    expect(response).toEqual({ status: 401, body: "" });
    expect(reads()).toBe(0);
  });

  it("shows an admin the breakdown, only to them", async () => {
    const response = await handleSlackCommands(
      signed({ command: "/coworker", text: " Spend ", user_id: "U-admin" }),
      deps().deps,
    );
    expect(response).toMatchObject({ status: 200, contentType: "application/json" });
    const text = replyText(response);
    expect(text).toContain("Used $30.00 of the $100.00 monthly limit (30%).");
    expect(text).toContain("<#C-general> $20.00");
    expect(text).toContain("<@U-ana> $18.00");
  });

  it("shows anyone else only the month's total against the cap", async () => {
    const text = replyText(
      await handleSlackCommands(
        signed({ command: "/coworker", text: "spend", user_id: "U-ben" }),
        deps().deps,
      ),
    );
    expect(text).toBe(
      "*The coworker's spend for December 2026*\nUsed $30.00 of the $100.00 monthly limit (30%).",
    );
  });

  it("answers anything else with the help text, without reading the spend", async () => {
    for (const text of ["", "help", "spending"]) {
      const { deps: d, reads } = deps();
      const response = await handleSlackCommands(
        signed({ command: "/coworker", text, user_id: "U-admin" }),
        d,
      );
      expect(replyText(response)).toBe(SPEND_HELP_TEXT);
      expect(reads()).toBe(0);
    }
  });

  it("queues the CSV export for an admin, and reads nothing itself (NIC-1635)", async () => {
    const { deps: d, reads, exports } = deps();
    const response = await handleSlackCommands(
      signed({ command: "/coworker", text: "spend   CSV", user_id: "U-admin" }),
      d,
    );
    expect(replyText(response)).toBe(SPEND_EXPORT_QUEUED_TEXT);
    expect(exports).toEqual(["U-admin"]);
    expect(reads()).toBe(0);
  });

  it("refuses the CSV export to anyone not in coworker.admins, and queues nothing", async () => {
    const { deps: d, exports } = deps();
    const response = await handleSlackCommands(
      signed({ command: "/coworker", text: "spend csv", user_id: "U-ben" }),
      d,
    );
    expect(replyText(response)).toBe(SPEND_EXPORT_REFUSED_TEXT);
    expect(exports).toEqual([]);
  });

  it("throws when the export can't be queued, so the endpoint answers with an error", async () => {
    await expect(
      handleSlackCommands(
        signed({ command: "/coworker", text: "spend csv", user_id: "U-admin" }),
        deps({ fail: true }).deps,
      ),
    ).rejects.toThrow(/no queue/);
  });

  it("throws when the spend can't be read, so the endpoint answers with an error", async () => {
    await expect(
      handleSlackCommands(
        signed({ command: "/coworker", text: "spend", user_id: "U-admin" }),
        deps({ fail: true }).deps,
      ),
    ).rejects.toThrow(/no database/);
  });
});

describe("spendReportText (NIC-1633)", () => {
  it("adds what running turns hold, the average a day and the month-end projection", () => {
    expect(spendReportText(report, 100, true)).toBe(
      [
        "*The coworker's spend for December 2026*",
        "Used $30.00 of the $100.00 monthly limit (30%).",
        "$5.00 of it is held by turns still running.",
        "40 turns, about $3.00 a day. At that rate the month ends near $93.00.",
        "*Top channels*",
        "• <#C-general> $20.00",
        "• <#C-random> $10.00",
        "*Top people*",
        "• <@U-ana> $18.00",
      ].join("\n"),
    );
  });

  it("says when the projection passes the limit", () => {
    expect(spendReportText(report, 50, true)).toContain(
      "the month ends near $93.00, past the limit.",
    );
  });

  it("counts the first day as a whole day, so an early projection isn't huge", () => {
    const early = { ...report, asOf: new Date("2026-12-01T01:00:00.000Z") };
    expect(spendReportText(early, 1000, true)).toContain("about $30.00 a day");
  });

  it("leaves out empty lists and a running total of nothing", () => {
    const empty: SpendReport = {
      ...report,
      settledUsd: 0,
      openUsd: 0,
      turns: 1,
      topChannels: [],
      topPeople: [],
    };
    expect(spendReportText(empty, 100, true)).toBe(
      [
        "*The coworker's spend for December 2026*",
        "Used $0.00 of the $100.00 monthly limit (0%).",
        "1 turn, about $0.00 a day. At that rate the month ends near $0.00.",
      ].join("\n"),
    );
  });
});

describe("spendReportText for an ended month (NIC-1645)", () => {
  it("says final and gives the average over the whole month, with no projection or running line", () => {
    expect(spendReportText(report, 100, true, true)).toBe(
      [
        "*The coworker's final spend for December 2026*",
        "Used $30.00 of the $100.00 monthly limit (30%).",
        "40 turns, about $0.97 a day.",
        "*Top channels*",
        "• <#C-general> $20.00",
        "• <#C-random> $10.00",
        "*Top people*",
        "• <@U-ana> $18.00",
      ].join("\n"),
    );
  });

  it("says final without the breakdown too", () => {
    expect(spendReportText(report, 100, false, true)).toBe(
      [
        "*The coworker's final spend for December 2026*",
        "Used $30.00 of the $100.00 monthly limit (30%).",
      ].join("\n"),
    );
  });
});
