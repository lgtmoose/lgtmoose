import { diffCommits, rawDiff, type FileDiff, type RawDiff, type Repo } from "@lgtmoose/git";
import {
  baseConfig,
  planWholePr,
  runKeys,
  type PreparedReview,
  type PullReader,
  type PullTarget,
} from "@lgtmoose/pipeline";
import { sameDiff } from "./base-change.js";
import { filesToReread, REREAD_LIMITS, type MovedFile, type PullFile } from "./files-to-reread.js";
import { factsOf, rulesDiffer } from "./full-before-approval.js";
import { fullBeforeApprovalOf, largeLinesOf } from "./large-pr.js";
import type { ControlDeps, PostedSince, RunRecord } from "./ports.js";
import { readManifest } from "./prepare.js";

/**
 * An earlier full review of a large PR that still counts though the PR changed since (NIC-2610),
 * with `full_before_approval: after_large_changes`. Prepare works it out at the run's head, where
 * the clone is, and the post step uses only its own run's answer. Whatever can't be read, compared
 * or bounded gives no answer, and the approval waits for a full review as with `always`.
 *
 * With files to read again, the review LGTMoose queues before approval reads only those
 * (`filesForApproval`). Its own answer has to find nothing left, as any run's.
 */

/** What the check may cost, besides `REREAD_LIMITS`. Past any of these, a full review. */
export const SINCE_FULL_LIMITS = {
  /** Posted runs since the full review whose manifests are read; older ones count for nothing. */
  runs: 20,
  /** Commits compared with the head, a few git commands each. */
  commits: 10,
} as const;

/** The answer, as the run's manifest keeps it for the post step (`stillCounts`). */
export interface ReadSinceFull {
  /** The full review, as `RunManifest.fullReviewOf` names it. */
  full: { runId: string; headSha: string };
  /** The files to read again before the full review counts. Only an empty list lifts the wait. */
  due: string[];
  /** The PR's newest review then: another one since may have read or closed something else. */
  newest: string;
  /** The findings closed since the full review that the answer took into account. */
  closed: string[];
  /** How many of the PR's files were read since the full review, this run's among them. */
  read: number;
  /** How many files of the PR a full review reads. */
  files: number;
}

/**
 * The files a run's review batches were shown at full depth: each one's whole diff in the PR, with
 * the file to open, and on a push's review the newest lines to focus on. Not that they finished.
 */
export function shownWhole(review: Pick<PreparedReview, "jobs" | "done" | "plan">): string[] {
  const done = new Set(review.done.map((file) => file.path));
  const full = new Set(
    review.plan.files.flatMap(({ file, depth }) => (depth === "full" ? [file.path] : [])),
  );
  return review.jobs
    .flatMap((job) => (job.prompt === undefined ? [] : job.files))
    .filter((path) => full.has(path) && !done.has(path));
}

type Deps = Pick<ControlDeps, "runs" | "findings" | "store" | "log" | "fullBeforeApproval">;
type Run = Pick<RunRecord, "runId" | "pullRequestId">;
/** What the answer goes by. */
type Planned = Pick<PreparedReview, "pr" | "config" | "mergeBase" | "plan" | "jobs" | "done">;

export async function readSinceFull(
  deps: Deps,
  repo: Repo,
  run: Run,
  prepared: Planned,
): Promise<ReadSinceFull | undefined> {
  const { pr, config } = prepared;
  const { review } = config;
  if (fullBeforeApprovalOf(review, deps.fullBeforeApproval) !== "after_large_changes") return;
  const largeLines = largeLinesOf(review, deps.fullBeforeApproval);
  if (largeLines === 0 || (pr.changedLines ?? 0) < largeLines) return;
  try {
    const found = await workOut(deps, repo, run, prepared);
    if (typeof found !== "string") {
      if (found.due.length > 0) {
        const reason = `files to read again: ${found.due.length}`;
        deps.log("approval needs files read again", { runId: run.runId, reason });
      }
      return found;
    }
    deps.log("approval needs a full review", { runId: run.runId, reason: found });
  } catch (error) {
    deps.log("approval needs a full review", {
      runId: run.runId,
      reason: error instanceof Error ? error.message : String(error),
    });
  }
  return undefined;
}

/**
 * The files the review queued before approval reads instead of the whole PR, by every name the PR
 * gives them, each to be read as if no review had. Undefined for a full review: whatever
 * `readSinceFull` can't tell, nothing to read again, or a file that a review only glances at,
 * which would never count as read whole.
 */
