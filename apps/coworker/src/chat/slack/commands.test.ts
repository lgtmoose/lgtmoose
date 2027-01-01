import { createHmac } from "node:crypto";
import { describe, expect, it, vi } from "vitest";

import type { SpendReport } from "../../model/index.js";
import {
  handleSlackCommands,
  SPEND_EXPORT_LAST_QUEUED_TEXT,
  SPEND_EXPORT_QUEUED_TEXT,
  SPEND_EXPORT_REFUSED_TEXT,
  ALLOW_REFUSED_TEXT,
  ALREADY_OFF_TEXT,
  ALREADY_ON_TEXT,
  DIRECT_SWITCH_TEXT,
  SWITCH_REFUSED_TEXT,
  TURNED_OFF_TEXT,
  TURNED_ON_TEXT,
  ALLOWED_TEXT,
  ALREADY_PAUSED_TEXT,
  NOT_CHANNEL_PAUSED_TEXT,
  PAUSE_CLEARED_TEXT,
  STILL_OFF_TEXT,
  HELP_TEXT,
  NOT_PAUSED_TEXT,
  PAUSE_REFUSED_TEXT,
  PAUSED_TEXT,
  PERSON_EXPORT_QUEUED_TEXT,
  PERSON_FORGET_QUEUED_TEXT,
  PERSON_REFUSED_TEXT,
  PERSON_USAGE_TEXT,
  RESUMED_TEXT,
  ROUTINES_UNAVAILABLE_TEXT,
  EARLIER_DISCONNECT_TEXT,
  NO_SOURCES_TEXT,
  withoutToolsText,
  connectLinkText,
  disconnectedText,
  FOLLOWUPS_ALREADY_OFF_TEXT,
  FOLLOWUPS_ALREADY_ON_TEXT,
  FOLLOWUPS_CHANNEL_OFF_TEXT,
  FOLLOWUPS_DIRECT_TEXT,
  FOLLOWUPS_OFF_TEXT,
  FOLLOWUPS_ON_TEXT,
  FOLLOWUPS_REFUSED_TEXT,
  FOLLOWUPS_USAGE_TEXT,
  forgetConfirmText,
  sourceUsageText,
  teamSourceText,
  spendReportText,
  type SourceConnections,
  WRITES_REFUSED_TEXT,
  WRITES_UNAVAILABLE_TEXT,
  writesStateText,
  writesOffText,
  writesOnText,
  writesUsageText,
} from "./commands.js";
import { PEOPLE_REFUSED_TEXT, PEOPLE_UNAVAILABLE_TEXT } from "./people.js";
import type { WritesOff } from "../../pause/index.js";
import {
  NO_ROUTINES_TEXT,
  ROUTINE_REFUSED_TEXT,
  ROUTINE_USAGE_TEXT,
  type NewRoutine,
} from "../../routines/index.js";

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
  dmUsd: 0,
  topPeople: [{ workspaceId: "T1", userId: "U-ana", costUsd: 18 }],
};

