import { HarnessError, type HarnessUsage } from "../harness.js";

/**
 * The input fields of each tool call that count as touching a file. A call touches a changed
 * file when one of these fields contains the file's path, as the batch lists it (relative to the
 * checkout). So `Read` of `/work/checkout/src/a.ts`, `Grep` with `path: "src/a.ts"` and
 * `git diff -- src/a.ts` all touch `src/a.ts`; a `Grep` over its folder or a `Glob` of every `.ts`
 * file don't. A plain substring match: a path that's part of a longer one (`src/a.ts` in
 * `src/a.tsx`) counts too. A call counts by what it names, so one the tool refused or that
 * failed still counts as a touch.
 */
const TOUCH_FIELDS: Readonly<Record<string, readonly string[]>> = {
  Read: ["file_path"],
  Grep: ["path", "pattern", "glob"],
  Glob: ["path", "pattern"],
  Bash: ["command"],
};

/** The text of the touching fields of every tool call in one stream-json message. */
function touchTexts(message: unknown): string[] {
  if (typeof message !== "object" || message === null) return [];
  const { type, message: inner } = message as { type?: unknown; message?: unknown };
  if (type !== "assistant" || typeof inner !== "object" || inner === null) return [];
  const { content } = inner as { content?: unknown };
  if (!Array.isArray(content)) return [];
  const texts: string[] = [];
  for (const block of content as unknown[]) {
    if (typeof block !== "object" || block === null) continue;
    const {
      type: kind,
      name,
      input,
    } = block as { type?: unknown; name?: unknown; input?: unknown };
    if (kind !== "tool_use" || typeof name !== "string") continue;
    if (typeof input !== "object" || input === null) continue;
    for (const field of TOUCH_FIELDS[name] ?? []) {
      const value = (input as Record<string, unknown>)[field];
      if (typeof value === "string") texts.push(value);
    }
  }
  return texts;
}

/** The path rule: whether any of the texts contains any of the paths. */
export function namesAny(texts: readonly string[], paths: readonly string[]): boolean {
  return texts.some((text) => paths.some((path) => text.includes(path)));
}

/**
 * Whether a stream-json transcript (Claude Code's stdout, or the Agent SDK's messages as JSON
 * lines) has a Read, Grep, Glob or Bash call that touches any of `paths` (see `TOUCH_FIELDS`).
 */
export function touchesAny(stdout: string, paths: readonly string[]): boolean {
  for (const line of stdout.split("\n")) {
    // Most lines are text, thinking or results; only an assistant turn with a tool call counts.
    if (!line.includes('"tool_use"')) continue;
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      continue;
    }
    if (namesAny(touchTexts(message), paths)) return true;
  }
  return false;
}

/**
 * The `shallow` failure for a run that answered without touching any of its `count` files, with
 * the usage of the run's turns, when known.
 */
export function shallowError(
  count: number,
  keys: readonly string[],
  usage?: HarnessUsage,
): HarnessError {
  return new HarnessError(
    "shallow",
    `The model answered without a Read, Grep, Glob or Bash call on any of the batch's ${count} changed ${count === 1 ? "file" : "files"}.`,
    { transcriptKeys: keys, ...(usage === undefined ? {} : { usage }) },
  );
}

/** Most changed files the read retry names; it counts the rest. */
export const MAX_READ_RETRY_FILES = 20;

/**
 * The follow-up turn after an answer that touched none of the batch's changed files: it names
 * them (up to `MAX_READ_RETRY_FILES`, each as a JSON string) and asks the model to read them
 * and answer again.
 */
export function readRetryPrompt(paths: readonly string[]): string {
  const named = paths.slice(0, MAX_READ_RETRY_FILES);
  const rest = paths.length - named.length;
  const more = rest === 1 ? "1 more changed file" : `${rest} more changed files`;
  return [
    "You answered without opening any of the changed files. Don't answer from the diff alone.",
    "",
    "Open each of these changed files (paths as JSON strings) with Read and read the code around each change:",
    // As JSON strings: a path is PR content, and a newline or quote in one can't start a line.
    ...named.map((path) => `- ${JSON.stringify(path)}`),
    ...(rest > 0 ? [`- and ${more} in the diff`] : []),
    "",
    "Where a change alters a contract (a function's signature or behaviour, a type, an exported name, a schema or a config key), find its callers with Grep and check that they still fit.",
    "",
    "Then answer again in the same output format, with your whole answer.",
  ].join("\n");
}
