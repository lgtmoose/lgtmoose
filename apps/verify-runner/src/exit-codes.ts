import type { VerifyResult } from "./result.js";

/** The runner's exit codes (see main.ts and README.md). */
export const EXIT_CODES = { written: 0, noResult: 1, inputRefused: 2, stopped: 3 } as const;

/**
 * The exit code for a written result. A stop signal comes first, whatever else blocked the run:
 * one the result records, and one that came after the result was made, while it was written
 * (`signal`).
 */
export function exitCodeFor(result: VerifyResult, signal: AbortSignal): number {
  if (result.stopped || result.blocked?.reason === "aborted" || signal.aborted) {
    return EXIT_CODES.stopped;
  }
  if (result.blocked?.reason === "input_invalid") return EXIT_CODES.inputRefused;
  return EXIT_CODES.written;
}
