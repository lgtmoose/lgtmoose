import { glob, open, realpath, lstat } from "node:fs/promises";
import { isAbsolute, join, matchesGlob, posix, relative, sep } from "node:path";
import { DEFAULT_CONVENTIONS } from "@lgtmoose/config";
import type { Repo } from "@lgtmoose/git";
import {
  frontMatterGlobs,
  isExcludedFromReview,
  matchesAnyGlob,
  splitFrontMatter,
} from "./front-matter.js";

/** A repo convention file (`CLAUDE.md`, `AGENTS.md`, ...), with its path relative to the repo. */
export interface ConventionFile {
  path: string;
  text: string;
  /** The file was longer than the limit and was cut. */
  truncated?: boolean;
  /** The globs its front matter limits it to. Set only on `ReviewConventions.scoped` files. */
  globs?: string[];
}

export interface ReadConventionsOptions {
  /** Globs relative to the checkout. Defaults to `DEFAULT_CONVENTIONS` from @lgtmoose/config. */
  globs?: readonly string[];
  /** Most bytes read from one file. Defaults to 64 KiB. */
  maxBytes?: number;
  /** Most files read. Defaults to 20. */
  maxFiles?: number;
  /** Most bytes read across all files. Defaults to 128 KiB. */
  maxTotalBytes?: number;
}

/** The convention files read, and the matching paths that were not. */
export interface ConventionFiles {
  files: ConventionFile[];
  /** Paths whose rules didn't reach the reviewer, left out to stay within the limits. */
  omitted: string[];
  /**
   * Paths left out because their text is a copy or near copy of a file in `files`, even past
   * the limits: their rules reached the reviewer through that file.
   */
  copies: string[];
}

/** The convention files read for a review: those for every batch, and those only for some. */
export interface ReviewConventions {
  shared: ConventionFile[];
  /** Files whose front matter names globs. `scopedConventionsFor` picks the ones for a batch. */
  scoped: ConventionFile[];
  omitted: string[];
  copies: string[];
}

const DEFAULT_MAX_BYTES = 64 * 1024;
const DEFAULT_MAX_FILES = 20;
const DEFAULT_MAX_TOTAL_BYTES = 128 * 1024;

/** Most matches read, copies included, as a multiple of `maxFiles`: 100 by default. */
const MAX_READS_PER_FILE = 5;

/** Whether a glob stays inside the checkout: relative, with no `..` segment. */
function isSafeGlob(pattern: string): boolean {
  return (
    pattern !== "" && !isAbsolute(pattern) && !pattern.split(/[\\/]/).some((part) => part === "..")
  );
}

/** The most of a file's lines that may be missing from a kept file for it to count as a copy. */
const NEAR_COPY_NEW_LINES = 0.1;

function contentLines(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "");
}

/**
 * Whether a file is a copy of one already kept, allowing a few lines of its own: repositories
 * keep the same rules in `AGENTS.md`, `CLAUDE.md` and editor rule files, each with its own
 * title or "this rule is also in" line. Every file is sent on every batch, so a copy only
 * costs tokens.
 */
function isCopyOfKept(text: string, files: readonly ConventionFile[]): boolean {
  if (files.some((file) => file.text === text)) return true;
  const lines = contentLines(text);
  if (lines.length === 0) return false;
  return files.some((file) => {
    const kept = new Set(contentLines(file.text));
    const added = lines.filter((line) => !kept.has(line)).length;
    return added / lines.length <= NEAR_COPY_NEW_LINES;
  });
}

/**
 * Sorts matched files, in the order given, into kept files, copies and omitted paths. A copy of a
 * kept file goes in `copies` whatever the limits, since its rules reached the reviewer; only a
 * file with rules of its own counts against the file and total-size limits. Copies are checked
 * against the text the reviewer gets, so a copy of a file the total limit cut is left out when
 * the cut removed more than a tenth of its lines. Once the limits are reached, `maxFiles` more
 * matches are checked for copies; the rest are omitted without a check. So is every match after
 * the first `MAX_READS_PER_FILE * maxFiles`, or a glob whose matches are mostly copies, which
 * never reach the limits, would have them all read. `comparable` picks the files a match may be a
 * copy of: by default every kept file.
 *
 * A file that opts out of reviews (`isExcludedFromReview`) is in none of the lists.
 *
 * With `scopeTo`, the paths under review, a file whose front matter names globs keeps them, and
 * is dropped when no path matches: it applies to nothing here, so it's in none of the lists and
 * doesn't count against the limits. A kept one hides copies only with the same globs, since a
 * batch it isn't sent to would miss the copy's rules.
 */
