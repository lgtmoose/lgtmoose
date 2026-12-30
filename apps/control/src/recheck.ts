import { posix } from "node:path";
import {
  INJECTION_CATEGORY,
  isProtectedCategory,
  type FindingBlocker,
  type RecheckReason,
  type Verdict,
} from "@lgtmoose/core";
import { type LineRef, type Repo, trackLines } from "@lgtmoose/git";
import { redactSensitive } from "@lgtmoose/learnings";
import {
  REPO_CONFIG_PATH,
  batchOutputSchema,
  namesPath,
  repoSettingsAt,
  runKeys,
} from "@lgtmoose/pipeline";
import { DEFAULT_SKIP, globMatcher } from "@lgtmoose/planner";
import {
  MAX_RECHECK_FINDINGS,
  buildRecheckPrompt,
  codeExcerpt,
  type RecheckTarget,
} from "@lgtmoose/roles";
import { clip, paragraphs, THREAD_NOT_RESOLVED } from "@lgtmoose/summary";
import { z } from "zod";
import type { ArtifactStore, FileRecord, FindingRecord } from "./ports.js";
import { NO_WORKSPACES, readWorkspaces, type WorkspaceLayout } from "./workspaces.js";

/**
 * Carried findings checked again (NIC-1120). A finding stays open while its cited lines are
 * there, so one fixed somewhere else (a caller now passes the right value, a guard went in
 * before the call) used to stay open, and kept the decision at "changes requested", until
 * someone replied. Now:
 *
 * - **Prepare** (`recheckJob`) picks, on an incremental review, our open blocking and should-fix
 *   findings the new commits may have fixed: those on a file the commits changed, and those
 *   whose file is related to a changed one (see `isRelated`). A full review (NIC-1123) read
 *   every file, so it picks from all of them, and measures the change from the oldest commit
 *   they were raised at (`fullReviewSince`). Either review also picks findings of any severity
 *   whose cited line is gone at head (NIC-1124): outdated, or going outdated in this run, on a
 *   file that changed. Open blocking ones first, then open should-fix, then those outdated
 *   (`rankRechecks`), oldest first, at most `MAX_RECHECKS_PER_RUN`. They go to the recheck
 *   (`buildRecheckPrompt`) in one fast-tier batch, with the code each cited when it was raised
 *   and the diff since then.
 * - **Post** (`fixedByRecheck`) closes a finding as fixed only when the recheck's verdict says
 *   the problem is gone (`confirmed: false`), this run's review didn't raise it again, and, in a
 *   protected category (authz, tenant_scoping, money, secrets), the verdict names a changed file
 *   related to the finding, by its full path, as where the fix is. No verdict, a failed batch,
 *   or any doubt: it stays open (or outdated). Then the decision is made again without it, its
 *   thread gets a reply saying where it was fixed, and the thread is resolved.
 *
 * The recheck only judges given findings against the code; plain code decides what closes. A
 * learning never closes a finding: the recheck's prompt has none.
 *
 * Every open finding the run considers gets a reason it can't close yet (NIC-1202): prepare says
 * why it didn't take one (`RecheckJob` input `blockers`), post why a target stays open
 * (`recheckBlockers`). One past the limit (`recheck_limit`) is taken first by the next run, with
 * its diff from where it was raised.
 */

/** The most findings checked again in one run: one recheck batch. */
export const MAX_RECHECKS_PER_RUN = MAX_RECHECK_FINDINGS;

/** The longest a recheck may take: it reads a few findings' files, on the fast tier. */
export const RECHECK_TIMEOUT_MS = 10 * 60_000;

/** The most changed files whose imports are read to find related findings. */
const MAX_IMPORT_FILES = 50;
/** Files larger than this aren't read for imports. */
const MAX_IMPORT_BYTES = 256 * 1024;
/** The most index files read, in one build, for what they re-export (NIC-2202). */
export const MAX_INDEX_FILES = 20;
/** The most diff text in the recheck's prompt. */
const MAX_DIFF_CHARS = 60_000;
/** Lines of code either side of a finding's cited lines in the prompt. */
const EXCERPT_CONTEXT = 15;

/** Whether a path is one the planner skips as a lockfile by default. */
const lockfilePath = globMatcher(DEFAULT_SKIP.lockfile);

/** A full commit SHA: the only form a commit reaches git in here, so none reads as an option. */
const FULL_SHA = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;

/** One finding in a run's recheck batch, as the manifest has it (trusted: written by prepare). */
export const recheckEntrySchema = z.object({
  /** The id the recheck's verdict refers to: `F1`, `F2`, … */
  id: z.string(),
  findingId: z.string(),
  fingerprint: z.string(),
  path: z.string(),
  ruleCategory: z.string(),
  severity: z.enum(["blocking", "should_fix", "nit"]),
  /** Our inline comment: the thread a "fixed" reply goes in. */
  githubCommentId: z.number().int().positive().optional(),
  /**
   * The changed files related to this finding (`isRelated`): where a fix the verdict names must
   * be, for a protected-category finding. Left out by runs before it: then none counts.
   */
  related: z.array(z.string()).optional(),
  /**
   * Its cited line is gone at head (NIC-1124): edited or deleted, by this run's commits or an
   * earlier run's, so it's `outdated` or goes `outdated` in this run. Its thread is resolved
   * when the recheck shows it's fixed. Left out: an open finding whose line is there.
   */
  outdated: z.boolean().optional(),
  /**
   * When a person said it's fixed (NIC-1140), as the run saw it: the post step clears that claim
   * once the recheck has looked, whatever it found. Left out: nobody had.
   */
  fixClaimedAt: z.string().optional(),
  /**
   * For a claimed finding (NIC-1201): those of `related` an earlier recorded review read as they
   * are at head (the same blob, read in full). A "gone" verdict naming one counts on an
   * incremental run even though this run's review doesn't read it.
   */
  reviewedBefore: z.array(z.string()).optional(),
  /**
   * On the old side of the diff (NIC-1201): code the PR removed. Its line being gone at head is
   * no fix, so a "gone" verdict closes it only when it names a fix file.
   */
  oldSide: z.boolean().optional(),
  /**
   * A claimed one checked against the PR's merge base (NIC-1201): its commit isn't known to be in
   * head's history, so no change can be dated after it. A "gone" verdict closes it only when it
   * names a fix file a review read.
   */
  fromMergeBase: z.boolean().optional(),
  /**
   * With `fromMergeBase`: git couldn't say on this run where its commit is (listing or comparing
   * commits failed). Its claim isn't marked checked: a later run at this head may read the
   * history. A commit known not to be here (force-pushed away) is gone, not unread.
   */
  historyUnread: z.boolean().optional(),
  /**
   * A protected or prompt-injection claim this run judged as unclaimed (NIC-1201): its commit
   * isn't in head's history, so the claim's time as the run saw it, for the post step to clear
   * it when the finding closes, is raised again, or is still there on a commit known gone
   * (`claimHeldGone`). Otherwise it stays.
   */
  claimHeldAt: z.string().optional(),
  claimHeldGone: z.boolean().optional(),
  /**
   * An unclaimed protected one on a full review whose commit isn't in head's history (NIC-1202):
   * no file counts for its fix (`related` is empty), so no verdict closes it.
   */
  historyGone: z.boolean().optional(),
  /** As `historyGone`, but git couldn't say where its commit is: a later run may (NIC-1202). */
  historyUnknown: z.boolean().optional(),
  /**
   * Taken first because the limit kept it out last run (NIC-1202): should this recheck not run
   * after all, it keeps that place.
   */
  waited: z.boolean().optional(),
  /**
   * The files of its other places (NIC-1220): the same issue reported elsewhere and merged into
   * it. A verdict counts only when no review left one of them changed and unread. Left out: none.
   */
  alsoIn: z.array(z.string()).optional(),
  /**
   * Those of `related` that are lockfiles the finding names (NIC-2271), each with its whole diff
   * in the prompt: the review skips them, and they still count as where the fix is.
   */
  lockfiles: z.array(z.string()).optional(),
  /**
   * The diff of a changed lockfile it names isn't in the prompt (NIC-2271: past the budget, or
   * unreadable), so it's left out of `related`: a "gone" verdict must name another fix file,
   * unless the finding's own file changed and was reviewed.
   */
  lockfileUnread: z.boolean().optional(),
});

export type RecheckEntry = z.infer<typeof recheckEntrySchema>;

/**
 * How the run picked its findings (NIC-1123). `incremental` (left out by runs before it): the
 * commits since the last review, and the findings related to what they changed. `full`: a review
 * that read every file again (`full review`, or one that didn't come out incremental), and any
 * open blocking or should-fix finding, the change measured from when they were raised.
 */
export type RecheckMode = "incremental" | "full";

/** The run's recheck batch (`RunManifest.recheck`). */
export interface RecheckJob {
  index: number;
  /** How its findings were picked; left out: `incremental`. */
  mode?: RecheckMode;
  /**
   * What the change is measured from: the commit the PR was last reviewed at, or on a full
   * review the oldest commit a chosen finding was raised at that head still has (the PR's merge
   * base when none is left).
   */
  sinceSha: string;
  /** The files changed since `sinceSha`. */
  changed: string[];
  targets: RecheckEntry[];
  /**
   * The findings this build's limit kept out (NIC-1202): their reason is `recheck_limit`, which
   * holds only if this recheck runs (`recheckNotRun`). Left out: none.
   */
  pastLimit?: string[];
}

const SOURCE_EXTENSIONS = /\.(?:[cm]?[jt]sx?|vue|svelte)$/;

/** A path with its source extension and a trailing `/index` taken off, to match an import. */
function moduleKey(path: string): string {
  const bare = posix.normalize(path).replace(SOURCE_EXTENSIONS, "");
  return bare.endsWith("/index") ? bare.slice(0, -"/index".length) : bare;
}

const RELATIVE_IMPORT =
  /(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*|\bimport\s+)["'](\.{1,2}\/[^"'\n]+)["']/g;

/** The modules a file imports by relative path, as `moduleKey`s from the repository root. */
export function relativeImports(path: string, text: string): Set<string> {
  const dir = posix.dirname(path);
  const found = new Set<string>();
  for (const match of text.matchAll(RELATIVE_IMPORT)) {
    const spec = match[1];
    if (spec === undefined) continue;
    const resolved = posix.normalize(posix.join(dir, spec));
    if (resolved.startsWith("..")) continue;
    found.add(moduleKey(resolved));
  }
  return found;
}

// In these two, each run of spaces has one place to match, so a hostile file can't make them slow.
const IMPORT_CLAUSE =
  /\bimport\b\s*(?:type\b\s*)?(?:([\w$]+)\s*(?:,\s*)?)?(\{[^{}]*\}\s*|\*\s*as\s+[\w$]+\s*)?from\s*["'](\.{1,2}(?:\/[^"'\n]*)?)["']/g;
const REEXPORT =
  /\bexport\b\s*(?:type\b\s*)?(\{[^{}]*\}|\*(?:\s*as\s+([\w$]+))?)\s*from\s*["']([^"'\n]+)["']/g;

/** The names in a `{ a, b as c }` list, as `[a, a]` and `[b, c]`. One not plain to read is left out. */
function listedNames(list: string): [string, string][] {
  return list
    .slice(list.indexOf("{") + 1, list.lastIndexOf("}"))
    .replace(/\/\/[^\n]*/g, "")
    .split(",")
    .flatMap((item): [string, string][] => {
      const match = /^(?:type\s+)?([\w$]+)(?:\s+as\s+([\w$]+))?$/.exec(item.trim());
      const name = match?.[1];
      return name === undefined ? [] : [[name, match?.[2] ?? name]];
    });
}

/** The path a relative specifier in a file of `dir` names, or undefined outside the repository. */
function resolveRelative(dir: string, spec: string): string | undefined {
  const resolved = posix.join(dir, spec).replace(/\/$/, "");
  return resolved.startsWith("..") ? undefined : resolved;
}

/** What an index file re-exports from relative paths, as `moduleKey`s (NIC-2202). */
interface IndexExports {
  /** The files each name it spells out comes from: none for one from a package. */
  names: Map<string, Set<string>>;
  /** The files of its `export *` lines, whose names aren't there to read. */
  stars: Set<string>;
}

/** Reads an index file's `export … from` statements, by pattern as `relativeImports` does. */
export function indexExports(path: string, text: string): IndexExports {
  const names: IndexExports["names"] = new Map();
  const stars: IndexExports["stars"] = new Set();
  for (const [, what = "", as, spec = ""] of text.matchAll(REEXPORT)) {
    const file = /^\.{1,2}(?:\/|$)/.test(spec)
      ? resolveRelative(posix.dirname(path), spec)
      : undefined;
    const from = file === undefined ? [] : [moduleKey(file)];
    if (what.startsWith("*") && as === undefined) {
      for (const key of from) stars.add(key);
      continue;
    }
    for (const name of as === undefined ? listedNames(what).map(([, name]) => name) : [as]) {
      const files = names.get(name) ?? new Set();
      for (const key of from) files.add(key);
      names.set(name, files);
    }
  }
  return { names, stars };
}

