#!/usr/bin/env node
// The verify runner: reads one input JSON, starts the app, runs its scenarios in headless
// Chromium and writes one result JSON, redacted. See README.md for both contracts.
//
//   verify-runner <input.json> <result.json>
//
// Exit codes: 0 when a result was written (whatever its verdicts), 2 when the input was refused
// (a blocked result is still written), 1 when no result could be written.
import { readFile, rename, writeFile, mkdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { killAllProcessGroups } from "./process.js";
import { runVerify } from "./run.js";

/** An input file bigger than this is refused before it's parsed. */
const MAX_INPUT_BYTES = 4 * 1024 * 1024;

async function main(argv: string[]): Promise<number> {
  const [inputPath, resultPath] = argv;
  if (!inputPath || !resultPath || argv.length !== 2) {
    process.stderr.write("usage: verify-runner <input.json> <result.json>\n");
    return 1;
  }
  const outputDir = dirname(resolve(resultPath));
  await mkdir(outputDir, { recursive: true });

  let raw: unknown;
  try {
    const text = await readFile(inputPath, "utf8");
    raw = Buffer.byteLength(text) > MAX_INPUT_BYTES ? undefined : (JSON.parse(text) as unknown);
  } catch {
    raw = undefined;
  }

  const controller = new AbortController();
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    process.once(signal, () => controller.abort());
  }
  // Last resort: whatever happens, no process group the runner started outlives it.
  process.once("exit", killAllProcessGroups);

  const result = await runVerify(raw, {
    outputDir,
    signal: controller.signal,
    log: (line) => process.stderr.write(`verify-runner: ${line}\n`),
  });
  const temporary = `${resultPath}.tmp`;
  await writeFile(temporary, `${JSON.stringify(result, null, 2)}\n`, { mode: 0o600 });
  await rename(temporary, resultPath);
  process.stderr.write(
    `verify-runner: ${result.status}: ${result.summary.pass} pass, ${result.summary.fail} fail, ${result.summary.blocked} blocked\n`,
  );
  return result.blocked?.reason === "input_invalid" ? 2 : 0;
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    killAllProcessGroups();
    // Only the error's kind: its message could hold an input value that wasn't redacted.
    process.stderr.write(
      `verify-runner: failed (${error instanceof Error ? error.name : "unknown error"})\n`,
    );
    process.exitCode = 1;
  },
);