function conventionSorter(
  maxFiles: number,
  maxTotalBytes: number,
  comparable: (path: string, kept: readonly ConventionFile[]) => readonly ConventionFile[] = (
    _path,
    kept,
  ) => kept,
  scopeTo?: readonly string[],
) {
  const files: ConventionFile[] = [];
  const omitted: string[] = [];
  const copies: string[] = [];
  let remaining = maxTotalBytes;
  let read = 0;
  let checkedPastLimits = 0;
  const full = () => files.length >= maxFiles || remaining <= 0;
  return {
    result: (): ConventionFiles => ({ files, omitted, copies }),
    /** Whether the next match is worth reading; if not, pass it to `omit`. */
    wantsMore: () =>
      read < maxFiles * MAX_READS_PER_FILE && (!full() || checkedPastLimits < maxFiles),
    omit: (path: string) => void omitted.push(path),
    /** Places one file; `text` is cut to `maxBytes` already, and `truncated` says if it was. */
    add(path: string, text: string, truncated: boolean): void {
      read++;
      if (isExcludedFromReview(path, text)) return;
      const globs = scopeTo === undefined ? undefined : frontMatterGlobs(path, text);
      if (globs !== undefined && !matchesAnyGlob(globs, scopeTo ?? [])) return;
      if (full()) checkedPastLimits++;
      const covering = comparable(path, files).filter(
        (file) => file.globs === undefined || file.globs.join() === globs?.join(),
      );
      if (isCopyOfKept(text, covering)) {
        copies.push(path);
        return;
      }
      if (full()) {
        omitted.push(path);
        return;
      }
      const bytes = Buffer.from(text, "utf8");
      const cut = bytes.length > remaining;
      // Cutting can split a multi-byte character; the decoder replaces the stray bytes.
      const kept = cut ? bytes.subarray(0, remaining).toString("utf8") : text;
      // Its front matter tells the model which files it covers, so it isn't sent without it.
      if (globs !== undefined && splitFrontMatter(kept) === undefined) {
        omitted.push(path);
        return;
      }
      remaining -= Buffer.byteLength(kept, "utf8");
      files.push({
        path,
        text: kept,
        ...(truncated || cut ? { truncated: true } : {}),
        ...(globs === undefined ? {} : { globs }),
      });
    },
  };
}

function isInside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel !== "" && !rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel);
}

async function readCapped(
  path: string,
  maxBytes: number,
): Promise<{ text: string; truncated: boolean }> {
  const handle = await open(path, "r");
  try {
    const buffer = Buffer.alloc(maxBytes + 1);
    const { bytesRead } = await handle.read(buffer, 0, maxBytes + 1, 0);
    const truncated = bytesRead > maxBytes;
    // Cutting can split a multi-byte character; the decoder replaces the stray bytes.
    const text = buffer.subarray(0, Math.min(bytesRead, maxBytes)).toString("utf8");
    return { text, truncated };
  } finally {
    await handle.close();
  }
}

/**
 * Reads the repo's convention files from a checkout. The checkout is PR code, so this is
 * careful about what it opens: globs that leave the checkout are ignored, symlinks are skipped,
 * and so is anything whose real path is outside the checkout. Files are read in `byReadOrder`.
 *
 * Every file goes into every reviewer prompt, so the number of files and the total size are
 * capped as well as each file's size; a broad glob can't fill the model's context. Paths past
 * the limits are listed in `omitted`, and copies of a file already read in `copies`. At most
 * five times `maxFiles` matches are read, copies included.
 */
