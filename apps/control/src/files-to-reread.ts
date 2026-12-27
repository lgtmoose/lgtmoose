import { posix } from "node:path";
import { functionNameAt, importLines, languageOf, RELATED_MAX_LINE } from "@lgtmoose/git";
import { globMatcher, TEST_GLOBS } from "@lgtmoose/planner";
import { isProse } from "./recheck.js";

/**
 * Which files of a large pull request need another look after its last full review (NIC-2610),
 * instead of a new full review: those a later change could affect that weren't read since that
 * change. Plain code decides, by text patterns. It isn't a parser or a call graph:
 *
 * - a changed line stands for the names declared around it (functions, types, classes, top-level
 *   constants, members, a style rule's classes, an SQL view), read on both sides of the change,
 *   so a removed or renamed export still finds its users;
 * - a file that uses one of those names, as a whole word in any case or naming style, is due;
 * - a line with no such name (a top-level statement, a type's member that isn't read or is
 *   short) also stands for its module, as do every line of a file that isn't code this knows, and
 *   a default export: a file that names the module is due. For all but the last, one must;
 * - so are a changed file's test, and a file with an earlier finding (`RereadFinding`).
 *
 * What can't be compared or traced asks for a full review, never for nothing. Nothing may be due
 * though a file is affected by:
 *
 * - a text value changed inside a function: a route, event name, config key, SQL column or enum
 *   value that another file repeats;
 * - a name that isn't in the changed lines' declarations: a value passed on by a third file, a
 *   key of a returned object, a property set on another object, an alias, a name built at run time;
 * - a Markdown file that code loads, such as a prompt;
 * - an unnamed change in a test helper;
 * - a JSON file with over 1,000 changed lines that no changed file names;
 * - a change of a file's mode only;
 * - anything outside the pull request;
 * - text that looks like a comment (a `# Heading` in a Python string or YAML block, `//` in a
 *   template string), and a comment that is an instruction;
 * - a file under a folder named as for tests that isn't one (`spec/openapi.yaml`);
 * - a removed import that had an effect, in Python or Go.
 *
 * Another file may be due instead of the affected one when that one:
 *
 * - comes through an index, and the changed module's name is also another's or a common word, or
 *   the index passes it on other than with `export … from`;
 * - uses a member with a name under 4 letters and doesn't name its type.
 *
 * It was measured on TypeScript; other languages have only the tests.
 *
 * Pure: the caller reads the records, diffs and texts. It must see to it that:
 *
 * - `readAt` is only for a whole file read by a review that finished;
 * - `files` is complete, has each file once, and has real line counts;
 * - the texts in `files` and `movedSince` are from the same head;
 * - `movedSince` covers skipped files, deletions, both paths of a rename, mode changes and
 *   binaries, with line numbers of the exact texts, and leaves out a commit that can't be compared;
 * - `findings` has every closed blocking or should-fix finding;
 * - a text that can't be read, another base, changed rules or configuration, an incomplete last
 *   full review, or any error means a full review;
 * - the result is used only for the exact head it was worked out on;
 * - paths and names are escaped where they're shown, and reasons say "names", not "imports",
 *   outside JavaScript and TypeScript;
 * - there is time for it: an input within the limits can take several seconds.
 */

/** When a full review is asked for instead. All of them in one place, to tune together. */
export const REREAD_LIMITS = {
  /** Most lines changed since the full review, as a share of the pull request's changed lines. */
  changedShare: 0.25,
  /** The same, in lines. */
  changedLines: 3_000,
  /** Most files, and most of their changed lines, read again, as a share of the pull request's. */
  rereadShare: 0.5,
  /** Most files the pull request changes. */
  files: 1_000,
  /** Most text searched, in characters, over all files and versions. */
  characters: 20_000_000,
  /** Most names followed from the changes since one commit. */
  names: 5_000,
} as const;

/** Shorter names match too much by accident: a line that only has such a name stands for its module. */
const MIN_NAME = 4;
/** Longer ones aren't names people write. */
const MAX_NAME = 100;
/**
 * A JSON file with more changed lines than this is generated data (a snapshot, say): it names
 * everything, so it's due only when a changed file names the file itself.
 */
const MAX_JSON_LINES = 1_000;

