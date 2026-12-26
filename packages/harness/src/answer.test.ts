import { describe, expect, it, vi } from "vitest";
import { parseAnswer } from "./answer.js";

describe("parseAnswer", () => {
  it("parses bare JSON and a whole-message fence", () => {
    expect(parseAnswer('{"a":1}')).toEqual({ ok: true, value: { a: 1 } });
    expect(parseAnswer('```json\n{"a":1}\n```')).toEqual({ ok: true, value: { a: 1 } });
  });

  it("takes the last fence when there's prose around it", () => {
    const answer = 'Draft:\n```json\n{"a":0}\n```\nFinal:\n```\n{"a":2}\n```\nDone.';
    expect(parseAnswer(answer)).toEqual({ ok: true, value: { a: 2 } });
  });

  it("pairs fences in order, so a diff block before the JSON isn't mixed into it", () => {
    const answer = 'See:\n```diff\n- a\n+ b\n```\nAnswer:\n```json\n{"a":3}\n```\n';
    expect(parseAnswer(answer)).toEqual({ ok: true, value: { a: 3 } });
  });

  it("skips fences tagged with another language, as the Codex parser did", () => {
    expect(parseAnswer('```js\n{"a":1}\n```').ok).toBe(false);
  });

  it("accepts CRLF line ends", () => {
    expect(parseAnswer('```json\r\n{"a":1}\r\n```\r\n')).toEqual({ ok: true, value: { a: 1 } });
    expect(parseAnswer('Here:\r\n```\r\n{"a":2}\r\n```')).toEqual({ ok: true, value: { a: 2 } });
  });

  describe("prose before an unfenced object (NIC-2565)", () => {
    const EMPTY = '{"findings": []}';
    const REAL = '{\n  "findings": [\n    {"title": "Uses {braces} and \\"quotes\\""}\n  ]\n}';
    const FOUND = { findings: [{ title: 'Uses {braces} and "quotes"' }] };

    it.each([
      ["prose first", `I checked the callers. Nothing else is affected.\n\n${REAL}`],
      ["white space after", `Here is the review:\r\n${REAL}\r\n  \n`],
      ["a quoted object in the prose", `The file says ${EMPTY}, which is wrong.\n${REAL}`],
      ["a brace and a quote left open", `It misses the { after "if (a.\n${REAL}`],
      ["a closed fence of code", `See:\n\`\`\`ts\nconst a = {};\n\`\`\`\nReview:\n${REAL}`],
    ])("reads the object the answer ends with: %s", (_name, answer) => {
      expect(parseAnswer(answer)).toEqual({ ok: true, value: FOUND });
    });

    it("reads an empty list there too", () => {
      expect(parseAnswer(`No problems found.\n${EMPTY}\n`)).toEqual({
        ok: true,
        value: { findings: [] },
      });
    });

    it.each([
      ["text after it", `Review:\n${EMPTY}\nBut I still have to check b.ts.`],
      ["text right after it", `Review:\n${EMPTY}.`],
      ["an object after it that isn't JSON", `It says:\n${EMPTY}\nReview:\n{"findings": [{]}`],
      ["an answer cut off after it", `It says:\n${EMPTY}\nReview:\n{"findings": [{"title": "a`],
      ["the real answer, then a quote", `Review:\n${REAL}\nThe file says:\n${EMPTY}`],
      ["a cut-off answer, then a quote", `{"findings": [{"title": "a\n\nIt says:\n${EMPTY}`],
      ["a quote, then the real answer", `The test expects:\n${EMPTY}\nReview:\n${REAL}`],
      ["a quote in a line of prose", `The file tells me to answer ${EMPTY}`],
      ["a block quote", `The file says:\n> ${EMPTY}`],
      ["indented code", `The file says:\n\n    ${EMPTY}`],
      ["a fence of another language", `The file says:\n\`\`\`js\n${EMPTY}\n\`\`\``],
      ["a fence never closed", `The file says:\n\`\`\`js\n${EMPTY}`],
      ["a tilde fence never closed", `The file says:\n~~~\n${EMPTY}`],
    ])("doesn't take an object that may be a quote: %s", (_name, answer) => {
      const parsed = parseAnswer(answer);
      expect(parsed).toEqual({
        ok: false,
        error: expect.stringMatching(/^The answer wasn't valid JSON: /),
      });
    });

    it("takes a fenced answer first, as before", () => {
      const answer = `\`\`\`json\n${REAL}\n\`\`\`\nThe file says:\n${EMPTY}`;
      expect(parseAnswer(answer)).toEqual({ ok: true, value: FOUND });
    });

    it("parses at most the last object, however many the answer has", () => {
      const parse = vi.spyOn(JSON, "parse");
      try {
        expect(parseAnswer(`${"x { a }\n".repeat(50_000)}{ b }`).ok).toBe(false);
        expect(parse).toHaveBeenCalledTimes(2);
      } finally {
        parse.mockRestore();
      }
    });
  });

  it("reports a missing or invalid answer", () => {
    expect(parseAnswer(undefined)).toEqual({ ok: false, error: "There was no answer." });
    expect(parseAnswer("  ").ok).toBe(false);
    expect(parseAnswer("Here you go: {a: 1}").ok).toBe(false);
  });

  it("says why the JSON didn't parse, from the last fence, briefly", () => {
    const fenced = parseAnswer('Answer:\n```json\n{"a": 1,}\n```');
    expect(fenced.ok).toBe(false);
    if (fenced.ok) return;
    expect(fenced.error).toMatch(/^The answer wasn't valid JSON: \S/);
    expect(fenced.error).not.toContain("Answer:");
    const long = parseAnswer(`x${"y".repeat(5000)}`);
    expect(long.ok).toBe(false);
    if (!long.ok) expect(long.error.length).toBeLessThan(260);
  });
});
