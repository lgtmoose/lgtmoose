import { describe, expect, it, vi } from "vitest";

import {
  MAX_PROMPT_CHARS,
  NO_ROUTINES_TEXT,
  ROUTINE_USAGE_TEXT,
  ROUTINES_FULL_TEXT,
  localTime,
  readRoutineAdd,
  routineCommand,
  routineListText,
  WEBHOOKS_UNAVAILABLE_TEXT,
} from "./command.js";
import type { NewRoutine, Routine, RoutineStore } from "./store.js";
import type { RoutineWebhooks } from "./webhook.js";

/** A Monday morning, UTC. */
const now = new Date("2027-01-04T07:00:00.000Z");

function memoryStore(limit = 50) {
  const rows: Routine[] = [];
  let next = 1;
  const store: Pick<RoutineStore, "add" | "list" | "remove"> = {
    async add(routine: NewRoutine) {
      if (rows.filter((row) => row.workspaceId === routine.workspaceId).length >= limit) {
        return { ok: false };
      }
      const id = next;
      next += 1;
      rows.push({ ...routine, id });
      return { ok: true, id };
    },
    async list(_platform, workspaceId) {
      return rows.filter((row) => row.workspaceId === workspaceId);
    },
    async remove(_platform, workspaceId, id) {
      const at = rows.findIndex((row) => row.workspaceId === workspaceId && row.id === id);
      if (at < 0) return false;
      rows.splice(at, 1);
      return true;
    },
  };
  return { rows, store };
}

const request = { workspaceId: "T1", channelId: "C1", userId: "U-admin", now };

