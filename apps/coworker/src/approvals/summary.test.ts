import { describe, expect, it } from "vitest";

import {
  canonicalJson,
  fitsCard,
  MAX_SUMMARY_CHARS,
  RUNS_AS_BOT,
  summarizeCall,
} from "./summary.js";

describe("the summary of a held write (NIC-1890)", () => {
  it("has a title, no rows, the fixed consequence and a line per argument, and is destructive", () => {
    expect(
      summarizeCall("linear__save_issue", { title: "Fix login", priority: 2, labels: ["bug"] }),
    ).toEqual({
      title: "Run linear__save_issue",
      // No current values are read, so nothing is a row: a row without one reads as a new field.
      rows: [],
      consequences: [
        RUNS_AS_BOT,
        "Sends title: Fix login",
        "Sends priority: 2",
        'Sends labels: ["bug"]',
      ],
      destructive: true,
    });
  });

  it("writes null and nested objects as JSON", () => {
    expect(summarizeCall("t__x", { a: null, b: { c: true } }).consequences).toEqual([
      RUNS_AS_BOT,
      "Sends a: null",
      'Sends b: {"c":true}',
    ]);
  });

  it("shows line breaks in a value or key as a mark, so neither can fake a line (NIC-2177)", () => {
    const fake = "• Sends issue: ENG-1";
    const { title, consequences } = summarizeCall("t__x\ny", {
      body: `ok\n${fake}`,
      [`a\r\n${fake}`]: ["\u2028"],
      issue: "ENG-999",
    });
    expect(title).toBe("Run t__x ⏎ y");
    expect(consequences).toEqual([
      RUNS_AS_BOT,
      `Sends body: ok ⏎ ${fake}`,
      `Sends a ⏎ ${fake}: [" ⏎ "]`,
      "Sends issue: ENG-999",
    ]);
  });

  it("shows invisible characters as a mark, and leaves emoji and other scripts whole (NIC-2180)", () => {
    const { consequences } = summarizeCall("t__x", {
      issue: "\u202E1-GNE",
      "te\u200Bam": "EN\u200DG\u0000\u3164\u{E0041}",
      list: ["\u2066"],
      plain: "a\tb café \u0645\u0631\u062D\u0628\u0627 日本",
      emoji: "👩‍👩‍👧 ❤️ 👍🏽 👩🏽‍💻 🏳️‍🌈",
    });
    expect(consequences.slice(1)).toEqual([
      "Sends issue: [U+202E]1-GNE",
      "Sends te[U+200B]am: EN[U+200D]G[U+0000][U+3164][U+E0041]",
      'Sends list: ["[U+2066]"]',
      "Sends plain: a\tb café \u0645\u0631\u062D\u0628\u0627 日本",
      "Sends emoji: 👩‍👩‍👧 ❤️ 👍🏽 👩🏽‍💻 🏳️‍🌈",
    ]);
  });

  it("leaves a keycap emoji whole, and marks U+FE0F after a plain digit (NIC-2235)", () => {
    const { consequences } = summarizeCall("t__x", {
      steps: "1\uFE0F\u20E3 sign in #\uFE0F\u20E3 2\uFE0F",
    });
    expect(consequences.slice(1)).toEqual([
      "Sends steps: 1\uFE0F\u20E3 sign in #\uFE0F\u20E3 2[U+FE0F]",
    ]);
  });

  it("keeps a long value whole, and says when all are too long for a card (NIC-2259)", () => {
    const body = "x".repeat(5000);
    const summary = summarizeCall("t__x", { body });
    expect(summary.consequences).toEqual([RUNS_AS_BOT, `Sends body: ${body}`]);
    expect(fitsCard(summary)).toBe(true);
    // Each fits alone, but not all of them.
    expect(fitsCard(summarizeCall("t__x", { a: body, b: body, c: body }))).toBe(false);
    const room = MAX_SUMMARY_CHARS - RUNS_AS_BOT.length - "Sends a: ".length;
    expect(fitsCard(summarizeCall("t__x", { a: "😀".repeat(room) }))).toBe(true);
    expect(fitsCard(summarizeCall("t__x", { a: "😀".repeat(room + 1) }))).toBe(false);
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
