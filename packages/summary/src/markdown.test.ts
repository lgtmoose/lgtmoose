import { describe, expect, it } from "vitest";
import { clip, codeText, inline, link, paragraphs } from "./markdown.js";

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

describe("paragraphs", () => {
  it("keeps paragraphs and line breaks but escapes each line", () => {
    expect(paragraphs("# Title\n- item\n\n\n> quote")).toBe(
      "\\#\u2060 Title\\\n\\- item\n\n\\> quote",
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
