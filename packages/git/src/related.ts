/**
 * Related code for incremental reviews (NIC-1657): functions in the PR's files that the lines a
 * push changed call, or that call the functions it changed. A fixed text heuristic over the
 * files' head text, the same for every language: a function is a line that names one (after
 * `function`, `def`, `func`, `fn` or `fun`, as `name = (…) =>`, or as a signature `name(…)`)
 * and opens an indented block; it ends where the indentation returns. Names are matched as
 * whole words. It is not a parser or a call graph: it finds only what those patterns show.
 */

/** One file's head text and the head lines the push changed in it. */
export interface RelatedSource {
  path: string;
  /** The file at head, one entry per line. */
  lines: readonly string[];
  /** 1-based head lines the push changed. */
  changed: readonly number[];
  /**
   * Where the push deleted lines: the 1-based head lines just before and just after each run of
   * them, either missing at the file's start or end. The function holding both changed (with one
   * side, the function whose body holds it, not its first or last line). Their words aren't calls.
   */
  deleted?: readonly { before?: number; after?: number }[];
}

/** A function to re-read: `called` by changed code, or a `caller` of a changed function. */
export interface RelatedFunction {
  path: string;
  name: string;
  /** 1-based head lines, inclusive. */
  start: number;
  end: number;
  reason: "called" | "caller";
}

/** Most related code one run adds: functions, and their lines in all. */
export const RELATED_CODE_LIMITS = { functions: 20, lines: 400 } as const;

type Definition = Omit<RelatedFunction, "reason">;

/** Words that open a block with `(…)` but aren't function names. */
const BLOCK_KEYWORDS = new Set(
  "if elif for foreach while switch try catch except with using lock synchronized when match unless until".split(
    " ",
  ),
);
/**
 * Words that open a block but aren't functions, or come before a call. `class` and `record` can
 * have constructor parameters (Kotlin, Java, C#): as functions, they'd hold every change in them.
 */
const KEYWORDS = new Set(
  "class record if else elif for foreach while do switch case catch except try finally with using lock return await yield new throw typeof sizeof delete when match synchronized unless until select defer go".split(
    " ",
  ),
);
const NAME = "[A-Za-z_$][\\w$]*";
const KEYWORD_FORM = new RegExp(
  `\\b(?:function\\*?|def|func|fn|fun)\\s+(?:\\([^)]*\\)\\s*)?(${NAME})`,
);
const ASSIGNED_FORM = new RegExp(
  `^\\s*(?:export\\s+)?(?:(?:const|let|var|static|readonly|private|public|protected)\\s+)*(${NAME})\\s*(?::[^=]*)?=\\s*(?:async\\s+)?(?:function\\b|\\(|${NAME}\\s*=>)`,
);
// Modifiers and a return type may come first. A string first argument is a call, not a signature.
const SIGNATURE_FORM = new RegExp(
  `^\\s*((?:[\\w$<>\\[\\],.?*&]+\\s+)*)(${NAME})\\s*(?:<[^>]*>)?\\s*\\((?!\\s*["'\`])`,
);
/** Shorter names match too much by accident. */
const MIN_NAME = 3;
/**
 * Longer lines (minified or generated code) are never a function's start or a source of names:
 * the patterns above can take quadratic time, or overflow the stack, on a very long line.
 */
export const RELATED_MAX_LINE = 2000;
const tooLong = (line: string) => line.length > RELATED_MAX_LINE;

const indentOf = (line: string) => /^\s*/.exec(line)?.[0].length ?? 0;
const blank = (line: string | undefined) => line === undefined || line.trim() === "";

/** The next non-blank line from `index` (0-based), or the end. */
function nextLine(lines: readonly string[], index: number): number {
  let next = index;
  while (next < lines.length && blank(lines[next])) next++;
  return next;
}

/** A signature `name(…)` names a function only when a brace block follows its `)`. */
function signatureName(lines: readonly string[], index: number): string | undefined {
  const line = lines[index] ?? "";
  const match = SIGNATURE_FORM.exec(line);
  if (match === null) return undefined;
  const modifiers = (match[1] ?? "").trim().split(/\s+/);
  if (modifiers.some((word) => KEYWORDS.has(word)) || BLOCK_KEYWORDS.has(match[2] ?? "")) {
    return undefined;
  }
  const text = line.trim();
  const opens =
    /\).*\{$/.test(text) ||
    (text.endsWith(")") && (lines[nextLine(lines, index + 1)] ?? "").trim() === "{") ||
    (text.endsWith("(") && signatureCloses(lines, index + 1));
  return opens ? match[2] : undefined;
}

/** Most lines a multi-line signature's parameters take. */
const SIGNATURE_LINES = 10;

/**
 * Whether a multi-line `name(` is a signature: a line such as `): Type {` ends it before any
 * line ends with `;`. A line with `=>` is a callback argument, so the `(` was a call.
 */
function signatureCloses(lines: readonly string[], from: number): boolean {
  for (const line of lines.slice(from, from + SIGNATURE_LINES)) {
    const text = line.trim();
    if (tooLong(text) || text.endsWith(";") || text.includes("=>")) return false;
    if (/\).*\{$/.test(text)) return true;
  }
  return false;
}