export async function readConventionFiles(
  checkoutDir: string,
  {
    globs = DEFAULT_CONVENTIONS,
    maxBytes = DEFAULT_MAX_BYTES,
    maxFiles = DEFAULT_MAX_FILES,
    maxTotalBytes = DEFAULT_MAX_TOTAL_BYTES,
  }: ReadConventionsOptions = {},
): Promise<ConventionFiles> {
  const root = await realpath(checkoutDir);
  const paths = new Set<string>();
  for (const pattern of globs.filter(isSafeGlob)) {
    for await (const match of glob(pattern, { cwd: root })) {
      const full = join(root, match);
      if (!(await lstat(full)).isFile()) continue;
      // Catches a symlinked parent folder, which lstat on the file itself doesn't see.
      if (!isInside(root, await realpath(full))) continue;
      paths.add(match.split(sep).join("/"));
    }
  }

  const sorter = conventionSorter(maxFiles, maxTotalBytes);
  for (const path of [...paths].sort(byReadOrder(paths.size > maxFiles))) {
    if (!sorter.wantsMore()) {
      sorter.omit(path);
      continue;
    }
    const { text, truncated } = await readCapped(join(root, path), maxBytes);
    sorter.add(path, text, truncated);
  }
  return sorter.result();
}

/** A regular file in a git tree: a blob with a normal file mode (not a symlink or submodule). */
export const REGULAR_FILE = /^(100644|100755) blob ([0-9a-f]{40,64})\t(.+)$/;

/** Code-unit order for paths, so it doesn't depend on the locale. */
export function byCodeUnit(a: string, b: string): number {
  return Number(a > b) - Number(a < b);
}

/** The convention file written for reviews alone. */
const REVIEW_FILE = "REVIEW.md";

/** The default files at a path of their own rather than a glob, such as `AGENTS.md`. */
const NAMED_FILES = new Set<string>(DEFAULT_CONVENTIONS.filter((glob) => !glob.includes("*")));

/** Folders that can hold many rule files. */
const RULE_FOLDERS = /^\.(?:claude\/rules|github\/instructions)\//;

/**
 * The order convention files are read in: a root `REVIEW.md`, then the rest by path, with the
 * files in `RULE_FOLDERS` last. The limits drop the last files first, and by path alone
 * `REVIEW.md` would be last of the defaults, and `.claude/rules/` files would come before
 * `AGENTS.md` and `CLAUDE.md`.
 *
 * With `overLimit`, when more files match the globs than the file limit allows, the other
 * `NAMED_FILES` come right after `REVIEW.md`, so many `.cursor/rules/` files can't push them out.
 * Every match counts, before front matter or copies are looked at. Otherwise the order stays by
 * path: no file is left out for the count, and an earlier `AGENTS.md` could hide a near copy in
 * `.cursor/rules/` that has lines of its own.
 */
function byReadOrder(overLimit: boolean): (a: string, b: string) => number {
  const rank = (path: string): number => {
    if (path === REVIEW_FILE) return 0;
    if (RULE_FOLDERS.test(path)) return 3;
    return overLimit && NAMED_FILES.has(path) ? 1 : 2;
  };
  return (a, b) => rank(a) - rank(b) || byCodeUnit(a, b);
}

/**
 * Reads the repo's convention files as they are at a commit, such as the PR's base, from git
 * rather than a checkout: the PR can't change the rules it's reviewed against. Only regular
 * files count (symlinks and submodules in the tree are ignored), with the same globs, limits,
 * order, and `omitted` and `copies` lists as `readConventionFiles`. Globs in front matter are ignored.
 */
export async function readConventionFilesAt(
  repo: Pick<Repo, "git" | "readBlobs">,
  sha: string,
  {
    globs = DEFAULT_CONVENTIONS,
    maxBytes = DEFAULT_MAX_BYTES,
    maxFiles = DEFAULT_MAX_FILES,
    maxTotalBytes = DEFAULT_MAX_TOTAL_BYTES,
  }: ReadConventionsOptions = {},
): Promise<ConventionFiles> {
  const sorter = conventionSorter(maxFiles, maxTotalBytes);
  await readGlobMatches(repo, sha, globs, sorter, maxFiles, maxBytes);
  return sorter.result();
}

/**
 * Reads the repo's convention files for a review of `paths`, as `readConventionFilesAt` does and
 * within the same limits, which shared and scoped files share. A file whose front matter names
 * globs goes in `scoped` when one of the paths matches them, and nowhere when none does.
 */
