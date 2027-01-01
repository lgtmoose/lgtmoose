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

  describe("leaves out what a message's blocks mark (NIC-2680)", () => {
    const typed = (text: string, strike = false) => ({ type: "text", text, style: { strike } });
    const pray = { type: "emoji", name: "pray" };
    const known = "Does anyone know?";

    it.each<[string, boolean, object[]]>([
      [`${known}:pray:`, true, [typed(known), pray]],
      [`${known}:pray::skin-tone-2: thanks`, true, [typed(known), pray, typed(" thanks")]],
      ["lunch?:pray:", false, [typed("lunch?"), pray]],
      ["lunch? :pray: ok", false, [typed("lunch? "), pray, typed(" ok")]],
      [`~${known}~ found it, thanks`, false, [typed(known, true), typed(" found it, thanks")]],
      [`*~${known}~* found it, thanks`, false, [typed(known, true), typed(" found it, thanks")]],
      ["~Does R&amp;D know~? found it", false, [typed("Does R&D know", true), typed("? found it")]],
      ["~`x` fails?~ fixed it now", false, [typed("x", true), typed(" fails?", true)]],
      [`~Not this one.~ ${known}`, true, [typed("Not this one.", true), typed(` ${known}`)]],
      ["Is it ~€500? (~€50 before)", true, [typed("Is it ~€500? (~€50 before)")]],
      [`&gt; ${known}\nI wrote that up`, false, [typed("I wrote that up")]],
    ])("%s", (text, expected, elements) => {
      const blocks = [{ type: "rich_text", elements: [{ type: "rich_text_section", elements }] }];
      expect(unansweredQuestions([ask({ text, blocks })], now)).toHaveLength(expected ? 1 : 0);
    });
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
