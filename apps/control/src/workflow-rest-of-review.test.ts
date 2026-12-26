import type { Finding } from "@lgtmoose/core";
import type { Repo } from "@lgtmoose/git";
import { runKeys } from "@lgtmoose/pipeline";
import { budgetsSchema } from "@lgtmoose/config";
import { describe, expect, it } from "vitest";
import { carrying, workflowJobSchema } from "./job.js";
import { post } from "./post.js";
import { prepare, readManifest } from "./prepare.js";
import { coversPr, restDiffers, stillFinishes } from "./rest-of-review.js";
import {
  baseSha,
  commit,
  finding,
  git,
  harness,
  headSha,
  JOB,
  memorySpend,
  output,
  SETTINGS,
  setBaseSha,
  setHeadSha,
  shadowRecords,
  useRepository,
  WALKTHROUGH_OFF,
  work,
  type Run,
  type Setup,
} from "./testing/workflow-harness.js";
import { exec, rechecking } from "./testing/workflow-recheck.js";

useRepository();

/** At least `review.full_before_approval_lines` (400). */
const LARGE = 500;
const A = "src/a.ts";
const B = "src/b.ts";
const C = "src/c.ts";
/** Big enough to be a batch of its own. */
const big = (name: string) =>
  Array.from({ length: 1600 }, (_, i) => `export const ${name}${i} = ${i};\n`).join("");
const FULL = { ...JOB, requested: "full_review" as const, actor: "dev" };
const REST = { ...FULL, restOnly: true as const };
const REVIEW = { ...JOB, requested: "review" as const, actor: "dev" };

type Harness = ReturnType<typeof harness>;

/** One run: the batches holding a file of `missed` give no output. */
async function start(h: Harness, n: number, job: Parameters<typeof prepare>[1]) {
  const prepared = await prepare(h.deps, job, exec(n), SETTINGS);
  const manifest = readManifest(h.objects.get(runKeys(prepared.runId).prepared) ?? "");
  const { jobs } = manifest.review;
  const answered = new Set<number>();
  return {
    runId: prepared.runId,
    manifest,
    /** The files its reviewers read. */
    read: jobs.flatMap((batch) => (batch.prompt === undefined ? [] : batch.files)).sort(),
    /** What another batch than the review's answers, such as the recheck. */
    answer: (index: number, answer: object) => {
      answered.add(index);
      const text = JSON.stringify({ version: 1, index, transcriptKeys: [], ...answer });
      h.objects.set(runKeys(prepared.runId).batchOutput(index), text);
    },
    finish: (missed: readonly string[] = [], found: Finding[] = []) => {
      for (const { index } of prepared.batches) {
        if (answered.has(index)) continue;
        const files = jobs.find((batch) => batch.index === index)?.files ?? [];
        if (files.some((file) => missed.includes(file))) continue;
        const findings = found.filter((entry) => files.includes(entry.path));
        h.objects.set(
          runKeys(prepared.runId).batchOutput(index),
          JSON.stringify(output({ index, findings })),
        );
      }
      return post(h.deps, prepared.runId);
    },
  };
}

const stored = (h: Harness, id: string) => h.runs.runs.get(id) as Run;
const summary = (h: Harness) =>
  JSON.stringify(shadowRecords(h.objects, "summary-comment").at(-1)?.body ?? "");

/** A PR of three files, whose first review missed `missed`. */
async function incomplete(missed: string[], setup: Setup = {}, found: Finding[] = []) {
  setHeadSha(await commit({ [A]: big("a"), [B]: big("b"), [C]: big("c") }, "three files"));
  const h = harness(setup);
  const first = await start(h, 1, JOB);
  expect(first.manifest.review.kind).toBe("full");
  expect(await first.finish(missed, found)).toMatchObject({ event: "COMMENT", complete: false });
  return { h, first };
}

const ALL = [A, B, C, "src/total.ts"];

const moveBase = async (files: Record<string, string>) => {
  await git(work, "checkout", "--quiet", "main");
  setBaseSha(await commit(files, "on the base"));
  await git(work, "checkout", "--quiet", "feature");
};

/** One run, with room for `room` batches under the monthly cap, each a file here. */
async function capped(h: Harness, n: number, job: Parameters<typeof prepare>[1], room: number) {
  const spend = memorySpend({ monthUsd: 100 - room });
  h.deps.spend = { store: spend.store, budgets: budgetsSchema.parse({ monthlyUsd: 100 }) };
  const run = await start(h, n, job);
  delete h.deps.spend;
  stored(h, run.runId).capped = spend.capped.has(run.runId);
  return run;
}