/** The function a line (0-based) names and opens, as `functionsIn` finds it. */
export function functionNameAt(lines: readonly string[], index: number): string | undefined {
  const line = lines[index] ?? "";
  if (tooLong(line)) return undefined;
  const assigned = ASSIGNED_FORM.exec(line)?.[1];
  // A callback such as `describe("…", () => {` opens a block but defines nothing.
  if (assigned === undefined && line.includes("=>")) return undefined;
  const name = KEYWORD_FORM.exec(line)?.[1] ?? assigned ?? signatureName(lines, index);
  // Only a bare signature is checked against keywords (above): `fn new` is a function.
  if (name === undefined || name.length < MIN_NAME) return undefined;
  return name;
}

/**
 * The last line of a block opened at `index` (0-based): the line before the next one indented
 * no deeper, or that line when it closes the block (`}`, `)`, `end`). A closing line that opens
 * again (`): Type {`, `):`) continues a multi-line signature, and a `{` alone on the next line
 * opens the block.
 */
function blockEnd(lines: readonly string[], index: number): number | undefined {
  const indent = indentOf(lines[index] ?? "");
  let first = nextLine(lines, index + 1);
  const brace = lines[first] ?? "";
  if (brace.trim() === "{" && indentOf(brace) === indent) first = nextLine(lines, first + 1);
  if (first >= lines.length || indentOf(lines[first] ?? "") <= indent) return undefined;
  for (let i = first + 1; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (blank(line) || indentOf(line) > indent) continue;
    const text = line.trim();
    if (/^[)\]}]/.test(text) && /[{([:]$/.test(text)) continue;
    return /^([)\]}]|end\b)/.test(text) ? i : lastText(lines, i - 1);
  }
  return lastText(lines, lines.length - 1);
}

/** The last non-blank line at or before `index`. */
function lastText(lines: readonly string[], index: number): number {
  let last = index;
  while (last > 0 && blank(lines[last])) last--;
  return last;
}

/** The functions the heuristic finds in one file. */
export function functionsIn(
  lines: readonly string[],
): { name: string; start: number; end: number }[] {
  const found: { name: string; start: number; end: number }[] = [];
  lines.forEach((line, index) => {
    const name = functionNameAt(lines, index);
    if (name === undefined) return;
    const end = blockEnd(lines, index);
    if (end !== undefined) found.push({ name, start: index + 1, end: end + 1 });
  });
  return found;
}

const words = (text: string) =>
  new Set(tooLong(text) ? [] : (text.match(/[A-Za-z_$][\w$]*/g) ?? []));

/**
 * Functions in `sources` that the changed lines call (their names are words on a changed line),
 * then functions whose bodies name a changed function, in that order and then source order.
 * A function that holds a changed line is the change itself, so it's never related. Within the
 * limits: a function that would go past the line limit is passed over for smaller ones, and one
 * inside a function already taken adds nothing.
 */
export function relatedFunctions(
  sources: readonly RelatedSource[],
  limits: { functions: number; lines: number } = RELATED_CODE_LIMITS,
): RelatedFunction[] {
  const definitions: Definition[] = [];
  const changedNames = new Set<string>();
  const changedWords = new Set<string>();
  const holdsChange = new Set<Definition>();
  for (const source of sources) {
    const defs = functionsIn(source.lines).map((def) => ({ ...def, path: source.path }));
    definitions.push(...defs);
    const spots = [
      ...source.changed.map((line) => ({ lines: [line], body: false })),
      ...(source.deleted ?? []).map(({ before, after }) => {
        const lines = [before, after].filter((line) => line !== undefined);
        // One side only (the file's start or end): inside the body, not on its first or last line.
        return { lines, body: lines.length === 1 };
      }),
    ].filter((spot) => spot.lines.length > 0);
    for (const spot of spots) {
      const holders = defs.filter((def) =>
        spot.lines.every((line) =>
          spot.body ? def.start < line && line < def.end : def.start <= line && line <= def.end,
        ),
      );
      // Every function holding the line changed: the innermost may be a call that takes a
      // closure (Kotlin's `withContext(…) {`), read as a function (NIC-1670).
      for (const def of holders) {
        holdsChange.add(def);
        changedNames.add(def.name);
      }
    }
    for (const line of source.changed) {
      for (const word of words(source.lines[line - 1] ?? "")) changedWords.add(word);
    }
  }
  const linesOf = new Map(sources.map((source) => [source.path, source.lines]));
  const candidates = definitions.filter((def) => !holdsChange.has(def));
  const namesChanged = (def: Definition) =>
    (linesOf.get(def.path) ?? [])
      .slice(def.start, def.end)
      .some((line) => [...words(line)].some((word) => changedNames.has(word)));
  const called = candidates.filter((def) => changedWords.has(def.name));
  const callers = candidates.filter((def) => !called.includes(def) && namesChanged(def));
  const taken: RelatedFunction[] = [];
  let budget = limits.lines;
  for (const [reason, defs] of [
    ["called", called],
    ["caller", callers],
  ] as const) {
    for (const def of defs) {
      if (taken.length >= limits.functions) return taken;
      const size = def.end - def.start + 1;
      if (size > budget) continue;
      const overlaps = taken.some(
        (other) => other.path === def.path && other.start <= def.end && def.start <= other.end,
      );
      if (overlaps) continue;
      taken.push({ path: def.path, name: def.name, start: def.start, end: def.end, reason });
      budget -= size;
    }
  }
  return taken;
}
