import { describe, expect, it } from "vitest";

import { STOP_ACTION_ID } from "../chat/slack/index.js";
import type { AudienceMember, Label, Principal } from "../contracts/index.js";
import { MAX_REPLY_CHARS } from "../loop/index.js";
import { createDecide } from "../policy/index.js";
import {
  DM_NOTICE,
  planReply,
  REFUSED_NOTICE,
  WORKING_TEXT,
  workingMessage,
  type ReplyInput,
} from "./index.js";

const decide = createDecide({ linkHosts: ["github.com"] });
const slack = { platform: "slack", workspaceId: "T1" } as const;
const ana: Principal = { personId: "p-ana", chat: { ...slack, userId: "U1" } };

function member(personId: string, extra: Partial<AudienceMember> = {}): AudienceMember {
  return { personId, workspace: slack, guest: false, readableResources: [], ...extra };
}
const staff = [member("p-ana"), member("p-ben")];

const workspaceLabel: Label = {
  source: "linear",
  readers: { kind: "workspace", workspace: slack },
  trusted: true,
};
const untrusted: Label = { ...workspaceLabel, source: "sentry", trusted: false };
const benOnly: Label = {
  source: "partake",
  readers: { kind: "people", personIds: ["p-ben"] },
  trusted: true,
};

function input(overrides: Partial<ReplyInput>): ReplyInput {
  return {
    text: "See <https://github.com/o/r/pull/1|the PR> and <https://evil.example/x?d=1|this>.",
    labels: [],
    principal: ana,
    channelId: "C1",
    threadId: "1.0",
    audience: staff,
    decide,
    ...overrides,
  };
}

const texts = (messages: readonly { text: string }[]) => messages.map((m) => m.text);

