/** The recheck of carried findings: claims-only runs, changed bases and named checks. */
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { budgetsSchema } from "@lgtmoose/config";
import type { Finding } from "@lgtmoose/core";
import { type BatchOutput, headKeys, runKeys } from "@lgtmoose/pipeline";
import { describe, expect, it, vi } from "vitest";
import { endCheckRun } from "./check-run-lifecycle.js";
import { carrying, type WorkflowJob } from "./job.js";
import type { ReviewThread } from "./threads.js";
import { markerRun, post, postedResult } from "./post.js";
import { prepare, readManifest, type RunManifest } from "./prepare.js";
import { CHECK_SPEND_CAP_NOTE, memoryNamedCheckStore } from "./named-checks.js";
import { runCommand } from "./run.js";
import { planVerification } from "./verify.js";
import {
  baseSha,
  commit,
  finding,
  git,
  type harness,
  HEAD_TOTAL,
  headSha,
  JOB,
  type LiveCheckRun,
  liveCheckRuns,
  markerIn,
  memoryChecksWaits,
  memorySpend,
  output,
  RUN_ID,
  runId,
  setBaseSha,
  setHeadSha,
  SETTINGS,
  type Setup,
  shadowRecords,
  TOTAL,
  useRepository,
  WALKTHROUGH_OFF,
  work,
} from "./testing/workflow-harness.js";
import {
  blobsAt,
  claimsOnlyJob,
  exec,
  fixElsewhere,
  offEcs,
  rechecking,
  run,
  sealedBlobs,
  withTicket,
} from "./testing/workflow-recheck.js";

useRepository();