export async function filesForApproval(
  deps: Deps & Pick<ControlDeps, "defaultRulepacks">,
  repo: Repo,
  run: Run,
  pr: PreparedReview["pr"],
): Promise<ReadonlySet<string> | undefined> {
  const config = await baseConfig(repo, pr.baseSha, deps.defaultRulepacks);
  const policy = fullBeforeApprovalOf(config.review, deps.fullBeforeApproval);
  if (policy !== "after_large_changes") return undefined;
  const whole = await planWholePr(repo, pr.baseSha, config);
  const answer = await readSinceFull(deps, repo, run, { pr, config, ...whole, jobs: [], done: [] });
  if (answer === undefined || answer.due.length === 0) return undefined;
  const due = new Set(answer.due);
  const planned = whole.plan.files.filter(({ file }) => due.has(file.path));
  if (planned.some(({ depth }) => depth !== "full")) {
    deps.log("approval needs a full review", {
      runId: run.runId,
      reason: "a file to read again is one a review only glances at",
    });
    return undefined;
  }
  return new Set(planned.flatMap(({ file: { path, oldPath } }) => [path, oldPath ?? path]));
}

/** The answer, or why a full review is needed. */
async function workOut(
  deps: Deps,
  repo: Repo,
  run: Run,
  prepared: Planned,
): Promise<ReadSinceFull | string> {
  const { pr } = prepared;
  // First: whatever is posted after it makes the post step refuse the answer.
  const newest = await deps.runs.newestReview?.(run.pullRequestId, run.runId);
  const last = await deps.runs.lastFullReview?.(run.pullRequestId);
  if (newest === undefined || last === undefined) return "there is no complete full review";
  const posted = await deps.runs.postedSince?.(
    run.pullRequestId,
    last.runId,
    SINCE_FULL_LIMITS.runs,
  );
  // Measured from where its reading started, when it only finished another review (NIC-2568).
  const root = last.restOf ?? last.runId;
  const findings = await deps.findings.findingsToReread?.(run.pullRequestId, root);
  if (posted === undefined || findings === undefined) return "the last full review can't be read";
  const text = await deps.store.getText(runKeys(last.runId).prepared);
  const then = text === undefined ? last.kept : factsOf(readManifest(text).review);
  if (then === undefined) return "the last full review's record is gone";
  const rules = await rulesDiffer(repo, then, prepared);
  if (rules !== undefined) return rules;

  const readLater = await readsOf(deps, repo, prepared, posted);
  const shown = new Set(shownWhole(prepared));
  // Each commit read, with the merge bases its reviews went by: together, the changes they read.
  const reviewed = new Map([[then.headSha, new Set([then.mergeBase])]]);
  for (const { headSha, mergeBase } of readLater.values()) {
    reviewed.set(headSha, (reviewed.get(headSha) ?? new Set()).add(mergeBase));
  }
  if (reviewed.size > SINCE_FULL_LIMITS.commits) return "too many commits were reviewed since";
  const commits = new Set([...reviewed].flatMap(([commit, bases]) => [commit, ...bases]));
  await repo.fetchCommits(commits);
  if ((await repo.hasCommits(commits)).size < commits.size) return "a reviewed commit is gone";

  const pull = await rawDiff(repo, prepared.mergeBase, pr.headSha);
  if (pull.entries.length > REREAD_LIMITS.files) return "the pull request changes too many files";
  const skipped = new Set(prepared.plan.skipped.map((entry) => entry.file.path));
  const changes = await diffCommits(repo, prepared.mergeBase, pr.headSha, { raw: pull });
  const read = changes.filter((file) => !skipped.has(file.path));
  const texts = await headTexts(repo, pr.headSha, read);
  if (texts === undefined) return "there is too much text to search";
  const movedSince = new Map<string, MovedFile[]>([[pr.headSha, []]]);
  // Never read, so a change to one says nothing about what else to read.
  const unread = new Set(
    prepared.plan.skipped.flatMap(({ file, reason }) =>
      reason === "lockfile" || reason === "generated" ? [file.path] : [],
    ),
  );
  for (const [commit, bases] of reviewed) {
    const moved = await movedFiles(repo, commit, bases, prepared, pull.entries, unread);
    if (typeof moved === "string") return moved;
    movedSince.set(commit, moved);
  }

  // Complete, it still records no file of a batch that had more findings than one may (`overLimit`).
  const readThen = new Set(posted.full.map((file) => file.path));
  const readAt = (path: string) => {
    if (shown.has(path)) return pr.headSha;
    return readLater.get(path)?.headSha ?? (readThen.has(path) ? then.headSha : undefined);
  };
  const files = read.map((file): PullFile => ({
    path: file.path,
    changedLines: linesOf(file, "add").length + linesOf(file, "del").length,
    text: texts(file),
    readAt: readAt(file.path),
  }));
  const answer = filesToReread({
    files,
    fullReviewAt: then.headSha,
    movedSince,
    findings: findings.map(({ path, why }) => ({ path, why })),
  });
  if (answer.kind === "full_review") return answer.reason;
  return {
    full: { runId: root, headSha: then.headSha },
    due: answer.due.map(({ path }) => path),
    newest: newest.runId,
    closed: findings.flatMap(({ id, why }) => (why === "closed" ? [id] : [])),
    read: files.filter((file) => file.readAt !== then.headSha).length,
    files: files.length,
  };
}