describe("routine commands (NIC-1943)", () => {
  it("reads a schedule, an optional time zone and a prompt that keeps its case", () => {
    expect(
      readRoutineAdd(" weekdays at 09:00 in europe/london | Summarise Yesterday's sales", now),
    ).toEqual({
      ok: true,
      schedule: "weekdays at 09:00",
      timeZone: "Europe/London",
      prompt: "Summarise Yesterday's sales",
      nextRunAt: new Date("2027-01-04T09:00:00.000Z"),
    });
    const cron = readRoutineAdd("0 9 * * 1-5 | open tickets?", now);
    expect(cron).toMatchObject({ ok: true, schedule: "0 9 * * 1-5", timeZone: "UTC" });
    // A `|` in the prompt stays in it.
    expect(readRoutineAdd("daily at 08:00 | a | b", now)).toMatchObject({ prompt: "a | b" });
  });

  it("refuses a missing prompt, a long prompt, an unknown zone and a bad schedule, with a reason", () => {
    expect(readRoutineAdd("daily at 08:00", now)).toEqual({
      ok: false,
      reason: ROUTINE_USAGE_TEXT,
    });
    expect(readRoutineAdd("daily at 08:00 |  ", now)).toMatchObject({ ok: false });
    const long = `daily at 08:00 | ${"x".repeat(MAX_PROMPT_CHARS + 1)}`;
    expect(readRoutineAdd(long, now)).toMatchObject({
      ok: false,
      reason: expect.stringContaining("2000"),
    });
    expect(readRoutineAdd("daily at 08:00 in Mars/Base | hi", now)).toMatchObject({
      ok: false,
      reason: expect.stringContaining("Mars/Base"),
    });
    expect(readRoutineAdd("* * * * * | hi", now)).toMatchObject({ ok: false });
    // An abbreviation names another zone than people mean, so it is refused.
    for (const zone of ["BST", "EST", "IST", "GMT"]) {
      expect(readRoutineAdd(`daily at 08:00 in ${zone} | hi`, now)).toMatchObject({
        ok: false,
        reason: expect.stringContaining("Europe/London"),
      });
    }
    expect(readRoutineAdd("daily at 08:00 in utc | hi", now)).toMatchObject({ timeZone: "UTC" });
  });

  it("adds, lists and deletes a routine in the workspace it was added in", async () => {
    const { rows, store } = memoryStore();
    const added = await routineCommand(store, undefined, {
      ...request,
      text: "add weekly on monday at 10:30 in America/New_York | How did last week go?",
    });
    expect(added).toContain("Added routine 1");
    expect(added).toContain("Mon, 4 Jan 2027, 10:30 America/New_York");
    expect(rows[0]).toMatchObject({
      platform: "slack",
      workspaceId: "T1",
      channelId: "C1",
      createdBy: "U-admin",
      prompt: "How did last week go?",
      nextRunAt: new Date("2027-01-04T15:30:00.000Z"),
    });
    const listed = await routineCommand(store, undefined, { ...request, text: "list" });
    expect(listed).toContain("1 in <#C1> by <@U-admin>");
    expect(
      await routineCommand(store, undefined, { ...request, workspaceId: "T2", text: "list" }),
    ).toBe(NO_ROUTINES_TEXT);
    // Another workspace can't delete it.
    expect(
      await routineCommand(store, undefined, { ...request, workspaceId: "T2", text: "delete 1" }),
    ).toContain("nothing changed");
    expect(await routineCommand(store, undefined, { ...request, text: "delete 1" })).toBe(
      "Deleted routine 1.",
    );
    expect(rows).toHaveLength(0);
  });

  it("says when the workspace is full, and gives the usage for anything else", async () => {
    const { store } = memoryStore(1);
    await routineCommand(store, undefined, { ...request, text: "add daily at 08:00 | one" });
    expect(
      await routineCommand(store, undefined, { ...request, text: "add daily at 09:00 | two" }),
    ).toBe(ROUTINES_FULL_TEXT);
    for (const text of ["", "edit 1", "delete x", "delete 1 2", "list all"]) {
      expect(await routineCommand(store, undefined, { ...request, text })).toBe(ROUTINE_USAGE_TEXT);
    }
  });

  it("makes a routine's webhook, shows its secret once, and turns it off (NIC-1973)", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { rows, store } = memoryStore();
    const asked: unknown[] = [];
    const webhooks: RoutineWebhooks = {
      turnOn: async (...args) => {
        asked.push(["on", ...args]);
        return args[2] === 1
          ? { url: "https://chat.example.com/routines/1/webhook", secret: "the-secret" }
          : undefined;
      },
      turnOff: async (...args) => {
        asked.push(["off", ...args]);
        return args[2] === 1;
      },
    };
    const say = (text: string) => routineCommand(store, webhooks, { ...request, text });
    const on = await say("webhook 1");
    expect(on).toContain("`https://chat.example.com/routines/1/webhook`");
    expect(on).toContain("`the-secret`");
    expect(await say("webhook 1 OFF")).toContain("no webhook now");
    expect(await say("webhook 2")).toContain("nothing changed");
    expect(await say("webhook 2 off")).toContain("nothing changed");
    expect(asked).toEqual([
      ["on", "slack", "T1", 1],
      ["off", "slack", "T1", 1],
      ["on", "slack", "T1", 2],
      ["off", "slack", "T1", 2],
    ]);
    for (const text of ["webhook", "webhook x", "webhook 1 on", "webhook 1 off now"]) {
      expect(await say(text)).toBe(ROUTINE_USAGE_TEXT);
    }
    expect(await routineCommand(store, undefined, { ...request, text: "webhook 1" })).toBe(
      WEBHOOKS_UNAVAILABLE_TEXT,
    );
    // The secret is never logged, and the list says only that there is a webhook.
    expect(JSON.stringify(warn.mock.calls)).not.toContain("the-secret");
    warn.mockRestore();
    await say("add daily at 08:00 | hi");
    expect(await say("list")).not.toContain("webhook on");
    rows[0] = { ...rows[0]!, webhook: true };
    expect(await say("list")).toContain(", webhook on.");
  });

  it("reads back the `&`, `<` and `>` Slack escapes, and escapes them again when listing", () => {
    const added = readRoutineAdd("daily at 08:00 | R&amp;D spend &gt; $5k &lt;soon&gt;", now);
    expect(added).toMatchObject({ ok: true, prompt: "R&D spend > $5k <soon>" });
    // The limit counts what the admin typed, not Slack's escapes.
    const ands = `daily at 08:00 | ${"&amp;".repeat(MAX_PROMPT_CHARS)}`;
    expect(readRoutineAdd(ands, now)).toMatchObject({ ok: true });
    const routine: Routine = {
      id: 1,
      platform: "slack",
      workspaceId: "T1",
      channelId: "C1",
      createdBy: "U1",
      schedule: "daily at 08:00",
      timeZone: "UTC",
      prompt: "ping <!channel> & co",
      nextRunAt: now,
    };
    expect(routineListText([routine])).toContain('"ping &lt;!channel&gt; &amp; co"');
  });

  it("lists a paused routine with its reason, and cuts a long prompt", () => {
    const routine: Routine = {
      id: 3,
      platform: "slack",
      workspaceId: "T1",
      channelId: "C1",
      createdBy: "U1",
      schedule: "daily at 08:00",
      timeZone: "UTC",
      prompt: "y".repeat(100),
      nextRunAt: now,
      pausedAt: now,
      pausedReason: "its creator left",
    };
    const text = routineListText([routine]);
    expect(text).toContain("paused: its creator left");
    expect(text).toContain(`"${"y".repeat(80)}…"`);
  });

  it("writes a time as people in its zone read it", () => {
    expect(localTime(new Date("2027-07-01T16:00:00.000Z"), "Europe/Amsterdam")).toBe(
      "Thu, 1 Jul 2027, 18:00 Europe/Amsterdam",
    );
  });
});
