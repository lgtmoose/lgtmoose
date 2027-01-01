/** A file the commit's review skipped, and the config no longer does (NIC-2604). */
import { budgetsSchema } from "@lgtmoose/config";
import type { Finding, ReviewJob } from "@lgtmoose/core";
import { memoryLearningStore } from "@lgtmoose/learnings";
import { runKeys } from "@lgtmoose/pipeline";
import { describe, expect, it } from "vitest";
import { handleConversation, type ConversationDeps } from "./conversation.js";
import { workflowJobSchema, type WorkflowJob } from "./job.js";
import { post } from "./post.js";
import { prepare, readManifest } from "./prepare.js";
import {
  commit,
  finding,
  git,
  type harness,
  HEAD_TOTAL,
  headSha,
  JOB,
  memorySpend,
  output,
  setBaseSha,
  setHeadSha,
  SETTINGS,
  shadowRecords,
  useRepository,
  WALKTHROUGH_OFF,
  work,
  type Run,
  type Setup,
} from "./testing/workflow-harness.js";
import { exec, fixElsewhere, rechecking } from "./testing/workflow-recheck.js";

useRepository();

type Harness = ReturnType<typeof harness>;

/** At least `review.full_before_approval_lines` (400). */
const LARGE = 500;
const GEN = "src/gen/k.ts";
const TOTAL_TS = "src/total.ts";
const SKIP = `${WALKTHROUGH_OFF}skip: ["src/gen/**"]\n`;
const DECIDE: WorkflowJob = {
  ...JOB,
  requested: "review",
  actor: "dev",
  claimsOnly: true,
  verifySettled: true,
};
const REVIEW: WorkflowJob = { ...JOB, requested: "review", actor: "dev" };

/** Changes files on the base branch, whose config a review goes by. */
const moveBase = async (files: Record<string, string>) => {
  await git(work, "checkout", "--quiet", "main");
  setBaseSha(await commit(files, "on the base"));
  await git(work, "checkout", "--quiet", "feature");
};
const skip = () => moveBase({ ".lgtmoose.yaml": SKIP });
const unskip = () => moveBase({ ".lgtmoose.yaml": WALKTHROUGH_OFF });

/** One run: the batches of `missed` files give no output; the recheck says if the finding stands. */
async function step(
  h: Harness,
  n: number,
  job: WorkflowJob,
  {
    found = [],
    missed = [],
    stands = false,
  }: { found?: Finding[]; missed?: string[]; stands?: boolean } = {},
) {
  const prepared = await prepare(h.deps, job, exec(n), SETTINGS);
  const manifest = readManifest(h.objects.get(runKeys(prepared.runId).prepared) ?? "");
  const { jobs } = manifest.review;
  for (const { index } of prepared.batches) {
    const files = jobs.find((batch) => batch.index === index)?.files ?? [];
    if (files.some((file) => missed.includes(file))) continue;
    const answer =
      index === manifest.recheck?.index
        ? {
            version: 1,
            index,
            verdicts: [
              stands
                ? { id: "F1", confirmed: true, reason: "src/total.ts line 3 stops one short." }
                : { id: "F1", confirmed: false, reason: "src/checkout.ts line 1 adds the item." },
            ],
            transcriptKeys: [],
          }
        : output({ index, findings: found.filter((entry) => files.includes(entry.path)) });
    h.objects.set(runKeys(prepared.runId).batchOutput(index), JSON.stringify(answer));
  }
  const posted = await post(h.deps, prepared.runId);
  const stored = h.runs.runs.get(prepared.runId) as Run;
  return {
    runId: prepared.runId,
    manifest,
    posted,
    read: jobs.flatMap((batch) => (batch.prompt === undefined ? [] : batch.files)).sort(),
    holds: stored.result?.decision?.holds,
    marked: stored.result?.skippedUnread === true,
  };
}

const summary = (h: Harness) => {
  const body = shadowRecords(h.objects, "summary-comment").at(-1)?.body;
  return typeof body === "string" ? body : "";
};
const checkRun = (h: Harness) => shadowRecords(h.objects, "check-run").at(-1);
const title = (h: Harness) => checkRun(h)?.title;

