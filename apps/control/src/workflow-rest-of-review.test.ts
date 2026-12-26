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
import { exec } from "./testing/workflow-recheck.js";

useRepository();

const LARGE = 500;
const A = "src/a.ts";
const B = "src/b.ts";
const C = "src/c.ts";
/** Big enough to be a batch of its own. */
const big = (name: string) =>
  Array.from({ length: 1600 }, (_, i) => `export const ${name}${i} = ${i};\n`).join("");
const FULL = { ...JOB, requested: "full_review" as const, actor: "dev" };
const REST = { ...FULL, restOnly: true as const };

type Harness = ReturnType<typeof harness>;

/** One run: the batches holding a file of `missed` give no output. */
async function start(h: Harness, n: number, job: Parameters<typeof prepare>[1]) {
  const prepared = await prepare(h.deps, job, exec(n), SETTINGS);
  const manifest = readManifest(h.objects.get(runKeys(prepared.runId).prepared) ?? "");
  const { jobs } = manifest.review;
  return {
    runId: prepared.runId,
    manifest,
    /** The files its reviewers read. */
    read: jobs.flatMap((batch) => (batch.prompt === undefined ? [] : batch.files)).sort(),
    finish: (missed: readonly string[] = [], found: Finding[] = []) => {
      for (const { index } of prepared.batches) {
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
  String(shadowRecords(h.objects, "summary-comment").at(-1)?.body ?? "");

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

  describe("doesn't count as a large PR's full review", () => {
    it("when the chain started from an incremental review", async () => {
      const large = harness({ changedLines: LARGE });
      await (await start(large, 1, JOB)).finish();
      setHeadSha(await commit({ [A]: big("x"), [B]: big("y") }, "two files again"));
      const push = await start(large, 2, JOB);
      expect(push.manifest.review.kind).toBe("incremental");
      await push.finish([B]);
      const rest = await start(large, 3, REST);
      expect(rest.read).toEqual([B]);
      expect(rest.manifest.restOf).toEqual({ runId: push.runId });
      expect(await rest.finish()).toMatchObject({ event: "COMMENT", complete: true });
      const { result } = stored(large, rest.runId);
      expect(result?.decision?.holds).toEqual(["full_review_required"]);
      expect(result?.restOf).toBeUndefined();
      expect(await large.runs.fullReviewsAt?.("pr-1", headSha)).toEqual([]);
    });

    it("when it started from a first review a spend cap cut short", async () => {
      const { h, first } = await incomplete([B], { changedLines: LARGE });
      stored(h, first.runId).capped = true;
      const rest = await start(h, 2, REST);
      expect(rest.read).toEqual([B]);
      expect(await rest.finish()).toMatchObject({ event: "COMMENT", complete: true });
      expect(await h.runs.fullReviewsAt?.("pr-1", headSha)).toEqual([]);
    });

    it("while a batch of the rest fails too", async () => {
      const { h } = await incomplete([B], { changedLines: LARGE });
      const rest = await start(h, 2, REST);
      expect(await rest.finish([B])).toMatchObject({ event: "COMMENT", complete: false });
      expect(await h.runs.fullReviewsAt?.("pr-1", headSha)).toEqual([]);
    });
  });

  describe("reads everything", () => {
    type Change = (h: Harness, first: Run) => unknown;
    const kept = (first: Run) => first.result?.kept as unknown as Record<string, unknown>;
    const moveBase = async (files: Record<string, string>) => {
      await git(work, "checkout", "--quiet", "main");
      setBaseSha(await commit(files, "on the base"));
      await git(work, "checkout", "--quiet", "feature");
    };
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
      restDiffers(h.deps, repo, { runId: "r" }, { review: earlier, files: [] }, planned);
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
        { runId: first.runId },
        review.pr,
      );
    expect(await at(headSha)).toBe(true);
    expect(await at(baseSha)).toBe(false);
  });

  describe("posts as incomplete when, since it was prepared,", () => {
    const changes: [string, (h: Harness, first: Run) => unknown][] = [
      [
        "another run finished the same review",
        async (h) => void (await (await start(h, 3, REST)).finish()),
      ],
      ["a full review posted", async (h) => void (await (await start(h, 3, FULL)).finish())],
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
      expect(result?.kept).toBeUndefined();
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
      expect(workflowJobSchema.parse(REST)).toMatchObject({ restOnly: true });
      const { restOnly: _, ...dropped } = REST;
      const { h } = await incomplete([B]);
      expect((await start(h, 2, dropped)).read).toEqual(ALL);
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
