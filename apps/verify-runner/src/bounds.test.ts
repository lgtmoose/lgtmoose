// How much memory and time reading the app's output takes, at its worst: a long value whose
// margin keeps megabytes at each end, and short values that match on nearly every token. This
// file runs in a process of its own (vitest's default pool), so the peak RSS it reads is this
// test's. The memory bound is a few times what a run takes; the time bound only catches a
// catastrophe, so neither fails on a slow or busy machine.
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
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

describe("createRedactor: the worst env a valid input holds", () => {
  /**
   * A value of 32 KiB of short distinct lines, each with a zero-width space, a run of spaces and
   * a tab, so each line has as many forms as a line can: as it is, plain, collapsed both ways,
   * and what an escape leaves of it.
   */
  const value = (v: number) => {
    const lines: string[] = [];
    for (let i = 0, n = 0; ; i++) {
      const line = `${(v * 100_000 + i).toString(36)}${String.fromCharCode(0x200b)}  z\tq`;
      if (n + line.length + 1 > 32 * 1024) break;
      lines.push(line);
      n += line.length + 1;
    }
    return lines.join("\n");
  };

  it("builds from 4 MiB of input within a fixed bound", () => {
    const values: string[] = [];
    // As many values as fit in the runner's 4 MiB input.
    for (let v = 0; ; v++) {
      const next = [...values, value(v)];
      const env = Object.fromEntries(next.map((x, i) => [`V_${i}`, x]));
      if (Buffer.byteLength(JSON.stringify({ env })) > 4 * MiB - 64 * 1024) break;
      values.push(next.at(-1)!);
    }
    expect(values.length).toBeGreaterThan(80);
    setFlagsFromString("--expose-gc");
    const gc = runInNewContext("gc") as () => void;
    gc();
    const before = process.memoryUsage().heapUsed;
    const peakBefore = peakRss();
    const started = Date.now();
    const redactor = createRedactor(values);
    const ms = Date.now() - started;
    gc();
    const held = process.memoryUsage().heapUsed - before;
    // About 180 MB held, in 2 to 3 s, where it ran out of a 1 GiB heap before. Only a
    // catastrophe fails the time; the build is paced in a run (see `createRedactorAsync`).
    expect(held).toBeLessThan(512 * MiB);
    expect(peakRss() - peakBefore).toBeLessThan(768 * MiB);
    expect(ms).toBeLessThan(60_000);
    expect(redactor.clean(`a ${values[5]!.split("\n")[7]!} b`)).toBe(`a ${REDACTED} b`);
  }, 120_000);
});
