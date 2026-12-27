/** What the `workflow-*.test.ts` files share: a real git repository per test, in-memory stores, a fake
 * GitHub, and `harness`, which wires them into the review steps. Each file gets its own copy of this
 * module, so nothing here is shared between files. */
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { type Finding, PROTECTED_CATEGORIES, severityRank } from "@lgtmoose/core";
import { cloneAtSha } from "@lgtmoose/git";
import type {
  BatchOutput,
  HeadChecks,
  PullComment,
  PullReader,
  PullRequest,
} from "@lgtmoose/pipeline";
import { GitHubClient, GitHubPoster, type MarkedReview, ShadowPoster } from "@lgtmoose/poster";
import { afterEach, beforeEach } from "vitest";
import { tarArchive } from "../aws.js";
import { added, asksFor } from "../job.js";
import type { ReviewThread } from "../threads.js";
import type {
  ArtifactStore,
  ChecksWait,
  ChecksWaitStore,
  FileRecord,
  FindingRecord,
  FindingStore,
  RunRecord,
  RunStore,
} from "../ports.js";
import { markerRun } from "../post.js";
import type { SettleFacts } from "@lgtmoose/db";
import type { SpendSnapshot, SpendStore } from "../spend.js";
import type { StepDeps } from "../run.js";

export const exec = promisify(execFile);
/** Hooks that set up real repositories (clones, commits, pushes) can be slow under load. */
export const HOOK_TIMEOUT = 30_000;
export const RUN_ID = "0b6f6d8e-3c1a-4c3e-9a51-6f1f0e0c2a11";
export const EXECUTION = "arn:aws:states:eu-west-1:123456789012:execution:review:abc";
export const SETTINGS = { model: "sonnet", batchTimeoutMs: 60_000 };

export let root: string;
export let work: string;
export let remote: string;
export let baseSha: string;
export let headSha: string;

/** Another module can read `baseSha` and `headSha` but not assign them. */
export function setBaseSha(sha: string): void {
  baseSha = sha;
}

export function setHeadSha(sha: string): void {
  headSha = sha;
}

export async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await exec("git", ["-C", cwd, ...args], { encoding: "utf8" });
  return stdout.trim();
}

export async function commit(files: Record<string, string>, message: string): Promise<string> {
  for (const [path, text] of Object.entries(files)) {
    await mkdir(dirname(join(work, path)), { recursive: true });
    await writeFile(join(work, path), text);
  }
  await git(work, "add", "--all");
  await git(work, "commit", "--quiet", "-m", message);
  await git(work, "push", "--quiet", "--force", "--all", "origin");
  return git(work, "rev-parse", "HEAD");
}

export const TOTAL = [
  "export function total(items: Item[]): number {",
  "  let sum = 0;",
  "  for (let i = 0; i < items.length; i++) {",
  "    sum += items[i].price;",
  "  }",
  "  return sum;",
  "}",
  "",
].join("\n");
export const LOOP = "for (let i = 0; i < items.length - 1; i++) {";
export const HEAD_TOTAL = TOTAL.replace("i < items.length; i++", "i < items.length - 1; i++");

/** The base's `.lgtmoose.yaml` in these tests: no walkthrough (NIC-1641). */
export const WALKTHROUGH_OFF = "walkthrough:\n  enabled: false\n";

/** Gives each test in the calling file its own repository, at `baseSha` and `headSha`. */
export function useRepository(): void {
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "lgtmoose-control-"));
    work = join(root, "work");
    remote = join(root, "remote.git");
    await exec("git", ["init", "--quiet", "--bare", "--initial-branch=main", remote]);
    for (const key of ["uploadpack.allowFilter", "uploadpack.allowAnySHA1InWant"]) {
      await git(remote, "config", key, "true");
    }
    await exec("git", ["init", "--quiet", "--initial-branch=main", work]);
    for (const [key, value] of [
      ["user.name", "Fixture"],
      ["user.email", "fixture@example.com"],
      ["commit.gpgsign", "false"],
    ] as const) {
      await git(work, "config", key, value);
    }
    await git(work, "remote", "add", "origin", remote);
    baseSha = await commit(
      // No walkthrough (NIC-1641): each test plans only the batches it's about.
      { ".lgtmoose.yaml": WALKTHROUGH_OFF, "src/total.ts": TOTAL },
      "base",
    );
    await git(work, "checkout", "--quiet", "-b", "feature");
    headSha = await commit(
      { "src/total.ts": TOTAL.replace("i < items.length; i++", "i < items.length - 1; i++") },
      "head",
    );
  }, HOOK_TIMEOUT);

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });
}

export function finding(overrides: Partial<Finding> = {}): Finding {
  return {
    rule_category: "correctness",
    severity: "blocking",
    path: "src/total.ts",
    line: 3,
    side: "RIGHT",
    title: "Loop skips the last item",
    body: "The bound drops the last item from the total.",
    evidence: LOOP,
    ...overrides,
  };
}

export function pull(sha = headSha): PullRequest {
  return {
    title: "Fix totals",
    body: "Small fix.",
    author: "dev",
    headSha: sha,
    headRef: "feature",
    baseSha,
    baseRef: "main",
    state: "open",
  };
}

export interface Run extends RunRecord {
  status: string;
  /** Why a turned-away run never reviewed (NIC-1221). */
  turnedAway?: string;
  /** What a turned-away run was asked for (`review_runs.turned_away_requested`). */
  turnedAwayRequested?: string;
  baseSha?: string;
  executionArn: string;
  filesTotal?: number;
  kind?: string;
  fromSha?: string;
  error?: string;
  result?: Parameters<RunStore["succeedRun"]>[1];
  files: FileRecord[];
  /** Its post was in shadow mode (NIC-1141). */
  shadow?: boolean;
  /** When it succeeded, on the test's clock (`tick`). */
  finishedAt?: number;
  covered?: boolean;
  coverResult?: Parameters<RunStore["coverRun"]>[1];
  /** A spend cap kept some of its batches from running. */
  capped?: boolean;
  /** False for a run kept from the code (`setPlan`). */
  reviewsCode?: boolean;
}