/**
 * The files (`moduleKey`s) a file's imports take something from through an index file (NIC-2202).
 * `indexOf` gives what the index file an import resolves to re-exports, or undefined when it
 * resolves to another file or the index can't be read. As narrow as what the import says it takes:
 *
 * - a name (`{ a }`, or `default` for a default import) relates only the file the index
 *   re-exports that name from; one the index doesn't spell out, the files of its `export *`
 *   (which never pass on a default). That includes a name the index exports any other way (it
 *   declares it, imports it and then exports it, or lists it beside a block comment), though the
 *   import can't take it from those files;
 * - `* as all` relates every file the index re-exports.
 *
 * One level only: an index that an index re-exports isn't followed. Relative specifiers in
 * `import … from` statements only: a `require`, an `import()` or an import that takes no name
 * isn't followed. By pattern, so a commented-out statement counts, as in `relativeImports`.
 */
export async function importsThroughIndex(
  path: string,
  text: string,
  indexOf: (target: string) => Promise<IndexExports | undefined>,
): Promise<Set<string>> {
  const found = new Set<string>();
  // Each list once, however many imports of a hostile file name it.
  const done = new Set<object>();
  const relate = (keys: ReadonlySet<string> | undefined) => {
    if (keys === undefined || done.has(keys)) return;
    done.add(keys);
    for (const key of keys) found.add(key);
  };
  for (const [, byDefault, clause, spec = ""] of text.matchAll(IMPORT_CLAUSE)) {
    const target = resolveRelative(posix.dirname(path), spec);
    const index = target === undefined ? undefined : await indexOf(target);
    if (index === undefined) continue;
    if (clause?.startsWith("*")) {
      if (done.has(index)) continue;
      done.add(index);
      for (const keys of [index.stars, ...index.names.values()]) relate(keys);
      continue;
    }
    if (byDefault !== undefined) relate(index.names.get("default"));
    const taken = clause === undefined ? [] : listedNames(clause).map(([name]) => name);
    for (const name of taken) relate(index.names.get(name));
    if (taken.some((name) => name !== "default" && !index.names.has(name))) relate(index.stars);
  }
  return found;
}

/** The index files an import of a folder may resolve to, first found first. */
const INDEX_EXTENSIONS = ["ts", "tsx", "js", "jsx", "mts", "cts", "mjs", "cjs"];

/**
 * Reads index files at head for `importsThroughIndex`, each once and at most `MAX_INDEX_FILES`.
 * An index that's missing, too large or past the limit is undefined: its import relates only the
 * folder, as an import of any file does.
 */
function indexReader(repo: Repo, headSha: string) {
  let files: Promise<Set<string>> | undefined;
  const read = new Map<string, IndexExports | undefined>();
  return async (target: string): Promise<IndexExports | undefined> => {
    // One listing of head's files, read when the first import needs it.
    files ??= repo.git(["ls-tree", "-r", "-z", "--name-only", headSha]).then(
      (listing) => new Set(listing.split("\0")),
      () => new Set<string>(),
    );
    const atHead = await files;
    const key = moduleKey(target);
    // `./a` is the file `a.ts` before it's the folder's `a/index.ts`.
    if (INDEX_EXTENSIONS.some((ext) => atHead.has(`${key}.${ext}`))) return undefined;
    const path = INDEX_EXTENSIONS.map((ext) => posix.join(key, `index.${ext}`)).find((candidate) =>
      atHead.has(candidate),
    );
    if (path === undefined) return undefined;
    if (!read.has(path)) {
      if (read.size >= MAX_INDEX_FILES) return undefined;
      const text = await headText(repo, headSha, path);
      read.set(path, text === undefined ? undefined : indexExports(path, text));
    }
    return read.get(path);
  };
}

const BARE_IMPORT =
  /(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*|\bimport\s+)["']((?:@[\w.-]+\/)?[\w][\w.-]*(?:\/[^"'\n]*)?)["']/g;

/** How a workspace package folder is kept among a file's imports (`importsOf`). */
const packageKey = (dir: string) => `pkg:${dir}`;

/**
 * What a file imports: its relative imports (`relativeImports`) and, by bare specifier, the
 * workspace packages of this repository it imports (NIC-1201, `packageKey`). Packages outside the
 * repository (from a registry) aren't kept.
 */
export function importsOf(
  path: string,
  text: string,
  layout: WorkspaceLayout = NO_WORKSPACES,
): Set<string> {
  const found = relativeImports(path, text);
  const own = layout.dirOf(path);
  for (const match of text.matchAll(BARE_IMPORT)) {
    const spec = match[1];
    if (spec === undefined) continue;
    const dir = layout.packageOf(spec);
    // Its own package by name (a self-import) relates nothing new.
    if (dir !== undefined && dir !== own) found.add(packageKey(dir));
  }
  return found;
}

/**
 * Whether a change to `changed` may have fixed a finding on `path`. Plain code, not the model,
 * decides, and errs on the side of checking:
 *
 * - the same file, or a file in the same directory (a component and its hooks, a handler and
 *   its helpers: the pilot's saved-card fix was in the same feature folder);
 * - either file imports the other by a relative path (`imports`, read at head). The planner's
 *   cross-file pass works on the reviewer's notes, not an import graph, so this reads imports
 *   itself: relative specifiers only, which is what a fix next door usually is. An import that
 *   resolves to an index file counts as one of the files the index re-exports what it takes from
 *   (NIC-2202, `importsThroughIndex`);
 * - (NIC-1201) either file imports, by package name, the workspace package of this repository
 *   the other is in (`layout`): a type file importing `@acme/schemas` and a change anywhere in
 *   `packages/schemas`, as in a monorepo whose API types are built from a schema package.
 */
export function isRelated(
  path: string,
  changed: string,
  imports: ReadonlyMap<string, ReadonlySet<string>>,
  layout: WorkspaceLayout = NO_WORKSPACES,
): boolean {
  if (path === changed) return true;
  if (posix.dirname(path) === posix.dirname(changed)) return true;
  if (
    (imports.get(path)?.has(moduleKey(changed)) ?? false) ||
    (imports.get(changed)?.has(moduleKey(path)) ?? false)
  ) {
    return true;
  }
  const changedPackage = layout.dirOf(changed);
  const pathPackage = layout.dirOf(path);
  return (
    (changedPackage !== undefined &&
      changedPackage !== pathPackage &&
      (imports.get(path)?.has(packageKey(changedPackage)) ?? false)) ||
    (pathPackage !== undefined &&
      changedPackage !== pathPackage &&
      (imports.get(changed)?.has(packageKey(pathPackage)) ?? false))
  );
}

/**
 * The files a finding is in: its own, then those of its other places when it was merged from
 * several reports of one issue (NIC-1220). A change related to any of them may fix it.
 */
export function placesOf(record: Pick<FindingRecord, "path" | "alsoAt">): string[] {
  return [...new Set([record.path, ...(record.alsoAt ?? []).map((place) => place.path)])];
}

const SEVERITY_RANK = { blocking: 0, should_fix: 1, nit: 2 } as const;

/**
 * Where a finding comes in the recheck's order, or undefined when the recheck doesn't check it.
 * New side only:
 *
 * - -1 (NIC-1140): someone said it's fixed, from the CLI or the dashboard: first, whatever its
 *   severity or line. The claim changes only the order (a claimed nit is checked too): it's
 *   picked by the same changed-file rules as the rest, and closes only by the recheck's rules;
 * - 0, 1: open blocking, then open should-fix, with its cited line still there;
 * - 2 to 4 (NIC-1124): open, any severity, nits included, its cited line gone at head
 *   (`lines`: edited or deleted, a committed suggestion among them), so it goes `outdated`
 *   in this run: blocking, should-fix, then nit;
 * - 5 to 7: outdated in an earlier run and still unresolved, its line still gone, by severity
 *   the same way.
 *
 * One outdated earlier whose cited line is back at head (a fix reverted) counts as open: 0 or 1,
 * never a nit. `lines` says, by finding ID, whether its cited line is at head (`lineStates`);
 * without an entry, an open one's is taken to be there and an outdated one's gone.
 */
function tier(record: FindingRecord, lines: LineStates): number | undefined {
  if (record.status !== "open" && record.status !== "outdated") return undefined;
  // A claimed one (NIC-1201): on either side of the diff.
  if (record.fixClaimedAt !== undefined) return -1;
  if (record.side !== "RIGHT") return undefined;
  const severity = SEVERITY_RANK[record.severity];
  if (lineGone(record, lines)) return (record.status === "outdated" ? 5 : 2) + severity;
  return severity < 2 ? severity : undefined;
}

/**
 * Whether an unclaimed finding waited on the recheck limit last run (NIC-1202, `recheck_limit`):
 * it's checked first this run, after claims, by the change since it was raised.
 */
function waited(record: FindingRecord): boolean {
  return record.fixClaimedAt === undefined && record.blocker?.reason === "recheck_limit";
}

/**
 * Whether a finding is one the review body carries on a file the PR doesn't change (NIC-1767, a
 * broken use of a generated file the PR changes): new side, no inline comment, its file none of
 * `changed` (the PR's files by either name, deleted ones too), and its title or body names one of
 * them by its whole path. It stands while its line is at head (NIC-1774); once the PR no longer
 * changes the file it names, it's on a file the PR doesn't change, as any other.
 */
export function isOutsideDiff(
  record: Pick<FindingRecord, "side" | "path" | "title" | "body" | "githubCommentId">,
  changed: ReadonlySet<string>,
): boolean {
  if (record.side !== "RIGHT" || record.githubCommentId !== undefined) return false;
  if (changed.has(record.path)) return false;
  return [...changed].some((path) => namesPath(record.title, path) || namesPath(record.body, path));
}

/** Whether a finding's cited line is at head (`there`) or not (`gone`), by finding ID. */
export type LineStates = ReadonlyMap<string, "there" | "gone">;

/** Whether the finding's cited line is gone at head: it's outdated, or goes outdated now. */
function lineGone(record: FindingRecord, lines: LineStates): boolean {
  return (lines.get(record.id) ?? (record.status === "outdated" ? "gone" : "there")) === "gone";
}

/**
 * Whether each open or outdated new-side finding's cited line is at head (NIC-1124): followed
 * from the commit it was raised at, renames included, as the post step follows it. An open one
 * whose line is gone goes `outdated` in this run; an outdated one whose line is back is open
 * again. One whose lines can't be followed (its commit is gone) has no entry: the post step
 * can't place it either, so the recheck leaves it out.
 */
async function lineStates(
  repo: Repo,
  records: readonly FindingRecord[],
  headSha: string,
  /**
   * The files the PR changes that head has (from its merge base, deleted ones left out), as the
   * post step reads them: one whose file isn't among them can't be reviewed, so post marks it
   * outdated and never closes it. It gets no entry. Undefined: not read, every file counts.
   */
  prFiles: ReadonlySet<string> | undefined,
  /**
   * Every file the PR changes, by either name, deleted ones too: one outside the diff
   * (`isOutsideDiff`, NIC-1774) whose line is at head gets an entry, as post keeps it standing.
   */
  changed: ReadonlySet<string> | undefined,
  log: (message: string, fields?: Record<string, unknown>) => void,
  /** Filled in with the commits whose lines couldn't be followed. */
  unfollowed?: Set<string>,
): Promise<Map<string, "there" | "gone">> {
  const states = new Map<string, "there" | "gone">();
  const tracked = records.filter(
    (record) =>
      record.side === "RIGHT" && (record.status === "open" || record.status === "outdated"),
  );
  const inPr = (path: string) => prFiles === undefined || prFiles.has(path);
  for (const [sha, group] of Map.groupBy(tracked, (record) => record.raisedAtSha)) {
    let moved: (LineRef | undefined)[];
    try {
      moved =
        sha === headSha
          ? group.map((record) => ({ path: record.path, line: record.line }))
          : await trackLines(
              repo,
              sha,
              headSha,
              group.map((record) => ({ path: record.path, line: record.line })),
            );
    } catch (error) {
      // Not followed: these get no entry, and aren't rechecked.
      unfollowed?.add(sha);
      log("findings not rechecked: their lines can't be followed", {
        sha,
        dropped: group.length,
        error: error instanceof Error ? error.message : String(error),
      });
      continue;
    }
    for (const [i, record] of group.entries()) {
      const place = moved[i];
      // An open one outside the diff whose line is there (NIC-1774); post follows no outdated one.
      const outside =
        place !== undefined &&
        record.status === "open" &&
        changed !== undefined &&
        isOutsideDiff(record, changed);
      if (!outside && !inPr(place?.path ?? record.path)) continue;
      states.set(record.id, place === undefined ? "gone" : "there");
    }
  }
  return states;
}

/** The paths `git diff --name-only -z` printed: without `-z`, git quotes some (NIC-1737). */
function names(text: string): string[] {
  return text.split("\0").filter((name) => name !== "");
}

/** Those of `paths` changed in `range` that git doesn't take for binary. None if git fails. */
async function textFiles(repo: Repo, range: string, paths: string[]): Promise<Set<string>> {
  if (paths.length === 0) return new Set();
  const only = paths.map((path) => `:(literal)${path}`);
  const text = await repo
    .git(["diff", "--numstat", "-z", "--no-renames", range, "--", ...only])
    .catch(() => "");
  // Each line is `added<TAB>removed<TAB>path`, with `-` for both counts of a binary file.
  return new Set(names(text).flatMap((line) => /^\d+\t\d+\t(.+)$/s.exec(line)?.[1] ?? []));
}

