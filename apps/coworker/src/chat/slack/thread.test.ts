import { describe, expect, it } from "vitest";

import type { TurnJob } from "../../contracts/index.js";
import { QuestionGoneError } from "../../turn/index.js";
import { STOP_ACTION_ID } from "./interactions.js";
import {
  answerBlockId,
  createSlackThreadReader,
  SlackApiError,
  type SlackCall,
  type SlackThreadOptions,
} from "./index.js";

const job: Extract<TurnJob, { kind: "turn" }> = {
  version: 1,
  kind: "turn",
  platform: "slack",
  workspaceId: "T1",
  channelId: "C1",
  threadId: "100.000100",
  userId: "U1",
  messageId: "100.000500",
  receivedAt: "2027-01-04T09:00:00.000Z",
};

function reader(
  pages: Array<{ messages: unknown[]; next?: string }>,
  threadStart?: SlackThreadOptions["threadStart"],
  retry = false,
) {
  const bodies: Array<Record<string, unknown>> = [];
  const call = (async (_method: string, body: Record<string, unknown>) => {
    bodies.push(body);
    const page = pages.shift()!;
    return {
      ok: true,
      messages: page.messages,
      response_metadata: { next_cursor: page.next ?? "" },
    };
  }) as SlackCall;
  return {
    bodies,
    read: createSlackThreadReader(call, {
      botUserId: "UBOT",
      retry,
      maxMessages: 50,
      maxMessageChars: 40,
      maxQuestionChars: 60,
      ...(threadStart === undefined ? {} : { threadStart }),
    }),
  };
}

describe("the turn whose answer by DM started the thread (NIC-2633)", () => {
  const turnId = "0f8fad5b-d9cb-869f-8165-70867728950e";
  it.each([
    ["the coworker's answer", "UBOT", answerBlockId(turnId), [turnId]],
    ["another message of the coworker's", "UBOT", "coworker_failed:1.1", []],
    ["someone else's message", "U2", answerBlockId(turnId), []],
  ])("under %s", async (_, user, blockId, expected) => {
    const told: string[] = [];
    const messages = [
      { ts: "100.000100", user, text: "Held.", blocks: [{ type: "section", block_id: blockId }] },
      { ts: "100.000500", user: "U1", text: "Was it made?" },
    ];
    const call = (async () => ({ ok: true, messages })) as unknown as SlackCall;
    await createSlackThreadReader(call, {
      botUserId: "UBOT",
      maxMessages: 50,
      maxMessageChars: 40,
      maxQuestionChars: 60,
      underAnswer: (_job, id) => told.push(id),
    }).read(job);
    expect(told).toEqual(expected);
  });
});

