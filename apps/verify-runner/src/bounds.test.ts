// How much memory and time reading the app's output takes, at its worst: a long value whose
// margin keeps megabytes at each end, and short values that match on nearly every token. This
// file runs in a process of its own (vitest's default pool), so the peak RSS it reads is this
// test's. The memory bound is a few times what a run takes; the time bound only catches a
// catastrophe, so neither fails on a slow or busy machine.
import { describe, expect, it } from "vitest";
import { OutputBuffer } from "./process.js";
import { REDACTED, createRedactor } from "./redact.js";

const MiB = 1024 * 1024;

/** The process's peak RSS so far, in bytes. */
const peakRss = () => process.resourceUsage().maxRSS * 1024;

async function measure(values: string[], line: (i: number) => string) {
  const buffer = new OutputBuffer(64 * 1024, createRedactor(values));
  for (let i = 0; buffer.bytes < 20 * MiB;) {
    buffer.write(Buffer.from(Array.from({ length: 1000 }, () => line(i++)).join("")));
  }
  const before = peakRss();
  const started = Date.now();
  const out = await buffer.text();
  return { out, ms: Date.now() - started, grew: peakRss() - before };
}

describe("OutputBuffer: memory and time on a large log", () => {
  it("reads 20 MB of short values on every token, with a 32 KiB value, within a fixed bound", async () => {
    const long = Array.from({ length: 32 * 1024 }, (_, i) =>
      String.fromCharCode(97 + ((i * 7) % 26)),
    ).join("");
    // Peak RSS grew about 1.5 GB, in 5 s, before matches were marked over the text and the
    // views cut down; about 200 MB, in under a second, after.
    const { out, ms, grew } = await measure(
      [long, "1", "x", "0"],
      (i) => `1 x 0 1 x 0 ${i} 1 x 0\n`,
    );
    // Only a catastrophe: it takes about a second. Steps and linear work are checked in
    // unit.test.ts without a clock.
    expect(ms).toBeLessThan(60_000);
    expect(grew).toBeLessThan(768 * MiB);
    expect(out).toMatch(/bytes dropped/);
    expect(out.startsWith(`${REDACTED} ${REDACTED}`)).toBe(true);
  }, 60_000);
});