describe("finishing an incomplete review (NIC-2568)", { timeout: 60_000 }, () => {
  it("reads only the files the last review of the commit missed, then approves", async () => {
    const { h, first } = await incomplete([B]);
    const rest = await start(h, 2, REST);
    expect(rest.read).toEqual([B]);
    expect(rest.manifest).toMatchObject({
      restOf: { runId: first.runId, root: first.runId },
      review: { kind: "incremental" },
    });
    expect(await rest.finish()).toMatchObject({ event: "APPROVE", complete: true });
    // An approval says what this run read, not that it read everything.
    expect(summary(h)).toContain(
      "**Approved** · no open findings · reviewed the files earlier reviews of this commit missed (1 of 4 files)",
    );
    // Every file is on record for the next push, read by whichever run.
    expect(
      stored(h, rest.runId)
        .files.map((file) => file.path)
        .sort(),
    ).toEqual(ALL);
  });

  it("counts what the earlier review found, and what this one finds", async () => {
    const at = (path: string, name: string) =>
      finding({
        path,
        title: `Wrong ${name}`,
        body: `The value of ${name}2 is off.`,
        evidence: `export const ${name}2 = 2;`,
      });
    setHeadSha(await commit({ [A]: big("a"), [B]: big("b"), [C]: big("c") }, "three files"));
    const h = harness();
    const first = await start(h, 1, JOB);
    expect(await first.finish([B], [at(A, "a")])).toMatchObject({ event: "REQUEST_CHANGES" });
    const rest = await start(h, 2, REST);
    expect(rest.read).toEqual([B]);
    expect(await rest.finish([], [at(B, "b")])).toMatchObject({ event: "REQUEST_CHANGES" });
    expect(stored(h, rest.runId).result?.decision?.counts.blocking).toBe(2);
    expect(summary(h)).toContain("Wrong a");
    expect(summary(h)).toContain("Wrong b");
  });

  it("reads everything for a `full review`, whatever is on record", async () => {
    const { h } = await incomplete([B]);
    const { read, manifest } = await start(h, 2, FULL);
    expect(read).toEqual(ALL);
    expect(manifest.restOf).toBeUndefined();
    expect(manifest.notices).toBeUndefined();
    // Nor does the flag change the full review the approval gate waits for.
    const gate = { ...REST, fullForApproval: true as const };
    expect((await start(h, 3, gate)).read).toEqual(ALL);
  });

  it("is prepared the same when the step is retried", async () => {
    const { h, first } = await incomplete([B]);
    await start(h, 2, REST);
    const again = await start(h, 2, REST);
    expect(again.read).toEqual([B]);
    expect(again.manifest.restOf).toEqual({ runId: first.runId, root: first.runId });
    expect(await again.finish()).toMatchObject({ event: "APPROVE" });
    // A retry of the post finds its own run recorded, not a newer one.
    expect(await post(h.deps, again.runId)).toMatchObject({ event: "APPROVE", complete: true });
  });

  it("misses fewer files with each run, and counts from the first (NIC-1643)", async () => {
    const { h, first } = await incomplete([B, C], { changedLines: LARGE });
    const second = await start(h, 2, REST);
    expect(second.read).toEqual([B, C]);
    expect(await second.finish([C])).toMatchObject({ event: "COMMENT", complete: false });
    expect(await h.runs.fullReviewsAt?.("pr-1", headSha)).toEqual([]);
    const third = await start(h, 3, REST);
    expect(third.read).toEqual([C]);
    expect(third.manifest.restOf).toEqual({ runId: second.runId, root: first.runId });
    expect(await third.finish()).toMatchObject({ event: "APPROVE", complete: true });
    // Together they're the large PR's full review, for a later decision here or at a later head.
    expect(await h.runs.fullReviewsAt?.("pr-1", headSha)).toMatchObject([{ runId: third.runId }]);
    expect(await h.runs.lastFullReview?.("pr-1")).toMatchObject({
      runId: third.runId,
      restOf: first.runId,
    });
  });

  it("doesn't count as a large PR's full review while a batch of the rest fails too", async () => {
    const { h } = await incomplete([B], { changedLines: LARGE });
    const rest = await start(h, 2, REST);
    expect(await rest.finish([B])).toMatchObject({ event: "COMMENT", complete: false });
    expect(await h.runs.fullReviewsAt?.("pr-1", headSha)).toEqual([]);
  });

  describe("reads everything", () => {
    type Change = (h: Harness, first: Run) => unknown;
    const kept = (first: Run) => first.result?.kept as unknown as Record<string, unknown>;
    const cases: [string, Change, string][] = [
      ["no store to ask", (h) => delete h.runs.newestReview, "no earlier review"],
      ["a store that can't list files", (h) => delete h.runs.filesOf, "read no file"],
      ["no file on record", (_, first) => (first.files = []), "read no file"],
      [
        "a record that can't be read",
        (h) => (h.runs.filesOf = () => Promise.reject(new Error("down"))),
        "couldn't be compared",
      ],
      [
        "no completeness on record",
        (_, first) => delete first.result?.complete,
        "wasn't recorded as incomplete",
      ],
      [
        "a complete review",
        (_, first) => Object.assign(first.result ?? {}, { complete: true }),
        "wasn't recorded as incomplete",
      ],
      [
        "a run from before what it reviewed was kept",
        (_, first) => delete first.reviewsCode,
        "wasn't recorded as incomplete",
      ],
      [
        "a review in the other mode",
        (_, first) => (first.shadow = true),
        "shadow mode was turned on or off",
      ],
      [
        "a run for another head since",
        (h, first) =>
          h.runs.runs.set("elsewhere", {
            ...first,
            runId: "elsewhere",
            headSha: baseSha,
            status: "failed",
          }),
        "of another commit",
      ],
      [
        "a last review of another head",
        (_, first) => (first.headSha = baseSha),
        "of another commit",
      ],
      ["another base branch", (_, first) => (kept(first).baseRef = "next"), "base branch"],
      ["no base branch on record", (_, first) => delete kept(first).baseRef, "base branch"],
      ["another merge base", (_, first) => (kept(first).mergeBase = headSha), "with its base"],
      ["no merge base on record", (_, first) => delete kept(first).mergeBase, "with its base"],
      ["another config", (_, first) => (kept(first).configSha256 = "0"), "config changed"],
      ["no config on record", (_, first) => delete kept(first).configSha256, "config changed"],
      ["no base commit on record", (_, first) => delete first.baseSha, "didn't record its base"],
      [
        "a base commit that's gone",
        (_, first) => (first.baseSha = "d".repeat(40)),
        "couldn't be compared",
      ],
      [
        "a config changed on the base",
        () => moveBase({ ".lgtmoose.yaml": `${WALKTHROUGH_OFF}gate:\n  nit_cap: 1\n` }),
        "config changed",
      ],
      [
        "a rule file changed on the base",
        () => moveBase({ "AGENTS.md": "Check every price.\n" }),
        "rules for reviewers changed",
      ],
    ];
    it.each(cases)("with %s, and says why", async (_, change, why) => {
      const { h, first } = await incomplete([B]);
      await change(h, stored(h, first.runId));
      const { read, manifest, finish } = await start(h, 2, REST);
      expect(read).toEqual(ALL);
      expect(manifest).toMatchObject({ review: { kind: "full", done: [], unchanged: [] } });
      expect(manifest.restOf).toBeUndefined();
      expect(manifest.notices).toEqual([
        expect.stringMatching(
          new RegExp(`^The whole pull request was reviewed again, .*: .*${why}.*\\.$`),
        ),
      ]);
      expect(await finish()).toMatchObject({ complete: true });
      expect(summary(h)).toContain("The whole pull request was reviewed again");
    });

    it("when the last review read only what a push changed", async () => {
      const h = harness({ changedLines: LARGE });
      setHeadSha(await commit({ [A]: big("a"), [B]: big("b") }, "two files"));
      await (await start(h, 1, JOB)).finish();
      // What the first review read `src/a.ts` by is no longer what the base asks for.
      await moveBase({
        "AGENTS.md": "Check every price.\n",
        ".lgtmoose.yaml": `${WALKTHROUGH_OFF}gate:\n  nit_cap: 1\n`,
      });
      setHeadSha(await commit({ [B]: big("y") }, "a push"));
      const push = await start(h, 2, JOB);
      expect(push.manifest.review.kind).toBe("incremental");
      expect(push.read).toEqual([B]);
      expect(await push.finish([B])).toMatchObject({ complete: false });
      const next = await start(h, 3, REST);
      expect(next.read).toEqual([A, B, "src/total.ts"]);
      expect(next.manifest.restOf).toBeUndefined();
      expect(next.manifest.notices?.[0]).toContain("wasn't a first or full review");
      // As any full review, it's the one a large PR's approval waits for.
      expect(await next.finish()).toMatchObject({ event: "APPROVE", complete: true });
      expect(await h.runs.fullReviewsAt?.("pr-1", headSha)).toHaveLength(1);
    });

    it("when a spend cap cut a small PR's first review short", async () => {
      const { h, first } = await incomplete([B]);
      stored(h, first.runId).capped = true;
      const next = await start(h, 2, REST);
      expect(next.read).toEqual(ALL);
      expect(next.manifest.notices?.[0]).toContain("a spend cap stopped");
    });

    it("but not when a spend cap stopped a run that was finishing a first review", async () => {
      const { h, first } = await incomplete([B, C]);
      const second = await start(h, 2, REST);
      await second.finish([C]);
      stored(h, second.runId).capped = true;
      const third = await start(h, 3, REST);
      expect(third.read).toEqual([C]);
      expect(third.manifest.restOf).toEqual({ runId: second.runId, root: first.runId });
    });

    it("but not when only other files changed on the base", async () => {
      const { h } = await incomplete([B]);
      await moveBase({ "src/other.ts": "export {};\n" });
      expect((await start(h, 2, REST)).read).toEqual([B]);
    });

    it("when the last review missed no file: what was incomplete is something else", async () => {
      const lockfile = '{\n  "resolved": "https://evil.example.com/left-pad.tgz"\n}\n';
      setHeadSha(await commit({ "package-lock.json": lockfile }, "a lockfile to check"));
      const h = harness();
      const first = await start(h, 1, JOB);
      expect(await first.finish()).toMatchObject({ complete: false });
      const { read, manifest } = await start(h, 2, REST);
      expect(read).toEqual(["src/total.ts"]);
      expect(manifest.restOf).toBeUndefined();
      expect(manifest.notices?.[0]).toContain("missed no file");
    });
  });

  describe("with a finding of an earlier commit", () => {
    const old = finding({
      path: A,
      title: "Wrong a",
      body: "The value of a2 is off.",
      evidence: "export const a2 = 2;",
    });
    /** A finding on `src/a.ts`, a push that changes it, and that head's review, missing `B`. */
    async function pushed(job: Parameters<typeof prepare>[1], line = "export const a2 = 2;") {
      setHeadSha(await commit({ [A]: big("a"), [B]: big("b") }, "two files"));
      const { h } = rechecking();
      expect(await (await start(h, 1, JOB)).finish([], [old])).toMatchObject({
        event: "REQUEST_CHANGES",
      });
      const text = `${big("a").replace("export const a2 = 2;", line)}// fixed\n`;
      setHeadSha(await commit({ [A]: text, [B]: big("y") }, "a fix"));
      const last = await start(h, 2, job);
      expect(await last.finish([B])).toMatchObject({ complete: false });
      return h;
    }
    const gone = (path: string) => ({
      verdicts: [{ id: "F1", confirmed: false, reason: `${path} has the right value now.` }],
    });

    it.each([
      ["a push's review", JOB, "export const a2 = 2;", "open"],
      ["a full review", FULL, "export const a2 = 2;", "open"],
      ["a push's review", JOB, "export const a2 = 3;", "outdated"],
      ["a full review", FULL, "export const a2 = 3;", "outdated"],
    ])("reads everything after %s, and closes it", async (_, job, line, status) => {
      const h = await pushed(job, line);
      expect(h.findings.rows).toMatchObject([{ status }]);
      const next = await start(h, 3, REST);
      expect(next.read).toEqual([A, B, "src/total.ts"]);
      if (job === FULL) expect(next.manifest.notices?.[0]).toContain("an earlier commit");
      const { recheck } = next.manifest;
      if (recheck === undefined) throw new Error("no recheck");
      next.answer(recheck.index, gone(A));
      expect(await next.finish()).toMatchObject({ event: "APPROVE", complete: true });
      expect(h.findings.rows).toMatchObject([{ status: "fixed" }]);
    });

    it("reads everything in shadow mode too, where no finding was posted", async () => {
      setHeadSha(await commit({ [A]: big("a"), [B]: big("b") }, "two files"));
      const { h } = rechecking();
      h.deps.shadow = true;
      h.setup.commentIds = false;
      await (await start(h, 1, JOB)).finish([], [old]);
      // The fix is on another line: only the recheck can close the finding.
      setHeadSha(await commit({ [A]: `${big("a")}// fixed\n`, [B]: big("y") }, "a fix"));
      expect(await (await start(h, 2, FULL)).finish([B])).toMatchObject({ complete: false });
      expect(await h.findings.trackedFindings("pr-1")).toMatchObject([
        { status: "open", unpostedShadow: true },
      ]);
      const next = await start(h, 3, REST);
      expect(next.read).toEqual([A, B, "src/total.ts"]);
      expect(next.manifest.notices?.[0]).toContain("an earlier commit");
      const { recheck } = next.manifest;
      if (recheck === undefined) throw new Error("no recheck");
      next.answer(recheck.index, gone(A));
      expect(await next.finish()).toMatchObject({ event: "APPROVE", complete: true });
      expect(h.findings.rows).toMatchObject([{ status: "fixed" }]);
    });

    it.each([
      ["a nit", { severity: "nit" as const }],
      ["one someone declined", { status: "declined" as const }],
      ["one a person resolved", { status: "resolved_by_human" as const }],
      ["one closed as fixed", { status: "fixed" as const }],
      ["one of this commit", undefined],
      ["one from shadow mode nobody saw", { shadowRun: true, githubCommentId: undefined }],
    ])("but not for %s", async (_, change) => {
      const h = await pushed(FULL);
      Object.assign(h.findings.rows[0] ?? {}, change ?? { raisedAtSha: headSha });
      expect((await start(h, 3, REST)).read).toEqual([B]);
    });

    it("and when the findings can't be read", async () => {
      const { h } = await incomplete([B]);
      let asked = 0;
      const tracked = h.findings.trackedFindings.bind(h.findings);
      h.deps.findings.trackedFindings = (id) =>
        (asked += 1) === 1 ? Promise.reject(new Error("down")) : tracked(id);
      const next = await start(h, 2, REST);
      expect(next.read).toEqual(ALL);
      expect(next.manifest.notices?.[0]).toContain("couldn't be compared");
    });

    it("doesn't leave one of this commit stuck when the recheck of its claim fails", async () => {
      setHeadSha(await commit({ [A]: big("a"), [B]: big("b") }, "two files"));
      const { h } = rechecking();
      await (await start(h, 1, JOB)).finish([B], [old]);
      const [row] = h.findings.rows;
      if (row === undefined) throw new Error("no finding");
      expect(row).toMatchObject({ raisedAtSha: headSha, status: "open" });
      row.fixClaimedAt = new Date().toISOString();
      const rest = await start(h, 2, REST);
      expect(rest.read).toEqual([B]);
      // Nothing changed since it was raised, so there's nothing to recheck it by.
      expect(rest.manifest.recheck).toBeUndefined();
      expect(await rest.finish()).toMatchObject({ event: "REQUEST_CHANGES", complete: true });
      // As at any commit, the push that fixes it is what closes it.
      const text = big("a").replace("export const a2 = 2;", "export const a2 = 3;");
      setHeadSha(await commit({ [A]: text }, "the fix"));
      const push = await start(h, 3, JOB);
      const { recheck } = push.manifest;
      if (recheck === undefined) throw new Error("no recheck");
      push.answer(recheck.index, gone(A));
      expect(await push.finish()).toMatchObject({ event: "APPROVE" });
      expect(h.findings.rows).toMatchObject([{ status: "fixed" }]);
    });
  });

  it("counts a file only when it was read, is planned or is skipped", async () => {
    const { h } = await incomplete([B]);
    const { review } = (await start(h, 2, REST)).manifest;
    expect(coversPr(review)).toBe(true);
    expect(coversPr({ ...review, kind: "full" })).toBe(false);
    const { prFiles, ...unlisted } = review;
    expect(coversPr(unlisted)).toBe(false);
    const [file] = prFiles ?? [];
    if (file === undefined) throw new Error("no file");
    const more = { ...review, prFiles: [...(prFiles ?? []), { ...file, path: "src/new.ts" }] };
    expect(coversPr(more)).toBe(false);
    const skipped = [{ file: { ...review.files[0], path: "src/new.ts" }, reason: "generated" }];
    expect(
      coversPr({ ...more, plan: { ...review.plan, skipped } } as unknown as typeof review),
    ).toBe(true);
  });

  it("starts over when a changed file isn't accounted for", async () => {
    const { h, first } = await incomplete([B]);
    const { review } = (await start(h, 2, REST)).manifest;
    const newest = await h.runs.newestReview?.("pr-1", "none");
    if (newest === undefined) throw new Error("no review");
    const earlier = { ...newest, ...stored(h, first.runId).result?.kept, runId: first.runId };
    const repo = { fetchCommits: async () => {}, git: async () => "" } as unknown as Repo;
    const differs = (planned: typeof review) =>
      restDiffers(
        h.deps,
        repo,
        { runId: "r" },
        { review: earlier, root: first.runId, files: [], largeOnly: false },
        planned,
      );
    expect(await differs(review)).toBeUndefined();
    const [file] = review.prFiles ?? [];
    if (file === undefined) throw new Error("no file");
    const prFiles = [...(review.prFiles ?? []), { ...file, path: "src/new.ts" }];
    expect(await differs({ ...review, prFiles })).toEqual({
      because: "a changed file isn't accounted for",
    });
  });

  it("counts the earlier review only at the head the PR has when it's asked", async () => {
    const { h, first } = await incomplete([B]);
    const { reader } = await h.deps.github(JOB.installationId);
    const { review } = (await start(h, 2, REST)).manifest;
    const target = review.target;
    const run = { runId: "none", pullRequestId: "pr-1" };
    const at = (sha: string) =>
      stillFinishes(
        h.deps,
        { ...reader, pull: async () => ({ ...review.pr, headSha: sha }) },
        target,
        run,
        { runId: first.runId, root: first.runId },
        review.pr,
      );
    expect(await at(headSha)).toBe(true);
    expect(await at(baseSha)).toBe(false);
  });

  describe("posts as incomplete when, since it was prepared,", () => {
    const changes: [string, (h: Harness, first: Run) => unknown][] = [
      ["another run finished the same review", async (h) => (await start(h, 3, REST)).finish()],
      ["a full review posted", async (h) => (await start(h, 3, FULL)).finish()],
      [
        "a run for another head started",
        (h, first) =>
          h.runs.runs.set("elsewhere", {
            ...first,
            runId: "elsewhere",
            headSha: baseSha,
            status: "running",
          }),
      ],
      ["the earlier review is gone", (h, first) => h.runs.runs.delete(first.runId)],
      ["the store can't tell", (h) => delete h.runs.newestReview],
      ["the review it finishes is of the other mode", (_, first) => (first.shadow = true)],
      ["the base branch changed", (h) => (h.setup.decline = decline("next"))],
      [
        "the base changed the diff",
        async () => {
          // The PR's base takes in its first commit, so its diff has less.
          setBaseSha(await git(work, "rev-parse", "HEAD~1"));
        },
      ],
    ];
    const decline = (baseRef: string) => ({
      baseRef,
      defaultBranch: "main",
      config: "",
      tipReads: [],
    });
    it.each(changes)("%s", async (_, change) => {
      const { h, first } = await incomplete([B]);
      const rest = await start(h, 2, REST);
      expect(rest.manifest.restOf?.root).toBe(first.runId);
      await change(h, stored(h, first.runId));
      expect(await rest.finish()).toMatchObject({ event: "COMMENT", complete: false });
      const { result } = stored(h, rest.runId);
      expect(result).toMatchObject({ complete: false, decision: { holds: ["incomplete"] } });
      // Nothing may take it for a full review, or count from it.
      expect(result?.restOf).toBeUndefined();
      expect(summary(h)).toContain("read only the files an earlier review of this commit missed");
    });
  });

  it("can't be finished itself once the review it stood on is gone", async () => {
    const { h } = await incomplete([A, B]);
    const rest = await start(h, 2, REST);
    const other = await start(h, 3, REST);
    await other.finish([B]);
    expect(await rest.finish([B])).toMatchObject({ complete: false });
    h.runs.runs.delete(other.runId);
    const next = await start(h, 4, REST);
    expect(next.read).toEqual(ALL);
    expect(next.manifest.restOf).toBeUndefined();
  });

  it("supersedes itself when the head moved meanwhile, as any run", async () => {
    const { h } = await incomplete([B]);
    const rest = await start(h, 2, REST);
    setHeadSha(await commit({ [A]: big("z") }, "a push"));
    expect(await rest.finish()).toMatchObject({ posted: false, stale: "head_moved" });
  });

  it("still approves when only the base branch's tip moved", async () => {
    const { h } = await incomplete([B]);
    const rest = await start(h, 2, REST);
    await git(work, "checkout", "--quiet", "main");
    setBaseSha(await commit({ "src/other.ts": "export {};\n" }, "on the base"));
    await git(work, "checkout", "--quiet", "feature");
    expect(await rest.finish()).toMatchObject({ event: "APPROVE", complete: true });
  });

  describe("with a task from before this version", () => {
    it("reads everything when the flag was dropped, or a command was carried over it", async () => {
      // Without the flag, it's a `full review`.
      expect(workflowJobSchema.parse(REST)).toEqual({ ...FULL, restOnly: true });
      const { h } = await incomplete([B]);
      expect((await start(h, 2, FULL)).read).toEqual(ALL);
      const command = { kind: "full_review", actor: "lead" } as const;
      const carried = carrying(REST, { command, labels: [] });
      expect(carried).not.toHaveProperty("restOnly");
      expect((await start(h, 3, carried)).read).toEqual(ALL);
    });

    it("doesn't count a run it posted as a full review", async () => {
      const { h } = await incomplete([B], { changedLines: LARGE });
      const succeed = h.runs.succeedRun.bind(h.runs);
      h.runs.succeedRun = (runId, { restOf: _, ...result }) => succeed(runId, result);
      await (await start(h, 2, REST)).finish();
      expect(await h.runs.fullReviewsAt?.("pr-1", headSha)).toEqual([]);
    });
  });

  it("is held by the PR's spend caps like any other run (NIC-1079)", async () => {
    const { h } = await incomplete([B, C]);
    h.deps.spend = {
      store: memorySpend({ monthUsd: 100 }).store,
      budgets: budgetsSchema.parse({ monthlyUsd: 100 }),
    };
    const rest = await start(h, 2, REST);
    expect(rest.manifest.spendCap?.batches).toHaveLength(2);
    expect(await rest.finish()).toMatchObject({ event: "COMMENT", complete: false });
  });
});