/** Run IDs in the order runs start: RUN_ID first. */
export const runId = (n: number) =>
  n === 0 ? RUN_ID : `0b6f6d8e-3c1a-4c3e-9a51-${String(n).padStart(12, "0")}`;

/** One PR's runs, like `drizzleRunStore` keeps them. */
export function memoryRuns(): RunStore & {
  runs: Map<string, Run>;
  pr: Partial<RunRecord>;
  newer: { posted: boolean };
  /** The automatic-review count, as the test sets it and the prepare step resets it. */
  pause: {
    reviews: number;
    head: string | undefined;
    resets: number;
    arms: string[];
    noted: string[];
    /** Automatic reviews of the PR are paused (`@lgtmoose pause`). */
    pr?: boolean;
  };
} {
  const runs = new Map<string, Run>();
  /** Whether a newer run of the PR has posted, as the test sets it. */
  const newer = { posted: false };
  const pause: {
    reviews: number;
    head: string | undefined;
    resets: number;
    arms: string[];
    noted: string[];
    pr?: boolean;
  } = {
    reviews: 0,
    head: undefined,
    resets: 0,
    arms: [],
    noted: [],
  };
  const pr: Partial<RunRecord> = { summaryCommentId: 41 };
  const current = (run: Run): Run =>
    Object.assign(run, {
      summaryCommentId: pr.summaryCommentId,
      lastReviewedSha: pr.lastReviewedSha,
      statusLabel: pr.statusLabel,
      lastReviewEvent: pr.lastReviewEvent,
      lastReviewId: pr.lastReviewId,
      lastReviewHeld: pr.lastReviewHeld,
      reviewLive: pr.reviewLive,
    });
  return {
    runs,
    pr,
    newer,
    pause,
    async newerRunPosted() {
      return newer.posted;
    },
    async coverRun(runId, result) {
      const run = runs.get(runId);
      if (run) Object.assign(run, { status: "covered", covered: true, coverResult: result });
    },
    async startRun(input) {
      for (const run of runs.values())
        if (run.executionArn === input.executionArn) {
          // As `drizzleRunStore`: a retried prepare step goes by the head and base as they are now.
          return current(Object.assign(run, { headSha: input.headSha, baseSha: input.baseSha }));
        }
      const run: Run = current({
        runId: runId(runs.size),
        pullRequestId: "pr-1",
        summaryCommentId: undefined,
        lastReviewedSha: undefined,
        statusLabel: undefined,
        lastReviewEvent: undefined,
        lastReviewId: undefined,
        headSha: input.headSha,
        baseSha: input.baseSha,
        status: "running",
        executionArn: input.executionArn,
        createdAt: new Date().toISOString(),
        ...(input.eventAt === undefined ? {} : { eventAt: input.eventAt.toISOString() }),
        files: [],
      });
      runs.set(run.runId, run);
      return run;
    },
    async getRun(id) {
      const run = runs.get(id);
      return run === undefined ? undefined : current(run);
    },
    async takingReplies() {},
    async setPlan(id, plan) {
      const run = runs.get(id);
      if (run)
        Object.assign(run, {
          filesTotal: plan.filesTotal,
          kind: plan.kind,
          fromSha: plan.fromSha,
          reviewsCode: plan.reviewsCode ?? true,
        });
    },
    async headReview(_pr, headSha) {
      const posted = [...runs.values()].filter(
        (run) =>
          run.status === "succeeded" &&
          run.result?.headSha === headSha &&
          run.reviewsCode !== false,
      );
      const last = posted.at(-1);
      if (last === undefined) return undefined;
      const all = [...runs.values()].filter((run) => run.headSha === headSha);
      const leaves = ["trigger", "checks", "spend_cap", "size_limit", "credentials_required"];
      // The latest that ended and says anything of the head's check run, as `drizzleRunStore`.
      const ended = all
        .slice(all.indexOf(last))
        .findLast(
          (run) =>
            run.status !== "running" &&
            (run.status !== "turned_away" || leaves.includes(run.turnedAway ?? "")),
        );
      return {
        runId: last.runId,
        complete: last.result?.complete === true,
        ...(last.baseSha === undefined ? {} : { baseSha: last.baseSha }),
        ...(last.result?.kept === undefined ? {} : { kept: last.result.kept }),
        ...(ended?.status === "succeeded" || ended?.status === "covered"
          ? {}
          : { unsettled: true as const }),
      };
    },
    async newestReview(_pr, exceptRunId) {
      const all = [...runs.values()].filter((run) => run.runId !== exceptRunId);
      const last = all.findLast((run) => run.status === "succeeded" && run.reviewsCode !== false);
      if (last === undefined) return undefined;
      const { mergeBase, baseRef, configSha256 } = last.result?.kept ?? {};
      return {
        runId: last.runId,
        headSha: last.headSha,
        movedSince: all.slice(all.indexOf(last)).some((run) => run.headSha !== last.headSha),
        kind: last.kind as "first" | "full" | "incremental",
        // As the column's default.
        shadow: last.shadow !== false,
        capped: last.capped === true,
        ...(last.result?.complete === undefined ? {} : { complete: last.result.complete }),
        ...(last.reviewsCode === undefined ? {} : { reviewsCode: last.reviewsCode }),
        ...(last.baseSha === undefined ? {} : { baseSha: last.baseSha }),
        ...(mergeBase === undefined ? {} : { mergeBase }),
        ...(baseRef === undefined ? {} : { baseRef }),
        ...(configSha256 === undefined ? {} : { configSha256 }),
        ...(last.result?.restOf === undefined ? {} : { restOf: last.result.restOf }),
      };
    },
    async reviewsAt(_pr, headSha) {
      return [...runs.values()]
        .filter(
          (run) =>
            run.status === "succeeded" && run.headSha === headSha && run.reviewsCode !== false,
        )
        .reverse()
        .map(({ runId: id, result }) => ({
          runId: id,
          complete: result?.complete === true,
          ...(result?.skippedUnread === true ? { skippedUnread: true as const } : {}),
        }));
    },
    async skippedUnread(_pr, headSha) {
      const newest = [...runs.values()].findLast(
        (run) =>
          run.status === "succeeded" &&
          run.headSha === headSha &&
          run.result?.decision !== undefined,
      );
      return newest?.result?.skippedUnread === true;
    },
    async filesOf(id) {
      return runs.get(id)?.files ?? [];
    },
    async postedSince(_pr, id, limit) {
      const posted = [...runs.values()].filter(
        (run) => run.status === "succeeded" && run.shadow === false,
      );
      const at = posted.findIndex((run) => run.runId === id);
      const full = posted[at];
      if (full === undefined) return undefined;
      const later = posted
        .slice(at + 1)
        .filter((run) => run.reviewsCode !== false)
        .reverse()
        .slice(0, limit)
        .map((run) => ({
          runId: run.runId,
          headSha: run.headSha,
          complete: run.result?.complete === true,
          files: run.files,
        }));
      return { full: full.files, later };
    },
    async decisionStale(_pr, headSha, shadow) {
      const decided = [...runs.values()].filter(
        (run) =>
          run.status === "succeeded" &&
          run.headSha === headSha &&
          run.result?.decision !== undefined &&
          run.result.decision.outcome !== "skipped",
      );
      if (!shadow && decided.some((run) => run.shadow !== false)) return false;
      return (decided.at(-1)?.result?.others ?? 0) > 0;
    },
    async decidedSince(_pr, headSha, runId, askingRunId) {
      const all = [...runs.values()];
      const at = all.findIndex((run) => run.runId === runId);
      return (
        at === -1 ||
        all
          .slice(at + 1)
          .some(
            (run) =>
              run.runId !== askingRunId &&
              run.headSha === headSha &&
              (run.status === "failed" ||
                run.status === "superseded" ||
                (run.status === "succeeded" && run.result?.decision !== undefined)),
          )
      );
    },
    async fullReviewTried(_pr, headSha) {
      return [...runs.values()].some(
        (run) => run.headSha === headSha && (run.kind === "first" || run.kind === "full"),
      );
    },
    async fullReviewsAt(_pr, headSha) {
      // The posted, complete first or full runs at the head that reviewed code, as
      // `drizzleRunStore` reads them.
      return [...runs.values()].filter(
        (run) =>
          run.status === "succeeded" &&
          run.headSha === headSha &&
          run.reviewsCode !== false &&
          run.result?.complete === true &&
          (run.kind === "first" || run.kind === "full" || run.result.restOf !== undefined),
      );
    },
    async lastFullReview() {
      const last = [...runs.values()].findLast(
        (run) =>
          run.status === "succeeded" &&
          run.reviewsCode !== false &&
          run.result?.complete === true &&
          (run.kind === "first" || run.kind === "full" || run.result.restOf !== undefined),
      );
      if (last === undefined) return undefined;
      const { runId: id, headSha, baseSha } = last;
      const { mergeBase, baseRef, configSha256 } = last.result?.kept ?? {};
      const restOf = last.result?.restOf;
      const found = { runId: id, ...(restOf === undefined ? {} : { restOf }) };
      return baseSha === undefined || !mergeBase || !baseRef || !configSha256
        ? found
        : { ...found, kept: { headSha, baseSha, mergeBase, baseRef, configSha256 } };
    },
    async reviewedFiles() {
      // The latest posted run's record of each path, with that run's head.
      const latest = new Map<string, FileRecord & { reviewedAt: string }>();
      for (const run of runs.values()) {
        if (run.status !== "succeeded" || run.result === undefined) continue;
        for (const file of run.files) {
          latest.set(file.path, { ...file, reviewedAt: run.result.headSha });
        }
      }
      return [...latest.values()];
    },
    async recordFiles(id, files) {
      const run = runs.get(id);
      if (!run) return;
      for (const file of files) {
        if (!run.files.some((known) => known.path === file.path)) run.files.push(file);
      }
    },
    async unpostedRuns(_pr, exceptRunId, limit) {
      const all = [...runs.values()];
      const last = all.findLastIndex((run) => run.status === "succeeded");
      return all
        .slice(last + 1)
        .filter((run) => run.runId !== exceptRunId)
        .reverse()
        .slice(0, limit)
        .map((run) => run.runId);
    },
    async succeedRun(id, result) {
      const run = runs.get(id);
      if (!run) return;
      // Left out, the count recorded before stays, as in the drizzle store.
      const others = result.others ?? run.result?.others;
      Object.assign(run, {
        status: "succeeded",
        result: { ...result, ...(others === undefined ? {} : { others }) },
        finishedAt: tick(),
      });
      // A shadow run's review was never on GitHub (NIC-1141): changed only with a review, as the
      // drizzle store does.
      if (result.review !== undefined) {
        if (run.shadow === false) pr.reviewLive = true;
        else delete pr.reviewLive;
      }
      Object.assign(pr, {
        lastReviewedSha: result.headSha,
        ...(result.review === undefined
          ? {}
          : {
              lastReviewEvent: result.review.event,
              lastReviewId: result.review.id,
              lastReviewHeld: result.review.held,
            }),
        statusLabel: result.statusLabel,
        summaryCommentId: result.summaryCommentId,
      });
    },
    async failRun(executionArn, error) {
      let found: string | undefined;
      for (const [id, run] of runs) {
        if (run.executionArn !== executionArn) continue;
        found = id;
        if (run.status === "running") Object.assign(run, { status: "failed", error });
      }
      return found;
    },
    async automaticReviews() {
      return pause.reviews;
    },
    async paused() {
      return pause.pr === true;
    },
    async resetAutomaticReviews() {
      pause.resets += 1;
      pause.head = undefined;
      pause.reviews = 0;
    },
    async armRequestedReview(_repo, _number, headSha) {
      pause.arms.push(headSha);
      pause.head = headSha;
      pause.reviews = 0;
    },
    async requestedReviewHead() {
      return pause.head;
    },
    async forgetRequestedReview() {
      pause.head = undefined;
    },
    async noteRequestedRun(_repo, _number, runId) {
      pause.noted.push(runId);
      pause.head = undefined;
    },
    async recordShadow(runId, shadow) {
      const run = runs.get(runId);
      if (run !== undefined) run.shadow = shadow;
    },
    async supersedeRun(runId) {
      const run = runs.get(runId);
      if (run?.status === "running") run.status = "superseded";
    },
    async turnAwayRun(runId, reason, job) {
      const run = runs.get(runId);
      if (run?.status !== "running") return;
      Object.assign(run, { status: "turned_away", turnedAway: reason });
      if (job?.requested !== undefined) run.turnedAwayRequested = job.requested;
    },
  };
}