/** A file of the pull request at head, of those a full review would read. */
export interface PullFile {
  path: string;
  /** The lines the pull request changes in it. */
  changedLines: number;
  /** Its text at head, or why there is none. Any other value counts as unreadable. */
  text: string | { missing: "deleted" | "binary" | "unreadable" };
  /** The commit it was last read at. Undefined when no review read it. */
  readAt: string | undefined;
}

/** A file whose change in the pull request isn't what it was at an earlier commit. */
export interface MovedFile {
  /** At head, or its last name when it's gone. */
  path: string;
  /** Its path at the earlier commit, when it had another. */
  oldPath?: string;
  /** Its text at the earlier commit. Undefined when it wasn't there. */
  before: string | undefined;
  /** Its text at head. Undefined when it's gone. */
  after: string | undefined;
  /** Lines of `before` that are gone or changed, 1-based. */
  removed: readonly number[];
  /** Lines of `after` that are new or changed, 1-based. */
  added: readonly number[];
  /** It has no text to compare (binary, or a submodule). */
  binary?: true;
}

/** An earlier finding whose file is read again once anything moved since its last read. */
export interface RereadFinding {
  /** The file it's in at head. Undefined when that isn't known. */
  path: string | undefined;
  /**
   * `closed`: a blocking or should-fix finding that stopped counting since the full review
   * without a person settling it. `protected`: one in a protected category, whatever its status.
   */
  why: "closed" | "protected";
}

export interface RereadInput {
  files: readonly PullFile[];
  /** The commit of the last complete full review. */
  fullReviewAt: string;
  /**
   * For `fullReviewAt` and every commit a file was last read at: the files whose change moved
   * between it and head, but for lockfiles and generated ones. A file the configuration skips is
   * in it: its change can affect others. A commit that can't be compared is left out.
   */
  movedSince: ReadonlyMap<string, readonly MovedFile[]>;
  findings: readonly RereadFinding[];
}

/** Why a file is due. Paths and names are the author's text: escape them where they're shown. */
export type RereadReason =
  | { kind: "unread" }
  | { kind: "changed" }
  | { kind: "uses"; name: string; changedIn: string }
  | { kind: "module"; changedIn: string }
  | { kind: "test"; changedIn: string }
  | { kind: "finding"; why: RereadFinding["why"] };

export type FilesToReread =
  | { kind: "full_review"; reason: string }
  /** The files to read before the pull request can be approved; none when nothing is due. */
  | { kind: "files"; due: { path: string; because: RereadReason }[] };

const isTest = globMatcher(TEST_GLOBS);
const inTests = (path: string) => isTest(path) !== undefined;

/** One form for `total_cents`, `totalCents` and `total-cents`. */
const fold = (name: string) => name.replace(/[-_$]/g, "").toLowerCase();

/** How a module's name is told from a name in code, in one set of wanted names. */
const asModule = (name: string) => `/${fold(name)}`;

/** Files whose imports and paths are quoted, so a bare word there names no module. */
const quotesModules = (path: string) => /\.(?:[cm]?[jt]sx?|vue|svelte)$/i.test(path);

/** The longest file name looked for before a closing quote. */
const MAX_SEGMENT = 100;

/**
 * Which of the `wanted` names a file uses: as a word, whole (`total-cents`) or a part of one. A
 * module (`asModule`) as any word too, except in JavaScript and TypeScript: there only as the end
 * of a quoted path (`"./limits.js"`, `"@acme/limits"`, and `"."` for its own folder's index).
 * With `onlyPaths` that must look like a path, by a `/` before it or an extension.
 */