/** A file's text at head, for its imports: undefined when it's missing or too large to read. */
async function headText(repo: Repo, headSha: string, path: string): Promise<string | undefined> {
  try {
    // The blob's size in bytes first, so a large file is never read.
    const size = Number((await repo.git(["cat-file", "-s", `${headSha}:${path}`])).trim());
    if (!Number.isFinite(size) || size > MAX_IMPORT_BYTES) return undefined;
    return await repo.git(["show", `${headSha}:${path}`]);
  } catch {
    return undefined;
  }
}

/**
 * The findings an incremental review checks again, in the order they're checked (see
 * `rankRechecks`), at most `limit`. An open blocking or should-fix finding whose line is there
 * counts when its file is related to a changed one (`isRelated`); one whose cited line is gone
 * (NIC-1124: see `lines`) when its own file changed, since only a review of that file can close
 * it, or a lockfile it names did (NIC-2271). Pure: `imports` has each relevant file's imports at head (`importsOf`), and `layout` the
 * repository's workspace packages (NIC-1201).
 *
 * A claimed one (someone said it's fixed, NIC-1140) is picked whenever anything changed since it
 * was raised (`sinceRaised`, by the commit it was raised at; `changed` when that isn't known),
 * whatever its file: the fix may be anywhere (NIC-1201, a schema change fixing generated
 * types). That can't close it on an unrelated push: a claimed finding closes only when the
 * verdict names the changed file that holds its fix (`fixedByRecheck`).
 */
export function selectRechecks(
  records: readonly FindingRecord[],
  changed: readonly string[],
  imports: ReadonlyMap<string, ReadonlySet<string>>,
  limit: number = MAX_RECHECKS_PER_RUN,
  raisedAt: ReadonlyMap<string, number> = new Map(),
  lines: LineStates = new Map(),
  options: {
    layout?: WorkspaceLayout;
    sinceRaised?: ReadonlyMap<string, readonly string[]>;
    /** Where each claimed finding's fix may be named (`recheckJob`'s rule); wins over `sinceRaised`. */
    claimFiles?: (record: FindingRecord) => readonly string[];
    /**
     * For one that waited on the recheck limit last run (NIC-1202): the related files changed
     * since it was raised. Any of them picks it, whatever changed since the last review.
     */
    waitedFiles?: (record: FindingRecord) => readonly string[];
    /**
     * A changed file the finding names as where its fix is (`recheckJob`'s `namesFix`, NIC-1774,
     * NIC-2271): it's related to that file, whatever the imports say, its cited line gone or not.
     */
    namesFix?: (record: FindingRecord, path: string) => boolean;
  } = {},
): FindingRecord[] {
  if (limit <= 0) return [];
  const layout = options.layout ?? NO_WORKSPACES;
  const affected = records.filter((record) => {
    if (tier(record, lines) === undefined) return false;
    if (waited(record) && (options.waitedFiles?.(record).length ?? 0) > 0) return true;
    if (record.fixClaimedAt !== undefined) {
      // The same rule that names where its fix may be, so a claim that can't close takes no slot.
      if (options.claimFiles !== undefined) return options.claimFiles(record).length > 0;
      const since = options.sinceRaised?.get(record.raisedAtSha) ?? changed;
      return (
        claimCandidates(record, since, (path) =>
          placesOf(record).some((at) => isRelated(at, path, imports, layout)),
        ).length > 0
      );
    }
    if (lineGone(record, lines)) {
      return changed.some(
        (path) => placesOf(record).includes(path) || options.namesFix?.(record, path) === true,
      );
    }
    return changed.some(
      (path) =>
        placesOf(record).some((at) => isRelated(at, path, imports, layout)) ||
        options.namesFix?.(record, path) === true,
    );
  });
  return rankRechecks(affected, limit, raisedAt, lines);
}

/**
 * Findings in the order they're checked: open blocking, then open should-fix, then those whose
 * cited line this run's head no longer has (NIC-1124, see `lines`: blocking, should-fix, then
 * nit), then those outdated by an earlier run (the same way); within each, oldest first by
 * `raisedAt` (seconds by SHA; a commit without one sorts last), then in the order given, at most
 * `limit`. Others are left out (see `tier`). Pure. A full review (NIC-1123) picks this way from
 * the findings whose change it can see (see `recheckJob`). One the limit kept out last run
 * (NIC-1202, its `blocker` is `recheck_limit`) comes right after the claims, so it's checked first.
 */
export function rankRechecks(
  records: readonly FindingRecord[],
  limit: number = MAX_RECHECKS_PER_RUN,
  raisedAt: ReadonlyMap<string, number> = new Map(),
  lines: LineStates = new Map(),
): FindingRecord[] {
  if (limit <= 0) return [];
  // One the limit kept out last run (NIC-1202) comes right after the claims: "checked first".
  const rank = (record: FindingRecord) =>
    waited(record) ? -0.5 : (tier(record, lines) ?? Infinity);
  const when = (record: FindingRecord) => raisedAt.get(record.raisedAtSha) ?? Infinity;
  return records
    .filter((record) => tier(record, lines) !== undefined)
    .map((record, order) => ({ record, order }))
    .sort((a, b) => {
      const byRank = rank(a.record) - rank(b.record);
      if (byRank !== 0) return byRank;
      const at = when(a.record);
      const bt = when(b.record);
      if (at !== bt) return at < bt ? -1 : 1;
      return a.order - b.order;
    })
    .slice(0, limit)
    .map(({ record }) => record);
}

/**
 * When each commit was made, in seconds, by SHA. Each is read on its own, so one that's gone
 * (force-pushed away) leaves out only itself: its findings sort after the rest.
 */
async function commitTimes(repo: Repo, shas: readonly string[]): Promise<Map<string, number>> {
  const times = new Map<string, number>();
  for (const sha of shas) {
    try {
      const seconds = Number((await repo.git(["show", "-s", "--format=%ct", sha])).trim());
      if (Number.isFinite(seconds)) times.set(sha, seconds);
    } catch {
      // Unread: its findings keep the order they came in, after the dated ones.
    }
  }
  return times;
}

/**
 * Where a full review's recheck measures the change from (NIC-1123): the oldest commit one of
 * `chosen` was raised at that's still in head's history, so the diff covers every fix since any
 * of them; the PR's merge base when none is (a force-push dropped them all); undefined when
 * neither can be read.
 */