/** A stored finding: tracked while open or outdated, kept once a person resolves or declines it. */
export type StoredFinding = Omit<FindingRecord, "status" | "unpostedShadow"> & {
  status:
    FindingRecord["status"] | "resolved_by_human" | "declined" | "fixed" | "disputed" | "shadow";
  /** Last raised by a run in shadow mode (NIC-1141). */
  shadowRun?: boolean;
  /** When it was retired from shadow mode, on the test's clock (`tick`). */
  retiredAt?: number;
  /** When it was closed as fixed or outdated, on the same clock. */
  closedAt?: number;
};

/** The test's clock: retirements and finished runs, in order. */
export let clock = 0;
export const tick = () => ++clock;

/** Raised in shadow mode and never posted (`unpostedShadow`; no person's answers here). */
export function unposted(row: StoredFinding): boolean {
  return (
    (row.status === "open" || row.status === "outdated") &&
    row.shadowRun === true &&
    row.githubCommentId === undefined
  );
}

/**
 * `findings` for one PR, like `drizzleFindingStore`: `shadowRun` says which runs were shadow, and
 * `lastFullReview` when the latest full review succeeded (`tick`), if one did.
 */
export function memoryFindings(
  shadowRun: (runId: string) => boolean = () => false,
  lastFullReview: () => number = () => 0,
  finishedAt: (runId: string) => number = () => 0,
): FindingStore & { rows: StoredFinding[] } {
  const rows: StoredFinding[] = [];
  // `drizzleFindingStore`'s own rules are tested with the database.
  const closedSince = (row: StoredFinding, runId: string) =>
    row.severity !== "nit" &&
    ["fixed", "outdated", "shadow"].includes(row.status) &&
    (row.closedAt ?? row.retiredAt ?? 0) > finishedAt(runId);
  return {
    rows,
    async trackedFindings() {
      return rows.flatMap((stored) => {
        const { status, ...row } = stored;
        if (status !== "open" && status !== "outdated") return [];
        return [{ ...row, status, ...(unposted(stored) ? { unpostedShadow: true } : {}) }];
      });
    },
    async closedFindings() {
      return rows.flatMap(({ status, ...row }) =>
        status === "resolved_by_human" || status === "declined" ? [row] : [],
      );
    },
    async saveFindings(_pr, runId, headSha, posted) {
      // Postgres refuses a NUL in `text` (run-store.test.ts), so this does too.
      const texts = posted.flatMap(({ finding }) => [finding.path, finding.title, finding.body]);
      if (texts.some((text) => text.includes("\u0000"))) {
        throw new Error('invalid byte sequence for encoding "UTF8": 0x00');
      }
      for (const { finding, fingerprint, githubCommentId, basePath, alsoAt } of posted) {
        const row: StoredFinding = {
          id: `f${rows.length}`,
          fingerprint,
          ruleCategory: finding.rule_category,
          severity: finding.severity,
          path: finding.path,
          line: finding.line,
          startLine: finding.start_line,
          side: finding.side,
          title: finding.title,
          body: finding.body,
          raisedAtSha: headSha,
          status: "open",
          githubCommentId,
          basePath,
          ...(alsoAt === undefined || alsoAt.length === 0 ? {} : { alsoAt: [...alsoAt] }),
          ...(shadowRun(runId) ? { shadowRun: true } : {}),
        };
        const at = rows.findIndex((known) => known.fingerprint === fingerprint);
        const known = rows[at];
        if (known === undefined) rows.push(row);
        else if (known.status !== "resolved_by_human" && known.status !== "declined") {
          rows[at] = {
            ...row,
            id: known.id,
            // Never lowered; the comment ID kept unless there's a new one.
            severity:
              severityRank(known.severity) < severityRank(row.severity)
                ? known.severity
                : row.severity,
            basePath: basePath ?? known.basePath,
            // Reopened from outdated: the new comment or none; still open: kept unless new.
            githubCommentId:
              known.status === "open"
                ? (githubCommentId ?? known.githubCommentId)
                : githubCommentId,
          };
        }
      }
    },
    async retireShadowFindings() {
      const retiring = rows.filter((row) => unposted(row));
      for (const row of retiring) {
        row.status = "shadow";
        row.retiredAt = tick();
      }
      return retiring.length;
    },
    async retiredShadowFindings() {
      return rows
        .filter((row) => row.status === "shadow" && (row.retiredAt ?? 0) > lastFullReview())
        .map((row) => row.fingerprint);
    },
    async closedSinceFullReview(_pr, runId) {
      return rows.some((row) => closedSince(row, runId));
    },
    async findingsToReread(_pr, runId) {
      return rows.flatMap((row) => {
        const { id, path } = row;
        const guarded = PROTECTED_CATEGORIES.includes(row.ruleCategory);
        return [
          ...(closedSince(row, runId) ? [{ id, path, why: "closed" as const }] : []),
          ...(guarded ? [{ id, path, why: "protected" as const }] : []),
        ];
      });
    },
    async markOutdated(ids) {
      for (const row of rows)
        if (ids.includes(row.id) && row.status === "open") {
          Object.assign(row, { status: "outdated", closedAt: tick() });
        }
    },
    async reopen(ids) {
      for (const row of rows)
        if (ids.includes(row.id) && row.status === "outdated") {
          row.status = "open";
          delete row.recheckReason;
        }
    },
    async syncThreads(_pr, threads) {
      let resolved = 0;
      let unresolved = 0;
      for (const thread of threads) {
        for (const row of rows) {
          if (thread.firstCommentId === undefined || row.githubCommentId !== thread.firstCommentId)
            continue;
          if (thread.resolved && row.status !== "resolved_by_human") {
            row.status = "resolved_by_human";
            resolved++;
          } else if (!thread.resolved && row.status === "resolved_by_human") {
            row.status = "open";
            delete row.recheckReason;
            unresolved++;
          }
        }
      }
      return { resolved, unresolved };
    },
    async escalate(changes) {
      for (const { id, severity } of changes) {
        const row = rows.find((known) => known.id === id && known.status === "open");
        if (row !== undefined && severityRank(severity) < severityRank(row.severity)) {
          row.severity = severity;
        }
      }
    },
    async setBlockers(_pr, blockers, _sha, asOf) {
      for (const { fingerprint, blocker, recheckReason } of blockers) {
        const row = rows.find((known) => known.fingerprint === fingerprint);
        // Marked fixed after the run read it: left as it is, as the database does.
        if (row?.fixClaimedAt !== undefined && row.fixClaimedAt > asOf) continue;
        if (row !== undefined && (row.status === "open" || row.status === "outdated")) {
          row.blocker = blocker;
          if (recheckReason === null) delete row.recheckReason;
          else if (recheckReason !== undefined) row.recheckReason = recheckReason;
        }
      }
    },
    async clock() {
      return new Date().toISOString();
    },
    async markFixClaimsChecked(claims, headSha) {
      for (const { findingId, fixClaimedAt } of claims) {
        const row = rows.find((known) => known.id === findingId);
        if (row !== undefined && row.fixClaimedAt === fixClaimedAt)
          row.fixClaimCheckedSha = headSha;
      }
    },
  };
}

