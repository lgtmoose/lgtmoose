import { describe, expect, it } from "vitest";
import {
  clip,
  codeSpan,
  codeText,
  htmlText,
  inline,
  inlineWithCode,
  link,
  midLine,
  paragraphs,
  proseWithCode,
} from "./markdown.js";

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

describe("htmlText (NIC-1640)", () => {
  it("escapes what could end or add HTML, as entities", () => {
    expect(htmlText('src/</summary><script>a & "b".ts')).toBe(
      "src/&lt;/summary&gt;&lt;script&gt;a &amp; &quot;b&quot;.ts",
    );
  });

  it("keeps the text on one line, without control or format characters", () => {
    expect(htmlText("a\n\n</details>\r\nb\u202E\u0007c")).toBe("a &lt;/details&gt; bc");
  });
});

describe("inline", () => {
  it("makes table-breaking, HTML and formatting characters literal", () => {
    expect(inline("a | b <details> **x** [l](u) `c`")).toBe(
      "a \\| b \\<details\\> \\*\\*x\\*\\* \\[l\\](u) \\`c\\`",
    );
  });

  it("stops mentions and issue references", () => {
    expect(inline("ping @octocat about #12")).toBe(`ping \\@${J}octocat about \\#${J}12`);
  });

  it("stops bare URLs and www. addresses from becoming links", () => {
    expect(inline("see https://evil.example/x or www.evil.example")).toBe(
      `see https\\:${J}\\/\\/evil.example/x or www\\.${J}evil.example`,
    );
  });

  it("removes bidi controls", () => {
    expect(inline("src/a\u202Esj.ts")).toBe("src/asj.ts");
  });

  it("puts everything on one line", () => {
    expect(inline(" one\ntwo\r\n\tthree ")).toBe("one two three");
  });
});

describe("inlineWithCode", () => {
  it("keeps code spans as code and escapes the rest like inline", () => {
    expect(inlineWithCode("Call `getUser(id)` before `save()`.")).toBe(
      "Call `getUser(id)` before `save()`.",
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
      `\`x\`\\@${J}octocat https\\:${J}\\/\\/evil.example \`y\`www\\.${J}evil.example`,
    );
    // A backslash before a span stays a literal backslash; the span still opens.
    expect(inlineWithCode("a\\`b`")).toBe("a\\\\`b`");
  });
});

describe("proseWithCode", () => {
  it("keeps a span with a | in it as code, outside a table", () => {
    expect(proseWithCode("`a|b` c")).toBe("`a|b` c");
    // The backticks after it still pair up right (a real review had them inside out).
    expect(proseWithCode("Use `a || b`, not `a ?? b`, when `x` is 0.")).toBe(
      "Use `a || b`, not `a ?? b`, when `x` is 0.",
    );
  });

  it("escapes the rest like inline", () => {
    expect(proseWithCode("`a|b` then a | b @x")).toBe(`\`a|b\` then a \\| b \\@${J}x`);
    expect(proseWithCode("no code, a.b(c)")).toBe(inline("no code, a.b(c)"));
  });
});

describe("paragraphs", () => {
  it("keeps paragraphs and line breaks but escapes each line", () => {
    expect(paragraphs("# Title\nmore\n\n\n> quote")).toBe("\\#\u2060 Title\\\nmore\n\n\\> quote");
  });

  it("keeps code spans on each line as code", () => {
    expect(paragraphs("Use `a.b`.\n\nNot `@c` or @d.")).toBe(
      `Use \`a.b\`.\n\nNot \`@c\` or \\@${J}d.`,
    );
  });
});

describe("paragraphs lists", () => {
  it("keeps a model-written list as a list, each item escaped as prose", () => {
    expect(
      paragraphs(
        "Two problems:\n- `a || b` is never 0\n- the cache, see @x\n1. first <b>\n2. second\nThen more.",
      ),
    ).toBe(
      "Two problems:\n\n- `a || b` is never 0\n- the cache, see " +
        `\\@${J}x\n1. first \\<b\\>\n2. second\n\nThen more.`,
    );
  });

  it("escapes a marker at the start of an item, so it can't nest a block", () => {
    expect(paragraphs("- - nested")).toBe("- \\- nested");
    expect(paragraphs("- # heading")).toBe(`- \\#${J} heading`);
    expect(paragraphs("1. > quote")).toBe("1. \\> quote");
    expect(paragraphs("- 2. inner")).toBe("- 2\\. inner");
    expect(paragraphs("- [ ] task")).toBe("- \\[ \\] task");
  });

  it("escapes other line-start markers", () => {
    expect(paragraphs("+ plus\n* star\n1) paren\n-dash\n---\n===")).toBe(
      "\\+ plus\\\n\\* star\\\n1\\) paren\\\n-dash\\\n\\---\\\n\\===",
    );
  });
});