export async function fullReviewSince(
  repo: Pick<Repo, "git">,
  chosen: readonly Pick<FindingRecord, "raisedAtSha">[],
  raisedAt: ReadonlyMap<string, number>,
  headSha: string,
  baseSha: string | undefined,
): Promise<string | undefined> {
  const when = (sha: string) => raisedAt.get(sha) ?? Infinity;
  const shas = [...new Set(chosen.map((record) => record.raisedAtSha))]
    .filter((sha) => sha !== headSha)
    .sort((a, b) => when(a) - when(b));
  for (const sha of shas) {
    try {
      await repo.git(["merge-base", "--is-ancestor", sha, headSha]);
      return sha;
    } catch {
      // Not in head's history (force-pushed away, or never fetched): try the next.
    }
  }
  if (baseSha === undefined) return undefined;
  try {
    const base = (await repo.git(["merge-base", baseSha, headSha])).trim();
    return FULL_SHA.test(base) ? base : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Where an old-side finding's cited code is (NIC-1201): its file's base-side name (`basePath`, or
 * its path) at the base it was raised against (`raisedBase` in the post step: the merge base of
 * its commit and today's merge base). Undefined when that can't be read: then nothing is quoted.
 */
async function oldSideOf(
  repo: Repo,
  record: FindingRecord,
  mergeBase: string | undefined,
): Promise<{ path: string; commit: string } | undefined> {
  if (mergeBase === undefined) return undefined;
  try {
    // The base it was raised against, as the post step reads it: its commit's merge base with
    // today's. Never its parent, which in a PR of several commits is an earlier PR commit.
    const commit = (await repo.git(["merge-base", record.raisedAtSha, mergeBase])).trim();
    if (!/^[0-9a-f]{40,64}$/.test(commit)) return undefined;
    return { path: record.basePath ?? record.path, commit };
  } catch {
    return undefined;
  }
}

async function excerptAt(
  repo: Repo,
  record: FindingRecord,
  from: { path: string; commit: string } = { path: record.path, commit: record.raisedAtSha },
) {
  try {
    const text = await repo.git(["show", `${from.commit}:${from.path}`]);
    return codeExcerpt(
      text.split("\n"),
      {
        line: record.line,
        ...(record.startLine === undefined ? {} : { start_line: record.startLine }),
      },
      EXCERPT_CONTEXT,
    );
  } catch {
    return undefined;
  }
}

/**
 * Prose files: never where a code finding's fix is (a README is no fix for a type error).
 * Markup by extension, and the usual prose names whatever their extension. Not `.txt` as such:
 * `requirements.txt` or `CMakeLists.txt` can hold a fix.
 */
// Not `.mdx`: MDX holds code (a README.mdx still counts by its name).
const PROSE_EXTENSION = /\.(?:md|markdown|rst|adoc)$/i;
/** A prose name with no extension, a prose one, or `.txt`: never `Notice.tsx` or `license.go`. */
const PROSE_NAME =
  /^(?:README|CHANGELOG|CHANGES|LICENSE|LICENCE|CONTRIBUTING|NOTICE)(?:\.(?:md|mdx|markdown|rst|adoc|txt))?$/i;

export function isProse(path: string): boolean {
  return PROSE_EXTENSION.test(path) || PROSE_NAME.test(posix.basename(path));
}

/**
 * The files a claimed finding's fix may be named in (NIC-1201): any changed since it was raised,
 * since the fix may be anywhere, except prose files unless the finding is on one itself. Pure.
 */
export function claimFixFiles(path: string, changedSinceRaised: readonly string[]): string[] {
  const prose = isProse(path);
  return changedSinceRaised.filter((changed) => prose || !isProse(changed));
}

/**
 * The files a claimed finding's fix may be named in (`claimFixFiles`), and for a
 * protected-category one (authz, tenant scoping, money, secrets) only those related to its file
 * (`related`): a claim doesn't loosen the protected rule. Pure.
 */
export function claimCandidates(
  record: Pick<FindingRecord, "path" | "ruleCategory">,
  changedSinceRaised: readonly string[],
  related: (path: string) => boolean,
): string[] {
  const files = claimFixFiles(record.path, changedSinceRaised);
  return isProtectedCategory(record.ruleCategory) ? files.filter(related) : files;
}

/**
 * The run's recheck batch, or undefined when there's nothing to check: no commit to measure
 * from, nothing changed, or no finding to pick (see `selectRechecks` and `rankRechecks`). Runs
 * before the checkout is sealed: it reads the commits the findings were raised at. Every commit
 * it passes to git is a full SHA: a finding raised at anything else is left out, and a last
 * review or base that isn't one is taken as unknown.
 */
export async function recheckJob(
  input: Parameters<typeof checkedRecheckJob>[0],
): ReturnType<typeof checkedRecheckJob> {
  const job = await recheckJobAtFullShas(input);
  // NIC-1202: a target's reason comes from its verdict, in the post step. A claim already checked
  // at this head that isn't taken keeps the reason its check gave.
  const { blockers } = input;
  if (blockers !== undefined) {
    for (const target of job?.targets ?? []) blockers.delete(target.findingId);
    for (const record of input.records) {
      if (record.fixClaimedAt !== undefined && record.fixClaimCheckedSha === input.headSha) {
        blockers.delete(record.id);
      }
    }
  }
  return job;
}

async function recheckJobAtFullShas(
  input: Parameters<typeof checkedRecheckJob>[0],
): ReturnType<typeof checkedRecheckJob> {
  if (!FULL_SHA.test(input.headSha)) {
    input.log("findings not rechecked: head isn't a full commit SHA", {});
    return undefined;
  }
  const malformed = input.records.filter((record) => !FULL_SHA.test(record.raisedAtSha));
  if (malformed.length > 0) {
    input.log("findings not rechecked: raised at something that isn't a full commit SHA", {
      findingIds: malformed.map((record) => record.id),
    });
    for (const record of malformed) {
      input.blockers?.set(record.id, { reason: "not_rechecked", detail: "unplaced" });
    }
  }
  const sha = (value: string | undefined) =>
    value !== undefined && FULL_SHA.test(value) ? value : undefined;
  const sinceSha = sha(input.sinceSha);
  const checked = {
    ...input,
    records: input.records.filter((record) => FULL_SHA.test(record.raisedAtSha)),
    sinceSha,
  };
  const baseSha = sha(input.baseSha);
  if (baseSha === undefined) delete checked.baseSha;
  else checked.baseSha = baseSha;
  return checkedRecheckJob(checked);
}

async function checkedRecheckJob(input: {
  repo: Repo;
  records: readonly FindingRecord[];
  /** Findings this run already acts on another way (a reply the judge reads): left out. */
  skip: ReadonlySet<string>;
  sinceSha: string | undefined;
  headSha: string;
  /**
   * The PR's base: files the PR itself changes (from the merge base to head) come first, so a
   * merge of the base branch can't crowd them out of the imports read and the diff.
   */
  baseSha?: string;
  index: number;
  limit?: number;
  /**
   * `full` (NIC-1123): the review reads every file again, so any open blocking or should-fix
   * finding is picked, and the change is measured from when they were raised (`sinceSha` is
   * ignored). Left out: `incremental`.
   */
  mode?: RecheckMode;
  /**
   * File versions earlier recorded reviews read (`RunStore.reviewedFiles`): a claimed finding's
   * fix may be named in one of the PR's files an earlier review read as it is at head.
   */
  reviewedFiles?: readonly FileRecord[];
  /**
   * The files this run's review skips, with why (the prepared plan's `skipped`: `generated`,
   * `lockfile`, `vendored`, …), so the recheck and the review agree. A skipped file's diff is left
   * out of the prompt; a finding on one is told why. Left out: nothing is.
   */
  skipped?: ReadonlyMap<string, string>;
  /**
   * Filled in (NIC-1202) with why each open finding this run considered and didn't take can't
   * close yet, by finding ID. A target gets none: its verdict says, in the post step. One this
   * run didn't consider (nothing new since the last review) gets none either, and keeps its own.
   */
  blockers?: Map<string, FindingBlocker>;
  /**
   * Filled in (NIC-1206) with the findings whose history couldn't be read on this run: their
   * commit's fetch failed, or their lines couldn't be followed to head, or a protected claim
   * couldn't be dated, and their commit isn't known to be gone. What this build says of them may
   * change at the same head, so nothing about them is settled.
   */
  historyUnread?: Set<string>;
  log(message: string, fields?: Record<string, unknown>): void;
}): Promise<(RecheckJob & { prompt: string }) | undefined> {
  const { repo, headSha } = input;
  const mode = input.mode ?? "incremental";
  const limit = input.limit ?? MAX_RECHECKS_PER_RUN;
  const claimed = (record: FindingRecord) => record.fixClaimedAt !== undefined;
  const note = (record: Pick<FindingRecord, "id">, blocker: FindingBlocker) =>
    input.blockers?.set(record.id, blocker);
  // Every one of `among` not noted yet, with `blocker`: what an early return leaves them at.
  const rest = (among: readonly FindingRecord[], blocker: FindingBlocker) => {
    for (const record of among) if (input.blockers?.has(record.id) !== true) note(record, blocker);
  };
  // A claim already checked at this head without settling (NIC-1201) isn't taken again until
  // something changes (a push, or a new claim): this run sees the finding as unclaimed.
  const records: FindingRecord[] = input.records.map((record) => {
    if (record.fixClaimedAt === undefined || record.fixClaimCheckedSha !== headSha) return record;
    const rest = { ...record };
    delete rest.fixClaimedAt;
    delete rest.fixClaimCheckedSha;
    return rest;
  });
  // Nothing new since the last review: only a claimed finding (NIC-1201) still has something to
  // check, the change since it was raised.
  const noSince =
    mode === "incremental" && (input.sinceSha === undefined || input.sinceSha === headSha);
  // Our open and outdated new-side findings: nits too, as one whose line went may be fixed. A
  // claimed one on either side (NIC-1201). One the limit kept out last run (NIC-1202) is still
  // owed its check when nothing new came since.
  const tracked = records.filter(
    (record) =>
      (record.side === "RIGHT" || claimed(record)) &&
      (record.status === "open" || record.status === "outdated") &&
      !input.skip.has(record.id) &&
      (!noSince || claimed(record) || waited(record)),
  );
  // Why the others weren't taken (NIC-1202). With nothing new since the last review, an unclaimed
  // one wasn't considered: it keeps what it has.
  for (const record of records) {
    if (record.status !== "open" && record.status !== "outdated") continue;
    if (input.skip.has(record.id)) note(record, { reason: "not_rechecked", detail: "reply" });
    else if (record.side !== "RIGHT" && !claimed(record)) {
      note(record, { reason: "not_rechecked", detail: "old_side" });
    }
  }
  if (tracked.length === 0) return undefined;
  // The commits the findings were raised at: for their order, the code they cited, whether their
  // line is still there and, on a full review, where the change is measured from.
  const trackedShas = [...new Set(tracked.map((record) => record.raisedAtSha))];
  // A commit that isn't here after its fetch failed is unread, not gone (NIC-1201). The fetch
  // already tolerates commits that are gone, so a failure is the network, auth, or a SHA it
  // refused. Only for that last are the commits fetched one by one, so the bad one alone counts;
  // on any other error (or at the first while retrying) every one left counts as unread.
  const fetchFailedFor = new Set<string>();
  const badSha = (error: unknown) =>
    error instanceof Error && /Not a full commit SHA/.test(error.message);
  try {
    await repo.fetchCommits(trackedShas);
  } catch (error) {
    if (badSha(error)) {
      for (const [i, sha] of trackedShas.entries()) {
        try {
          await repo.fetchCommits([sha]);
        } catch (retry) {
          fetchFailedFor.add(sha);
          if (!badSha(retry)) {
            for (const rest of trackedShas.slice(i + 1)) fetchFailedFor.add(rest);
            break;
          }
        }
      }
    } else {
      for (const sha of trackedShas) fetchFailedFor.add(sha);
    }
    // An excerpt that can't be read is left out; the recheck opens the file at head.
  }
  // The PR's own changed files (from its merge base): to put first, and those head has, which
  // are the only ones a review reads.
  const prDiff = (...flags: string[]) =>
    input.baseSha === undefined
      ? Promise.resolve(undefined)
      : repo
          .git([
            "diff",
            "--name-only",
            "-z",
            "--no-renames",
            ...flags,
            `${input.baseSha}...${headSha}`,
          ])
          .then((text) => new Set(names(text)))
          .catch(() => undefined);
  const theirs = await prDiff();
  const prFiles = await prDiff("--diff-filter=d");
  // Whether each one's cited line is at head (NIC-1124), on a file the PR still changes. One
  // that can't be followed (its commit is gone), or whose file the PR no longer changes, is left
  // out: the post step can't place it or review its file, so nothing could close it. A claimed
  // one (NIC-1201) stays in: its fix may be in another file, which the verdict must name.
  const unfollowed = new Set<string>();
  const lines = await lineStates(
    repo,
    tracked,
    headSha,
    prFiles,
    theirs,
    (message, fields) => input.log(message, fields),
    unfollowed,
  );
  // A new-side claimed one needs its line followed too: one whose file the PR no longer changes
  // can't be placed by the post step, so nothing could close it. An old-side one has no place at
  // head to follow.
  const candidates = tracked.filter(
    (record) =>
      ((claimed(record) && record.side === "LEFT") || lines.has(record.id)) &&
      tier(record, lines) !== undefined,
  );
  // Why the rest of them can't be taken (NIC-1202): no place at head, or a nit whose line is there.
  for (const record of tracked) {
    if (candidates.includes(record)) continue;
    note(
      record,
      (claimed(record) && record.side === "LEFT") || lines.has(record.id)
        ? { reason: "not_rechecked", detail: "nit" }
        : { reason: "not_rechecked", detail: "unplaced" },
    );
  }
  // Whether each commit a finding was raised at is in head's history: for a claimed one, and on
  // a full review. One that isn't (force-pushed away) diffs against head with whatever a rebase
  // brought in from the base.
  // Known only when the commit is here and git answered: one it couldn't (a fetch failure, a
  // shallow clone) has no entry, and its claim is kept.
  const inHistory = new Map<string, boolean>();
  // Also those whose lines couldn't be followed: whether their commit is gone (NIC-1206).
  const historyShas = [
    ...new Set([
      ...candidates
        .filter((record) => mode === "full" || claimed(record) || waited(record))
        .map((record) => record.raisedAtSha),
      ...unfollowed,
    ]),
  ];
  // When git can't say which commits are here, nothing is known about them: their claims are
  // checked against the merge base, and not marked checked (`historyUnread`).
  let present: Set<string>;
  let presentKnown = true;
  try {
    present = await repo.hasCommits(historyShas);
  } catch (error) {
    presentKnown = false;
    present = new Set();
    input.log("findings' commits can't be listed: claims are checked against the merge base", {
      error: error instanceof Error ? error.message : String(error),
    });
  }
  for (const sha of historyShas) {
    if (sha === headSha) {
      inHistory.set(sha, true);
      continue;
    }
    if (!present.has(sha)) {
      input.log(
        !presentKnown || fetchFailedFor.has(sha)
          ? "finding's commit can't be found or fetched: its history can't be read on this run"
          : "finding's commit isn't here: a force-push took it from the remote",
        { sha },
      );
      continue;
    }
    try {
      // Its merge base with head is itself when it's in head's history; exit 1 (no output):
      // no shared history at all. Any other failure throws.
      const base = (await repo.git(["merge-base", sha, headSha], { okExitCodes: [1] })).trim();
      inHistory.set(sha, base === sha);
    } catch (error) {
      input.log("finding's history can't be read on this run", {
        sha,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  // A claim is never dropped or held over history (NIC-1201). One whose commit isn't known to be
  // in head's history (a force-push or rebase took it, it isn't here, or git couldn't say) is
  // checked against the PR's merge base, and closes only on a named fix file a review read
  // (`RecheckEntry.fromMergeBase`). A protected or prompt-injection one can't be dated against
  // the merge base at all: this run sees it as unclaimed, so the finding is still rechecked by
  // the rules for any finding, and its claim stays for a head that has its commit.
  const strict = (record: FindingRecord) =>
    isProtectedCategory(record.ruleCategory) || record.ruleCategory === INJECTION_CATEGORY;
  // Its claim is held aside (`RecheckEntry.claimHeldAt`), so the post step can still clear it.
  const held = new Map<string, string>();
  const open = candidates.flatMap((record) => {
    if (!claimed(record) || !strict(record) || inHistory.get(record.raisedAtSha) === true) {
      return [record];
    }
    const unclaimed = { ...record };
    delete unclaimed.fixClaimedAt;
    delete unclaimed.fixClaimCheckedSha;
    // Its claim can't be checked on this run whatever else happens to it (NIC-1202).
    note(record, { reason: "claim_unverifiable", detail: "commit_not_in_history" });
    if (!lines.has(record.id) || tier(unclaimed, lines) === undefined) return [];
    held.set(record.id, record.fixClaimedAt as string);
    return [unclaimed];
  });
  const fromMergeBase = new Set(
    open
      .filter((record) => claimed(record) && inHistory.get(record.raisedAtSha) !== true)
      .map((record) => record.id),
  );
  // Its commit isn't in head's history, or isn't here at all: for the prompt's wording, and
  // (NIC-1202) for a protected finding's reason that no fix can close it.
  const commitGone = (record: FindingRecord) =>
    inHistory.get(record.raisedAtSha) === false ||
    (presentKnown &&
      !fetchFailedFor.has(record.raisedAtSha) &&
      record.raisedAtSha !== headSha &&
      !present.has(record.raisedAtSha));
  // Git couldn't say where its commit is (listing failed, its fetch failed, or merge-base
  // threw): a later run may (NIC-1202).
  const historyUnread = (record: FindingRecord) =>
    record.raisedAtSha !== headSha && !inHistory.has(record.raisedAtSha) && !commitGone(record);
  // What this build couldn't read (NIC-1206): a failed fetch, lines not followed to head, or a
  // claim it couldn't date, unless its commit is known to be gone, which no later run at this
  // head reads otherwise.
  for (const record of tracked) {
    const sha = record.raisedAtSha;
    const undated = claimed(record) && strict(record) && inHistory.get(sha) !== true;
    if (
      fetchFailedFor.has(sha) ||
      ((unfollowed.has(sha) || undated) && !commitGone(record) && sha !== headSha)
    ) {
      input.historyUnread?.add(record.id);
    }
  }
  if (open.length === 0) return undefined;
  const raisedAt = await commitTimes(repo, [
    ...new Set([
      ...open.map((record) => record.raisedAtSha),
      ...(input.sinceSha === undefined || noSince ? [] : [input.sinceSha]),
    ]),
  ]);
  // The PR's own first; what only a merge of the base brought in after.
  const ownFirst = (paths: readonly string[]) =>
    theirs === undefined
      ? [...paths]
      : [...paths.filter((path) => theirs.has(path)), ...paths.filter((path) => !theirs.has(path))];
  const changedSince = async (sha: string) => {
    // A merge base read from git is checked here too: no commit reads as an option.
    if (!FULL_SHA.test(sha)) throw new Error(`Not a full commit SHA: ${JSON.stringify(sha)}`);
    // Not again for one whose fetch already failed; a failure here leaves the diff to say.
    if (!fetchFailedFor.has(sha)) {
      await repo.fetchCommits([sha]).catch((error: unknown) =>
        input.log("commit not fetched: its change is read from what's here", {
          sha,
          error: error instanceof Error ? error.message : String(error),
        }),
      );
    }
    return ownFirst(
      names(
        await repo.git([
          "diff",
          "--name-only",
          "-z",
          "--no-renames",
          "--end-of-options",
          sha,
          headSha,
        ]),
      ),
    );
  };
  // The repository's workspace packages at head (NIC-1201): a bare import of one relates files.
  const layout = await readWorkspaces(repo, headSha);
  // Imports at head, read once per file.
  const imports = new Map<string, Set<string>>();
  const indexOf = indexReader(repo, headSha);
  const readImports = async (paths: Iterable<string>) => {
    for (const path of paths) {
      if (imports.has(path) || !SOURCE_EXTENSIONS.test(path)) continue;
      const text = await headText(repo, headSha, path);
      const found = text === undefined ? new Set<string>() : importsOf(path, text, layout);
      if (text !== undefined) {
        for (const key of await importsThroughIndex(path, text, indexOf)) found.add(key);
      }
      imports.set(path, found);
    }
  };
  // The findings' own files first, so the changed ones can't use up the index files read.
  await readImports(open.flatMap(placesOf));
  const related = (path: string, changedPath: string) =>
    isRelated(path, changedPath, imports, layout);
  // The files the review skips. The first build comes before the plan, so it has none, and goes
  // by the planner's default lockfile names.
  const skipped = input.skipped ?? new Map<string, string>();
  // Not one git takes for binary, which the plan skips as that: the two builds must agree.
  const textLockfiles =
    input.skipped === undefined
      ? await textFiles(
          repo,
          `${input.baseSha}...${headSha}`,
          [...(theirs ?? [])].filter((path) => lockfilePath(path) !== undefined),
        )
      : undefined;
  const isLockfile = (path: string) => textLockfiles?.has(path) ?? skipped.get(path) === "lockfile";
  // A lockfile the PR changes that a finding names by its whole path (NIC-2271): no review reads
  // it, so its diff is shown here and counts as the fix. Never for a protected or
  // prompt-injection finding.
  const namesLockfile = (record: FindingRecord, changedPath: string) =>
    !strict(record) &&
    changedPath !== record.path &&
    theirs?.has(changedPath) === true &&
    isLockfile(changedPath) &&
    (namesPath(record.title, changedPath) || namesPath(record.body, changedPath));
  // An open finding outside the diff (NIC-1774) is related to each changed file it names, the
  // regenerated file it's about among them, even when the review skips that file: that's its fix.
  const namesFix = (record: FindingRecord, changedPath: string) =>
    namesLockfile(record, changedPath) ||
    (record.status === "open" &&
      theirs !== undefined &&
      isOutsideDiff(record, theirs) &&
      (namesPath(record.title, changedPath) || namesPath(record.body, changedPath)));
  // A merged finding (NIC-1220) is related to a change at any of its places.
  const relatedTo = (record: FindingRecord, changedPath: string) =>
    placesOf(record).some((path) => related(path, changedPath)) || namesFix(record, changedPath);
  // What changed since each finding was raised, by that commit: on a full review for every
  // finding, and for a claimed one (NIC-1201) on any review, since its fix may predate the last.
  // One the limit kept out last run (NIC-1202) is measured the same way when its commit is in
  // head's history, so the change it waited with is still in view.
  const waitedOwn = (record: FindingRecord) =>
    waited(record) && record.raisedAtSha !== headSha && inHistory.get(record.raisedAtSha) === true;
  const ownChanged = new Map<string, string[]>();
  // Commits whose change can't be read: their findings say so (NIC-1202).
  const unreadSince = new Set<string>();
  for (const sha of new Set(
    open
      .filter(
        (record) =>
          record.raisedAtSha !== headSha &&
          !fromMergeBase.has(record.id) &&
          (mode === "full" || claimed(record) || waitedOwn(record)),
      )
      .map((record) => record.raisedAtSha),
  )) {
    try {
      ownChanged.set(sha, await changedSince(sha));
    } catch {
      // Its change can't be read: its findings aren't rechecked.
      unreadSince.add(sha);
    }
  }
  // What an early return leaves the findings at (NIC-1202): one whose change since it was raised
  // couldn't be read says so; the rest, that nothing related changed.
  const leftAt = (blocker: FindingBlocker) => {
    rest(
      open.filter((record) => unreadSince.has(record.raisedAtSha)),
      { reason: "not_rechecked", detail: "unreadable" },
    );
    rest(open, blocker);
  };
  const noRelatedChange: FindingBlocker = { reason: "no_related_change" };
  // Those this build's limit keeps out (NIC-1202).
  const pastLimit: string[] = [];
  // A claimed one checked against the merge base: everything the PR changes.
  const sinceRaised = (record: FindingRecord) => {
    if (fromMergeBase.has(record.id)) return ownFirst([...(theirs ?? [])]);
    return record.raisedAtSha === headSha ? [] : (ownChanged.get(record.raisedAtSha) ?? []);
  };
  // The PR's own files changed since a claimed finding was raised (NIC-1201): a file only a merge
  // of the base brought in was never reviewed, so it can't be where the fix is.
  const claimSince = (record: FindingRecord) =>
    sinceRaised(record).filter((path) => theirs === undefined || theirs.has(path));
  await readImports(
    [...new Set(open.filter(claimed).flatMap(claimSince))].slice(0, MAX_IMPORT_FILES),
  );
  // Where a claimed finding's fix may be named: a protected-category one's only in a related file.
  // A file the review skips (generated, a lockfile, vendored) is never where a fix is named, but
  // for one the finding names (`namesFix`).
  const shown = (path: string) => !skipped.has(path);
  // A waited one whose commit isn't known to be in head's history (a rebase took it) is checked
  // against the PR's merge base, as a claim is: everything the PR's own commits change. Not a
  // protected or prompt-injection one: against the merge base, a file that already had the fix
  // would look like one. That one can't close on a fix, and says so (NIC-1202).
  const waitedBase = (record: FindingRecord) =>
    waited(record) &&
    record.raisedAtSha !== headSha &&
    inHistory.get(record.raisedAtSha) !== true &&
    theirs !== undefined &&
    !strict(record);
  // A protected waited one whose commit isn't in head's history. On a full review, known gone, it
  // can't close on any fix; on an incremental one it still can, on a related change since the
  // last review, so it goes by the rules for any finding. When git couldn't say where its commit
  // is, it says so: `recheck_limit` is only for one this run's limit keeps out, or it would hold
  // the front for ever. A held claim keeps its own reason.
  for (const record of open) {
    if (!waited(record) || record.raisedAtSha === headSha || !strict(record)) continue;
    if (held.has(record.id)) continue;
    if (commitGone(record)) {
      if (mode === "full") note(record, { reason: "history_gone" });
    } else if (historyUnread(record)) {
      note(record, { reason: "not_rechecked", detail: "unreadable" });
    }
  }
  // What changed since a waited one was raised (NIC-1202), or since the merge base for one whose
  // commit is gone.
  const waitedSince = (record: FindingRecord): readonly string[] => {
    if (waitedOwn(record)) return sinceRaised(record);
    return waitedBase(record) ? ownFirst([...(theirs ?? [])]) : [];
  };
  // Its related files among them: where its fix may be.
  const waitedAt = open.filter((record) => waitedOwn(record) || waitedBase(record));
  await readImports([...new Set(waitedAt.flatMap(waitedSince))].slice(0, MAX_IMPORT_FILES));
  const waitedFiles = (record: FindingRecord) =>
    waitedSince(record).filter(
      (path) => relatedTo(record, path) && (shown(path) || namesFix(record, path)),
    );
  // A protected or prompt-injection one whose commit isn't in head's history gets none: against
  // the merge base, a file that already had the fix would look like one, as for an unclaimed one.
  const claimFiles = (record: FindingRecord) => {
    // A backstop: such a claim is judged as unclaimed above (`held`), so none reaches here.
    if (strict(record) && inHistory.get(record.raisedAtSha) !== true) return [];
    return claimCandidates(record, claimSince(record), (path) => relatedTo(record, path)).filter(
      (path) => shown(path) || namesFix(record, path),
    );
  };
  // A full review (NIC-1123) picks with no related-file filter, but only findings with a change
  // to look at: raised before head, with their file or a related one changed since the commit
  // each was raised at (a claimed one: any file). One with nothing changed since has nothing that
  // could have fixed it.
  let picked: FindingRecord[] | undefined;
  if (mode === "full") {
    const pool = open.filter((record) => record.raisedAtSha !== headSha);
    await readImports([...new Set([...ownChanged.values()].flat())].slice(0, MAX_IMPORT_FILES));
    const eligible = rankRechecks(
      pool.filter((record) =>
        claimed(record)
          ? claimFiles(record).length > 0
          : sinceRaised(record).some((path) => relatedTo(record, path)),
      ),
      Infinity,
      raisedAt,
      lines,
    );
    picked = eligible.slice(0, Math.max(0, limit));
    // Past the limit (NIC-1202): taken first next run.
    for (const record of eligible.slice(picked.length)) {
      note(record, { reason: "recheck_limit" });
      pastLimit.push(record.id);
    }
    if (picked.length === 0) {
      leftAt(noRelatedChange);
      return undefined;
    }
  }
  // What `changed` is measured from: the last review, or on a full review the oldest chosen
  // finding's commit.
  let changedFrom: string | undefined;
  if (picked !== undefined) {
    changedFrom = await fullReviewSince(repo, picked, raisedAt, headSha, input.baseSha);
  } else if (!noSince) {
    changedFrom = input.sinceSha;
  }
  const unreadable: FindingBlocker = { reason: "not_rechecked", detail: "unreadable" };
  // No recheck after all, once the limit has cut some: they weren't kept out by anything that
  // ran, so they aren't owed the front of the next run (NIC-1202).
  const giveUp = (blocker: FindingBlocker) => {
    for (const id of pastLimit) note({ id }, blocker);
    pastLimit.length = 0;
    leftAt(blocker);
    return undefined;
  };
  if (picked !== undefined && changedFrom === undefined) {
    input.log("findings not rechecked: no commit to measure the change from", { mode });
    return giveUp(unreadable);
  }
  let changed: string[] = [];
  if (changedFrom !== undefined) {
    try {
      changed = await changedSince(changedFrom);
    } catch (error) {
      input.log("findings not rechecked: the change since the last review is unreadable", {
        mode,
        error: error instanceof Error ? error.message : String(error),
      });
      return giveUp(unreadable);
    }
  }
  // Only what the commits may have fixed is rechecked: nothing changed, nothing to recheck (a
  // claimed one goes by what changed since it was raised, as does one the limit kept out last
  // run, NIC-1202).
  const claimToCheck = (record: FindingRecord) => claimed(record) && claimFiles(record).length > 0;
  const waitedToCheck = (record: FindingRecord) => waitedFiles(record).length > 0;
  if (changed.length === 0 && !open.some(claimToCheck) && !open.some(waitedToCheck)) {
    return giveUp(noRelatedChange);
  }
  // Imports at head of the changed files; the findings' own are read above.
  await readImports(changed.slice(0, MAX_IMPORT_FILES));
  let selected = picked;
  if (selected === undefined) {
    const eligible = selectRechecks(open, changed, imports, Infinity, raisedAt, lines, {
      layout,
      claimFiles,
      waitedFiles,
      namesFix,
    });
    selected = eligible.slice(0, Math.max(0, limit));
    // Past the limit (NIC-1202): taken first next run.
    for (const record of eligible.slice(selected.length)) {
      note(record, { reason: "recheck_limit" });
      pastLimit.push(record.id);
    }
  }
  if (selected.length === 0) {
    leftAt(noRelatedChange);
    return undefined;
  }
  // The PR's merge base today: for old-side excerpts, and for claimed findings checked against it.
  let mergeBase: Promise<string | undefined> | undefined;
  const todaysMergeBase = () => {
    mergeBase ??=
      input.baseSha === undefined
        ? Promise.resolve(undefined)
        : repo.git(["merge-base", input.baseSha, headSha]).then(
            (text) => (FULL_SHA.test(text.trim()) ? text.trim() : undefined),
            () => undefined,
          );
    return mergeBase;
  };
  // Where each claimed finding's own diff starts (NIC-1201): the commit it was raised at, or the
  // merge base when that isn't in head's history. Unclaimed findings keep the main diff, from
  // the last review (or, on a full review, the oldest chosen finding's commit).
  const claimFrom = new Map<string, string>();
  for (const record of selected.filter(claimed)) {
    const from = fromMergeBase.has(record.id) ? await todaysMergeBase() : record.raisedAtSha;
    if (from !== undefined) claimFrom.set(record.id, from);
  }
  // One the limit kept out last run (NIC-1202) gets its own diff too, from where it was raised,
  // when that holds a related change: the change it waited with may predate the last review.
  // One whose commit a rebase took starts at the merge base; when that can't be read, it has no
  // section, and goes by the main diff.
  const waitedFromBase = new Set<string>();
  for (const record of selected.filter(waitedToCheck)) {
    const from = waitedBase(record) ? await todaysMergeBase() : record.raisedAtSha;
    if (from === undefined) continue;
    claimFrom.set(record.id, from);
    if (waitedBase(record)) waitedFromBase.add(record.id);
  }
  // Checked against the merge base: a claim whose commit isn't in head's history, or a waited one.
  const fromBase = (record: FindingRecord) =>
    fromMergeBase.has(record.id) || waitedFromBase.has(record.id);
  // A claim with no commit to start its diff from (its merge base can't be read) isn't checked
  // this run: shown no diff, nothing could close it fairly. It stays, unmarked, for a run that can.
  const chosen = selected.filter((record) => !claimed(record) || claimFrom.has(record.id));
  if (chosen.length < selected.length) {
    input.log("fix claims wait: the merge base their diff starts at can't be read", {
      findingIds: selected.filter((record) => !chosen.includes(record)).map((r) => r.id),
    });
    for (const record of selected) {
      if (!chosen.includes(record)) {
        note(record, { reason: "claim_unverifiable", detail: "merge_base_unread" });
      }
    }
  }
  // Nothing left to check: what the limit cut waited on nothing.
  if (chosen.length === 0) return giveUp(unreadable);
  leftAt(noRelatedChange);
  const claimedChosen = chosen.filter(claimed);
  // Unclaimed ones with a diff of their own: those the limit kept out last run (NIC-1202).
  const waitedChosen = chosen.filter((record) => !claimed(record) && claimFrom.has(record.id));
  const sinceSha = changedFrom ?? claimFrom.values().next().value;
  if (sinceSha === undefined) {
    input.log("findings not rechecked: no commit to measure the change from", { mode });
    for (const record of chosen) note(record, unreadable);
    return giveUp(unreadable);
  }
  // The changed files a finding's fix could be in: since the last review on an incremental
  // review; on a full review since the commit that finding was raised at, so a protected
  // finding's fix is never a file changed before it was raised. When that commit isn't in head's
  // history, its diff to head holds the base's changes too: a protected finding gets none (so it
  // can't close on this run), any other the change since `changedFrom`. A claimed one may have its
  // fix in any of the PR's own files changed since it was raised (or, when that commit is gone,
  // that the PR changes), related or not unless it's protected: the verdict must name it
  // (`fixedByRecheck`).
  // Unclaimed protected ones on a full review whose commit isn't in head's history: no file
  // counts for their fix, so their reason says that, not "name the fix" (NIC-1202).
  // Known gone, or git couldn't say: only the first is for good.
  const protectedOffHistory = (record: FindingRecord) =>
    !claimed(record) &&
    !waitedChosen.includes(record) &&
    picked !== undefined &&
    inHistory.get(record.raisedAtSha) !== true &&
    isProtectedCategory(record.ruleCategory);
  const historyGone = (record: FindingRecord) => protectedOffHistory(record) && commitGone(record);
  const historyUnknown = (record: FindingRecord) =>
    protectedOffHistory(record) && historyUnread(record);
  const relatedOf = (record: FindingRecord) => {
    if (claimed(record)) return claimFiles(record);
    if (waitedChosen.includes(record)) return waitedFiles(record);
    let from: readonly string[] = changed;
    if (picked !== undefined && inHistory.get(record.raisedAtSha) === true) {
      from = sinceRaised(record);
    } else if (protectedOffHistory(record)) {
      input.log("protected finding can't close on this run: its commit isn't in head's history", {
        findingId: record.id,
        raisedAtSha: record.raisedAtSha,
      });
      return [];
    }
    return from.filter(
      (path) => relatedTo(record, path) && (shown(path) || namesFix(record, path)),
    );
  };
  // The diffs in the prompt, in an order the budget can't turn against a fix (NIC-1124,
  // NIC-1201). A file the review skips (`skipped`: generated, a lockfile, vendored) is never
  // shown: its diff is no fix, and a large one would crowd the fix out. But for a lockfile a
  // chosen finding names (NIC-2271): it's read after everything else, and shown whole or not at all.
  const namedLockfile = (path: string) => chosen.some((record) => namesLockfile(record, path));
  const isOwn = (path: string) => theirs === undefined || theirs.has(path);
  const unclaimedChosen = chosen.filter((record) => !claimed(record));
  // Each diff to read: its section (`main`, or the commit a claimed finding's diff starts at),
  // and how soon it's read: 0, a chosen finding's own file (on a full review, when its cited line
  // is gone, or claimed: NIC-1124); 1, a file related to a chosen finding; 2, a claimed finding's
  // other candidate files; 3, the rest of the PR's own files on a full review; 4, what only a
  // merge of the base changed; 5, a lockfile a chosen finding names.
  const wanted: { section: string; path: string; rank: number }[] = [];
  // One diff per file and commit: a claim's section that starts where the main diff does doesn't
  // show a file the main diff already has.
  const fromOf = (section: string) => (section === "main" ? changedFrom : section);
  const want = (section: string, path: string, soonest: number) => {
    const lockfile = namedLockfile(path);
    if (!shown(path) && !lockfile) return;
    const rank = lockfile ? 5 : soonest;
    // Already wanted from the same commit: one entry, at the sooner of the two ranks.
    const same = wanted.find((w) => fromOf(w.section) === fromOf(section) && w.path === path);
    if (same !== undefined) same.rank = Math.min(same.rank, rank);
    else wanted.push({ section, path, rank });
  };
  // No main diff when every chosen finding is claimed: each has its own section.
  const mainDiff = changedFrom !== undefined && unclaimedChosen.length > 0;
  if (mainDiff) {
    for (const path of changed) {
      const own = unclaimedChosen.some(
        (record) =>
          placesOf(record).includes(path) && (picked !== undefined || lineGone(record, lines)),
      );
      const near = unclaimedChosen.some((record) => relatedTo(record, path));
      if (!isOwn(path)) {
        if (own || near || picked !== undefined) want("main", path, 4);
      } else if (own) want("main", path, 0);
      else if (near) want("main", path, 1);
      else if (picked !== undefined) want("main", path, 3);
    }
  }
  // A claim whose diff starts where the main diff does is read in the main diff, not a section
  // of its own: the two would show the same commits.
  const inMain = (from: string) => mainDiff && from === changedFrom;
  for (const record of claimedChosen) {
    const from = claimFrom.get(record.id);
    if (from === undefined) continue;
    const section = inMain(from) ? "main" : from;
    for (const at of placesOf(record)) if (claimSince(record).includes(at)) want(section, at, 0);
    for (const path of claimFiles(record)) {
      want(section, path, relatedTo(record, path) ? 1 : 2);
    }
  }
  // A waited one's own section (NIC-1202): its file and the related files changed since raised.
  for (const record of waitedChosen) {
    const from = claimFrom.get(record.id);
    if (from === undefined) continue;
    const section = inMain(from) ? "main" : from;
    for (const at of placesOf(record)) if (waitedSince(record).includes(at)) want(section, at, 0);
    for (const path of waitedFiles(record)) want(section, path, 1);
  }
  const order = wanted.map((w, i) => ({ ...w, i })).sort((a, b) => a.rank - b.rank || a.i - b.i);
  const read = new Map<string, Map<string, string>>();
  let budget = MAX_DIFF_CHARS;
  let cut = false;
  for (const { section, path } of order) {
    if (budget <= 0) {
      cut = true;
      break;
    }
    const from = section === "main" ? (changedFrom as string) : section;
    try {
      // Its headers name the file as the verdict must: unquoted (NIC-1737).
      let text = await repo.git([
        "-c",
        "core.quotePath=false",
        "diff",
        "--no-color",
        "--no-ext-diff",
        from,
        headSha,
        "--",
        path,
      ]);
      if (text.length > budget) {
        cut = true;
        // A lockfile is shown whole or not at all.
        if (namedLockfile(path)) continue;
        text = text.slice(0, budget);
      }
      budget -= text.length;
      const sectionDiffs = read.get(section) ?? new Map<string, string>();
      sectionDiffs.set(path, text);
      read.set(section, sectionDiffs);
    } catch {
      // A file whose diff can't be read is left out; the recheck can open it.
    }
  }
  // Each section in the order its files were wanted (the PR's own files first).
  const render = (section: string) => {
    const diffs = read.get(section);
    if (diffs === undefined) return "";
    return wanted
      .filter((w) => w.section === section && diffs.has(w.path))
      .map((w) => diffs.get(w.path) as string)
      .join("");
  };
  const leftOut = "\n… (the rest of the diff is left out: open the files to read it)";
  // Of a claimed finding's candidate files, those an earlier recorded review read in full as
  // they are at head (NIC-1201): a verdict naming one counts though this run doesn't read it.
  const readInFull = new Map<string, Set<string>>();
  for (const file of input.reviewedFiles ?? []) {
    if (file.depth !== "full") continue;
    readInFull.set(file.path, (readInFull.get(file.path) ?? new Set()).add(file.blobSha));
  }
  const readBefore = async (paths: readonly string[]) => {
    const out: string[] = [];
    for (const path of paths) {
      const blobs = readInFull.get(path);
      if (blobs === undefined) continue;
      try {
        if (blobs.has((await repo.git(["rev-parse", `${headSha}:${path}`])).trim())) out.push(path);
      } catch {
        // Not at head: not read as it is.
      }
    }
    return out;
  };
  const targets: (RecheckTarget & { entry: RecheckEntry })[] = [];
  for (const [i, record] of chosen.entries()) {
    const id = `F${i + 1}`;
    // An old-side line (NIC-1201) cites the base's version of the file, by its base-side name: the
    // excerpt comes from there, so the recheck sees the code that was removed.
    let oldSide: { path: string; commit: string } | undefined;
    let excerpt: Awaited<ReturnType<typeof excerptAt>>;
    if (record.side === "LEFT") {
      oldSide = await oldSideOf(repo, record, await todaysMergeBase());
      if (oldSide !== undefined) excerpt = await excerptAt(repo, record, oldSide);
    } else {
      excerpt = await excerptAt(repo, record);
    }
    // Where its diff is: a lockfile it names counts only when that shows it (NIC-2271).
    const from = claimFrom.get(record.id);
    const diffs = read.get(from === undefined || inMain(from) ? "main" : from);
    const candidateFiles = relatedOf(record);
    const named = candidateFiles.filter((path) => namesLockfile(record, path));
    const lockfiles = named.filter((path) => diffs?.has(path) === true);
    const related = candidateFiles.filter(
      (path) => !named.includes(path) || lockfiles.includes(path),
    );
    const reviewedBefore = claimed(record) ? await readBefore(related) : [];
    const skipReason = skipped.get(record.path);
    targets.push({
      id,
      severity: record.severity,
      ruleCategory: record.ruleCategory,
      title: record.title,
      body: record.body,
      path: record.path,
      line: record.line,
      ...(record.startLine === undefined ? {} : { startLine: record.startLine }),
      raisedAtSha: record.raisedAtSha,
      ...(excerpt === undefined ? {} : { excerpt }),
      ...(excerpt !== undefined && oldSide !== undefined ? { excerptFrom: oldSide } : {}),
      ...(record.side === "LEFT" ? { oldSide: true } : {}),
      ...(claimed(record) ? { nameTheFix: true } : {}),
      ...(lineGone(record, lines) && record.side === "RIGHT" ? { citedLineChanged: true } : {}),
      ...((picked !== undefined || claimed(record)) && commitGone(record)
        ? { raisedCommitGone: true }
        : {}),
      ...(skipReason === undefined ? {} : { fileSkipped: skipReason }),
      // NIC-1220: the same issue's other places, all checked.
      ...(record.alsoAt === undefined || record.alsoAt.length === 0
        ? {}
        : {
            alsoAt: record.alsoAt.map((place) => ({
              path: place.path,
              line: place.line,
              ...(place.start_line === undefined ? {} : { startLine: place.start_line }),
              ...(place.side === "LEFT" ? { oldSide: true } : {}),
            })),
          }),
      entry: {
        id,
        findingId: record.id,
        fingerprint: record.fingerprint,
        path: record.path,
        ruleCategory: record.ruleCategory,
        severity: record.severity,
        ...(record.githubCommentId === undefined
          ? {}
          : { githubCommentId: record.githubCommentId }),
        related,
        ...(placesOf(record).length > 1
          ? { alsoIn: placesOf(record).filter((path) => path !== record.path) }
          : {}),
        ...(lockfiles.length > 0 ? { lockfiles } : {}),
        ...(lockfiles.length < named.length ? { lockfileUnread: true } : {}),
        ...(historyGone(record) ? { historyGone: true } : {}),
        ...(historyUnknown(record) ? { historyUnknown: true } : {}),
        ...(waited(record) ? { waited: true } : {}),
        ...(lineGone(record, lines) && record.side === "RIGHT" ? { outdated: true } : {}),
        ...(record.fixClaimedAt === undefined ? {} : { fixClaimedAt: record.fixClaimedAt }),
        ...(reviewedBefore.length === 0 ? {} : { reviewedBefore }),
        ...(record.side === "LEFT" ? { oldSide: true } : {}),
        ...(fromMergeBase.has(record.id) ? { fromMergeBase: true } : {}),
        ...(held.has(record.id)
          ? {
              claimHeldAt: held.get(record.id) as string,
              ...(commitGone(record) ? { claimHeldGone: true } : {}),
            }
          : {}),
        // Only when git couldn't say: a commit known not to be here is gone, not unread.
        ...(fromMergeBase.has(record.id) &&
        !inHistory.has(record.raisedAtSha) &&
        !commitGone(record)
          ? { historyUnread: true }
          : {}),
      },
    });
  }
  input.log("findings to recheck", {
    count: targets.length,
    outdated: targets.filter((target) => target.entry.outdated === true).length,
    claimedFixed: targets.filter((target) => target.entry.fixClaimedAt !== undefined).length,
    changed: changed.length,
    mode,
  });
  // A claimed finding's own section, one per commit its diff starts at.
  const idOf = new Map(targets.map((target) => [target.entry.findingId, target.id]));
  // A claim's section by the commit its diff starts at, and whether it's checked against the
  // merge base: a claim raised where the main diff starts is read there, and the main diff says
  // so; one checked against the merge base the main diff also starts at gets a section of its own
  // all the same, for what it says (no change can be dated after its commit), pointing at the
  // main diff for the code.
  // Only those with a commit to start from: one checked against a merge base that can't be read
  // has no diff of its own.
  const sectioned = [...claimedChosen, ...waitedChosen].flatMap((record) => {
    const from = claimFrom.get(record.id);
    const id = idOf.get(record.id);
    return from === undefined || id === undefined ? [] : [{ record, from, id }];
  });
  type Sectioned = (typeof sectioned)[number];
  const groupOf = ({ record, from }: Sectioned) =>
    `${from} ${fromBase(record) ? "base" : "raised"}`;
  const folded = ({ record, from }: Sectioned) => inMain(from) && !fromBase(record);
  const claimsInMain = sectioned.filter(folded).map(({ id }) => id);
  const groups = [
    ...new Map(
      sectioned.filter((claim) => !folded(claim)).map((claim) => [groupOf(claim), claim] as const),
    ).values(),
  ];
  const claimDiffs = groups.map((first) => {
    const { from } = first;
    const members = sectioned.filter((claim) => groupOf(claim) === groupOf(first));
    const base = fromBase(first.record);
    return {
      sinceSha: from,
      ids: members.map(({ id }) => id),
      ...(base ? { fromMergeBase: true } : {}),
      // From the merge base only because git couldn't say where their commit is.
      ...(base && members.every(({ record }) => !commitGone(record))
        ? { historyUnread: true }
        : {}),
      ...(inMain(from) ? { inMain: true } : {}),
      diff: inMain(from) ? "" : render(from),
    };
  });
  let main = mainDiff ? render("main") : "";
  // Said once, after the last diff shown.
  if (cut) {
    const last = [...claimDiffs].reverse().find((section) => section.diff !== "");
    if (last !== undefined) last.diff += leftOut;
    else main += leftOut;
  }
  const fromChosen = picked ?? [];
  // What `.lgtmoose.yaml`'s settings mean (NIC-2333), when the PR changes it or a finding is on it:
  // those at head, at the merge base, and when a finding on it was raised.
  const onConfig = chosen.filter((record) => placesOf(record).includes(REPO_CONFIG_PATH));
  const settingsAt = async () => {
    const base = await todaysMergeBase();
    return repoSettingsAt(repo, [
      headSha,
      ...(base === undefined ? [] : [base]),
      ...onConfig.map((record) => record.raisedAtSha),
    ]);
  };
  const repoSettings =
    onConfig.length > 0 || theirs?.has(REPO_CONFIG_PATH) === true ? await settingsAt() : [];
  return {
    index: input.index,
    ...(mode === "full" ? { mode } : {}),
    sinceSha,
    changed,
    targets: targets.map((target) => target.entry),
    ...(pastLimit.length === 0 ? {} : { pastLimit }),
    prompt: buildRecheckPrompt({
      targets: targets.map(({ entry: _, ...target }) => target),
      headSha,
      sinceSha: changedFrom ?? sinceSha,
      diff: main,
      ...(mainDiff ? {} : { noMainDiff: true }),
      ...(claimDiffs.length === 0 ? {} : { claimDiffs }),
      ...(claimsInMain.length === 0 ? {} : { claimsInMain }),
      ...(repoSettings.length === 0 ? {} : { repoSettings }),
      // A full review (NIC-1123): the main diff runs from the oldest chosen finding's commit.
      ...(picked !== undefined
        ? {
            fixAfterRaised: true,
            // `fullReviewSince` fell back to the merge base: no chosen finding's commit is it.
            ...(fromChosen.some((record) => record.raisedAtSha === changedFrom)
              ? {}
              : { sinceIsMergeBase: true }),
          }
        : {}),
    }),
  };
}

/**
 * The recheck batch's verdicts from its output object: undefined when there's no output, it
 * failed, or it doesn't validate. Model output, checked like any.
 */
export async function readVerdicts(
  store: ArtifactStore,
  runId: string,
  index: number,
): Promise<Verdict[] | undefined> {
  const text = await store.getText(runKeys(runId).batchOutput(index));
  if (text === undefined) return undefined;
  try {
    const parsed = batchOutputSchema.safeParse(JSON.parse(text));
    return parsed.success && parsed.data.index === index ? parsed.data.verdicts : undefined;
  } catch {
    return undefined;
  }
}

/** A finding the recheck showed is fixed, with the verdict's evidence. */
export interface RecheckFix {
  entry: RecheckEntry;
  reason: string;
}

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Whether a verdict's reason names one of `related` by its full repository path, standing on
 * its own: not inside a longer path or name (`src/web/index.ts` doesn't name `src/index.ts`, and
 * `mydb.ts` doesn't name `db.ts`). It may be written with a leading `./` (`./src/db.ts`), but
 * not after another path (`lib/./src/db.ts`, `../src/db.ts`). A trailing full stop or colon may
 * follow it.
 */
export function namesRelatedFile(reason: string, related: readonly string[]): boolean {
  return related.some((path) =>
    new RegExp(`(?<![\\w./-])(?:\\./)?${escapeRegExp(path)}(?![\\w/-]|\\.[\\w/])`).test(reason),
  );
}

/**
 * The findings to close as fixed, from the recheck's verdicts. Pure. Only a verdict that says
 * the problem is gone counts; the first verdict for an id wins and unknown ids are ignored. A
 * finding this run's review raised again (`reraised`, by fingerprint) or that isn't open any
 * more (`open`, by ID) stays as it is. A protected-category finding also needs the verdict to
 * name, by its full path, one of the changed files related to it (`RecheckEntry.related`) as
 * where the fix is: "the problem is gone" alone isn't enough there. So does a claimed one
 * (someone said it's fixed, NIC-1201), from the files changed since it was raised: it's picked on
 * any change, so a claim and an unrelated push (a README) can't close it on "gone" alone.
 */
export function fixedByRecheck(
  job: Pick<RecheckJob, "targets">,
  verdicts: readonly Verdict[],
  context: { reraised: ReadonlySet<string>; open: ReadonlySet<string> },
): RecheckFix[] {
  const byId = new Map<string, Verdict>();
  for (const verdict of verdicts) if (!byId.has(verdict.id)) byId.set(verdict.id, verdict);
  const fixes: RecheckFix[] = [];
  for (const entry of job.targets) {
    const verdict = byId.get(entry.id);
    if (verdict === undefined || verdict.confirmed) continue;
    if (context.reraised.has(entry.fingerprint) || !context.open.has(entry.findingId)) continue;
    // A claimed one whose own file changed since it was raised may close as an unclaimed one
    // would (`claimFixCounts` then needs its file read): a claim never makes closing harder.
    // An old-side one always does: its removed code being gone at head is no fix.
    const needsName =
      isProtectedCategory(entry.ruleCategory) ||
      (entry.fixClaimedAt !== undefined &&
        (entry.oldSide === true || entry.fromMergeBase === true || !ownFileChanged(entry)));
    if (needsName && !namesRelatedFile(verdict.reason, entry.related ?? [])) continue;
    fixes.push({ entry, reason: verdict.reason });
  }
  return fixes;
}

/**
 * Whether this run's review read a recheck target's file well enough for the recheck's verdict
 * on it to count. Pure. The one rule for both closing a finding as fixed and settling a fix
 * claim (NIC-1140), so the two can't disagree.
 *
 * - `pathNow`: each finding's file at head, followed from where it was raised (renames
 *   included); none when its line is gone.
 * - `outdated`: the findings whose cited line head doesn't have (NIC-1124).
 * - `reviewed`: the files this review read; `unreviewed`: those it changed and didn't read (its
 *   batch failed, timed out or was capped, or the planner skipped the file).
 * - `outside`: the findings outside the diff (NIC-1774, `isOutsideDiff`), by ID. No review reads
 *   their file, so a full review counts them as an incremental one does (NIC-1785): the recheck
 *   read their line at head and the diff of the file they name.
 */
export function verdictCounts(context: {
  mode: RecheckMode;
  pathNow: ReadonlyMap<string, string>;
  outdated: ReadonlySet<string>;
  reviewed: ReadonlySet<string>;
  unreviewed: ReadonlySet<string>;
  outside?: ReadonlySet<string>;
}): (entry: RecheckEntry) => boolean {
  const { mode, pathNow, outdated, reviewed, unreviewed, outside } = context;
  return (entry) => {
    // A merged finding (NIC-1220): "not raised again" says nothing about a place whose file
    // changed and wasn't read.
    if ((entry.alsoIn ?? []).some((path) => unreviewed.has(path))) return false;
    const path = pathNow.get(entry.findingId);
    if (path === undefined) {
      // Its line is gone: only a review of its file now says anything about it. Only when
      // prepare saw the line gone too and told the recheck so: one this step can't place (its
      // commit is gone) was never checked against the code that replaced its line.
      // Or, on an incremental one that didn't change it, of the lockfile it names (NIC-2271).
      return (
        entry.outdated === true &&
        outdated.has(entry.findingId) &&
        (reviewed.has(entry.path) ||
          (mode === "incremental" &&
            (entry.lockfiles ?? []).length > 0 &&
            !unreviewed.has(entry.path)))
      );
    }
    // A full review (NIC-1123) read every file it could: one it didn't read (skipped, failed,
    // or not in the PR's change any more) says nothing about the finding. One outside the diff
    // is on a file no review reads (NIC-1785): it counts as on an incremental one.
    if (mode === "full" && outside?.has(entry.findingId) !== true) return reviewed.has(path);
    // Changed and not read: "not raised again" says nothing there.
    if (unreviewed.has(path)) return false;
    // Moved since it was raised: the recheck read it by its old name, which head doesn't have,
    // so only a review of the file under its new name says anything about it.
    return path === entry.path || reviewed.has(path);
  };
}

/**
 * Whether a "gone" verdict on a claimed finding (NIC-1201) counts: it names, by full path, one of
 * the PR's own files changed since the finding was raised (`RecheckEntry.related`), and a review
 * read that file as it is at head. Pure. On a full review this review must have read it; on an
 * incremental one, this review read it, or an earlier recorded review read it as it is at head
 * (`RecheckEntry.reviewedBefore`) and this one didn't change it unread. So a file only a merge of
 * the base brought in, or one the planner skipped (a generated file is never where a fix is),
 * never counts. The claimed finding's own file needn't have been read: its fix may be elsewhere,
 * as a schema change fixing generated types.
 */
export function claimFixCounts(context: {
  mode: RecheckMode;
  reviewed: ReadonlySet<string>;
  unreviewed: ReadonlySet<string>;
  /**
   * The rule for an unclaimed finding (`verdictCounts`). An unprotected claimed finding whose own
   * file changed since it was raised, and that a review read as it is at head, also closes by
   * it, naming nothing, as it would unclaimed.
   */
  counts?: (entry: RecheckEntry) => boolean;
  /**
   * A skipped file that counts as read, as the finding names it and it's the fix: a generated
   * one for a finding outside the diff (NIC-1774), or a lockfile (NIC-2271). Left out: none does.
   */
  namedFix?: (entry: RecheckEntry, path: string) => boolean;
}): (entry: RecheckEntry, reason: string) => boolean {
  const { mode, reviewed, unreviewed, counts, namedFix } = context;
  const read = (entry: RecheckEntry, path: string) =>
    reviewed.has(path) ||
    namedFix?.(entry, path) === true ||
    (mode === "incremental" &&
      !unreviewed.has(path) &&
      (entry.reviewedBefore ?? []).includes(path));
  return (entry, reason) =>
    (entry.related ?? []).some((path) => namesRelatedFile(reason, [path]) && read(entry, path)) ||
    (counts !== undefined &&
      !isProtectedCategory(entry.ruleCategory) &&
      entry.oldSide !== true &&
      entry.fromMergeBase !== true &&
      ownFileChanged(entry) &&
      read(entry, entry.path) &&
      counts(entry));
}

/** Whether a claimed finding's own file is among the PR's files changed since it was raised. */
function ownFileChanged(entry: RecheckEntry): boolean {
  return (entry.related ?? []).includes(entry.path);
}

/**
 * The fix claims (NIC-1140) the recheck settled, by finding ID (NIC-1201): each claimed target it
 * found still there (`confirmed`), that this run's review raised again (by fingerprint, in
 * `reraised`), or found gone with a named fix that `fixCounts` (`claimFixCounts`). The claim has
 * had its check; its own file needn't have been reviewed, since it may be generated and skipped
 * or on the old side. Closing keeps its own, stricter rules (`fixedByRecheck`). Pure. A "gone"
 * that names no fix keeps the claim (see `checkedFixClaims`). The first verdict for an id wins.
 */
export function settledFixClaims(
  targets: readonly RecheckEntry[],
  verdicts: readonly Verdict[],
  context: {
    reraised: ReadonlySet<string>;
    fixCounts: (entry: RecheckEntry, reason: string) => boolean;
  },
): string[] {
  const byId = new Map<string, Verdict>();
  for (const verdict of verdicts) if (!byId.has(verdict.id)) byId.set(verdict.id, verdict);
  return targets.flatMap((entry) => {
    const verdict = byId.get(entry.id);
    if (entry.fixClaimedAt === undefined || verdict === undefined) return [];
    const settled =
      verdict.confirmed ||
      context.reraised.has(entry.fingerprint) ||
      context.fixCounts(entry, verdict.reason);
    return settled ? [entry.findingId] : [];
  });
}

/**
 * The fix claims the recheck gave a verdict on and didn't settle (NIC-1201), by finding ID: kept
 * for a later run, but not taken again at this head (`markFixClaimsChecked`), so a claim this run
 * couldn't close doesn't take a slot on every run until something changes. Any verdict counts:
 * a batch that gave none (failed, timed out) marks nothing. Pure.
 */
export function checkedFixClaims(
  targets: readonly RecheckEntry[],
  verdicts: readonly Verdict[],
  settled: ReadonlySet<string>,
  /**
   * What this run's review read. A claim isn't marked when one of its candidate files is among
   * those it changed and didn't read (a failed, capped or timed-out batch), or when its verdict
   * named a candidate file no review read as it is at head: the next run at this head may count.
   */
  context: {
    mode: RecheckMode;
    reviewed: ReadonlySet<string>;
    unreviewed: ReadonlySet<string>;
  },
): string[] {
  const { mode, reviewed, unreviewed } = context;
  const byId = new Map<string, Verdict>();
  for (const verdict of verdicts) if (!byId.has(verdict.id)) byId.set(verdict.id, verdict);
  return targets.flatMap((entry) => {
    const verdict = byId.get(entry.id);
    if (entry.fixClaimedAt === undefined || verdict === undefined) return [];
    if (settled.has(entry.findingId) || entry.historyUnread === true) return [];
    const related = entry.related ?? [];
    if (related.some((path) => unreviewed.has(path))) return [];
    const read = (path: string) =>
      reviewed.has(path) || (mode === "incremental" && (entry.reviewedBefore ?? []).includes(path));
    const unread = related.filter((path) => !read(path));
    if (namesRelatedFile(verdict.reason, unread)) return [];
    return [entry.findingId];
  });
}

/**
 * An entry with the files its fix may be named in: `related` without the files the plan skipped,
 * except for the lockfiles it names (`RecheckEntry.lockfiles`, NIC-2271), and for a finding
 * outside the diff (`outside`, NIC-1774), whose skipped ones are the generated files it names
 * (prepare's `namesFix`).
 */
function withFixFiles(
  entry: RecheckEntry,
  skipped: ReadonlySet<string>,
  outside: ReadonlySet<string> | undefined,
): RecheckEntry {
  if (entry.related === undefined || outside?.has(entry.findingId) === true) return entry;
  const { lockfiles = [] } = entry;
  return {
    ...entry,
    related: entry.related.filter((path) => !skipped.has(path) || lockfiles.includes(path)),
  };
}

/**
 * What the post step makes of the recheck's verdicts (NIC-1120, NIC-1140, NIC-1201): the
 * findings to close, the claims settled, and those checked and kept. Pure. A file the plan
 * skipped (generated, a lockfile, vendored) is out of every entry's candidates, but for those
 * `withFixFiles` keeps, so naming one
 * neither counts nor keeps a claim from being marked checked; what's left unreviewed is what a
 * failed, timed-out or capped batch didn't read.
 */
export function recheckOutcome(
  job: Pick<RecheckJob, "targets" | "mode">,
  verdicts: readonly Verdict[],
  context: {
    reraised: ReadonlySet<string>;
    /** Open or outdated findings, by ID: only those close. */
    open: ReadonlySet<string>;
    /** `verdictCounts` for this run. */
    counts: (entry: RecheckEntry) => boolean;
    reviewed: ReadonlySet<string>;
    unreviewed: ReadonlySet<string>;
    /** The files the plan skipped. */
    skipped: ReadonlySet<string>;
    /**
     * Findings outside the diff (NIC-1774, `isOutsideDiff`), by ID: the skipped files prepare
     * put in their `related` are the generated ones they name, and count as their fix.
     */
    outside?: ReadonlySet<string>;
  },
): { fixes: RecheckFix[]; settledClaims: string[]; checkedClaims: string[] } {
  const mode = job.mode ?? "incremental";
  const { reraised, counts, reviewed, skipped } = context;
  const unreviewed = new Set([...context.unreviewed].filter((path) => !skipped.has(path)));
  const targets = job.targets.map((entry) => withFixFiles(entry, skipped, context.outside));
  const namedFix = (entry: RecheckEntry, path: string) =>
    (context.outside?.has(entry.findingId) === true && skipped.has(path)) ||
    (entry.lockfiles ?? []).includes(path);
  // A claimed finding goes by the file its verdict names as the fix, not by its own.
  const claimCounts = claimFixCounts({
    mode,
    reviewed,
    unreviewed: context.unreviewed,
    counts,
    namedFix,
  });
  // The recheck wasn't shown the lockfile it names (NIC-2271), and "gone" may rest on it: the
  // verdict names another fix file, unless the finding's own file changed and was reviewed.
  const lockfileSettled = (entry: RecheckEntry, reason: string) =>
    entry.lockfileUnread !== true ||
    (ownFileChanged(entry) && reviewed.has(entry.path)) ||
    namesRelatedFile(reason, entry.related ?? []);
  const fixes = fixedByRecheck({ targets }, verdicts, { reraised, open: context.open }).filter(
    ({ entry, reason }) =>
      entry.fixClaimedAt === undefined
        ? counts(entry) && lockfileSettled(entry, reason)
        : claimCounts(entry, reason),
  );
  // A claim settles, or is marked checked, on any verdict: its own file may be generated and
  // skipped, or on the old side. Closing keeps its stricter rules.
  // A held claim (judged as unclaimed): cleared when the finding closes, is raised again, or is
  // still there on a commit known gone; an unnamed "gone", or history merely unread, keeps it.
  const closed = new Set(fixes.map((fix) => fix.entry.findingId));
  const byId = new Map<string, Verdict>();
  for (const verdict of verdicts) if (!byId.has(verdict.id)) byId.set(verdict.id, verdict);
  const heldSettled = targets.flatMap((entry) => {
    const verdict = byId.get(entry.id);
    if (entry.claimHeldAt === undefined || verdict === undefined) return [];
    const settles =
      closed.has(entry.findingId) ||
      reraised.has(entry.fingerprint) ||
      (verdict.confirmed && entry.claimHeldGone === true);
    return settles ? [entry.findingId] : [];
  });
  const settledClaims = [
    ...settledFixClaims(targets, verdicts, { reraised, fixCounts: claimCounts }),
    ...heldSettled,
  ];
  const checkedClaims = checkedFixClaims(
    targets,
    verdicts,
    new Set([...settledClaims, ...fixes.map((fix) => fix.entry.findingId)]),
    { mode, reviewed, unreviewed },
  );
  return { fixes, settledClaims, checkedClaims };
}

/**
 * Why each of the recheck's targets that stays open can't close yet (NIC-1202), by finding ID,
 * from the same rules `recheckOutcome` closes by. Pure. `verdicts` undefined: the batch gave none
 * (it failed or timed out). A target `closed` (the recheck's fixes, or closed some other way)
 * gets none.
 */
export function recheckBlockers(
  job: Pick<RecheckJob, "targets">,
  verdicts: readonly Verdict[] | undefined,
  context: {
    reraised: ReadonlySet<string>;
    closed: ReadonlySet<string>;
    /** The files the plan skipped. */
    skipped: ReadonlySet<string>;
    /**
     * Whether a plan decided which targets close (`recheckOutcome`). False: a "gone" one not
     * closed may count, so it says its fix wasn't applied. Left out: true.
     */
    decided?: boolean;
    /** Findings outside the diff (NIC-1774), by ID, as `recheckOutcome` takes them. */
    outside?: ReadonlySet<string>;
  },
): Map<string, FindingBlocker> {
  const { reraised, closed, skipped } = context;
  const byId = new Map<string, Verdict>();
  for (const verdict of verdicts ?? []) if (!byId.has(verdict.id)) byId.set(verdict.id, verdict);
  const blockers = new Map<string, FindingBlocker>();
  for (const target of job.targets) {
    if (closed.has(target.findingId)) continue;
    // As `recheckOutcome` reads it: a skipped file is never where a fix is named, but for the
    // generated file a finding outside the diff names (NIC-1774).
    const entry = withFixFiles(target, skipped, context.outside);
    const verdict = byId.get(entry.id);
    const set = (blocker: FindingBlocker) => blockers.set(entry.findingId, blocker);
    if (reraised.has(entry.fingerprint)) set({ reason: "still_present", detail: "reraised" });
    else if (verdict === undefined) set({ reason: "recheck_failed" });
    else if (verdict.confirmed) set({ reason: "still_present", detail: "recheck" });
    else if (entry.claimHeldAt !== undefined) {
      set({ reason: "claim_unverifiable", detail: "commit_not_in_history" });
    } else {
      set(goneButOpen(entry, verdict.reason, skipped, context.decided !== false));
    }
  }
  return blockers;
}

/** The most of a recheck's reason that's kept (NIC-2353): a sentence or two. */
const RECHECK_REASON_LENGTH = 300;

/**
 * What the recheck said of each target it gave a verdict on, by finding ID (NIC-2353): its reason
 * when it found the problem still there, on one line, redacted, then cut; null when it said the
 * problem is gone, which ends what an earlier one said. Pure. The text is a model's, written
 * after reading the author's code: untrusted, for the summary to escape.
 */
export function recheckReasons(
  job: Pick<RecheckJob, "targets">,
  verdicts: readonly Verdict[] | undefined,
  headSha: string,
): Map<string, RecheckReason | null> {
  const reasons = new Map<string, RecheckReason | null>();
  for (const target of job.targets) {
    const verdict = verdicts?.find((candidate) => candidate.id === target.id);
    if (verdict === undefined) continue;
    // `jsonb` refuses a NUL and half a surrogate pair, from the model or from the cut.
    const line = verdict.reason.replace(/\p{Cs}/gu, "").replace(/[\s\p{Cc}]+/gu, " ");
    const text = clip(redactSensitive(line).text.trim(), RECHECK_REASON_LENGTH);
    reasons.set(
      target.findingId,
      verdict.confirmed && text !== ""
        ? { sha: headSha, text: text.replace(/\p{Cs}/gu, "") }
        : null,
    );
  }
  return reasons;
}

/**
 * Why a target the recheck says is gone stays open (NIC-1202): the fix it needed named, or the
 * file it needed read. In the order `fixedByRecheck` and `claimFixCounts` ask.
 */
function goneButOpen(
  entry: RecheckEntry,
  reason: string,
  skipped: ReadonlySet<string>,
  decided: boolean,
): FindingBlocker {
  const named = namesRelatedFile(reason, entry.related ?? []);
  const claim = entry.fixClaimedAt !== undefined;
  // No file counts for its fix: naming one couldn't help.
  if (entry.historyGone === true) return { reason: "history_gone" };
  // Git couldn't say where its commit is: a later run may.
  if (entry.historyUnknown === true) return { reason: "not_rechecked", detail: "unreadable" };
  if (claim && entry.historyUnread === true && !named) {
    return { reason: "claim_unverifiable", detail: "history_unread" };
  }
  // The recheck wasn't shown the lockfile it names, which may well hold the fix (NIC-2271).
  if (!named && entry.lockfileUnread === true && !ownFileChanged(entry)) {
    return { reason: "fix_not_reviewed", detail: "lockfile" };
  }
  if (!named) {
    if (isProtectedCategory(entry.ruleCategory))
      return { reason: "fix_not_named", detail: "protected" };
    if (claim && entry.oldSide === true) return { reason: "fix_not_named", detail: "old_side" };
    if (claim && entry.fromMergeBase === true) {
      return { reason: "fix_not_named", detail: "merge_base" };
    }
    if (claim && !ownFileChanged(entry)) return { reason: "fix_not_named", detail: "claim" };
  }
  // Its own file is one the review skips (generated, a lockfile, vendored): the review's silence
  // says nothing there, so only a claim closes it, on a named fix.
  if (!claim && skipped.has(entry.path)) {
    return { reason: "fix_not_reviewed", detail: "skipped" };
  }
  // Nothing decided what closes (no plan): the fix may well count, it just wasn't applied.
  return decided ? { reason: "fix_not_reviewed" } : { reason: "fix_not_applied" };
}

/**
 * A built recheck that doesn't run after all (NIC-1202): a spend cap, a capped review, or a plan
 * that came out differently (`detail`). Its targets say so; so do those its limit kept out
 * (`pastLimit`), which took nobody's place and so aren't owed the front of the next run. In place.
 */
export function recheckNotRun(
  blockers: Map<string, FindingBlocker>,
  job: Pick<RecheckJob, "targets" | "pastLimit"> | undefined,
  detail: string,
): void {
  // None built: nothing it planned didn't run.
  if (job === undefined) return;
  const notRun: FindingBlocker = { reason: "not_rechecked", detail };
  // Only those its own limit kept out lose their place; one kept from an earlier wait keeps it.
  for (const id of job.pastLimit ?? []) {
    if (blockers.get(id)?.reason === "recheck_limit") blockers.set(id, notRun);
  }
  // A target it put first because it waited keeps that place: it still wasn't checked.
  for (const target of job.targets) {
    blockers.set(target.findingId, target.waited === true ? { reason: "recheck_limit" } : notRun);
  }
}

/** What the post step decided about the run's recheck, saved once so a retry writes the same. */
export const recheckWritesSchema = z.object({
  version: z.literal(1),
  fixed: z.array(
    z.object({
      findingId: z.string(),
      githubCommentId: z.number().int().positive().optional(),
      reason: z.string(),
    }),
  ),
  /** The fix claims it settled (`settledFixClaims`). Left out by attempts from before it was kept. */
  settledClaims: z.array(z.string()).optional(),
  /** The fix claims it checked and didn't settle (`checkedFixClaims`, NIC-1201). */
  checkedClaims: z.array(z.string()).optional(),
});

export type RecheckWrites = z.infer<typeof recheckWritesSchema>;

/**
 * The reply in a fixed finding's thread: where the recheck saw the fix. Escaped. With `refused`,
 * GitHub wouldn't let LGTMoose resolve the thread, and it asks a person to (NIC-2654).
 */
export function recheckReply(headSha: string, reason: string, refused = false): string {
  return `This looks fixed at ${headSha.slice(0, 7)}, so it no longer counts against this pull request.\n\n${paragraphs(reason)}${refused ? `\n\n${THREAD_NOT_RESOLVED}` : ""}`;
}
