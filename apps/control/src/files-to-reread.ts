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
 *   constants, and the members of types and objects), read on both sides of the change, so a
 *   removed or renamed export still finds its users;
 * - a file that uses one of those names, as a whole word in any case or naming style, is due;
 * - a line with no such name (a top-level statement, a setting in a YAML file) stands for its
 *   module: a file that names the module is due;
 * - so are a changed file's test, and a file with an earlier finding (`RereadFinding`).
 *
 * Whatever can't be told asks for a full review, never for nothing. Not found: effects through a
 * name that isn't in the changed lines' declarations (a value passed on by a third file, a key of
 * a returned object, an alias), through strings built at run time, and on files outside the pull
 * request. Pure: the caller reads the records, diffs and texts.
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
  /** Its text at head. Undefined when it has none: deleted or binary. */
  text: string | undefined;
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
 */
function wordsOf(path: string, text: string, wanted: ReadonlySet<string>): Set<string> {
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
  for (const [word] of searched.matchAll(/[\w$]+(?:-[\w$]+)*/g)) {
    noteWord(word);
    if (word.includes("-")) word.split("-").forEach(noteWord);
  }
  if (!quoted) return words;
  for (const { index } of text.matchAll(/["'`]/g)) {
    const before = text.slice(Math.max(0, index - MAX_SEGMENT), index);
    const segment = before.slice(before.search(/[^\s"'`/]*$/));
    if (segment === "." || segment === "..") {
      note(asModule(posix.basename(posix.join(posix.dirname(path), segment))));
    } else {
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
  const names = [stem];
  if (/^(?:index|mod|main|lib|__init__)$/.test(stem)) {
    const folders = posix.dirname(path).split("/");
    names.push(folders.findLast((folder) => !/^(?:src|lib|dist|\.)$/.test(folder)) ?? stem);
  }
  return names.map(asModule);
}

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
/** Every class has one: its class's name stands for it. */
const EVERYWHERE = new Set(["constructor", "init"]);

/** What a line declares outside a function, besides a function's own name. */
interface Declared {
  names: readonly string[];
  /**
   * A member (`totalCents?: number`, `"max": 3`, `static final int MAX = 5`): its name alone
   * doesn't stand for the line unless a block around it has one too. Text in a template string
   * can look like one.
   */
  member?: true;
}

function declaredOn(path: string, line: string, indent: number): Declared {
  const type = TYPE_FORM.exec(line)?.[1];
  if (type !== undefined) return { names: [type] };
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

/** Lines that hold only a comment, by index. Lines of a block comment count from its start. */
function commentLines(path: string, lines: readonly string[]): Set<number> {
  const hash = /\.(?:py|pyi|rb|sh|ya?ml|toml)$/i.test(path);
  const comments = new Set<number>();
  let open = false;
  lines.forEach((line, index) => {
    const text = line.trimStart();
    if (open || text.startsWith("/*")) {
      const close = line.indexOf("*/", open ? 0 : line.length - text.length + 2);
      open = close === -1;
      // Code after the comment's end is code.
      if (open || line.slice(close + 2).trim() === "") comments.add(index);
    } else if (text.startsWith("//") || (hash && text.startsWith("#"))) {
      comments.add(index);
    }
  });
  return comments;
}

/** A line that opened a block, or may have, with the names it declares. */
interface Opener {
  indent: number;
  declared: Declared;
  /** In a function's body, where members and variables are its own. */
  inFunction: boolean;
  parent: Opener | undefined;
  /** Set once a changed line in it was counted: whether it, or a block around it, has a name. */
  named?: boolean;
}

/** What one version of a changed file changed. */
interface Changed {
  names: Set<string>;
  /** A changed line has no name to follow. */
  unnamed: boolean;
}

/** The names the changed lines of a text (1-based) stand for. One pass over its lines. */
function changedNames(path: string, text: string, changed: readonly number[]): Changed {
  const found: Changed = { names: new Set(), unnamed: false };
  if (changed.length === 0) return found;
  const wanted = new Set(changed);
  const lines = text.split("\n");
  const code = languageOf(path) !== undefined;
  const comments = commentLines(path, lines);
  const imports = importLines(path, text);
  let reexport = false;
  const add = (names: readonly string[]) => {
    const kept = names
      .filter((name) => name.length <= MAX_NAME)
      .map(fold)
      .filter((name) => name.length >= MIN_NAME && !EVERYWHERE.has(name));
    for (const name of kept) found.names.add(name);
    return kept.length > 0;
  };
  /** Follows the names, and says whether they stand for a line. */
  const follow = ({ names, member }: Declared) => add(names) && member !== true;
  let top: Opener | undefined;
  for (const [index, line] of lines.entries()) {
    if (line.trim() === "" || comments.has(index)) continue;
    const isChanged = wanted.has(index + 1);
    if (line.length > RELATED_MAX_LINE) {
      // Too long to read by pattern, as for related code.
      if (isChanged) found.unnamed = true;
      continue;
    }
    if (imports.has(index + 1)) {
      if (/^\s*(?:export|pub)\b/.test(line)) reexport = true;
      else if (/^\s*(?:import|from|use|using|const|let|var)\b/.test(line)) reexport = false;
      // An import is the file's own business; what it exports again is what others use.
      if (isChanged && reexport) add(line.match(/[\w$]+/g) ?? []);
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
    if (own !== undefined) declared = { names: [own] };
    else if (!inFunction && !closes) declared = declaredOn(path, line, indent);
    if (isChanged && /\w/.test(line)) {
      let named = follow(declared);
      if (!code) named = add(line.match(/[\w$]+(?:-[\w$]+)*/g) ?? []) || named;
      // Up to a block an earlier changed line counted already, so deep nesting costs no more.
      const around: Opener[] = [];
      let at = top;
      for (; at !== undefined && at.named === undefined; at = at.parent) around.push(at);
      let outer = at?.named === true;
      for (const opener of around.reverse()) {
        outer = follow(opener.declared) || outer;
        opener.named = outer;
      }
      named ||= outer;
      if (!named) found.unnamed = true;
    }
    if (!closes) {
      const body = own !== undefined || /=>|\bfunction\b/.test(line);
      top = { indent, declared, inFunction: inFunction || body, parent: top };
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
  /** Files whose effect must be found somewhere: their names, and whether any file has one. */
  mustFind: { path: string; names: Set<string> }[];
  moved: Set<string>;
  /** The names of generated JSON files (`MAX_JSON_LINES`) a changed file has, with that file. */
  jsonNamedIn: Map<string, string>;
}

const setFirst = (map: Map<string, string>, key: string, value: string) => {
  if (!map.has(key)) map.set(key, value);
};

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
      effects.mustFind.push({ path, names: new Set(modules) });
      continue;
    }
    const sides = [
      ...(before === undefined ? [] : [changedNames(oldPath, before, file.removed)]),
      ...(after === undefined ? [] : [changedNames(path, after, file.added)]),
    ];
    for (const side of sides) {
      for (const name of side.names) setFirst(test ? effects.testNames : effects.names, name, path);
    }
    const unnamed = sides.some((side) => side.unnamed);
    // Whoever imports a file that moved, went or has a changed line without a name.
    if ((unnamed && !test) || oldPath !== path || after === undefined) followModule();
    // No review read a user of a file that wasn't there, and nothing uses a test.
    if (test || before === undefined) continue;
    if (unnamed || languageOf(path) === undefined) {
      const names = sides.flatMap((side) => [...side.names]);
      effects.mustFind.push({ path, names: new Set([...names, ...modules]) });
    }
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

const isJsonData = (file: PullFile) =>
  /\.json$/i.test(file.path) && file.changedLines > MAX_JSON_LINES;

const full = (reason: string): FilesToReread => ({ kind: "full_review", reason });
const sum = (numbers: readonly number[]) => numbers.reduce((total, n) => total + n, 0);

export function filesToReread(input: RereadInput): FilesToReread {
  const { files, movedSince, findings } = input;
  if (files.length > REREAD_LIMITS.files) return full("the pull request changes too many files");
  const since = movedSince.get(input.fullReviewAt);
  if (since === undefined) return full("the last full review's commit can't be compared");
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
    ...files.map((file) => file.text),
    ...compared.flatMap(([, moved]) => (moved ?? []).flatMap((file) => [file.before, file.after])),
  ];
  if (sum(texts.map((text) => text?.length ?? 0)) > REREAD_LIMITS.characters) {
    return full("there is too much text to search");
  }
  const paths = new Set(files.map((file) => file.path));
  const flagged = new Map<string, RereadFinding["why"]>();
  for (const { path, why } of findings) {
    if (path !== undefined && paths.has(path)) {
      if (why === "closed" || !flagged.has(path)) flagged.set(path, why);
    } else if (why === "closed") {
      // Its fix may be undone where this can't look.
      return full("a finding closed since the last full review is in no file of the pull request");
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
      ...mustFind.flatMap((file) => [...file.names]),
    ]),
  );
  const wordsIn = new Map(
    files.map((file) => [file.path, wordsOf(file.path, file.text ?? "", wanted)]),
  );
  const usedIn = new Map<string, string | undefined>();
  for (const [path, words] of wordsIn) {
    // Undefined: in more files than one.
    for (const word of words) usedIn.set(word, usedIn.has(word) ? undefined : path);
  }
  const usedElsewhere = (path: string, name: string) =>
    usedIn.has(name) && usedIn.get(name) !== path;
  for (const { mustFind } of effects.values()) {
    if (mustFind.some(({ path, names }) => ![...names].some((name) => usedElsewhere(path, name)))) {
      return full("a change can't be traced to the files it affects");
    }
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
      dueFor(file, wordsIn.get(file.path) ?? new Set(), found) ??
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
