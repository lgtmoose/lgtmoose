import { copyHarnessError, HarnessError, type HarnessUsage } from "./harness.js";

const FIELDS = [
  "inputTokens",
  "outputTokens",
  "cacheReadTokens",
  "cacheWriteTokens",
  "costUsd",
] as const satisfies readonly (keyof HarnessUsage)[];

/** Adds two attempts' usage. A field stays unset only if neither attempt reported it. */
export function addUsage(a: HarnessUsage | undefined, b: HarnessUsage): HarnessUsage {
  if (!a) return b;
  const sum: HarnessUsage = {};
  for (const key of FIELDS) {
    const x = a[key];
    const y = b[key];
    if (x !== undefined || y !== undefined) sum[key] = (x ?? 0) + (y ?? 0);
  }
  return sum;
}

/**
 * A later turn's failure with the usage of the turns before it added (`earlier`), so they're
 * recorded though the run failed. Everything else about the failure stays. `add` is the harness's
 * rule for a second turn; the failure's own usage is that turn's alone.
 */
export function withEarlierUsage(
  error: unknown,
  earlier: HarnessUsage,
  add: (first: HarnessUsage, second: HarnessUsage) => HarnessUsage = addUsage,
): unknown {
  if (!(error instanceof HarnessError)) return error;
  return copyHarnessError(error, { usage: add(earlier, error.usage ?? {}) });
}