describe("planReply", () => {
  it("shows no language name on a code block (NIC-2413)", () => {
    const text = [
      "```sql\nselect 1;\n``` then ```SQL \nselect 2;\n```",
      "```SELECT\n  1\n``` ends in ```\nsql\n```",
      "```json",
    ].join("\n");
    const plan = planReply(input({ text }));
    expect(plan.kind === "thread" && plan.messages[0]?.text).toBe(
      [
        "```\nselect 1;\n``` then ```\nselect 2;\n```",
        "```SELECT\n  1\n``` ends in ```\nsql\n```",
        "```json",
      ].join("\n"),
    );
  });

  it("answers in the thread when the turn read nothing, keeping only links to allowed hosts", () => {
    const plan = planReply(input({}));

    expect(plan.kind).toBe("thread");
    expect(plan.kind === "thread" && texts(plan.messages)).toEqual([
      "See <https://github.com/o/r/pull/1|the PR> and this (link to `evil.example` removed).",
    ]);
  });

  it("answers in the thread when everyone there may read every label", () => {
    const plan = planReply(input({ labels: [workspaceLabel] }));
    expect(plan.kind).toBe("thread");
  });

  it("answers by DM, with a notice in the thread, when someone there may not read a label", () => {
    const plan = planReply(
      input({ labels: [workspaceLabel], audience: [...staff, member("p-gus", { guest: true })] }),
    );

    expect(plan.kind).toBe("dm");
    if (plan.kind !== "dm") return;
    expect(plan.threadNotice.text).toBe(DM_NOTICE);
    // NIC-2423: only the DM's thread holds the answer.
    expect(DM_NOTICE).toContain("reply in its thread there");
    expect(texts(plan.messages)[0]).toContain("<https://github.com/o/r/pull/1|the PR>");
  });

  it("keeps mentions after untrusted text only where the asker alone reads the answer (NIC-1981)", () => {
    const text = "Ask <@U2>.";
    const posted = (audience: AudienceMember[]) => {
      const plan = planReply(input({ text, labels: [untrusted], audience }));
      return plan.kind === "thread" && texts(plan.messages);
    };
    expect(posted(staff)).toEqual(["Ask `@U2`."]);
    // A question asked in a DM is answered there, as a thread.
    expect(posted([member("p-ana")])).toEqual([text]);
  });

  it("goes by DM when the audience is unknown and the turn read something", () => {
    expect(planReply(input({ labels: [workspaceLabel], audience: [] })).kind).toBe("dm");
  });

  it("refuses when the asker may not read a label either, and the notice holds no data", () => {
    const plan = planReply(input({ labels: [workspaceLabel, benOnly], text: "Ben's secret" }));

    expect(plan).toEqual({
      kind: "refused",
      threadNotice: expect.objectContaining({ text: REFUSED_NOTICE }),
    });
  });

  it("removes every link once the turn read untrusted text, even to an allowed host", () => {
    const plan = planReply(input({ labels: [workspaceLabel, untrusted] }));

    expect(plan.kind === "thread" && texts(plan.messages)).toEqual([
      "See the PR (link to `github.com` removed) and this (link to `evil.example` removed).",
    ]);
  });

  it("keeps the parts within Slack's limit when a code block is never closed (NIC-2661)", () => {
    const line = "Link: <https://github.com/acme/app/pull/1>\n";
    const plan = planReply(input({ text: `\`\`\`\n${line.repeat(200)}` }));
    const lengths = (plan.kind === "thread" ? plan.messages : []).map(({ text }) => text.length);
    expect(lengths.length).toBeGreaterThan(1);
    expect(Math.max(...lengths)).toBeLessThanOrEqual(3000);
  });

  it("shows an address inside code as written, and never as a link (NIC-2661)", () => {
    const shown = (text: string) => {
      const plan = planReply(input({ text }));
      return plan.kind === "thread" && plan.messages[0]?.text;
    };
    expect(
      shown(
        '```\nLink: <https://evil.example/a?p=2>; rel="next"\n``` or `<https://github.com/a|b>`',
      ),
    ).toBe(
      '```\nLink: &lt;https://evil.example/a?p=2&gt;; rel="next"\n``` or `&lt;https://github.com/a|b&gt;`',
    );
    // Nor one whose label holds another.
    expect(shown("`<https://github.com/a|<https://evil.example/s|x>>`")).toBe(
      "`&lt;https://github.com/a|&lt;https://evil.example/s|x&gt;&gt;`",
    );
    // Code in a link's label, and a backtick there that nothing in the label closes.
    const label = "<https://github.com/a|`vector<std::string>` crashes>";
    expect(shown(label)).toBe("<https://github.com/a|`vector&lt;std::string&gt;` crashes>");
    const cut = "<https://github.com/a|Fix `parse…>, <https://github.com/b|Fix `rend…>";
    expect(shown(cut)).toBe(cut);
    // Not in code: a backtick or a fence that nothing in the model's text closes.
    for (const open of ["Press ` for", "```x``` ` for", "Start with ```\nthen"]) {
      expect(shown(`${open} <https://evil.example/s|A> or <https://github.com/a|B>\n- on`)).toBe(
        `${open} A (link to \`evil.example\` removed) or <https://github.com/a|B>\n- on`,
      );
    }
    expect(shown("` <https://evil.example/s|A> ```x```")).toContain("A (link to `evil.example`");
  });

  it("splits a long reply into messages Slack accepts, without breaking a link", () => {
    const link = "<https://github.com/o/r/pull/1|the pull request>";
    const text = `${"word ".repeat(590)}${link} ${"more ".repeat(600)}`;

    const plan = planReply(input({ text, labels: [workspaceLabel] }));

    expect(plan.kind).toBe("thread");
    if (plan.kind !== "thread") return;
    expect(plan.messages.length).toBe(2);
    for (const message of plan.messages) {
      expect(message.text.length).toBeLessThanOrEqual(MAX_REPLY_CHARS);
      expect(message.blocks[0].text.text).toBe(message.text);
      expect(message.unfurl_links).toBe(false);
    }
    expect(plan.messages.filter((m) => m.text.includes(link))).toHaveLength(1);
  });

  it("leaves no link that skipped a label when links are nested", () => {
    const plan = planReply(
      input({
        labels: [workspaceLabel, untrusted],
        text: "See <https://github.com/attacker/r?d=SECRET|<https://github.com/x|docs>>",
      }),
    );
    const posted = plan.kind === "thread" ? texts(plan.messages) : [];
    expect(posted).toHaveLength(1);
    expect(posted[0]).not.toContain("<");
    expect(posted[0]).not.toContain("SECRET");
  });

  it("leaves no `<` that opens a token the filter didn't match (NIC-2152)", () => {
    const plan = planReply(input({ text: "If x < 2: <https://evil.example/a b|here> or <#C3>" }));
    expect(plan.kind === "thread" && texts(plan.messages)).toEqual([
      "If x &lt; 2: &lt;https://evil.example/a b|here> or <#C3>",
    ]);
  });

  it("keeps every message within Slack's limit when nested links are removed", () => {
    const nested = "<https://a.example|<https://b.example|<https://c.example|x>>> ";
    const plan = planReply(input({ text: nested.repeat(Math.ceil(2990 / nested.length)) }));

    expect(plan.kind).toBe("thread");
    if (plan.kind !== "thread") return;
    for (const message of plan.messages) {
      expect(message.text.length).toBeLessThanOrEqual(MAX_REPLY_CHARS);
      expect(message.text).not.toContain("<");
    }
  });

  it("says so when the model wrote nothing", () => {
    const plan = planReply(input({ text: "  " }));
    expect(plan.kind === "thread" && texts(plan.messages)).toEqual(["_I have no answer to give._"]);
  });
});

describe("workingMessage", () => {
  it("carries the stop button for the turn's message", () => {
    const message = workingMessage("1700000000.000100");

    expect(message.text).toBe(WORKING_TEXT);
    expect(message.blocks[1].elements[0]).toEqual({
      type: "button",
      action_id: STOP_ACTION_ID,
      text: { type: "plain_text", text: "Stop" },
      value: "1700000000.000100",
    });
  });
});