/** What a person's `@lgtmoose <command>` queues, by the runs on record; undefined for nothing. */
async function comment(h: Harness, command: string, claimWaits = false) {
  const queued: ReviewJob[] = [];
  const runsHere = () =>
    [...h.runs.runs.values()].filter(
      (run) => run.status === "succeeded" && run.headSha === headSha,
    );
  const latest = () => runsHere().findLast((run) => run.result?.decision !== undefined)?.result;
  const deps = {
    github: async () => ({
      slug: async () => "lgtmoose",
      comment: async () => ({ body: `@lgtmoose ${command}`, author: "dev", authorIsBot: false }),
      pull: async () => ({
        headSha,
        baseSha: "b".repeat(40),
        baseRef: "main",
        defaultBranch: "main",
        author: "dev",
        open: true,
      }),
      permission: async () => "write",
      react: async () => undefined,
      reply: async () => undefined,
    }),
    store: {
      reviewedHead: async () =>
        runsHere().some((run) => run.reviewsCode !== false && run.capped !== true),
      lastReviewedHead: async () => undefined,
      skippedUnread: async () => (await h.runs.skippedUnread?.("pr-1", headSha)) === true,
      incompleteReview: async () => latest()?.decision?.holds.includes("incomplete") === true,
      pendingFixClaims: async () => claimWaits,
    },
    learnings: memoryLearningStore(),
    queue: { send: async (job: ReviewJob) => void queued.push(job) },
    shadow: true,
    log: () => undefined,
  } as unknown as ConversationDeps;
  await handleConversation(deps, {
    ...JOB,
    kind: "comment",
    commentId: 500,
    actor: "dev",
    deliveryId: "d-1",
    receivedAt: new Date().toISOString(),
  });
  expect(queued.length).toBeLessThan(2);
  const [job] = queued;
  // As it reaches the prepare step.
  return job === undefined ? undefined : workflowJobSchema.parse(job);
}

const review = async (h: Harness, claimWaits = false) => {
  const job = await comment(h, "review", claimWaits);
  if (job === undefined) throw new Error("nothing queued");
  return job;
};

/** A PR of `files`, whose first review skipped `src/gen/` and raised a finding, fixed since. */
async function skippedFirst(
  setup: Setup = {},
  files: Record<string, string> = { [GEN]: "export const k = 1;\n" },
) {
  await skip();
  setHeadSha(await commit(files, "generated files"));
  const { h } = rechecking(setup);
  const first = await step(h, 1, JOB, { found: [finding()] });
  expect(first.read).toEqual([TOTAL_TS]);
  expect(first.posted).toMatchObject({ event: "REQUEST_CHANGES", complete: true });
  const row = h.findings.rows[0];
  if (row === undefined) throw new Error("no finding");
  return { h, row, first };
}

/** As `skippedFirst`, then held by a run that decided again once the config skips it no longer. */
async function held(setup: Setup = {}, files?: Record<string, string>) {
  const { h, row, first } = await skippedFirst(setup, files);
  row.status = "fixed";
  await unskip();
  const again = await step(h, 2, DECIDE);
  expect(again.posted).toMatchObject({ event: "COMMENT", complete: false });
  expect(again).toMatchObject({ holds: ["incomplete"], marked: true, read: [] });
  return { h, row, first, again };
}