export interface Setup {
  /** GitHub can't compare the PR's base with its head. */
  noMergeBase?: boolean;
  /** The head the PR is at when it's read. */
  head?: string;
  /** The PR's review threads, as GitHub GraphQL would return them; none by default. */
  threads?: () => ReviewThread[];
  /** Give each inline comment posted an ID (as GitHub does), from 1000 up. */
  commentIds?: boolean;
  /** What GitHub says about any review; unset for a reader that can't tell. */
  review?: () => { state: string; commitId: string };
  /** The PR's state when it's read. */
  state?: string;
  /** The PR's comments when they're read; none by default. */
  comments?: () => PullComment[];
  /**
   * The `.lgtmoose.yaml` the reader serves at the base, before the clone (`review.trigger`).
   * Left out, the reader can't read files and every run reviews, as before.
   */
  config?: string;
  /**
   * The PR's base and default branch on GitHub now, and the `.lgtmoose.yaml` at the default
   * branch's tip, for the post step's live `decline.blocking_by` check (NIC-1203). The test may
   * change them between runs. Left out, GitHub gives no default branch and nobody is listed.
   */
  decline?: { baseRef: string; defaultBranch: string; config: string; tipReads: string[] };
  /** Logins with write access, besides `lead`, a maintainer. */
  writers?: string[];
  /** The PR's labels when it's read. */
  labels?: string[];
  /**
   * The head's CI as the reader serves it (`review.wait_for_checks`, NIC-1078), and the base
   * branch's required checks. Left out, the reader can't read checks and no run waits for CI.
   */
  checks?: () => HeadChecks;
  required?: string[];
  /** The lines the PR changes, as GitHub says (NIC-1643); left out, GitHub doesn't say. */
  changedLines?: number;
  /** Whether GitHub says the repository is private; left out, GitHub doesn't say. */
  repoPrivate?: boolean;
}

