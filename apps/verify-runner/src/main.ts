#!/usr/bin/env node
// The verify runner: reads one input JSON, starts the app, runs its scenarios in headless
// Chromium and writes one result JSON, redacted. See README.md for both contracts.
//
//   verify-runner <input.json> <result.json>
//
// Exit codes (see EXIT_CODES): 0 when a result was written, whatever its verdicts; 2 when the
// input was refused; 3 when the run was stopped by SIGTERM, SIGINT or SIGHUP; 1 when no result
// could be written. A result is written in every case but the last.
import { chmod, mkdir, open, rename, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { killAllProcessGroups } from "./process.js";
import type { VerifyResult } from "./result.js";
import { runVerify } from "./run.js";

const EXIT_CODES = { written: 0, noResult: 1, inputRefused: 2, stopped: 3 } as const;

/** An input file bigger than this is refused before it's parsed. */
const MAX_INPUT_BYTES = 4 * 1024 * 1024;

const STOP_SIGNALS = ["SIGTERM", "SIGINT", "SIGHUP"] as const;

function exitCodeFor(result: VerifyResult): number {
  // A stop signal comes first, whatever else blocked the run.
  if (result.stopped || result.blocked?.reason === "aborted") return EXIT_CODES.stopped;
  if (result.blocked?.reason === "input_invalid") return EXIT_CODES.inputRefused;
  return EXIT_CODES.written;
}

async function main(argv: string[]): Promise<number> {
  const [inputPath, resultPath] = argv;
  if (!inputPath || !resultPath || argv.length !== 2) {
    process.stderr.write("usage: verify-runner <input.json> <result.json>\n");
    return EXIT_CODES.noResult;
  }
  // From here on a stop signal ends the run in order (every process group stopped, a result
  // written) instead of killing the runner. Handlers stay installed, so a second signal can't
  // cut the result short either.
  const controller = new AbortController();
  for (const signal of STOP_SIGNALS) process.on(signal, () => controller.abort());
  // Last resort: whatever happens, no process group the runner started outlives it.
  process.once("exit", killAllProcessGroups);

  const outputDir = dirname(resolve(resultPath));
  await mkdir(outputDir, { recursive: true });

  let raw: unknown;
  try {
    const text = await readBounded(inputPath, MAX_INPUT_BYTES);
    raw = text === undefined ? undefined : (JSON.parse(text) as unknown);
  } catch {
    raw = undefined;
  }

  const result = await runVerify(raw, {
    outputDir,
    signal: controller.signal,
    log: (line) => process.stderr.write(`verify-runner: ${line}\n`),
  });
  const temporary = `${resultPath}.tmp`;
  await writeFile(temporary, `${JSON.stringify(result, null, 2)}\n`, { mode: 0o600 });
  // The mode only applies to a new file: a leftover temporary file keeps its own otherwise.
  await chmod(temporary, 0o600);
  await rename(temporary, resultPath);
  process.stderr.write(
    `verify-runner: ${result.status}: ${result.summary.pass} pass, ${result.summary.fail} fail, ${result.summary.blocked} blocked\n`,
  );
  return exitCodeFor(result);
}

/** The file's text, or undefined when it's longer than `max` bytes. Reads at most `max + 1`. */
async function readBounded(path: string, max: number): Promise<string | undefined> {
  const file = await open(path, "r");
  try {
    const buffer = Buffer.alloc(max + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await file.read(buffer, length, buffer.length - length, length);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    return length > max ? undefined : buffer.subarray(0, length).toString("utf8");
  } finally {
    await file.close();
  }
}

main(process.argv.slice(2)).then(
  (code) => {
    killAllProcessGroups();
    process.exit(code);
  },
  (error: unknown) => {
    killAllProcessGroups();
    // Only the error's kind: its message could hold an input value that wasn't redacted.
    process.stderr.write(
      `verify-runner: failed (${error instanceof Error ? error.name : "unknown error"})\n`,
    );
    process.exit(EXIT_CODES.noResult);
  },
);
