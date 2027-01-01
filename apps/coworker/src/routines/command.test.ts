import { describe, expect, it, vi } from "vitest";

import {
  MAX_PROMPT_CHARS,
  NO_ROUTINES_TEXT,
  ROUTINE_USAGE_TEXT,
  ROUTINES_FULL_TEXT,
  localTime,
  readRoutineAdd,
  routineCostText,
  routineCommand,
  type RoutineCosts,
  routineListText,
  WEBHOOKS_UNAVAILABLE_TEXT,
} from "./command.js";
import {
  CHANNEL_SHARED_REASON,
  type NewRoutine,
  type Routine,
  type RoutineStore,
} from "./store.js";
import type { RoutineWebhooks } from "./webhook.js";

/** A Monday morning, UTC. */
const now = new Date("2027-01-04T07:00:00.000Z");

function memoryStore(limit = 50) {
  const rows: Routine[] = [];
  let next = 1;
  const spent = new Map<number, number>();
  const store: Pick<RoutineStore, "add" | "list" | "remove"> & RoutineCosts = {
    spentByRoutine: async () => spent,
    routineCapUsd: 25,
    runCapUsd: 1,
    async add(routine: NewRoutine) {
      if (rows.filter((row) => row.workspaceId === routine.workspaceId).length >= limit) {
        return { ok: false };
      }
      const same = rows.find(
        (row) => row.prompt === routine.prompt && row.schedule === routine.schedule,
      );
      if (same !== undefined) return { ok: true, id: same.id, existed: true };
      const id = next;
      next += 1;
      rows.push({ ...routine, id });
      return { ok: true, id, existed: false };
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
  return { rows, spent, store };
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
      monthlyRuns: 23,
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
    for (const zone of ["BST", "EST", "IST", "GMT", "Etc/GMT+2", "etc/gmt-2"]) {
      expect(readRoutineAdd(`daily at 08:00 in ${zone} | hi`, now)).toMatchObject({
        ok: false,
        reason: expect.stringContaining("Europe/London"),
      });
    }
    expect(readRoutineAdd("daily at 08:00 in utc | hi", now)).toMatchObject({ timeZone: "UTC" });
    // A zone keeps the name the admin typed, not the older one Node may know it by (NIC-2179).
    for (const [typed, timeZone] of [
      ["Asia/Kolkata", "Asia/Kolkata"],
      ["Europe/Kyiv", "Europe/Kyiv"],
      ["europe/london", "Europe/London"],
    ]) {
      expect(readRoutineAdd(`daily at 08:00 in ${typed} | hi`, now)).toMatchObject({ timeZone });
    }
  });

  it("names the routine that is there when the same one is added again (NIC-2388)", async () => {
    const { rows, store } = memoryStore();
    const add = () =>
      routineCommand(store, undefined, { ...request, text: "add weekdays at 08:00 | What's new?" });
    expect(await add()).toMatch(/^Added routine 1: /);
    expect(await add()).toContain(
      "You already have this routine here: routine 1. I didn't add another. `/coworker routine list` shows when it runs next.",
    );
    expect(rows).toHaveLength(1);
  });

  it("adds, lists and deletes a routine in the workspace it was added in", async () => {
    const { rows, store } = memoryStore();
    const added = await routineCommand(store, undefined, {
      ...request,
      text: "add weekly on monday at 10:30 in America/New_York | How did last week go?",
    });
    expect(added).toContain("Added routine 1");
    expect(added).toContain("Mon, 4 Jan 2027, 10:30 America/New_York");
    expect(added).toContain("its answer goes to you by DM, unless only you can read this channel");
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

  it("says what a routine may cost when it is added (NIC-1979)", async () => {
    const { store } = memoryStore();
    const add = async (schedule: string) =>
      routineCommand(store, undefined, { ...request, text: `add ${schedule} | hi` });
    expect(await add("weekdays at 08:00")).toContain(
      "It runs about 23 times in its busiest month, and a run stops once it has cost $1.00, so a month may cost about $23.00.",
    );
    expect(await add("0 8 1 * *")).toContain("about once in its busiest month");
    // 25 December when it is a Sunday, next in 2033.
    expect(await add("0 8 25 12 */7")).toContain("about once in its busiest month");
    // Every hour, but only in January: its busiest month, not its average.
    expect(await add("0 * * 1 *")).toContain(
      "It runs about 744 times in its busiest month, and a run stops once it has cost $1.00, but no more runs start in a month once they have cost $25.00.",
    );
  });

  it("counts a month's cost from what one run may cost (NIC-2554)", () => {
    expect(routineCostText(23, { routineCapUsd: 25, runCapUsd: 0.5 })).toContain(
      "a month may cost about $11.50.",
    );
  });

  it("says what a new routine's first run needs, and what stops one listed (NIC-2252)", async () => {
    const { rows, store } = memoryStore();
    const say = (text: string) => routineCommand(store, undefined, { ...request, text });
    const added = await say("add daily at 08:00 | hi");
    expect(added).toContain("invite me here if I'm not in yet");
    expect(added).toContain("you're on my people list");
    const running = await say("list");
    expect(running).toContain("at my own monthly spending limit");
    expect(running).not.toContain("doesn't start again");
    rows[0] = {
      ...rows[0]!,
      pausedAt: now,
      pausedReason: "the coworker can't post in its channel",
    };
    expect(await say("list")).toContain("add it again in its own channel");
  });

  it("says in a DM that it can't join one between two people (NIC-2422)", async () => {
    const { store } = memoryStore();
    const add = () =>
      routineCommand(store, undefined, {
        ...request,
        channelId: "D1",
        text: "add daily at 08:00 | hi",
      });
    // The first reply, and the one when it's there already.
    for (const reply of [await add(), await add()]) {
      expect(reply).toContain("I can't join a DM between two people");
      expect(reply).toContain("add it in a channel, or in your DM with me");
      expect(reply).toContain("you're on my people list");
      expect(reply).not.toContain("invite me here");
    }
  });

  it("lists each routine's spend this month, and one stopped at its cap (NIC-1979)", async () => {
    const { spent, store } = memoryStore();
    for (const prompt of ["one", "two", "three"]) {
      await routineCommand(store, undefined, {
        ...request,
        text: `add daily at 08:00 | ${prompt}`,
      });
    }
    spent.set(1, 3.2).set(2, 25);
    const listed = await routineCommand(store, undefined, { ...request, text: "list" });
    const [first, second, third] = listed.split("\n");
    expect(first).toContain(
      "next due Mon, 4 Jan 2027, 08:00 UTC; $3.20 of $25.00 spent this month.",
    );
    expect(second).toContain(
      "stopped until next month (UTC) at its spend cap; $25.00 of $25.00 spent this month.",
    );
    expect(third).toContain("$0.00 of $25.00 spent this month.");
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
    expect(on).toContain("I don't read it");
    expect(await say("webhook 1 OFF")).toContain("no webhook now. Its schedule is unchanged");
    expect(await say("webhook 2")).toContain("nothing changed");
    expect(await say("webhook 2 off")).toContain("nothing changed");
    expect(asked).toEqual([
      ["on", "slack", "T1", 1, false],
      ["off", "slack", "T1", 1],
      ["on", "slack", "T1", 2, false],
      ["off", "slack", "T1", 2],
    ]);
    // With `body`, its runs read the request (NIC-1980).
    expect(await say("webhook 1 Body")).toContain("as data from outside");
    expect(asked.at(-1)).toEqual(["on", "slack", "T1", 1, true]);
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
    expect(await say("list")).toContain(", webhook on; $0.00 of $25.00 spent this month.");
    rows[0] = { ...rows[0], webhookReadsBody: true };
    expect(await say("list")).toContain(", webhook on, reads the body; $0.00");
    // A paused routine never starts again (NIC-2433).
    rows[0] = { ...rows[0], pausedAt: new Date(0), pausedReason: "its channel is gone" };
    const refused = await say("webhook 1");
    expect(refused).toContain("I made no webhook: routine 1 is paused: its channel is gone.");
    expect(refused).not.toContain("the-secret");
    expect(await say("webhook 1 off")).toContain("It is paused");
  });

  it("logs each change of a routine, and no other, for a restore (NIC-2553)", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { store } = memoryStore();
    const webhooks: RoutineWebhooks = {
      turnOn: async (_platform, _workspace, id) =>
        id === 1 ? { url: "https://chat.example.com/routines/1/webhook", secret: "s" } : undefined,
      turnOff: async (_platform, _workspace, id) => id === 1,
    };
    for (const text of [
      "add daily at 08:00 | hi",
      "add daily at 08:00 | hi",
      "webhook 1 body",
      "webhook 2",
      "webhook 1 off",
      "webhook 2 off",
      "delete 1",
      "delete 1",
    ]) {
      await routineCommand(store, webhooks, { ...request, text });
    }
    const change = { by: "U-admin", routine: 1 };
    expect(warn.mock.calls).toEqual([
      ["coworker: an admin added a routine", { ...change, channel: "C1" }],
      ["coworker: an admin made a routine's webhook", { ...change, readsBody: true }],
      ["coworker: an admin turned a routine's webhook off", change],
      ["coworker: an admin deleted a routine", change],
    ]);
    warn.mockRestore();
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
    expect(routineListText([routine], new Map(), 25)).toContain('"ping &lt;!channel&gt; &amp; co"');
    // A cut never leaves half an emoji (NIC-2518).
    const long = { ...routine, prompt: `${"a".repeat(79)}🚀 ship it` };
    expect(routineListText([long], new Map(), 25)).toContain(`"${"a".repeat(79)}…"`);
  });

  it("lists a paused routine with its reason and whole prompt, and cuts another's long prompt", () => {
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
    const text = routineListText([routine], new Map(), 25);
    expect(text).toContain("paused: its creator left");
    expect(text).toContain(`"${"y".repeat(100)}"`);
    const running = routineListText([{ ...routine, pausedAt: undefined }], new Map(), 25);
    expect(running).toContain(`"${"y".repeat(80)}…"`);
  });

  it("keeps a long list under Slack's limit, with every routine and the next steps (NIC-2708)", () => {
    const routine: Routine = {
      id: 100,
      platform: "slack",
      workspaceId: "T1",
      channelId: "C1",
      createdBy: "U1",
      schedule: "daily at 08:00",
      timeZone: "UTC",
      prompt: "&".repeat(2000),
      nextRunAt: now,
      pausedAt: now,
      pausedReason: CHANNEL_SHARED_REASON,
      webhook: true,
      webhookReadsBody: true,
    };
    const routines = Array.from({ length: 50 }, (_, index) => ({ ...routine, id: 100 + index }));
    const text = routineListText(routines, new Map(), 25);
    expect(text.length).toBeLessThan(40_000);
    for (const { id } of routines) expect(text).toContain(`• ${String(id)} in`);
    expect(text).toContain("add it again in its own channel");
    expect(text).toContain("I cut the prompts of some paused routines");
    // A cut never leaves part of `&amp;`.
    expect(text).toContain(`"${"&amp;".repeat(16)}…"`);
    // The first is whole, so there is always one to deal with.
    expect(text).toContain(`"${"&amp;".repeat(2000)}"`);
    expect(routineListText([routine], new Map(), 25)).not.toContain("I cut the prompts");
  });

  it("writes a time as people in its zone read it", () => {
    expect(localTime(new Date("2027-07-01T16:00:00.000Z"), "Europe/Amsterdam")).toBe(
      "Thu, 1 Jul 2027, 18:00 Europe/Amsterdam",
    );
  });
});