function deps(options: { admins?: string[]; fail?: boolean } = {}) {
  let reads = 0;
  const exports: string[] = [];
  const personJobs: string[] = [];
  const switches: string[] = [];
  const allowed: string[] = [];
  const onChannels = new Set(["C-on"]);
  const followUps = new Set<string>();
  const pausedChannels = new Set(["C-public"]);
  const wasPrivate = new Set(["C-was-private"]);
  let paused = false;
  return {
    reads: () => reads,
    exports,
    personJobs,
    switches,
    allowed,
    onChannels,
    followUps,
    deps: {
      signingSecret: secret,
      now: () => now,
      enqueue: async () => {
        throw new Error("a command never enqueues");
      },
      deactivated: async () => {
        throw new Error("a command never deletes sign-ins");
      },
      forgetSignIn: async () => false,
      spendReport: async () => {
        reads += 1;
        if (options.fail) throw new Error("no database in this test");
        return report;
      },
      capUsd: 100,
      admins: new Set(options.admins ?? ["U-admin"]),
      requestSpendExport: async (userId: string, month?: "last") => {
        if (options.fail) throw new Error("no queue in this test");
        exports.push(month === undefined ? userId : `${userId} ${month}`);
      },
      requestPersonJob: async (kind: "export" | "forget", userId: string, subject: string) => {
        if (options.fail) throw new Error("no queue in this test");
        personJobs.push(`${kind} ${subject} by ${userId}`);
      },
      channelPauses: {
        allow: async (channelId: string) => {
          if (options.fail) throw new Error("no database in this test");
          allowed.push(channelId);
          const enabled = onChannels.has(channelId);
          if (pausedChannels.delete(channelId)) return { result: "lifted" as const, enabled };
          const result = wasPrivate.delete(channelId) ? ("cleared" as const) : ("none" as const);
          return { result, enabled };
        },
        turnOn: async (channelId: string, adminId: string) => {
          if (options.fail) throw new Error("no database in this test");
          switches.push(`on ${channelId} ${adminId}`);
          const changed = !onChannels.has(channelId);
          onChannels.add(channelId);
          return changed;
        },
        turnOff: async (channelId: string) => {
          if (options.fail) throw new Error("no database in this test");
          switches.push(`off ${channelId}`);
          return onChannels.delete(channelId);
        },
      },
      followUps: {
        turnOn: async (channelId: string) => {
          if (!onChannels.has(channelId)) return "channel-off" as const;
          if (followUps.has(channelId)) return "already-on" as const;
          followUps.add(channelId);
          return "on" as const;
        },
        turnOff: async (channelId: string) => {
          if (options.fail) throw new Error("no database in this test");
          return followUps.delete(channelId);
        },
      },
      pauseSwitch: {
        pause: async (userId: string) => {
          if (options.fail) throw new Error("no database in this test");
          switches.push(`pause ${userId}`);
          const changed = !paused;
          paused = true;
          return changed;
        },
        resume: async () => {
          if (options.fail) throw new Error("no database in this test");
          switches.push("resume");
          const changed = paused;
          paused = false;
          return changed;
        },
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
  it("queues an admin's export or confirmed forget of one person, and refuses anyone else (NIC-1698)", async () => {
    const { deps: d, personJobs } = deps();
    const say = async (user: string, text: string) =>
      replyText(
        await handleSlackCommands(signed({ command: "/coworker", text, user_id: user }), d),
      );

    expect(await say("U-other", "export <@U0ANA|ana>")).toBe(PERSON_REFUSED_TEXT);
    expect(await say("U-other", "forget U0ANA confirm")).toBe(PERSON_REFUSED_TEXT);
    expect(personJobs).toEqual([]);

    // A mention as Slack escapes it, or a bare user id; the id keeps its case.
    expect(await say("U-admin", "export <@U0ANA|ana>")).toBe(PERSON_EXPORT_QUEUED_TEXT);
    expect(await say("U-admin", " Export   W0BEN ")).toBe(PERSON_EXPORT_QUEUED_TEXT);
    // Forget says what it deletes, and runs only with confirm.
    expect(await say("U-admin", "forget <@U0ANA|ana>")).toBe(forgetConfirmText("U0ANA"));
    expect(forgetConfirmText("U0ANA")).toContain("`/coworker forget U0ANA confirm`");
    // It says up front which tool calls a forget may miss (NIC-1839).
    expect(forgetConfirmText("U0ANA")).toContain(
      "their privacy notice record, their sign-ins to custom sources, the writes held for their approval (one they approved that no worker has started yet won't run), the routines they created and the tool calls in the audit log I can link to them, and it blanks their user id on spend rows. Some calls I can link only through run records the daily prune deletes, for example every call when Slack shows no confirmed email for this person; calls I can't link stay until they are `coworker.auditRetentionDays` old. It can't be undone.",
    );
    expect(personJobs).toEqual(["export U0ANA by U-admin", "export W0BEN by U-admin"]);
    expect(await say("U-admin", "forget U0ANA CONFIRM")).toBe(PERSON_FORGET_QUEUED_TEXT);
    expect(personJobs.at(-1)).toBe("forget U0ANA by U-admin");

    // No person, two people, a name with no id, an id in lower case, or extra words.
    for (const text of [
      "export",
      "forget",
      "export @ana",
      "export u0ana",
      "export <@U0ANA> <@U0BEN>",
      "export U0ANA confirm",
      "forget U0ANA now",
      "forget U0ANA confirm please",
    ]) {
      expect(await say("U-admin", text)).toBe(PERSON_USAGE_TEXT);
    }
    expect(personJobs).toHaveLength(3);
  });

  it("lets only an admin see or change the people list (NIC-2056)", async () => {
    const { deps: d } = deps();
    const asked: string[] = [];
    const people = async (words: readonly string[], adminId: string) => {
      asked.push(`${words.join(" ")} by ${adminId}`);
      return "done";
    };
    const say = async (user: string, text: string, given: typeof people | undefined = people) =>
      replyText(
        await handleSlackCommands(signed({ command: "/coworker", text, user_id: user }), {
          ...d,
          people: given,
        }),
      );

    for (const text of ["people list", "people add U0ANA", "people remove U0ANA"]) {
      expect(await say("U-other", text)).toBe(PEOPLE_REFUSED_TEXT);
    }
    expect(asked).toEqual([]);
    expect(await say("U-admin", " People  add <@U0ANA|ana> ")).toBe("done");
    expect(asked).toEqual(["add <@U0ANA|ana> by U-admin"]);
    const without = await handleSlackCommands(
      signed({ command: "/coworker", text: "people list", user_id: "U-admin" }),
      d,
    );
    expect(replyText(without)).toBe(PEOPLE_UNAVAILABLE_TEXT);
  });

  it("throws when a person's job can't be queued, so Slack says the command failed (NIC-1698)", async () => {
    const { deps: d } = deps({ fail: true });
    await expect(
      handleSlackCommands(
        signed({ command: "/coworker", text: "export U0ANA", user_id: "U-admin" }),
        d,
      ),
    ).rejects.toThrow("no queue in this test");
  });

  it("lets an admin turn the coworker on and off in the channel they run it in (NIC-1687)", async () => {
    const { deps: d, switches, onChannels } = deps();
    const say = async (user: string, text: string, channel: string, name = "general") =>
      replyText(
        await handleSlackCommands(
          signed({
            command: "/coworker",
            text,
            user_id: user,
            channel_id: channel,
            channel_name: name,
          }),
          d,
        ),
      );
    expect(await say("U-other", "on", "C-new")).toBe(SWITCH_REFUSED_TEXT);
    expect(await say("U-other", " OFF ", "C-on")).toBe(SWITCH_REFUSED_TEXT);
    expect(switches).toEqual([]);

    expect(await say("U-admin", "on", "C-new")).toBe(TURNED_ON_TEXT);
    // NIC-2587: it can be turned on in a channel it isn't in, where it gets no mentions.
    expect(TURNED_ON_TEXT).toContain("If I'm not in this channel yet, invite me too");
    expect(ALREADY_ON_TEXT).toContain("If I'm not in this channel yet, invite me too");
    expect(await say("U-admin", "On", "C-new")).toBe(ALREADY_ON_TEXT);
    expect(await say("U-admin", "off", "C-on")).toBe(TURNED_OFF_TEXT);
    expect(await say("U-admin", "off", "C-on")).toBe(ALREADY_OFF_TEXT);
    expect(switches).toEqual(["on C-new U-admin", "on C-new U-admin", "off C-on", "off C-on"]);
    expect([...onChannels]).toEqual(["C-new"]);

    // A DM or group DM is always on: nothing is recorded.
    expect(await say("U-admin", "on", "D1", "directmessage")).toBe(DIRECT_SWITCH_TEXT);
    expect(await say("U-admin", "off", "G1", "mpdm-ana--ben-1")).toBe(DIRECT_SWITCH_TEXT);
    expect(switches).toHaveLength(4);
  });

  it("lets an admin turn follow-ups on and off in a channel the coworker is on in (NIC-1982)", async () => {
    const { deps: d, followUps } = deps();
    const say = async (user: string, text: string, channel = "C-on", name = "general") =>
      replyText(
        await handleSlackCommands(
          signed({
            command: "/coworker",
            text,
            user_id: user,
            channel_id: channel,
            channel_name: name,
          }),
          d,
        ),
      );
    expect(await say("U-other", "followups on")).toBe(FOLLOWUPS_REFUSED_TEXT);
    expect(await say("U-admin", "followups on", "C-new")).toBe(FOLLOWUPS_CHANNEL_OFF_TEXT);
    expect(await say("U-admin", "followups on", "D1", "directmessage")).toBe(FOLLOWUPS_DIRECT_TEXT);
    expect(await say("U-admin", "followups")).toBe(FOLLOWUPS_USAGE_TEXT);
    expect([...followUps]).toEqual([]);

    expect(await say("U-admin", "followups on")).toBe(FOLLOWUPS_ON_TEXT);
    expect(await say("U-admin", "Followups ON")).toBe(FOLLOWUPS_ALREADY_ON_TEXT);
    expect(await say("U-other", "followups off")).toBe(FOLLOWUPS_REFUSED_TEXT);
    expect([...followUps]).toEqual(["C-on"]);
    expect(await say("U-admin", "followups off")).toBe(FOLLOWUPS_OFF_TEXT);
    expect(await say("U-admin", "followups off")).toBe(FOLLOWUPS_ALREADY_OFF_TEXT);

    // Turning the coworker off ends them too.
    await say("U-admin", "followups on");
    await say("U-admin", "off");
    expect([...followUps]).toEqual([]);
  });

  it("logs each change an admin makes in a channel, and no other, for a restore (NIC-2553)", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { deps: d } = deps();
    const say = (text: string, channel: string, user = "U-admin") =>
      handleSlackCommands(
        signed({
          command: "/coworker",
          text,
          user_id: user,
          channel_id: channel,
          channel_name: "general",
        }),
        d,
      );
    // Each twice: the second changes nothing.
    for (const text of ["on", "followups on", "followups off", "off"]) {
      await say(text, "C-new");
      await say(text, "C-new");
    }
    await say("allow", "C-public");
    await say("allow", "C-public");
    await say("on", "C-other", "U-other");
    const change = { channel: "C-new", by: "U-admin" };
    expect(warn.mock.calls).toEqual([
      ["coworker: an admin turned the coworker on in a channel", change],
      ["coworker: an admin turned follow-ups on in a channel", change],
      ["coworker: an admin turned follow-ups off in a channel", change],
      ["coworker: an admin turned the coworker off in a channel", change],
      [
        "coworker: an admin ran /coworker allow in a channel",
        { channel: "C-public", by: "U-admin", result: "lifted" },
      ],
    ]);
    warn.mockRestore();
  });

  it("lets an admin lift the pause in the channel they run allow in (NIC-1673)", async () => {
    const { deps: d, allowed, onChannels } = deps();
    // Turned on, so the replies carry no note that the channel is off (NIC-1689).
    for (const channel of ["C-public", "C-other", "C-was-private"]) onChannels.add(channel);
    const say = async (user: string, channel: string) =>
      replyText(
        await handleSlackCommands(
          signed({ command: "/coworker", text: " Allow ", user_id: user, channel_id: channel }),
          d,
        ),
      );
    expect(await say("U-other", "C-public")).toBe(ALLOW_REFUSED_TEXT);
    expect(allowed).toEqual([]);
    for (const text of [ALLOWED_TEXT, NOT_CHANNEL_PAUSED_TEXT, PAUSE_CLEARED_TEXT]) {
      expect(text).toContain("`/coworker resume`");
    }
    expect(await say("U-admin", "C-public")).toBe(ALLOWED_TEXT);
    expect(await say("U-admin", "C-public")).toBe(NOT_CHANNEL_PAUSED_TEXT);
    expect(await say("U-admin", "C-other")).toBe(NOT_CHANNEL_PAUSED_TEXT);
    // Made public but not yet paused (NIC-1675).
    expect(await say("U-admin", "C-was-private")).toBe(PAUSE_CLEARED_TEXT);
    expect(await say("U-admin", "C-was-private")).toBe(NOT_CHANNEL_PAUSED_TEXT);
    expect(allowed).toEqual(["C-public", "C-public", "C-other", "C-was-private", "C-was-private"]);
  });

  it("says a channel is still off when an admin lifts its pause there (NIC-1689)", async () => {
    const { deps: d, allowed, onChannels } = deps();
    const say = async (channel: string, name = "general") =>
      replyText(
        await handleSlackCommands(
          signed({
            command: "/coworker",
            text: "allow",
            user_id: "U-admin",
            channel_id: channel,
            channel_name: name,
          }),
          d,
        ),
      );
    // C-public and C-was-private start off: only C-on is on.
    expect(await say("C-public")).toBe(`${ALLOWED_TEXT} ${STILL_OFF_TEXT}`);
    expect(await say("C-public")).toBe(`${NOT_CHANNEL_PAUSED_TEXT} ${STILL_OFF_TEXT}`);
    expect(await say("C-was-private")).toBe(`${PAUSE_CLEARED_TEXT} ${STILL_OFF_TEXT}`);
    onChannels.add("C-public");
    expect(await say("C-public")).toBe(NOT_CHANNEL_PAUSED_TEXT);
    // A DM or group DM is never paused and always on: nothing is read or changed.
    expect(await say("D1", "directmessage")).toBe(NOT_CHANNEL_PAUSED_TEXT);
    expect(await say("G1", "mpdm-a--b-1")).toBe(NOT_CHANNEL_PAUSED_TEXT);
    expect(allowed).toEqual(["C-public", "C-public", "C-was-private", "C-public"]);
  });

  it("lets an admin pause and resume the coworker (NIC-1661)", async () => {
    const { deps: d, switches, reads } = deps();
    const say = async (text: string) =>
      replyText(
        await handleSlackCommands(signed({ command: "/coworker", text, user_id: "U-admin" }), d),
      );
    expect(await say("pause")).toBe(PAUSED_TEXT);
    expect(await say(" PAUSE ")).toBe(ALREADY_PAUSED_TEXT);
    expect(await say("resume")).toBe(RESUMED_TEXT);
    expect(await say("resume")).toBe(NOT_PAUSED_TEXT);
    expect(switches).toEqual(["pause U-admin", "pause U-admin", "resume", "resume"]);
    expect(reads()).toBe(0);
  });

  describe("/coworker routine (NIC-1943)", () => {
    function routineDeps() {
      const { deps: d } = deps();
      const added: NewRoutine[] = [];
      return {
        added,
        deps: {
          ...d,
          routines: {
            add: async (routine: NewRoutine) => {
              added.push(routine);
              return { ok: true as const, id: added.length, existed: false };
            },
            list: async () => [],
            remove: async () => false,
            spentByRoutine: async () => new Map<number, number>(),
            routineCapUsd: 25,
            runCapUsd: 1,
          },
        },
      };
    }
    const say = async (
      d: Parameters<typeof handleSlackCommands>[1],
      text: string,
      user = "U-admin",
    ) =>
      replyText(
        await handleSlackCommands(
          signed({ command: "/coworker", text, user_id: user, team_id: "T1", channel_id: "C1" }),
          d,
        ),
      );

    it("adds a routine for an admin in the channel and workspace it's run in, keeping the prompt's case", async () => {
      const { added, deps: d } = routineDeps();
      const reply = await say(d, "Routine ADD daily at 08:00 | Who Shipped What?");
      expect(reply).toContain("Added routine 1");
      expect(added).toEqual([
        expect.objectContaining({
          workspaceId: "T1",
          channelId: "C1",
          createdBy: "U-admin",
          schedule: "daily at 08:00",
          timeZone: "UTC",
          prompt: "Who Shipped What?",
        }),
      ]);
      expect(await say(d, "routine list")).toBe(NO_ROUTINES_TEXT);
      expect(await say(d, "routine")).toBe(ROUTINE_USAGE_TEXT);
    });

    it("refuses anyone but an admin, and says when routines aren't set up", async () => {
      const { added, deps: d } = routineDeps();
      for (const text of ["routine add daily at 08:00 | hi", "routine list", "routine delete 1"]) {
        expect(await say(d, text, "U-someone")).toBe(ROUTINE_REFUSED_TEXT);
      }
      expect(added).toHaveLength(0);
      const { deps: none } = deps();
      expect(await say(none, "routine list")).toBe(ROUTINES_UNAVAILABLE_TEXT);
    });
  });

  describe("/coworker writes (NIC-1900)", () => {
    function writesDeps(sources = ["linear", "github"]) {
      const { deps: d } = deps();
      const calls: string[] = [];
      const off = new Map<string, { by: string; at: Date }>();
      const state = async (): Promise<WritesOff> => {
        const sourcesOff = new Map([...off].filter(([key]) => key !== ""));
        return { all: off.get(""), sources: sourcesOff };
      };
      return {
        calls,
        off,
        deps: {
          ...d,
          writes: {
            sources,
            switch: {
              state,
              turnOff: async (by: string, source?: string) => {
                calls.push(`off ${source ?? "all"} ${by}`);
                const key = source ?? "";
                if (off.has(key)) return false;
                off.set(key, { by, at: now });
                return true;
              },
              turnOn: async (source?: string) => {
                calls.push(`on ${source ?? "all"}`);
                return off.delete(source ?? "");
              },
            },
          },
        },
      };
    }
    const say = async (
      d: Parameters<typeof handleSlackCommands>[1],
      text: string,
      user = "U-admin",
    ) =>
      replyText(
        await handleSlackCommands(signed({ command: "/coworker", text, user_id: user }), d),
      );

    const none = { all: undefined, sources: new Map() };

    it("lets an admin turn every write off and on, and shows what is off", async () => {
      const { deps: d, calls } = writesDeps();
      expect(await say(d, "writes")).toBe("Writes are on everywhere.");
      expect(await say(d, "writes off")).toBe(writesOffText(true, undefined));
      expect(await say(d, "writes OFF")).toBe(writesOffText(false, undefined));
      expect(await say(d, "writes")).toBe(
        `Writes are off everywhere, since ${now.toISOString()}, by <@U-admin>.`,
      );
      expect(await say(d, "writes on")).toBe(writesOnText(true, undefined, none));
      expect(calls).toEqual(["off all U-admin", "off all U-admin", "on all"]);
    });

    it("lets an admin turn one configured source's writes off and on", async () => {
      const { deps: d, calls } = writesDeps();
      expect(await say(d, "writes off Linear")).toBe(writesOffText(true, "linear"));
      expect(await say(d, "writes")).toContain("Writes to linear are off");
      expect(await say(d, "writes on linear")).toBe(writesOnText(true, "linear", none));
      expect(calls).toEqual(["off linear U-admin", "on linear"]);
    });

    it("logs each change of the writes switch, and no other, for a restore (NIC-2553)", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const { deps: d } = writesDeps();
      for (const text of ["writes off", "writes on", "writes off linear", "writes on linear"]) {
        await say(d, text);
        await say(d, text);
      }
      expect(warn.mock.calls).toEqual([
        ["coworker: an admin turned writes off", { by: "U-admin", source: "all" }],
        ["coworker: an admin turned writes on", { by: "U-admin", source: "all" }],
        ["coworker: an admin turned writes off", { by: "U-admin", source: "linear" }],
        ["coworker: an admin turned writes on", { by: "U-admin", source: "linear" }],
      ]);
      warn.mockRestore();
    });

    it("says what is still off after turning writes on (NIC-2260)", async () => {
      const { deps: d } = writesDeps();
      await say(d, "writes off linear");
      const everywhere = await say(d, "writes on");
      expect(everywhere).toContain("Nothing changed: the switch for every write was already on.");
      expect(everywhere).toContain("Writes to linear are off");
      await say(d, "writes off");
      const linear = await say(d, "writes on linear");
      expect(linear).toContain("I turned on the switch for linear. Still off:");
      expect(linear).toContain("Writes are off everywhere");
      expect(linear).not.toContain("Writes to linear are off");
      expect(await say(d, "writes on")).toBe("Writes are on again everywhere.");
      expect(await say(d, "writes on")).toBe(
        "Writes were already on everywhere, so nothing changed.",
      );
    });

    it("still says writes are on when it can't read what is off (NIC-2260)", async () => {
      const { deps: d } = writesDeps();
      await say(d, "writes off linear");
      vi.spyOn(d.writes!.switch, "state").mockRejectedValue(new Error("database down"));
      expect(await say(d, "writes on linear")).toContain("Writes are on again for linear, unless");
    });

    it("turns writes back on for a source that left the config while off (NIC-2169)", async () => {
      const { deps: d, off } = writesDeps();
      off.set("notion", { by: "U-admin", at: now });
      expect(await say(d, "writes on notion")).toBe(writesOnText(true, "notion", none));
      expect(await say(d, "writes")).toBe("Writes are on everywhere.");
      expect(await say(d, "writes on notion")).toBe(writesUsageText(["linear", "github"]));
    });

    it("answers a source it doesn't know, or another form, with how to use it", async () => {
      const { deps: d, calls } = writesDeps();
      for (const text of ["writes off notion", "writes stop", "writes off linear now"]) {
        expect(await say(d, text)).toBe(writesUsageText(["linear", "github"]));
      }
      expect(calls).toEqual([]);
    });

    it("refuses anyone not in coworker.admins, and changes nothing", async () => {
      const { deps: d, calls } = writesDeps();
      for (const text of ["writes", "writes off", "writes on linear"]) {
        expect(await say(d, text, "U-ben")).toBe(WRITES_REFUSED_TEXT);
      }
      expect(calls).toEqual([]);
      expect(await say(deps().deps, "writes off")).toBe(WRITES_UNAVAILABLE_TEXT);
    });

    it("says writes are on for a source while every write is off, and names both", () => {
      const at = new Date("2026-12-11T09:00:00.000Z");
      const text = writesStateText({
        all: { by: "U-a", at },
        sources: new Map([["linear", { by: "U-b", at }]]),
      });
      expect(text.split("\n")).toEqual([
        `Writes are off everywhere, since ${at.toISOString()}, by <@U-a>.`,
        `Writes to linear are off, since ${at.toISOString()}, by <@U-b>.`,
      ]);
    });
  });

  it("refuses pause and resume to anyone not in coworker.admins, and changes nothing", async () => {
    const { deps: d, switches } = deps();
    for (const text of ["pause", "resume"]) {
      const response = await handleSlackCommands(
        signed({ command: "/coworker", text, user_id: "U-ben" }),
        d,
      );
      expect(replyText(response)).toBe(PAUSE_REFUSED_TEXT);
    }
    expect(switches).toEqual([]);
  });

  it("throws when the switch can't be changed, so Slack says the command failed", async () => {
    await expect(
      handleSlackCommands(
        signed({ command: "/coworker", text: "pause", user_id: "U-admin" }),
        deps({ fail: true }).deps,
      ),
    ).rejects.toThrow("no database");
  });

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
    for (const text of ["", "help", "spending", "pause now"]) {
      const { deps: d, reads } = deps();
      const response = await handleSlackCommands(
        signed({ command: "/coworker", text, user_id: "U-admin" }),
        d,
      );
      expect(replyText(response)).toBe(HELP_TEXT);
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

  it("queues last month's CSV for an admin (NIC-2582)", async () => {
    const { deps: d, exports } = deps();
    const response = await handleSlackCommands(
      signed({ command: "/coworker", text: "spend csv last", user_id: "U-admin" }),
      d,
    );
    expect(replyText(response)).toBe(SPEND_EXPORT_LAST_QUEUED_TEXT);
    expect(exports).toEqual(["U-admin last"]);
  });

  it("refuses the CSV export to anyone not in coworker.admins, and queues nothing", async () => {
    const { deps: d, exports } = deps();
    for (const text of ["spend csv", "spend csv last"]) {
      const form = { command: "/coworker", text, user_id: "U-ben" };
      expect(replyText(await handleSlackCommands(signed(form), d))).toBe(SPEND_EXPORT_REFUSED_TEXT);
    }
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
        "$5.00 of it is held by turns that are running or crashed.",
        "40 turns (each try counts), about $3.00 a day. At that rate the month ends near $93.00.",
        "*Top channels*",
        "• <#C-general> $20.00",
        "• <#C-random> $10.00",
        "*Top people*",
        "• <@U-ana> $18.00",
      ].join("\n"),
    );
  });

  it("adds up DMs in one line (NIC-2265)", () => {
    const text = spendReportText({ ...report, dmUsd: 7.5 }, 100, true);
    expect(text).toContain("• <#C-random> $10.00\n*DMs, all together:* $7.50\n*Top people*");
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
      dmUsd: 0,
      topPeople: [],
    };
    expect(spendReportText(empty, 100, true)).toBe(
      [
        "*The coworker's spend for December 2026*",
        "Used $0.00 of the $100.00 monthly limit (0%).",
        "1 turn (each try counts), about $0.00 a day. At that rate the month ends near $0.00.",
      ].join("\n"),
    );
  });
});

