import { describe, expect, it } from "vitest";

import { MAX_REPLY_CHARS, splitReply, whole } from "./index.js";

describe("splitReply", () => {
  it("never cuts an emoji in two (NIC-2411)", () => {
    const text = `${"a".repeat(9)}\u{1F600}${"b".repeat(9)}`;
    const parts = splitReply(text, 10);
    expect(parts).toEqual(["a".repeat(9), `\u{1F600}${"b".repeat(8)}`, "b"]);
    expect(splitReply("\u{1F600}\u{1F600}", 2)).toEqual(["\u{1F600}", "\u{1F600}"]);
  });

  it("leaves a short reply whole", () => {
    expect(splitReply("  Hello there.  ")).toEqual(["Hello there."]);
    expect(splitReply("")).toEqual([]);
  });

  it("keeps every part within Slack's limit by default", () => {
    const text = Array.from({ length: 400 }, (_, i) => `Line ${i} of the answer.`).join("\n");
    const parts = splitReply(text);
    expect(parts.length).toBeGreaterThan(1);
    for (const part of parts) expect(part.length).toBeLessThanOrEqual(MAX_REPLY_CHARS);
    expect(parts.join("\n")).toBe(text);
  });

  it("prefers a paragraph break, then a line break, then a space", () => {
    expect(splitReply("aaaa\nbb\n\ncc dd", 10)).toEqual(["aaaa\nbb", "cc dd"]);
    expect(splitReply("aaaa\nbbbb cc", 10)).toEqual(["aaaa", "bbbb cc"]);
    expect(splitReply("aaaa bbbb cccc", 10)).toEqual(["aaaa bbbb", "cccc"]);
  });

  it("never breaks inside a link, even at a space in its label", () => {
    const link = "<https://github.com/o/r/pull/1|the pull request>";
    const text = `See it at ${link} now please`;
    const parts = splitReply(text, 55);
    expect(parts).toEqual(["See it at", `${link} now`, "please"]);
  });

  it("cuts before a link when no break fits, and cuts only a link longer than the limit", () => {
    expect(splitReply("abc<https://x.io/a>def", 18)).toEqual(["abc", "<https://x.io/a>de", "f"]);
    const long = "<https://x.io/aaaaaaaaaa>";
    expect(splitReply(`abc${long}`, 20)).toEqual(["abc", "<https://x.io/aaaaaa", "aaaa>"]);
  });

  it("cuts text with no break at the limit", () => {
    expect(splitReply("abcdefghij", 4)).toEqual(["abcd", "efgh", "ij"]);
    // A break just past the limit is too late to use (NIC-2554).
    for (const separator of ["\n\n", "\n", " "]) {
      expect(splitReply(`abcde${separator}fg`, 4)[0]).toBe("abcd");
    }
  });

  it("never cuts an escaped character in two (NIC-2661)", () => {
    expect(splitReply("ab&lt;cd&gt;", 5)).toEqual(["ab", "&lt;c", "d&gt;"]);
  });

  it("keeps a link whole when its label has a line break (NIC-2176)", () => {
    const link = "<https://x.io/a|two\nlines>";
    expect(splitReply(`See it at ${link} now`, 34)).toEqual(["See it at", `${link} now`]);
  });

  it("makes each part of a split code block a whole block, and keeps indentation (NIC-2176)", () => {
    const code = Array.from({ length: 300 }, (_, i) => `    line_${i} = "*args*"`);
    const parts = splitReply(`Here:\n\n\`\`\`\n${code.join("\n")}\n\`\`\`\n\nDone.`);
    expect(parts.length).toBeGreaterThan(2);
    const lines: string[] = [];
    for (const part of parts) {
      expect(part.length).toBeLessThanOrEqual(MAX_REPLY_CHARS);
      const pieces = part.split("```");
      expect(pieces.length % 2).toBe(1);
      for (const piece of pieces.filter((_, i) => i % 2 === 1)) {
        lines.push(...piece.split("\n").filter((line) => line !== ""));
      }
    }
    expect(lines).toEqual(code);
    expect(parts[0]?.startsWith("Here:")).toBe(true);
    expect(parts.at(-1)?.endsWith("Done.")).toBe(true);
  });

  it("leaves no empty block where a break falls next to a fence (NIC-2176)", () => {
    const fence = "```";
    // The block opens right before the break.
    expect(splitReply(`aaaa bbbb\n${fence}\ncccccccccc\n${fence}`, 23)).toEqual([
      "aaaa bbbb",
      `${fence}\ncccccccccc\n${fence}`,
    ]);
    // The block ends right after it.
    expect(splitReply(`${fence}\naaaaaaaaaa\n${fence}\nbbbbbbbb`, 23)).toEqual([
      `${fence}\naaaaaaaaaa\n${fence}`,
      "bbbbbbbb",
    ]);
    // A block ends and another opens in the part after a split one.
    const twice = `${fence}\naaaaaaaaaa\nbb\n${fence}\n${fence}\ncccccccccc\n${fence}`;
    for (const part of splitReply(twice, 23)) expect(part).not.toMatch(/```\s*```$/);
    // A long line with no break still ends.
    const long = splitReply(`${fence}\n${"x".repeat(100)}\n${fence}`, 23);
    expect(long.join("").replace(/[^x]/g, "")).toHaveLength(100);
    for (const part of long) expect(part).toMatch(/^```\nx+\n```$/);
    // Nor does such a line lose its indentation.
    expect(splitReply(`${fence}\nfoo:\n    ${"x".repeat(30)}\n${fence}`, 23)).toEqual([
      `${fence}\nfoo:\n${fence}`,
      `${fence}\n    ${"x".repeat(11)}\n${fence}`,
      `${fence}\n${"x".repeat(15)}\n${fence}`,
      `${fence}\n${"x".repeat(4)}\n${fence}`,
    ]);
  });

  it("refuses a limit below one", () => {
    expect(() => splitReply("a", 0)).toThrow(RangeError);
  });
});

describe("whole", () => {
  it("drops a link that is still being written", () => {
    for (const open of [
      "<",
      "<htt",
      "<https://x.io/a?t=1",
      "<https://x.io/a|two\nwords",
      "<https://x.io/a|Map<string, Or",
      "<mailto:a@x.io|Ana",
      "<https://x.io/my file.pdf|My",
      "<tel:+1 (555) 123-4567|Call us",
      "<tel:+1 555",
    ]) {
      expect(whole(`See ${open}`)).toBe("See ");
    }
  });

  it("keeps text after code that only looks like the start of a link (NIC-2411)", () => {
    for (const text of [
      "while lo<hi:\n  step()\n\nDone.",
      "a<b ? c : d",
      "while(i<std::size(v)||j<n){\n  step();\n}\nDone.",
      "See <https://x.io/a|One\n\nThen a<b and more.\nDone.",
      "See <https://x.io|One>.",
    ]) {
      expect(whole(text)).toBe(text);
    }
  });
});
