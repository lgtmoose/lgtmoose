import { copyHarnessError, HarnessError, hasUsage, type HarnessUsage } from "./harness.js";

const FIELDS = [
  "inputTokens",
  "outputTokens",
  "cacheReadTokens",
  "cacheWriteTokens",
  "costUsd",
] as const satisfies readonly (keyof HarnessUsage)[];

/**
 * Adds two attempts' usage. A token count or cost stays unset only if neither attempt reported
 * it. The figures about requests (`modelCalls` and the two sizes) cover both or are left out
 * (`requestFigures`).
 */
export function addUsage(a: HarnessUsage | undefined, b: HarnessUsage): HarnessUsage {
  if (!a) return b;
  const sum: HarnessUsage = {};
  for (const key of FIELDS) {
    const x = a[key];
    const y = b[key];
    if (x !== undefined || y !== undefined) sum[key] = (x ?? 0) + (y ?? 0);
  }
  return { ...sum, ...requestFigures(a, b) };
}

/**
 * The figures about requests over two attempts, in order: calls added up, the first attempt's
 * first request, the larger context. One is set only when every attempt with usage reported it,
 * so it's never a part passed off as the whole.
 */
function requestFigures(a: HarnessUsage, b: HarnessUsage): HarnessUsage {
  if (!hasUsage(b)) return figuresOf(a);
  if (!hasUsage(a)) return figuresOf(b);
  const both = (
    key: "modelCalls" | "largestContextTokens",
    join: (x: number, y: number) => number,
  ) => {
    const x = a[key];
    const y = b[key];
    return x === undefined || y === undefined ? {} : { [key]: join(x, y) };
  };
  return {
    ...both("modelCalls", (x, y) => x + y),
    ...(a.firstRequestTokens === undefined ? {} : { firstRequestTokens: a.firstRequestTokens }),
    ...both("largestContextTokens", Math.max),
  };
}

/** Only a usage's figures about requests. */
function figuresOf(usage: HarnessUsage): HarnessUsage {
  const { modelCalls, firstRequestTokens, largestContextTokens } = usage;
  return {
    ...(modelCalls === undefined ? {} : { modelCalls }),
    ...(firstRequestTokens === undefined ? {} : { firstRequestTokens }),
    ...(largestContextTokens === undefined ? {} : { largestContextTokens }),
  };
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
