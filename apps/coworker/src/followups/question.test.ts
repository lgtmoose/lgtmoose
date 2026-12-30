import { describe, expect, it } from "vitest";

import { unansweredQuestions as findQuestions, type ChannelMessage } from "./question.js";

const now = new Date("2027-01-04T12:00:00.000Z");
/** A message's id, posted this many minutes before `now`. */
const ago = (minutes: number) => String(now.getTime() / 1000 - minutes * 60);
const ask = (extra: Partial<ChannelMessage> = {}): ChannelMessage => ({
  type: "message",
  user: "U1",
  ts: ago(180),
  text: "How do I rotate the staging key?",
  ...extra,
});

/** The ids of the questions found. */
const unansweredQuestions = (messages: readonly ChannelMessage[], at: Date) =>
  findQuestions(messages, at).map((question) => question.messageId);

describe("unansweredQuestions (NIC-1982)", () => {
  it("names who asked (NIC-2253)", () => {
    expect(findQuestions([ask()], now)).toEqual([{ messageId: ago(180), userId: "U1" }]);
  });

  it("picks a person's question that waited two hours to a day, oldest first", () => {
    const later = ask({ ts: ago(130) });
    expect(unansweredQuestions([later, ask()], now)).toEqual([ago(180), ago(130)]);
  });

  it.each<[string, Partial<ChannelMessage>]>([
    ["is too recent", { ts: ago(119) }],
    ["is over a day old", { ts: ago(24 * 60 + 1) }],
    ["has a reply", { reply_count: 1 }],
    ["has a reaction", { reactions: [{ name: "eyes" }] }],
    ["comes from a bot", { bot_id: "B1" }],
    ["comes from Slackbot", { user: "USLACKBOT" }],
    ["is a channel event", { subtype: "channel_topic" }],
    ["mentions a person", { text: "<@U2> can you look at this?" }],
    ["mentions a group", { text: "<!subteam^S1> can you look at this?" }],
    ["asks nothing", { text: "The staging key is rotated now." }],
    ["has its question mark in a link", { text: "Docs are at <https://example.com/?a=1>" }],
    ["has its question mark in code", { text: "This works now: `a ? b : c`" }],
    ["quotes a question", { text: "&gt; how does it work?\nI wrote that up" }],
    ["has its question struck out", { text: "~Does anyone know the password?~ found it, thanks" }],
    ["is only a word or two", { text: "lunch?" }],
    ["is only a word or two in Chinese", { text: "午饭？" }],
  ])("skips a message that %s", (_why, extra) => {
    expect(unansweredQuestions([ask(extra)], now)).toEqual([]);
  });

  it.each([
    "デプロイが失敗した原因は何ですか？よろしくお願いします。",
    "本番のログはどこですか？（ステージングではなく）",
    "部署为什么失败了？",
    "배포가 왜 실패했나요?",
  ])("picks a Chinese, Japanese or Korean question (NIC-2519): %s", (text) => {
    expect(unansweredQuestions([ask({ text })], now)).toHaveLength(1);
  });

  it.each([
    "Can anyone help me with the deploy?:pray:",
    "Is ~the old key~ the new key in use now?",
    "It takes ~5 minutes, is that normal? Mine took ~20 minutes",
  ])("picks a question that ends in an emoji or has a tilde (NIC-2680): %s", (text) => {
    expect(unansweredQuestions([ask({ text })], now)).toHaveLength(1);
  });

  it("picks only the last of the questions one person asks close together (NIC-2679)", () => {
    const first = ask({ text: "Is staging down for anyone else?" });
    const second = ask({ ts: ago(160), text: "Or is it just my VPN?" });
    const third = ask({ ts: ago(140), text: "Should I restart it?" });
    expect(unansweredQuestions([first, second, third], now)).toEqual([ago(140)]);
    const answered = { ...third, reply_count: 1 };
    expect(unansweredQuestions([first, second, answered], now)).toEqual([]);
    const toCoworker = ask({ ts: ago(170), text: "<@UBOT> is staging down?" });
    expect(unansweredQuestions([first, toCoworker], now)).toEqual([]);
    const later = ask({ ts: ago(149), text: "Is staging back up now?" });
    expect(unansweredQuestions([first, later], now)).toEqual([ago(180), ago(149)]);
  });

  it("skips a question someone else spoke after within half an hour, as that may answer it", () => {
    const said = (user: string, minutes: number, extra: Partial<ChannelMessage> = {}) =>
      ask({ user, ts: ago(minutes), text: "In the vault.", ...extra });
    expect(unansweredQuestions([ask(), said("U2", 160)], now)).toEqual([]);
    expect(unansweredQuestions([ask(), said("U2", 140)], now)).toEqual([ago(180)]);
    expect(unansweredQuestions([ask(), said("U1", 160)], now)).toEqual([ago(180)]);
    expect(unansweredQuestions([ask(), said("U9", 160, { bot_id: "B1" })], now)).toEqual([
      ago(180),
    ]);
    // A notice, such as someone joining, answers nothing; a file or a reply sent to the channel may.
    for (const subtype of ["channel_join", "channel_leave", "channel_topic"]) {
      expect(unansweredQuestions([ask(), said("U2", 160, { subtype })], now)).toEqual([ago(180)]);
    }
    for (const subtype of ["file_share", "thread_broadcast", "me_message"]) {
      expect(unansweredQuestions([ask(), said("U2", 160, { subtype })], now)).toEqual([]);
    }
  });
});