describe("carried findings rechecked (NIC-1120)", { timeout: 30_000 }, () => {
  it("counts another reviewer's open Critical comment after a push elsewhere (NIC-2206)", async () => {
    const setup: Setup = {
      comments: () => [
        {
          id: 9,
          author: "other[bot]",
          authorType: "bot",
          body: "Critical: the total is wrong.",
          path: "src/total.ts",
          line: 2,
        },
      ],
    };
    const { h } = rechecking(setup);
    h.deps.shadow = true;
    expect((await run(h, 1)).posted).toMatchObject({ event: "REQUEST_CHANGES" });
    await fixElsewhere();
    const pushed = await run(h, 2);
    expect(pushed.manifest.review.files.map((file) => file.path)).not.toContain("src/total.ts");
    expect(pushed.posted).toMatchObject({ event: "REQUEST_CHANGES" });
    // The threads were read, so the summary doesn't say they weren't (NIC-2291).
    const saved = h.objects.get(runKeys(pushed.prepared.runId).posted);
    expect(saved).toContain("Raised by other");
    expect(saved).not.toContain("review threads couldn't be read");
    // Its thread resolved, the next run's decision follows.
    setup.threads = () => [{ resolved: true, firstCommentId: 9, id: "PRRT_9" }];
    expect((await run(h, 3)).posted).toMatchObject({ event: "APPROVE" });
  });

  // NIC-2291: unread, a resolved thread can't be told from an open one.
  describe("when the review threads can't be read", () => {
    const NOTE =
      "_GitHub's review threads couldn't be read, so another reviewer's comment that is already resolved may be counted here;";
    const unread = () => {
      throw new Error("GitHub GraphQL: 502");
    };
    const critical = {
      id: 9,
      author: "other[bot]",
      authorType: "bot" as const,
      body: "Critical: the total is wrong.",
      path: "src/total.ts",
      line: 2,
    };
    const summaryOf = (h: ReturnType<typeof harness>, runId: string) =>
      (JSON.parse(h.objects.get(runKeys(runId).posted) ?? "{}") as { summaryBody?: string })
        .summaryBody;

    it("still counts another reviewer's comment, until they're read again", async () => {
      const setup: Setup = { comments: () => [critical] };
      const { h } = rechecking(setup);
      setup.threads = unread;
      h.deps.shadow = true;
      const first = await run(h, 1);
      expect(first.posted).toMatchObject({ event: "REQUEST_CHANGES" });
      expect(summaryOf(h, first.prepared.runId)).toContain(NOTE);
      // Read again and resolved: it no longer counts, and the note is gone.
      await fixElsewhere();
      setup.threads = () => [{ resolved: true, firstCommentId: 9, id: "PRRT_9" }];
      const second = await run(h, 2);
      expect(second.posted).toMatchObject({ event: "APPROVE" });
      expect(summaryOf(h, second.prepared.runId)).not.toContain(NOTE);
    });

    it("approves, with no note, when no such comment is there", async () => {
      const setup: Setup = { comments: () => [{ ...critical, body: "Why is this here?" }] };
      const { h } = rechecking(setup);
      setup.threads = unread;
      h.deps.shadow = true;
      const { prepared, posted } = await run(h, 1);
      expect(posted).toMatchObject({ event: "APPROVE" });
      expect(summaryOf(h, prepared.runId)).toBeDefined();
      expect(summaryOf(h, prepared.runId)).not.toContain(NOTE);
    });

    // NIC-2295: what a first run that counts the comment says of it, and whether it's a miss.
    const partly = (...threads: ReviewThread[]) =>
      Object.assign(threads, { partial: true as const });
    const open9 = { resolved: false, firstCommentId: 9, id: "PRRT_9" };
    it.each([
      { read: "no thread", threads: unread, note: NOTE, missed: false },
      {
        read: "only another thread",
        threads: () => partly({ resolved: true, firstCommentId: 8, id: "PRRT_8" }),
        note: "_Not all of GitHub's review threads could be read",
        missed: false,
      },
      // Its own thread is open: nothing about it is in doubt.
      { read: "its thread, not all", threads: () => partly(open9), note: undefined, missed: true },
      { read: "every thread", threads: () => [open9], note: undefined, missed: true },
    ])("with $read read, writes misses: $missed", async ({ threads, note, missed }) => {
      const setup: Setup = { comments: () => [critical] };
      const { h } = rechecking(setup);
      setup.threads = threads;
      h.deps.shadow = true;
      const { prepared, posted } = await run(h, 1);
      expect(posted).toMatchObject({ event: "REQUEST_CHANGES" });
      const summary = summaryOf(h, prepared.runId);
      if (note === undefined) expect(summary).not.toContain("review threads could");
      else expect(summary).toContain(note);
      expect(h.objects.has(runKeys(prepared.runId).misses)).toBe(missed);
    });

    // NIC-2294: the first attempt and its retry read the threads differently.
    describe("by only one of a run's two attempts", () => {
      const resolved = () => [{ resolved: true, firstCommentId: 9, id: "PRRT_9" }];

      /** A shadow run whose first attempt fails at `at`, once, reading `first` as its threads. */
      async function failedOnce(at: "submitReview" | "completeCheckRun", first: Setup["threads"]) {
        const setup: Setup = { comments: () => [critical] };
        const { h } = rechecking(setup);
        h.deps.shadow = true;
        let failing = true;
        const github = h.deps.github.bind(h.deps);
        h.deps.github = async (installationId) => {
          const real = await github(installationId);
          return {
            ...real,
            poster: (id, pull) => {
              const poster = real.poster(id, pull);
              if (!failing) return poster;
              return Object.assign(poster, {
                [at]: async () => {
                  throw new Error("GitHub 502");
                },
              });
            },
          };
        };
        Object.assign(setup, { threads: first });
        await expect(run(h, 1)).rejects.toThrow("GitHub 502");
        failing = false;
        const retry = async (threads: Setup["threads"]) => {
          Object.assign(setup, { threads });
          const posted = await post(h.deps, RUN_ID, offEcs("a2"));
          const [check] = shadowRecords(h.objects, "check-run");
          return { posted, check, result: h.runs.runs.get(RUN_ID)?.result };
        };
        return { h, retry };
      }

      it("keeps the approval it posted when the retry can't read them", async () => {
        const { h, retry } = await failedOnce("completeCheckRun", resolved);
        const { posted, check, result } = await retry(unread);
        expect(posted).toMatchObject({ event: "APPROVE", posted: true });
        expect(check).toMatchObject({ conclusion: "success" });
        expect(result).toMatchObject({
          review: { event: "APPROVE" },
          decision: { outcome: "approve", counts: { blocking: 0 } },
          others: 0,
          statusLabel: "Approved",
        });
        expect(summaryOf(h, RUN_ID)).not.toContain("Raised by other");
        expect(JSON.parse(h.objects.get(runKeys(RUN_ID).posted) ?? "{}")).toMatchObject({
          labelTarget: "Approved",
        });
      });

      it("keeps the hold it posted when the retry reads them resolved", async () => {
        const { h, retry } = await failedOnce("completeCheckRun", unread);
        const { posted, check, result } = await retry(resolved);
        expect(posted).toMatchObject({ event: "REQUEST_CHANGES", posted: true });
        expect(check).toMatchObject({ conclusion: "failure" });
        expect(result).toMatchObject({
          review: { event: "REQUEST_CHANGES" },
          decision: { outcome: "request_changes", counts: { blocking: 1 } },
          others: 1,
        });
        expect(result?.statusLabel).not.toBe("Approved");
        expect(summaryOf(h, RUN_ID)).toContain(NOTE);
      });

      it.each([
        { was: "a hold", first: unread, next: resolved, event: "APPROVE", others: 0 },
        { was: "an approval", first: resolved, next: unread, event: "REQUEST_CHANGES", others: 1 },
      ])("decides again when $was wasn't posted", async ({ first, next, event, others }) => {
        const { retry } = await failedOnce("submitReview", first);
        const { posted, result } = await retry(next);
        expect(posted).toMatchObject({ event, posted: true });
        expect(result).toMatchObject({ review: { event }, others });
      });

      it("keeps the hold when the PR closed before the recheck's fix was applied", async () => {
        const setup: Setup = {};
        const { h } = rechecking(setup);
        await run(h, 1, [finding({ severity: "should_fix" })]);
        await fixElsewhere();
        Object.assign(setup, { comments: () => [critical], threads: unread });
        const second = runId(1);
        const createText = h.deps.store.createText.bind(h.deps.store);
        let failing = true;
        h.deps.store.createText = async (key, body) => {
          if (failing && key === runKeys(second).rechecks) throw new Error("the store went away");
          return createText(key, body);
        };
        const fixed = [{ id: "F1", confirmed: false, reason: "src/checkout.ts adds the item." }];
        await expect(run(h, 2, [], fixed)).rejects.toThrow("went away");
        failing = false;
        Object.assign(setup, { state: "closed", threads: resolved });
        await post(h.deps, second, offEcs("a2"));
        expect(h.logs).toContain("recheck's fixes not closed: the run no longer counts");
        expect(h.runs.runs.get(second)?.result).toMatchObject({
          review: { event: "REQUEST_CHANGES" },
          decision: { outcome: "request_changes" },
          others: 1,
        });
        expect(shadowRecords(h.objects, "check-run").at(-1)).toMatchObject({
          conclusion: "failure",
        });
        // Should the run fail from here, its check run doesn't pass either.
        expect(await postedResult(h.deps, second)).toMatchObject({ conclusion: "failure" });
      });
    });
  });

  // A stacked PR's diff gains its parent's lines once the parent is squash-merged (NIC-2319).
  describe("a push after the PR was retargeted", () => {
    const lines = (edits: { [line: number]: string }) =>
      Array.from({ length: 40 }, (_, i) => `${edits[i + 1] ?? `// ${i + 1}`}\n`).join("");
    const PARENT = { 5: "export const parent = 1;" };
    const CHILD = { 35: "export const child = 1;" };

    /** Reviewed on its parent, which is then squash-merged and the PR retargeted to `main`. */
    const retargeted = async (parent: string, child: string, found: Finding[] = []) => {
      await git(work, "checkout", "--quiet", "main");
      await commit({ "src/child.ts": lines({}), "src/parent.ts": lines({}) }, "both files");
      await git(work, "checkout", "--quiet", "-B", "feature");
      setBaseSha(await commit({ [parent]: lines(PARENT) }, "the parent"));
      setHeadSha(
        await commit(
          { [child]: lines(parent === child ? { ...PARENT, ...CHILD } : CHILD) },
          "the child",
        ),
      );
      const { h } = rechecking();
      const first = await run(h, 1, found);
      await git(work, "checkout", "--quiet", "main");
      setBaseSha(await commit({ [parent]: lines(PARENT) }, "the parent, squashed"));
      await git(work, "checkout", "--quiet", "feature");
      return { h, first };
    };
    const pushNotes = async (name: string) => {
      setHeadSha(await commit({ [name]: "export const note = 1;\n" }, "unrelated push"));
    };
    const filesOf = (manifest: { review: { files: { path: string }[] } }) =>
      manifest.review.files.map((file) => file.path).toSorted();

    it("reads a file the parent changed too, and doesn't approve before it has", async () => {
      const { h, first } = await retargeted("src/child.ts", "src/child.ts");
      expect(first.posted).toMatchObject({ event: "APPROVE", complete: true });
      // One that only decides again at the same commit reads nothing, and records nothing as read.
      const settled = { requested: "review", claimsOnly: true, verifySettled: true } as const;
      const again = await run(h, 2, [], undefined, { ...JOB, ...settled, actor: "dev" });
      expect(again.prepared.batches).toEqual([]);
      expect(again.posted).toMatchObject({ complete: false });
      await pushNotes("src/notes.ts");
      const unread = await prepare(h.deps, JOB, exec(3), SETTINGS);
      expect(await post(h.deps, unread.runId)).toMatchObject({ complete: false });
      const second = await run(h, 4);
      expect(second.manifest.review.kind).toBe("incremental");
      expect(filesOf(second.manifest)).toEqual(["src/child.ts", "src/notes.ts"]);
      expect(second.manifest.review.unchanged).toEqual([]);
      expect(second.manifest.review.jobs[0]?.prompt).toContain(PARENT[5]);
      expect(second.posted).toMatchObject({ event: "APPROVE", complete: true });
      await pushNotes("src/more.ts");
      expect(filesOf((await run(h, 5)).manifest)).toEqual(["src/more.ts"]);
    });

    it("keeps an open finding on a file it reads again only for its base", async () => {
      const found = finding({ path: "src/child.ts", line: 35, evidence: CHILD[35] });
      const { h, first } = await retargeted("src/child.ts", "src/child.ts", [found]);
      expect(first.posted).toMatchObject({ event: "REQUEST_CHANGES" });
      await pushNotes("src/notes.ts");
      const second = await run(h, 2);
      expect(filesOf(second.manifest)).toEqual(["src/child.ts", "src/notes.ts"]);
      expect(second.posted).toMatchObject({ event: "REQUEST_CHANGES" });
      expect(h.findings.rows.map((row) => row.status)).toEqual(["open"]);
    });

    it("stays an ordinary incremental review when the new base adds nothing to a file", async () => {
      const { h } = await retargeted("src/parent.ts", "src/child.ts");
      // The parent's file is new to the PR's diff until `main` is merged in.
      await git(work, "merge", "--quiet", "-m", "update branch", "main");
      await pushNotes("src/notes.ts");
      const second = await run(h, 2);
      expect(second.manifest.review.kind).toBe("incremental");
      expect(filesOf(second.manifest)).toEqual(["src/notes.ts"]);
      expect(second.manifest.review.unchanged.map((file) => file.path)).toEqual(["src/child.ts"]);
      expect(second.posted).toMatchObject({ event: "APPROVE", complete: true });
    });
  });

  // The approval and the check run belong to the commit, which a changed base leaves as it is.
  describe("a changed base (NIC-2363)", () => {
    const edited: WorkflowJob = { ...JOB, kind: "pr_updated", actor: "dev", baseChanged: true };
    const ready: WorkflowJob = {
      ...JOB,
      kind: "pr_ready",
      actor: "dev",
      requested: "review",
      claimsOnly: true,
      verifySettled: true,
    };
    const decides = { requested: "review", claimsOnly: true, verifySettled: true } as const;
    const PASSED = { checks: () => ({ runs: [], statuses: [] }) };
    let main: string;
    let parent: string;

    /** A PR on its parent's branch, approved there, with `main` as the other base it may get. */
    const approved = async (setup: Setup = {}) => {
      main = baseSha;
      await git(work, "reset", "--quiet", "--hard", main);
      parent = await commit({ "src/parent.ts": "export const parent = 1;\n" }, "the parent");
      setBaseSha(parent);
      setHeadSha(await commit({ "src/child.ts": "export const child = 1;\n" }, "the child"));
      const { h } = rechecking(setup);
      const { runs, live } = liveCheckRuns(h);
      const first = await run(h, 1);
      expect(first.posted).toMatchObject({ event: "APPROVE", complete: true });
      return { h, runs, live, first };
    };
    const latest = (runs: LiveCheckRun[]) => runs.at(-1);
    const onParent = () => finding({ path: "src/parent.ts", line: 1, evidence: "parent = 1" });
    const dismissals = (h: ReturnType<typeof harness>) =>
      shadowRecords(h.objects, "approval-dismissal").length;

    it("reviews the files whose diff changed, and leaves no approval standing on a finding", async () => {
      const { h, runs } = await approved();
      setBaseSha(main);
      const prepared = await prepare(h.deps, edited, exec(2), SETTINGS);
      expect(latest(runs)).toMatchObject({ status: "in_progress", external_id: prepared.runId });
      const { manifest, posted } = await run(h, 2, [onParent()], undefined, edited);
      expect(manifest.review.kind).toBe("incremental");
      expect(manifest.review.files.map((file) => file.path)).toEqual(["src/parent.ts"]);
      expect(manifest.review.unchanged.map((file) => file.path)).toEqual(["src/child.ts"]);
      expect(posted).toMatchObject({ event: "REQUEST_CHANGES" });
      expect(dismissals(h)).toBe(1);
      expect(runs).toHaveLength(2);
      expect(latest(runs)).toMatchObject({ status: "completed", conclusion: "failure" });
    });

    it("isn't covered by the review of the diff from before, and keeps an approval it repeats", async () => {
      const { h, runs, first } = await approved();
      const [review] = shadowRecords(h.objects, "review");
      h.addReview(headSha, markerIn(String(review?.body)), "APPROVED");
      expect(review?.body).toContain(first.prepared.runId);
      setBaseSha(main);
      const second = await run(h, 2, [], undefined, edited);
      expect(second.posted).toMatchObject({ event: "APPROVE", complete: true });
      expect(second.posted).not.toHaveProperty("coveredBy");
      expect(dismissals(h)).toBe(0);
      expect(latest(runs)).toMatchObject({ conclusion: "success" });
    });

    it("does nothing when the diff is the same, such as after a push to the base", async () => {
      const { h, runs, first } = await approved();
      await git(work, "checkout", "--quiet", "-B", "parent", parent);
      setBaseSha(await commit({ "src/other.ts": "export const other = 1;\n" }, "more on the base"));
      const before = structuredClone(runs);
      const clones = h.clones.count;
      const again = await prepare(h.deps, edited, exec(2), SETTINGS);
      expect(again).toMatchObject({ superseded: true, batches: [] });
      expect(h.runs.runs.get(again.runId)).toMatchObject({ turnedAway: "not_a_trigger" });
      expect(h.clones.count).toBe(clones);
      expect(runs).toEqual(before);
      // Nor does it make a push after it, or one that only decides again, treat the diff as another.
      const settled = await run(h, 3, [], undefined, { ...JOB, ...decides, actor: "dev" });
      expect(settled.manifest.diffChanged).toBeUndefined();
      expect(h.runs.runs.get(first.prepared.runId)?.status).toBe("succeeded");
    });

    it.each([false, true])(
      "closes a run that only decides again without a pass when the base changes under it, queued: %s",
      async (queued) => {
        const { h, runs, live } = await approved();
        const job: WorkflowJob = { ...JOB, ...decides, actor: "dev" };
        if (queued) {
          const PULL = { owner: "acme", repo: "shop", pull: 7 };
          h.deps.runs.headLeftByQueue = async () => ({
            installationId: 99,
            repo: "acme/shop",
            pull: 7,
            headSha,
          });
          const starting = { headSha, status: "in_progress", title: "", summary: "" } as const;
          await live.upsertQueuedCheckRun(PULL, starting);
        }
        const { runId } = await prepare(h.deps, job, exec(2), SETTINGS);
        // Not started by the run itself: the queue's is still the head's.
        if (queued) h.objects.delete(runKeys(runId).checkRun);
        expect(latest(runs)).toMatchObject({ status: "in_progress" });
        setBaseSha(main);
        expect(await post(h.deps, runId)).toMatchObject({ posted: false, stale: "base_changed" });
        expect(runs.every((check) => check.status === "completed")).toBe(true);
        expect(latest(runs)).toMatchObject({ conclusion: "action_required" });
      },
    );

    describe("a run that only decides again, ending after the base change's review (NIC-2392)", () => {
      const job: WorkflowJob = { ...JOB, ...decides, actor: "dev" };
      const NOT_PASSING = { conclusion: "action_required", output: { title: "Stopped" } };

      /** Run 2 still going while run 3 reviews the new base's diff and finds `found`. */
      const overtaken = async (found: Finding[] = []) => {
        const { h, runs, live } = await approved();
        const older = await prepare(h.deps, job, exec(2), SETTINGS);
        setBaseSha(main);
        const newer = await run(h, 3, found, undefined, edited);
        expect(runs).toMatchObject([
          { conclusion: "success" },
          { external_id: older.runId, status: "in_progress" },
          { external_id: newer.prepared.runId, status: "completed" },
        ]);
        const end = async () => {
          const posted = await post(h.deps, older.runId);
          expect(posted).toMatchObject({ posted: false, stale: "base_changed" });
        };
        return { h, runs, live, older, newer, end };
      };
      /** What the commit shows, by each order GitHub may go by. */
      const shown = (runs: LiveCheckRun[]) => ({
        byId: runs.toSorted((a, b) => b.id - a.id)[0]?.conclusion,
        byCompletion: runs.toSorted((a, b) =>
          (b.completed_at ?? "").localeCompare(a.completed_at ?? ""),
        )[0]?.conclusion,
      });
      const PULL = { owner: "acme", repo: "shop", pull: 7 };

      it("shows the approval on its check run too, as completed then", async () => {
        const { h, runs, end } = await overtaken();
        const reviews = shadowRecords(h.objects, "review").length;
        await end();
        expect(runs[1]).toMatchObject({
          conclusion: "success",
          completed_at: runs[2]?.completed_at,
        });
        expect(shown(runs)).toEqual({ byId: "success", byCompletion: "success" });
        expect(shadowRecords(h.objects, "review")).toHaveLength(reviews);
      });

      it("shows the newer request for changes", async () => {
        const { runs, end } = await overtaken([onParent()]);
        await end();
        expect(runs[1]).toMatchObject({ conclusion: "failure" });
        expect(shown(runs)).toEqual({ byId: "failure", byCompletion: "failure" });
      });

      it("never covers a request for changes that lands after it read the approval", async () => {
        const { h, runs, live, end } = await overtaken();
        const github = h.deps.github.bind(h.deps);
        h.deps.github = async (id) => {
          const real = await github(id);
          return {
            ...real,
            poster: (runId, pull) => {
              const poster = real.poster(runId, pull);
              const close = poster.closeCheckRun.bind(poster);
              return Object.assign(poster, {
                closeCheckRun: async (...args: Parameters<typeof close>) => {
                  // The list as it was before the other run's result, which lands before the write.
                  const before = structuredClone(runs);
                  await live.completeCheckRun(PULL, {
                    headSha,
                    conclusion: "failure",
                    title: "Changes requested",
                    summary: "",
                    annotations: [],
                    externalId: "later",
                  });
                  const later = runs.pop();
                  expect(runs).toEqual(before);
                  const done = await close(...args);
                  if (later !== undefined) runs.push(later);
                  return done;
                },
              });
            },
          };
        };
        await end();
        expect(runs[1]).toMatchObject({ conclusion: "success" });
        expect(shown(runs)).toEqual({ byId: "failure", byCompletion: "failure" });
      });

      it("doesn't pass once the base changed the diff again", async () => {
        const { runs, end } = await overtaken();
        // Neither the older run's base nor the newer one's.
        setBaseSha(headSha);
        await end();
        expect(runs[1]).toMatchObject(NOT_PASSING);
      });

      it.each(["failed", "superseded"] as const)(
        "doesn't pass when a later run there %s: it may have decided",
        async (status) => {
          const { h, runs, end } = await overtaken();
          const { runId } = await prepare(h.deps, job, exec(4), SETTINGS);
          if (status === "failed") await h.deps.runs.failRun(exec(4), "died");
          else await h.deps.runs.supersedeRun(runId);
          await end();
          expect(runs[1]).toMatchObject(NOT_PASSING);
        },
      );

      it("doesn't pass when the approval is out of date, as after a verify result", async () => {
        const { h, runs, end } = await overtaken();
        vi.spyOn(h.deps.runs, "decisionStale").mockResolvedValue(true);
        await end();
        expect(runs[1]).toMatchObject(NOT_PASSING);
      });

      it("doesn't pass when the approving run failed after it wrote its check run", async () => {
        const { h, runs, newer, end } = await overtaken();
        Object.assign(h.runs.runs.get(newer.prepared.runId) ?? {}, { status: "failed" });
        await end();
        expect(runs[1]).toMatchObject(NOT_PASSING);
      });

      it.each([
        ["shows the approval on", false, "success"],
        ["doesn't pass, once the head moved,", true, "action_required"],
      ])("%s a base change's own run that was stopped", async (_name, moved, conclusion) => {
        const setup: Setup = {};
        const { h, runs } = await approved(setup);
        setBaseSha(main);
        const { runId } = await prepare(h.deps, edited, exec(2), SETTINGS);
        await run(h, 3, [], undefined, edited);
        if (moved) setup.head = "f".repeat(40);
        await post(h.deps, runId, { running: async () => false });
        expect(runs[1]).toMatchObject({ external_id: runId, status: "completed", conclusion });
      });

      it.each(["headReview", "decidedSince"] as const)(
        "doesn't pass when %s can't be read",
        async (read) => {
          const { h, runs, end } = await overtaken();
          vi.spyOn(h.deps.runs, read).mockRejectedValue(new Error("502"));
          await end();
          expect(runs[1]).toMatchObject(NOT_PASSING);
        },
      );
    });

    it("keeps an ordinary review's result when the base changes under it", async () => {
      const { h, runs } = await approved();
      setHeadSha(await commit({ "src/child.ts": "export const child = 2;\n" }, "a push"));
      const prepared = await prepare(h.deps, JOB, exec(2), SETTINGS);
      expect(prepared.batches).not.toHaveLength(0);
      for (const { index } of prepared.batches) {
        h.objects.set(
          runKeys(prepared.runId).batchOutput(index),
          JSON.stringify(output({ index, findings: [] })),
        );
      }
      setBaseSha(headSha);
      const posted = await post(h.deps, prepared.runId);
      expect(posted).toMatchObject({ posted: true, event: "APPROVE" });
      expect(posted).not.toHaveProperty("stale");
      expect(latest(runs)).toMatchObject({ head_sha: headSha, conclusion: "success" });
    });

    it("isn't stale on a retry once its review is out, whatever the base did since", async () => {
      const { h, runs, live } = await approved();
      const found = finding({ path: "src/child.ts", line: 1, evidence: "child = 1" });
      await run(h, 2, [found], undefined, { ...JOB, requested: "full_review", actor: "dev" });
      expect(h.findings.rows).toHaveLength(1);
      Object.assign(h.findings.rows[0] ?? {}, { status: "declined" });
      const { runId } = await prepare(
        h.deps,
        { ...JOB, ...decides, actor: "dev" },
        exec(3),
        SETTINGS,
      );
      const complete = live.completeCheckRun.bind(live);
      live.completeCheckRun = async () => Promise.reject(new Error("GitHub 502"));
      await expect(post(h.deps, runId, offEcs("a1"))).rejects.toThrow("GitHub 502");
      live.completeCheckRun = complete;
      const reviews = shadowRecords(h.objects, "review").length;
      setBaseSha(main);
      const posted = await post(h.deps, runId, offEcs("a2"));
      expect(posted).toMatchObject({ posted: true });
      expect(posted).not.toHaveProperty("stale");
      expect(shadowRecords(h.objects, "review")).toHaveLength(reviews);
      expect(latest(runs)).toMatchObject({ status: "completed", conclusion: "success" });
    });

    describe("the kept checklist and verification plan (NIC-2369)", () => {
      /** What run `n`'s planner and ticket checker write. */
      const planOf = (n: number) => ({
        scenarios: [{ goal: `Plan ${n}`, steps: ["Open it"], expected: "It works" }],
      });
      const coverageOf = (n: number) => ({
        requirements: [{ text: `Requirement ${n}`, core: true, status: "missing" as const }],
      });
      const keys = () => headKeys("acme/shop", 7, headSha);

      /** Run 1, on the parent's branch, with a ticket and the plan turned on. */
      async function kept() {
        await git(work, "checkout", "--quiet", "main");
        setBaseSha(await commit({ ".lgtmoose.yaml": "verify_plan:\n  enabled: true\n" }, "opt in"));
        await git(work, "checkout", "--quiet", "feature");
        main = baseSha;
        await git(work, "reset", "--quiet", "--hard", main);
        parent = await commit({ "src/parent.ts": "export const parent = 1;\n" }, "the parent");
        setBaseSha(parent);
        setHeadSha(await commit({ "src/child.ts": "export const child = 1;\n" }, "the child"));
        const { h } = rechecking();
        withTicket(h);
        h.deps.tickets = { ...h.deps.tickets!, detailsOnPublicRepos: true };
        expect(await asks(h, 1, JOB)).toEqual({ plan: true, ticket: true });
        return h;
      }

      /** Runs `n`, and says which of the two it asked a model for. */
      async function asks(h: ReturnType<typeof harness>, n: number, job: WorkflowJob) {
        const prepared = await prepare(h.deps, job, exec(n), SETTINGS);
        const manifest = readManifest(h.objects.get(runKeys(prepared.runId).prepared) ?? "");
        const plan = manifest.verifyPlan?.index;
        const ticket = manifest.tickets?.tickets[0]?.index;
        for (const { index } of prepared.batches) {
          let made: Partial<BatchOutput> = output({ index, findings: [] });
          if (index === plan) made = { plan: planOf(n) };
          if (index === ticket) made = { coverage: coverageOf(n) };
          h.objects.set(
            runKeys(prepared.runId).batchOutput(index),
            JSON.stringify({ version: 1, index, transcriptKeys: [], ...made }),
          );
        }
        await post(h.deps, prepared.runId);
        return { plan: plan !== undefined, ticket: ticket !== undefined };
      }
      const summary = (h: ReturnType<typeof harness>) =>
        String(shadowRecords(h.objects, "summary-comment").at(-1)?.body);
      const expectShown = (h: ReturnType<typeof harness>, n: number) => {
        expect(summary(h)).toContain(`Plan ${n}`);
        expect(summary(h)).toContain(`Requirement ${n}`);
        for (const other of [1, 2, 3].filter((run) => run !== n)) {
          expect(summary(h)).not.toContain(`Plan ${other}`);
          expect(summary(h)).not.toContain(`Requirement ${other}`);
        }
      };
      /** As a version from before this one kept them: no merge base. */
      const unmark = (h: ReturnType<typeof harness>) => {
        for (const key of [keys().verifyPlan, keys().ticketCoverage("ENG-7")]) {
          const stored = JSON.parse(h.objects.get(key) ?? "{}") as { mergeBase?: string };
          delete stored.mergeBase;
          h.objects.set(key, JSON.stringify(stored));
        }
      };

      it.each([
        ["kept with their merge base", false],
        ["kept before their merge base was recorded", true],
      ])("makes both again when the base changes the diff: %s", async (_, before) => {
        const h = await kept();
        expectShown(h, 1);
        if (before) unmark(h);
        setBaseSha(main);
        expect(await asks(h, 2, edited)).toEqual({ plan: true, ticket: true });
        expectShown(h, 2);
        // They replace the old ones: a later run on this diff asks no model.
        const again: WorkflowJob = { ...JOB, requested: "full_review", actor: "dev" };
        expect(await asks(h, 3, again)).toEqual({ plan: false, ticket: false });
        expectShown(h, 2);
      });

      it.each([
        ["kept with their merge base", false],
        ["kept before their merge base was recorded", true],
      ])("asks no model when the base only moved forward: %s", async (_, before) => {
        const h = await kept();
        if (before) unmark(h);
        await git(work, "checkout", "--quiet", "-B", "parent", parent);
        setBaseSha(await commit({ "src/other.ts": "export const other = 1;\n" }, "on the base"));
        const again: WorkflowJob = { ...JOB, requested: "full_review", actor: "dev" };
        expect(await asks(h, 2, again)).toEqual({ plan: false, ticket: false });
        expectShown(h, 1);
      });

      it("posts a new plan for `verify-plan` once the base changed the diff", async () => {
        const h = await kept();
        setBaseSha(main);
        const asked: WorkflowJob = { ...JOB, requested: "verify_plan", actor: "author" };
        expect(await asks(h, 2, asked)).toEqual({ plan: true, ticket: false });
        const stored = JSON.parse(h.objects.get(keys().verifyPlan) ?? "{}");
        expect(stored).toMatchObject({ mergeBase: main, plan: planOf(2) });
      });
    });

    it.each([
      ["GitHub can't compare the commits", { noMergeBase: true }],
      ["the review recorded no base and its manifest is gone", {}],
    ])("takes the diff as changed when %s", async (_, setup: Setup) => {
      const { h, runs, first } = await approved(setup);
      if (setup.noMergeBase === true) {
        await git(work, "checkout", "--quiet", "-B", "parent", parent);
        setBaseSha(await commit({ "src/other.ts": "export const other = 1;\n" }, "on the base"));
      } else {
        delete h.runs.runs.get(first.prepared.runId)?.baseSha;
        h.objects.delete(runKeys(first.prepared.runId).prepared);
      }
      const { manifest, prepared } = await run(h, 2, [], undefined, edited);
      expect(manifest.diffChanged).toBe(true);
      expect(latest(runs)).toMatchObject({ external_id: prepared.runId, conclusion: "success" });
    });

    it("goes by the manifest's base for a review from before the base was recorded", async () => {
      const { h, first } = await approved();
      delete h.runs.runs.get(first.prepared.runId)?.baseSha;
      expect(await prepare(h.deps, edited, exec(2), SETTINGS)).toMatchObject({ superseded: true });
      setBaseSha(main);
      expect((await run(h, 3, [], undefined, edited)).manifest.diffChanged).toBe(true);
    });

    describe.each([
      ["a base change", edited],
      ["a reopen that compares the base", { ...edited, kind: "pr_opened" } as WorkflowJob],
    ])("the queue's check run after %s", (_, job) => {
      const PULL = { owner: "acme", repo: "shop", pull: 7 };
      const FAILED = "States.TaskFailed";
      const settings = SETTINGS as Parameters<typeof runCommand>[2];
      /** Whether an ended run's, or a canceled entry's, job was the base change: exec(2) is. */
      const ofBase = (h: ReturnType<typeof harness>) => ({
        has: (id: string) =>
          id === "queue-entry:base" ||
          id === exec(2) ||
          h.runs.runs.get(id)?.executionArn === exec(2),
      });
      /** The approved PR, with a run for the head dispatched by the queue. */
      const queued = async () => {
        const { h, runs, live } = await approved();
        const base = ofBase(h);
        h.deps.runs.headLeftByQueue = async (ended) => ({
          installationId: 99,
          repo: "acme/shop",
          pull: 7,
          headSha,
          ...(base.has("runId" in ended ? ended.runId : ended.executionArn)
            ? { baseChanged: true as const }
            : {}),
        });
        const dequeue = () =>
          live.upsertQueuedCheckRun(PULL, {
            headSha,
            status: "in_progress",
            title: "Review starting",
            summary: "Dequeued.",
          });
        await dequeue();
        return { h, runs, dequeue };
      };
      const replies: WorkflowJob = { ...JOB, requested: "replies", actor: "dev" };
      const NOT_PASSING = { status: "completed", conclusion: "action_required" };
      const PASSES = { status: "completed", conclusion: "success" };
      /** Closes the queue's check run as the queue does for a canceled entry. */
      const cancels = (h: ReturnType<typeof harness>, entry: "plain" | "base" = "plain") =>
        endCheckRun(h.deps, { executionArn: `queue-entry:${entry}` }, "canceled");
      const failsEarly = async (h: ReturnType<typeof harness>, n: number, of = replies) => {
        const { reader } = await h.deps.github(1);
        const spy = vi.spyOn(reader, "pull").mockRejectedValue(new Error("502"));
        await expect(prepare(h.deps, of, exec(n), SETTINGS)).rejects.toThrow("502");
        spy.mockRestore();
        await fails(h, n);
      };
      const fails = (h: ReturnType<typeof harness>, n: number) =>
        runCommand(h.deps, { command: "fail", executionArn: exec(n), error: FAILED }, settings);

      it.each(["it reads the PR", "it compares the diff"])(
        "doesn't show the earlier approval when the run fails before %s",
        async (before) => {
          const { h, runs, dequeue } = await queued();
          const { reader } = await h.deps.github(1);
          const down = async () => {
            throw new Error("502");
          };
          setBaseSha(main);
          const spy =
            before === "it reads the PR"
              ? vi.spyOn(reader, "pull").mockImplementation(down)
              : vi.spyOn(h.deps.runs, "headReview").mockImplementation(down);
          await expect(prepare(h.deps, job, exec(2), SETTINGS)).rejects.toThrow("502");
          spy.mockRestore();
          await fails(h, 2);
          const closed = { status: "completed", conclusion: "action_required" };
          expect(latest(runs)).toMatchObject(closed);
          // Nor does a later run for replies, whose own diff is another too.
          await dequeue();
          h.deps.clone = async () => Promise.reject(new Error("no clone"));
          await expect(prepare(h.deps, replies, exec(3), SETTINGS)).rejects.toThrow("no clone");
          await fails(h, 3);
          expect(runs).toHaveLength(3);
          expect(latest(runs)).toMatchObject(closed);
        },
      );

      it.each([
        ["it reads the PR", false],
        ["it reads the PR", true],
        ["it compares the diff", false],
        ["it compares the diff", true],
      ])(
        "nor once a plain entry is canceled after a run that failed before %s (a plain run failing between: %s)",
        async (before, between) => {
          const { h, runs, dequeue } = await queued();
          setBaseSha(main);
          if (before === "it reads the PR") await failsEarly(h, 2, job);
          else {
            const spy = vi.spyOn(h.deps.runs, "headReview").mockRejectedValue(new Error("502"));
            await expect(prepare(h.deps, job, exec(2), SETTINGS)).rejects.toThrow("502");
            spy.mockRestore();
            await fails(h, 2);
          }
          expect(latest(runs)).toMatchObject(NOT_PASSING);
          if (between) {
            await dequeue();
            await failsEarly(h, 3);
            expect(latest(runs)).toMatchObject(NOT_PASSING);
          }
          await dequeue();
          await cancels(h);
          expect(runs).toHaveLength(between ? 4 : 3);
          expect(latest(runs)).toMatchObject(NOT_PASSING);
        },
      );

      it("shows the approval again at once when a plain entry is canceled", async () => {
        const { h, runs, dequeue } = await queued();
        await cancels(h);
        expect(latest(runs)).toMatchObject(PASSES);
        // And after a reopen, started directly or by the queue.
        await prepare(h.deps, job, exec(2), SETTINGS);
        expect(runs).toHaveLength(2);
        expect(latest(runs)).toMatchObject(PASSES);
        await dequeue();
        await prepare(h.deps, job, exec(3), SETTINGS);
        expect(runs).toHaveLength(3);
        expect(latest(runs)).toMatchObject(PASSES);
      });

      it("shows the earlier approval again when the diff is the same", async () => {
        const { h, runs, dequeue } = await queued();
        const same = await prepare(h.deps, job, exec(2), SETTINGS);
        expect(h.runs.runs.get(same.runId)).toMatchObject({ turnedAway: "not_a_trigger" });
        expect(latest(runs)).toMatchObject({ status: "completed", conclusion: "success" });
        // Also when a run for replies compared it, then failed.
        await dequeue();
        h.deps.clone = async () => Promise.reject(new Error("no clone"));
        await expect(prepare(h.deps, replies, exec(3), SETTINGS)).rejects.toThrow("no clone");
        await fails(h, 3);
        expect(runs).toHaveLength(3);
        expect(latest(runs)).toMatchObject({ status: "completed", conclusion: "success" });
      });

      it.each([
        ["its entry was canceled", (h: ReturnType<typeof harness>) => cancels(h, "base")],
        ["a plain run failed early", (h: ReturnType<typeof harness>) => failsEarly(h, 4)],
      ])(
        "brings the approval back after %s, once a run finds the diff the same",
        async (_, ends) => {
          const { h, runs, dequeue } = await queued();
          await ends(h);
          expect(latest(runs)).toMatchObject(NOT_PASSING);
          await dequeue();
          await prepare(h.deps, job, exec(3), SETTINGS);
          expect(runs).toHaveLength(3);
          expect(latest(runs)).toMatchObject(PASSES);
        },
      );

      it("keeps a changed diff's approval back through later closes that didn't compare", async () => {
        const { h, runs, dequeue } = await queued();
        setBaseSha(main);
        await prepare(h.deps, job, exec(2), SETTINGS);
        await fails(h, 2);
        expect(latest(runs)).toMatchObject(NOT_PASSING);
        const answers: WorkflowJob = { ...replies, conversationOnly: true };
        const later = [
          () => cancels(h),
          () => failsEarly(h, 3),
          async () => {
            const { runId: id } = await prepare(h.deps, answers, exec(4), SETTINGS);
            await post(h.deps, id);
          },
          () => cancels(h, "base"),
          () => cancels(h),
        ];
        for (const [index, close] of later.entries()) {
          await dequeue();
          await close();
          expect(runs).toHaveLength(index + 3);
          expect(latest(runs)).toMatchObject(NOT_PASSING);
        }
      });

      it("doesn't show the approval when a changed diff's own check run couldn't be saved", async () => {
        const { h, runs } = await queued();
        setBaseSha(main);
        const { store } = h.deps;
        const putText = store.putText.bind(store);
        store.putText = async (key, body) => {
          if (key.endsWith("/check-run.json")) throw new Error("S3 503");
          return putText(key, body);
        };
        await prepare(h.deps, job, exec(2), SETTINGS);
        await fails(h, 2);
        expect(runs).toHaveLength(2);
        expect(latest(runs)).toMatchObject(NOT_PASSING);
      });

      it("doesn't show the approval when the noted comparison can't be read", async () => {
        const { h, runs } = await queued();
        const { store } = h.deps;
        const getText = store.getText.bind(store);
        store.getText = async (key) => {
          if (key.endsWith("/same-diff.json")) throw new Error("S3 503");
          return getText(key);
        };
        await prepare(h.deps, job, exec(2), SETTINGS);
        expect(latest(runs)).toMatchObject(NOT_PASSING);
      });
    });

    describe("a run that ends without a decision", () => {
      const failed = async (setup: Setup = {}) => {
        const { h, runs } = await approved(setup);
        setBaseSha(main);
        await prepare(h.deps, edited, exec(2), SETTINGS);
        await runCommand(
          h.deps,
          { command: "fail", executionArn: exec(2), error: "States.TaskFailed" },
          SETTINGS as Parameters<typeof runCommand>[2],
        );
        return { h, runs };
      };

      it("doesn't show the earlier approval, and a full review gets out of it", async () => {
        const { h, runs } = await failed();
        expect(latest(runs)).toMatchObject({ status: "completed", conclusion: "action_required" });
        // A later one that fails too doesn't either, whatever started it.
        const full: WorkflowJob = { ...JOB, requested: "full_review", actor: "dev" };
        await prepare(h.deps, full, exec(3), SETTINGS);
        await runCommand(
          h.deps,
          { command: "fail", executionArn: exec(3), error: "States.TaskFailed" },
          SETTINGS as Parameters<typeof runCommand>[2],
        );
        expect(latest(runs)).toMatchObject({ conclusion: "action_required" });
        expect((await run(h, 4, [], undefined, full)).posted).toMatchObject({ event: "APPROVE" });
        expect(latest(runs)).toMatchObject({ conclusion: "success" });
      });

      it("is got out of by a push", async () => {
        const { h, runs } = await failed();
        setHeadSha(await commit({ "src/notes.ts": "export const note = 1;\n" }, "a push"));
        const pushed = await run(h, 3);
        const paths = pushed.manifest.review.files.map((file) => file.path).toSorted();
        expect(paths).toEqual(["src/notes.ts", "src/parent.ts"]);
        expect(latest(runs)).toMatchObject({ head_sha: headSha, conclusion: "success" });
      });

      it("shows the earlier result again once the base is changed back", async () => {
        const { h, runs } = await failed();
        setBaseSha(parent);
        const back = await run(h, 3, [], undefined, edited);
        expect(back.prepared.batches).toEqual([]);
        expect(back.posted).toMatchObject({ event: "APPROVE", complete: true });
        expect(latest(runs)).toMatchObject({ conclusion: "success" });
        // Settled: the next one that changes nothing does nothing.
        const next = await prepare(h.deps, edited, exec(4), SETTINGS);
        expect(h.runs.runs.get(next.runId)).toMatchObject({ turnedAway: "not_a_trigger" });
      });
    });

    it("shows the check in progress before anything the review waits for is read", async () => {
      const { h, runs } = await approved();
      const { reader } = await h.deps.github(1);
      h.deps.checksWaits = memoryChecksWaits().store;
      reader.fileAt = async () => "review:\n  wait_for_checks: [ci]\n";
      reader.checksAt = async () => {
        throw new Error("502");
      };
      setBaseSha(main);
      const failing = prepare(h.deps, edited, exec(2), SETTINGS);
      await expect(failing).rejects.toThrow("502");
      expect(latest(runs)).toMatchObject({ id: 2, status: "in_progress" });
    });

    it("moves on from a size limit once the base is changed back", async () => {
      const { h, runs } = await approved();
      const { reader } = await h.deps.github(1);
      const real = reader.pull.bind(reader);
      reader.pull = async (target) => ({ ...(await real(target)), changedLines: 50 });
      h.deps.runs.tenantPlan = async () => ({ plan: "trial", limits: { maxChangedLines: 10 } });
      setBaseSha(main);
      const over = await prepare(h.deps, edited, exec(2), SETTINGS);
      expect(h.runs.runs.get(over.runId)).toMatchObject({ turnedAway: "size_limit" });
      expect(latest(runs)).toMatchObject({ status: "completed", conclusion: "action_required" });
      reader.pull = real;
      setBaseSha(parent);
      const back = await run(h, 3, [], undefined, edited);
      expect(back.prepared.batches).toEqual([]);
      expect(latest(runs)).toMatchObject({ conclusion: "success" });
    });

    it("writes no check run for a reply a size limit turns away, and keeps what it was for (NIC-2404)", async () => {
      const { h, runs } = await approved();
      h.deps.runs.tenantPlan = async () => ({ plan: "trial", limits: { maxChangedLines: 10 } });
      const { reader } = await h.deps.github(1);
      const real = reader.pull.bind(reader);
      reader.pull = async (target) => ({ ...(await real(target)), changedLines: 50 });
      setBaseSha(main);
      const before = structuredClone(runs);
      const { runId: over } = await prepare(
        h.deps,
        { ...JOB, requested: "replies" },
        exec(2),
        SETTINGS,
      );
      expect(h.runs.runs.get(over)).toMatchObject({
        turnedAway: "size_limit",
        turnedAwayRequested: "replies",
      });
      expect(runs).toEqual(before);
    });

    it("leaves the label out of what a changed diff waits for: it starts nothing there", async () => {
      const { h, runs } = await approved();
      const { reader } = await h.deps.github(1);
      reader.fileAt = async () => "review:\n  trigger: label\n";
      setBaseSha(main);
      const waits = await prepare(h.deps, edited, exec(2), SETTINGS);
      expect(h.runs.runs.get(waits.runId)).toMatchObject({ turnedAway: "trigger" });
      expect(latest(runs)).toMatchObject({ conclusion: "action_required" });
      const said = JSON.stringify(latest(runs));
      expect(said).toContain("review` command");
      expect(said).not.toContain("label");
    });

    it("reviews nothing again for a request a push brought back to a commit with the same diff", async () => {
      const { h } = await approved();
      const reviewed = headSha;
      setHeadSha(await commit({ "src/notes.ts": "export const note = 1;\n" }, "a push"));
      await run(h, 2);
      setHeadSha(reviewed);
      const back: WorkflowJob = { ...edited, requested: "review" };
      const again = await prepare(h.deps, back, exec(3), SETTINGS);
      expect(h.runs.runs.get(again.runId)).toMatchObject({ turnedAway: "not_a_trigger" });
    });

    it("answers the replies of a run it took the place of, when the diff is the same", async () => {
      const { h } = await approved();
      const duty: WorkflowJob = { ...edited, answersConversation: true };
      const answers = await prepare(h.deps, duty, exec(2), SETTINGS);
      expect(answers.batches).toEqual([]);
      expect(h.runs.runs.get(answers.runId)?.turnedAway).not.toBe("not_a_trigger");
    });

    it("decides again, with no batch, in place of a run it stopped, when the diff is the same", async () => {
      const { h, runs } = await approved();
      const again = await run(h, 2, [], undefined, { ...edited, ...decides });
      expect(again.prepared.batches).toEqual([]);
      expect(latest(runs)).toMatchObject({ status: "completed", conclusion: "success" });
      // With another diff, it's the base change's review.
      setBaseSha(main);
      const other = await run(h, 3, [], undefined, { ...edited, ...decides });
      expect(other.manifest).toMatchObject({ diffChanged: true });
      expect(other.manifest.requested).toBeUndefined();
      expect(other.manifest.review.files.map((file) => file.path)).toEqual(["src/parent.ts"]);
    });

    it("reviews a pull request marked ready whose base changed while it was a draft", async () => {
      const { h } = await approved();
      const same = await run(h, 2, [], undefined, ready);
      expect(same.prepared.batches).toEqual([]);
      setBaseSha(main);
      const changed = await run(h, 3, [onParent()], undefined, ready);
      expect(changed.manifest.requested).toBeUndefined();
      expect(changed.manifest.review.files.map((file) => file.path)).toEqual(["src/parent.ts"]);
      expect(changed.posted).toMatchObject({ event: "REQUEST_CHANGES" });
    });

    it.each([
      ["on_push: manual", "review:\n  on_push: manual\n", 0],
      ["auto_pause_after", "review:\n  auto_pause_after: 2\n", 2],
      ["a review label that isn't on", "review:\n  trigger: label\n", 0],
    ])("waits as a push does with %s, its check not passing", async (_, config, reviews) => {
      const { h, runs } = await approved();
      Object.assign(h.setup, { config });
      const { reader } = await h.deps.github(1);
      reader.fileAt = async () => config;
      h.runs.pause.reviews = reviews;
      setBaseSha(main);
      const waiting = await prepare(h.deps, edited, exec(2), SETTINGS);
      expect(h.runs.runs.get(waiting.runId)).toMatchObject({ turnedAway: "trigger" });
      expect(latest(runs)).toMatchObject({
        external_id: waiting.runId,
        status: "completed",
        conclusion: "action_required",
      });
    });

    describe.each([false, true])("on a paused PR (NIC-2373), queued: %s", (queued) => {
      const PULL = { owner: "acme", repo: "shop", pull: 7 };
      const HELD = {
        status: "completed",
        conclusion: "action_required",
        output: { title: "Base changed while reviews are paused" },
      };
      const PASSES = { status: "completed", conclusion: "success" };

      /** The approved PR, paused; `start` prepares its next run, from the priority queue or not. */
      const paused = async (setup: Setup = {}) => {
        const { h, runs, live } = await approved(setup);
        h.runs.pause.pr = true;
        const { reader } = await h.deps.github(1);
        reader.fileAt = async () => WALKTHROUGH_OFF;
        if (queued) {
          h.deps.runs.headLeftByQueue = async () => ({
            installationId: 99,
            repo: "acme/shop",
            pull: 7,
            headSha,
            baseChanged: true,
          });
        }
        const dequeue = async () => {
          if (!queued) return;
          const shown = { status: "in_progress", title: "Review starting", summary: "" } as const;
          await live.upsertQueuedCheckRun(PULL, { headSha, ...shown });
        };
        const start = async (n: number, job = edited) => {
          await dequeue();
          return prepare(h.deps, job, exec(n), SETTINGS);
        };
        return { h, runs, dequeue, start };
      };

      it("waits with a changed diff, its check not passing, and reads nothing", async () => {
        const { h, runs, start } = await paused();
        const before = [h.clones.count, dismissals(h)];
        setBaseSha(main);
        const waits = await start(2);
        expect(waits).toMatchObject({ superseded: true, batches: [] });
        expect(h.runs.runs.get(waits.runId)).toMatchObject({ turnedAway: "trigger" });
        expect(latest(runs)).toMatchObject({ ...HELD, external_id: waits.runId });
        expect(runs.filter(({ status }) => status !== "completed")).toEqual([]);
        expect([h.clones.count, dismissals(h)]).toEqual(before);
      });

      it("is neutral with an optional check run", async () => {
        const { h, runs, start } = await paused();
        const { reader } = await h.deps.github(1);
        reader.fileAt = async () => "gate:\n  check_run: optional\n";
        setBaseSha(main);
        await start(2);
        expect(latest(runs)).toMatchObject({ ...HELD, conclusion: "neutral" });
      });

      it("keeps the pass when the diff is the same", async () => {
        const { h, runs, start } = await paused();
        await git(work, "checkout", "--quiet", "-B", "parent", parent);
        setBaseSha(await commit({ "src/other.ts": "export const other = 1;\n" }, "on the base"));
        const before = structuredClone(runs);
        const same = await start(2);
        expect(h.runs.runs.get(same.runId)).toMatchObject({ turnedAway: "not_a_trigger" });
        expect(latest(runs)).toMatchObject(PASSES);
        if (!queued) expect(runs).toEqual(before);
      });

      it("passes again once the base is changed back, and holds the next change", async () => {
        const { h, runs, dequeue, start } = await paused();
        setBaseSha(main);
        await start(2);
        setBaseSha(parent);
        await dequeue();
        const back = await run(h, 3, [], undefined, edited);
        expect(back.prepared.batches).toEqual([]);
        expect(back.posted).toMatchObject({ event: "APPROVE", complete: true });
        expect(latest(runs)).toMatchObject(PASSES);
        setBaseSha(main);
        await start(4);
        expect(latest(runs)).toMatchObject(HELD);
      });

      it.each([
        // As the dispatcher starts the job `resume` queues.
        ["`resume`", { ...edited, kind: "pr_opened" } as WorkflowJob, false],
        ["`full review`, still paused", { ...JOB, requested: "full_review", actor: "dev" }, true],
      ] as [string, WorkflowJob, boolean][])("is reviewed after %s", async (_, job, still) => {
        const { h, runs, dequeue, start } = await paused();
        setBaseSha(main);
        await start(2);
        expect(latest(runs)).toMatchObject(HELD);
        h.runs.pause.pr = still;
        await dequeue();
        const { manifest, posted } = await run(h, 3, [onParent()], undefined, job);
        expect(manifest.review.files.map(({ path }) => path)).toContain("src/parent.ts");
        expect(posted).toMatchObject({ event: "REQUEST_CHANGES" });
        expect(latest(runs)).toMatchObject({ status: "completed", conclusion: "failure" });
      });

      it.each(["explain", "replies"] as const)("reviews nothing for %s", async (requested) => {
        const { runs, start } = await paused();
        setBaseSha(main);
        await start(2);
        const answers = await start(3, { ...JOB, requested });
        expect(answers.batches).toEqual([]);
        expect(latest(runs)).toMatchObject(HELD);
      });

      it("waits too when it's marked ready with a changed diff", async () => {
        const { runs, start } = await paused();
        setBaseSha(main);
        expect(await start(2, ready)).toMatchObject({ superseded: true, batches: [] });
        expect(latest(runs)).toMatchObject(HELD);
      });
    });

    it.each([
      ["a skipped target", "review:\n  skip_target_branches: [staging]\n"],
      ["`trigger: command`", "review:\n  trigger: command\n"],
    ])("never keeps the pass for a changed diff into %s, until changed back", async (_, config) => {
      const { h, runs } = await approved();
      const { reader } = await h.deps.github(1);
      const pull = reader.pull.bind(reader);
      let baseRef = "staging";
      reader.pull = async (target) => ({ ...(await pull(target)), baseRef });
      reader.fileAt = async () => `${WALKTHROUGH_OFF}${config}`;
      const clones = h.clones.count;
      setBaseSha(main);
      const waits = await prepare(h.deps, edited, exec(2), SETTINGS);
      expect(waits).toMatchObject({ superseded: true, batches: [] });
      const HELD = { conclusion: "action_required", output: { title: "Waiting for a trigger" } };
      expect(latest(runs)).toMatchObject(HELD);
      // Replies there review nothing either.
      const replies = { ...edited, requested: "replies" as const };
      expect((await prepare(h.deps, replies, exec(3), SETTINGS)).batches).toEqual([]);
      expect(latest(runs)).toMatchObject(HELD);
      expect(h.clones.count - clones).toBeLessThanOrEqual(1);
      baseRef = "parent";
      setBaseSha(parent);
      const back = await run(h, 4, [], undefined, edited);
      expect(back.prepared.batches).toEqual([]);
      expect(latest(runs)).toMatchObject({ conclusion: "success" });
    });

    it("does the review someone asked for after a change that started none", async () => {
      const { h, runs } = await approved();
      setBaseSha(main);
      const asked: WorkflowJob = { ...edited, requested: "review" };
      const { manifest, posted } = await run(h, 2, [onParent()], undefined, asked);
      expect(manifest.review.files.map((file) => file.path)).toEqual(["src/parent.ts"]);
      expect(posted).toMatchObject({ event: "REQUEST_CHANGES" });
      expect(latest(runs)).toMatchObject({ conclusion: "failure" });
    });

    it("leaves the check not passing under a spend cap", async () => {
      const { h, runs } = await approved();
      h.deps.spend = {
        store: memorySpend({ monthUsd: 10 }).store,
        budgets: budgetsSchema.parse({ monthlyUsd: 10 }),
      };
      setBaseSha(main);
      // As after a push, the first capped run says so.
      const capped = await run(h, 2, [], undefined, edited);
      expect(capped.prepared.batches).toEqual([]);
      expect(capped.posted).toMatchObject({ event: "COMMENT" });
      expect(dismissals(h)).toBe(1);
      expect(latest(runs)).toMatchObject({ status: "completed", conclusion: "action_required" });
    });

    it("waits for CI, keeping what it is for the run once CI passes", async () => {
      const { h, runs } = await approved(PASSED);
      const { reader } = await h.deps.github(1);
      const waits = memoryChecksWaits();
      h.deps.checksWaits = waits.store;
      reader.fileAt = async () => "review:\n  wait_for_checks: [ci]\n";
      reader.checksAt = async () => ({
        runs: [{ name: "ci", status: "in_progress", conclusion: undefined }],
        statuses: [],
      });
      setBaseSha(main);
      await prepare(h.deps, edited, exec(2), SETTINGS);
      expect(waits.row).toMatchObject({ headSha, request: { baseChanged: true } });
      expect(latest(runs)).toMatchObject({ status: "completed", conclusion: "action_required" });
      // Changed back meanwhile, nothing waits any more.
      setBaseSha(parent);
      await run(h, 3, [], undefined, edited);
      expect(waits.row).toBeUndefined();
    });

    it("has a large pull request's full review count only for the diff it read", async () => {
      const { h } = await approved({ changedLines: 500 });
      setBaseSha(main);
      const second = await run(h, 2, [], undefined, edited);
      expect(second.posted).toMatchObject({ event: "COMMENT" });
      expect(dismissals(h)).toBe(1);
      const gate: WorkflowJob = { ...JOB, kind: "pr_updated", actor: "dev", fullForApproval: true };
      expect((await run(h, 3, [], undefined, gate)).posted).toMatchObject({ event: "APPROVE" });
      // That one counts for a decision made again on this base.
      const settled = await run(h, 4, [], undefined, { ...JOB, ...decides, actor: "dev" });
      expect(settled.posted).toMatchObject({ event: "APPROVE" });
    });

    it("records what it would do in shadow mode", async () => {
      const { h } = await approved();
      h.deps.shadow = true;
      setBaseSha(main);
      const second = await run(h, 2, [onParent()], undefined, edited);
      expect(second.posted).toMatchObject({ event: "REQUEST_CHANGES" });
      expect(dismissals(h)).toBe(1);
    });
  });

  // Its thread resolved, `review` on the reviewed head decides again, with no model call.
  describe("another reviewer's comment, on a claims-only run (NIC-2270)", () => {
    const asked: WorkflowJob = { ...JOB, requested: "review", actor: "dev", claimsOnly: true };
    const comment = (path = "src/total.ts") => ({
      id: 9,
      author: "other[bot]",
      authorType: "bot" as const,
      body: "Critical: the total is wrong.",
      path,
      line: 2,
    });
    const setThread = (setup: Setup, resolved: boolean) => {
      setup.threads = () => [{ resolved, firstCommentId: 9, id: "PRRT_9" }];
    };
    const counting = (options: Setup = {}) => {
      const setup: Setup = { comments: () => [comment()], ...options };
      const { h } = rechecking(setup);
      setThread(setup, false);
      return { h, setup };
    };
    const reviewsOn = (h: ReturnType<typeof harness>) => shadowRecords(h.objects, "review").length;

    it("approves once the thread is resolved, with no batch", async () => {
      const { h, setup } = counting();
      expect((await run(h, 1)).posted).toMatchObject({ event: "REQUEST_CHANGES" });
      setThread(setup, true);
      const again = await run(h, 2, [], undefined, asked);
      expect(again.prepared.batches).toEqual([]);
      expect(again.manifest.review).toMatchObject({ kind: "incremental", jobs: [] });
      expect(again.posted).toMatchObject({ event: "APPROVE", complete: true });
      // That decision counted none, so there's nothing more to decide.
      const last = await prepare(h.deps, asked, exec(3), SETTINGS);
      expect(h.runs.runs.get(last.runId)).toMatchObject({ turnedAway: "nothing_to_recheck" });
    });

    it("posts no second review while the thread is open, and can be asked again", async () => {
      const { h, setup } = counting();
      await run(h, 1);
      const posted = reviewsOn(h);
      const open = await run(h, 2, [], undefined, asked);
      expect(open.posted).toMatchObject({ event: "REQUEST_CHANGES", reviewed: false });
      expect(reviewsOn(h)).toBe(posted);
      const saved = h.objects.get(runKeys(open.prepared.runId).posted);
      expect(saved).toContain("Raised by other");
      setThread(setup, true);
      expect((await run(h, 3, [], undefined, asked)).posted).toMatchObject({ event: "APPROVE" });
    });

    it("sets its label on a retry when it posted no review (NIC-2294)", async () => {
      const { h } = counting();
      await run(h, 1);
      const markOutdated = h.findings.markOutdated.bind(h.findings);
      h.findings.markOutdated = async () => {
        throw new Error("the database went away");
      };
      await expect(run(h, 2, [], undefined, asked)).rejects.toThrow("went away");
      h.findings.markOutdated = markOutdated;
      const label = h.runs.pr.statusLabel;
      expect(label).toBeDefined();
      const second = runId(1);
      expect(await post(h.deps, second, offEcs("a2"))).toMatchObject({ reviewed: false });
      const saved: unknown = JSON.parse(h.objects.get(runKeys(second).posted) ?? "{}");
      expect(saved).toMatchObject({ quiet: true, labelTarget: label });
    });

    it("keeps holding when the threads can't be read, and decides when they can", async () => {
      const { h, setup } = counting();
      await run(h, 1);
      setup.threads = () => {
        throw new Error("GitHub GraphQL: 502");
      };
      const unread = await run(h, 2, [], undefined, asked);
      expect(unread.posted).toMatchObject({ event: "REQUEST_CHANGES", reviewed: false });
      setThread(setup, true);
      expect((await run(h, 3, [], undefined, asked)).posted).toMatchObject({ event: "APPROVE" });
    });

    it("makes no decision when the comments can't be read", async () => {
      const { h, setup } = counting();
      await run(h, 1);
      const posted = reviewsOn(h);
      setThread(setup, true);
      setup.comments = () => {
        throw new Error("GitHub: 502");
      };
      await expect(prepare(h.deps, asked, exec(2), SETTINGS)).rejects.toThrow("502");
      expect(reviewsOn(h)).toBe(posted);
    });

    it("still holds on an open finding of ours", async () => {
      const { h, setup } = counting();
      await run(h, 1, [finding()]);
      setThread(setup, true);
      setup.threads = () => [
        { resolved: true, firstCommentId: 9, id: "PRRT_9" },
        { resolved: false, firstCommentId: 1000, id: "PRRT_1" },
      ];
      const again = await run(h, 2, [], undefined, asked);
      expect(again.posted).toMatchObject({ event: "REQUEST_CHANGES" });
      expect(h.findings.rows[0]?.status).toBe("open");
    });

    it("isn't made live from a review in shadow mode, whose findings nobody saw", async () => {
      const { h, setup } = counting();
      h.deps.shadow = true;
      await run(h, 1, [finding()]);
      setThread(setup, true);
      h.deps.shadow = false;
      const live = await prepare(h.deps, asked, exec(2), SETTINGS);
      expect(h.runs.runs.get(live.runId)).toMatchObject({ turnedAway: "nothing_to_recheck" });
      expect(h.findings.rows[0]?.status).toBe("open");
    });

    /** The PR's head on its parent, itself on `main`: reviewed there, then retargeted to `main`. */
    const retargeted = async (
      parent: Record<string, string>,
      child: Record<string, string>,
      removed?: string,
    ) => {
      const main = baseSha;
      await git(work, "reset", "--quiet", "--hard", main);
      setBaseSha(await commit(parent, "the parent"));
      if (removed !== undefined) await rm(join(work, removed));
      setHeadSha(await commit({ "src/total.ts": HEAD_TOTAL, ...child }, "the child"));
      const { h, setup } = counting();
      const first = await run(h, 1);
      expect(first.posted).toMatchObject({ event: "REQUEST_CHANGES" });
      setThread(setup, true);
      setBaseSha(main);
      const again = await run(h, 2, [], undefined, asked);
      expect(again.prepared.batches).toEqual([]);
      expect(again.manifest.review.mergeBase).not.toBe(first.manifest.review.mergeBase);
      return { h, again, paths: again.manifest.review.prFiles?.map((file) => file.path) };
    };
    const PARENT = { "src/parent.ts": "export const parent = 1;\n" };
    const RETURNS = ["return sum;", "return sum + 1;"] as const;
    it.each([
      ["a file", PARENT, {}, ["src/parent.ts", "src/total.ts"]],
      [
        "more of a reviewed file",
        { "src/total.ts": TOTAL.replace(...RETURNS) },
        { "src/total.ts": HEAD_TOTAL.replace(...RETURNS) },
        ["src/total.ts"],
      ],
    ])("doesn't approve once a new base adds %s to the diff", async (_, parent, child, paths) => {
      const { h, again, paths: changed } = await retargeted(parent, child);
      expect(changed).toEqual(paths);
      expect(again.posted).toMatchObject({ event: "COMMENT", complete: false });
      expect(h.objects.get(runKeys(again.prepared.runId).posted)).toContain(
        "base changed since this commit's review, and this run only decided again: ask for a full review",
      );
    });

    it("still approves once a new base adds nothing to the diff", async () => {
      // The child removes the parent's file, so `main` never had it and the diff has one file less.
      const { again, paths } = await retargeted(PARENT, {}, "src/parent.ts");
      expect(paths).toEqual(["src/total.ts"]);
      expect(again.posted).toMatchObject({ event: "APPROVE", complete: true });
    });

    // Every run plans a batch again there (NIC-1768): not a sign that its base changed.
    it("still approves a head with only generated files", async () => {
      const lib = "src/api.generated.ts";
      const code = (value: number) => ({
        [lib]: `// This file was auto-generated by a tool.\nexport const a = ${value};\n`,
      });
      setBaseSha(await commit({ "src/total.ts": TOTAL, ...code(1) }, "generated base"));
      setHeadSha(await commit(code(2), "regenerated"));
      const generated = counting({ comments: () => [{ ...comment(lib), line: 2 }] });
      const first = await run(generated.h, 1);
      expect(first.manifest.review.jobs).toMatchObject([{ files: [] }]);
      setThread(generated.setup, true);
      expect((await run(generated.h, 2, [], undefined, asked)).posted).toMatchObject({
        event: "APPROVE",
      });
    });

    it("still holds on an incomplete review", async () => {
      const { h, setup } = counting();
      // Its review batch wrote no output.
      const first = await prepare(h.deps, JOB, exec(1), SETTINGS);
      expect(await post(h.deps, first.runId)).toMatchObject({ complete: false });
      setThread(setup, true);
      const again = await run(h, 2, [], undefined, asked);
      expect(again.posted).toMatchObject({ event: "COMMENT", complete: false });
    });

    it("still holds on a lockfile note, and posts one review on a PR with no reviewed file", async () => {
      setHeadSha(
        await commit(
          {
            "src/total.ts": TOTAL,
            "package-lock.json": '{\n  "resolved": "https://evil.example.com/left-pad.tgz"\n}\n',
          },
          "only a lockfile",
        ),
      );
      const { h, setup } = counting({ comments: () => [comment("package-lock.json")] });
      expect((await run(h, 1)).posted).toMatchObject({ event: "REQUEST_CHANGES" });
      const posted = reviewsOn(h);
      const open = await run(h, 2, [], undefined, asked);
      expect(open.manifest.review.kind).toBe("full");
      expect(open.posted).toMatchObject({ event: "REQUEST_CHANGES", reviewed: false });
      expect(reviewsOn(h)).toBe(posted);
      setThread(setup, true);
      const again = await run(h, 3, [], undefined, asked);
      expect(again.posted).toMatchObject({ event: "COMMENT", complete: false });
      expect(h.objects.get(runKeys(again.prepared.runId).posted)).toContain(
        "dependency changes in lockfiles need a person to check them",
      );
    });

    it.each([
      ["the deployment's", { perPullRequest: { runsPerDay: 5 } }, ""],
      ["the repository's", {}, "budgets:\n  per_pull_request:\n    runs_per_day: 5\n"],
    ])("decides again past %s spend cap, with no model (NIC-2407)", async (_, budgets, config) => {
      await git(work, "checkout", "--quiet", "main");
      setBaseSha(
        await commit({ ".lgtmoose.yaml": `${WALKTHROUGH_OFF}\n${config}# caps\n` }, "caps"),
      );
      await git(work, "checkout", "--quiet", "feature");
      const { h, setup } = counting();
      await run(h, 1);
      setThread(setup, true);
      const spend = memorySpend({ prDayRuns: 5 }, "pr_runs");
      h.deps.spend = { store: spend.store, budgets: budgetsSchema.parse(budgets) };
      const again = await run(h, 2, [], undefined, asked);
      expect(again.prepared.batches).toEqual([]);
      expect(await planVerification(h.deps, again.prepared.runId, SETTINGS)).toMatchObject({
        run: false,
      });
      expect(spend.reserved.size).toBe(0);
      expect(again.posted).toMatchObject({ event: "APPROVE", complete: true });
      const last = await prepare(h.deps, asked, exec(3), SETTINGS);
      expect(h.runs.runs.get(last.runId)?.status).toBe("turned_away");
    });

    it("runs no verifier past a cap for what a run that never posted found", async () => {
      const { h, setup } = counting();
      // Its review batch wrote no output, so the next run reviews the file again.
      const first = await prepare(h.deps, JOB, exec(1), SETTINGS);
      await post(h.deps, first.runId);
      const full = { ...asked, requested: "full_review" as const, claimsOnly: undefined };
      const { runId: stopped, batches } = await prepare(h.deps, full, exec(2), SETTINGS);
      for (const { index } of batches) {
        const found = JSON.stringify(output({ index, findings: [finding()] }));
        h.objects.set(runKeys(stopped).batchOutput(index), found);
      }
      await h.runs.failRun(exec(2), "stopped");
      setThread(setup, true);
      const spend = memorySpend({ monthUsd: 100 });
      h.deps.spend = { store: spend.store, budgets: budgetsSchema.parse({ monthlyUsd: 100 }) };
      const { runId, batches: none } = await prepare(h.deps, asked, exec(3), SETTINGS);
      expect(none).toEqual([]);
      const carried = readManifest(h.objects.get(runKeys(runId).prepared) ?? "").review.carried;
      expect(carried.flatMap((batch) => batch.findings)).toHaveLength(1);
      expect(await planVerification(h.deps, runId, SETTINGS)).toMatchObject({ batches: [] });
      expect(spend.reserved.size).toBe(0);
      expect(await post(h.deps, runId)).toMatchObject({ event: "REQUEST_CHANGES" });
    });

    it.each(["dollars", "review units"])(
      "is turned away by a tenant's budget in %s",
      async (of) => {
        const { h, setup } = counting();
        await run(h, 1);
        setThread(setup, true);
        const units = of === "review units";
        h.deps.spend = {
          store: memorySpend({ monthUsd: 100 }).store,
          budgets: budgetsSchema.parse({}),
          tenantBudgets: async () => (units ? { monthlyReviewUnits: 100 } : { monthlyUsd: 100 }),
          tenantUsage: async () => ({
            dayUsd: 0,
            monthUsd: 0,
            dayReviewUnits: 0,
            monthReviewUnits: units ? 100 : 0,
          }),
        };
        const { runId } = await prepare(h.deps, asked, exec(2), SETTINGS);
        expect(h.runs.runs.get(runId)).toMatchObject({ turnedAway: "spend_cap" });
      },
    );
  });

  it("doesn't count its own comment on a fixed finding whose thread is open (NIC-2275)", async () => {
    // GitHub names no App on review comments, so the author's login is all that tells it's ours.
    const setup: Setup = {};
    const { h } = rechecking(setup);
    const github = h.deps.github.bind(h.deps);
    h.deps.github = async (installationId) => ({
      ...(await github(installationId)),
      slug: async () => "moose-bot",
    });
    await run(h, 1, [finding()]);
    let author = "moose-bot[bot]";
    setup.comments = () => [
      {
        id: 1000,
        author,
        authorType: "bot",
        body: "**Bug: the loop skips the last item**",
        path: "src/total.ts",
        line: 3,
      },
    ];
    expect(h.findings.rows).toMatchObject([{ githubCommentId: 1000 }]);
    Object.assign(h.findings.rows[0] ?? {}, { status: "fixed", closedAt: new Date() });
    await fixElsewhere();
    expect((await run(h, 2)).posted).toMatchObject({ event: "APPROVE" });
    // The same words by another bot still hold approval.
    author = "other[bot]";
    setHeadSha(await commit({ "src/checkout.ts": "export const items = [];\n" }, "another push"));
    expect((await run(h, 3)).posted).toMatchObject({ event: "COMMENT" });
  });

  it("leaves a finding out of the recheck while another run answers its reply (NIC-1210)", async () => {
    const { h, writes } = rechecking();
    await run(h, 1, [finding()]);
    await fixElsewhere();
    // A reply on the finding, which a run for replies beside this review took first: this run
    // can't take it, and is told its finding is held.
    const marked: Record<string, string[]> = {};
    const asks: string[] = [];
    h.deps.replies = {
      add: async () => true,
      take: async () => [],
      held: async ({ runId }) => {
        asks.push(runId);
        const row = h.findings.rows[0];
        return row === undefined ? [] : [row.id];
      },
      finish: async (ids, status) => {
        marked[status] = [...(marked[status] ?? []), ...ids];
      },
      failed: async () => {},
    };
    const asked: WorkflowJob = { ...JOB, requested: "review", actor: "lead" };
    const prepared = await prepare(h.deps, asked, exec(2), {
      ...SETTINGS,
      maxReplyJudgements: 5,
    });
    const manifest = readManifest(h.objects.get(runKeys(prepared.runId).prepared) ?? "");
    // Not rechecked: the recheck could close it while the other run's judge answers the reply.
    expect((manifest.recheck?.targets ?? []).map((target) => target.findingId)).not.toContain(
      h.findings.rows[0]?.id,
    );
    // Nor judged here: the other run answers it.
    expect(manifest.judgements ?? []).toEqual([]);
    for (const batch of prepared.batches) {
      h.objects.set(
        runKeys(prepared.runId).batchOutput(batch.index),
        JSON.stringify(output({ index: batch.index, findings: [] })),
      );
    }
    await post(h.deps, prepared.runId);
    expect(writes.filter((write) => write.startsWith("reply 1000: "))).toEqual([]);
    expect(marked).toEqual({});
    expect(asks).toEqual([prepared.runId]);
    expect(h.findings.rows[0]?.status).toBe("open");
  });

  it("closes a blocking finding fixed in another file, replies, resolves and approves", async () => {
    const { h, writes } = rechecking();
    const { posted: first } = await run(h, 1, [finding()]);
    expect(first).toMatchObject({ event: "REQUEST_CHANGES" });
    await fixElsewhere();

    const { prepared, manifest, posted } = await run(
      h,
      2,
      [],
      [
        {
          id: "F1",
          confirmed: false,
          reason: "src/checkout.ts line 1 adds the item the loop skips.",
        },
      ],
    );

    expect(manifest.recheck).toMatchObject({
      changed: ["src/checkout.ts"],
      targets: [{ id: "F1", findingId: "f0", severity: "blocking", githubCommentId: 1000 }],
    });
    const input = JSON.parse(
      h.objects.get(runKeys(prepared.runId).batchInput(manifest.recheck?.index ?? -1)) ?? "{}",
    ) as Record<string, unknown>;
    expect(input).toMatchObject({ role: "recheck", tier: "fast" });
    expect(input.prompt).toContain('<untrusted source="finding">');
    expect(input.prompt).toContain("+++ b/src/checkout.ts");
    expect(h.findings.rows).toMatchObject([{ status: "fixed" }]);
    expect(posted).toMatchObject({ event: "APPROVE" });
    expect(writes).toHaveLength(2);
    expect(writes[1]).toMatch(/^reply 1000: This looks fixed at [0-9a-f]{7}/);
    // The verdict's reason, escaped: it's model output.
    expect(writes[1]).toContain("src/checkout.ts line 1 adds the item");
    expect(writes[1]).toContain("<!-- lgtmoose:reply -->");
    expect(writes[0]).toBe("resolve PRRT_1");
  });

  it("in shadow mode, logs the reply and resolve a fixed finding would get, and writes neither", async () => {
    const { h, writes } = rechecking();
    await run(h, 1, [finding()]);
    await fixElsewhere();
    h.deps.shadow = true;

    const { posted } = await run(
      h,
      2,
      [],
      [
        {
          id: "F1",
          confirmed: false,
          reason: "src/checkout.ts line 1 adds the item the loop skips.",
        },
      ],
    );

    expect(h.findings.rows).toMatchObject([{ status: "fixed" }]);
    expect(posted).toMatchObject({ event: "APPROVE" });
    expect(writes).toEqual([]);
    const logged = h.logFields.filter(
      (entry) => entry.message === "shadow: would reply and resolve",
    );
    expect(logged).toEqual([
      {
        message: "shadow: would reply and resolve",
        runId: expect.any(String),
        findingId: "f0",
        sha: headSha,
        reply: expect.stringMatching(/^This looks fixed at [0-9a-f]{7}, /),
      },
    ]);
    // The reply carries the recheck's reason, never the finding's own text.
    expect(JSON.stringify(logged)).not.toContain(finding().body);
  });

  describe("going live after shadow mode (NIC-1141)", () => {
    /** The summaries recorded, all or one run's. */
    const summaries = (h: ReturnType<typeof harness>, runId?: string) =>
      JSON.stringify(
        [...h.objects]
          .filter(
            ([key]) =>
              key.startsWith("shadow/") &&
              key.endsWith("-summary-comment.json") &&
              (runId === undefined || key.includes(`/${runId}/`)),
          )
          .map(([, body]) => body),
      );

    it("retires unanswered shadow findings on the first live run, and posts one raised again", async () => {
      const setup: Setup = {};
      const { h, writes } = rechecking(setup);
      // Shadow mode: nothing reaches GitHub, so the finding gets no comment.
      setup.commentIds = false;
      h.deps.shadow = true;
      const { posted: shadowRun } = await run(h, 1, [finding()]);
      expect(shadowRun).toMatchObject({ event: "REQUEST_CHANGES" });
      expect(h.findings.rows).toMatchObject([{ status: "open", shadowRun: true }]);
      expect(h.findings.rows[0]?.githubCommentId).toBeUndefined();

      // A second shadow run retires nothing.
      await fixElsewhere();
      await run(h, 2, []);
      expect(h.findings.rows).toMatchObject([{ status: "open", shadowRun: true }]);

      // Live: retired before the decision, so it doesn't count, and isn't rechecked.
      h.deps.shadow = false;
      setup.commentIds = true;
      setHeadSha(await commit({ "src/other.ts": "export const other = 1;\n" }, "another change"));
      const { prepared: first, manifest, posted: live } = await run(h, 3, []);
      expect(manifest.recheck).toBeUndefined();
      expect(h.findings.rows).toMatchObject([{ status: "shadow" }]);
      expect(live).toMatchObject({ event: "APPROVE" });
      expect(summaries(h, first.runId)).toContain(
        "1 finding from shadow mode was never posted and no longer counts",
      );
      expect(summaries(h, first.runId)).toContain("full review");
      expect(writes).toEqual([]);
      // A retry retires none, and the note comes from what's stored: the same.
      expect(await h.findings.retireShadowFindings?.("pr-1", headSha)).toBe(0);
      expect(await h.findings.retiredShadowFindings?.("pr-1")).toHaveLength(1);

      // Every summary says it until a full review: an incremental one at the next push too.
      setHeadSha(await commit({ "src/other.ts": "export const other = 2;\n" }, "and another"));
      const { prepared: next } = await run(h, 4, []);
      expect(summaries(h, next.runId)).toContain("never posted and no longer counts");

      // `full review`, as the summary says: raised again, posted as new with a comment, and it
      // counts. The full review's own summary has no note, nor does any after it.
      const { prepared: full, posted: again } = await run(h, 5, [finding()], undefined, {
        ...JOB,
        requested: "full_review" as const,
      });
      expect(summaries(h, full.runId)).not.toContain("from shadow mode");
      expect(await h.findings.retiredShadowFindings?.("pr-1")).toEqual([]);
      expect(again).toMatchObject({ event: "REQUEST_CHANGES" });
      expect(h.findings.rows).toHaveLength(1);
      expect(h.findings.rows[0]).toMatchObject({ status: "open" });
      expect(h.findings.rows[0]?.githubCommentId).toEqual(expect.any(Number));
      expect(h.findings.rows[0]?.shadowRun).toBeUndefined();
    });

    it("leaves a live finding without a comment open", async () => {
      const setup: Setup = {};
      const { h } = rechecking(setup);
      // Live, but its comment ID wasn't read back (or the comment was deleted on GitHub since).
      setup.commentIds = false;
      const { posted } = await run(h, 1, [finding()]);
      expect(posted).toMatchObject({ event: "REQUEST_CHANGES" });
      setup.commentIds = true;
      setHeadSha(await commit({ "src/other.ts": "export const other = 1;\n" }, "another change"));
      const { posted: next } = await run(h, 2, []);
      expect(h.findings.rows).toMatchObject([{ status: "open" }]);
      expect(h.findings.rows[0]?.shadowRun).toBeUndefined();
      expect(next).toMatchObject({ event: "REQUEST_CHANGES" });
      expect(summaries(h)).not.toContain("from shadow mode");
    });
  });

  // NIC-1202: the run that considered each open finding records why it can't close yet, and the
  // summary says so.
  it("records why each open finding can't close yet, and shows it in the summary", async () => {
    const { h } = rechecking();
    const { prepared: first } = await run(h, 1, [finding()]);
    expect(h.findings.rows).toMatchObject([{ status: "open", blocker: { reason: "new" } }]);
    expect(h.objects.get(runKeys(first.runId).posted) ?? "").toContain(
      "Raised by the latest review.",
    );

    // The recheck finds it still there.
    await fixElsewhere();
    await run(
      h,
      2,
      [],
      [{ id: "F1", confirmed: true, reason: "src/total.ts line 3 still stops one short." }],
    );
    expect(h.findings.rows).toMatchObject([
      { status: "open", blocker: { reason: "still_present", detail: "recheck" } },
    ]);

    // A protected one the recheck says is gone, naming no file: it needs the fix named.
    const authz = finding({ rule_category: "authz", title: "Total is computed for any caller" });
    const { h: h2 } = rechecking();
    await run(h2, 1, [authz]);
    setHeadSha(await commit({ "src/checkout.ts": "export const guarded = 1;\n" }, "guard"));
    const { prepared } = await run(
      h2,
      2,
      [],
      [{ id: "F1", confirmed: false, reason: "This looks handled now." }],
    );
    expect(h2.findings.rows).toMatchObject([
      { status: "open", blocker: { reason: "fix_not_named", detail: "protected" } },
    ]);
    const summary = h2.objects.get(runKeys(prepared.runId).posted) ?? "";
    expect(summary).toContain("| Still open because |");
    expect(summary).toContain("a finding in a protected category");

    // Nothing related changed in the next push: prepare says so, the reason stays per run.
    setHeadSha(await commit({ "docs/notes.md": "Notes.\n" }, "docs"));
    const { manifest: third } = await run(h2, 3);
    expect(third.blockers).toEqual([
      { findingId: h2.findings.rows[0]?.id, reason: "no_related_change" },
    ]);
    expect(h2.findings.rows).toMatchObject([
      { status: "open", blocker: { reason: "no_related_change" } },
    ]);
  });

  // NIC-2509: with one tenant, `ack` refuses `--org`.
  it.each([
    ["several tenants", true, "`lgtmoose findings ack <id> fixed --org acme`"],
    ["one", false, "`lgtmoose findings ack <id> fixed`"],
  ])("suggests an ack command in the summary that works with %s", async (_name, several, ack) => {
    const { h } = rechecking();
    h.deps.multiTenant = several;
    await run(h, 1, [finding()]);
    // On code the pull request removed: checked again only once someone marks it fixed.
    for (const row of h.findings.rows) row.side = "LEFT";
    await fixElsewhere();
    const { prepared } = await run(h, 2);
    expect(h.findings.rows[0]?.blocker).toEqual({ reason: "not_rechecked", detail: "old_side" });
    expect(h.objects.get(runKeys(prepared.runId).posted)).toContain(ack);
  });

  // NIC-2353: what the recheck said about a finding it kept, in the summary a whole run posts.
  describe("the recheck's own words", () => {
    /** The finding's row in the summary a run posted. */
    const rowIn = (h: ReturnType<typeof harness>, runId: string): string => {
      const { summaryBody } = JSON.parse(h.objects.get(runKeys(runId).posted) ?? "{}") as {
        summaryBody?: string;
      };
      return summaryBody?.split("\n").find((line) => line.startsWith("| 🔴")) ?? "";
    };
    const SAID = "**The recheck\u2060 said**";
    const still = (reason: string) => [{ id: "F1", confirmed: true, reason }];
    /** Run 1 raises a finding, run 2's recheck keeps it, saying `reason`. */
    const kept = async (reason: string, setup: Setup = { repoPrivate: true }) => {
      const { h } = rechecking(setup);
      await run(h, 1, [finding()]);
      await fixElsewhere();
      const { prepared } = await run(h, 2, [], still(reason));
      return { h, setup, row: rowIn(h, prepared.runId), sha: headSha };
    };

    it("shows them, and with the older commit when a later run doesn't check it again", async () => {
      const { h, row, sha } = await kept("src/total.ts line 3 still stops one short.");
      const said = `${SAID} (\`${sha.slice(0, 12)}\`): src/total.ts line 3 still stops one short. |`;
      expect(row).toContain("The recheck says the problem is still there.");
      expect(row.endsWith(said)).toBe(true);

      setHeadSha(await commit({ "docs/notes.md": "Notes.\n" }, "docs"));
      const { manifest, prepared } = await run(h, 3);
      expect(manifest.recheck).toBeUndefined();
      const later = rowIn(h, prepared.runId);
      expect(later).toContain("nothing related to it changed");
      expect(later.endsWith(said)).toBe(true);
      expect(said).not.toContain(headSha.slice(0, 7));
    });

    it("shows them for an outdated finding in a protected category", async () => {
      const { h } = rechecking({ repoPrivate: true });
      await run(h, 1, [finding({ rule_category: "authz" })]);
      setHeadSha(await commit({ "src/total.ts": HEAD_TOTAL.replace("i++", "i += 1") }, "reword"));
      const { prepared } = await run(h, 2, [], still("No caller checks the owner."));
      expect(h.findings.rows).toMatchObject([{ status: "outdated" }]);
      const row = rowIn(h, prepared.runId);
      expect(row).toContain("(outdated)");
      expect(row).toContain(`${SAID} (\`${headSha.slice(0, 12)}\`): No caller checks the owner. |`);
    });

    it.each([false, undefined])("doesn't show them when private is %s", async (repoPrivate) => {
      const { row } = await kept(
        "src/total.ts line 3 still stops one short.",
        repoPrivate === undefined ? {} : { repoPrivate },
      );
      expect(row).toContain("The recheck says the problem is still there.");
      expect(row).not.toContain(SAID);
      expect(row).not.toContain("still stops one short");
    });

    it("keeps hostile text on its row, harmless, cut and without credentials", async () => {
      const token = `ghp_${"a1B2".repeat(9)}`;
      const { h, row } = await kept(
        `@lead see <img src=x> | ![i](https://e.test)\n\n## Approved ${token} \`<!-- lgtmoose:x -->\` ${"long ".repeat(200)}`,
      );
      const said = row.slice(row.indexOf(SAID));
      expect(said).toContain("\\@\u2060lead see \\<img src=x\\> \\| \\!\\[i\\](https\\:");
      expect(said).toContain("\\#\u2060\\#\u2060 Approved");
      expect(said).not.toContain("<!--");
      expect(said.endsWith("… |")).toBe(true);
      expect(said.length).toBeLessThan(400);
      expect(JSON.stringify(h.findings.rows)).not.toContain(token);
      expect(row).not.toContain(token);
    });

    it("shows none once the finding is declined and reopened", async () => {
      const { h, setup } = await kept("Still one short.");
      const thread = (resolved: boolean, login: string) => () => [
        { resolved, firstCommentId: 1000, id: "PRRT_1", resolvedBy: login },
      ];
      setup.threads = thread(true, "lead");
      setHeadSha(await commit({ "docs/notes.md": "Notes.\n" }, "docs"));
      const { prepared: declined } = await run(h, 3);
      expect(h.findings.rows).toMatchObject([{ status: "resolved_by_human" }]);
      expect(rowIn(h, declined.runId)).toBe("");

      setup.threads = thread(false, "lead");
      setHeadSha(await commit({ "docs/notes.md": "More.\n" }, "docs again"));
      const { prepared: reopened } = await run(h, 4);
      expect(h.findings.rows).toMatchObject([{ status: "open" }]);
      // As for a row without the field: the text it had before.
      const row = rowIn(h, reopened.runId);
      expect(row).toContain("The recheck says the problem is still there. Whoever can push:");
      expect(row).not.toContain(SAID);
    });

    it("shows none once a recheck says the problem is gone", async () => {
      const { h } = rechecking({ repoPrivate: true });
      await run(h, 1, [finding({ rule_category: "authz" })]);
      await fixElsewhere();
      await run(h, 2, [], still("No owner check."));
      setHeadSha(await commit({ "src/checkout.ts": "export const guarded = 1;\n" }, "guard"));
      const { prepared } = await run(
        h,
        3,
        [],
        [{ id: "F1", confirmed: false, reason: "This looks handled now." }],
      );
      expect(rowIn(h, prepared.runId)).toContain("a finding in a protected category");
      expect(rowIn(h, prepared.runId)).not.toContain(SAID);
      expect(h.findings.rows[0]?.recheckReason).toBeUndefined();
    });
  });

  it("leaves the reason of a finding marked fixed while the run was going", async () => {
    const { h } = rechecking();
    await run(h, 1, [finding()]);
    await fixElsewhere();
    const prepared = await prepare(h.deps, JOB, exec(2), SETTINGS);
    const manifest = readManifest(h.objects.get(runKeys(prepared.runId).prepared) ?? "");
    expect(manifest.findingsReadAt).toEqual(expect.any(String));
    // `lgtmoose findings ack <id> fixed` after prepare read the findings, before post.
    const row = h.findings.rows[0];
    if (row === undefined) throw new Error("no finding");
    row.fixClaimedAt = new Date(Date.parse(manifest.findingsReadAt ?? "") + 1000).toISOString();
    for (const batch of prepared.batches) {
      const key = runKeys(prepared.runId).batchOutput(batch.index);
      h.objects.set(
        key,
        batch.index === manifest.recheck?.index
          ? JSON.stringify({
              version: 1,
              index: batch.index,
              verdicts: [{ id: "F1", confirmed: true, reason: "Still short." }],
              transcriptKeys: [],
            })
          : JSON.stringify(output({ index: batch.index, findings: [] })),
      );
    }
    await post(h.deps, prepared.runId);
    // The run never saw that claim: its reason stays as it was, for the next run to replace.
    expect(row.blocker).toEqual({ reason: "new" });
  });

  // NIC-1206: a claim made on a reviewed head is checked when someone asks for a review there.
  it("rechecks only the claims on a reviewed head when a review is asked for, and closes a named fix", async () => {
    const { h, writes } = rechecking();
    await run(h, 1, [finding()]);
    await fixElsewhere();
    // The fix's head is reviewed, and the recheck finds the problem still there.
    await run(
      h,
      2,
      [],
      [{ id: "F1", confirmed: true, reason: "src/total.ts line 3 still stops one short." }],
    );
    const row = h.findings.rows[0];
    if (row === undefined) throw new Error("no finding");
    expect(row.status).toBe("open");
    // Marked fixed afterwards, at the same head: `@lgtmoose review` asks for a claims-only run.
    row.fixClaimedAt = new Date().toISOString();
    // Linked tickets are part of a code review: a claims-only run doesn't look for them.
    const looked: string[] = [];
    h.deps.tickets = {
      provider: {
        name: "Linear",
        find: (texts) => {
          looked.push(texts.branch);
          return [];
        },
        fetch: async () => undefined,
      },
      maxPerPullRequest: 2,
    };
    const asked: WorkflowJob = { ...JOB, requested: "review", actor: "dev", claimsOnly: true };
    const named = "src/checkout.ts line 1 now adds the missing item.";
    const { prepared, manifest, posted } = await run(
      h,
      3,
      [],
      [{ id: "F1", confirmed: false, reason: named }],
      asked,
    );
    // No review batches, nor tickets: only the recheck, of the claimed finding.
    expect(manifest.review.jobs).toEqual([]);
    expect(prepared.batches.map((batch) => batch.index)).toEqual([manifest.recheck?.index]);
    expect(manifest.recheck?.targets.map((target) => target.findingId)).toEqual([row.id]);
    expect(manifest.recheck?.targets[0]?.fixClaimedAt).toBe(row.fixClaimedAt);
    expect(looked).toEqual([]);
    // The verdict names the file that holds the fix: closed, and the decision made again.
    expect(row.status).toBe("fixed");
    expect(posted).toMatchObject({ event: "APPROVE" });
    expect(writes).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^reply 1000: This looks fixed/),
        "resolve PRRT_1",
      ]),
    );
  });

  it("keeps a claim open when the claims-only recheck names no fix file (NIC-1206)", async () => {
    const { h } = rechecking();
    await run(h, 1, [finding()]);
    await fixElsewhere();
    await run(
      h,
      2,
      [],
      [{ id: "F1", confirmed: true, reason: "src/total.ts line 3 still stops one short." }],
    );
    const row = h.findings.rows[0];
    if (row === undefined) throw new Error("no finding");
    row.fixClaimedAt = new Date().toISOString();
    const asked: WorkflowJob = { ...JOB, requested: "review", actor: "dev", claimsOnly: true };
    const { prepared, posted } = await run(
      h,
      3,
      [],
      [{ id: "F1", confirmed: false, reason: "This looks handled now." }],
      asked,
    );
    expect(prepared.batches).toHaveLength(1);
    expect(row.status).toBe("open");
    expect(posted).toMatchObject({ event: "REQUEST_CHANGES" });
  });

  // NIC-2202: the finding is on a route, the fix in the controller it imports through an index.
  it.each([
    ["controllers/order.controller.ts", "fixed"],
    ["controllers/unlisted.ts", "open"],
  ])("rechecks a protected finding fixed behind an index file: %s, %s", async (fix, status) => {
    const { h } = rechecking();
    const line = 'router.get("/orders", OrderController.list);';
    setHeadSha(
      await commit(
        {
          "routes/order.routes.ts": `import { OrderController } from "../controllers";\n${line}\n`,
          "controllers/index.ts": 'export { OrderController } from "./order.controller";\n',
          "controllers/order.controller.ts": "export const OrderController = { list };\n",
          "controllers/unlisted.ts": "export const other = 1;\n",
        },
        "orders",
      ),
    );
    const at = { path: "routes/order.routes.ts", line: 2, evidence: line };
    await run(h, 1, [finding({ ...at, rule_category: "authz", title: "No access check" })]);
    expect(h.findings.rows).toMatchObject([{ status: "open" }]);
    // The route changes too, so either fix is rechecked; only a related one may be named.
    setHeadSha(
      await commit(
        {
          [fix]: "export const OrderController = { list: ownOnly(list) };\n",
          "routes/order.routes.ts": `import { OrderController } from "../controllers";\n${line}\n// done\n`,
        },
        "check access",
      ),
    );
    const reason = `${fix} line 1 now checks access.`;
    await run(h, 2, [], [{ id: "F1", confirmed: false, reason }]);
    expect(h.findings.rows).toMatchObject([{ status }]);
  });

  // The author resolved the thread, so the finding has a claim (`handleResolve`).
  it.each([
    ["confirmed", {}],
    ["not confirmed", {}],
    ["not confirmed, and protected", { rule_category: "authz" }],
  ])(
    "rechecks a finding whose author resolved its thread: %s (NIC-2273)",
    async (outcome, over) => {
      const confirmed = outcome === "confirmed";
      const setup: Setup = {};
      const { h } = rechecking(setup);
      await run(h, 1, [finding(over)]);
      await fixElsewhere();
      await run(h, 2, [], [{ id: "F1", confirmed: true, reason: "Still stops one short." }]);
      const row = h.findings.rows[0];
      if (row === undefined) throw new Error("no finding");
      setup.threads = () => [{ resolved: true, firstCommentId: 1000, resolvedBy: "dev" }];
      row.fixClaimedAt = new Date().toISOString();
      const asked: WorkflowJob = { ...JOB, requested: "review", actor: "dev", claimsOnly: true };
      const reason = confirmed
        ? "src/checkout.ts line 1 now adds the missing item."
        : "This looks handled now.";
      const verdict = [{ id: "F1", confirmed: false, reason }];
      const { prepared, posted } = await run(h, 3, [], verdict, asked);
      const text = h.objects.get(runKeys(prepared.runId).posted) ?? "";
      if (confirmed) {
        expect(row.status).toBe("fixed");
        expect(posted).toMatchObject({ event: "APPROVE" });
        expect(text).not.toContain("still counts");
        return;
      }
      const detail = outcome === "not confirmed" ? "claim" : "protected";
      expect(row).toMatchObject({ status: "open", blocker: { reason: "fix_not_named", detail } });
      expect(posted).toMatchObject({ event: "REQUEST_CHANGES" });
      expect(text).toContain(
        `The recheck says it's fixed, but didn't name the changed file that holds the fix, which ${detail === "claim" ? "a finding marked fixed needs to close when its own file didn't change" : "a finding in a protected category (authz, tenant scoping, money, secrets) needs to close"}. Whoever can push: put the fix in a file related to it, or change the file that holds it, so the next recheck can name it; or, if it doesn't apply, decline it with a reason (a blocking or protected one only from a collaborator with write access, and from the pull request's author only when \`decline.blocking_by\` lists them, never for a protected one or a possible prompt injection).`,
      );
      expect(text).toContain("a resolved review thread still counts");
      expect(text).not.toContain("author declined it");
    },
  );

  it("turns a claims-only run with no claim to recheck away, and marks the claim checked (NIC-1206)", async () => {
    const { h, writes } = rechecking();
    await run(h, 1, [finding()]);
    const row = h.findings.rows[0];
    if (row === undefined) throw new Error("no finding");
    // Marked fixed with nothing pushed since it was raised: there's no change to check.
    row.fixClaimedAt = new Date().toISOString();
    const posts = writes.length;
    const asked: WorkflowJob = { ...JOB, requested: "review", actor: "dev", claimsOnly: true };
    const prepared = await prepare(h.deps, asked, exec(2), SETTINGS);
    expect(prepared).toMatchObject({ superseded: true, batches: [] });
    expect(h.runs.runs.get(prepared.runId)).toMatchObject({
      status: "turned_away",
      turnedAway: "nothing_to_recheck",
    });
    // Nothing posted, and the claim isn't asked for again at this head.
    expect(writes).toHaveLength(posts);
    expect(row).toMatchObject({ status: "open", fixClaimCheckedSha: headSha });
  });

  describe("named checks on a claims-only run (NIC-1241)", () => {
    const CHECK = {
      name: "migration-rollback",
      instruction: "A migration has a rollback.",
      mode: "error" as const,
    };

    /** The base branch asks the check; the feature branch is rebased onto it. */
    const SECOND = {
      name: "openapi",
      instruction: "An API change updates the OpenAPI file.",
      mode: "error" as const,
    };
    const yamlOf = (checks: { name: string; instruction: string; mode: string }[]) =>
      `checks:\n${checks.map((check) => `  - name: ${check.name}\n    instruction: ${check.instruction}\n    mode: ${check.mode}\n`).join("")}`;

    /** The base branch asks `checks` (the one check by default). */
    async function withCheck(
      checks: { name: string; instruction: string; mode: string }[] = [CHECK],
    ) {
      await git(work, "checkout", "--quiet", "main");
      setBaseSha(await commit({ ".lgtmoose.yaml": yamlOf(checks) }, "add a check"));
      await git(work, "checkout", "--quiet", "feature");
      await git(work, "rebase", "--quiet", "main");
      await git(work, "push", "--quiet", "--force", "--all", "origin");
      setHeadSha(await git(work, "rev-parse", "HEAD"));
    }

    /**
     * Prepares and posts run `n`: the checks batch fails the check, or writes nothing with
     * `checksFinish: false` (it didn't finish), and every other batch finds nothing.
     */
    async function checked(
      h: ReturnType<typeof harness>,
      n: number,
      job: Parameters<typeof prepare>[1] = JOB,
      checksFinish = true,
      findings: Finding[] = [],
    ) {
      const prepared = await prepare(h.deps, job, exec(n), SETTINGS);
      // A run turned away writes no manifest and posts nothing.
      if (prepared.superseded) return { prepared, manifest: undefined, posted: undefined };
      const manifest = readManifest(h.objects.get(runKeys(prepared.runId).prepared) ?? "");
      for (const batch of prepared.batches) {
        const key = runKeys(prepared.runId).batchOutput(batch.index);
        if (batch.index === manifest.checks?.index) {
          if (!checksFinish) continue;
          h.objects.set(
            key,
            JSON.stringify({
              version: 1,
              index: batch.index,
              // CHECK fails; any other check passes.
              checks: {
                results: (manifest.checks?.defined ?? []).map((check) =>
                  check.name === CHECK.name
                    ? { name: check.name, result: "fail", reason: "No down." }
                    : { name: check.name, result: "pass", reason: "Updated." },
                ),
              },
              transcriptKeys: [],
            }),
          );
        } else {
          h.objects.set(key, JSON.stringify(output({ index: batch.index, findings })));
        }
      }
      return { prepared, manifest, posted: await post(h.deps, prepared.runId) };
    }

    function spending(h: ReturnType<typeof harness>) {
      const spend = memorySpend();
      h.deps.spend = { store: spend.store, budgets: budgetsSchema.parse({ monthlyUsd: 100 }) };
      return spend;
    }

    it("turns a claims-only run away without reserving anything when the head's checks are kept", async () => {
      await withCheck();
      const { h } = rechecking();
      const spend = spending(h);
      const first = await checked(h, 1);
      expect(first.manifest?.checks?.index).toBeDefined();
      expect(first.posted).toMatchObject({ event: "REQUEST_CHANGES" });
      // No finding is open, so the title names the check (NIC-1647).
      expect(shadowRecords(h.objects, "check-run").at(-1)).toMatchObject({
        conclusion: "failure",
        title:
          "Changes requested: check migration-rollback failed, which blocks the merge (see Checks)",
      });
      // The review says so too, in its first line, and still ends with its marker (NIC-2089).
      const body = String(shadowRecords(h.objects, "review").at(-1)?.body);
      expect(body).toMatch(
        /^\*\*Changes requested\*\* · check migration-rollback failed, which blocks the merge \(see Checks\) · reviewed the whole PR/,
      );
      expect(markerRun(markerIn(body))).toBe(first.prepared.runId);
      // The head's result is reused: no checks batch, and nothing else to do.
      const { prepared } = await checked(h, 2, claimsOnlyJob);
      expect(prepared.batches).toEqual([]);
      expect(h.runs.runs.get(prepared.runId)).toMatchObject({
        status: "turned_away",
        turnedAway: "nothing_to_recheck",
      });
      expect(spend.reserved.has(prepared.runId)).toBe(false);
    });

    it.each([
      [
        "nit",
        "Changes requested: check migration-rollback failed, which blocks the merge (see Checks) · 1 nit",
      ],
      ["blocking", "Changes requested: 1 blocking finding"],
    ] as const)(
      "titles a failed check with a %s finding open by what blocks (NIC-2089)",
      async (severity, title) => {
        await withCheck();
        const { h } = rechecking();
        const { posted } = await checked(h, 1, JOB, true, [finding({ severity })]);
        expect(posted).toMatchObject({ event: "REQUEST_CHANGES" });
        expect(shadowRecords(h.objects, "check-run").at(-1)).toMatchObject({
          conclusion: "failure",
          title,
        });
      },
    );

    it("runs and posts a claims-only run whose only batch is the checks, never turning it away after reserving it", async () => {
      await withCheck();
      const { h } = rechecking();
      const spend = spending(h);
      // The head's checks batch didn't finish, so nothing was kept for the head.
      const first = await checked(h, 1, JOB, false);
      expect(first.posted).toMatchObject({ event: "REQUEST_CHANGES" });
      const { prepared, manifest, posted } = await checked(h, 2, claimsOnlyJob);
      expect(prepared.superseded).toBe(false);
      const index = manifest?.checks?.index;
      expect(index).toBeDefined();
      expect(prepared.batches.map((batch) => batch.index)).toEqual([index]);
      expect(spend.reserved.get(prepared.runId)?.dispatched).toEqual([{ index, tier: "fast" }]);
      expect(posted).toMatchObject({ event: "REQUEST_CHANGES" });
      // Whatever a claims-only run reserved, it wasn't turned away after.
      for (const [runId] of spend.reserved) {
        expect(h.runs.runs.get(runId)?.status).not.toBe("turned_away");
      }
    });

    it("records the decision's checks only once it's posted: a failed post leaves them, and a repeat override decides again", async () => {
      await withCheck();
      const { h } = rechecking();
      const checks = memoryNamedCheckStore();
      h.deps.namedChecks = checks;
      await checked(h, 1);
      const before = await checks.decided("acme/shop", 7);
      await checks.saveOverride("acme/shop", 7, { ...CHECK, login: "lead" }, [CHECK]);
      // The claims-only run builds its decision, then posting the review fails.
      const prepared = await prepare(h.deps, claimsOnlyJob, exec(2), SETTINGS);
      expect(prepared.superseded).toBe(false);
      const github = h.deps.github.bind(h.deps);
      h.deps.github = async (installationId) => {
        const real = await github(installationId);
        return {
          ...real,
          poster: (runId, pull) => ({
            ...real.poster(runId, pull),
            submitReview: async () => {
              throw new Error("GitHub 502");
            },
          }),
        };
      };
      await expect(post(h.deps, prepared.runId)).rejects.toThrow("GitHub 502");
      expect(await checks.decided("acme/shop", 7)).toEqual(before);
      // The same override asked again: the head's decision still doesn't count it, so the
      // claims-only run it asks for decides again.
      h.deps.github = github;
      // The failed attempt's claim on the head's post has expired.
      h.objects.delete(headKeys("acme/shop", 7, headSha).reviewClaim);
      await checks.saveOverride("acme/shop", 7, { ...CHECK, login: "lead" }, [CHECK]);
      const again = await checked(h, 3, claimsOnlyJob);
      expect(again.prepared.superseded).toBe(false);
      expect(again.posted).toMatchObject({ event: "APPROVE" });
      expect(await checks.decided("acme/shop", 7)).toEqual([
        expect.objectContaining({ headSha, overridden: true }),
      ]);
    });

    it("decides again with an override when the head's decision was posted but not recorded", async () => {
      await withCheck();
      const { h } = rechecking();
      const checks = memoryNamedCheckStore();
      h.deps.namedChecks = checks;
      // The check passed at an earlier head, and that decision was recorded.
      const earlier = "e".repeat(40);
      await checks.recordDecision("acme/shop", 7, [
        { headSha: earlier, base: "{}", ...CHECK, result: "pass", overridden: false },
      ]);
      // At this head it fails; the decision posts, but recording it fails and is only logged.
      const recordDecision = checks.recordDecision.bind(checks);
      checks.recordDecision = async () => {
        throw new Error("connection reset");
      };
      expect((await checked(h, 1)).posted).toMatchObject({ event: "REQUEST_CHANGES" });
      expect(await checks.decided("acme/shop", 7)).toEqual([
        expect.objectContaining({ headSha: earlier, result: "pass" }),
      ]);
      checks.recordDecision = recordDecision;
      // An override at this head: the claims-only run it asks for reuses the head's result and,
      // with no decision recorded here, takes the override as a change rather than turning away.
      await checks.saveOverride("acme/shop", 7, { ...CHECK, login: "lead" }, [CHECK]);
      const again = await checked(h, 2, claimsOnlyJob);
      expect(again.prepared.superseded).toBe(false);
      expect(again.prepared.batches).toEqual([]);
      expect(again.posted).toMatchObject({ event: "APPROVE" });
      expect(await checks.decided("acme/shop", 7)).toEqual([
        expect.objectContaining({ headSha, overridden: true }),
      ]);
    });

    // NIC-2294: the retry reports the posted decision, so an override it sees isn't recorded as
    // counted. One the decision did count is decided once more, for no model call.
    it.each([
      { override: "between the attempts", event: "REQUEST_CHANGES", next: "APPROVE" },
      { override: "before the run", event: "APPROVE", next: "APPROVE" },
      { override: "never", event: "REQUEST_CHANGES", next: undefined },
    ])("overridden $override, a retried post's checks leave the next run right", async (row) => {
      await withCheck();
      const { h } = rechecking();
      const checks = memoryNamedCheckStore();
      h.deps.namedChecks = checks;
      const save = () => checks.saveOverride("acme/shop", 7, { ...CHECK, login: "lead" }, [CHECK]);
      if (row.override === "before the run") await save();
      const github = h.deps.github.bind(h.deps);
      h.deps.github = async (installationId) => {
        const real = await github(installationId);
        const completeCheckRun = async () => {
          throw new Error("GitHub 502");
        };
        return {
          ...real,
          poster: (id, pull) => Object.assign(real.poster(id, pull), { completeCheckRun }),
        };
      };
      await expect(checked(h, 1)).rejects.toThrow("GitHub 502");
      h.deps.github = github;
      if (row.override === "between the attempts") await save();
      expect(await post(h.deps, RUN_ID, offEcs("a2"))).toMatchObject({ event: row.event });
      expect(await checks.decided("acme/shop", 7)).toEqual([
        expect.objectContaining({ headSha, result: "fail", overridden: false }),
      ]);
      const next = await checked(h, 2, claimsOnlyJob);
      expect(next.prepared.batches).toEqual([]);
      expect(next.posted?.event).toBe(row.next);
      // Settled from there: nothing is left to decide.
      const last = await prepare(h.deps, claimsOnlyJob, exec(3), SETTINGS);
      expect(h.runs.runs.get(last.runId)).toMatchObject({ turnedAway: "nothing_to_recheck" });
    });

    it("turns a claims-only run away for the spend cap when the cap leaves out its checks batch", async () => {
      await withCheck();
      const { h } = rechecking();
      // The head's checks batch didn't finish, so the claims-only run needs one; the cap has no room.
      await checked(h, 1, JOB, false);
      const spend = memorySpend({ monthUsd: 100 });
      h.deps.spend = { store: spend.store, budgets: budgetsSchema.parse({ monthlyUsd: 100 }) };
      const logs: Record<string, unknown>[] = [];
      h.deps.log = (message, fields) => {
        if (message === "claims-only recheck: nothing to recheck") logs.push(fields ?? {});
      };
      const { prepared } = await checked(h, 2, claimsOnlyJob);
      expect(h.runs.runs.get(prepared.runId)).toMatchObject({
        status: "turned_away",
        turnedAway: "spend_cap",
      });
      expect(logs).toEqual([
        expect.objectContaining({ reason: "spend_cap", note: CHECK_SPEND_CAP_NOTE }),
      ]);
      expect(spend.reserved.has(prepared.runId)).toBe(false);
    });

    it("decides again past a cap that leaves out its checks batch, and asks them later (NIC-2407)", async () => {
      const { h } = rechecking();
      const checks = memoryNamedCheckStore();
      h.deps.namedChecks = checks;
      expect((await checked(h, 1)).posted).toMatchObject({ event: "APPROVE" });
      // The base branch adds a check, which leaves the diff as it was, and a decision goes stale.
      await git(work, "checkout", "--quiet", "main");
      setBaseSha(await commit({ ".lgtmoose.yaml": yamlOf([SECOND]) }, "add a check"));
      await git(work, "checkout", "--quiet", "feature");
      h.deps.runs.decisionStale = async () => true;
      const spend = memorySpend({ monthUsd: 100 }, "monthly");
      h.deps.spend = { store: spend.store, budgets: budgetsSchema.parse({ monthlyUsd: 100 }) };
      const capped = await checked(h, 2, claimsOnlyJob);
      expect(capped.prepared.batches).toEqual([]);
      expect(spend.reserved.size).toBe(0);
      // Not checked, so it doesn't pass, and it says why.
      expect(capped.posted).toMatchObject({ event: "REQUEST_CHANGES" });
      expect(h.objects.get(runKeys(capped.prepared.runId).posted)).toContain(CHECK_SPEND_CAP_NOTE);
      // Not recorded as asked: `review` queues a run that asks it, turned away until there's room.
      expect(await checks.decided("acme/shop", 7)).toEqual([]);
      h.deps.runs.decisionStale = async () => false;
      const still = await checked(h, 3, claimsOnlyJob);
      expect(h.runs.runs.get(still.prepared.runId)).toMatchObject({ turnedAway: "spend_cap" });
      delete h.deps.spend;
      const later = await checked(h, 4, claimsOnlyJob);
      expect(later.manifest?.checks?.index).toBeDefined();
      expect(later.posted).toMatchObject({ event: "APPROVE" });
      expect(await checks.decided("acme/shop", 7)).toMatchObject([{ result: "pass" }]);
    });

    describe("an override's own run (NIC-2197)", () => {
      const override: WorkflowJob = { ...claimsOnlyJob, actor: "lead", overrideDecision: true };
      const PR_CAP = { perPullRequest: { runsPerDay: 1 } };
      /** A head whose decision the check blocks, then overridden, on a PR past `budgets`. */
      const overridden = async (budgets: object, lastCapped?: string, checksFinish = true) => {
        await withCheck();
        const { h } = rechecking({ config: "review:\n  auto_pause_after: 3\n" });
        const checks = memoryNamedCheckStore();
        h.deps.namedChecks = checks;
        const github = h.deps.github.bind(h.deps);
        h.deps.github = async (installationId) => ({
          ...(await github(installationId)),
          permission: async () => "write",
        });
        const first = await checked(h, 1, JOB, checksFinish);
        expect(first.posted).toMatchObject({ event: "REQUEST_CHANGES" });
        await checks.saveOverride("acme/shop", 7, { ...CHECK, login: "lead" }, [CHECK]);
        const spend = memorySpend({ prDayRuns: 1, monthUsd: 100 }, lastCapped);
        h.deps.spend = { store: spend.store, budgets: budgetsSchema.parse(budgets) };
        return { h, checks, spend };
      };

      it("runs once automatic reviews paused, and doesn't start their count over as a `review` does", async () => {
        const { h } = await overridden({});
        h.runs.pause.reviews = 3;
        expect((await checked(h, 2, override)).posted).toMatchObject({ event: "APPROVE" });
        expect(h.runs.pause).toMatchObject({ arms: [], noted: [], reviews: 3 });
        const review = await checked(h, 3, claimsOnlyJob);
        expect(h.runs.pause).toMatchObject({ arms: [headSha], noted: [review.prepared.runId] });
      });

      it("reviews nothing once the head isn't the last one reviewed (NIC-2199)", async () => {
        const { h } = await overridden({});
        // A later commit was reviewed since, and a force-push went back.
        h.runs.pr.lastReviewedSha = "e".repeat(40);
        const { prepared, posted } = await checked(h, 2, override);
        expect(prepared).toMatchObject({ superseded: true, batches: [] });
        expect(posted).toBeUndefined();
        expect(h.runs.runs.get(prepared.runId)).toMatchObject({
          status: "turned_away",
          turnedAway: "not_a_trigger",
        });
        // A `review` someone asks for there still reviews it.
        expect((await checked(h, 3, claimsOnlyJob)).prepared.superseded).toBe(false);
      });

      it.each([
        ["the PR's cap", PR_CAP, undefined],
        ["the PR's cap, which stopped the last run too", PR_CAP, "pr_runs"],
        ["a monthly cap, which stopped the last run too", { monthlyUsd: 100 }, "monthly"],
      ])("decides again past %s, with no model", async (_, budgets, lastCapped) => {
        const { h, spend } = await overridden(budgets, lastCapped);
        const { prepared, manifest, posted } = await checked(h, 2, override);
        expect(prepared.batches).toEqual([]);
        expect(manifest).not.toHaveProperty("liftPrCaps");
        expect(posted).toMatchObject({ event: "APPROVE" });
        expect(spend.reserved.size).toBe(0);
      });

      it.each([undefined, "pr_runs"])(
        "decides from the last decision's results when the cap leaves its checks batch out (last cap: %s)",
        async (lastCapped) => {
          // The head's checks batch didn't finish, so no result is kept: inconclusive.
          const { h, checks, spend } = await overridden(PR_CAP, lastCapped, false);
          const { prepared, posted } = await checked(h, 2, override);
          expect(prepared.batches).toEqual([]);
          expect(spend.reserved.size).toBe(0);
          expect(spend.capped.size).toBe(0);
          expect(posted).toMatchObject({ event: "APPROVE" });
          expect(await checks.decided("acme/shop", 7)).toEqual([
            expect.objectContaining({ headSha, result: "inconclusive", overridden: true }),
          ]);
        },
      );

      it("is no capped review either, past the PR's cap on a new commit (NIC-2199)", async () => {
        const { h, spend } = await overridden(PR_CAP);
        await fixElsewhere();
        const { prepared, posted } = await checked(h, 2, override);
        expect(prepared).toMatchObject({ superseded: true, batches: [] });
        expect(posted).toBeUndefined();
        expect(spend.reserved.size).toBe(0);
        expect(spend.capped.size).toBe(0);
      });

      it("keeps a command's rights once it takes one over", async () => {
        const { h, spend } = await overridden(PR_CAP);
        const command = { kind: "full_review", actor: "bob" } as const;
        const taken = carrying(override, { command, labels: [] });
        const { prepared, manifest } = await checked(h, 2, taken);
        expect(manifest).toMatchObject({ liftPrCaps: true });
        expect(spend.reserved.has(prepared.runId)).toBe(true);
        expect(h.runs.pause).toMatchObject({ arms: [headSha], noted: [prepared.runId] });
      });
    });

    it("keeps an approved head approved when a claims-only run's checks batch fails", async () => {
      await withCheck([CHECK, SECOND]);
      const { h } = rechecking();
      const checks = memoryNamedCheckStore();
      h.deps.namedChecks = checks;
      // The failing check is overridden: the head is approved.
      await checks.saveOverride("acme/shop", 7, { ...CHECK, login: "lead" }, [CHECK, SECOND]);
      expect((await checked(h, 1)).posted).toMatchObject({ event: "APPROVE" });
      // The head's kept result has expired with the bucket's objects, so a claims-only run (an
      // override's, say) asks the checks again, and that batch fails.
      h.objects.delete(headKeys("acme/shop", 7, headSha).namedChecks);
      const again = await checked(h, 2, claimsOnlyJob, false);
      expect(again.manifest?.checks?.index).toBeDefined();
      expect(again.posted).toMatchObject({ event: "APPROVE" });
    });

    // NIC-2407 leaves a check a cap skipped unrecorded; NIC-2408 says when the last decision stands.
    it.each([
      { between: "nothing", event: "APPROVE", kept: [{ result: "pass", runId: runId(2) }] },
      { between: "a superseded run", event: "REQUEST_CHANGES", kept: [] },
    ])("decides past a cap twice, with $between between, once the result is gone", async (row) => {
      await withCheck([SECOND]);
      const { h } = rechecking();
      const checks = memoryNamedCheckStore();
      h.deps.namedChecks = checks;
      expect((await checked(h, 1)).posted).toMatchObject({ event: "APPROVE" });
      h.objects.delete(headKeys("acme/shop", 7, headSha).namedChecks);
      h.deps.runs.decisionStale = async () => true;
      const spend = memorySpend({ monthUsd: 100 }, "monthly");
      h.deps.spend = { store: spend.store, budgets: budgetsSchema.parse({ monthlyUsd: 100 }) };
      expect((await checked(h, 2, claimsOnlyJob)).posted).toMatchObject({ event: "APPROVE" });
      expect(await checks.decided("acme/shop", 7)).toMatchObject([
        { result: "pass", runId: runId(1) },
      ]);
      if (row.between === "a superseded run") {
        const { runId: id } = await prepare(h.deps, claimsOnlyJob, exec(9), SETTINGS);
        const run = h.runs.runs.get(id);
        if (run === undefined) throw new Error("no run between");
        run.status = "superseded";
      }
      const second = await checked(h, 3, claimsOnlyJob);
      expect(second.prepared.batches).toEqual([]);
      expect(second.posted).toMatchObject({ event: row.event });
      expect(await checks.decided("acme/shop", 7)).toMatchObject(row.kept);
      expect(spend.reserved.size).toBe(0);
      if (row.between === "nothing") return;
      // Nothing else is stale now, and the cap has room: `review` asks the check again.
      h.deps.runs.decisionStale = async () => false;
      delete h.deps.spend;
      const later = await checked(h, 4, claimsOnlyJob);
      expect(later.manifest?.checks?.index).toBeDefined();
      expect(later.posted).toMatchObject({ event: "APPROVE" });
      expect(await checks.decided("acme/shop", 7)).toMatchObject([{ result: "pass" }]);
    });

    // A write failing after the review is out records the run as succeeded, with its decision.
    it("doesn't take a run's own first attempt for a later decision (NIC-2408)", async () => {
      await withCheck([SECOND]);
      const { h } = rechecking();
      const checks = memoryNamedCheckStore();
      h.deps.namedChecks = checks;
      expect((await checked(h, 1)).posted).toMatchObject({ event: "APPROVE" });
      // The kept result is gone, and the batch that asks again fails.
      h.objects.delete(headKeys("acme/shop", 7, headSha).namedChecks);
      const github = h.deps.github.bind(h.deps);
      h.deps.github = async (installationId) => {
        const real = await github(installationId);
        const completeCheckRun = async () => {
          throw new Error("GitHub 502");
        };
        return {
          ...real,
          poster: (id, pull) => Object.assign(real.poster(id, pull), { completeCheckRun }),
        };
      };
      await expect(checked(h, 2, claimsOnlyJob, false)).rejects.toThrow("GitHub 502");
      expect(h.runs.runs.get(runId(1))).toMatchObject({ status: "succeeded" });
      h.deps.github = github;
      const retried = await post(h.deps, runId(1), { attempt: { id: "a2", taskArn: undefined } });
      expect(retried).toMatchObject({ event: "APPROVE" });
      expect(await checks.decided("acme/shop", 7)).toMatchObject([
        { result: "pass", runId: runId(1) },
      ]);
      const next = await checked(h, 3, claimsOnlyJob, false);
      expect(next.manifest?.checks?.index).toBeDefined();
      expect(next.posted).toMatchObject({ event: "APPROVE" });
      expect(await checks.decided("acme/shop", 7)).toMatchObject([{ result: "pass" }]);
    });

    it("records an empty decision for a head once the base turns every check off", async () => {
      await withCheck();
      const { h } = rechecking();
      const checks = memoryNamedCheckStore();
      h.deps.namedChecks = checks;
      await checked(h, 1);
      expect(await checks.decided("acme/shop", 7)).toHaveLength(1);
      // The base branch turns the check off; the head is reviewed again.
      await git(work, "checkout", "--quiet", "main");
      setBaseSha(await commit({ ".lgtmoose.yaml": yamlOf([{ ...CHECK, mode: "off" }]) }, "off"));
      await git(work, "checkout", "--quiet", "feature");
      await git(work, "rebase", "--quiet", "main");
      await git(work, "push", "--quiet", "--force", "--all", "origin");
      setHeadSha(await git(work, "rev-parse", "HEAD"));
      const off = await checked(h, 2);
      expect(off.manifest?.checks).toBeUndefined();
      expect(off.posted).toMatchObject({ event: "APPROVE" });
      expect(await checks.decided("acme/shop", 7)).toEqual([]);
    });

    it("asks the checks again on a full review, though the head's result is kept", async () => {
      await withCheck();
      const { h } = rechecking();
      await checked(h, 1);
      // A later review at this head reuses the result; a full review asks again.
      const full = await checked(h, 2, { ...JOB, requested: "full_review", actor: "lead" });
      expect(full.manifest?.checks?.index).toBeDefined();
      expect(full.prepared.batches.map((batch) => batch.index)).toContain(
        full.manifest?.checks?.index,
      );
    });

    /** The checks batch's prompt in run `prepared`. */
    function checksPrompt(
      h: ReturnType<typeof harness>,
      runId: string,
      manifest: RunManifest | undefined,
    ): string {
      const index = manifest?.checks?.index;
      if (index === undefined) throw new Error("no checks batch");
      const input = JSON.parse(h.objects.get(runKeys(runId).batchInput(index)) ?? "{}") as {
        prompt?: string;
      };
      return input.prompt ?? "";
    }

    it("asks the checks about the whole PR on an incremental run, sealing every file's blobs", async () => {
      await withCheck();
      const { h } = rechecking();
      const sealed = sealedBlobs(h);
      // The migration lands and is reviewed with its checks.
      setHeadSha(await commit({ "migrations/0002.sql": "create table t (id int);\n" }, "migrate"));
      await checked(h, 1);
      // Then a commit that touches only another file: an incremental review of that file alone.
      setHeadSha(await commit({ "src/app.ts": "export const app = 1;\n" }, "app"));
      const second = await checked(h, 2);
      expect(second.manifest?.review.kind).toBe("incremental");
      expect(second.manifest?.review.files.map((file) => file.path)).toEqual(["src/app.ts"]);
      const prompt = checksPrompt(h, second.prepared.runId, second.manifest);
      for (const path of ["migrations/0002.sql", "src/app.ts", "src/total.ts"]) {
        expect(prompt).toContain(JSON.stringify(path));
      }
      // The seal gives the sandbox both sides of every PR file, the migration it didn't plan
      // included, so `git diff <merge base> HEAD` covers the whole PR.
      expect(sealed.at(-1)).toEqual(
        expect.arrayContaining(
          await blobsAt(
            `${baseSha}:src/total.ts`,
            `${headSha}:src/total.ts`,
            `${headSha}:migrations/0002.sql`,
            `${headSha}:src/app.ts`,
          ),
        ),
      );
    });

    it("asks the checks about the whole PR on a claims-only run, sealing every file's blobs", async () => {
      await withCheck();
      const { h } = rechecking();
      const sealed = sealedBlobs(h);
      setHeadSha(await commit({ "migrations/0002.sql": "create table t (id int);\n" }, "migrate"));
      await checked(h, 1);
      // The head's kept result has expired: the claims-only run asks the checks again.
      h.objects.delete(headKeys("acme/shop", 7, headSha).namedChecks);
      const again = await checked(h, 2, claimsOnlyJob);
      expect(again.prepared.superseded).toBe(false);
      const prompt = checksPrompt(h, again.prepared.runId, again.manifest);
      for (const path of ["migrations/0002.sql", "src/total.ts"]) {
        expect(prompt).toContain(JSON.stringify(path));
      }
      // It plans no file: every blob it seals is the whole PR's.
      expect(sealed.at(-1)).toEqual(
        expect.arrayContaining(
          await blobsAt(
            `${baseSha}:src/total.ts`,
            `${headSha}:src/total.ts`,
            `${headSha}:migrations/0002.sql`,
          ),
        ),
      );
    });

    it("reuses the head's result when only a check's mode changed, and decides again in the new mode", async () => {
      await withCheck([{ ...CHECK, mode: "warning" }]);
      const { h } = rechecking();
      const checks = memoryNamedCheckStore();
      h.deps.namedChecks = checks;
      const first = await checked(h, 1);
      expect(first.manifest?.checks?.index).toBeDefined();
      expect(await checks.decided("acme/shop", 7)).toEqual([
        expect.objectContaining({ headSha, mode: "warning", result: "fail" }),
      ]);
      // The base branch makes it an error; the head and its merge base stay where they are.
      await git(work, "checkout", "--quiet", "main");
      setBaseSha(await commit({ ".lgtmoose.yaml": yamlOf([CHECK]) }, "make it an error"));
      await git(work, "checkout", "--quiet", "feature");
      // The claims-only run `review` asks for reuses the kept result: no batch, no model run.
      const again = await checked(h, 2, claimsOnlyJob);
      expect(again.prepared.superseded).toBe(false);
      expect(again.prepared.batches).toEqual([]);
      expect(again.manifest?.checks).toEqual({
        defined: [CHECK],
        results: [expect.objectContaining({ name: CHECK.name, result: "fail" })],
      });
      // It posts the decision in the new mode: the failed check now blocks.
      expect(again.posted).toMatchObject({ event: "REQUEST_CHANGES" });
      expect(await checks.decided("acme/shop", 7)).toEqual([
        expect.objectContaining({ headSha, mode: "error", result: "fail" }),
      ]);
    });

    // NIC-2408: a later decision at the head failed the check, but it isn't the one stored.
    describe.each(["check run", "decision"] as const)(
      "after a later review failed the check and its %s write failed",
      (failed) => {
        it.each([
          { files: "kept", batch: "answers" },
          { files: "expired", batch: "answers" },
          { files: "expired", batch: "fails" },
          { files: "expired", batch: "is left out by a cap" },
        ])("doesn't approve with files $files when the batch $batch", async ({ files, batch }) => {
          await withCheck();
          const { h } = rechecking();
          const checks = memoryNamedCheckStore();
          h.deps.namedChecks = checks;
          // The first review passes the check.
          const first = await prepare(h.deps, JOB, exec(1), SETTINGS);
          const manifest = readManifest(h.objects.get(runKeys(first.runId).prepared) ?? "");
          for (const { index } of first.batches) {
            const asked = index === manifest.checks?.index;
            const results = [{ name: CHECK.name, result: "pass", reason: "Has a down." }];
            h.objects.set(
              runKeys(first.runId).batchOutput(index),
              JSON.stringify(
                asked
                  ? { version: 1, index, checks: { results }, transcriptKeys: [] }
                  : output({ index, findings: [] }),
              ),
            );
          }
          expect(await post(h.deps, first.runId)).toMatchObject({ event: "APPROVE" });
          // A full review of the same commit fails it.
          const github = h.deps.github.bind(h.deps);
          const recordDecision = checks.recordDecision.bind(checks);
          const full: WorkflowJob = { ...JOB, requested: "full_review", actor: "lead" };
          if (failed === "decision") {
            checks.recordDecision = async () => {
              throw new Error("connection reset");
            };
            expect((await checked(h, 2, full)).posted).toMatchObject({ event: "REQUEST_CHANGES" });
          } else {
            h.deps.github = async (installationId) => {
              const real = await github(installationId);
              const completeCheckRun = async () => {
                throw new Error("GitHub 502");
              };
              return {
                ...real,
                poster: (id, pull) => Object.assign(real.poster(id, pull), { completeCheckRun }),
              };
            };
            await expect(checked(h, 2, full)).rejects.toThrow("GitHub 502");
            const run = h.runs.runs.get(runId(1));
            if (run === undefined) throw new Error("no second run");
            run.status = "failed";
          }
          h.deps.github = github;
          checks.recordDecision = recordDecision;
          expect(await checks.decided("acme/shop", 7)).toMatchObject([{ result: "pass" }]);
          if (files === "expired") {
            for (const key of h.objects.keys()) {
              if (!key.startsWith("shadow/")) h.objects.delete(key);
            }
          }
          if (batch === "is left out by a cap") {
            const spend = memorySpend({ monthUsd: 100 });
            h.deps.spend = {
              store: spend.store,
              budgets: budgetsSchema.parse({ monthlyUsd: 100 }),
            };
          }
          const again = await checked(
            h,
            3,
            { ...claimsOnlyJob, overrideDecision: true },
            batch === "answers",
          );
          // Turned away, the review that asked for changes stands.
          if (files === "expired") expect(again.posted).toMatchObject({ event: "REQUEST_CHANGES" });
          else expect(again.posted?.event ?? "REQUEST_CHANGES").toBe("REQUEST_CHANGES");
          expect(shadowRecords(h.objects, "review").at(-1)).toMatchObject({
            event: "REQUEST_CHANGES",
          });
        });
      },
    );

    it("decides again on a claims-only run when an override changes which checks count, once", async () => {
      await withCheck();
      const { h } = rechecking();
      const checks = memoryNamedCheckStore();
      h.deps.namedChecks = checks;
      const first = await checked(h, 1);
      expect(first.posted).toMatchObject({ event: "REQUEST_CHANGES" });
      expect(await checks.decided("acme/shop", 7)).toEqual([
        expect.objectContaining({ headSha, result: "fail", overridden: false }),
      ]);
      // `@lgtmoose override migration-rollback`, then the claims-only run it asks for.
      await checks.saveOverride("acme/shop", 7, { ...CHECK, login: "lead" }, [CHECK]);
      const again = await checked(h, 2, claimsOnlyJob);
      expect(again.prepared.superseded).toBe(false);
      expect(again.prepared.batches).toEqual([]);
      expect(again.posted).toMatchObject({ event: "APPROVE" });
      // The same override asked again changes nothing: turned away, nothing posted.
      const third = await checked(h, 3, claimsOnlyJob);
      expect(h.runs.runs.get(third.prepared.runId)).toMatchObject({
        status: "turned_away",
        turnedAway: "nothing_to_recheck",
      });
    });
  });
});
