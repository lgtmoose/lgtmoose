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

/** Files usually imported by their folder's or package's name rather than their own. */
const FOLDER_IMPORTED = /^(?:index|mod|__init__|generated)\.|\.go$/;
/** Folders of generated files, which one search can cover: `from ".*__generated__`. */
const GENERATED_FOLDER = /^(?:__\w+__|generated|gen)$/;

/**
 * What a search for the code that uses a deleted file names: its path, its base name without any
 * extension (`types` for `types.d.ts`), a folder of generated files it's in, or its own folder
 * (skipping `src`) when it's imported by that. A one-letter name needs a `/` before it, or
 * nearly any call would have it.
 */
function searchNames(path: string): string[] {
  const folders = path.split("/");
  const file = folders.pop() ?? "";
  const own = folders.findLast((folder) => folder !== "src");
  return [
    path,
    file.replace(/(?<=.)\..*$/, ""),
    ...folders.filter((folder) => GENERATED_FOLDER.test(folder)),
    ...(own !== undefined && FOLDER_IMPORTED.test(file) ? [own] : []),
  ].map((name) => (name.length === 1 ? `/${name}` : name));
}

/** The text of the touching fields of every tool call in one message; no Reads if `deleted`. */
function touchTexts(message: unknown, deleted: boolean): string[] {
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
    if (deleted && name === "Read") continue;
    if (typeof input !== "object" || input === null) continue;
    for (const field of TOUCH_FIELDS[name] ?? []) {
      const value = (input as Record<string, unknown>)[field];
      if (typeof value === "string") texts.push(value);
    }
  }
  return texts;
}

/**
 * Whether a stream-json transcript (Claude Code's stdout, or the Agent SDK's messages as JSON
 * lines) has a Read, Grep, Glob or Bash call that touches any of `paths` (see `TOUCH_FIELDS`).
 * For `deleted` paths, a Grep, Glob or Bash call that has one of their `searchNames`.
 */
export function touchesAny(stdout: string, paths: readonly string[], deleted = false): boolean {
  const names = deleted ? paths.flatMap(searchNames) : paths;
  for (const line of stdout.split("\n")) {
    // Most lines are text, thinking or results; only an assistant turn with a tool call counts.
    if (!line.includes('"tool_use"')) continue;
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      continue;
    }
    const texts = touchTexts(message, deleted);
    if (texts.some((text) => names.some((name) => text.includes(name)))) return true;
  }
  return false;
}

/**
 * The `shallow` failure for a run that answered without touching any of its `count` files, with
 * the usage of the run's turns, when known. A Read of a `deleted` file doesn't count.
 */
export function shallowError(
  count: number,
  keys: readonly string[],
  usage?: HarnessUsage,
  deleted = false,
): HarnessError {
  const calls = deleted ? "Grep, Glob" : "Read, Grep, Glob";
  return new HarnessError(
    "shallow",
    `The model answered without a ${calls} or Bash call on any of the batch's ${count} changed ${count === 1 ? "file" : "files"}.`,
    { transcriptKeys: keys, ...(usage === undefined ? {} : { usage }) },
  );
}

/** Most changed files the read retry names; it counts the rest. */
export const MAX_READ_RETRY_FILES = 20;

/**
 * The follow-up turn after an answer that touched none of the batch's changed files: it names
 * them (up to `MAX_READ_RETRY_FILES`, each as a JSON string) and asks the model to read them
 * and answer again. For `deleted` files, it asks for a search for the code that uses them.
 */
export function readRetryPrompt(paths: readonly string[], deleted = false): string {
  const named = paths.slice(0, MAX_READ_RETRY_FILES);
  const rest = paths.length - named.length;
  const more = rest === 1 ? "1 more changed file" : `${rest} more changed files`;
  return [
    deleted
      ? "You answered without searching for the code that uses the deleted generated files."
      : "You answered without opening any of the changed files. Don't answer from the diff alone.",
    "",
    deleted
      ? "Search the checkout with Grep for the code that uses each of these deleted files (paths as JSON strings), by its path or its name without the extension:"
      : "Open each of these changed files (paths as JSON strings) with Read and read the code around each change:",
    // As JSON strings: a path is PR content, and a newline or quote in one can't start a line.
    ...named.map((path) => `- ${JSON.stringify(path)}`),
    ...(rest > 0 ? [`- and ${more} in the diff`] : []),
    "",
    deleted
      ? "Any import of a deleted file is broken: open each file the search finds and check it."
      : "Where a change alters a contract (a function's signature or behaviour, a type, an exported name, a schema or a config key), find its callers with Grep and check that they still fit.",
    "",
    "Then answer again in the same output format, with your whole answer.",
  ].join("\n");
}