describe("spendReportText for an ended month (NIC-1645)", () => {
  it("says final and gives the average over the whole month, with no projection or limit (NIC-2430)", () => {
    expect(spendReportText(report, 100, true, true)).toBe(
      [
        "*The coworker's final spend for December 2026*",
        "Used $30.00.",
        "$5.00 of it is held by turns that never recorded their cost.",
        "40 turns (each try counts), about $0.97 a day.",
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
      ["*The coworker's final spend for December 2026*", "Used $30.00."].join("\n"),
    );
  });
});

describe("/coworker connect and disconnect (NIC-1871)", () => {
  /** Connections for two sources, where only U-ana is a person the coworker answers. */
  function connections(granted: Set<string>, calls: string[]): SourceConnections {
    return {
      sources: ["notion", "linear"],
      withoutTools: new Set(),
      async link(userId, source) {
        calls.push(`link ${userId} ${source}`);
        if (userId !== "U-ana") return { ok: false, reply: "not on the list" };
        return { ok: true, url: `https://api.example.test/connect?link=${source}` };
      },
      async disconnect(userId, source) {
        calls.push(`disconnect ${userId} ${source}`);
        if (userId !== "U-ana") return { ok: false, reply: "not on the list" };
        const removed = granted.delete(source);
        // The source confirms the revoke for notion only.
        return { ok: true, removed, revoked: removed && source === "notion" };
      },
    };
  }

  function sayer(connected: SourceConnections | undefined, stored = new Set<string>()) {
    const { deps: d } = deps();
    return async (user: string, text: string) =>
      replyText(
        await handleSlackCommands(signed({ command: "/coworker", text, user_id: user }), {
          ...d,
          connections: connected,
          forgetSignIn: async (userId, source) => stored.delete(`${userId} ${source}`),
        }),
      );
  }

  it("replies with a link that only the person sees", async () => {
    const calls: string[] = [];
    const say = sayer(connections(new Set(), calls));
    expect(await say("U-ana", "connect Notion")).toBe(
      connectLinkText("notion", "https://api.example.test/connect?link=notion", 10),
    );
    expect(connectLinkText("notion", "https://x.test/c", 10)).toBe(
      "<https://x.test/c|Connect notion> within 10 minutes. The link asks you to sign in with Slack, then with notion, and works only for you. After that, I read notion as you when you ask me something.",
    );
    expect(calls).toEqual(["link U-ana notion"]);
  });

  it("gives someone the coworker wouldn't answer its reply, and no link", async () => {
    const say = sayer(connections(new Set(), []));
    expect(await say("U-ben", "connect notion")).toBe("not on the list");
    expect(await say("U-ben", "disconnect notion")).toBe(
      `not on the list ${EARLIER_DISCONNECT_TEXT}`,
    );
  });

  it("deletes the person's grant, and says when there was none", async () => {
    const calls: string[] = [];
    const say = sayer(connections(new Set(["linear", "notion"]), calls));
    expect(await say("U-ana", "disconnect linear")).toBe(disconnectedText("linear", true, false));
    expect(await say("U-ana", "disconnect linear")).toBe(disconnectedText("linear", false, false));
    expect(disconnectedText("linear", false, false)).toBe(
      "You aren't connected to linear, so there was nothing to disconnect. If Slack said that an earlier disconnect failed, it may have worked: to be sure, remove my access in your account's settings at the source.",
    );
    expect(calls).toEqual(["disconnect U-ana linear", "disconnect U-ana linear"]);
  });

  it("says whether the source confirmed it ended the sign-in", async () => {
    const say = sayer(connections(new Set(["linear", "notion"]), []));
    expect(await say("U-ana", "disconnect notion")).toBe(
      "Disconnected notion. I no longer read it as you, and notion has ended my latest sign-in. If you connected it more than once, an earlier one may still work: to be sure, remove my access in your notion account's settings.",
    );
    expect(await say("U-ana", "disconnect linear")).toBe(
      "Disconnected linear. I no longer read it as you. linear didn't confirm it ended my sign-in, so to be sure, remove my access in your linear account's settings.",
    );
  });

  it("names the sources for no source, an unknown one or extra words, and calls nothing", async () => {
    const calls: string[] = [];
    const say = sayer(connections(new Set(), calls));
    for (const verb of ["connect", "disconnect"] as const) {
      for (const rest of ["", " jira", " notion now", " notion linear"]) {
        const reply = await say("U-ana", `${verb}${rest}`);
        expect(reply.startsWith(sourceUsageText(verb, ["notion", "linear"]))).toBe(true);
      }
    }
    expect(sourceUsageText("connect", ["notion", "linear"])).toBe(
      "Name a source: `/coworker connect <source>`. The sources are `notion`, `linear`.",
    );
    expect(calls).toEqual([]);
  });

  it("deletes the person's own sign-in to a source no longer in the config (NIC-2149)", async () => {
    const calls: string[] = [];
    const stored = new Set(["U-ana github", "U-ana jira", "U-ben github"]);
    const some = sayer(connections(new Set(), calls), stored);
    const none = sayer(undefined, stored);
    expect(await some("U-ana", "disconnect GitHub")).toBe(disconnectedText("github", true, false));
    expect(await some("U-ana", "disconnect github")).toBe(
      `${sourceUsageText("disconnect", ["notion", "linear"])} ${EARLIER_DISCONNECT_TEXT}`,
    );
    expect(await none("U-ana", "connect jira")).toBe(NO_SOURCES_TEXT);
    expect(await none("U-ana", "disconnect jira")).toBe(disconnectedText("jira", true, false));
    expect(await none("U-ana", "disconnect jira")).toBe(
      `${NO_SOURCES_TEXT} ${EARLIER_DISCONNECT_TEXT}`,
    );
    expect([...stored]).toEqual(["U-ben github"]);
    expect(calls).toEqual([]);
  });

  it("logs a disconnect that deleted a sign-in, and no other (NIC-2159)", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const say = sayer(connections(new Set(["linear"]), []), new Set(["U-ana github"]));
    for (const source of ["linear", "linear", "github", "github"]) {
      await say("U-ana", `disconnect ${source}`);
    }
    expect(warn.mock.calls).toEqual([
      ["coworker: a person disconnected a source", { by: "U-ana", source: "linear" }],
      ["coworker: a person disconnected a source", { by: "U-ana", source: "github" }],
    ]);
    warn.mockRestore();
  });

  it("says there's nothing to connect when no custom source is set up", async () => {
    const say = sayer(undefined);
    expect(await say("U-ana", "connect notion")).toBe(NO_SOURCES_TEXT);
    expect(await say("U-ana", "disconnect")).toBe(NO_SOURCES_TEXT);
    const empty = sayer({ ...connections(new Set(), []), sources: [] });
    expect(await empty("U-ana", "connect notion")).toBe(NO_SOURCES_TEXT);
  });

  it("says that a source with the team's token needs no connecting (NIC-2705)", async () => {
    const custom = { ...connections(new Set(), []), sources: ["notion"] };
    for (const say of [sayer(undefined), sayer(custom)]) {
      expect(await say("U-ana", "connect Linear")).toBe(teamSourceText("linear"));
    }
    expect(await sayer(custom)("U-ana", "connect jira")).toBe(
      sourceUsageText("connect", ["notion"]),
    );
  });

  it("doesn't connect a source with no allowed tool, but still disconnects it (NIC-2458)", async () => {
    const calls: string[] = [];
    const all = connections(new Set(["linear"]), calls);
    const say = sayer({ ...all, withoutTools: new Set(["linear"]) });
    expect(await say("U-ana", "connect linear")).toBe(withoutToolsText("linear"));
    expect(calls).toEqual([]);
    expect(await say("U-ana", "disconnect linear")).toBe(disconnectedText("linear", true, false));
    expect(await say("U-ana", "connect notion")).toContain("Connect notion");
  });

  it("tells everyone about connect in the help text", () => {
    expect(HELP_TEXT).toContain("`/coworker connect <source>`");
    // NIC-2587: a question typed after the command gets this text, so it starts with how to ask.
    expect(HELP_TEXT).toMatch(/^To ask me something, mention me/);
  });
});
