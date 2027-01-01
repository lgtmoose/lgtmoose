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

  describe("reads a message's rich text (NIC-2680)", () => {
    const typed = (text: string, style = {}) => ({ type: "text", text, style });
    const section = (...elements: object[]) => ({ type: "rich_text_section", elements });
    const question = typed("Does anyone know the wifi password?");
    const emoji = { type: "emoji", name: "pray" };
    const picked = (...elements: object[]) =>
      unansweredQuestions([ask({ blocks: [{ type: "rich_text", elements }] })], now).length === 1;

    it.each<[string, boolean, object[]]>([
      ["a question", true, [section(question)]],
      ["one with an emoji right after it", true, [section(question, emoji)]],
      ["one in two styles", true, [section(typed("Does anyone "), typed("know?", { bold: true }))]],
      [
        "a struck-out one",
        false,
        [section({ ...question, style: { strike: true } }, typed(" ok"))],
      ],
      ["one in code", false, [section({ ...question, style: { code: true } })]],
      [
        "a quoted one",
        false,
        [{ type: "rich_text_quote", elements: [question] }, section(typed("Yes"))],
      ],
      ["a code block", false, [{ type: "rich_text_preformatted", elements: [question] }]],
      ["a word and an emoji", false, [section(typed("lunch?"), emoji)]],
      ["a list", true, [{ type: "rich_text_list", elements: [section(question), section(emoji)] }]],
    ])("%s", (_what, expected, elements) => {
      expect(picked(...elements)).toBe(expected);
    });

    it("reads the plain text when there is none", () => {
      const image = ask({ blocks: [{ type: "image" }] });
      expect(unansweredQuestions([image], now)).toHaveLength(1);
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