export async function readReviewConventionsAt(
  repo: Pick<Repo, "git" | "readBlobs">,
  sha: string,
  paths: readonly string[],
  globs: readonly string[] = DEFAULT_CONVENTIONS,
): Promise<ReviewConventions> {
  const sorter = conventionSorter(DEFAULT_MAX_FILES, DEFAULT_MAX_TOTAL_BYTES, undefined, paths);
  await readGlobMatches(repo, sha, globs, sorter, DEFAULT_MAX_FILES, DEFAULT_MAX_BYTES);
  const { files, omitted, copies } = sorter.result();
  return {
    shared: files.filter((file) => file.globs === undefined),
    scoped: files.filter((file) => file.globs !== undefined),
    omitted,
    copies,
  };
}

/** Of scoped convention files already read, those whose globs match one of `paths`. */
export function scopedConventionsFor(
  scoped: readonly ConventionFile[],
  paths: readonly string[],
): ConventionFile[] {
  return scoped.filter((file) => matchesAnyGlob(file.globs ?? [], paths));
}

/** Reads the files at a commit that match the globs into the sorter, in `byReadOrder`. */
async function readGlobMatches(
  repo: Pick<Repo, "git" | "readBlobs">,
  sha: string,
  globs: readonly string[],
  sorter: ReturnType<typeof conventionSorter>,
  maxFiles: number,
  maxBytes: number,
): Promise<void> {
  const patterns = globs.filter(isSafeGlob);
  const tree = await repo.git(["ls-tree", "-r", "-z", "--full-tree", sha]);
  const matches: { path: string; blob: string }[] = [];
  for (const entry of tree.split("\0")) {
    const parsed = REGULAR_FILE.exec(entry);
    const [, , blob, path] = parsed ?? [];
    if (blob === undefined || path === undefined) continue;
    if (patterns.some((pattern) => matchesGlob(path, pattern))) matches.push({ path, blob });
  }
  const order = byReadOrder(matches.length > maxFiles);
  matches.sort((a, b) => order(a.path, b.path));
  await readMatches(repo, matches, sorter, maxFiles, maxBytes);
}

/**
 * Reads matches, in the order given, into the sorter: in batches of `maxFiles`, to tell copies
 * from files past the limits, until the sorter wants no more, so at most one batch past the
 * limits. The rest are omitted unread.
 */
async function readMatches(
  repo: Pick<Repo, "readBlobs">,
  matches: readonly { path: string; blob: string }[],
  sorter: ReturnType<typeof conventionSorter>,
  maxFiles: number,
  maxBytes: number,
): Promise<void> {
  const batchSize = Math.max(maxFiles, 1);
  let start = 0;
  for (; start < matches.length && sorter.wantsMore(); start += batchSize) {
    const batch = matches.slice(start, start + batchSize);
    const blobs = await repo.readBlobs(batch.map((match) => match.blob));
    for (const { path, blob } of batch) {
      const content = blobs.get(blob);
      if (content === undefined) continue;
      if (!sorter.wantsMore()) {
        sorter.omit(path);
        continue;
      }
      // Cutting can split a multi-byte character; the decoder replaces the stray bytes.
      const text = content.subarray(0, maxBytes).toString("utf8");
      sorter.add(path, text, content.length > maxBytes);
    }
  }
  for (const { path } of matches.slice(start)) sorter.omit(path);
}

/** The convention files read from the directories above the changed files. */
const DIRECTORY_FILES = ["REVIEW.md", "AGENTS.md", "CLAUDE.md"] as const;

/** Most directory convention files one batch gets, and their most bytes in all. */
const DIRECTORY_MAX_FILES = 10;
const DIRECTORY_MAX_TOTAL_BYTES = 32 * 1024;

/** Most directories looked up by one `git ls-tree`, so its arguments stay within the OS limit. */
const DIRECTORIES_PER_LOOKUP = 100;

/** Whether `path` is under `directory`, at any depth. */
function isUnder(path: string, directory: string): boolean {
  return path.startsWith(`${directory}/`);
}