describe("createSlackThreadReader", () => {
  it("reads the thread up to the asker's message as alternating turns, naming each speaker", async () => {
    const { read, bodies } = reader([
      {
        messages: [
          { ts: "100.000100", user: "U2", text: "Sales look odd" },
          { ts: "100.000200", user: "U1", text: "Agreed" },
          { ts: "100.000250", subtype: "channel_join", user: "U3", text: "joined" },
          { ts: "100.000300", user: "UBOT", text: "Here is what I found." },
          { ts: "100.000350", bot_id: "B9", text: "Another app" },
        ],
        next: "c2",
      },
      { messages: [{ ts: "100.000500", user: "U1", text: "<@UBOT> why?" }] },
    ]);

    await expect(read.read(job)).resolves.toEqual([
      {
        role: "user",
        content:
          "[Left out of this thread, messages from other apps: 1.]\n\n<@U2>: Sales look odd\n\n<@U1>: Agreed",
      },
      { role: "assistant", content: "Here is what I found." },
      { role: "user", content: "<@U1>: <@UBOT> why?" },
    ]);
    expect(bodies[0]).toMatchObject({
      channel: "C1",
      ts: "100.000100",
    });
    expect(bodies[1]).toMatchObject({ cursor: "c2" });
  });

  it("keeps the coworker's first message when someone replies under it, and cuts long messages (NIC-2213)", async () => {
    const { read } = reader([
      {
        messages: [
          { ts: "100.000100", user: "UBOT", text: "Morning digest" },
          { ts: "100.000500", user: "U1", text: `${"x".repeat(50)}Why did it fail?` },
        ],
      },
    ]);

    await expect(read.read(job)).resolves.toEqual([
      { role: "user", content: "[You wrote the first message in this thread.]" },
      { role: "assistant", content: "Morning digest" },
      {
        role: "user",
        content: `<@U1>: ${"x".repeat(30)}\n[cut: the middle of this message is left out]\n${"x".repeat(14)}Why did it fail?`,
      },
    ]);
  });

  it("says that a message forwards another, and not that one has a link's preview (NIC-2232)", async () => {
    const { read } = reader([
      {
        messages: [
          { ts: "100.000100", user: "U2", text: "See this", attachments: [{ title: "A page" }] },
          {
            ts: "100.000500",
            user: "U1",
            text: "Is this known?",
            attachments: [{ is_share: true, text: "Checkout returns 500" }],
          },
        ],
      },
    ]);
    await expect(read.read(job)).resolves.toEqual([
      {
        role: "user",
        content:
          "<@U2>: See this\n\n<@U1>: Is this known?\n[This message forwards another message, which you can't read.]",
      },
    ]);
  });

  it("reads the tables a person pasted, after their text (NIC-2382)", async () => {
    const raw = (text: string) => ({ type: "raw_text", text });
    const rich = (...elements: unknown[]) => ({
      type: "rich_text",
      elements: [{ type: "rich_text_section", elements }],
    });
    const team = rich({ type: "text", text: "R&D\n" }, { type: "user", user_id: "U2" });
    const table = {
      type: "table",
      rows: [
        [raw("Team"), raw("Sales")],
        [team, raw("<@U3>: 5")],
      ],
    };
    const { read } = reader([
      {
        messages: [
          { ts: "100.000100", user: "U2", text: "", blocks: [table, null, { type: "divider" }] },
          {
            ts: "100.000500",
            user: "U1",
            text: "See this:",
            attachments: [
              {
                fallback: "[no preview available]",
                blocks: [{ type: "table", rows: [[raw("a")]] }],
              },
              { from_url: "https://example.test", blocks: [table] },
              { is_app_unfurl: true, blocks: [table] },
              { is_share: true, blocks: [table] },
              null,
            ],
          },
        ],
      },
    ]);
    await expect(read.read(job)).resolves.toEqual([
      {
        role: "user",
        content: [
          "<@U2>: \n[Table:]\nTeam\tSales\nR&D <@U2>\t&lt;@U3>: 5",
          "<@U1>: See this:\n[Table:]\na\n[This message forwards another message, which you can't read.]",
        ].join("\n\n"),
      },
    ]);
  });

  it.each([
    [{ type: "text", text: "$9", style: { strike: true } }, "~$9~"],
    [{ type: "link", url: "https://x.test/1", text: "A > B" }, "<https://x.test/1|A &gt; B>"],
    [{ type: "link", url: "https://x.test" }, "<https://x.test>"],
    [{ type: "canvas", url: "https://x.test/2" }, "<https://x.test/2>"],
    [{ type: "user", user_id: "U2", style: { strike: true } }, "~<@U2>~"],
    [{ type: "emoji", name: "tada" }, ":tada:"],
    [{ type: "channel", channel_id: "C1" }, "<#C1>"],
    [{ type: "usergroup", usergroup_id: "S1" }, "<!subteam^S1>"],
    [{ type: "broadcast", range: "here" }, "<!here>"],
    [{ type: "date", timestamp: 1, fallback: "1 May" }, "1 May"],
    [{ type: "color", value: "#fff" }, "#fff"],
  ])("reads a table's cell as Slack writes it in a text: %j (NIC-2382)", async (element, said) => {
    const cell = {
      type: "rich_text",
      elements: [{ type: "rich_text_section", elements: [element] }],
    };
    const blocks = [{ type: "table", rows: [[cell]] }];
    const { read } = reader([{ messages: [{ ts: "100.000500", user: "U1", text: "?", blocks }] }]);
    const [message] = await read.read(job);
    expect(message?.content).toBe(`<@U1>: ?\n[Table:]\n${said}`);
  });

  it("gives a table only the length that the message's text leaves (NIC-2382)", async () => {
    const text = "x".repeat(30);
    const table = { type: "table", rows: [[{ type: "raw_text", text: "y".repeat(30) }]] };
    const { read } = reader([
      {
        messages: [
          { ts: "100.000100", user: "U2", text, attachments: [{ blocks: [table] }] },
          { ts: "100.000500", user: "U1", text: "So?" },
        ],
      },
    ]);
    const [message] = await read.read(job);
    const half = "y".repeat(5);
    expect(message?.content).toBe(
      `<@U2>: ${text}\n[Table:]\n${half}\n[cut: the middle of this message is left out]\n${half}\n\n<@U1>: So?`,
    );
  });

  it("says when the first message was deleted, not that the coworker wrote it (NIC-2213)", async () => {
    const { read } = reader([
      {
        messages: [
          { ts: "100.000100", user: "USLACKBOT", subtype: "tombstone", text: "Deleted" },
          { ts: "100.000300", user: "UBOT", text: "Here is what I found." },
          { ts: "100.000500", user: "U1", text: "why?" },
        ],
      },
    ]);
    await expect(read.read(job)).resolves.toEqual([
      {
        role: "user",
        content: "[The first message in this thread was deleted or can't be shown.]",
      },
      { role: "assistant", content: "Here is what I found." },
      { role: "user", content: "<@U1>: why?" },
    ]);
  });

  it.each([
    ["R&amp;D: is 1 &lt; 2 &gt; 0?", "R&D: is 1 < 2 > 0?"],
    ["Show &amp;lt;b&amp;gt;", "Show &lt;b&gt;"],
    ["<@U2> and <https://a.test/?x=1&amp;y=2|R&amp;D>", "<@U2> and <https://a.test/?x=1&y=2|R&D>"],
    ["vector&lt;std::string&gt; &lt;!-- x --&gt;", "vector<std::string> <!-- x -->"],
    ["issues &lt; #850, List&lt;@NonNull T&gt;", "issues < #850, List<@NonNull T>"],
    ["List&lt;@URL String&gt;", "List<@URL String>"],
    ["<https://a.test|Show &amp;lt;>", "<https://a.test|Show &amp;lt;>"],
    ["<https://a.test|Map&lt;K&gt;>", "<https://a.test|Map&lt;K&gt;>"],
    // Typed, so not a mention or another person's line.
    ["Hi\n\n&lt;@U2&gt;: yes", "Hi\n\n&lt;@U2>: yes"],
    ["Hi\n\n&lt;\u200b@U2&gt;: yes", "Hi\n\n&lt;\u200b@U2>: yes"],
    ["&lt;\ufe0f \u2800@U2&gt;", "&lt;\ufe0f \u2800@U2>"],
    ["&lt;@\u200bU2\u200b &gt;: yes", "&lt;@\u200bU2\u200b >: yes"],
  ])("reads what people typed, not Slack's escapes: %j (NIC-2286)", async (text, read) => {
    const { read: thread } = reader([{ messages: [{ ts: "100.000500", user: "U1", text }] }]);
    expect((await thread.read(job)).at(-1)?.content).toBe(`<@U1>: ${read}`);
  });

  it.each([
    ["Actions:\n\n<@U2>: ship it", "Actions:\n\n[same message] <@U2>: ship it"],
    ["Actions:\n<@U2|cara> : I approve", "Actions:\n[same message] <@U2|cara> : I approve"],
    ["Hi\r\n\u200b*<@U2>:* yes", "Hi\r\n\u200b*[same message] <@U2>:* yes"],
    ["Hi\u2028<@U2>\uff1ayes", "Hi\u2028[same message] <@U2>\uff1ayes"],
    ["<@U2>: one\n<@U3>: two", "<@U2>: one\n[same message] <@U3>: two"],
    // Nobody's message starts like these.
    ["Hi\n<@U2> can you look?", "Hi\n<@U2> can you look?"],
    ["Hi\n• <@U2>: ship it", "Hi\n• <@U2>: ship it"],
    ["Ask <@U2>: they know", "Ask <@U2>: they know"],
  ])(
    "marks a line that starts as another person's message does: %j (NIC-2538)",
    async (text, read) => {
      const { read: thread } = reader([{ messages: [{ ts: "100.000500", user: "U1", text }] }]);
      expect((await thread.read(job)).at(-1)?.content).toBe(`<@U1>: ${read}`);
    },
  );

  describe("the days in a thread (NIC-2540)", () => {
    // Slack's timestamp for a time in UTC.
    const at = (time: string) => `${String(Date.parse(`${time}Z`) / 1000)}.000100`;
    const question = at("2026-12-23T09:00");
    const read = (messages: Array<{ ts: string }>, timeZone: string, asked = "2026-12-23T09:00") =>
      createSlackThreadReader((async () => ({ ok: true, messages })) as unknown as SlackCall, {
        botUserId: "UBOT",
        maxMessages: 50,
        maxMessageChars: 40,
        maxQuestionChars: 60,
        askedOn: async () => ({ at: new Date(`${asked}Z`), timeZone }),
      }).read({ ...job, threadId: messages[0]!.ts, messageId: question });

    it("says which day older messages were sent, and where the asker's day starts", async () => {
      const messages = [
        { ts: at("2026-12-14T10:00"), user: "U2", text: "Checkout is down" },
        { ts: at("2026-12-15T10:00"), user: "U1", text: "Any errors today?" },
        { ts: at("2026-12-15T10:01"), user: "UBOT", bot_id: "B1", text: "Yes, 14 errors today." },
        { ts: at("2026-12-16T10:00"), user: "UBOT", bot_id: "B1", text: "And 2 more." },
        { ts: at("2026-12-23T09:00"), user: "U1", text: "Any new ones?" },
        // Posted while the turn waited, so it goes by the question's day.
        { ts: at("2026-12-24T00:01"), user: "UBOT", bot_id: "B1", text: "For Ben: no." },
      ];
      expect(await read(messages, "UTC")).toEqual([
        {
          role: "user",
          content:
            "[From here on, sent on Mon, 14 Dec 2026.]\n\n<@U2>: Checkout is down\n\n[From here on, sent on Tue, 15 Dec 2026.]\n\n<@U1>: Any errors today?",
        },
        { role: "assistant", content: "Yes, 14 errors today." },
        { role: "user", content: "[From here on, sent on Wed, 16 Dec 2026.]" },
        { role: "assistant", content: "And 2 more." },
        { role: "user", content: "[From here on, sent on Wed, 23 Dec 2026.]" },
        { role: "assistant", content: "For Ben: no." },
        { role: "user", content: "<@U1>: Any new ones?" },
      ]);
    });

    it("dates an old message whose mention was added by an edit days later", async () => {
      const messages = [
        { ts: at("2026-12-23T08:00"), user: "U2", text: "Checkout is down" },
        { ts: question, user: "U1", text: "Any errors today?" },
      ];
      expect(await read(messages, "UTC", "2026-12-28T09:00")).toEqual([
        {
          role: "user",
          content:
            "[From here on, sent on Wed, 23 Dec 2026.]\n\n<@U2>: Checkout is down\n\n<@U1>: Any errors today?",
        },
      ]);
    });

    it("dates an answer posted before an edit added the mention by its own day", async () => {
      const messages = [
        { ts: at("2026-12-23T08:00"), user: "U2", text: "Odd" },
        { ts: question, user: "U1", text: "Any errors today?" },
        { ts: at("2026-12-26T09:00"), user: "UBOT", bot_id: "B1", text: "Yes, 14 errors today." },
      ];
      expect(await read(messages, "UTC", "2026-12-28T09:00")).toEqual([
        {
          role: "user",
          content:
            "[From here on, sent on Wed, 23 Dec 2026.]\n\n<@U2>: Odd\n\n[From here on, sent on Sat, 26 Dec 2026.]",
        },
        { role: "assistant", content: "Yes, 14 errors today." },
        {
          role: "user",
          content: "[From here on, sent on Wed, 23 Dec 2026.]\n\n<@U1>: Any errors today?",
        },
      ]);
    });

    it("goes by the asker's own days", async () => {
      const messages = [
        { ts: at("2026-12-22T23:30"), user: "U2", text: "Odd" },
        { ts: at("2026-12-23T09:00"), user: "U1", text: "Why?" },
      ];
      // One day in Auckland, two in UTC.
      expect(await read(messages, "Pacific/Auckland")).toEqual([
        { role: "user", content: "<@U2>: Odd\n\n<@U1>: Why?" },
      ]);
      expect((await read(messages, "UTC"))[0]?.content).toBe(
        "[From here on, sent on Tue, 22 Dec 2026.]\n\n<@U2>: Odd\n\n[From here on, sent on Wed, 23 Dec 2026.]\n\n<@U1>: Why?",
      );
    });
  });

  it("says that its own message before the question is still being written (NIC-2539)", async () => {
    const stop = [
      { type: "actions", elements: [{ action_id: STOP_ACTION_ID, value: "100.0001" }] },
    ];
    const { read: thread } = reader([
      {
        messages: [
          { ts: "100.000100", user: "U1", text: "Which customers?" },
          { ts: "100.000200", user: "UBOT", bot_id: "B1", text: "Two: Acme and", blocks: stop },
          { ts: "100.000500", user: "U1", text: "Only the paid ones" },
        ],
      },
    ]);
    expect(await thread.read(job)).toEqual([
      { role: "user", content: "<@U1>: Which customers?" },
      { role: "assistant", content: "Two: Acme and" },
      {
        role: "user",
        content:
          "[Your message above isn't finished: it holds only what you had written so far.]\n\n<@U1>: Only the paid ones",
      },
    ]);
  });

  it("reads its own answer as it wrote it, escapes included (NIC-2286)", async () => {
    const { read: thread } = reader([
      {
        messages: [
          { ts: "100.000100", user: "U1", text: "How?" },
          { ts: "100.000200", user: "UBOT", bot_id: "B1", text: "Write &amp;lt;b&amp;gt;" },
          { ts: "100.000500", user: "U1", text: "Why?" },
        ],
      },
    ]);
    expect((await thread.read(job))[1]).toEqual({
      role: "assistant",
      content: "Write &amp;lt;b&amp;gt;",
    });
  });

  it("leaves no half emoji where it cuts a long message (NIC-2064)", async () => {
    // Both cuts fall inside an emoji.
    const text = `${"x".repeat(29)}🎉${"x".repeat(9)}🎉${"x".repeat(29)}`;
    const { read } = reader([{ messages: [{ ts: "100.000500", user: "U1", text }] }]);

    const [message] = await read.read(job);
    const content = typeof message?.content === "string" ? message.content : "";
    expect(content).toContain("[cut: the middle of this message is left out]");
    expect(content.isWellFormed()).toBe(true);
  });

  it("says when a message carries a file (NIC-2214), and still skips others' system messages", async () => {
    const { read } = reader([
      {
        messages: [
          { ts: "100.000100", user: "U2", text: "Old question" },
          { ts: "100.000200", subtype: "channel_join", user: "U3", text: "joined" },
          { ts: "100.000300", user: "U2", subtype: "file_share", text: "", files: [{}] },
          { ts: "100.000500", user: "U1", text: "What about this?", files: [{}] },
        ],
      },
    ]);

    await expect(read.read(job)).resolves.toEqual([
      {
        role: "user",
        content: [
          "<@U2>: Old question",
          "<@U2>: \n[This message has a file, which you can't read.]",
          "<@U1>: What about this?\n[This message has a file, which you can't read.]",
        ].join("\n\n"),
      },
    ]);
  });

  it("says when its own message has a file (NIC-2678)", async () => {
    const { read: thread } = reader([
      {
        messages: [
          { ts: "100.000100", user: "UBOT", bot_id: "B1", text: "Spend for May.", files: [{}] },
          { ts: "100.000500", user: "U1", text: "Who used the most?" },
        ],
      },
    ]);
    const messages = await thread.read(job);
    expect(messages.at(-2)).toEqual({ role: "assistant", content: "Spend for May." });
    expect(messages.at(-1)?.content).toBe(
      "[Your message above has a file, which you can't read here.]\n\n<@U1>: Who used the most?",
    );
  });

  it("counts the last messages after skipping the ones it doesn't read", async () => {
    const call = (async () => ({
      ok: true,
      messages: [
        { ts: "100.000100", user: "U2", text: "first" },
        { ts: "100.000200", bot_id: "B9", text: "app" },
        { ts: "100.000300", subtype: "channel_join", user: "U3", text: "joined" },
        { ts: "100.000500", user: "U1", text: "second" },
      ],
    })) as SlackCall;
    const read = createSlackThreadReader(call, {
      botUserId: "UBOT",
      maxMessages: 2,
      maxMessageChars: 40,
      maxQuestionChars: 60,
    });

    await expect(read.read(job)).resolves.toEqual([
      {
        role: "user",
        content:
          "[Left out of this thread, messages from other apps: 1.]\n\n<@U2>: first\n\n<@U1>: second",
      },
    ]);
  });

  it("says how many earlier messages it left out, also before the coworker's own (NIC-2215)", async () => {
    const messages = Array.from({ length: 60 }, (_, index) => ({
      ts: `100.0001${String(index).padStart(2, "0")}`,
      user: index % 2 === 0 ? "U2" : "UBOT",
      text: `m${String(index)}`,
    }));
    const { read } = reader([
      { messages: [...messages, { ts: "100.000500", user: "U1", text: "Sum up" }] },
    ]);
    const turns = await read.read(job);
    expect(turns.slice(0, 3)).toEqual([
      { role: "user", content: "[Left out of this thread, earlier messages: 11.]" },
      { role: "assistant", content: "m11" },
      { role: "user", content: "<@U2>: m12" },
    ]);
  });

  it("says the question is gone when Slack finds no thread, not when it reads none of it (NIC-2323)", async () => {
    const call = (async (method: string) => {
      throw new SlackApiError(method, "thread_not_found");
    }) as SlackCall;
    const thread = createSlackThreadReader(call, {
      botUserId: "UBOT",
      maxMessages: 50,
      maxMessageChars: 40,
      maxQuestionChars: 60,
    });
    await expect(thread.read(job)).rejects.toThrow(QuestionGoneError);
    await expect(reader([{ messages: [] }]).read.read(job)).rejects.toThrow("no messages");
    // A retry reads up to the question, so the coworker's own message after it isn't there.
    await expect(reader([{ messages: [] }], undefined, true).read.read(job)).rejects.toThrow(
      QuestionGoneError,
    );
  });

  it("refuses a thread whose last message isn't the asker's", async () => {
    const { read } = reader([{ messages: [{ ts: "100.000100", user: "U2", text: "hi" }] }]);

    await expect(read.read(job)).rejects.toThrow(QuestionGoneError);
  });

  it("puts what the coworker answered while the turn waited before the asker's message (NIC-2258)", async () => {
    const stop = { type: "actions", elements: [{ type: "button", action_id: "coworker_stop" }] };
    const root = { ts: "100.000100", user: "U2", text: "<@UBOT> sales?" };
    const asked = { ts: "100.000500", user: "U1", text: "<@UBOT> and last week?" };
    const pages = () => [
      { messages: [root, asked], next: "c2" },
      {
        messages: [
          // Again, in case Slack starts each page with it.
          root,
          { ts: "100.000600", user: "UBOT", text: "Sales were 12.", blocks: [{ type: "section" }] },
          { ts: "100.000700", user: "U3", text: "Thanks" },
          { ts: "100.000750", user: "U2", text: "<@UBOT> costs?" },
          { ts: "100.000760", user: "UBOT", text: "Costs were 3." },
          { ts: "100.000800", user: "UBOT", text: "_Working on it…_", blocks: [stop] },
        ],
      },
    ];

    await expect(reader(pages()).read.read(job)).resolves.toEqual([
      { role: "user", content: "<@U2>: <@UBOT> sales?" },
      { role: "assistant", content: "Sales were 12." },
      { role: "user", content: "<@U1>: <@UBOT> and last week?" },
    ]);
    // A retry reads up to the asker's message, so not its own earlier try.
    const again = reader(pages(), undefined, true);
    await expect(again.read.read(job)).resolves.toEqual([
      { role: "user", content: "<@U2>: <@UBOT> sales?\n\n<@U1>: <@UBOT> and last week?" },
    ]);
    expect(again.bodies[0]).toMatchObject({ latest: "100.000500", inclusive: true });
  });

  it("leaves out later answers under the asker's own first message (NIC-2258)", async () => {
    const { read } = reader([
      {
        messages: [
          { ts: "100.000500", user: "U1", text: "sales?" },
          { ts: "100.000600", user: "UBOT", text: "Costs were 3." },
        ],
      },
    ]);
    await expect(read.read({ ...job, threadId: job.messageId })).resolves.toEqual([
      { role: "user", content: "<@U1>: sales?" },
    ]);
  });

  it("ignores messages after the asker's, even if Slack returns them", async () => {
    const { read } = reader([
      {
        messages: [
          { ts: "100.000500", user: "U1", text: "question" },
          { ts: "100.000900", user: "U2", text: "later" },
        ],
      },
    ]);

    await expect(read.read(job)).resolves.toEqual([{ role: "user", content: "<@U1>: question" }]);
  });

  describe("a thread the coworker started (NIC-1960)", () => {
    const messages = [
      { ts: "100.000100", user: "UBOT", text: "*Routine 7*: header" },
      { ts: "100.000200", user: "UBOT", text: "Two PRs merged." },
      { ts: "100.000500", user: "U1", text: "Which two?" },
    ];

    it("starts with the message threadStart gives for its first one, keeping the answer", async () => {
      const seen: string[] = [];
      const { read } = reader([{ messages }], async (rootText, asked) => {
        seen.push(`${rootText} ${asked.messageId}`);
        return "<@U-ana>: What changed overnight?";
      });
      await expect(read.read(job)).resolves.toEqual([
        { role: "user", content: "<@U-ana>: What changed overnight?" },
        { role: "assistant", content: "Two PRs merged." },
        { role: "user", content: "<@U1>: Which two?" },
      ]);
      expect(seen).toEqual(["*Routine 7*: header 100.000500"]);
    });

    it("says the coworker wrote first when threadStart gives nothing (NIC-2213)", async () => {
      const { read } = reader([{ messages }], async () => undefined);
      await expect(read.read(job)).resolves.toEqual([
        { role: "user", content: "[You wrote the first message in this thread.]" },
        { role: "assistant", content: "*Routine 7*: header\n\nTwo PRs merged." },
        { role: "user", content: "<@U1>: Which two?" },
      ]);
    });

    it("doesn't ask about a thread a person started", async () => {
      let asked = false;
      const { read } = reader(
        [
          {
            messages: [
              { ts: "100.000100", user: "U2", text: "*Routine 7*: header" },
              { ts: "100.000500", user: "U1", text: "Which two?" },
            ],
          },
        ],
        async () => {
          asked = true;
          return "prompt";
        },
      );
      await read.read(job);
      expect(asked).toBe(false);
    });
  });
});