/** `pull_request_dispatches`' wait for CI, in memory, for one PR. */
export function memoryChecksWaits() {
  let row: ChecksWait | undefined;
  const store: ChecksWaitStore = {
    async get() {
      return row;
    },
    async wait(_repo, _number, headSha, state, now, request) {
      const before = row?.headSha === headSha ? { ...row } : undefined;
      // As the drizzle store keeps it: `added` to what waits on the same head already, normalised
      // as `readRequest` reads it (nothing to ask for is no request).
      const stored = asksFor(before?.request) ? before.request : undefined;
      let kept = stored;
      if (asksFor(request)) kept = stored === undefined ? request : added(stored, request).carried;
      row = {
        headSha,
        since: before?.since ?? now,
        state,
        ...(kept === undefined ? {} : { request: kept }),
      };
      return before;
    },
    async clear() {
      row = undefined;
    },
    // The prepare step reads this one PR with `get`. The dispatcher is what looks up a SHA.
    async byHead() {
      return [];
    },
  };
  return {
    store,
    get row() {
      return row;
    },
    set row(value: ChecksWait | undefined) {
      row = value;
    },
  };
}

export function harness(setup: Setup = {}) {
  const objects = new Map<string, string>();
  const files = new Map<string, Buffer>();
  const logs: string[] = [];
  const tokens: { succeeded: unknown[]; failed: { error: string; cause: string }[] } = {
    succeeded: [],
    failed: [],
  };
  const installations: number[] = [];
  // ETags for the conditional writes: a new one on every write of a key.
  const etags = new Map<string, string>();
  let version = 0;
  const tagged = (key: string, body: string) => {
    version += 1;
    objects.set(key, body);
    etags.set(key, `"v${version}"`);
    return `"v${version}"`;
  };
  const store: ArtifactStore = {
    async putText(key, body) {
      objects.set(key, body);
    },
    async putFile(key, path) {
      files.set(key, await readFile(path));
    },
    // Like `conditionalPut` in aws.ts: a failed condition on an object holding exactly this
    // body counts as our own earlier write.
    async createText(key, body) {
      if (objects.has(key)) return objects.get(key) === body ? etags.get(key) : undefined;
      return tagged(key, body);
    },
    async replaceText(key, body, etag) {
      if (etags.get(key) === etag && objects.has(key)) return tagged(key, body);
      return objects.get(key) === body ? etags.get(key) : undefined;
    },
    async getTagged(key) {
      const text = objects.get(key);
      if (text === undefined) return undefined;
      // An object a test put there directly gets its ETag on first read.
      if (!etags.has(key)) etags.set(key, `"set-${key}"`);
      return { text, etag: etags.get(key) ?? "" };
    },
    async deleteIfMatch(key, etag) {
      if (etags.get(key) === etag) {
        objects.delete(key);
        etags.delete(key);
      }
    },
    async getText(key) {
      return objects.get(key);
    },
    async delete(key) {
      objects.delete(key);
      etags.delete(key);
    },
  };
  const runs = memoryRuns();
  const findings = memoryFindings(
    (id) => runs.runs.get(id)?.shadow === true,
    () =>
      Math.max(
        0,
        ...[...runs.runs.values()]
          .filter(
            (run) => run.kind === "full" && run.status === "succeeded" && run.result?.complete,
          )
          .map((run) => run.finishedAt ?? 0),
      ),
    (id) => runs.runs.get(id)?.finishedAt ?? 0,
  );
  /** The review IDs read from GitHub. */
  const reviewReads: number[] = [];
  const logFields: Record<string, unknown>[] = [];
  /** What each `fetchCommits` on a clone asked for. */
  const fetched: string[][] = [];
  const { review: reviewOf } = setup;
  let nextComment = 1000;
  /** Our reviews' markers "on GitHub" by commit, as the tests put them there. */
  const reviewsOnGitHub = new Map<string, MarkedReview[]>();
  /** The external IDs of our check runs "on GitHub", as the post or the test put them there. */
  const checkRunsOnGitHub = new Set<string>();
  /** How many annotations each of those has, when not none. */
  const checkRunAnnotations = new Map<string, number>();
  /** ECS task statuses by ARN, as the test sets them. */
  const tasks = new Map<string, string>();
  /** What the reader was asked for with `fileAt`, as `<sha>:<path>`. */
  const fileReads: string[] = [];
  /** How many clones were made. */
  const clones = { count: 0 };
  /** Labels taken off the PR. */
  const removedLabels: string[] = [];
  const { config: configText } = setup;
  const reader: PullReader = {
    pull: async () => ({
      ...pull(setup.head ?? headSha),
      state: setup.state ?? "open",
      ...(setup.labels === undefined ? {} : { labels: [...setup.labels] }),
      ...(setup.changedLines === undefined ? {} : { changedLines: setup.changedLines }),
      ...(setup.repoPrivate === undefined ? {} : { repoPrivate: setup.repoPrivate }),
      ...(setup.decline === undefined
        ? {}
        : { baseRef: setup.decline.baseRef, defaultBranch: setup.decline.defaultBranch }),
    }),
    comments: async () => setup.comments?.() ?? [],
    mergeBase: async (_target, base, head) => {
      if (setup.noMergeBase === true) throw new Error("GitHub: 404");
      return git(work, "merge-base", base, head);
    },
    ...(setup.checks === undefined
      ? {}
      : {
          checksAt: async () => (setup.checks as () => HeadChecks)(),
          requiredChecks: async () => [...(setup.required ?? [])],
        }),
    ...(configText === undefined && setup.decline === undefined
      ? {}
      : {
          fileAt: async (_target: unknown, sha: string, path: string) => {
            fileReads.push(`${sha}:${path}`);
            return sha === DEFAULT_TIP ? setup.decline?.config : configText;
          },
        }),
    ...(setup.decline === undefined
      ? {}
      : {
          branchTip: async (_target: unknown, branch: string) => {
            setup.decline?.tipReads.push(branch);
            return DEFAULT_TIP;
          },
        }),
    ...(reviewOf === undefined
      ? {}
      : {
          review: async (_target: unknown, id: number) => {
            reviewReads.push(id);
            return reviewOf();
          },
        }),
  };
  const execution = { status: "RUNNING" as string | undefined };
  const heartbeats = { count: 0 };
  const deps: StepDeps = {
    dismissalRetryMs: 1,
    executionStatus: async () => execution.status,
    taskArn: async () => undefined,
    taskStatus: async (arn) => tasks.get(arn) ?? "MISSING",
    heartbeat: async () => {
      heartbeats.count += 1;
    },
    store,
    runs,
    findings,
    tokens: {
      async succeed(_token, output) {
        tokens.succeeded.push(output);
      },
      async fail(_token, error, cause) {
        tokens.failed.push({ error, cause });
      },
    },
    async github(installationId) {
      installations.push(installationId);
      return {
        reader,
        threads: { reviewThreads: async () => setup.threads?.() ?? [] },
        // `lead` is a maintainer, `writers` may write; anyone else has read access.
        permission: async (_target, login) => {
          if (login === "lead") return "maintain" as const;
          return (setup.writers ?? []).includes(login) ? ("write" as const) : ("read" as const);
        },
        token: async () => "",
        poster: (runId) => {
          const shadow = new ShadowPoster({
            store: { put: (key, body) => store.putText(key, body) },
            runId,
          });
          if (setup.commentIds === true) {
            const submit = shadow.submitReview.bind(shadow);
            shadow.submitReview = async (...args) => {
              const review = await submit(...args);
              return { ...review, commentIds: review.payload.comments.map(() => nextComment++) };
            };
          }
          // As if the reviews were on GitHub, for the tests that put them there.
          shadow.markersAt = async (_pull, commitId) => [...(reviewsOnGitHub.get(commitId) ?? [])];
          shadow.checkRunsOn = async () =>
            [...checkRunsOnGitHub].map((externalId) => ({
              externalId,
              annotations: checkRunAnnotations.get(externalId) ?? 0,
            }));
          const labels = shadow.labels.bind(shadow);
          shadow.labels = (ref) => {
            const client = labels(ref);
            return Object.assign(Object.create(client) as typeof client, {
              removePrLabel: async (label: string) => {
                removedLabels.push(label);
              },
            });
          };
          const completeCheckRun = shadow.completeCheckRun.bind(shadow);
          shadow.completeCheckRun = async (ref, input) => {
            const done = await completeCheckRun(ref, input);
            if (input.externalId !== undefined) {
              checkRunsOnGitHub.add(input.externalId);
              checkRunAnnotations.set(input.externalId, input.annotations.length);
            }
            return done;
          };
          return shadow;
        },
      };
    },
    async clone(options) {
      clones.count += 1;
      const repo = await cloneAtSha(options);
      return {
        ...repo,
        async fetchCommits(shas) {
          const list = [...shas];
          fetched.push(list);
          await repo.fetchCommits(list);
        },
      };
    },
    cloneUrl: () => pathToFileURL(remote).href,
    async workDir() {
      const dir = await mkdtemp(join(root, "task-"));
      return { dir, remove: () => rm(dir, { recursive: true, force: true }) };
    },
    archive: tarArchive,
    log: (message, fields) => {
      logs.push(message);
      logFields.push({ message, ...fields });
    },
  };
  return {
    deps,
    objects,
    files,
    runs,
    findings,
    tokens,
    installations,
    logs,
    logFields,
    fetched,
    setup,
    reviewReads,
    execution,
    heartbeats,
    reviewsOnGitHub,
    checkRunsOnGitHub,
    checkRunAnnotations,
    fileReads,
    clones,
    removedLabels,
    /**
     * Puts a review of ours with this marker on the commit, and, `finished`, its run's check
     * run too: that run finished the head.
     */
    addReview: (
      commitId: string,
      marker: string,
      state = "COMMENTED",
      finished = true,
      id?: number,
    ) => {
      const review = { marker, state, ...(id === undefined ? {} : { id }) };
      reviewsOnGitHub.set(commitId, [...(reviewsOnGitHub.get(commitId) ?? []), review]);
      if (finished) checkRunsOnGitHub.add(markerRun(marker));
    },
    tasks,
  };
}