/**
 * The commit each file was last read at by a posted run since the full review: one whose batch
 * showed the file whole (`shownWhole`) and that recorded it, which no failed, capped or skipped
 * batch does. A run whose manifest expired, or that went by other rules, counts for nothing.
 */
async function readsOf(
  deps: Pick<ControlDeps, "store">,
  repo: Repo,
  prepared: Planned,
  posted: PostedSince,
): Promise<Map<string, { headSha: string; mergeBase: string }>> {
  const reads = new Map<string, { headSha: string; mergeBase: string }>();
  for (const run of posted.later.toReversed()) {
    const text = await deps.store.getText(runKeys(run.runId).prepared);
    if (text === undefined) continue;
    const { review } = readManifest(text);
    if ((await rulesDiffer(repo, factsOf(review), prepared)) !== undefined) continue;
    const recorded = new Set(
      run.files.flatMap(({ path, depth }) => (depth === "full" ? path : [])),
    );
    const read = { headSha: run.headSha, mergeBase: review.mergeBase };
    for (const path of shownWhole(review)) if (recorded.has(path)) reads.set(path, read);
  }
  return reads;
}

type RawEntry = RawDiff["entries"][number];

const keyOf = (entry: RawEntry) => (entry.status === "deleted" ? entry.oldPath : entry.newPath);

/** What an entry is a change from and to: equal ones are the same change. */
const sidesOf = (entry: RawEntry) =>
  [entry.oldPath, entry.oldMode, entry.oldBlob, entry.newMode, entry.newBlob].join("\0");

/**
 * The files the PR changes, at `commit` or now, that aren't the same in both trees, whoever changed
 * them: the PR, or the base branch merged into it. Compares the trees, so it takes a rewritten
 * history too. Or why that can't be told: a file with the same text at both, whose base side isn't
 * the one a review at `commit` went by (`bases`), is another change with nothing moved to look at.
 */
async function movedFiles(
  repo: Repo,
  commit: string,
  bases: ReadonlySet<string>,
  { pr }: Pick<PreparedReview, "pr">,
  pull: readonly RawEntry[],
  unread: ReadonlySet<string>,
): Promise<MovedFile[] | string> {
  const paths = new Set(pull.flatMap((file) => [file.oldPath, file.newPath]));
  const readThen: Set<string>[] = [];
  for (const base of bases) {
    const { entries } = await rawDiff(repo, base, commit);
    if (entries.length > REREAD_LIMITS.files) return "the pull request changed too many files";
    for (const { oldPath, newPath } of entries) paths.add(oldPath).add(newPath);
    readThen.push(new Set(entries.map(sidesOf)));
  }
  const raw = await rawDiff(repo, commit, pr.headSha);
  const all = await diffCommits(repo, commit, pr.headSha, { paths: [...paths], raw });
  const moved = new Set(all.flatMap((file) => [file.path, file.oldPath ?? file.path]));
  const sameThen = (entry: RawEntry) => readThen.every((sides) => sides.has(sidesOf(entry)));
  if (pull.some((entry) => !moved.has(keyOf(entry)) && !sameThen(entry))) {
    return "a file's change isn't the one that was read, though its text is";
  }
  const diffs = all.filter((file) => !unread.has(file.path));
  const lines = diffs.flatMap((file) => [...linesOf(file, "add"), ...linesOf(file, "del")]).length;
  if (lines > REREAD_LIMITS.changedLines) return "too much changed since a review";
  // A binary's versions say nothing here, and can be large.
  const wanted = diffs.flatMap((file) =>
    file.binary || file.submodule ? [] : [file.oldBlob, file.newBlob],
  );
  const blobs = await repo.readBlobs(wanted.filter((blob) => blob !== undefined));
  const textOf = (file: FileDiff, blob: string | undefined) => {
    if (blob === undefined || file.binary || file.submodule) return undefined;
    return decoded(blobs.get(blob));
  };
  return diffs.map((file) => ({
    path: file.path,
    ...(file.oldPath === undefined ? {} : { oldPath: file.oldPath }),
    before: textOf(file, file.oldBlob),
    after: textOf(file, file.newBlob),
    removed: linesOf(file, "del"),
    added: linesOf(file, "add"),
    ...(file.binary || file.submodule ? { binary: true as const } : {}),
  }));
}

