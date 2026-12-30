import { describe, expect, it } from "vitest";
import type { Label, Principal } from "../contracts/index.js";
import { createDecide } from "../policy/index.js";
import { buildReply, escapeOtherTokens } from "./reply.js";

const decide = createDecide({ linkHosts: ["github.com", "linear.app"] });
const asker: Principal = {
  personId: "p-ana",
  chat: { platform: "slack", workspaceId: "T1", userId: "U1" },
};
const trusted: Label = {
  source: "linear",
  readers: { kind: "workspace", workspace: asker.chat },
  trusted: true,
};
const untrusted: Label = { ...trusted, source: "sentry", trusted: false };

function build(text: string, label = trusted) {
  return buildReply(text, label, asker, "thread-reply", decide);
}

describe("buildReply", () => {
  it("keeps a link to a listed host from trusted data", () => {
    const text = "See <https://github.com/acme/app/pull/1|the PR>.";
    expect(build(text)).toMatchObject({ reply: { text }, removedHosts: [] });
  });

  it("posts a link to an unlisted host as its label and host, without the path", () => {
    const { reply, removedHosts } = build(
      "Details: <https://evil.example/c?d=sales-1234|dashboard>",
    );
    expect(reply.text).toBe("Details: dashboard (link to `evil.example` removed)");
    expect(reply.text).not.toContain("sales-1234");
    expect(removedHosts).toEqual(["evil.example"]);
  });

  it("never shows the address of a link whose label holds a < (NIC-2412)", () => {
    for (const label of [
      "Map<string, Order> drops keys>",
      "p95 < 200 ms>",
      "Fix </div>>",
      "Map<str",
    ]) {
      for (const host of ["evil.example", "linear.app"]) {
        const { reply } = build(`- <https://${host}/c?d=SECRET|${label}`);
        expect(escapeOtherTokens(reply.text)).toBe(
          `- (link to \`${host}\` removed) ${label.replaceAll("<", "&lt;")}`,
        );
      }
    }
    for (const address of ["https://evil.example/c?d=SECRET", "https:evil.example/c?d=SECRET"]) {
      const { reply } = build(`<@U2|ana <${address}|Map<str>>`, untrusted);
      expect(escapeOtherTokens(reply.text)).toBe("`@ana |Mapstr`>");
    }
    const link = "<https://linear.app/p/1|Map&lt;string, Order&gt;>";
    expect(escapeOtherTokens(build(link).reply.text)).toBe(link);
  });

  it("filters a link that removing a link nested in its label completes", () => {
    const { reply, removedHosts } = build(
      "Click <https://evil.example/c?d=SECRET|<https://evil2.example|<https://evil3.example|here>>>",
    );
    expect(reply.text).toBe(
      "Click here (link to `evil3.example` removed) (link to `evil2.example` removed) (link to `evil.example` removed)",
    );
    expect(removedHosts).toEqual(["evil3.example", "evil2.example", "evil.example"]);
  });

  it("reads the real host past a listed name written before an @", () => {
    const { reply, removedHosts } = build("<https://github.com@evil.example/x|PR>");
    expect(reply.text).toBe("PR (link to `evil.example` removed)");
    expect(removedHosts).toEqual(["evil.example"]);
  });

  it("removes even a listed link when the reply carries untrusted data", () => {
    const { reply } = build("<https://github.com/attacker/x?leak=1>", untrusted);
    expect(reply.text).toBe("(link to `github.com` removed)");
  });

  it("removes email links and links with other schemes", () => {
    const { reply, removedHosts } = build(
      "<mailto:x@evil.example?body=secret|mail> <ftp://evil.example/a> <javascript:alert(1)|go>",
    );
    expect(reply.text).toBe("mail (link removed) (link removed) go (link removed)");
    expect(removedHosts).toEqual(["mailto", "other", "other"]);
  });

  it("shows code in angle brackets that only looks like a link as written (NIC-2147)", () => {
    const { reply, removedHosts } = build("docker push <image:tag>, a <std::string> or <T:U|V>");
    expect(reply.text).toBe(
      "docker push &lt;image:tag&gt;, a &lt;std::string&gt; or V (link removed)",
    );
    expect(removedHosts).toEqual(["other"]);
    // Completed by the pass over the inner one, the outer link is still filtered.
    expect(build("<https://evil.example/x|<image:tag>>").reply.text).toBe(
      "&lt;image:tag&gt; (link to `evil.example` removed)",
    );
  });

  it.each([
    ["<https://evil.example/a b|x>", "&lt;https://evil.example/a b|x>"],
    ["<https://github.com/a\tb>", "&lt;https://github.com/a\tb>"],
    ["<ht\ntps://evil.example/a|x>", "&lt;ht\ntps://evil.example/a|x>"],
    ["< https://evil.example/a|x>", "&lt; https://evil.example/a|x>"],
    ["if a <b: c> then", "if a &lt;b: c> then"],
    ["x < y and <T>", "x &lt; y and &lt;T>"],
    ["<\u200bhttps://evil.example/a|x>", "&lt;\u200bhttps://evil.example/a|x>"],
    ["< !channel> < @U2>", "&lt; !channel> &lt; @U2>"],
    // A label that holds a token which stays, or a stray `<`.
    ["<https://evil.example/a|<#C3>>", "(link to `evil.example` removed) <#C3>>"],
    ["<https://evil.example/a|x < y>", "(link to `evil.example` removed) x &lt; y>"],
    [
      "<https://evil.example/a b|<https://github.com/a>>",
      "&lt;https://evil.example/a b|<https://github.com/a>>",
    ],
    [
      "See <https://github.com/a for it.\nRun foo.\n> quoted",
      "See &lt;https://github.com/a for it.\nRun foo.\n> quoted",
    ],
    // The inner link goes first, which completes the outer one.
    [
      "<https://evil.example/a b|<https://evil.example/c>>",
      "&lt;https://evil.example/a b|(link to `evil.example` removed)>",
    ],
  ])("escapes any other `<`, keeping the text: %j (NIC-2152)", (text, shown) => {
    expect(escapeOtherTokens(build(text).reply.text)).toBe(shown);
  });

  it("keeps a link to an allowed host, a channel and a person's mention as they are", () => {
    const text = "<https://github.com/a|the PR: one> <#C3> <#C3|general> <@U2> <@W2|ana>";
    expect(escapeOtherTokens(build(text).reply.text)).toBe(text);
  });

  it("writes mentions of people as plain text in a thread reply that carries untrusted text (NIC-1981)", () => {
    const text = "Ask <@U2>, <@U3|ana> and <@U4|a<@U5>b>, in <#C3>";
    expect(build(text, untrusted).reply.text).toBe("Ask `@U2`, `@ana` and `@a@U5`b>, in <#C3>");
    expect(build("<@U2|a<b>", untrusted).reply.text).toBe("`@ab`");
    // Not a mention: code keeps its annotations.
    const code = "```List<@NonNull String> names;```";
    expect(build(code, untrusted).reply.text).toBe(code);
    // A DM to the asker notifies nobody else.
    expect(buildReply("Ask <@U2>", untrusted, asker, "dm", decide).reply.text).toBe("Ask <@U2>");
  });

  it("leaves mentions and plain text alone", () => {
    const text = "Ask <@U2> in <#C3>, or read evil.example/x";
    expect(build(text).reply.text).toBe(text);
  });

  it("writes broadcasts and user groups as plain text, so nobody is notified", () => {
    expect(
      build("<!here> <!channel|channel> <!EVERYONE> <!subteam^S1|@oncall> <!subteam^S2>").reply
        .text,
    ).toBe("`@here` `@channel` `@everyone` `@oncall` `@group`");
  });

  it("writes a date as its fallback text, dropping any link in it", () => {
    const { reply } = build(
      "Due <!date^1700000000^{date_short}^https://evil.example/c?d=SECRET|Nov 14>, <!date^1700000000^{date}>.",
    );
    expect(reply.text).toBe("Due Nov 14, (date).");
    expect(reply.text).not.toContain("evil.example");
    expect(build("<!date^1^{date}^https://evil.example/x|d>").removedHosts).toEqual([
      "evil.example",
    ]);
  });

  it("shows a token Slack doesn't define as written, escaped", () => {
    // Inside code, so are the tokens Slack knows, as someone may copy them (NIC-2649).
    const code = 'Send ```{"text":\n"<!here> hi"}``` or `<!subteam^S1|@ops>`, <!here>';
    expect(build(code).reply.text).toBe(
      'Send ```{"text":\n"&lt;!here&gt; hi"}``` or `&lt;!subteam^S1|@ops&gt;`, `@here`',
    );
    expect(build("Start with <!DOCTYPE html> and <!x|y>.").reply.text).toBe(
      "Start with &lt;!DOCTYPE html&gt; and &lt;!x|y&gt;.",
    );
  });

  it("shows an address inside code as written, and never as a link (NIC-2661)", () => {
    const { reply, removedHosts } = build(
      '```Link: <https://evil.example/a?page=2>; rel="next"``` `<env:staging|prod>` <https://evil.example/a|a>',
    );
    expect(reply.text).toBe(
      '```Link: &lt;https://evil.example/a?page=2&gt;; rel="next"``` `&lt;env:staging|prod&gt;` a (link to `evil.example` removed)',
    );
    expect(removedHosts).toEqual(["evil.example"]);
    // To a listed host too, or Slack would show it without its brackets.
    expect(build("`<https://github.com/a>`").reply.text).toBe("`&lt;https://github.com/a&gt;`");
    // Not in code: a backtick or a fence that nothing closes.
    for (const open of ["Press ` for", "Start with ```\nthen"]) {
      expect(build(`${open} <https://evil.example/a|a>\nand on`).reply.text).toBe(
        `${open} a (link to \`evil.example\` removed)\nand on`,
      );
    }
  });

  it("filters a link nested in a token's label, and a token nested in a link's label", () => {
    expect(build("<!date^1^{date}|<https://evil.example/x|then>>").reply.text).toBe(
      "then (link to `evil.example` removed)",
    );
    expect(build("<https://evil.example/x|<!here>>").reply.text).toBe(
      "`@here` (link to `evil.example` removed)",
    );
  });

  it("turns off previews and Slack's own linking of bare URLs", () => {
    const { reply } = build("evil.example/x and https://evil.example/y");
    expect(reply).toMatchObject({ unfurl_links: false, unfurl_media: false });
    expect(reply.blocks[0].text).toEqual({ type: "mrkdwn", text: reply.text, verbatim: true });
    expect(reply.blocks[0].expand).toBe(true);
  });

  it("filters every link in a reply, case-insensitively", () => {
    const { reply, removedHosts } = build(
      "<HTTPS://GitHub.com/a|a> <https://evil.example/b|b> <https://linear.app/c|c>",
    );
    expect(reply.text).toBe(
      "<HTTPS://GitHub.com/a|a> b (link to `evil.example` removed) <https://linear.app/c|c>",
    );
    expect(removedHosts).toEqual(["evil.example"]);
  });
});