describe("line-start markers (NIC-1649)", () => {
  it("leaves a marker with no space after it alone: it starts no list", () => {
    for (const text of ["-1 vote", "+1", "1.5 seconds", "1)x", "--flag", "-x", "-", "1."]) {
      expect(midLine(text)).toBe(text);
    }
    expect(inline("-1 vote")).toBe("-1 vote");
    expect(inline("+1 from me")).toBe("+1 from me");
    expect(inline("1.5 seconds")).toBe("1.5 seconds");
    expect(inline("--flag")).toBe("--flag");
    expect(proseWithCode("-1 for `x`")).toBe("-1 for `x`");
    expect(paragraphs("- 1.5 seconds\n- -1 vote")).toBe("- 1.5 seconds\n- -1 vote");
  });

  it("escapes a list marker before a space or the end of the text", () => {
    expect(inline("- x")).toBe("\\- x");
    expect(inline("+ x")).toBe("\\+ x");
    expect(inline("1. x")).toBe("1\\. x");
    expect(inline("12) x")).toBe("12\\) x");
    expect(inline("-")).toBe("\\-");
    expect(inline("+")).toBe("\\+");
    expect(inline("1.")).toBe("1\\.");
    // The marker and its space can come right before a code span.
    expect(proseWithCode("- `x`")).toBe("\\- `x`");
  });

  it("escapes rules, heading underlines and table delimiter rows, which need no space", () => {
    // Under a line of text, GitHub reads `--` as a heading's underline and `-:` as a table's.
    for (const text of ["--", "---", "-- -", "-:", "--:", "=", "==="]) {
      expect(inline(text)).toBe(`\\${text}`);
    }
  });

  it("escapes a marker before an invisible character, which could be dropped", () => {
    for (const code of [0x0, 0x1, 0x200b, 0xfeff]) {
      const char = String.fromCodePoint(code);
      expect(inline(`-${char} x`)).toBe(`\\-${char} x`);
      expect(inline(`1.${char} x`)).toBe(`1\\.${char} x`);
      expect(inline(`-${char}--`)).toBe(`\\-${char}--`);
    }
  });
});

describe("midLine", () => {
  it("leaves a marker at the start alone", () => {
    for (const text of ["- x", "---", "1. x", "+ x", "==="]) expect(midLine(text)).toBe(text);
  });

  it("escapes everything else like inline", () => {
    for (const text of HOSTILE) {
      const out = midLine(text);
      expect({ text, bare: bareSyntax(out) }).toEqual({ text, bare: undefined });
      expect(out).not.toContain("\n");
      // The only difference from inline is the backslash before a marker at the start.
      expect([out, out.replace(/^(\d*)/, "$1\\")]).toContain(inline(text));
    }
  });
});

describe("codeSpan", () => {
  it("shows a path as code, as written", () => {
    expect(codeSpan("src/a_b.ts")).toBe("`src/a_b.ts`");
    expect(codeSpan("docs/@team/#1.md")).toBe("`docs/@team/#1.md`");
    expect(codeSpan("src/a" + RLO + "sj.ts")).toBe("`src/asj.ts`");
  });

  it("escapes text a span can't show: a backtick, blank, or a | in a table cell", () => {
    expect(codeSpan("a`b <i>")).toBe("a\\`b \\<i\\>");
    expect(codeSpan("  ")).toBe("");
    expect(codeSpan("src/a|b.ts")).toBe("`src/a|b.ts`");
    expect(codeSpan("src/a|b.ts", { table: true })).toBe("src/a\\|b.ts");
  });
});

const RLO = String.fromCodePoint(0x202e);
const BIDI = [
  0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2066, 0x2067, 0x2068, 0x2069, 0x200e, 0x200f, 0x61c,
].map((code) => String.fromCodePoint(code));

/** Text with the code spans an escaper kept taken out: GitHub reads nothing inside them. */
function outsideCode(md: string): string {
  let out = "";
  for (let i = 0; i < md.length; i++) {
    const char = md[i] ?? "";
    if (char === "\\") {
      out += md.slice(i, i + 2);
      i += 1;
    } else if (char === "`") {
      const end = md.indexOf("`", i + 1);
      // An unclosed backtick is a bug in itself: leave it in so the check below finds it.
      if (end === -1) return out + md.slice(i);
      i = end;
    } else out += char;
  }
  return out;
}

/** The first character that can start Markdown and isn't backslash-escaped, if any. */
function bareSyntax(md: string): string | undefined {
  for (let i = 0; i < md.length; i++) {
    const char = md[i] ?? "";
    if (char === "\\") i += 1;
    else if ("\\`*_[]<>|~&!$@#".includes(char)) return char;
  }
  return undefined;
}

