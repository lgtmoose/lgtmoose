import { describe, expect, it } from "vitest";

import {
  canonicalJson,
  CUT_MARKER,
  MAX_SUMMARY_CHARS,
  RUNS_AS_BOT,
  summarizeCall,
} from "./summary.js";

describe("the summary of a held write (NIC-1890)", () => {
  it("has a title, a row per argument, the fixed consequence, and is destructive", () => {
    expect(
      summarizeCall("linear__save_issue", { title: "Fix login", priority: 2, labels: ["bug"] }),
    ).toEqual({
      title: "Run linear__save_issue",
      rows: [
        { label: "title", after: "Fix login" },
        { label: "priority", after: "2" },
        { label: "labels", after: '["bug"]' },
      ],
      consequences: [RUNS_AS_BOT],
      destructive: true,
    });
  });

  it("writes null and nested objects as JSON, and leaves before unset", () => {
    const { rows } = summarizeCall("t__x", { a: null, b: { c: true } });
    expect(rows).toEqual([
      { label: "a", after: "null" },
      { label: "b", after: '{"c":true}' },
    ]);
    expect(rows.every((row) => !("before" in row))).toBe(true);
  });

  it("cuts a long value or key, with a marker, without splitting a character", () => {
    const long = "😀".repeat(MAX_SUMMARY_CHARS + 10);
    const { rows } = summarizeCall("t__x", { [long]: long });
    const expected = "😀".repeat(MAX_SUMMARY_CHARS) + CUT_MARKER;
    expect(rows).toEqual([{ label: expected, after: expected }]);
  });
});

describe("canonical JSON of the arguments", () => {
  it("sorts object keys at every depth and keeps array order", () => {
    expect(canonicalJson({ b: 1, a: { d: [3, { z: 1, y: 2 }], c: 2 } })).toBe(
      '{"a":{"c":2,"d":[3,{"y":2,"z":1}]},"b":1}',
    );
    expect(canonicalJson({ a: 1, b: 2 })).toBe(canonicalJson({ b: 2, a: 1 }));
    expect(canonicalJson({ a: [1, 2] })).not.toBe(canonicalJson({ a: [2, 1] }));
  });
});