describe("finishing a review a spend cap stopped (NIC-2581)", { timeout: 60_000 }, () => {
  /** A PR of four files, whose first review a cap stopped after `src/a.ts`. */
  async function cappedFirst(changedLines: number | undefined = LARGE, room = 1) {
    setHeadSha(await commit({ [A]: big("a"), [B]: big("b"), [C]: big("c") }, "three files"));
    const h = harness({ changedLines });
    const first = await capped(h, 1, JOB, room);
    expect(await first.finish()).toMatchObject({ event: "COMMENT", complete: false });
    expect(stored(h, first.runId).capped).toBe(true);
    expect(stored(h, first.runId).files.map((file) => file.path)).toEqual(room < 1 ? [] : [A]);
    return { h, first };
  }
  /** `review` picked the capped one up as it did before: its files count, but not as a full one. */
  async function pickedUp(h: Harness, n: number, read: string[]) {
    const next = await start(h, n, REVIEW);
    expect(next.read).toEqual(read);
    expect(next.manifest.restOf).toBeUndefined();
    expect(next.manifest.notices).toBeUndefined();
    return next;
  }
  const held = async (h: Harness, run: Awaited<ReturnType<typeof start>>) => {
    expect(await run.finish()).toMatchObject({ event: "COMMENT", complete: true });
    expect(stored(h, run.runId).result?.decision?.holds).toEqual(["full_review_required"]);
    expect(await h.runs.fullReviewsAt?.("pr-1", headSha)).toEqual([]);
    // This commit had its full review: none starts by itself, and both places say so.
    const review = JSON.stringify(shadowRecords(h.objects, "review").at(-1)?.body);
    for (const text of [summary(h), review]) {
      expect(text).toContain("so LGTMoose starts no other: if it isn't still running");
      expect(text).toMatch(/full review`?, which reads every file again\./);
      expect(text).not.toContain("queues one automatically");
    }
  };

  it("reads what a large PR's first review didn't, then approves", async () => {
    const { h, first } = await cappedFirst();
    const rest = await start(h, 2, REVIEW);
    expect(rest.read).toEqual([B, C, "src/total.ts"]);
    expect(rest.manifest).toMatchObject({
      restOf: { runId: first.runId, root: first.runId },
      review: { kind: "incremental" },
    });
    expect(rest.manifest.notices).toBeUndefined();
    expect(await rest.finish()).toMatchObject({ event: "APPROVE", complete: true });
    expect(await h.runs.fullReviewsAt?.("pr-1", headSha)).toMatchObject([{ runId: rest.runId }]);
  });

  it("finishes a capped full review of a later commit", async () => {
    setHeadSha(await commit({ [A]: big("a"), [B]: big("b"), [C]: big("c") }, "three files"));
    const h = harness({ changedLines: LARGE });
    await (await start(h, 1, JOB)).finish();
    setHeadSha(await commit({ [B]: big("y") }, "a push"));
    const full = await capped(h, 2, FULL, 1);
    expect(await full.finish()).toMatchObject({ complete: false });
    // What the first review read of the earlier commit doesn't count, though it's unchanged.
    const rest = await start(h, 3, REVIEW);
    expect(rest.read).toEqual([B, C, "src/total.ts"]);
    expect(rest.manifest.restOf).toEqual({ runId: full.runId, root: full.runId });
    // It's still known, to leave out new nits on it.
    expect(rest.manifest.review.readBefore?.map((file) => file.path)).toContain(C);
    expect(await rest.finish()).toMatchObject({ event: "APPROVE", complete: true });
  });

  it("is stopped by a cap too, then finished", async () => {
    const { h, first } = await cappedFirst();
    const second = await capped(h, 2, REVIEW, 1);
    expect(second.manifest.spendCap?.batches).toHaveLength(2);
    expect(await second.finish()).toMatchObject({ event: "COMMENT", complete: false });
    expect(await h.runs.fullReviewsAt?.("pr-1", headSha)).toEqual([]);
    const third = await start(h, 3, REVIEW);
    expect(third.read).toEqual([C, "src/total.ts"]);
    expect(third.manifest.restOf).toEqual({ runId: second.runId, root: first.runId });
    expect(await third.finish()).toMatchObject({ event: "APPROVE", complete: true });
  });

  it("is finished after a batch of the rest failed, and by a `review` of what failed", async () => {
    const { h, first } = await cappedFirst();
    // A file whose batch ran and gave nothing isn't read either.
    const second = await start(h, 2, REVIEW);
    expect(await second.finish([C])).toMatchObject({ complete: false });
    const third = await start(h, 3, REST);
    expect(third.read).toEqual([C]);
    expect(third.manifest.restOf).toEqual({ runId: second.runId, root: first.runId });
    expect(await third.finish()).toMatchObject({ event: "APPROVE", complete: true });
  });

  it("doesn't count a file whose batch ran and failed in the capped review", async () => {
    setHeadSha(await commit({ [A]: big("a"), [B]: big("b"), [C]: big("c") }, "three files"));
    const h = harness({ changedLines: LARGE });
    const first = await capped(h, 1, JOB, 2);
    expect(await first.finish([B])).toMatchObject({ complete: false });
    const rest = await start(h, 2, REVIEW);
    expect(rest.manifest.restOf).toBeDefined();
    expect(rest.read).toEqual([B, C, "src/total.ts"]);
  });

  it("finishes it when only the missed files were asked for too", async () => {
    const { h, first } = await cappedFirst();
    const rest = await start(h, 2, REST);
    expect(rest.read).toEqual([B, C, "src/total.ts"]);
    expect(rest.manifest.restOf).toEqual({ runId: first.runId, root: first.runId });
  });

  it("reads everything when no batch of it ran", async () => {
    const { h } = await cappedFirst(LARGE, 0.5);
    const next = await pickedUp(h, 2, ALL);
    expect(await next.finish()).toMatchObject({ event: "APPROVE", complete: true });
  });

  it("is held after a full review of a later commit that ran no batch", async () => {
    setHeadSha(await commit({ [A]: big("a"), [B]: big("b"), [C]: big("c") }, "three files"));
    const h = harness({ changedLines: LARGE });
    await (await start(h, 1, JOB)).finish();
    setHeadSha(await commit({ [B]: big("y") }, "a push"));
    await (await capped(h, 2, FULL, 0.5)).finish();
    await held(h, await pickedUp(h, 3, [B]));
  });

  it.each([
    ["a small PR", 399],
    ["a PR of unknown size", undefined],
  ])("picks up %s as before", async (_, changedLines) => {
    const { h } = await cappedFirst(changedLines ?? LARGE);
    if (changedLines === undefined) {
      const { reader } = await h.deps.github(JOB.installationId);
      const github = h.deps.github.bind(h.deps);
      h.deps.github = async (id) => ({
        ...(await github(id)),
        reader: {
          ...reader,
          pull: async (target) => {
            const pull = await reader.pull(target);
            delete pull.changedLines;
            return pull;
          },
        },
      });
    }
    const next = await pickedUp(h, 2, [B, C, "src/total.ts"]);
    expect(await next.finish()).toMatchObject({ event: "APPROVE", complete: true });
  });

  it("picks up a small PR's capped run that was finishing a review as before", async () => {
    const { h } = await incomplete([B, C]);
    const second = await capped(h, 2, REST, 1);
    expect(second.manifest.restOf).toBeDefined();
    expect(await second.finish()).toMatchObject({ complete: false });
    await pickedUp(h, 3, [C]);
  });

  const kept = (run: Run) => run.result?.kept as unknown as Record<string, unknown>;
  const changes: [string, (h: Harness, first: Run) => unknown][] = [
    [
      "the config changed",
      () => moveBase({ ".lgtmoose.yaml": `${WALKTHROUGH_OFF}gate:\n  nit_cap: 1\n` }),
    ],
    ["a rule file changed", () => moveBase({ "AGENTS.md": "Check every price.\n" })],
    ["the base branch is another one", (_, first) => (kept(first).baseRef = "next")],
    ["the merge base is another one", (_, first) => (kept(first).mergeBase = headSha)],
    ["shadow mode was turned on or off", (_, first) => (first.shadow = true)],
    ["no spend cap stopped it", (_, first) => (first.capped = false)],
    ["it wasn't a first or full review", (_, first) => (first.kind = "incremental")],
  ];
  it.each(changes)("picks it up as before, and holds approval, when %s", async (_, change) => {
    const { h, first } = await cappedFirst();
    await change(h, stored(h, first.runId));
    const next = await pickedUp(h, 2, [B, C, "src/total.ts"]);
    expect(await next.finish()).toMatchObject({ event: "COMMENT", complete: true });
    expect(await h.runs.fullReviewsAt?.("pr-1", headSha)).toEqual([]);
    expect(stored(h, next.runId).result?.decision?.holds).toEqual(["full_review_required"]);
  });

  it("holds approval, and says no full review starts by itself, when it can't finish it", async () => {
    const { h, first } = await cappedFirst();
    kept(stored(h, first.runId)).mergeBase = headSha;
    await held(h, await pickedUp(h, 2, [B, C, "src/total.ts"]));
  });

  it("picks it up as before while a finding of an earlier commit is open", async () => {
    const old = finding({
      path: A,
      title: "Wrong a",
      body: "The value of a2 is off.",
      evidence: "export const a2 = 2;",
    });
    setHeadSha(await commit({ [A]: big("a"), [B]: big("b") }, "two files"));
    const { h } = rechecking({ changedLines: LARGE });
    await (await start(h, 1, JOB)).finish([], [old]);
    setHeadSha(await commit({ [B]: big("y") }, "a push"));
    const full = await capped(h, 2, FULL, 2);
    expect(await full.finish()).toMatchObject({ complete: false });
    expect(h.findings.rows).toMatchObject([{ status: "open" }]);
    expect(stored(h, full.runId).files.length).toBeGreaterThan(0);
    const next = await start(h, 3, REVIEW);
    expect(next.manifest.restOf).toBeUndefined();
    expect(await next.finish()).toMatchObject({ event: "REQUEST_CHANGES" });
  });

  it.each(["failed", "superseded"] as const)(
    "says no full review starts by itself after one that %s",
    async (status) => {
      setHeadSha(await commit({ [A]: big("a"), [B]: big("b") }, "two files"));
      const h = harness({ changedLines: LARGE });
      await (await start(h, 1, JOB)).finish();
      setHeadSha(await commit({ [B]: big("y") }, "a push"));
      const full = await start(h, 2, FULL);
      stored(h, full.runId).status = status;
      await held(h, await pickedUp(h, 3, [B]));
    },
  );
});

describe("work of a run that never posted (NIC-2594)", { timeout: 60_000 }, () => {
  const threeFiles = async () =>
    setHeadSha(await commit({ [A]: big("a"), [B]: big("b"), [C]: big("c") }, "three files"));
  /** A run whose batches for `done` finished, and that failed before it posted. */
  async function unposted(h: Harness, n: number, done: string[], found: Finding[] = []) {
    const run = await start(h, n, JOB);
    for (const { index, files } of run.manifest.review.jobs) {
      if (!files.some((file) => done.includes(file))) continue;
      const findings = found.filter((entry) => files.includes(entry.path));
      const text = JSON.stringify(output({ index, findings }));
      h.objects.set(runKeys(run.runId).batchOutput(index), text);
    }
    stored(h, run.runId).status = "failed";
    return run;
  }
  const doneIn = (run: Awaited<ReturnType<typeof start>>) =>
    run.manifest.review.done.map((file) => file.path).sort();
  const fromRuns = (run: Awaited<ReturnType<typeof start>>) =>
    (run.manifest.resumedFrom ?? []).map((from) => from.runId);
  /** Merges the base in, as "Update branch" does. */
  async function updateBranch(files: Record<string, string>) {
    await moveBase(files);
    await git(work, "merge", "--no-edit", "--quiet", "main");
    setHeadSha(await git(work, "rev-parse", "HEAD"));
    await git(work, "push", "--quiet", "--all", "origin");
  }
  /** Rewrites a run's stored manifest. */
  function edit(h: Harness, id: string, change: (review: Record<string, unknown>) => void) {
    const key = runKeys(id).prepared;
    const manifest = JSON.parse(h.objects.get(key) ?? "") as { review: Record<string, unknown> };
    change(manifest.review);
    h.objects.set(key, JSON.stringify(manifest));
  }
  const RULES = { "AGENTS.md": "Check every price.\n" };
  const pullOf = (review: Record<string, unknown>) => review.pr as Record<string, unknown>;

  type Change = (h: Harness, id: string) => unknown;
  it.each<[string, Change]>([
    ["nothing changed", () => undefined],
    ["another file changed on the base", () => moveBase({ "docs/new.md": "Unrelated.\n" })],
    ["the branch was updated", () => updateBranch({ "docs/new.md": "Unrelated.\n" })],
    // Not compared: it doesn't change what is read.
    ["shadow mode was switched", (h) => (h.deps.shadow = h.deps.shadow !== true)],
  ])("is reused when %s", async (_, change) => {
    await threeFiles();
    const h = harness({ changedLines: LARGE });
    const earlier = await unposted(h, 1, [A, B]);
    await change(h, earlier.runId);
    const next = await start(h, 2, JOB);
    expect(next.read).toEqual([C, "src/total.ts"]);
    expect(doneIn(next)).toEqual([A, B]);
    expect(fromRuns(next)).toEqual([earlier.runId, earlier.runId]);
    expect(await next.finish()).toMatchObject({ event: "APPROVE", complete: true });
  });

  it.each<[string, Change, string]>([
    ["a rule file changed", () => moveBase(RULES), "rules for reviewers changed"],
    [
      "a nested rule file changed",
      () => moveBase({ "docs/deep/AGENTS.md": "Short sentences.\n" }),
      "rules for reviewers changed",
    ],
    [
      "the update of the branch brought a rule file",
      () => updateBranch(RULES),
      "rules for reviewers changed",
    ],
    [
      "the config changed",
      () => moveBase({ ".lgtmoose.yaml": `${WALKTHROUGH_OFF}gate:\n  nit_cap: 1\n` }),
      "config changed",
    ],
    [
      "the base branch is another one",
      (h, id) => edit(h, id, (review) => (pullOf(review).baseRef = "next")),
      "base branch is another one",
    ],
    [
      "its base branch isn't on record",
      (h, id) => edit(h, id, (review) => delete pullOf(review).baseRef),
      "base branch is another one",
    ],
    [
      "its base commit isn't on record",
      (h, id) => edit(h, id, (review) => delete pullOf(review).baseSha),
      "didn't record its base",
    ],
    [
      "its base commit is gone",
      (h, id) => edit(h, id, (review) => (pullOf(review).baseSha = "d".repeat(40))),
      "",
    ],
    [
      "its config is from before a key was added",
      (h, id) => edit(h, id, (review) => delete (review.config as Record<string, unknown>).skip),
      "config changed",
    ],
  ])("is read again when %s", async (_, change, why) => {
    await threeFiles();
    const h = harness({ changedLines: LARGE });
    const logged: [string, unknown][] = [];
    const log = h.deps.log.bind(h.deps);
    h.deps.log = (message, fields) => {
      logged.push([message, fields]);
      log(message, fields);
    };
    const old = finding({
      path: A,
      title: "Wrong a",
      body: "The value of a2 is off.",
      evidence: "export const a2 = 2;",
    });
    const earlier = await unposted(h, 1, [A, B], [old]);
    await change(h, earlier.runId);
    const next = await start(h, 2, JOB);
    expect(next.read).toEqual(ALL);
    expect(next.manifest.review).toMatchObject({ done: [], carried: [] });
    expect(next.manifest.resumedFrom).toBeUndefined();
    expect(logged.find(([message]) => message.includes("unposted run's work"))?.[1]).toMatchObject({
      earlier: earlier.runId,
      reason: expect.stringContaining(why) as string,
    });
    // What it found isn't posted either: the file is read afresh.
    expect(await next.finish()).toMatchObject({ event: "APPROVE", complete: true });
    expect(await h.runs.fullReviewsAt?.("pr-1", headSha)).toHaveLength(1);
  });

  it("is reused while the deployment's default rule packs are the same", async () => {
    await threeFiles();
    const h = harness({ changedLines: LARGE });
    h.deps.defaultRulepacks = ["typescript"];
    await unposted(h, 1, [A, B]);
    expect((await start(h, 2, JOB)).read).toEqual([C, "src/total.ts"]);
    h.deps.defaultRulepacks = ["python"];
    expect((await start(h, 3, JOB)).read).toEqual(ALL);
  });

  it("isn't compared when no batch of it finished", async () => {
    await threeFiles();
    const h = harness();
    await unposted(h, 1, []);
    await moveBase(RULES);
    expect((await start(h, 2, JOB)).read).toEqual(ALL);
    expect(h.logs).not.toContain("an unposted run's work is read again");
  });

  it("is read again when its manifest can't be read", async () => {
    await threeFiles();
    const h = harness({ changedLines: LARGE });
    const earlier = await unposted(h, 1, [A, B]);
    h.objects.set(runKeys(earlier.runId).prepared, JSON.stringify({ version: 9 }));
    const next = await start(h, 2, JOB);
    expect(next.read).toEqual(ALL);
    expect(next.manifest.resumedFrom).toBeUndefined();
  });

  it("is reused after a push that changed other files", async () => {
    await threeFiles();
    const h = harness({ changedLines: LARGE });
    await unposted(h, 1, [A, B]);
    setHeadSha(await commit({ [B]: big("y") }, "a push"));
    const next = await start(h, 2, JOB);
    expect(next.read).toEqual([B, C, "src/total.ts"]);
    expect(doneIn(next)).toEqual([A]);
  });

  it("is taken from the run that went by the same rules, not from the other", async () => {
    await threeFiles();
    const h = harness({ changedLines: LARGE });
    await unposted(h, 1, [A, B]);
    await moveBase(RULES);
    const second = await unposted(h, 2, [B]);
    expect(second.read).toEqual(ALL);
    const third = await start(h, 3, JOB);
    expect(third.read).toEqual([A, C, "src/total.ts"]);
    expect(doneIn(third)).toEqual([B]);
    expect(fromRuns(third)).toEqual([second.runId]);
  });

  it.each([
    ["reused", undefined, [B]],
    ["read again after a rule file changed", RULES, [A, B]],
  ])("is %s by a push's review, which keeps what was posted", async (_, rules, read) => {
    await threeFiles();
    const h = harness();
    await (await start(h, 1, JOB)).finish();
    const pushed = { [A]: `${big("a")}// more\n`, [B]: `${big("b")}// more\n` };
    setHeadSha(await commit(pushed, "a push"));
    const stopped = await unposted(h, 2, [A]);
    expect(stopped.read).toEqual([A, B]);
    if (rules !== undefined) await moveBase(rules);
    const next = await start(h, 3, JOB);
    expect(next.manifest.review.kind).toBe("incremental");
    // `src/c.ts` was read by the review that was posted: that one still counts for a push.
    expect(next.read).toEqual(read);
  });

  it.each([
    ["the same rules", undefined, [C, "src/total.ts"]],
    ["other rules", RULES, ALL],
  ])(
    "alone is reused by a push's review that became a full one, under %s",
    async (_, rules, read) => {
      await threeFiles();
      const h = harness({ changedLines: LARGE });
      const posted = await start(h, 1, JOB);
      await posted.finish();
      // The commit it reviewed is gone: what it read isn't reused, though no file changed.
      const { result } = stored(h, posted.runId);
      Object.assign(result ?? {}, { headSha: "d".repeat(40) });
      const between = await unposted(h, 2, [A, B]);
      expect(between.manifest.review.kind).toBe("full");
      expect(between.read).toEqual(ALL);
      if (rules !== undefined) await moveBase(rules);
      const next = await start(h, 3, JOB);
      expect(next.manifest.review.kind).toBe("full");
      expect(next.read).toEqual(read);
    },
  );

  it("isn't in a capped first review that `review` then finishes, after a rule file changed", async () => {
    await threeFiles();
    const h = harness({ changedLines: LARGE });
    await unposted(h, 1, [A, B]);
    await moveBase(RULES);
    const first = await capped(h, 2, JOB, 1);
    expect(await first.finish()).toMatchObject({ complete: false });
    expect(stored(h, first.runId).files.map((file) => file.path)).toEqual([A]);
    const rest = await start(h, 3, REVIEW);
    expect(rest.manifest.restOf).toEqual({ runId: first.runId, root: first.runId });
    expect(rest.read).toEqual([B, C, "src/total.ts"]);
    expect(await rest.finish()).toMatchObject({ event: "APPROVE", complete: true });
  });
});
