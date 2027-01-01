import { describe, expect, it } from "vitest";

import type { ChannelMessage } from "./question.js";
import {
  CHANNEL_BUDGET_MS,
  QUESTION_BUDGET_MS,
  FOLLOWUP_OFFER,
  FOLLOWUPS_ANNOUNCEMENT,
  sendFollowUps,
  type FollowUpDeps,
} from "./send.js";

const now = new Date("2027-01-04T12:00:00.000Z");
/** When Slack says a post went out: a slow one, well after the pass started. */
const postedAt = new Date("2027-01-04T12:00:12.000Z");
const announcedAt = new Date("2027-01-04T06:00:00.000Z");
const at = (iso: string) => String(new Date(iso).getTime() / 1000);
const first = at("2027-01-04T08:00:00Z");
const second = at("2027-01-04T09:00:00Z");
const question = (ts: string): ChannelMessage => ({ ts, user: "U1", text: "Who owns billing?" });

function setup(
  options: {
    announcedAt?: Date | undefined;
    unreadable?: boolean;
    gone?: boolean;
    offered?: string[];
    postFails?: boolean;
    timeLeft?: number;
    /** People the coworker would refuse. */
    refused?: string[];
    messages?: ChannelMessage[];
    cut?: boolean;
  } = {},
) {
  const log: string[] = [];
  const offered = new Set(options.offered);
  const waiting = [
    { channelId: "C1", announcedAt: "announcedAt" in options ? options.announcedAt : announcedAt },
  ];
  const deps: FollowUpDeps = {
    store: {
      claim: async () => waiting.shift(),
      announced: async (channelId, at) =>
        void log.push(`announced ${channelId} at ${at.toISOString()}`),
      turnOff: async (channelId) => {
        log.push(`off ${channelId}`);
        return true;
      },
      offer: async (_channelId, messageId) => {
        if (offered.has(messageId)) return false;
        offered.add(messageId);
        return true;
      },
    },
    monthSpent: async () => false,
    mayRead: async () => options.unreadable !== true,
    channelGone: () => options.gone === true,
    history: async (channelId, since) => {
      log.push(`read ${channelId} since ${since.toISOString()}`);
      return {
        messages: options.messages ?? [question(second), question(first)],
        cut: options.cut === true,
      };
    },
    mayAsk: async (userId) => options.refused?.includes(userId) !== true,
    post: async (channelId, text, threadId) => {
      log.push(`post ${channelId} ${threadId ?? "-"} ${text}`);
      if (options.postFails) throw new Error("no Slack in this test");
      return postedAt;
    },
    now: () => now,
    timeLeft: () => options.timeLeft ?? 60_000,
  };
  return { deps, log, offered };
}

const read = `read C1 since ${announcedAt.toISOString()}`;

describe("sendFollowUps (NIC-1982)", () => {
  it("offers once, in the thread of the oldest unanswered question", async () => {
    const { deps, log } = setup();
    expect(await sendFollowUps(deps)).toEqual({ checked: 1, offered: 1, failed: 0 });
    expect(log).toEqual([read, `post C1 ${first} ${FOLLOWUP_OFFER}`]);
  });

  it("tells the channel first, and reads nothing in that pass", async () => {
    const { deps, log } = setup({ announcedAt: undefined });
    expect(await sendFollowUps(deps)).toEqual({ checked: 1, offered: 0, failed: 0 });
    expect(log).toEqual([
      `post C1 - ${FOLLOWUPS_ANNOUNCEMENT}`,
      `announced C1 at ${postedAt.toISOString()}`,
    ]);
  });

  it("reads no further back than a day", async () => {
    const { deps, log } = setup({ announcedAt: new Date("2026-12-01T00:00:00Z"), messages: [] });
    await sendFollowUps(deps);
    expect(log).toEqual(["read C1 since 2027-01-03T12:00:00.000Z"]);
  });

  it("passes over a question soon after the first message read, as its asker may have asked before (NIC-2679)", async () => {
    const alert = { ts: at("2027-01-04T08:45:00Z"), bot_id: "B1" };
    const busy = setup({ messages: [question(second), alert], cut: true });
    expect(await sendFollowUps(busy.deps)).toMatchObject({ offered: 0 });
    // Not after the announcement, which would take the first half hour's questions out for good.
    const soon = setup({ messages: [question(at("2027-01-04T06:20:00Z"))] });
    expect(await sendFollowUps(soon.deps)).toMatchObject({ offered: 1 });
  });

  it("passes over a question that had its offer", async () => {
    const { deps, log } = setup({ offered: [first] });
    await sendFollowUps(deps);
    expect(log).toEqual([read, `post C1 ${second} ${FOLLOWUP_OFFER}`]);
  });

  it("passes over a person the coworker would refuse, and uses no offer on them (NIC-2253)", async () => {
    const messages = [{ ...question(first), user: "U-guest" }, question(second)];
    const { deps, log, offered } = setup({ refused: ["U-guest"], messages });
    expect(await sendFollowUps(deps)).toEqual({ checked: 1, offered: 1, failed: 0 });
    expect(log).toEqual([read, `post C1 ${second} ${FOLLOWUP_OFFER}`]);
    expect([...offered]).toEqual([second]);
  });

  it("goes on to the next question when an author can't be looked up (NIC-2253)", async () => {
    const messages = [{ ...question(first), user: "U-lost" }, question(second)];
    const { deps, offered } = setup({ messages });
    const mayAsk = async (userId: string) => {
      if (userId === "U-lost") throw new Error("no Slack in this test");
      return true;
    };
    expect(await sendFollowUps({ ...deps, mayAsk })).toMatchObject({ offered: 1, failed: 0 });
    expect([...offered]).toEqual([second]);
  });

  it("looks at no question once too little time is left for one (NIC-2253)", async () => {
    const { deps, offered } = setup();
    const left = [CHANNEL_BUDGET_MS, QUESTION_BUDGET_MS - 1];
    const slow = { ...deps, timeLeft: () => left.shift() ?? 0 };
    expect(await sendFollowUps(slow)).toEqual({ checked: 1, offered: 0, failed: 0 });
    expect([...offered]).toEqual([]);
  });

  it.each([
    ["too little time is left", { timeLeft: CHANNEL_BUDGET_MS - 1 }, 0],
    ["the channel may not be read", { unreadable: true }, 1],
  ])("reads and posts nothing when %s", async (_why, options, checked) => {
    const { deps, log } = setup(options);
    expect(await sendFollowUps(deps)).toEqual({ checked, offered: 0, failed: 0 });
    expect(log).toEqual([]);
  });

  it("turns follow-ups off in a channel the bot can't post in (NIC-1996)", async () => {
    const { deps, log } = setup({ announcedAt: undefined, postFails: true, gone: true });
    expect(await sendFollowUps(deps)).toEqual({ checked: 1, offered: 0, failed: 0 });
    expect(log).toEqual([`post C1 - ${FOLLOWUPS_ANNOUNCEMENT}`, "off C1"]);
  });

  it("counts a failed post, and doesn't make that offer again", async () => {
    const { deps, offered } = setup({ postFails: true });
    expect(await sendFollowUps(deps)).toEqual({ checked: 1, offered: 0, failed: 1 });
    expect([...offered]).toEqual([first]);
  });
});
