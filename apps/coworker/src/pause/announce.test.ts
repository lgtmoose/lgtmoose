import { describe, expect, it } from "vitest";

import type { SlackCall } from "../chat/slack/index.js";
import {
  announcingSwitch,
  createSwitchAnnouncer,
  switchChangeText,
  type SwitchChange,
} from "./announce.js";
import type { PauseState, PauseSwitch } from "./store.js";

function recorder() {
  const logs: { message: string; detail: Readonly<Record<string, unknown>> }[] = [];
  const posts: Readonly<Record<string, unknown>>[] = [];
  const log = (message: string, detail: Readonly<Record<string, unknown>>) => {
    logs.push({ message, detail });
  };
  const call = (async (method: string, body: Readonly<Record<string, unknown>>) => {
    expect(method).toBe("chat.postMessage");
    posts.push(body);
    return { ok: true };
  }) as SlackCall;
  return { logs, posts, log, call };
}

describe("createSwitchAnnouncer (NIC-1666)", () => {
  it("logs each change and posts it to the alert channel", async () => {
    const { logs, posts, log, call } = recorder();
    const announce = createSwitchAnnouncer({ channel: "C0ALERTS", call, log });
    await announce("paused", "U0ADMIN");
    await announce("resumed", "U0OTHER");
    expect(logs).toEqual([
      { message: "coworker: kill switch changed", detail: { change: "paused", by: "U0ADMIN" } },
      { message: "coworker: kill switch changed", detail: { change: "resumed", by: "U0OTHER" } },
    ]);
    expect(posts).toEqual([
      { channel: "C0ALERTS", text: switchChangeText("paused", "U0ADMIN") },
      { channel: "C0ALERTS", text: switchChangeText("resumed", "U0OTHER") },
    ]);
    expect(switchChangeText("paused", "U0ADMIN")).toBe(
      "<@U0ADMIN> paused the coworker. It starts no new turn anywhere until an admin resumes it. A write approved meanwhile fails and has to be asked for again, and a routine's run due then is skipped.",
    );
    expect(switchChangeText("resumed", "U0OTHER")).toBe(
      "<@U0OTHER> resumed the coworker. It is answering again.",
    );
  });

  it("only logs without a channel or a bot token", async () => {
    for (const options of [{ call: recorder().call }, { channel: "C0ALERTS" }]) {
      const { logs, posts, log } = recorder();
      await createSwitchAnnouncer({ ...options, log })("paused", "U0ADMIN");
      expect(logs).toHaveLength(1);
      expect(posts).toEqual([]);
    }
  });

  it("logs a failed post instead of throwing", async () => {
    const { logs, log } = recorder();
    const failing = (async () => {
      throw new Error("Slack chat.postMessage failed: channel_not_found");
    }) as SlackCall;
    await createSwitchAnnouncer({ channel: "C0ALERTS", call: failing, log })("resumed", "U0ADMIN");
    expect(logs[1]).toEqual({
      message: "coworker: couldn't post the kill switch change",
      detail: { change: "resumed", error: "Slack chat.postMessage failed: channel_not_found" },
    });
  });
});

describe("announcingSwitch (NIC-1666)", () => {
  it("announces a pause or resume that changed the switch, and nothing else", async () => {
    let state: PauseState | undefined;
    const inner: PauseSwitch = {
      state: async () => state,
      pause: async (userId) => {
        if (state !== undefined) return false;
        state = { pausedBy: userId, pausedAt: new Date(0) };
        return true;
      },
      resume: async () => {
        const was = state !== undefined;
        state = undefined;
        return was;
      },
    };
    const said: string[] = [];
    const announced = announcingSwitch(inner, async (change: SwitchChange, userId) => {
      said.push(`${change} ${userId}`);
    });
    expect(await announced.pause("U0ADMIN")).toBe(true);
    expect(await announced.pause("U0OTHER")).toBe(false);
    expect((await announced.state())?.pausedBy).toBe("U0ADMIN");
    expect(await announced.resume("U0OTHER")).toBe(true);
    expect(await announced.resume("U0ADMIN")).toBe(false);
    expect(said).toEqual(["paused U0ADMIN", "resumed U0OTHER"]);
  });
});