function wordsOf(
  path: string,
  text: string,
  wanted: ReadonlySet<string>,
  onlyPaths = false,
): Set<string> {
  const words = new Set<string>();
  const quoted = quotesModules(path);
  const note = (name: string) => {
    if (wanted.has(name)) words.add(name);
  };
  const noteWord = (word: string) => {
    note(fold(word));
    if (!quoted) note(asModule(word));
  };
  // In prose, only code spans: its other words are plain English.
  const searched = isProse(path) ? (text.match(/`[^`\n]+`/g) ?? []).join(" ") : text;
  for (const [word] of searched.matchAll(/[\w$]+(?:-+[\w$]+)*/g)) {
    noteWord(word);
    if (word.includes("-")) word.split("-").forEach(noteWord);
  }
  if (!quoted) return words;
  for (const { index } of text.matchAll(/["'`]/g)) {
    const before = text.slice(Math.max(0, index - MAX_SEGMENT), index);
    const segment = before.slice(before.search(/[^\s"'`/]*$/));
    if (segment === "." || segment === "..") {
      note(asModule(posix.basename(posix.join(posix.dirname(path), segment))));
    } else if (!onlyPaths || segment.includes(".") || before.at(-1 - segment.length) === "/") {
      note(asModule(segment.split(".")[0] ?? ""));
    }
  }
  return words;
}

/**
 * What other files may call a module, as `asModule` has it: its file name without extensions, and
 * for an index the folder it stands for (`packages/git` for `packages/git/src/index.ts`).
 */
function moduleNames(path: string): string[] {
  const stem = posix.basename(path).replace(/(?<=.)\..*$/, "");
  const folder = posix.basename(posix.dirname(path));
  // `__init__` and `mod` are words in most files of their languages.
  if (/^(?:mod|__init__)$/.test(stem)) return [asModule(folder)];
  const names = [stem];
  if (/^(?:index|main|lib)$/.test(stem)) {
    const folders = posix.dirname(path).split("/");
    names.push(folders.findLast((folder) => !/^(?:src|lib|dist|\.)$/.test(folder)) ?? stem);
  }
  if (isGo(path)) names.push(packageOf(path));
  return names.map(asModule);
}

/** A Python package's own file: what it imports, others import from it. */
const isPackage = (path: string) => posix.basename(path) === "__init__.py";
const isGo = (path: string) => languageOf(path) === "go";
/** A Go file's package, as its importers and its other files name it. */
const packageOf = (path: string) => posix.basename(posix.dirname(path));

/** A file's name without what marks a test, so a file and its test have the same. */
const testedName = (path: string) =>
  fold(
    posix
      .basename(path)
      .replace(/(?<=.)\..*$/, "")
      .replace(/^test_|_(?:test|spec)$|Tests?$/, ""),
  );

const MODIFIERS =
  "(?:(?:export|default|declare|abstract|async|public|private|protected|internal|static|final|sealed|data|open|partial|readonly|const|unsafe|pub(?:\\([\\w:]+\\))?)\\s+)*";
const TYPE_FORM = new RegExp(
  `^\\s*${MODIFIERS}(?:class|interface|type|enum|struct|trait|record|object|namespace|module|mod|protocol|extension|union|impl)\\s+([A-Za-z_$][\\w$]*)`,
);
const VARIABLE_FORM = new RegExp(
  `^${MODIFIERS}(?:const|let|var|val|static)\\s+(?:mut\\s+)?(?:([A-Za-z_$][\\w$]*)|([[{][^=]*))`,
);
/** Words before a `:` or `=` that make the line a statement, not a member. */
const STATEMENT = new Set(
  "return case default const let var val if else for while switch match when await yield throw new import from".split(
    " ",
  ),
);
/** Every class has one, so it finds nothing. */
const EVERYWHERE = new Set(["constructor", "init"]);
/** Words of a language, never a name to follow: nearly every file has them. */
const KEYWORDS = new Set(
  "as async await case class const crate default else enum export extends false from function implements import interface internal namespace null package private protected public pub readonly require return self static struct super switch this true type typeof undefined use using void while with yield".split(
    " ",
  ),
);
const wordsIn = (text: string) => text.match(/[\w$]+(?:-[\w$]+)*/g) ?? [];
const followable = (name: string) => {
  const folded = fold(name);
  return (
    name.length <= MAX_NAME &&
    folded.length >= MIN_NAME &&
    !EVERYWHERE.has(folded) &&
    !KEYWORDS.has(name.toLowerCase())
  );
};
/** Whether names stand for a line: there are some, and none is lost for being short or common. */
const allFollowable = (names: readonly string[]) => names.length > 0 && names.every(followable);

/** A type whose line holds members too: `type Line = { tax: number }`, `record Line(int tax)`. */
const typeHoldsMembers = (line: string) => /\w/.test(line.slice(line.search(/[={(]|$/)));
const STYLES = /\.(?:css|scss|sass|less)$/i;
/** The names a style sheet gives others: classes, ids, custom properties and the like. */
const styleNames = (line: string) =>
  [...line.matchAll(/(?:[.#$]|--|@(?:keyframes|mixin)\s+)([\w-]+)/g)].map(
    (match) => match[1] ?? "",
  );
/** What an SQL statement creates. Its name stands for all lines up to the next one. */
const SQL_FORM =
  /^\s*create\s(?:[\w\s]*\s)?(?:view|function|procedure|table)\s+(?:if\s+not\s+exists\s+)?(?:["`[]?\w+["`\]]?\.)?["`[]?(\w+)/i;

/** What a line declares outside a function, besides a function's own name. */
interface Declared {
  names: readonly string[];
  /** A type: a line in it stands for the member it declares, not for the type alone. */
  type?: true;
  /**
   * A member (`totalCents?: number`, `"max": 3`, `static final int MAX = 5`). Its name stands for
   * the line only in a type: elsewhere, text in a template string can look like one.
   */
  member?: true;
}

function declaredOn(path: string, line: string, indent: number): Declared {
  const type = TYPE_FORM.exec(line)?.[1];
  if (type !== undefined) return { names: [type], type: true };
  if (indent === 0) {
    const variable = VARIABLE_FORM.exec(line);
    if (variable?.[1] !== undefined) return { names: [variable[1]] };
    if (variable?.[2] !== undefined) {
      return { names: variable[2].match(/[A-Za-z_$][\w$]*/g) ?? [] };
    }
    // `MAX = 5` or `MAX: int = 5`, where that declares it.
    const assigned = /^([A-Za-z_]\w*)\s*(?::[^=]*)?=(?!=)/.exec(line)?.[1];
    if (assigned !== undefined && !quotesModules(path)) return { names: [assigned] };
  }
  const end = line.search(/[=:({;,]/);
  if (end === -1 || !/[=:]/.test(line.charAt(end)) || /^(?:=>|==|::)/.test(line.slice(end))) {
    return { names: [] };
  }
  const words = line.slice(0, end).match(/[\w$]+(?:-[\w$]+)*/g) ?? [];
  const last = words.at(-1);
  if (last === undefined || words.some((word) => STATEMENT.has(word))) return { names: [] };
  return { names: [last], member: true };
}

/**
 * Members of a type in forms `declaredOn` doesn't read: `load(): Row`, `Total int64`, `int total;`,
 * `{ ok: true; total: number }`. The word before the first mark, or the line's first word, and
 * each word before a `:` or `(` that starts a member.
 */
const likelyMembers = (line: string): string[] => {
  const mark = line.search(/[(:;{=<,]/);
  const first = (mark === -1 ? undefined : wordsIn(line.slice(0, mark)).at(-1)) ?? wordsIn(line)[0];
  const others = line.matchAll(/[{;]\s*(?:readonly\s+)?([\w$]+)\??\s*[:(]/g);
  return [first ?? "", ...[...others].map((match) => match[1] ?? "")];
};

/** Lines that hold only a comment, by index. Lines of a block comment count from its start. */
function commentLines(path: string, lines: readonly string[]): Set<number> {
  const hash = /\.(?:py|pyi|rb|sh|ya?ml|toml)$/i.test(path);
  // In other files, `/*` may be a path.
  const slash =
    !hash &&
    (languageOf(path) !== undefined || /\.(?:css|scss|less|sql|vue|svelte|php|swift)$/i.test(path));
  const comments = new Set<number>();
  let open = false;
  lines.forEach((line, index) => {
    const text = line.trimStart();
    if (open || (slash && text.startsWith("/*"))) {
      const close = line.indexOf("*/", open ? 0 : line.length - text.length + 2);
      open = close === -1;
      // Code after the comment's end is code.
      if (open || line.slice(close + 2).trim() === "") comments.add(index);
    } else if ((slash && text.startsWith("//")) || (hash && text.startsWith("#"))) {
      comments.add(index);
    }
  });
  return comments;
}

/** A line that opened a block, or may have, with the names it declares. */
interface Opener {
  indent: number;
  names: readonly string[];
  /** In a function's body, where members and variables are its own. */
  inFunction: boolean;
  /** In a type, where each line outside a function is a member. */
  inType: boolean;
  /** Its names, or those around it, stand for a line in it that declares nothing. */
  stands: boolean;
  parent: Opener | undefined;
  /** Set once a changed line in it added its names. */
  followed?: true;
}

/** What one version of a changed file changed. */
interface Changed {
  names: Set<string>;
  /** A changed line has no name to follow. */
  unnamed: boolean;
  /** The words of its changed import lines. */
  imported: Set<string>;
}

/** Whether what a line declares, with what's around it, has a name that finds the line's users. */
function standsFor(declared: Declared, line: string, around: Opener | undefined): boolean {
  const outer = around?.stands === true;
  const { names, type, member } = declared;
  if (around?.inFunction === true) return outer && (!member || allFollowable(names));
  if (type) return allFollowable(names) && !typeHoldsMembers(line);
  if (names.length === 0 || (member && around?.inType !== true)) return outer;
  return allFollowable(names);
}

/** The names the changed lines of a text (1-based) stand for. One pass over its lines. */
function changedNames(path: string, text: string, changed: readonly number[]): Changed {
  const found: Changed = { names: new Set(), unnamed: false, imported: new Set() };
  if (changed.length === 0) return found;
  const wanted = new Set(changed);
  const lines = text.split("\n");
  // Only its module is sure to find who uses a file in another language, or no language.
  const code = languageOf(path) !== undefined;
  const styles = STYLES.test(path);
  const comments = commentLines(path, lines);
  const imports = importLines(path, text);
  let reexport = false;
  const add = (names: readonly string[]) => {
    for (const name of names) if (followable(name)) found.names.add(fold(name));
  };
  let top: Opener | undefined;
  let created: string[] = [];
  /** The last function or type at the start of a line. Its body may seem to end early. */
  let lastOuter: string[] = [];
  let selectors: string[] = [];
  for (const [index, line] of lines.entries()) {
    if (line.trim() === "" || comments.has(index)) continue;
    const isChanged = wanted.has(index + 1);
    if (isChanged && !code) found.unnamed = true;
    if (line.length > RELATED_MAX_LINE) {
      // Too long to read by pattern, as for related code.
      if (isChanged) found.unnamed = true;
      continue;
    }
    if (imports.has(index + 1)) {
      if (isPackage(path) || /^\s*(?:export|pub)\b/.test(line)) reexport = true;
      else if (/^\s*(?:import|from|use|using|const|let|var)\b/.test(line)) reexport = false;
      if (!isChanged) continue;
      if (reexport) {
        // What it exports again is what others use. `export *` names nothing.
        const named = isPackage(path)
          ? line.replace(/^\s*from\s.*?\bimport\b/, "")
          : (line.split(/\bfrom\b/)[0] ?? "");
        const names = wordsIn(named).filter((word) => !KEYWORDS.has(word));
        add(names);
        const onlyOpens = /[{(]\s*$/.test(line);
        if (/\w/.test(line) && !onlyOpens && !allFollowable(names)) found.unnamed = true;
      } else {
        for (const word of wordsIn(line)) found.imported.add(word);
        // Imported for what it does.
        if (/^\s*import\s*["']/.test(line)) found.unnamed = true;
      }
      continue;
    }
    const indent = line.length - line.trimStart().length;
    // A line that closes a block, or a `{` of its own, still belongs to the line that opened it.
    const closes = /^\s*(?:[)\]}]|end\b|\{\s*$)/.test(line);
    while (top !== undefined && (top.indent > indent || (top.indent === indent && !closes))) {
      top = top.parent;
    }
    const inFunction = top?.inFunction === true;
    // `expect(run()).toEqual({` reads as a signature, but calls.
    const own = /\)\s*\./.test(line) ? undefined : functionNameAt(lines, index);
    let declared: Declared = { names: [] };
    if (styles) {
      const names = styleNames(line);
      if (isChanged) add(names);
      const listed = line.trimEnd().endsWith(",");
      if (listed) selectors.push(...names);
      else declared = { names: [...selectors, ...names] };
      if (!listed) selectors = [];
    } else if (own !== undefined) declared = { names: [own] };
    else if (!inFunction && !closes) declared = declaredOn(path, line, indent);
    else if (inFunction) {
      const set = /^\s*(?:this|self)\.(\w+)\s*(?::[^=]*)?=(?!=)/.exec(line)?.[1];
      if (set !== undefined) declared = { names: [set], member: true };
    }
    if (indent === 0 && (own !== undefined || declared.type === true)) {
      lastOuter = [...declared.names];
    }
    if (/\.sql$/i.test(path)) {
      const name = SQL_FORM.exec(line)?.[1];
      if (name !== undefined) created = [name];
    }
    const inType = !inFunction && (declared.type === true || top?.inType === true);
    if (isChanged && /\w/.test(line)) {
      if (!standsFor(declared, line, top)) {
        found.unnamed = true;
        add(lastOuter);
        if (inType) add(likelyMembers(line));
      }
      add(declared.names);
      if (!code) add(styles ? [] : [...created, ...wordsIn(line)]);
      // Up to a block an earlier changed line counted already, so deep nesting costs no more.
      for (let at = top; at !== undefined && at.followed !== true; at = at.parent) {
        add(at.names);
        at.followed = true;
      }
    }
    if (!closes) {
      const body = inFunction || own !== undefined || /=>|\bfunction\b/.test(line);
      // `load(` alone, with its parameters on the next lines.
      const names = inType && declared.names.length === 0 ? likelyMembers(line) : declared.names;
      top = {
        indent,
        names,
        inFunction: body,
        inType: declared.type === true || top?.inType === true,
        stands: declared.type !== true && standsFor(declared, line, top),
        parent: top,
      };
    }
  }
  return found;
}

/** What the changes since one commit could affect. */
interface Effects {
  /** Each folded name, with the first changed file it's in. */
  names: Map<string, string>;
  /** The same for names changed in tests: only another test uses one. */
  testNames: Map<string, string>;
  /** Module names whose users are due, with the changed file. */
  modules: Map<string, string>;
  /** The `testedName` of each changed file that isn't a test, with that file. */
  sources: Map<string, string>;
  /** Files with an unnamed change, and the module names of which some file must have one. */
  mustFind: { path: string; modules: readonly string[] }[];
  moved: Set<string>;
  /** The names of generated JSON files (`MAX_JSON_LINES`) a changed file has, with that file. */
  jsonNamedIn: Map<string, string>;
}

const setFirst = (map: Map<string, string>, key: string, value: string) => {
  if (!map.has(key)) map.set(key, value);
};

const hasDefault = (text: string) =>
  /^[ \t]*export\s+default\b|\bas\s+default\b|\bmodule\.exports\s*=/m.test(text);

/** Whether a name may now be imported from elsewhere: each side's imports have a word of their own. */
function switchesImport(sides: readonly Changed[]): boolean {
  const [before, after] = sides;
  if (before === undefined || after === undefined) return false;
  const lacks = (one: Changed, other: Changed) =>
    [...one.imported].some((word) => !other.imported.has(word));
  return lacks(before, after) && lacks(after, before);
}

/** Whether a moved file's texts and changed lines can belong together. */
function isConsistent({ before, after, removed, added, binary }: MovedFile): boolean {
  if (binary === true) return true;
  if (before === undefined && after === undefined) return false;
  if ((before ?? "") !== (after ?? "") && removed.length + added.length === 0) {
    return false;
  }
  return [[before, removed] as const, [after, added] as const].every(([text, numbers]) => {
    const last = text === undefined ? 0 : text.split("\n").length;
    return numbers.every((line) => line >= 1 && line <= last);
  });
}

function effectsOf(moved: readonly MovedFile[], jsonNames: ReadonlySet<string>): Effects {
  const effects: Effects = {
    names: new Map(),
    testNames: new Map(),
    modules: new Map(),
    sources: new Map(),
    mustFind: [],
    moved: new Set(moved.map((file) => file.path)),
    jsonNamedIn: new Map(),
  };
  for (const file of moved) {
    const { path, oldPath = path, before, after } = file;
    for (const text of [before, after]) {
      for (const name of wordsOf(path, text ?? "", jsonNames))
        setFirst(effects.jsonNamedIn, name, path);
    }
    const modules = [...new Set([...moduleNames(path), ...moduleNames(oldPath)])];
    const followModule = () => {
      for (const name of modules) setFirst(effects.modules, name, path);
    };
    const test = inTests(path);
    // Prose affects no other file.
    if (isProse(path)) continue;
    if (!test) setFirst(effects.sources, testedName(path), path);
    if (file.binary === true) {
      followModule();
      effects.mustFind.push({ path, modules });
      continue;
    }
    const sides = [
      ...(before === undefined ? [] : [changedNames(oldPath, before, file.removed)]),
      ...(after === undefined ? [] : [changedNames(path, after, file.added)]),
    ];
    for (const side of sides) {
      for (const name of side.names) setFirst(test ? effects.testNames : effects.names, name, path);
    }
    const unnamed = sides.some((side) => side.unnamed) || switchesImport(sides);
    // Whoever imports a file that moved, went, has a changed line without a name, or has a
    // default export: that one can have any name where it's imported.
    const byDefault = quotesModules(path) && [before, after].some((text) => hasDefault(text ?? ""));
    if (((unnamed || byDefault) && !test) || oldPath !== path || after === undefined) {
      followModule();
    }
    // No review read a user of a file that wasn't there, and nothing uses a test.
    if (test || before === undefined || !unnamed) continue;
    // A Go file's own name is in no import: a word like `setup` elsewhere shows nothing.
    const mustHave = isGo(path) ? [oldPath, path].map((one) => asModule(packageOf(one))) : modules;
    effects.mustFind.push({ path, modules: mustHave });
  }
  return effects;
}

/** The first of `names` in `words`, looking through the smaller of the two. */
function firstUsed(
  names: ReadonlyMap<string, string>,
  words: ReadonlySet<string>,
): [string, string] | undefined {
  if (names.size <= words.size) {
    for (const [name, path] of names) if (words.has(name)) return [name, path];
    return undefined;
  }
  for (const word of words) {
    const path = names.get(word);
    if (path !== undefined) return [word, path];
  }
  return undefined;
}

/** Whether a file is due for the changes since it was last read, and why. */
function dueFor(
  file: PullFile,
  words: ReadonlySet<string>,
  effects: Effects,
): RereadReason | undefined {
  if (effects.moved.has(file.path)) return { kind: "changed" };
  const test = inTests(file.path);
  const source = test ? effects.sources.get(testedName(file.path)) : undefined;
  if (source !== undefined) return { kind: "test", changedIn: source };
  if (isJsonData(file)) {
    const named = moduleNames(file.path).flatMap((name) => effects.jsonNamedIn.get(name) ?? [])[0];
    return named === undefined ? undefined : { kind: "module", changedIn: named };
  }
  const module = firstUsed(effects.modules, words);
  if (module !== undefined) return { kind: "module", changedIn: module[1] };
  const used =
    firstUsed(effects.names, words) ?? (test ? firstUsed(effects.testNames, words) : undefined);
  return used === undefined ? undefined : { kind: "uses", name: used[0], changedIn: used[1] };
}

/**
 * The words of a file that names a module, where it could show the effect of an unnamed change to
 * it. None for a test or prose, nor for a module it may only pass on: that one's users would be
 * missed.
 */
function effectWords(file: PullFile, words: ReadonlySet<string>): ReadonlySet<string> {
  const { path } = file;
  const shown = !inTests(path) && !isProse(path) && !isJsonData(file);
  if (!shown || isPackage(path)) return new Set();
  const text = textOf(file);
  // A quoted word, such as a `kind`, is no proof that the file names a module.
  const proven = quotesModules(path) ? wordsOf(path, text, words, true) : words;
  const lines = text.split("\n");
  const imports = [...importLines(path, text)].map((line) => lines[line - 1] ?? "");
  if (!imports.some((line) => /^\s*(?:export|pub)\b/.test(line))) return proven;
  const passedOn = wordsOf(path, imports.join("\n"), words);
  return new Set([...proven].filter((word) => !passedOn.has(word)));
}

const isJsonData = (file: PullFile) =>
  /\.json$/i.test(file.path) && file.changedLines > MAX_JSON_LINES;

const textOf = ({ text }: PullFile) => (typeof text === "string" ? text : "");
const full = (reason: string): FilesToReread => ({ kind: "full_review", reason });
const sum = (numbers: readonly number[]) => numbers.reduce((total, n) => total + n, 0);

export function filesToReread(input: RereadInput): FilesToReread {
  const { files, movedSince, findings } = input;
  if (files.length > REREAD_LIMITS.files) return full("the pull request changes too many files");
  if (
    new Set(files.map((file) => file.path)).size !== files.length ||
    files.some(({ changedLines }) => !Number.isFinite(changedLines) || changedLines < 0)
  ) {
    return full("the pull request's list of files can't be right");
  }
  const unreadable = ({ text }: PullFile) =>
    typeof text !== "string" && !/^(?:deleted|binary)$/.test(text?.missing);
  if (files.some(unreadable)) return full("a file of the pull request couldn't be read");
  const since = movedSince.get(input.fullReviewAt);
  if (since === undefined) return full("the last full review's commit can't be compared");
  if (files.length === 0 && since.length > 0) return full("no file of the pull request is known");
  const changed = sum(since.map((file) => file.added.length + file.removed.length));
  const total = sum(files.map((file) => file.changedLines));
  if (changed > Math.min(total * REREAD_LIMITS.changedShare, REREAD_LIMITS.changedLines)) {
    return full("too much changed since the last full review");
  }
  const commits = new Set(files.flatMap((file) => file.readAt ?? []));
  const compared = [...commits].map((commit) => [commit, movedSince.get(commit)] as const);
  if (compared.some(([, moved]) => moved === undefined)) {
    return full("a commit an earlier review read can't be compared");
  }
  const texts = [
    ...files.map(textOf),
    ...compared.flatMap(([, moved]) => (moved ?? []).flatMap((file) => [file.before, file.after])),
  ];
  if (sum(texts.map((text) => text?.length ?? 0)) > REREAD_LIMITS.characters) {
    return full("there is too much text to search");
  }
  const textAt = new Map(files.map((file) => [file.path, file.text]));
  const agrees = ({ path, after }: MovedFile) => {
    const text = textAt.get(path);
    return text === undefined || after === (typeof text === "string" ? text : undefined);
  };
  const allMoved = [since, ...compared.map(([, moved]) => moved ?? [])].flat();
  if (!allMoved.every((file) => isConsistent(file) && agrees(file))) {
    return full("a file's changes don't match its text");
  }
  const paths = new Set(files.map((file) => file.path));
  const flagged = new Map<string, RereadFinding["why"]>();
  for (const { path, why } of findings) {
    if (path !== undefined && paths.has(path)) {
      if (why === "closed" || !flagged.has(path)) flagged.set(path, why);
    } else {
      // Its file was renamed or left the pull request: which file to read again isn't known.
      return full(
        why === "closed"
          ? "a finding closed since the last full review is in no file of the pull request"
          : "a finding in a protected category is in no file of the pull request",
      );
    }
  }

  const jsonNames = new Set(files.filter(isJsonData).flatMap((file) => moduleNames(file.path)));
  const effects = new Map<string, Effects>();
  for (const [commit, moved] of compared) {
    const found = effectsOf(moved ?? [], jsonNames);
    if (found.names.size + found.testNames.size > REREAD_LIMITS.names)
      return full("too many names changed to follow");
    effects.set(commit, found);
  }
  const wanted = new Set(
    [...effects.values()].flatMap(({ names, testNames, modules, mustFind }) => [
      ...names.keys(),
      ...testNames.keys(),
      ...modules.keys(),
      ...mustFind.flatMap((file) => file.modules),
    ]),
  );
  const wordsAt = new Map(
    files.map((file) => [file.path, wordsOf(file.path, textOf(file), wanted)]),
  );
  const unnamed = [...effects.values()].flatMap(({ mustFind }) => mustFind);
  if (unnamed.length > 0) {
    // Each word with a file that shows its effect, and with a second one: a file isn't its own.
    const shownIn = new Map<string, string[]>();
    for (const file of files) {
      for (const word of effectWords(file, wordsAt.get(file.path) ?? new Set())) {
        const found = shownIn.get(word) ?? [];
        if (found.length < 2) shownIn.set(word, [...found, file.path]);
      }
    }
    const isShown = ({ path, modules }: (typeof unnamed)[number]) =>
      modules.some((name) => shownIn.get(name)?.some((other) => other !== path));
    if (!unnamed.every(isShown)) return full("a change can't be traced to the files it affects");
  }

  const due: { path: string; because: RereadReason }[] = [];
  for (const file of files) {
    const found = file.readAt === undefined ? undefined : effects.get(file.readAt);
    if (found === undefined) {
      due.push({ path: file.path, because: { kind: "unread" } });
      continue;
    }
    if (found.moved.size === 0) continue;
    const why = flagged.get(file.path);
    const because =
      dueFor(file, wordsAt.get(file.path) ?? new Set(), found) ??
      (why === undefined ? undefined : { kind: "finding" as const, why });
    if (because !== undefined) due.push({ path: file.path, because });
  }
  const chosen = new Set(due.map(({ path }) => path));
  const lines = sum(files.filter((file) => chosen.has(file.path)).map((file) => file.changedLines));
  const { rereadShare } = REREAD_LIMITS;
  if (due.length > files.length * rereadShare || lines > total * rereadShare) {
    return full("the changes could affect most of the pull request");
  }
  return { kind: "files", due };
}
