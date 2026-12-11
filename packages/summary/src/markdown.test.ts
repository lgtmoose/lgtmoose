import { describe, expect, it } from "vitest";
import { clip, codeText, inline, inlineWithCode, link, paragraphs } from "./markdown.js";

const J = "\u2060";

describe("codeText", () => {
  it("removes bidi, zero-width and control characters and backticks, and escapes nothing", () => {
    expect(codeText("verify.a\u202Eb")).toBe("verify.ab");
    expect(codeText("a\u200Bb\u2060c\uFEFFd")).toBe("abcd");
    expect(codeText("a\u0000b\u001Bc\u007F")).toBe("abc");
    expect(codeText("a`b\nc")).toBe("ab c");
    expect(codeText("verify.ready[0]_*")).toBe("verify.ready[0]_*");
    // Other invisible format characters: soft hyphen, invisible operators, Mongolian vowel
    // separator, tag characters.
    expect(codeText("start\u00AD")).toBe("start");
    expect(codeText("a\u2061b\u2062c\u2063d\u2064e\u180Ef")).toBe("abcdef");
    expect(codeText("x\u{E0041}\u{E007F}y")).toBe("xy");
    // A lone surrogate goes too.
    expect(codeText("a\uD800b")).toBe("ab");
  });

  it("cuts to a number of characters, never through a surrogate pair", () => {
    expect(codeText("ab\u{1F600}cd", 3)).toBe("ab\u{1F600}");
    expect(codeText("ab\u{1F600}cd", 2)).toBe("ab");
    expect(codeText("abc", 10)).toBe("abc");
  });
});

describe("inline", () => {
  it("makes table-breaking, HTML and formatting characters literal", () => {
    expect(inline("a | b <details> **x** [l](u) `c`")).toBe(
      "a \\| b \\<details\\> \\*\\*x\\*\\* \\[l\\]\\(u\\) \\`c\\`",
    );
  });

  it("stops mentions and issue references", () => {
    expect(inline("ping @octocat about #12")).toBe(`ping \\@${J}octocat about \\#${J}12`);
  });

  it("stops bare URLs and www. addresses from becoming links", () => {
    expect(inline("see https://evil.example/x or www.evil.example")).toBe(
      `see https\\:${J}\\/\\/evil\\.example\\/x or www\\.${J}evil\\.example`,
    );
  });

  it("removes bidi controls", () => {
    expect(inline("src/a\u202Esj.ts")).toBe("src\\/asj\\.ts");
  });

  it("puts everything on one line", () => {
    expect(inline(" one\ntwo\r\n\tthree ")).toBe("one two three");
  });
});

describe("inlineWithCode", () => {
  it("keeps code spans as code and escapes the rest like inline", () => {
    expect(inlineWithCode("Call `getUser(id)` before `save()`.")).toBe(
      "Call `getUser(id)` before `save()`\\.",
    );
    expect(inlineWithCode("no code, a.b(c)")).toBe(inline("no code, a.b(c)"));
  });

  it("leaves a would-be mention, link, image or HTML inside a span unescaped, as code", () => {
    expect(inlineWithCode("see `@octocat` and `[x](https://evil.example)`")).toBe(
      "see `@octocat` and `[x](https://evil.example)`",
    );
    expect(inlineWithCode("`<img src=x onerror=alert(1)>` and `![i](u)`")).toBe(
      "`<img src=x onerror=alert(1)>` and `![i](u)`",
    );
  });

  it("escapes an unclosed backtick and what follows it", () => {
    expect(inlineWithCode("an unclosed ` then @octocat <b>")).toBe(
      `an unclosed \\\` then \\@${J}octocat \\<b\\>`,
    );
    // Three backticks: the first two pair, the last stays escaped.
    expect(inlineWithCode("`a` then ` @octocat")).toBe(`\`a\` then \\\` \\@${J}octocat`);
  });

  it("doesn't treat double backticks or a span next to another backtick as code", () => {
    expect(inlineWithCode("``@octocat``")).toBe(`\\\`\\\`\\@${J}octocat\\\`\\\``);
    expect(inlineWithCode("`a``b`")).toBe("\\`a\\`\\`b\\`");
    expect(inlineWithCode("``")).toBe("\\`\\`");
  });

  it("escapes a span with a | in it, which would split a table cell", () => {
    expect(inlineWithCode("`a|b` c")).toBe("\\`a\\|b\\` c");
  });

  it("escapes a span left blank once invisible characters are removed", () => {
    expect(inlineWithCode("x `\u200B` @y")).toBe(`x \\\`\u200B\\\` \\@${J}y`);
    expect(inlineWithCode("`a\u202Eb\u200Bc`")).toBe("`abc`");
  });

  it("keeps a span from crossing a line break", () => {
    expect(paragraphs("one `two\nthree` four")).toBe("one \\`two\\\nthree\\` four");
  });

  it("escapes text right next to a span, links and mentions included", () => {
    expect(inlineWithCode("`x`@octocat https://evil.example `y`www.evil.example")).toBe(
      `\`x\`\\@${J}octocat https\\:${J}\\/\\/evil\\.example \`y\`www\\.${J}evil\\.example`,
    );
    // A backslash before a span stays a literal backslash; the span still opens.
    expect(inlineWithCode("a\\`b`")).toBe("a\\\\`b`");
  });
});

describe("paragraphs", () => {
  it("keeps paragraphs and line breaks but escapes each line", () => {
    expect(paragraphs("# Title\n- item\n\n\n> quote")).toBe(
      "\\#\u2060 Title\\\n\\- item\n\n\\> quote",
    );
  });

  it("keeps code spans on each line as code", () => {
    expect(paragraphs("Use `a.b`.\n\nNot `@c` or @d.")).toBe(
      `Use \`a.b\`\\.\n\nNot \`@c\` or \\@${J}d\\.`,
    );
  });
});

describe("clip", () => {
  it("cuts at a word boundary with an ellipsis", () => {
    expect(clip("one two three four", 10)).toBe("one two…");
    expect(clip("short", 10)).toBe("short");
  });
});

describe("link", () => {
  it("links http(s) URLs only", () => {
    expect(link("NIC-1", "https://linear.app/x/issue/NIC-1")).toBe(
      "[NIC\\-1](https://linear.app/x/issue/NIC-1)",
    );
    expect(link("x", "javascript:alert(1)")).toBe("x");
    expect(link("x", "not a url")).toBe("x");
    expect(link("x", "https://e.com/a(b)")).toBe("[x](https://e.com/a%28b%29)");
  });
});