describe("a file the config no longer skips", { timeout: 60_000 }, () => {
  it("holds a decision made again, and is named with the command that reads it", async () => {
    const { h, again } = await held();
    expect(again.manifest.skippedUnread).toEqual({ files: [GEN], onlyThese: true });
    // A post step from before this only sees an incomplete review.
    expect(again.manifest.reviewedBefore).toEqual({ complete: false });
    expect(summary(h)).toContain(
      `Approval waits because LGTMoose hasn't read \`${GEN}\`: the review of this commit skipped it, and it's no longer skipped.`,
    );
    expect(summary(h)).toMatch(/review` (command )?to have it read\./);
    expect(summary(h)).not.toContain("ask for a full review");
    expect(checkRun(h)).not.toMatchObject({ conclusion: "success" });
    expect(title(h)).toBe("Reviewed, not approved: 1 file of this commit isn't reviewed yet");
    // It read nothing itself, and says so.
    expect(summary(h)).not.toContain("reviewed the files earlier reviews of this commit missed");
  });

  it.each([
    ["a small PR", undefined],
    ["a large PR", LARGE],
  ])("is all that `review` reads on %s, which then approves", async (_, changedLines) => {
    const { h } = await held(changedLines === undefined ? {} : { changedLines });
    const next = await step(h, 3, await review(h));
    expect(next.read).toEqual([GEN]);
    expect(next.manifest.review.kind).toBe("incremental");
    expect(next.manifest.notices).toBeUndefined();
    expect(next.posted).toMatchObject({ event: "APPROVE", complete: true });
    expect(next.marked).toBe(false);
    expect(summary(h)).not.toContain("hasn't read");
    expect(summary(h)).toContain(
      "reviewed the files earlier reviews of this commit missed (1 of 2 files)",
    );
    // Read now: a decision made again approves, and `review` has nothing left to do.
    expect((await step(h, 4, DECIDE)).posted).toMatchObject({ event: "APPROVE" });
    expect(await comment(h, "review")).toBeUndefined();
  });

  it("comes before the full review a large PR also needs (NIC-2607)", async () => {
    const { h, row } = await skippedFirst({ changedLines: LARGE });
    await fixElsewhere();
    await step(h, 2, JOB);
    row.status = "fixed";
    await unskip();
    expect(await step(h, 3, DECIDE)).toMatchObject({ holds: ["incomplete"], marked: true });
    const unread = summary(h).indexOf("Approval waits because LGTMoose hasn't read");
    expect(unread).toBeGreaterThan(-1);
    expect(summary(h).indexOf("full review comes last")).toBeGreaterThan(unread);
    expect(summary(h)).not.toContain("this run only decided again");
    expect(summary(h)).not.toContain("Approval waits for a full review");
    // Once it's read, only the full review is left.
    const read = await step(h, 4, await review(h));
    expect(read).toMatchObject({ read: [GEN], holds: ["full_review_required"] });
    expect(summary(h)).not.toContain("full review comes last");
    expect(summary(h)).toContain("Approval waits for a full review");
  });

  it("is read by `review` also while a fix claim waits, once", async () => {
    const { h, row } = await skippedFirst();
    await fixElsewhere();
    expect((await step(h, 2, JOB, { stands: true })).posted).toMatchObject({
      event: "REQUEST_CHANGES",
    });
    await unskip();
    row.fixClaimedAt = new Date().toISOString();
    // The first `review` only checks the claim, which would have approved; the next reads the file.
    const recheck = await review(h, true);
    expect(recheck.claimsOnly).toBe(true);
    const again = await step(h, 3, recheck);
    expect(row.status).toBe("fixed");
    expect(again).toMatchObject({ read: [], marked: true, holds: ["incomplete"] });
    // Though another claim waits by then.
    const job = await review(h, true);
    expect(job.claimsOnly).toBeUndefined();
    const next = await step(h, 4, job);
    expect(next).toMatchObject({ read: [GEN], marked: false });
    expect(next.posted).toMatchObject({ event: "APPROVE", complete: true });
  });

  it.each(["cap", "failed batch"])(
    "stays held, and `review` reads it later, after a %s stopped its read",
    async (stop) => {
      const { h } = await held({ changedLines: LARGE });
      if (stop === "cap") {
        const spend = memorySpend({ monthUsd: 99.99 });
        h.deps.spend = { store: spend.store, budgets: budgetsSchema.parse({ monthlyUsd: 100 }) };
      }
      const stopped = await step(h, 3, await review(h), {
        missed: stop === "cap" ? [] : [GEN],
      });
      delete h.deps.spend;
      expect(stopped).toMatchObject({
        marked: true,
        holds: expect.arrayContaining(["incomplete"]),
      });
      expect(stopped.posted).toMatchObject({ event: "COMMENT", complete: false });
      // Deciding again reads nothing, so it's held still.
      expect(await step(h, 4, DECIDE)).toMatchObject({ marked: true, holds: ["incomplete"] });
      const next = await step(h, 5, await review(h));
      expect(next.read).toEqual([GEN]);
      expect(next.posted).toMatchObject({ event: "APPROVE", complete: true });
    },
  );

  it("is finished as any other after a `full review` that missed it", async () => {
    // Big enough to be a batch of its own.
    const big = Array.from({ length: 1600 }, (_, i) => `export const k${i} = ${i};\n`).join("");
    const { h } = await held({}, { [GEN]: big });
    const full = await step(h, 3, { ...REVIEW, requested: "full_review" }, { missed: [GEN] });
    expect(full).toMatchObject({ read: [GEN, TOTAL_TS], marked: false, holds: ["incomplete"] });
    const next = await step(h, 4, await review(h));
    expect(next.read).toEqual([GEN]);
    expect(next.manifest.restOf).toEqual({ runId: full.runId, root: full.runId });
    expect(next.posted).toMatchObject({ event: "APPROVE", complete: true });
  });

  it("holds no longer once the config skips it again", async () => {
    const { h } = await held();
    await skip();
    expect((await step(h, 3, DECIDE)).posted).toMatchObject({ event: "APPROVE", complete: true });
  });

  it("holds no longer once skipped again, after a read of it failed", async () => {
    const { h } = await held();
    await step(h, 3, await review(h), { missed: [GEN] });
    await skip();
    const next = await step(h, 4, DECIDE);
    expect(next.posted).toMatchObject({ event: "APPROVE", complete: true });
    expect(next.marked).toBe(false);
  });

  it("is read with a new commit's review, which approves", async () => {
    const { h } = await held();
    setHeadSha(await commit({ "src/other.ts": "export const other = 1;\n" }, "a push"));
    const next = await step(h, 3, JOB);
    expect(next.read).toEqual([GEN, "src/other.ts"]);
    expect(next.posted).toMatchObject({ event: "APPROVE", complete: true });
  });

  it("isn't unread when an earlier review of the commit read it", async () => {
    setHeadSha(await commit({ [GEN]: "export const k = 1;\n" }, "a generated file"));
    const { h } = rechecking();
    expect((await step(h, 1, JOB, { found: [finding()] })).read).toEqual([GEN, TOTAL_TS]);
    await skip();
    const full = { ...REVIEW, requested: "full_review" as const };
    const second = await step(h, 2, full, { found: [finding()] });
    expect(second.read).toEqual([TOTAL_TS]);
    // Its record lost, the first review's plan still tells.
    for (const row of h.findings.rows) row.status = "fixed";
    await unskip();
    for (const run of h.runs.runs.values()) run.files = run.files.filter((f) => f.path !== GEN);
    const next = await step(h, 3, DECIDE);
    expect(next.manifest.skippedUnread).toBeUndefined();
    expect(next.posted).toMatchObject({ event: "APPROVE", complete: true });
  });

  it("takes back no approval of the same commit, but is named, and read on request", async () => {
    await skip();
    setHeadSha(await commit({ [GEN]: "export const k = 1;\n" }, "a generated file"));
    const { h } = rechecking();
    expect((await step(h, 1, JOB)).posted).toMatchObject({ event: "APPROVE" });
    await unskip();
    const again = await step(h, 2, DECIDE);
    expect(again.posted).toMatchObject({ event: "APPROVE", complete: true });
    expect(again).toMatchObject({ holds: [], marked: true });
    expect(checkRun(h)).toMatchObject({ conclusion: "success" });
    expect(summary(h)).toContain(`LGTMoose hasn't read \`${GEN}\``);
    expect(summary(h)).toContain("LGTMoose's approval of this commit stands.");
    expect(summary(h)).not.toContain("Approval waits");
    expect(summary(h)).not.toContain("reviewed yet");
    const next = await step(h, 3, await review(h));
    expect(next).toMatchObject({ read: [GEN], marked: false });
    expect(next.posted).toMatchObject({ event: "APPROVE", complete: true });
  });

  it.each([
    ["requests changes for a finding opened again", "REQUEST_CHANGES"],
    ["comments, as a person must approve now", "COMMENT"],
  ])("doesn't say our approval stands when the run %s", async (_, event) => {
    const { h, row } = await skippedFirst();
    row.status = "declined";
    expect((await step(h, 2, DECIDE)).posted).toMatchObject({ event: "APPROVE" });
    if (event === "REQUEST_CHANGES") {
      await unskip();
      row.status = "open";
    } else {
      await moveBase({
        ".lgtmoose.yaml": `${WALKTHROUGH_OFF}gate:\n  human_approval: { paths: ["src/**"] }\n`,
      });
    }
    const again = await step(h, 3, DECIDE);
    expect(again.manifest.skippedUnread).toEqual({ files: [GEN], onlyThese: true });
    expect(again.posted.event).toBe(event);
    expect(summary(h)).toContain(`LGTMoose hasn't read \`${GEN}\``);
    expect(summary(h)).not.toContain("approval of this commit stands");
  });

  it("holds when the approval was of an earlier commit", async () => {
    await skip();
    setHeadSha(await commit({ [GEN]: "export const k = 1;\n" }, "a generated file"));
    const { h } = rechecking();
    expect((await step(h, 1, JOB)).posted).toMatchObject({ event: "APPROVE" });
    setHeadSha(await commit({ "src/other.ts": "export const other = 1;\n" }, "a push"));
    const noted = finding({
      path: "src/other.ts",
      line: 1,
      evidence: "export const other = 1;",
      title: "Wrong value",
    });
    await step(h, 2, JOB, { found: [noted] });
    for (const row of h.findings.rows) row.status = "fixed";
    await unskip();
    const again = await step(h, 3, DECIDE);
    expect(again.manifest.skippedUnread).toEqual({ files: [GEN], onlyThese: true });
    expect(again.posted).toMatchObject({ event: "COMMENT" });
  });

  it("holds, though our approval stands, when that review saw another diff", async () => {
    // The base moves up to a commit of the PR's own branch, as after a stacked PR's parent merged.
    await skip();
    const middle = await commit({ [TOTAL_TS]: `${HEAD_TOTAL}// one\n` }, "one");
    setHeadSha(
      await commit({ [TOTAL_TS]: `${HEAD_TOTAL}// two\n`, [GEN]: "export const k = 1;\n" }, "two"),
    );
    const { h } = rechecking();
    expect((await step(h, 1, JOB)).posted).toMatchObject({ event: "APPROVE" });
    await git(work, "checkout", "--quiet", "main");
    await git(work, "reset", "--quiet", "--hard", middle);
    setBaseSha(await commit({ "docs/base.md": "On the base.\n" }, "unskipped"));
    await git(work, "checkout", "--quiet", "feature");
    const again = await step(h, 2, DECIDE);
    expect(again.manifest.skippedUnread).toEqual({ files: [GEN] });
    expect(again.posted).toMatchObject({ event: "COMMENT", complete: false });
    // `review` then reads the whole diff there is now.
    const next = await step(h, 3, await review(h));
    expect(next.manifest.review.kind).toBe("full");
    expect(next.read).toEqual([GEN, TOTAL_TS]);
    expect(next.posted).toMatchObject({ event: "APPROVE", complete: true });
  });

  it("isn't a file that only moved: no reviewer reads one", async () => {
    await moveBase({ ".lgtmoose.yaml": SKIP, "src/gen/old.ts": "export const k = 1;\n" });
    await git(work, "merge", "--quiet", "--no-edit", "main");
    await git(work, "mv", "src/gen/old.ts", GEN);
    setHeadSha(await commit({}, "moved"));
    const { h } = rechecking();
    await step(h, 1, JOB, { found: [finding()] });
    for (const row of h.findings.rows) row.status = "fixed";
    await unskip();
    const again = await step(h, 2, DECIDE);
    expect(again.manifest.review.plan.files).toMatchObject([
      { file: { path: GEN }, depth: "move" },
    ]);
    expect(again.manifest.skippedUnread).toBeUndefined();
    expect(again.posted).toMatchObject({ event: "APPROVE", complete: true });
  });

  it("decides as before when that review's manifest is gone, and logs it", async () => {
    const { h, row, first } = await skippedFirst();
    row.status = "fixed";
    await unskip();
    h.objects.delete(runKeys(first.runId).prepared);
    const logged: string[] = [];
    h.deps.log = (message) => void logged.push(message);
    const again = await step(h, 2, DECIDE);
    expect(again.posted).toMatchObject({ event: "APPROVE" });
    expect(again.marked).toBe(false);
    expect(logged).toContain("can't tell which files an earlier review skipped");
  });

  it("is one that `.gitattributes` marked as generated too", async () => {
    await moveBase({
      ".gitattributes": "src/gen/** linguist-generated\n",
      [GEN]: "export const k = 0;\n",
    });
    await git(work, "merge", "--quiet", "--no-edit", "main");
    setHeadSha(await commit({ [GEN]: "export const k = 1;\n" }, "a generated file"));
    const { h } = rechecking();
    expect((await step(h, 1, JOB, { found: [finding()] })).read).toEqual([TOTAL_TS]);
    for (const row of h.findings.rows) row.status = "fixed";
    await moveBase({ ".gitattributes": "# none\n" });
    const again = await step(h, 2, DECIDE);
    expect(again.manifest.skippedUnread?.files).toEqual([GEN]);
    expect(again.posted).toMatchObject({ event: "COMMENT" });
  });

  it("is one that a script in the base's package.json wrote too", async () => {
    const scripts = (codegen: string) => `${JSON.stringify({ scripts: { codegen } })}\n`;
    await moveBase({
      "package.json": scripts(`openapi-typescript api.json -o ${GEN}`),
      [GEN]: "export const k = 0;\n",
    });
    await git(work, "merge", "--quiet", "--no-edit", "main");
    setHeadSha(await commit({ [GEN]: "export const k = 1;\n" }, "a generated file"));
    const { h } = rechecking();
    expect((await step(h, 1, JOB, { found: [finding()] })).read).toEqual([TOTAL_TS]);
    for (const row of h.findings.rows) row.status = "fixed";
    await moveBase({ "package.json": scripts("echo none") });
    const again = await step(h, 2, DECIDE);
    expect(again.manifest.skippedUnread?.files).toEqual([GEN]);
    expect(again.posted).toMatchObject({ event: "COMMENT" });
    expect(summary(h)).toContain("skipped it, and it's no longer skipped.");
  });

  it("holds an `override`'s decision too: it's no named check", async () => {
    const { h, row } = await skippedFirst();
    row.status = "fixed";
    await unskip();
    h.runs.decisionStale = async () => true;
    const override: WorkflowJob = { ...REVIEW, claimsOnly: true, overrideDecision: true };
    const next = await step(h, 2, override);
    expect(next.posted).toMatchObject({ event: "COMMENT" });
    expect(next).toMatchObject({ holds: ["incomplete"], marked: true });
  });

  it("names five files at most, each as a code span, then counts", async () => {
    const files = Object.fromEntries(
      Array.from({ length: 7 }, (_, i) => [`src/gen/${i}.ts`, `export const k = ${i};\n`]),
    );
    const { h } = await held({}, { ...files, "src/gen/0`@team`.ts": "export const k = 9;\n" });
    expect(summary(h)).toContain("`src/gen/3.ts` and 3 more files: the review of this commit");
    expect(summary(h)).toContain("skipped them");
    expect(title(h)).toBe("Reviewed, not approved: 8 files of this commit aren't reviewed yet");
    expect(summary(h)).not.toContain("`@team`");
  });
});

describe("with nothing about skips changed", { timeout: 60_000 }, () => {
  it.each([
    ["a small PR", undefined],
    ["a large PR", LARGE],
  ])("decides as before on %s whose findings went past the limit", async (_, changedLines) => {
    // A file with findings that were cut has no record of being read.
    const lines = Array.from({ length: 80 }, (_, i) => `export const n${i} = ${i};`);
    await skip();
    setHeadSha(
      await commit(
        { "src/nits.ts": `${lines.join("\n")}\n`, [GEN]: "export const k = 1;\n" },
        "many nits",
      ),
    );
    const { h } = rechecking(changedLines === undefined ? {} : { changedLines });
    const nits = lines.map((evidence, i) =>
      finding({
        severity: "nit",
        path: "src/nits.ts",
        line: i + 1,
        title: `Name ${i} is unclear`,
        body: `The name n${i} says nothing.`,
        evidence,
      }),
    );
    const first = await step(h, 1, JOB, { found: nits });
    expect((h.runs.runs.get(first.runId) as Run).files.map((f) => f.path)).not.toContain(
      "src/nits.ts",
    );
    const again = await step(h, 2, DECIDE);
    expect(again.manifest.skippedUnread).toBeUndefined();
    expect(again.posted.event).toBe(first.posted.event);
    expect(again.posted.complete).toBe(first.posted.complete);
    // Nor with a change that skips nothing less.
    await moveBase({ "AGENTS.md": "Check every price.\n" });
    const third = await step(h, 3, DECIDE);
    expect(third.manifest.skippedUnread).toBeUndefined();
    expect(third.posted.event).toBe(first.posted.event);
  });
});