/**
 * The directories above the files, the root left out, nearest to a file first and then by path.
 * A directory above several files is as near as it is to the nearest of them.
 */
function directoriesAbove(paths: readonly string[]): string[] {
  const distances = new Map<string, number>();
  for (const path of paths) {
    let distance = 0;
    for (let end = path.lastIndexOf("/"); end > 0; end = path.lastIndexOf("/", end - 1)) {
      const dir = path.slice(0, end);
      distances.set(dir, Math.min(distance, distances.get(dir) ?? distance));
      distance++;
    }
  }
  return [...distances]
    .sort(([a, near], [b, far]) => near - far || byCodeUnit(a, b))
    .map(([dir]) => dir);
}

/**
 * Reads the `REVIEW.md`, `AGENTS.md` and `CLAUDE.md` files in the directories above one batch's
 * files, as they are at a commit such as the PR's base. Only those directories are looked in, and
 * only regular files count. The nearest directories come first, so the limits (10 files, 32 KiB
 * in all) drop the widest rules; `omitted` lists those.
 *
 * `root` is the files every batch gets. A copy of one of them, or of a kept file whose directory
 * covers the same files, goes in `copies`. A copy from another directory is kept: its rules
 * apply to other files.
 *
 * A repository whose `conventions` aren't the defaults gets none: it chose what is read.
 */
export async function readDirectoryConventionsAt(
  repo: Pick<Repo, "git" | "readBlobs">,
  sha: string,
  paths: readonly string[],
  { globs, root }: { globs: readonly string[]; root: readonly ConventionFile[] },
): Promise<ConventionFiles> {
  const matches: { path: string; blob: string }[] = [];
  const directories = isDefaultConventions(globs) ? directoriesAbove(paths) : [];
  for (let start = 0; start < directories.length; start += DIRECTORIES_PER_LOOKUP) {
    const wanted = directories
      .slice(start, start + DIRECTORIES_PER_LOOKUP)
      .flatMap((dir) => DIRECTORY_FILES.map((name) => `${dir}/${name}`));
    const pathspecs = wanted.map((path) => `:(literal)${path}`);
    const tree = await repo.git(["ls-tree", "-z", "--full-tree", sha, "--", ...pathspecs]);
    const found = new Map<string, string>();
    for (const entry of tree.split("\0")) {
      const [, , blob, path] = REGULAR_FILE.exec(entry) ?? [];
      if (blob !== undefined && path !== undefined) found.set(path, blob);
    }
    for (const path of wanted) {
      const blob = found.get(path);
      if (blob !== undefined) matches.push({ path, blob });
    }
  }
  const sorter = directorySorter(root);
  await readMatches(repo, matches, sorter, DIRECTORY_MAX_FILES, DEFAULT_MAX_BYTES);
  return sorter.result();
}

/** The sorter for directory files: their limits, and what a file may be a copy of. */
function directorySorter(root: readonly ConventionFile[]) {
  return conventionSorter(DIRECTORY_MAX_FILES, DIRECTORY_MAX_TOTAL_BYTES, (path, kept) => [
    ...root,
    ...kept.filter((file) => isUnder(path, posix.dirname(file.path))),
  ]);
}

/**
 * Of directory convention files already read, those in the directories above `paths`: the same
 * order, copies and limits as `readDirectoryConventionsAt`, for a step with no repository.
 */
export function directoryConventionsFor(
  read: readonly ConventionFile[],
  paths: readonly string[],
  root: readonly ConventionFile[],
): ConventionFile[] {
  const byPath = new Map(read.map((file) => [file.path, file]));
  const sorter = directorySorter(root);
  for (const dir of directoriesAbove(paths)) {
    for (const name of DIRECTORY_FILES) {
      const file = byPath.get(`${dir}/${name}`);
      if (file === undefined || !sorter.wantsMore()) continue;
      sorter.add(file.path, file.text, file.truncated === true);
    }
  }
  return sorter.result().files;
}

/** Whether a repository's `conventions` are the defaults, set or not. */
function isDefaultConventions(globs: readonly string[]): boolean {
  return (
    globs.length === DEFAULT_CONVENTIONS.length &&
    DEFAULT_CONVENTIONS.every((pattern, i) => globs[i] === pattern)
  );
}
