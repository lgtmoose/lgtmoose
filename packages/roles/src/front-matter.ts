import { runInNewContext } from "node:vm";
import { globMatcher } from "@lgtmoose/planner";
import { parseDocument } from "yaml";

/** Splits `---` front matter from the body. */
export function splitFrontMatter(text: string): { front: string; body: string } | undefined {
  // Only CR and CRLF, which YAML also reads as line breaks. NEL and the Unicode separators are
  // plain characters to YAML, so they're handled where text is rendered (see `lines` in
  // rule-packs.ts).
  const normalised = text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const match = /^---[ \t]*\n(?:([\s\S]*?)\n)?---[ \t]*(?:\n|$)([\s\S]*)$/.exec(normalised);
  return match === null ? undefined : { front: match[1] ?? "", body: (match[2] ?? "").trim() };
}

/** The most front matter read, in characters, and the most globs in it and their length. */
const MAX_FRONT_MATTER = 4096;
const MAX_GLOBS = 50;
const MAX_GLOB_LENGTH = 200;

/**
 * The keys that name a file's globs: `globs` in `.cursor/rules/`, `paths` in `.claude/rules/` and
 * `applyTo` in `.github/instructions/`. Each is a comma-separated string or a list.
 */
const GLOB_KEYS = ["globs", "paths", "applyTo"] as const;

// A `globs:`, `paths:` or `applyTo:` value or list item that starts with `*`, `{` or `!`, which plain YAML can't hold
// unquoted. Rule files are written that way (`globs: **/*.ts`), so it's quoted first.
const UNQUOTED_GLOB = /^((?:globs|paths|applyTo):|[ \t]*-)[ \t]+((?:[*{]|!(?!!)).*)$/gm;

/** Splits a comma-separated list of globs, but not inside braces. Undefined when they don't pair. */
function splitGlobs(list: string): string[] | undefined {
  const globs = [""];
  let depth = 0;
  for (const char of list) {
    if (char === "{") depth++;
    if (char === "}") depth--;
    if (depth < 0) return undefined;
    if (char === "," && depth === 0) globs.push("");
    else globs[globs.length - 1] += char;
  }
  return depth === 0 ? globs.map((glob) => glob.trim()).filter((glob) => glob !== "") : undefined;
}

/**
 * Signs that a glob isn't one the matcher can match as its author meant:
 * - parentheses and brackets, often part of a folder's name (`app/(shop)/[id]`);
 * - spaces, quotes, `;` and `|`, left by a list that isn't separated by commas;
 * - braces with nothing to choose from (`*.{ts}`), which the matcher reads literally.
 */
const MISREAD_GLOB = /[()[\]\\\s"'|;]|\{(?![^}]*(?:,|\.\.))[^}]*\}/;

/**
 * Whether a glob can match a file's path from the root. One whose last part has no wildcard and no
 * file extension may name a folder (`src/api`, `src/{api,lib}`, `.github`), and would match no file
 * in it.
 */
function isUsableGlob(glob: string): boolean {
  const parts = glob.split("/");
  return (
    glob.length <= MAX_GLOB_LENGTH &&
    !glob.startsWith("/") &&
    !parts.includes("..") &&
    /[*?]|[^.]\./.test(parts.at(-1) ?? "") &&
    !MISREAD_GLOB.test(glob)
  );
}

/** A path with a dot folder that isn't at the root, such as `packages/a/.cursor/rules/x.mdc`. */
const NESTED_DOT_FOLDER = /\/\.[^/]+\//;

/** The front matter's keys. Undefined when there is none, or it can't be read. */
function readFrontMatter(text: string): Record<string, unknown> | undefined {
  const front = splitFrontMatter(text)?.front;
  if (front === undefined || front.length > MAX_FRONT_MATTER) return undefined;
  const quoted = front.replace(
    UNQUOTED_GLOB,
    (_line, key: string, value: string) => `${key} ${JSON.stringify(value.replace(/\s#.*$/, ""))}`,
  );
  try {
    const doc = parseDocument(quoted, { logLevel: "error" });
    if (doc.errors.length > 0) return undefined;
    const data: unknown = doc.toJS({ maxAliasCount: 20 });
    return typeof data === "object" && data !== null
      ? (data as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Whether a `*.instructions.md` file says `excludeAgent: "code-review"`: it isn't for reviews.
 * Any other value, or front matter that can't be read, keeps the file.
 */
export function isExcludedFromReview(path: string, text: string): boolean {
  return (
    path.endsWith(".instructions.md") && readFrontMatter(text)?.["excludeAgent"] === "code-review"
  );
}

/**
 * The globs a rule file's front matter limits it to, under any of `GLOB_KEYS`; with more than one
 * key, all their globs. In `paths`, a glob with no slash matches at any depth. Undefined when the file applies everywhere: it has no front matter or no globs, it
 * says `alwaysApply: true`, or any of it can't be read or used. So a mistake sends the file to
 * more batches, never to fewer. A file with only a `description` applies everywhere too: its
 * editor lets the model decide from the description, and there's no such step here. So does a
 * rule file of one package: its globs may be relative to that package.
 */
export function frontMatterGlobs(path: string, text: string): string[] | undefined {
  if (NESTED_DOT_FOLDER.test(path)) return undefined;
  const data = readFrontMatter(text);
  if (data === undefined) return undefined;
  const { alwaysApply = false } = data;
  if (alwaysApply !== false) return undefined;
  const globs: string[] = [];
  for (const key of GLOB_KEYS.filter((name) => Object.hasOwn(data, name))) {
    const value = data[key];
    for (const entry of Array.isArray(value) ? (value as unknown[]) : [value]) {
      const split = typeof entry === "string" ? splitGlobs(entry) : undefined;
      if (split === undefined || !split.every(isUsableGlob)) return undefined;
      const anyDepth = (glob: string) => key === "paths" && !/^!|\//.test(glob);
      globs.push(...split.map((glob) => (anyDepth(glob) ? `**/${glob}` : glob)));
    }
  }
  return globs.length === 0 || globs.length > MAX_GLOBS ? undefined : globs;
}

/** The longest one file's globs may take to match, in milliseconds. */
const MATCH_TIMEOUT_MS = 250;

/** Globs that ran out of time once, so they don't take it again for every batch. */
const tooSlow = new WeakSet<readonly string[]>();

/**
 * Whether any path matches any of the globs, read as the config's globs are. The globs are the
 * repository's, and a few `*`s can take the matcher hours on a long name, so it runs under a
 * time limit. Past it they count as matching.
 */
export function matchesAnyGlob(globs: readonly string[], paths: readonly string[]): boolean {
  if (paths.length === 0) return false;
  if (tooSlow.has(globs)) return true;
  try {
    const run = () => {
      const match = globMatcher(globs);
      return paths.some((path) => match(path) !== undefined);
    };
    // Not a sandbox: `runInNewContext` is what can stop a regular expression that is running.
    return runInNewContext("run()", { run }, { timeout: MATCH_TIMEOUT_MS }) === true;
  } catch {
    tooSlow.add(globs);
    return true;
  }
}