/** A `|` that isn't backslash-escaped, inside code or not: it would split a table cell. */
function barePipe(md: string): boolean {
  for (let i = 0; i < md.length; i++) {
    if (md[i] === "\\") i += 1;
    else if (md[i] === "|") return true;
  }
  return false;
}

/** Untrusted text that tries each way into the comment's Markdown. */
const HOSTILE = [
  "@octocat please look, cc @org/team",
  "fixes #123 and owner/repo#1, mail a@b.example",
  "see https://evil.example/x and http://evil.example",
  "www.evil.example WWW.EVIL.EXAMPLE _www.evil.example_ (www.evil.example)",
  "<https://evil.example> <a@b.example>",
  "[x](https://evil.example) [x][ref] [^1]",
  "[ref]: https://evil.example",
  "![img](https://evil.example/p.png)",
  "<details><summary>x</summary>",
  "</code><img src=x onerror=alert(1)> <!-- hidden -->",
  "&lt;b&gt; &#64;octocat &#x202E; &amp;",
  "a | b | c",
  "| --- | --- |",
  "```js\nevil()\n```",
  "~~~\nx\n~~~",
  "    indented code",
  "# Heading\n## Two",
  "Title\n===",
  "Title\n---",
  "> quote\n> [!WARNING]",
  "***\n___\n- - -",
  "+ item\n1) item\n- [ ] task\n- - nested\n1. > quoted\n- # h",
  "*em* _em_ **strong** ~~strike~~",
  "$x^2$ and\n$$\nmath\n$$",
  "trailing backslash \\",
  "\\`not code\\` \\@octocat",
  "`ok` then `a || b` then @x and `x`@octocat",
  "`` `nested` `` and `unclosed",
  `src/a${RLO}sj.ts ${BIDI.join("")}`,
];

const ESCAPERS: [string, (text: string) => string][] = [
  ["inline", inline],
  ["inlineWithCode", inlineWithCode],
  ["proseWithCode", proseWithCode],
  ["paragraphs", paragraphs],
  ["codeSpan", (text) => codeSpan(text)],
  ["codeSpan in a table", (text) => codeSpan(text, { table: true })],
];

describe("untrusted text", () => {
  it.each(ESCAPERS)(
    "can't add mentions, references, links, images, HTML, entities or formatting (%s)",
    (_, escape) => {
      for (const text of HOSTILE) {
        const out = outsideCode(escape(text));
        expect({ text, bare: bareSyntax(out) }).toEqual({ text, bare: undefined });
        // Each @ and # is escaped and followed by a word joiner, so GitHub doesn't link it.
        expect(out).not.toMatch(new RegExp(`[@#](?!${J})`));
        // Bare URLs and www. addresses are broken up the same way.
        expect(out).not.toContain("://");
        expect(out).not.toMatch(/www\./i);
      }
    },
  );

  it.each(ESCAPERS)(
    "can't start a heading, quote, list, rule or code block (%s)",
    (name, escape) => {
      for (const text of HOSTILE) {
        for (const line of escape(text).split("\n")) {
          // paragraphs keeps the model's own list items; what follows the marker is still checked.
          const rest = name === "paragraphs" ? line.replace(/^(?:- |\d{1,9}\. )/, "") : line;
          expect({ text, line: rest }).not.toEqual({
            text,
            line: expect.stringMatching(/^(?:\s|[-+=*>#_~]|``|\d{1,9}[.)])/),
          });
        }
      }
    },
  );

  it.each(ESCAPERS)("has no bidi controls (%s)", (_, escape) => {
    for (const text of HOSTILE) {
      for (const char of BIDI) expect(escape(text)).not.toContain(char);
    }
  });

  it.each(
    ESCAPERS.filter(
      ([name]) => name !== "paragraphs" && name !== "proseWithCode" && name !== "codeSpan",
    ),
  )("can't split a table cell, even inside code (%s)", (_, escape) => {
    for (const text of HOSTILE) expect(barePipe(escape(text))).toBe(false);
  });

  it("keeps the joiners where they were", () => {
    expect(inline("@a #1 x://y www.z")).toBe(`\\@${J}a \\#${J}1 x\\:${J}\\/\\/y www\\.${J}z`);
    // Also a www. right after a word character, which GitHub can still link.
    expect(inline("_www.evil.example")).toBe(`\\_www\\.${J}evil.example`);
  });

  it("leaves punctuation that starts nothing alone", () => {
    expect(inline("Don't call f(x) on src/a.b-c.ts: it's \"slow\", 1-2 s.")).toBe(
      "Don't call f(x) on src/a.b-c.ts: it's \"slow\", 1-2 s.",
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
      "[NIC-1](https://linear.app/x/issue/NIC-1)",
    );
    expect(link("x", "javascript:alert(1)")).toBe("x");
    expect(link("x", "not a url")).toBe("x");
    expect(link("x", "https://e.com/a(b)")).toBe("[x](https://e.com/a%28b%29)");
  });
});
