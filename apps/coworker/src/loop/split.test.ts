import { describe, expect, it } from "vitest";

import { MAX_REPLY_CHARS, splitReply } from "./index.js";

describe("splitReply", () => {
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
  });

  it("refuses a limit below one", () => {
    expect(() => splitReply("a", 0)).toThrow(RangeError);
  });
});