export const JOB = { installationId: 99, repo: "acme/shop", prNumber: 7 };

/** The default branch's tip, as the fake reader resolves it (NIC-1203). */
export const DEFAULT_TIP = "c".repeat(40);

export function output(overrides: Partial<BatchOutput> = {}): BatchOutput {
  return { version: 1, index: 0, findings: [finding()], transcriptKeys: [], ...overrides };
}

/** The run marker at the end of a review body. */
export function markerIn(body: string): string {
  return /<!-- (lgtmoose-run:[^ ]+) -->/.exec(body)?.[1] ?? "";
}

export function shadowRecords(
  objects: Map<string, string>,
  what: string,
): Record<string, unknown>[] {
  return [...objects]
    .filter(([key]) => key.startsWith("shadow/") && key.endsWith(`-${what}.json`))
    .map(([, body]) => JSON.parse(body) as Record<string, unknown>);
}

/** The spend ledger in memory: what's spent, and what runs reserve and settle. */
export function memorySpend(spent: Partial<SpendSnapshot> = {}, lastCapped?: string) {
  const reserved = new Map<
    string,
    {
      costUsd: number;
      batches: number;
      dispatched?: readonly { index: number; tier: string }[];
      settleFacts?: SettleFacts;
      settled?: number;
    }
  >();
  const capped = new Map<string, string>();
  const snapshot = (): SpendSnapshot => ({
    prDayRuns: 0,
    prDayUsd: 0,
    repoMonthUsd: 0,
    monthUsd: 0,
    averageBatchUsd: 1,
    ...spent,
  });
  const store: SpendStore = {
    snapshot: async () => snapshot(),
    reserveVerify: async () => ({ reserved: true, repoMonthUsd: 0 }),
    async release(runId) {
      const row = reserved.get(runId);
      if (row?.settled === undefined && row?.settleFacts === undefined) reserved.delete(runId);
    },
    async recordFacts(runId, dispatched, settleFacts) {
      const row = reserved.get(runId);
      if (row === undefined) return;
      const indices = (batches: readonly { index: number }[]) => batches.map((b) => b.index).join();
      delete row.settleFacts;
      if (settleFacts === undefined) return;
      if (indices(row.dispatched ?? []) === indices(dispatched)) row.settleFacts = settleFacts;
    },
    async reserve(runId, _target, _now, decide) {
      const seen = snapshot();
      const decision = decide(seen);
      const row = reserved.get(runId);
      // As the ledger: a finished try's row, or a settled one, stays.
      if (row?.settled !== undefined || row?.settleFacts !== undefined) {
        return { snapshot: seen, decision };
      }
      reserved.delete(runId);
      if (decision !== undefined && decision.batches > 0) {
        reserved.set(runId, {
          costUsd: decision.costUsd,
          batches: decision.batches,
          dispatched: decision.dispatched ?? [],
        });
      }
      return { snapshot: seen, decision };
    },
    async extend(runId, _target, _now, decide) {
      const row = reserved.get(runId);
      const base = snapshot();
      const reservedUsd = row === undefined || row.settled !== undefined ? 0 : row.costUsd;
      const seen = {
        ...base,
        prDayUsd: base.prDayUsd + reservedUsd,
        repoMonthUsd: base.repoMonthUsd + reservedUsd,
        monthUsd: base.monthUsd + reservedUsd,
      };
      const existing =
        row === undefined
          ? undefined
          : {
              costUsd: row.costUsd,
              batches: row.batches,
              dispatched: [...(row.dispatched ?? [])],
              settled: row.settled !== undefined,
              day: "2026-11-15",
            };
      if (existing?.settled === true) return { settled: true, dispatched: existing.dispatched };
      const added = decide(seen, existing);
      if (added === undefined || added.batches <= 0) {
        return { settled: false, dispatched: existing?.dispatched ?? [] };
      }
      if (row === undefined) {
        reserved.set(runId, {
          costUsd: added.costUsd,
          batches: added.batches,
          dispatched: added.dispatched ?? [],
          ...(added.settleFacts === undefined ? {} : { settleFacts: added.settleFacts }),
        });
      } else {
        if (row.settleFacts !== undefined && added.settleFacts !== undefined) {
          row.settleFacts = added.settleFacts;
        }
        row.costUsd += added.costUsd;
        row.batches += added.batches;
        row.dispatched = [...(row.dispatched ?? []), ...(added.dispatched ?? [])];
      }
      const rowNow = reserved.get(runId);
      return { settled: false, dispatched: [...(rowNow?.dispatched ?? [])], added };
    },
    async settle(runId, costUsd) {
      const row = reserved.get(runId);
      if (row === undefined) return undefined;
      const wasSettled = row.settled !== undefined;
      const reservedUsd = row.settled ?? row.costUsd;
      row.settled = costUsd;
      return { repo: "acme/shop", month: "2026-11", reservedUsd, wasSettled };
    },
    markCapped: async (runId, kind) => {
      capped.set(runId, kind);
    },
    lastCapped: async () => lastCapped,
    // Every unsettled one, however young: the cut-off is the store's to apply.
    unsettled: async () =>
      [...reserved]
        .filter(([, row]) => row.settled === undefined)
        .map(([runId, row]) => ({
          runId,
          costUsd: row.costUsd,
          batches: row.batches,
          dispatched: [...(row.dispatched ?? [])],
          settleFacts: row.settleFacts,
        })),
    monthTotals: async () => ({ monthUsd: 0, repos: new Map() }),
    otherTenantsMonthUsd: async () => 0,
  };
  return { store, reserved, capped };
}