/** The numbers of a file's added lines at head, or of its deleted ones before. */
function linesOf(file: FileDiff, kind: "add" | "del"): number[] {
  return file.hunks.flatMap((hunk) =>
    hunk.lines.flatMap((line) => {
      const number = kind === "add" ? line.newLine : line.oldLine;
      return line.kind === kind && number !== undefined ? [number] : [];
    }),
  );
}

/** A blob as text; undefined for one that isn't here, or isn't text. */
function decoded(blob: Buffer | undefined): string | undefined {
  return blob === undefined || blob.includes(0) ? undefined : blob.toString("utf8");
}

/** Gives each file's text at head. Undefined, before reading any, when it's too much. */
async function headTexts(
  repo: Repo,
  headSha: string,
  files: readonly FileDiff[],
): Promise<((file: FileDiff) => PullFile["text"]) | undefined> {
  const texts = files.filter(
    (file) => file.newBlob !== undefined && !file.binary && !file.submodule,
  );
  const paths = texts.map((file) => file.path);
  // Head's own blobs, which are on disk: `<mode> blob <id> <size>\t<path>`.
  const listed =
    paths.length === 0
      ? ""
      : await repo.git(["--literal-pathspecs", "ls-tree", "-l", "-z", headSha, "--", ...paths]);
  const sizes = listed.split("\0").flatMap((line) => / (\d+)\t/.exec(line)?.[1] ?? []);
  if (sizes.reduce((sum, size) => sum + Number(size), 0) > REREAD_LIMITS.characters)
    return undefined;
  const ids = texts.flatMap((file) => file.newBlob ?? []);
  const blobs = await repo.readBlobs(ids, repo.fullCheckout ? { local: ids } : {});
  return (file) => {
    if (file.newBlob === undefined) return { missing: "deleted" };
    if (file.binary || file.submodule) return { missing: "binary" };
    const blob = blobs.get(file.newBlob);
    return blob === undefined
      ? { missing: "unreadable" }
      : (decoded(blob) ?? { missing: "binary" });
  };
}

/**
 * Whether the answer prepare gave still holds as the run posts, asked once the head's claim is held
 * so no other run posts there in between: no other review was posted since, the PR is at the
 * same head and base branch with the same diff, and each finding closed since the full review is
 * one the answer knew, or in a file this run was shown whole.
 */
export async function stillCounts(
  deps: Pick<ControlDeps, "runs" | "findings" | "store" | "log">,
  reader: PullReader,
  target: PullTarget,
  run: Pick<RunRecord, "runId" | "pullRequestId">,
  answer: ReadSinceFull,
  prepared: PreparedReview,
): Promise<boolean> {
  try {
    const newest = await deps.runs.newestReview?.(run.pullRequestId, run.runId);
    if (newest?.runId !== answer.newest) return false;
    const findings = await deps.findings.findingsToReread?.(run.pullRequestId, answer.full.runId);
    if (findings === undefined) return false;
    const known = new Set(answer.closed);
    const shown = new Set(shownWhole(prepared));
    const settled = findings.every(
      ({ id, path, why }) =>
        why !== "closed" || known.has(id) || (path !== undefined && shown.has(path)),
    );
    if (!settled) return false;
    const { pr } = prepared;
    const now = await reader.pull(target);
    if (now.headSha !== pr.headSha || now.baseRef !== pr.baseRef) return false;
    return await sameDiff(deps, reader, target, { runId: run.runId, baseSha: pr.baseSha }, now);
  } catch (error) {
    deps.log("whether the last full review counts can't be told", {
      runId: run.runId,
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}

/**
 * What the summary says when the full review counts, for a person to judge it by. The summary cuts a
 * notice at 300 characters, so what the count means comes before the count.
 */
export function readSinceNotice({ full, read, files }: ReadSinceFull): string {
  const how = read === 0 ? "" : ", each one's whole diff, after a push focusing on new lines";
  return `The full review of ${full.headSha.slice(0, 7)} still counts: little changed since, and a text search found no file that uses what changed and wasn't read since. This isn't another full review: later reviews read ${read} of the pull request's ${files} reviewed ${files === 1 ? "file" : "files"}${how}.`;
}
