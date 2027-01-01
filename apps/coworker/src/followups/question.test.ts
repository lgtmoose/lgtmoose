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
const unansweredQuestions = (messages: readonly ChannelMessage[], at: Date, readFrom?: Date) =>
  findQuestions(messages, at, readFrom).map((question) => question.messageId);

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
    ["is about a day old", { ts: ago(23.5 * 60 + 1) }],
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

  it("picks the first of the questions one person asks close together (NIC-2679)", () => {
    const first = ask({ text: "Is staging down for anyone else?" });
    const second = (extra: Partial<ChannelMessage> = {}) =>
      ask({ ts: ago(160), text: "Can anyone help?", ...extra });
    expect(unansweredQuestions([first, second()], now)).toEqual([ago(180)]);
    expect(unansweredQuestions([first, second({ subtype: "file_share" })], now)).toHaveLength(1);
    expect(unansweredQuestions([first, second({ reply_count: 1 })], now)).toEqual([]);
    const mention = { text: "<@UBOT> is it down?", reply_count: 1 };
    expect(unansweredQuestions([first, second(mention)], now)).toEqual([]);
    const short = { text: "anyone?", reply_count: 1 };
    expect(unansweredQuestions([first, second(short)], now)).toEqual([]);
    const answered = { ...first, subtype: "file_share", reply_count: 1 };
    expect(unansweredQuestions([answered, second()], now)).toEqual([]);
    expect(unansweredQuestions([{ ...answered, text: "DB down?" }, second()], now)).toEqual([]);
    // Each goes by the half hour before it, so the offer stays put when the first is out of sight.
    const chain = [ago(180), ago(160), ago(140), ago(120)].map((ts) => second({ ts }));
    expect(unansweredQuestions(chain, now)).toEqual([ago(180)]);
    const later = new Date(now.getTime() - 179 * 60_000);
    expect(unansweredQuestions(chain.slice(1), now, later)).toEqual([]);
    const next = second({ ts: ago(149) });
    expect(unansweredQuestions([{ ...first, reply_count: 1 }, next], now)).toEqual([ago(149)]);
    // A reply to what they said about it, or to a question since edited into a statement.
    const said = second({ text: "I get a 503 on login", reply_count: 1 });
    expect(unansweredQuestions([first, said], now)).toEqual([]);
    const thanked = second({ text: "Morning all", reactions: [{ name: "wave" }] });
    expect(unansweredQuestions([first, thanked], now)).toEqual([ago(180)]);
    const style = { strike: true };
    const struck = second({ blocks: [{ elements: [{ type: "text", text: "help", style }] }] });
    expect(unansweredQuestions([first, struck], now)).toEqual([]);
    const chat = [second({ text: "really?" }), ask({ user: "U2", ts: ago(145), text: "yes" })];
    expect(unansweredQuestions([first, ...chat], now)).toEqual([ago(180)]);
    // One that can't be picked itself, such as to a person, doesn't stand for a later one.
    const toBen = { ...first, text: "<@U2> is staging down?" };
    expect(unansweredQuestions([toBen, second()], now)).toEqual([ago(160)]);
  });

  it("skips a message with struck-out text (NIC-2680)", () => {
    const withStyle = (style?: object) => {
      const elements = [
        { type: "emoji", name: "key" },
        { type: "text", text: "How do I?", style },
      ];
      const section = { type: "rich_text_section", elements };
      const list = { type: "rich_text_list", style: "bullet", elements: [section] };
      return ask({ blocks: [{ type: "image" }, { type: "rich_text", elements: [list] }] });
    };
    expect(unansweredQuestions([withStyle({ strike: true })], now)).toEqual([]);
    expect(unansweredQuestions([withStyle({ bold: true })], now)).toHaveLength(1);
    expect(unansweredQuestions([withStyle()], now)).toHaveLength(1);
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