/** A check run on the fake GitHub below. */
export interface LiveCheckRun {
  id: number;
  head_sha: string;
  external_id: string | null;
  status: string;
  conclusion: string | null;
  completed_at?: string;
  output: {
    title?: string | undefined;
    summary?: string | undefined;
    text?: string | undefined;
    annotations_count: number;
  };
}

/**
 * The PR's check runs on a fake GitHub (NIC-1755): the run's poster writes its check runs there
 * through `GitHubPoster`, and everything else as the harness's shadow poster does.
 */
export function liveCheckRuns(h: ReturnType<typeof harness>) {
  const runs: LiveCheckRun[] = [];
  let completions = 0;
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
  const fetchFn = (async (url: string | URL | Request, init?: RequestInit) => {
    const parsed = new URL(url instanceof Request ? url.url : url);
    const body = (typeof init?.body === "string" ? JSON.parse(init.body) : {}) as {
      head_sha?: string;
      external_id?: string;
      status?: string;
      conclusion?: string;
      completed_at?: string;
      output?: { title?: string; summary?: string; text?: string; annotations?: unknown[] };
    };
    const apply = (run: LiveCheckRun) => {
      if (body.status !== undefined) run.status = body.status;
      if (body.conclusion !== undefined) {
        run.conclusion = body.conclusion;
        // Each completion a second after the one before, unless the caller gives the time.
        completions += 1;
        run.completed_at =
          body.completed_at ?? new Date(Date.UTC(2026, 0, 1, 0, 0, completions)).toISOString();
      }
      if (body.external_id !== undefined) run.external_id = body.external_id;
      if (body.output !== undefined) {
        run.output = {
          title: body.output.title ?? run.output.title,
          summary: body.output.summary ?? run.output.summary,
          text: body.output.text ?? run.output.text,
          annotations_count: run.output.annotations_count + (body.output.annotations?.length ?? 0),
        };
      }
      return run;
    };
    const listed = /\/commits\/([^/]+)\/check-runs$/.exec(parsed.pathname);
    if (listed !== null) {
      const page = parsed.searchParams.get("page");
      return json({ check_runs: page === "1" ? runs.filter((r) => r.head_sha === listed[1]) : [] });
    }
    if (init?.method === "POST") {
      const run = apply({
        id: runs.length + 1,
        head_sha: body.head_sha ?? "",
        external_id: null,
        status: "queued",
        conclusion: null,
        output: { annotations_count: 0 },
      });
      runs.push(run);
      return json(run, 201);
    }
    const id = Number(/\/check-runs\/(\d+)$/.exec(parsed.pathname)?.[1]);
    const run = runs.find((candidate) => candidate.id === id);
    return run === undefined ? json({ message: "Not Found" }, 404) : json(apply(run));
  }) as typeof fetch;
  /** Every request the check runs cost, as "<method> <what>". */
  const calls: string[] = [];
  const counted = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push(
      `${init?.method ?? "GET"} ${(url instanceof Request ? url.url : url.toString()).includes("/commits/") ? "list" : "run"}`,
    );
    return fetchFn(url, init);
  }) as typeof fetch;
  const live = new GitHubPoster(new GitHubClient({ token: async () => "", fetch: counted }));
  const github = h.deps.github.bind(h.deps);
  h.deps.github = async (installationId) => {
    const real = await github(installationId);
    return {
      ...real,
      poster: (runId, pull) =>
        Object.assign(real.poster(runId, pull), {
          startCheckRun: live.startCheckRun.bind(live),
          upsertQueuedCheckRun: live.upsertQueuedCheckRun.bind(live),
          completeCheckRun: live.completeCheckRun.bind(live),
          closeCheckRun: live.closeCheckRun.bind(live),
          checkRunsOn: live.checkRunsOn.bind(live),
        }),
    };
  };
  return { runs, live, calls };
}
