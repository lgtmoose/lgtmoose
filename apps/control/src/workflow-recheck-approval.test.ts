/** The recheck of carried findings: what holds a PR's approval, and outdated findings. */
import { chmod, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { budgetsSchema } from "@lgtmoose/config";
import type { Finding } from "@lgtmoose/core";
import { type HeadChecks, type PullComment, runKeys } from "@lgtmoose/pipeline";
import { DismissalError, GitHubError } from "@lgtmoose/poster";
import { beforeEach, describe, expect, it } from "vitest";
import { carrying, type WorkflowJob } from "./job.js";
import { post, reviewMarker } from "./post.js";
import { prepare, readManifest, type RunManifest } from "./prepare.js";
import {
  baseSha,
  commit,
  finding,
  git,
  harness,
  HEAD_TOTAL,
  headSha,
  JOB,
  liveCheckRuns,
  markerIn,
  memoryChecksWaits,
  memorySpend,
  output,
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
  exec,
  fixElsewhere,
  FULL_REVIEW,
  offEcs,
  rechecking,
  run,
} from "./testing/workflow-recheck.js";

useRepository();

describe("carried findings rechecked (NIC-1120)", { timeout: 30_000 }, () => {
  // NIC-1643: a large PR is approved only after a full review of its head.
  describe("a large PR's approval waits for a full review of its head", () => {
    const LARGE = 500;
    const FIXED = [{ id: "F1", confirmed: false, reason: "src/checkout.ts adds the item." }];
    const WAIT =
      "- Approval waits for a full review: a large PR is approved only after a full review of its head.";
    /** A verify run's claims-only decision on the head (`decideAfterVerifyRun`). */
    const settled: WorkflowJob = {
      ...JOB,
      requested: "review",
      actor: "dev",
      claimsOnly: true,
      verifySettled: true,
    };
    const summary = (h: ReturnType<typeof harness>) =>
      String(shadowRecords(h.objects, "summary-comment").at(-1)?.body);
    const checkRun = (h: ReturnType<typeof harness>) =>
      shadowRecords(h.objects, "check-run").at(-1);

    it("comments instead of approving after an incremental run, until a full review decides", async () => {
      const { h } = rechecking({ changedLines: LARGE });
      h.deps.shadow = true;
      await run(h, 1, [finding()]);
      await fixElsewhere();

      const { prepared, manifest, posted } = await run(h, 2, [], FIXED);
      expect(manifest.review.kind).toBe("incremental");
      expect(h.findings.rows).toMatchObject([{ status: "fixed" }]);
      expect(posted).toMatchObject({ event: "COMMENT" });
      expect(h.runs.runs.get(prepared.runId)?.result?.decision).toMatchObject({
        outcome: "comment",
        holds: ["full_review_required"],
      });
      expect(checkRun(h)).toMatchObject({
        conclusion: "action_required",
        title: "Approval waits for a full review: no open findings",
      });
      expect(summary(h)).toContain(WAIT);
      expect(summary(h)).toMatch(
        /LGTMoose queues one automatically unless reviews are paused; if none starts, (comment `@[a-z0-9-]+ full review`|ask for a full review)\./,
      );
      // The run only closed the finding, and still posts a review: the PR's latest one isn't
      // the request for changes (NIC-1715). It states its own reason: the summary is edited in
      // place.
      expect(shadowRecords(h.objects, "review").map((review) => review.event)).toEqual([
        "REQUEST_CHANGES",
        "COMMENT",
      ]);
      const held = String(shadowRecords(h.objects, "review").at(-1)?.body);
      expect(held).toContain(
        "LGTMoose reviewed this pull request and didn't approve it. Approval is held: a large PR is approved only after a full review of its head.",
      );
      expect(held).toMatch(
        /LGTMoose queues one automatically unless reviews are paused; if none starts, (comment `@[a-z0-9-]+ full review`|ask for a full review)\./,
      );
      expect(held).not.toContain("the summary comment says why");
      const reviewsBefore = shadowRecords(h.objects, "review").length;

      // A claims-only run on that head reviewed no code: it doesn't approve either. Its event is
      // the PR's last review's, so it posts no other review.
      const decided = await prepare(h.deps, settled, exec(3), SETTINGS);
      expect(await post(h.deps, decided.runId)).toMatchObject({
        event: "COMMENT",
        reviewed: false,
      });
      expect(shadowRecords(h.objects, "review")).toHaveLength(reviewsBefore);

      // The full review someone asks for reads everything again, nothing reused, and approves.
      const { manifest: full, posted: approved } = await run(h, 4, [], undefined, FULL_REVIEW);
      expect(full.review).toMatchObject({ kind: "full", done: [], carried: [] });
      expect(approved).toMatchObject({ event: "APPROVE" });
      expect(checkRun(h)).toMatchObject({ conclusion: "success" });
      expect(summary(h)).not.toContain(WAIT);

      // Now a full review read the head: a claims-only decision there may approve.
      const again = await prepare(h.deps, settled, exec(5), SETTINGS);
      expect(await post(h.deps, again.runId)).toMatchObject({ event: "APPROVE" });
      // The head's own full review: no earlier one is named, or compared with by another.
      expect(summary(h)).not.toContain("still counts");
      expect((await run(h, 6, [], undefined, FULL_REVIEW)).manifest.fullReviewOf).toBeUndefined();
    });

    // NIC-2607
    it("says the full review comes last while a finding is open, and promises one only when due", async () => {
      const last = (h: ReturnType<typeof harness>) =>
        summary(h)
          .split("\n")
          .find((line) => line.includes("full review comes last"));
      const { h } = rechecking({ changedLines: LARGE });
      h.deps.shadow = true;
      await run(h, 1, [finding()]);
      expect(last(h)).toContain("on a new commit, LGTMoose queues the full review itself");
      expect(String(checkRun(h)?.summary)).toContain("full review comes last");
      setHeadSha(await commit({ "src/other.ts": "export const other = 1;\n" }, "a push"));
      h.runs.pause.pr = true;
      await run(h, 2, []);
      expect(last(h)).toBeDefined();
      expect(last(h)).not.toContain("queues");

      const small = rechecking({ changedLines: 50 }).h;
      small.deps.shadow = true;
      await run(small, 1, [finding()]);
      expect(last(small)).toBeUndefined();
    });

    it("promises no full review after a spend cap stopped the run", async () => {
      const { h } = rechecking({ changedLines: LARGE });
      h.deps.shadow = true;
      await run(h, 1, [finding()]);
      setHeadSha(await commit({ "src/other.ts": "export const other = 1;\n" }, "a push"));
      h.deps.spend = {
        store: memorySpend({ monthUsd: 100 }).store,
        budgets: budgetsSchema.parse({ monthlyUsd: 100 }),
      };
      expect((await run(h, 2, [])).manifest.spendCap).toBeDefined();
      expect(summary(h)).toContain("full review comes last");
      expect(summary(h)).not.toContain("queues the full review itself");
    });

    it("goes by the PR's labels when it posts", async () => {
      const setup: Setup = { changedLines: LARGE };
      const { h } = rechecking(setup);
      h.deps.shadow = true;
      await run(h, 1, [finding()]);
      await fixElsewhere();
      await run(h, 2, [], FIXED);
      expect(summary(h)).toContain("LGTMoose queues one automatically");
      const decided = await prepare(h.deps, settled, exec(3), SETTINGS);
      setup.labels = ["skip-lgtmoose"];
      await post(h.deps, decided.runId);
      expect(summary(h)).toContain("LGTMoose may not queue one here by itself");
    });

    // NIC-1659: the reconciler queues that full review itself.
    it("approves after the full review the reconciler queues, which restarts no count", async () => {
      const { h } = rechecking({ changedLines: LARGE });
      h.deps.shadow = true;
      await run(h, 1, [finding()]);
      await fixElsewhere();
      expect((await run(h, 2, [], FIXED)).posted).toMatchObject({ event: "COMMENT" });
      // A maintainer's name on it changes nothing: its access isn't read.
      const gated: WorkflowJob = {
        ...JOB,
        kind: "pr_updated",
        actor: "lead",
        fullForApproval: true,
      };
      const { manifest, posted } = await run(h, 3, [], undefined, gated);
      expect(manifest.review).toMatchObject({ kind: "full", done: [], carried: [] });
      expect(posted).toMatchObject({ event: "APPROVE" });
      expect(checkRun(h)).toMatchObject({ conclusion: "success" });
      expect(h.runs.pause.arms).toEqual([]);
      expect(h.runs.pause.noted).toEqual([]);
    });

    // NIC-2116: "Update branch" or a clean rebase leaves the PR's change as the full review read it.
    describe("an earlier full review of the same change", () => {
      const COUNTS = /_The full review of [0-9a-f]{7} still counts: this pull request's change/;

      /** Commits to the base branch, then merges it into the PR's ("Update branch") or rebases. */
      async function updateBranch(files: Record<string, string>, how = ["merge", "--no-edit"]) {
        await git(work, "checkout", "--quiet", "main");
        setBaseSha(await commit(files, "on the base"));
        await git(work, "checkout", "--quiet", "feature");
        await git(work, ...how, "--quiet", "main");
        setHeadSha(await git(work, "rev-parse", "HEAD"));
        await git(work, "push", "--quiet", "--force", "--all", "origin");
      }

      /** A large PR whose first review, a full one, approved its head. */
      async function approved(setup: Setup = {}) {
        const { h } = rechecking({ changedLines: LARGE, ...setup });
        h.deps.shadow = true;
        const first = await run(h, 1);
        expect(first.posted).toMatchObject({ event: "APPROVE" });
        return { h, first, reviewed: headSha };
      }

      /** Runs the next review, which must wait for a full one. */
      async function waits(h: ReturnType<typeof harness>, n = 2) {
        const next = await run(h, n);
        expect(next.manifest.review.kind).toBe("incremental");
        expect(next.manifest.fullReviewOf).toBeUndefined();
        expect(next.posted).toMatchObject({ event: "COMMENT" });
        expect(h.runs.runs.get(next.prepared.runId)?.result?.decision?.holds).toEqual([
          "full_review_required",
        ]);
        expect(summary(h)).not.toMatch(COUNTS);
      }

      it("approves after Update branch, time after time, and says why", async () => {
        const { h, reviewed } = await approved();
        for (const n of [2, 3]) {
          await updateBranch({ [`docs/${n}.md`]: "Unrelated.\n" });
          const { manifest, posted, prepared } = await run(h, n);
          expect(manifest.review.kind).toBe("incremental");
          // The full review itself, not the run before this one.
          expect(manifest.fullReviewOf?.headSha).toBe(reviewed);
          expect(posted).toMatchObject({ event: "APPROVE" });
          expect(h.runs.runs.get(prepared.runId)?.result?.decision?.holds).toEqual([]);
          expect(summary(h)).toContain(
            `_The full review of ${reviewed.slice(0, 7)} still counts: this pull request's change is the same._`,
          );
        }
        // A decision with no review of its own compares as well.
        const decided = await prepare(h.deps, settled, exec(4), SETTINGS);
        expect(await post(h.deps, decided.runId)).toMatchObject({ event: "APPROVE" });
      });

      it("approves after a clean rebase", async () => {
        const { h, reviewed } = await approved();
        await updateBranch({ "docs/new.md": "Unrelated.\n" }, ["rebase"]);
        const { manifest, posted } = await run(h, 2);
        expect(manifest.fullReviewOf?.headSha).toBe(reviewed);
        expect(posted).toMatchObject({ event: "APPROVE" });
      });

      it.each<[string, () => Promise<unknown>]>([
        ["a file is added", () => writeFile(join(work, "src/new.ts"), "export const a = 1;\n")],
        ["a file is edited", () => writeFile(join(work, "src/total.ts"), `${HEAD_TOTAL}\n`)],
        ["a skipped file is added", () => writeFile(join(work, "pnpm-lock.yaml"), "a: 1\n")],
        ["a binary file is added", () => writeFile(join(work, "logo.bin"), "\0\u0001")],
        ["a file is renamed", () => git(work, "mv", "src/total.ts", "src/sum.ts")],
        ["a file is deleted", () => rm(join(work, "src/total.ts"))],
        ["only a file's mode changes", () => chmod(join(work, "src/total.ts"), 0o755)],
      ])("waits for a full review when %s", async (_name, change) => {
        const { h } = await approved();
        await change();
        setHeadSha(await commit({}, "change"));
        await waits(h);
      });

      it("waits for a full review when only the base's side of a file the PR changes moves", async () => {
        const { h } = await approved();
        const base = { "src/total.ts": `${TOTAL}\nexport const more = 1;\n` };
        await updateBranch(base, ["merge", "--no-edit", "-sours"]);
        await waits(h);
      });

      it("waits for a full review when a submodule .gitmodules ignores moves", async () => {
        const pointTo = async (sha: string) => {
          await git(work, "update-index", "--add", "--cacheinfo", `160000,${sha},lib`);
          await git(work, "commit", "--quiet", "-m", "submodule");
          await git(work, "push", "--quiet", "--force", "--all", "origin");
          setHeadSha(await git(work, "rev-parse", "HEAD"));
        };
        await commit(
          { ".gitmodules": '[submodule "lib"]\n\tpath = lib\n\turl = ./lib\n\tignore = all\n' },
          "modules",
        );
        await pointTo(baseSha);
        const { h } = await approved();
        await pointTo(headSha);
        await waits(h);
      });

      it("reads a file the full review skipped once the base no longer marks it generated", async () => {
        await updateBranch({
          ".gitattributes": "src/gen.ts linguist-generated\n",
          "src/gen.ts": "export const a = 0;\n",
        });
        setHeadSha(await commit({ "src/gen.ts": "export const a = 1;\n" }, "generated"));
        const { h, first, reviewed } = await approved();
        const planned = (manifest: RunManifest) =>
          manifest.review.plan.files.map((entry) => entry.file.path);
        expect(planned(first.manifest)).toEqual(["src/total.ts"]);
        await updateBranch({ ".gitattributes": "" });
        // Its batch writes no output: the review is incomplete, so nothing approves.
        const { runId: id } = await prepare(h.deps, JOB, exec(2), SETTINGS);
        const manifest = readManifest(h.objects.get(runKeys(id).prepared) ?? "");
        expect(manifest.fullReviewOf?.headSha).toBe(reviewed);
        expect(planned(manifest)).toEqual(["src/gen.ts"]);
        expect(await post(h.deps, id)).toMatchObject({ event: "COMMENT", complete: false });
      });

      it("compares with the full review, not with the run before", async () => {
        const { h } = await approved();
        await commit({ "src/new.ts": "export const a = 1;\n" }, "add");
        setHeadSha(await git(work, "rev-parse", "HEAD"));
        await waits(h);
        // Unchanged since the run before, but not since the full review.
        await updateBranch({ "docs/new.md": "Unrelated.\n" });
        await waits(h, 3);
      });

      it.each([
        ["the config", ".lgtmoose.yaml", `${WALKTHROUGH_OFF}skip: ["docs/**"]\n`],
        ["a convention file", ".cursor/rules/money.mdc", "Money is in cents.\n"],
        ["a folder's AGENTS.md", "src/AGENTS.md", "Money is in cents.\n"],
        ["a folder's CLAUDE.md", "src/CLAUDE.md", "Money is in cents.\n"],
        ["a folder's REVIEW.md", "src/REVIEW.md", "Money is in cents.\n"],
        ["a repository rule pack", "rules/money.md", "Money is in cents.\n"],
      ])("waits for a full review when the base changed %s", async (_name, path, text) => {
        const { h } = await approved();
        await updateBranch({ [path]: text });
        await waits(h);
      });

      it("waits for a full review when the last one can't be read or was of another base", async () => {
        const { h, first } = await approved();
        await updateBranch({ "docs/new.md": "Unrelated.\n" });
        const key = runKeys(first.prepared.runId).prepared;
        const goneHead = structuredClone(first.manifest);
        goneHead.review.pr.headSha = "d".repeat(40);
        const retargeted = structuredClone(first.manifest);
        retargeted.review.pr.baseRef = "release";
        for (const [i, earlier] of [goneHead, retargeted, {}].entries()) {
          h.objects.set(key, JSON.stringify(earlier));
          await waits(h, 2 + i);
        }
        // Expired, of a version from before the database kept anything of it (NIC-2418).
        h.objects.delete(key);
        delete h.runs.runs.get(first.prepared.runId)?.result?.kept;
        await waits(h, 5);
      });

      // Decided again after the stored files expired: 30 days, or 1 to 3 on a multi-tenant deployment.
      describe("once its files expired (NIC-2418)", () => {
        const manifestKey = (id: string) => runKeys(id).prepared;
        const expire = (h: ReturnType<typeof harness>) => {
          for (const key of h.objects.keys()) {
            if (!key.startsWith("shadow/")) h.objects.delete(key);
          }
        };
        /** Reads of the run's manifest fail, as S3 can. */
        const unreadable = (h: ReturnType<typeof harness>, id: string) => {
          const getText = h.deps.store.getText.bind(h.deps.store);
          h.deps.store.getText = async (key) => {
            if (key === manifestKey(id)) throw new Error("503 SlowDown");
            return getText(key);
          };
        };
        const keptOf = (h: ReturnType<typeof harness>, id: string) => {
          const kept = h.runs.runs.get(id)?.result?.kept;
          if (kept === undefined) throw new Error("nothing kept");
          return kept;
        };

        /** Approved at a later head because the first, full review of the same change counts. */
        async function approvedLater() {
          const { h, first, reviewed } = await approved();
          h.deps.runs.decisionStale = async () => true;
          await updateBranch({ "docs/new.md": "Unrelated.\n" });
          const later = await run(h, 2);
          expect(later.manifest.fullReviewOf?.headSha).toBe(reviewed);
          expect(later.posted).toMatchObject({ event: "APPROVE" });
          return { h, first: first.prepared.runId, reviewed };
        }

        async function decideAgain(h: ReturnType<typeof harness>, job = settled) {
          const { runId: id } = await prepare(h.deps, job, exec(3), SETTINGS);
          const posted = await post(h.deps, id);
          const holds = h.runs.runs.get(id)?.result?.decision?.holds;
          return { event: posted.event, holds, conclusion: checkRun(h)?.conclusion };
        }
        const APPROVES = { event: "APPROVE", holds: [], conclusion: "success" };
        const WAITS = {
          event: "COMMENT",
          holds: ["full_review_required"],
          conclusion: "action_required",
        };

        describe.each<[string, WorkflowJob]>([
          ["review", { ...JOB, requested: "review", actor: "dev", claimsOnly: true }],
          ["override", { ...settled, overrideDecision: true }],
          ["a verify run", settled],
        ])("for %s", (_name, job) => {
          it.each(["there", "expired"])("approves again with the files %s", async (files) => {
            const { h, reviewed } = await approvedLater();
            if (files === "expired") expire(h);
            expect(await decideAgain(h, job)).toEqual(APPROVES);
            expect(summary(h)).toContain(`review of ${reviewed.slice(0, 7)} still counts`);
          });

          it("waits for a full review when the manifest can't be read", async () => {
            const { h, first } = await approvedLater();
            unreadable(h, first);
            expect(await decideAgain(h, job)).toEqual(WAITS);
          });
        });

        it("counts at a new commit too, while the change is the same", async () => {
          const { h, reviewed } = await approved();
          expire(h);
          await updateBranch({ "docs/new.md": "Unrelated.\n" });
          const { manifest, posted } = await run(h, 2);
          expect(manifest.fullReviewOf?.headSha).toBe(reviewed);
          expect(posted).toMatchObject({ event: "APPROVE" });
        });

        it("goes by the files while they are there, when what was kept would say no", async () => {
          const { h, first } = await approvedLater();
          keptOf(h, first).baseRef = "release";
          expect(await decideAgain(h)).toEqual(APPROVES);
        });

        it("goes by the files while they are there, when what was kept would approve", async () => {
          const { h, first } = await approvedLater();
          const stored = readManifest(h.objects.get(manifestKey(first)) ?? "");
          stored.review.pr.baseRef = "release";
          h.objects.set(manifestKey(first), JSON.stringify(stored));
          expect(await decideAgain(h)).toEqual(WAITS);
        });

        type Kept = Partial<ReturnType<typeof keptOf>>;
        it.each<[string, (kept: Kept) => void]>([
          ["the base branch", (kept) => delete kept.baseRef],
          ["the config", (kept) => delete kept.configSha256],
          ["the merge base", (kept) => delete kept.mergeBase],
        ])("waits for a full review when %s wasn't kept", async (_name, forget) => {
          const { h, first } = await approvedLater();
          expire(h);
          forget(keptOf(h, first));
          expect(await decideAgain(h)).toEqual(WAITS);
        });

        it.each<[string, (kept: ReturnType<typeof keptOf>) => void]>([
          ["another base branch", (kept) => (kept.baseRef = "release")],
          ["another config", (kept) => (kept.configSha256 = "0".repeat(64))],
          ["another merge base", (kept) => (kept.mergeBase = headSha)],
          ["a merge base that is gone", (kept) => (kept.mergeBase = "e".repeat(40))],
        ])("waits for a full review with %s", async (_name, change) => {
          const { h, first } = await approvedLater();
          expire(h);
          change(keptOf(h, first));
          expect(await decideAgain(h)).toEqual(WAITS);
        });

        it.each<[string, Record<string, string>]>([
          ["the config", { ".lgtmoose.yaml": `${WALKTHROUGH_OFF}skip: ["docs/**"]\n` }],
          ["a rules file", { "src/AGENTS.md": "Money is in cents.\n" }],
        ])("waits for a full review when the base changed %s", async (_name, files) => {
          const { h } = await approved();
          expire(h);
          await updateBranch(files);
          await waits(h);
        });

        it("waits for a full review when the change isn't the same", async () => {
          const { h } = await approved();
          expire(h);
          setHeadSha(await commit({ "src/new.ts": "export const a = 1;\n" }, "add"));
          await waits(h);
        });

        // The author pushes to a draft between two attempts of the full review's prepare step.
        describe.each(["a new commit", "its very commit"])(
          "when the change the first attempt found is back in %s",
          (back) => {
            it.each(["there", "expired"])("waits, with the files %s", async (files) => {
              const { h } = rechecking({ changedLines: LARGE });
              h.deps.shadow = true;
              const github = h.deps.github.bind(h.deps);
              const clone = h.deps.clone.bind(h.deps);
              h.deps.github = async (id) => {
                const client = await github(id);
                const pull = client.reader.pull.bind(client.reader);
                const draft = async (target: Parameters<typeof pull>[0]) => ({
                  ...(await pull(target)),
                  draft: true,
                });
                return { ...client, reader: { ...client.reader, pull: draft } };
              };
              const added = { "src/new.ts": "export const a = 1;\n" };
              const found = await commit(added, "add");
              setHeadSha(found);
              h.deps.clone = () => Promise.reject(new Error("fatal: early EOF"));
              await expect(prepare(h.deps, FULL_REVIEW, exec(1), SETTINGS)).rejects.toThrow("EOF");
              h.deps.clone = clone;
              await rm(join(work, "src/new.ts"));
              setHeadSha(await commit({}, "drop"));
              const retried = await run(h, 1, [], undefined, FULL_REVIEW);
              expect(retried.manifest.review.pr.headSha).toBe(headSha);
              expect(retried.posted).toMatchObject({ complete: true });
              expect(h.runs.runs.size).toBe(1);

              h.deps.github = github;
              if (files === "expired") expire(h);
              if (back === "a new commit") {
                setHeadSha(await commit(added, "add again"));
              } else {
                await git(work, "reset", "--quiet", "--hard", found);
                await git(work, "push", "--quiet", "--force", "--all", "origin");
                setHeadSha(found);
              }
              await waits(h);
            });
          },
        );

        it("waits for a full review when that one wasn't complete", async () => {
          const { h, first } = await approvedLater();
          expire(h);
          const result = h.runs.runs.get(first)?.result;
          if (result === undefined) throw new Error("no result");
          result.complete = false;
          expect(await decideAgain(h)).toEqual(WAITS);
        });
      });

      it("doesn't count one that failed, and holds for open findings as before", async () => {
        const { h } = rechecking({ changedLines: LARGE });
        h.deps.shadow = true;
        const failed = await prepare(h.deps, JOB, exec(1), SETTINGS);
        expect(await post(h.deps, failed.runId)).toMatchObject({ complete: false });
        expect((await run(h, 2, [finding()], undefined, FULL_REVIEW)).posted).toMatchObject({
          event: "REQUEST_CHANGES",
        });
        const reviewed = headSha;
        await updateBranch({ "docs/new.md": "Unrelated.\n" });
        const { manifest, posted } = await run(h, 3);
        expect(manifest.fullReviewOf?.headSha).toBe(reviewed);
        expect(posted).toMatchObject({ event: "REQUEST_CHANGES" });
      });

      it("still counts another reviewer's open Critical comment", async () => {
        const theirs: PullComment[] = [];
        const { h } = await approved({ comments: () => theirs });
        await updateBranch({ "docs/new.md": "Unrelated.\n" });
        theirs.push({
          id: 9,
          author: "other[bot]",
          authorType: "bot",
          body: "Critical: the total is wrong.",
          path: "src/total.ts",
          line: 2,
        });
        expect((await run(h, 2)).posted).toMatchObject({ event: "REQUEST_CHANGES" });
        theirs.pop();
        await updateBranch({ "docs/newer.md": "Unrelated.\n" });
        expect((await run(h, 3)).posted).toMatchObject({ event: "APPROVE" });
      });

      describe("when a finding of its own stopped counting since", () => {
        /** A large PR whose first review, a full one, raised `raised`; in shadow mode, unposted. */
        async function requested(raised = finding(), commentIds = true) {
          const setup: Setup = { changedLines: LARGE };
          const { h } = rechecking(setup);
          setup.commentIds = commentIds;
          h.deps.shadow = true;
          await run(h, 1, [raised]);
          expect(h.findings.rows).toMatchObject([{ status: "open" }]);
          return h;
        }

        /** Runs the next review: the PR's change is the same, and it approves only if `counts`. */
        async function decides(
          h: ReturnType<typeof harness>,
          n: number,
          counts: boolean,
          verdicts?: typeof FIXED,
        ) {
          const { manifest, posted, prepared } = await run(h, n, [], verdicts);
          expect(manifest.fullReviewOf).toBeDefined();
          expect(posted).toMatchObject({ event: counts ? "APPROVE" : "COMMENT" });
          const holds = h.runs.runs.get(prepared.runId)?.result?.decision?.holds;
          expect(holds).toEqual(counts ? [] : ["full_review_required"]);
          expect(COUNTS.test(summary(h))).toBe(counts);
        }

        it("waits after a fix is reverted, until a new full review", async () => {
          const h = await requested();
          await fixElsewhere();
          await run(h, 2, [], FIXED);
          expect(h.findings.rows).toMatchObject([{ status: "fixed" }]);
          await git(work, "revert", "--no-edit", "HEAD");
          setHeadSha(await git(work, "rev-parse", "HEAD"));
          await git(work, "push", "--quiet", "--force", "--all", "origin");
          await decides(h, 3, false);
          // Closed before the new one, which read the code again.
          expect((await run(h, 4, [], undefined, FULL_REVIEW)).posted.event).toBe("APPROVE");
          await updateBranch({ "docs/new.md": "Unrelated.\n" });
          await decides(h, 5, true);
        });

        it("waits when this run's recheck closes it, after a change on the base", async () => {
          const h = await requested();
          await updateBranch({ "src/checkout.ts": "export const items = [];\n" });
          await decides(h, 2, false, FIXED);
          expect(h.findings.rows).toMatchObject([{ status: "fixed" }]);
        });

        it("waits when the first live run retires it from shadow mode", async () => {
          const h = await requested(finding(), false);
          h.deps.shadow = false;
          await updateBranch({ "docs/new.md": "Unrelated.\n" });
          await decides(h, 2, false);
          expect(h.findings.rows).toMatchObject([{ status: "shadow" }]);
        });

        it.each(["blocking", "should_fix", "nit"] as const)(
          "goes by severity when the base edits its line outside the diff: %s",
          async (severity) => {
            const types = "src/types.generated.ts";
            const client = "src/client.ts";
            await updateBranch({
              [types]: "export type Price = number;\n",
              [client]: "export const zero: Price = 0;\n",
            });
            setHeadSha(await commit({ [types]: "export type Cost = number;\n" }, "regenerate"));
            const h = await requested(
              finding({
                severity,
                path: client,
                line: 1,
                body: `\`${types}\` no longer exports \`Price\`.`,
                evidence: "export const zero: Price = 0;",
              }),
            );
            await updateBranch({ [client]: "export const none: Price = 1;\n" });
            // A nit never held approval, so it costs no full review.
            await decides(h, 2, severity === "nit");
            expect(h.findings.rows).toMatchObject([{ status: "outdated" }]);
          },
        );

        it("still counts when a person declined it, unless the store can't tell", async () => {
          const h = await requested();
          Object.assign(h.findings.rows[0] ?? {}, { status: "declined" });
          await updateBranch({ "docs/new.md": "Unrelated.\n" });
          await decides(h, 2, true);
          delete h.findings.closedSinceFullReview;
          await decides(h, 3, false);
        });
      });

      it("compares nothing on a small PR", async () => {
        const { h } = await approved({ changedLines: 10 });
        await updateBranch({ "docs/new.md": "Unrelated.\n" });
        const { manifest, posted } = await run(h, 2);
        expect(manifest.fullReviewOf).toBeUndefined();
        expect(posted).toMatchObject({ event: "APPROVE" });
        expect(summary(h)).not.toMatch(COUNTS);
      });
    });

    // NIC-1733: a first review whose batches all failed read nothing.
    it("doesn't count a full review with failed batches as having read the head", async () => {
      const { h } = rechecking({ changedLines: LARGE });
      h.deps.shadow = true;
      // No batch output: every batch failed.
      const failed = await prepare(h.deps, JOB, exec(1), SETTINGS);
      expect(h.runs.runs.get(failed.runId)).toMatchObject({ kind: "first" });
      expect(await post(h.deps, failed.runId)).toMatchObject({
        event: "COMMENT",
        complete: false,
      });
      const result = h.runs.runs.get(failed.runId)?.result;
      expect(result).toMatchObject({ complete: false, decision: { holds: ["incomplete"] } });
      expect(summary(h)).not.toContain("| full review |");
      expect(summary(h)).toContain("| `src/total.ts` | modified | +1 −1 | not reviewed |");
      expect(summary(h)).toMatch(
        /1 batch failed: (its file wasn't|the \d+ files in it weren't) reviewed/,
      );
      expect(await h.runs.fullReviewsAt?.("pr-1", headSha)).toEqual([]);

      // The next full review of the head reads everything: it counts, and approves.
      const { manifest, posted } = await run(h, 2);
      expect(manifest.review.kind).toBe("full");
      expect(posted).toMatchObject({ event: "APPROVE" });
      expect(summary(h)).not.toContain("not reviewed |");
      expect(await h.runs.fullReviewsAt?.("pr-1", headSha)).toHaveLength(1);
    });

    // NIC-1712: the held run's review is on the head, as it is on GitHub. Like a requested full
    // review, the one the reconciler queues isn't covered by it: it posts, and approves.
    it("posts the reconciler's full review at a head that has the held run's review", async () => {
      const { h } = rechecking({ changedLines: LARGE });
      await run(h, 1, [finding()]);
      await fixElsewhere();
      const held = await run(h, 2, [], FIXED);
      expect(held.posted).toMatchObject({ event: "COMMENT", posted: true });
      h.addReview(headSha, reviewMarker(held.prepared.runId, true));
      const gated: WorkflowJob = { ...JOB, kind: "pr_updated", fullForApproval: true };
      const { manifest, posted } = await run(h, 3, [], undefined, gated);
      expect(manifest.fullForApproval).toBe(true);
      expect(posted).toMatchObject({ event: "APPROVE", posted: true });
      expect(posted.coveredBy).toBeUndefined();
      expect(checkRun(h)).toMatchObject({ conclusion: "success" });

      // Another push-like run at that head is still covered by the review that's there.
      const after = await prepare(h.deps, { ...JOB, kind: "pr_updated" }, exec(4), SETTINGS);
      h.objects.set(
        runKeys(after.runId).batchOutput(0),
        JSON.stringify(output({ index: 0, findings: [] })),
      );
      expect(await post(h.deps, after.runId)).toMatchObject({
        posted: false,
        coveredBy: reviewMarker(held.prepared.runId, true),
      });
    });

    it("leaves out new nits on code read before, except in a full review someone asks for (NIC-2365)", async () => {
      const { h } = rechecking({ changedLines: LARGE });
      const late = finding({ severity: "nit", title: "Name the bound" });
      await run(h, 1, []);
      const text = HEAD_TOTAL.replace("return sum;", "return sum; // second");
      setHeadSha(await commit({ "src/total.ts": text }, "second"));
      await run(h, 2, [late]);
      expect(h.findings.rows).toEqual([]);
      const summary = String(shadowRecords(h.objects, "summary-comment").at(-1)?.body);
      expect(summary).toContain("1 new nit on code an earlier review read was left out");
      const gated: WorkflowJob = { ...JOB, kind: "pr_updated", fullForApproval: true };
      const gate = await run(h, 3, [late], undefined, gated);
      expect(gate.manifest.review.kind).toBe("full");
      expect(gate.posted).toMatchObject({ event: "APPROVE", findings: 0 });
      expect(h.findings.rows).toEqual([]);
      const asked = await run(h, 4, [late], undefined, FULL_REVIEW);
      expect(asked.posted).toMatchObject({ findings: 1 });
      expect(h.findings.rows).toMatchObject([{ title: "Name the bound", status: "open" }]);
    });

    it("keeps new nits on the first live review after shadow mode (NIC-2365)", async () => {
      const { h } = rechecking();
      h.deps.shadow = true;
      await run(h, 1, []);
      h.deps.shadow = false;
      const text = HEAD_TOTAL.replace("return sum;", "return sum; // second");
      setHeadSha(await commit({ "src/total.ts": text }, "second"));
      await run(h, 2, [finding({ severity: "nit" })]);
      expect(h.findings.rows).toMatchObject([{ severity: "nit", status: "open" }]);
    });

    // NIC-1738: someone's `full review` posted at the head before the gate's own started.
    describe("the gate's full review once the head has one", () => {
      const gated: WorkflowJob = { ...JOB, kind: "pr_updated", fullForApproval: true };
      const REVIEW_ID = 900;

      /** A held head whose requested full review approved it, on GitHub in `state`. */
      async function approved(setup: Setup = {}, state = "APPROVED") {
        const { h, writes } = rechecking({
          changedLines: LARGE,
          config: "",
          review: () => ({ state, commitId: headSha }),
          ...setup,
        });
        const { runs: live } = liveCheckRuns(h);
        await run(h, 1, [finding()]);
        await fixElsewhere();
        expect((await run(h, 2, [], FIXED)).posted).toMatchObject({ event: "COMMENT" });
        expect((await run(h, 3, [], undefined, FULL_REVIEW)).posted).toMatchObject({
          event: "APPROVE",
        });
        h.runs.pr.lastReviewId = REVIEW_ID;
        const headCheck = () => live.filter((check) => check.head_sha === headSha).at(-1);
        return { h, writes, headCheck };
      }

      const reviews = (h: ReturnType<typeof harness>) => shadowRecords(h.objects, "review").length;

      it("ends before it reviews: no clone, spend, review or new check run", async () => {
        const { h, headCheck } = await approved();
        const spend = memorySpend();
        h.deps.spend = { store: spend.store, budgets: budgetsSchema.parse({ monthlyUsd: 10 }) };
        const before = { clones: h.clones.count, reviews: reviews(h), check: { ...headCheck() } };

        const ended = await prepare(h.deps, gated, exec(4), SETTINGS);
        expect(ended).toMatchObject({ superseded: true, batches: [] });
        expect(h.runs.runs.get(ended.runId)).toMatchObject({
          status: "turned_away",
          turnedAway: "full_review_done",
        });
        expect(h.clones.count).toBe(before.clones);
        expect(reviews(h)).toBe(before.reviews);
        expect(h.objects.has(runKeys(ended.runId).prepared)).toBe(false);
        expect(spend.reserved.size).toBe(0);
        expect(headCheck()).toEqual(before.check);
        expect(headCheck()).toMatchObject({ conclusion: "success" });
      });

      it("ends when the full review requested changes: its check still fails", async () => {
        const { h } = rechecking({ changedLines: LARGE, config: "" });
        const { runs: live } = liveCheckRuns(h);
        const full = await run(h, 1, [finding()], undefined, FULL_REVIEW);
        expect(full.posted).toMatchObject({ event: "REQUEST_CHANGES" });
        const ended = await prepare(h.deps, gated, exec(2), SETTINGS);
        expect(h.runs.runs.get(ended.runId)).toMatchObject({ turnedAway: "full_review_done" });
        expect(live).toHaveLength(1);
        expect(live[0]).toMatchObject({ status: "completed", conclusion: "failure" });
      });

      it("reviews when the approval was dismissed since, and approves again", async () => {
        const { h } = await approved({}, "DISMISSED");
        const { manifest, posted } = await run(h, 4, [], undefined, gated);
        expect(h.reviewReads).toContain(REVIEW_ID);
        expect(manifest.review.kind).toBe("full");
        expect(posted).toMatchObject({ event: "APPROVE", posted: true });
      });

      it("reviews when it can't tell that the approval stands or was on GitHub", async () => {
        const { h } = await approved();
        const known = { ...h.runs.pr };
        for (const [n, unknown] of [
          { lastReviewId: undefined },
          { reviewLive: undefined },
          { lastReviewedSha: "e".repeat(40) },
        ].entries()) {
          Object.assign(h.runs.pr, known, unknown);
          const again = await prepare(h.deps, gated, exec(4 + n), SETTINGS);
          expect(again.superseded).toBe(false);
        }
        Object.assign(h.runs.pr, known);
        const ended = await prepare(h.deps, gated, exec(7), SETTINGS);
        expect(ended.superseded).toBe(true);
      });

      it("reviews when the head's full review was incomplete", async () => {
        const { h } = rechecking({ changedLines: LARGE, config: "" });
        // No batch output: every batch failed.
        const failed = await prepare(h.deps, FULL_REVIEW, exec(1), SETTINGS);
        expect(await post(h.deps, failed.runId)).toMatchObject({ complete: false });
        expect((await prepare(h.deps, gated, exec(2), SETTINGS)).superseded).toBe(false);
      });

      it("reviews when it carries a command or a label someone added", async () => {
        const { h } = await approved();
        for (const [n, asked] of [
          { requested: "full_review" as const, actor: "dev" },
          { carriedLabels: [{ label: "review-me", actor: "dev" }] },
        ].entries()) {
          const again = await prepare(h.deps, { ...gated, ...asked }, exec(4 + n), SETTINGS);
          expect(again.superseded).toBe(false);
        }
      });

      it("only answers when it has a duty to answer replies", async () => {
        const { h, headCheck } = await approved();
        const before = { reviews: reviews(h), check: { ...headCheck() } };
        const taken: string[] = [];
        h.deps.replies = {
          add: async () => true,
          take: async ({ runId }) => {
            taken.push(runId);
            return [];
          },
          finish: async () => {},
          failed: async () => {},
        };
        // Its own duty, then one a duplicate put on its execution.
        for (const n of [4, 5]) {
          if (n === 5) h.deps.runs.carriesConversation = async (arn) => arn === exec(5);
          const job = n === 4 ? { ...gated, answersConversation: true as const } : gated;
          const prepared = await prepare(h.deps, job, exec(n), {
            ...SETTINGS,
            maxReplyJudgements: 10,
          });
          expect(prepared).toMatchObject({ superseded: false, batches: [] });
          expect(taken).toContain(prepared.runId);
          const manifest = readManifest(h.objects.get(runKeys(prepared.runId).prepared) ?? "");
          expect(manifest.conversationOnly).toBe(true);
          await post(h.deps, prepared.runId);
        }
        expect(reviews(h)).toBe(before.reviews);
        expect(headCheck()).toEqual(before.check);
      });

      it("ends its own wait for CI, and keeps one that holds someone's request", async () => {
        const { h } = await approved();
        const waits = memoryChecksWaits();
        h.deps.checksWaits = waits.store;
        const wait = { headSha, since: new Date(), state: "pending" };
        waits.row = { ...wait, request: { labels: [], fullForApproval: true } };
        await prepare(h.deps, { ...gated, kind: "pr_checks" }, exec(4), SETTINGS);
        expect(waits.row).toBeUndefined();

        const command = { kind: "full_review" as const, actor: "dev" };
        waits.row = { ...wait, request: { command, labels: [], fullForApproval: true } };
        await prepare(h.deps, gated, exec(5), SETTINGS);
        expect(waits.row).toMatchObject({ request: { command } });
      });
    });

    // NIC-1684: a full review that waits for CI on the held head is the run once CI passes.
    describe("a full review that waits for CI at the held head", () => {
      const BUILD = "review:\n  wait_for_checks: [build]\n";
      const build = (status: string, conclusion?: string): HeadChecks => ({
        runs: [{ name: "build", status, conclusion }],
        statuses: [],
      });

      for (const [name, job, request] of [
        [
          "the one the approval gate waits for",
          { ...JOB, kind: "pr_updated" as const, fullForApproval: true as const },
          { labels: [], fullForApproval: true },
        ],
        [
          "a `full review` from an author without write access",
          { ...JOB, requested: "full_review" as const, actor: "dev" },
          { command: { kind: "full_review", actor: "dev" }, labels: [] },
        ],
      ] as const) {
        it(`keeps ${name} with the wait, and posts it once CI passes`, async () => {
          const checks = { current: build("completed", "success") };
          const { h } = rechecking({
            changedLines: LARGE,
            config: BUILD,
            checks: () => checks.current,
          });
          const waits = memoryChecksWaits();
          h.deps.checksWaits = waits.store;
          await run(h, 1, [finding()]);
          await fixElsewhere();
          const held = await run(h, 2, [], FIXED);
          expect(held.posted).toMatchObject({ event: "COMMENT", posted: true });
          h.addReview(headSha, reviewMarker(held.prepared.runId, true));

          checks.current = build("in_progress");
          const waited = await prepare(h.deps, job, exec(3), SETTINGS);
          expect(waited).toMatchObject({ superseded: true });
          expect(h.runs.runs.get(waited.runId)).toMatchObject({ turnedAway: "checks" });
          expect(waits.row).toMatchObject({ headSha, request });

          // CI passes: the dispatcher starts the run with what the wait holds.
          checks.current = build("completed", "success");
          const resumed = carrying(
            { ...JOB, kind: "pr_checks", actor: "ci[bot]" },
            waits.row?.request ?? { labels: [] },
          );
          const { manifest, posted } = await run(h, 4, [], undefined, resumed);
          expect(manifest.review.kind).toBe("full");
          expect(posted).toMatchObject({ event: "APPROVE", posted: true });
          expect(posted.coveredBy).toBeUndefined();
          expect(waits.row).toBeUndefined();
        });
      }

      it("keeps the gate's full review when a `review` command waits beside it", async () => {
        const { h } = rechecking({ config: BUILD, checks: () => build("in_progress") });
        const waits = memoryChecksWaits();
        h.deps.checksWaits = waits.store;
        const gated = { ...JOB, kind: "pr_updated" as const, fullForApproval: true as const };
        await prepare(h.deps, gated, exec(1), SETTINGS);
        await prepare(h.deps, { ...JOB, requested: "review", actor: "dev" }, exec(2), SETTINGS);
        expect(waits.row?.request).toEqual({
          command: { kind: "review", actor: "dev" },
          labels: [],
          fullForApproval: true,
        });
      });
    });

    it("approves a large PR on its first review, and a small PR after an incremental run", async () => {
      const large = rechecking({ changedLines: LARGE });
      expect((await run(large.h, 1)).posted).toMatchObject({ event: "APPROVE" });

      const { h } = rechecking({ changedLines: 50 });
      await run(h, 1, [finding()]);
      await fixElsewhere();
      expect((await run(h, 2, [], FIXED)).posted).toMatchObject({ event: "APPROVE" });
    });

    it("decides as before without a line count or a store that can tell", async () => {
      for (const setup of [{}, { changedLines: LARGE }]) {
        const { h } = rechecking(setup);
        if ("changedLines" in setup) delete h.runs.fullReviewsAt;
        await run(h, 1, [finding()]);
        setHeadSha(
          await commit(
            { "src/checkout.ts": `export const items = ${JSON.stringify(setup)};\n` },
            "fix in the caller",
          ),
        );
        expect((await run(h, 2, [], FIXED)).posted).toMatchObject({ event: "APPROVE" });
      }
    });

    it("says nothing of it when findings keep the run from approving anyway", async () => {
      const { h } = rechecking({ changedLines: LARGE });
      h.deps.shadow = true;
      await run(h, 1, [finding()]);
      await fixElsewhere();
      const { prepared, posted } = await run(
        h,
        2,
        [],
        [{ id: "F1", confirmed: true, reason: "Still there." }],
      );
      expect(posted).toMatchObject({ event: "REQUEST_CHANGES" });
      expect(h.runs.runs.get(prepared.runId)?.result?.decision?.holds).toEqual([]);
      expect(summary(h)).not.toContain(WAIT);
    });
  });

  // NIC-2364: `gate.fail_on: should_fix` at the base makes an open should-fix finding fail.
  describe("a repository that fails on should-fix findings", () => {
    const FAIL_ON = `${WALKTHROUGH_OFF}gate:\n  fail_on: should_fix\n`;
    const FAILS = {
      conclusion: "failure",
      title: "Changes requested: 1 should-fix finding",
    };
    const HOLDS = {
      conclusion: "neutral",
      title: "Reviewed, not approved: 1 should-fix finding",
    };
    /** A run that only decides again, as after an override or a verify run. */
    const AGAIN: WorkflowJob = {
      ...JOB,
      requested: "review",
      actor: "dev",
      claimsOnly: true,
      verifySettled: true,
    };
    const shouldFix = finding({ severity: "should_fix" });
    const checkRun = (h: ReturnType<typeof harness>) =>
      shadowRecords(h.objects, "check-run").at(-1);
    /** Commits `config` to the base branch, with the PR's change on top of it. */
    const onBase = async (config: string) => {
      await git(work, "checkout", "--quiet", "main");
      setBaseSha(await commit({ ".lgtmoose.yaml": config }, "gate"));
      await git(work, "checkout", "--quiet", "-B", "feature");
      setHeadSha(await commit({ "src/total.ts": TOTAL.replace("sum = 0", "sum = 0.0") }, "head"));
    };
    const start = () => {
      const { h } = rechecking();
      h.deps.shadow = true;
      return h;
    };

    it("requests changes and fails the check until the author's decline counts", async () => {
      await onBase(FAIL_ON);
      const h = start();
      const { prepared, posted } = await run(h, 1, [shouldFix]);
      expect(posted).toMatchObject({ event: "REQUEST_CHANGES", reviewed: true });
      expect(checkRun(h)).toMatchObject(FAILS);
      expect(h.runs.runs.get(prepared.runId)?.result?.decision).toMatchObject({
        outcome: "request_changes",
        counts: { blocking: 0, should_fix: 1, nit: 0 },
      });
      expect(JSON.parse(h.objects.get(runKeys(prepared.runId).posted) ?? "{}")).toMatchObject({
        decisionLabel: "Requires Changes",
      });
      // Its severity is what it was, so who may decline it is too.
      expect(h.findings.rows).toMatchObject([{ severity: "should_fix", status: "open" }]);

      // Deciding again, with nothing changed, says the same and posts no second review.
      const again = await run(h, 2, [], undefined, AGAIN);
      expect(again.posted).toMatchObject({ event: "REQUEST_CHANGES", reviewed: false });
      expect(checkRun(h)).toMatchObject(FAILS);

      for (const row of h.findings.rows) row.status = "declined";
      const declined = await run(h, 3, [], undefined, AGAIN);
      expect(declined.posted).toMatchObject({ event: "APPROVE", reviewed: true });
      expect(checkRun(h)).toMatchObject({ conclusion: "success" });
    });

    it("clears once a later review finds it fixed", async () => {
      // Approving is off too: the check still names the finding, which is what fails it.
      await onBase(`${FAIL_ON}  approve: false\n`);
      const h = start();
      await run(h, 1, [shouldFix]);
      expect(checkRun(h)).toMatchObject(FAILS);
      await fixElsewhere();
      const fixed = await run(
        h,
        2,
        [],
        [
          {
            id: "F1",
            confirmed: false,
            reason: "The caller adds it now.",
          },
        ],
      );
      expect(fixed.posted).toMatchObject({ event: "COMMENT" });
      expect(checkRun(h)).toMatchObject({ conclusion: "success" });
    });

    it("follows the base branch's setting at the next decision, never the PR's own", async () => {
      const h = start();
      setHeadSha(await commit({ ".lgtmoose.yaml": FAIL_ON }, "the PR's own copy"));
      expect((await run(h, 1, [shouldFix])).posted).toMatchObject({ event: "COMMENT" });
      expect(checkRun(h)).toMatchObject(HOLDS);

      const setOnBase = async (config: string) => {
        await git(work, "checkout", "--quiet", "main");
        setBaseSha(await commit({ ".lgtmoose.yaml": config }, "gate"));
        await git(work, "checkout", "--quiet", "feature");
      };
      await setOnBase(FAIL_ON);
      const on = await run(h, 2, [], undefined, AGAIN);
      expect(on.posted).toMatchObject({ event: "REQUEST_CHANGES", reviewed: true });
      expect(checkRun(h)).toMatchObject({ conclusion: "failure" });

      await setOnBase(WALKTHROUGH_OFF);
      const off = await run(h, 3, [], undefined, AGAIN);
      expect(off.posted).toMatchObject({ event: "COMMENT", reviewed: true });
      expect(checkRun(h)?.conclusion).not.toBe("failure");
    });
  });

  // NIC-1983: `gate.human_approval` at the base leaves a matching PR to a person.
  describe("a PR that needs a person's approval", () => {
    const summary = (h: ReturnType<typeof harness>) =>
      String(shadowRecords(h.objects, "summary-comment").at(-1)?.body);
    const checkRun = (h: ReturnType<typeof harness>) =>
      shadowRecords(h.objects, "check-run").at(-1);
    const events = (h: ReturnType<typeof harness>) =>
      shadowRecords(h.objects, "review").map((review) => review.event);
    /** Sets the base's `gate.human_approval`, with the PR's change on top of it. */
    const requirePerson = async (rule: string) => {
      const config = `${WALKTHROUGH_OFF}gate:\n  human_approval: ${rule}\n`;
      await git(work, "checkout", "--quiet", "main");
      setBaseSha(
        await commit({ ".lgtmoose.yaml": config, "infra/old.ts": "export {};\n" }, "gate"),
      );
      await git(work, "checkout", "--quiet", "-B", "feature");
      setHeadSha(await commit({ "src/total.ts": TOTAL.replace("sum = 0", "sum = 0.0") }, "head"));
    };

    it("comments once a push matches, and on every later run of the PR", async () => {
      await requirePerson("{ paths: ['infra/**'] }");
      const { h } = rechecking();
      h.deps.shadow = true;
      expect((await run(h, 1)).posted).toMatchObject({ event: "APPROVE" });

      // The PR turns the setting off for itself, which changes nothing: the base's counts.
      setHeadSha(
        await commit(
          { "infra/queue.ts": "export const depth = 1;\n", ".lgtmoose.yaml": WALKTHROUGH_OFF },
          "infra",
        ),
      );
      const { prepared, manifest, posted } = await run(h, 2);
      expect(manifest.review.kind).toBe("incremental");
      expect(posted).toMatchObject({ event: "COMMENT", reviewed: true });
      expect(h.runs.runs.get(prepared.runId)?.result?.decision).toMatchObject({
        outcome: "comment",
        holds: ["human_approval_required"],
      });
      const why =
        "A person needs to approve this pull request: it changes `infra/queue.ts` (`gate.human_approval.paths`).";
      expect(checkRun(h)).toMatchObject({
        conclusion: "neutral",
        title: "Approval waits for a person: no open findings",
      });
      expect(String(checkRun(h)?.summary)).toContain(why);
      expect(summary(h)).toContain(`- ${why}`);
      expect(String(shadowRecords(h.objects, "review").at(-1)?.body)).toContain(why);

      // A push to another file reviews only that one, and still sees the whole PR.
      await fixElsewhere();
      const next = await run(h, 3);
      expect(next.manifest.review.files.map((file) => file.path)).toEqual(["src/checkout.ts"]);
      expect(next.posted).toMatchObject({ event: "COMMENT", reviewed: false });

      // So does a run that reviews no code, and a full review someone asks for.
      const settled = await prepare(
        h.deps,
        { ...JOB, requested: "review", actor: "dev", claimsOnly: true, verifySettled: true },
        exec(4),
        SETTINGS,
      );
      expect(await post(h.deps, settled.runId)).toMatchObject({ event: "COMMENT" });
      const full = await run(h, 5, [], undefined, FULL_REVIEW);
      expect(full.posted).toMatchObject({ event: "COMMENT" });
      expect(events(h)).not.toContain("REQUEST_CHANGES");
      expect(events(h).filter((event) => event === "APPROVE")).toHaveLength(1);
    });

    // NIC-2000: GitHub keeps our approval past a COMMENT review.
    describe("dismissing our earlier approval", () => {
      /**
       * `rechecking`, with reviews posted live as IDs 101, 102 and so on, on "GitHub" too. `calls`
       * has each review and each dismissal, by the ID given; `github.dismiss` stands in for GitHub.
       */
      const live = (setup: Setup = {}) => {
        const { h } = rechecking(setup);
        const calls: string[] = [];
        const github = { dismiss: async (): Promise<number[]> => [] };
        const real = h.deps.github.bind(h.deps);
        let id = 100;
        h.deps.github = async (installationId) => {
          const found = await real(installationId);
          return {
            ...found,
            poster: (runId, pull) => {
              const poster = found.poster(runId, pull);
              const submit = poster.submitReview.bind(poster);
              poster.submitReview = async (ref, commitId, payload) => {
                id += 1;
                const mine = id;
                calls.push(`${payload.event} ${mine}`);
                const state = payload.event === "APPROVE" ? "APPROVED" : "COMMENTED";
                h.addReview(commitId, markerIn(payload.body), state, false, mine);
                return { ...(await submit(ref, commitId, payload)), id: mine };
              };
              poster.dismissApprovals = async (_ref, supersededBy, _diffChanged, commitId) => {
                const which = commitId === undefined ? "" : " on its commit";
                calls.push(`dismiss before ${supersededBy}${which}`);
                return github.dismiss();
              };
              return poster;
            },
          };
        };
        return { h, calls, github };
      };
      const touchInfra = async () => {
        setHeadSha(await commit({ "infra/queue.ts": "export const depth = 1;\n" }, "infra"));
      };
      const infraOnly = "{ paths: ['infra/**'] }";

      it("dismisses it after the review that leaves the PR to a person, and on a quiet run", async () => {
        await requirePerson(infraOnly);
        const { h, calls, github } = live();
        await run(h, 1);
        expect(calls).toEqual(["APPROVE 101"]);
        await touchInfra();
        github.dismiss = async () => {
          throw new DismissalError([], 101, new Error("HTTP 403: dismissals are restricted"));
        };
        const held = await run(h, 2);
        expect(held.posted).toMatchObject({ event: "COMMENT", posted: true });
        expect(calls.slice(1)).toEqual(["COMMENT 102", "dismiss before 102"]);
        expect(h.logFields).toContainEqual({
          message: "our earlier approval not dismissed",
          runId: held.prepared.runId,
          dismissed: [],
          failed: 101,
          error: "HTTP 403: dismissals are restricted",
        });
        expect(h.runs.runs.get(held.prepared.runId)?.status).toBe("succeeded");

        // Refused then, so it still stands: the next run posts no review, and tries again, twice
        // when GitHub fails for now (NIC-2203).
        const answers = [new GitHubError(502, undefined, "PUT", "/dismissals")];
        github.dismiss = async () => {
          const failure = answers.pop();
          if (failure !== undefined) throw new DismissalError([], 101, failure);
          return [101];
        };
        await fixElsewhere();
        expect((await run(h, 3)).posted).toMatchObject({ event: "COMMENT", reviewed: false });
        expect(calls.slice(3)).toEqual(["dismiss before 102", "dismiss before 102"]);
        expect(h.logs).toContain("dismissed our earlier approval");
      });

      it.each(["APPROVED", "DISMISSED"])(
        "posts over our approval of the same commit (%s) when only the config changed",
        async (state) => {
          await requirePerson("{ paths: ['docs/**'] }");
          const { h, calls } = live();
          await run(h, 1);
          const [approval] = h.reviewsOnGitHub.get(headSha) ?? [];
          if (approval !== undefined) approval.state = state;
          await git(work, "checkout", "--quiet", "main");
          const config = `${WALKTHROUGH_OFF}gate:\n  human_approval: { paths: ['src/**'] }\n`;
          setBaseSha(await commit({ ".lgtmoose.yaml": config }, "gate"));
          await git(work, "checkout", "--quiet", "feature");

          const { posted } = await run(h, 2);
          expect(posted).toMatchObject({ event: "COMMENT", posted: true });
          expect(calls.slice(1)).toEqual(["COMMENT 102", "dismiss before 102"]);
          expect(checkRun(h)).toMatchObject({
            conclusion: "neutral",
            title: "Approval waits for a person: no open findings",
          });
          expect(summary(h)).toContain("A person needs to approve this pull request");
          expect(summary(h)).not.toMatch(/approved/i);
        },
      );

      it("leaves it to the run whose review of the commit covers this one", async () => {
        await requirePerson(infraOnly);
        // A PR that matches nothing is covered by our approval, as before.
        const free = live();
        await run(free.h, 1);
        expect((await run(free.h, 2)).posted).toMatchObject({ posted: false });
        expect(free.calls).toEqual(["APPROVE 101"]);

        await touchInfra();
        const { h, calls } = live();
        const first = await run(h, 1);
        const second = await run(h, 2);
        expect(second.posted).toMatchObject({
          posted: false,
          coveredBy: reviewMarker(first.prepared.runId, true),
        });
        expect(calls).toEqual(["COMMENT 101", "dismiss before 101"]);
      });

      it("leaves an earlier commit's for a should-fix finding, and any for a superseded run", async () => {
        await requirePerson(infraOnly);
        // A should-fix finding, on a PR that matches too.
        await touchInfra();
        const other = live();
        await run(other.h, 1, [finding({ severity: "should_fix" })]);
        expect(other.calls).toEqual(["COMMENT 101", "dismiss before 101 on its commit"]);
        // The head moves before the post.
        const setup: Setup = {};
        const moved = live(setup);
        const prepared = await prepare(moved.h.deps, JOB, exec(1), SETTINGS);
        moved.h.objects.set(
          runKeys(prepared.runId).batchOutput(0),
          JSON.stringify(output({ findings: [] })),
        );
        setup.head = "f".repeat(40);
        expect(await post(moved.h.deps, prepared.runId)).toMatchObject({ posted: false });
        expect(moved.calls).toEqual([]);
      });

      it.each([
        { by: "nothing newer", newer: undefined, dismisses: true },
        { by: "a newer run that comments", newer: "COMMENT" as const, dismisses: true },
        { by: "a newer run that approves", newer: "APPROVE" as const, dismisses: false },
      ])(
        "when the post died before dismissing, its retry goes by $by, once",
        async ({ newer, dismisses }) => {
          await requirePerson(infraOnly);
          await touchInfra();
          const setup: Setup = {};
          const { h, calls, github } = live(setup);
          const prepared = await prepare(h.deps, JOB, exec(1), SETTINGS);
          h.objects.set(
            runKeys(prepared.runId).batchOutput(0),
            JSON.stringify(output({ findings: [] })),
          );
          const attempt = (id: string) =>
            post(h.deps, prepared.runId, { attempt: { id, taskArn: undefined } });
          // The task is killed as it dismisses: nothing after it runs or is saved.
          const reached = new Promise<void>((resolve) => {
            github.dismiss = () => {
              resolve();
              return new Promise<never>(() => undefined);
            };
          });
          void attempt("a1");
          await reached;
          github.dismiss = async () => [];
          calls.length = 0;
          setup.head = "f".repeat(40);
          if (newer !== undefined) {
            h.runs.newer.posted = true;
            h.runs.pr.lastReviewEvent = newer;
          }
          await attempt("a2");
          await attempt("a3");
          expect(calls).toEqual(dismisses ? ["dismiss before 101"] : []);
        },
      );
    });

    it("decides again for a person when a recheck closes the last finding", async () => {
      await requirePerson("{ paths: ['src/total.ts'] }");
      setHeadSha(await commit({ "src/total.ts": HEAD_TOTAL }, "head"));
      const { h } = rechecking();
      h.deps.shadow = true;
      const first = await run(h, 1, [finding()]);
      expect(first.posted).toMatchObject({ event: "REQUEST_CHANGES" });
      expect(summary(h)).not.toContain("A person needs to approve");
      await fixElsewhere();
      const fixed = [{ id: "F1", confirmed: false, reason: "src/checkout.ts adds the item." }];
      expect((await run(h, 2, [], fixed)).posted).toMatchObject({ event: "COMMENT" });
      expect(h.findings.rows).toMatchObject([{ status: "fixed" }]);
      expect(summary(h)).toContain("A person needs to approve this pull request");
    });

    it("matches a renamed file on its old path", async () => {
      await requirePerson("{ paths: ['infra/**'] }");
      await git(work, "mv", "infra/old.ts", "src/moved.ts");
      setHeadSha(await commit({}, "move"));
      const { h } = rechecking();
      h.deps.shadow = true;
      expect((await run(h, 1)).posted).toMatchObject({ event: "COMMENT" });
      expect(summary(h)).toContain("it changes `infra/old.ts`");
    });

    it("matches a size over the limit, or one GitHub didn't give", async () => {
      await requirePerson("{ over_lines: 300 }");
      for (const [changedLines, event] of [
        [300, "APPROVE"],
        [301, "COMMENT"],
        [undefined, "COMMENT"],
      ] as const) {
        const { h } = rechecking(changedLines === undefined ? {} : { changedLines });
        expect((await run(h, 1)).posted, String(changedLines)).toMatchObject({ event });
      }
    });

    it("waits for a large PR's full review first, then for a person", async () => {
      await requirePerson("{ over_lines: 300 }");
      const { h } = rechecking({ changedLines: 500 });
      h.deps.shadow = true;
      await run(h, 1);
      await fixElsewhere();
      await run(h, 2);
      expect(checkRun(h)).toMatchObject({
        conclusion: "action_required",
        title: "Approval waits for a full review: no open findings",
      });
      expect(summary(h)).not.toContain("A person needs to approve");
      await run(h, 3, [], undefined, FULL_REVIEW);
      expect(checkRun(h)).toMatchObject({
        conclusion: "neutral",
        title: "Approval waits for a person: no open findings",
      });
    });
  });

  // NIC-1124: a finding whose cited line is edited goes outdated; the recheck resolves its
  // thread when the edit fixed it.
  /** Someone commits the suggestion: the cited loop bound is edited to the fix. */
  const commitSuggestion = async () => {
    setHeadSha(
      await commit(
        { "src/total.ts": HEAD_TOTAL.replace("i < items.length - 1", "i <= items.length - 1") },
        "apply suggestion",
      ),
    );
  };

  it("closes a finding whose cited line was edited to the fix, replies and resolves", async () => {
    const { h, writes } = rechecking();
    await run(h, 1, [finding()]);
    await commitSuggestion();
    const { prepared, manifest, posted } = await run(
      h,
      2,
      [],
      [{ id: "F1", confirmed: false, reason: "src/total.ts line 3 now counts every item." }],
    );
    expect(manifest.recheck).toMatchObject({
      changed: ["src/total.ts"],
      targets: [{ id: "F1", findingId: "f0", outdated: true, githubCommentId: 1000 }],
    });
    const input = JSON.parse(
      h.objects.get(runKeys(prepared.runId).batchInput(manifest.recheck?.index ?? -1)) ?? "{}",
    ) as Record<string, unknown>;
    expect(input.prompt).toContain("The cited line has been edited or deleted since.");
    expect(input.prompt).toContain("+++ b/src/total.ts");
    expect(h.findings.rows).toMatchObject([{ status: "fixed" }]);
    expect(posted).toMatchObject({ event: "APPROVE" });
    expect(writes[0]).toBe("resolve PRRT_1");
    expect(writes[1]).toMatch(/^reply 1000: This looks fixed at [0-9a-f]{7}/);
  });

  it("leaves a finding whose cited line was edited without the fix outdated and unresolved", async () => {
    const { h, writes } = rechecking();
    await run(h, 1, [finding()]);
    setHeadSha(
      await commit({ "src/total.ts": HEAD_TOTAL.replace("i++", "i += 1") }, "reword the loop"),
    );
    const { manifest } = await run(
      h,
      2,
      [],
      [{ id: "F1", confirmed: true, reason: "The bound still stops one short." }],
    );
    expect(manifest.recheck).toMatchObject({ targets: [{ findingId: "f0", outdated: true }] });
    expect(h.findings.rows).toMatchObject([{ status: "outdated" }]);
    expect(writes).toEqual([]);

    // Unsure on a later run (no verdict): still outdated, still unresolved.
    setHeadSha(await commit({ "src/total.ts": HEAD_TOTAL.replace("i++", "i += 2") }, "again"));
    const { manifest: later } = await run(h, 3, [], []);
    expect(later.recheck).toMatchObject({ targets: [{ findingId: "f0", outdated: true }] });
    expect(h.findings.rows).toMatchObject([{ status: "outdated" }]);
    expect(writes).toEqual([]);
  });

  it("closes a finding outdated in an earlier run once a later commit fixes it", async () => {
    const { h, writes } = rechecking();
    await run(h, 1, [finding()]);
    setHeadSha(await commit({ "src/total.ts": HEAD_TOTAL.replace("i++", "i += 1") }, "reword"));
    await run(h, 2, [], [{ id: "F1", confirmed: true, reason: "Still one short." }]);
    expect(h.findings.rows).toMatchObject([{ status: "outdated" }]);
    setHeadSha(
      await commit(
        {
          "src/total.ts": HEAD_TOTAL.replace(
            "i < items.length - 1; i++",
            "i <= items.length - 1; i += 1",
          ),
        },
        "fix the bound",
      ),
    );
    const { manifest } = await run(
      h,
      3,
      [],
      [{ id: "F1", confirmed: false, reason: "src/total.ts line 3 now counts every item." }],
    );
    expect(manifest.recheck).toMatchObject({ targets: [{ findingId: "f0", outdated: true }] });
    expect(h.findings.rows).toMatchObject([{ status: "fixed" }]);
    expect(writes).toEqual([
      "resolve PRRT_1",
      expect.stringMatching(/^reply 1000: This looks fixed at/),
    ]);
  });

  // NIC-1769: an outdated money or security finding at should-fix or above keeps holding
  // approval until the recheck closes it, or a person resolves or declines it.
  /** Run 1 raises `raised`; run 2 rewords its cited line without the fix, and the recheck agrees. */
  const outdatedBy = async (h: ReturnType<typeof rechecking>["h"], raised: Finding) => {
    await run(h, 1, [raised]);
    setHeadSha(await commit({ "src/total.ts": HEAD_TOTAL.replace("i++", "i += 1") }, "reword"));
    const second = await run(h, 2, [], [{ id: "F1", confirmed: true, reason: "Still short." }]);
    expect(h.findings.rows).toMatchObject([{ status: "outdated" }]);
    return { ...second, summary: h.objects.get(runKeys(second.prepared.runId).posted) ?? "" };
  };

  it("keeps an outdated money should-fix finding holding approval until the recheck closes it", async () => {
    const { h, writes } = rechecking();
    const second = await outdatedBy(h, finding({ rule_category: "money", severity: "should_fix" }));
    expect(second.posted).toMatchObject({ event: "COMMENT" });
    expect(second.summary).toContain("Loop skips the last item");
    expect(writes).toEqual([]);

    // Fixed: the recheck closes it, and the PR is approved.
    setHeadSha(
      await commit(
        {
          "src/total.ts": HEAD_TOTAL.replace(
            "i < items.length - 1; i++",
            "i <= items.length - 1; i += 1",
          ),
        },
        "fix the bound",
      ),
    );
    const fixed = await run(
      h,
      3,
      [],
      [{ id: "F1", confirmed: false, reason: "src/total.ts line 3 now counts every item." }],
    );
    expect(h.findings.rows).toMatchObject([{ status: "fixed" }]);
    expect(fixed.posted).toMatchObject({ event: "APPROVE" });
  });

  it("posts a review when only the held sentence changed since the last one (NIC-1771)", async () => {
    const { h } = rechecking();
    await run(h, 1, [finding({ rule_category: "money", severity: "should_fix" })]);
    const [first] = shadowRecords(h.objects, "review");
    expect(String(first?.body)).toContain("also holds approval");
    expect(String(first?.body)).not.toContain("(outdated)");
    setHeadSha(await commit({ "src/total.ts": HEAD_TOTAL.replace("i++", "i += 1") }, "reword"));

    // Nothing new, the same COMMENT and label: only the held sentence differs, so it's posted.
    const second = await run(h, 2, [], [{ id: "F1", confirmed: true, reason: "Still short." }]);
    expect(second.posted).toMatchObject({ event: "COMMENT", findings: 0, reviewed: true });
    const posted = shadowRecords(h.objects, "review");
    expect(posted).toHaveLength(2);
    expect(String(posted[1]?.body)).toContain("(outdated)");

    // Said once: the next run with the same sentence posts none.
    setHeadSha(await commit({ "src/other.ts": "export const rate = 6;\n" }, "unrelated"));
    const third = await run(h, 3, [], [{ id: "F1", confirmed: true, reason: "Still short." }]);
    expect(third.posted).toMatchObject({ event: "COMMENT", reviewed: false });
    expect(shadowRecords(h.objects, "review")).toHaveLength(2);
  });

  it("decides again without an outdated money finding the recheck another attempt saved closed", async () => {
    const { h } = rechecking();
    await outdatedBy(h, finding({ rule_category: "money", severity: "should_fix" }));
    setHeadSha(
      await commit(
        {
          "src/total.ts": HEAD_TOTAL.replace(
            "i < items.length - 1; i++",
            "i <= items.length - 1; i += 1",
          ),
        },
        "fix the bound",
      ),
    );
    const prepared = await prepare(h.deps, JOB, exec(3), SETTINGS);
    const manifest = readManifest(h.objects.get(runKeys(prepared.runId).prepared) ?? "");
    expect(manifest.recheck?.targets).toMatchObject([{ findingId: "f0", outdated: true }]);
    // This attempt's recheck says it's still there.
    for (const batch of prepared.batches) {
      h.objects.set(
        runKeys(prepared.runId).batchOutput(batch.index),
        JSON.stringify(
          batch.index === manifest.recheck?.index
            ? {
                version: 1,
                index: batch.index,
                verdicts: [{ id: "F1", confirmed: true, reason: "Still short." }],
                transcriptKeys: [],
              }
            : output({ index: batch.index, findings: [] }),
        ),
      );
    }
    // Another attempt saved a recheck that closes it, while this one waited for the claim.
    const key = runKeys(prepared.runId).rechecks;
    const getText = h.deps.store.getText.bind(h.deps.store);
    let reads = 0;
    h.deps.store.getText = async (name) => {
      if (name === key) {
        reads += 1;
        if (reads === 2) {
          await h.deps.store.createText(
            key,
            JSON.stringify({
              version: 1,
              fixed: [
                {
                  findingId: "f0",
                  githubCommentId: 1000,
                  reason: "src/total.ts line 3 now counts every item.",
                },
              ],
            }),
          );
        }
      }
      return getText(name);
    };
    const posted = await post(h.deps, prepared.runId, offEcs("a1"));
    expect(h.logs).toContain("recheck saved by another attempt differs; deciding again from it");
    expect(h.findings.rows).toMatchObject([{ status: "fixed" }]);
    expect(posted).toMatchObject({ event: "APPROVE" });
  });

  it("stops holding approval for an outdated money finding once its file leaves the PR", async () => {
    const { h, writes } = rechecking();
    await run(h, 1, [finding({ rule_category: "money", severity: "should_fix" })]);
    // The author puts the file back as the base has it: the PR no longer changes it, so the
    // recheck never picks the finding, and nothing but a person could close it.
    setHeadSha(
      await commit(
        { "src/total.ts": TOTAL, "src/other.ts": "export const rate = 6;\n" },
        "revert the total",
      ),
    );
    const { manifest, posted } = await run(h, 2, [], []);
    expect(manifest.recheck?.targets ?? []).toEqual([]);
    expect(h.findings.rows).toMatchObject([{ status: "outdated" }]);
    expect(posted).toMatchObject({ event: "APPROVE" });
    expect(writes).toEqual([]);
  });

  it("doesn't hold approval for an outdated should-fix finding in another category", async () => {
    const { h } = rechecking();
    const second = await outdatedBy(
      h,
      finding({ rule_category: "correctness", severity: "should_fix" }),
    );
    expect(second.posted).toMatchObject({ event: "APPROVE" });
  });

  // NIC-2115: a collapsed nit is a finding with no inline comment, like any other in the body.
  describe("nits in one collapsed block (`gate.nits: collapsed`)", () => {
    const nit = finding({ severity: "nit", title: "Name the bound" });
    const sum = finding({
      severity: "should_fix",
      line: 4,
      title: "Missing price adds NaN",
      body: "An item without a price makes the sum NaN.",
      evidence: "sum += items[i].price;",
    });
    const reviews = (h: ReturnType<typeof harness>) =>
      shadowRecords(h.objects, "review") as unknown as {
        event: string;
        body: string;
        comments: { line: number }[];
      }[];
    /** A push that has the nit's file reviewed again and leaves its line (`from`) as it is. */
    const push = async (name: string, from = HEAD_TOTAL) => {
      const text = from.replace("return sum;", `return sum; // ${name}`);
      setHeadSha(await commit({ "src/total.ts": text }, name));
    };
    /** Sets `gate.nits` at the base, with the PR's change on top of it. */
    const setNits = async (nits: "inline" | "collapsed") => {
      await git(work, "checkout", "--quiet", "main");
      setBaseSha(
        await commit({ ".lgtmoose.yaml": `${WALKTHROUGH_OFF}gate: { nits: ${nits} }\n` }, nits),
      );
      await git(work, "checkout", "--quiet", "feature");
      await git(work, "rebase", "--quiet", "main");
      await push(`${nits} total`);
    };

    it("posts the nit in the body and the rest inline, with the same decision and check run", async () => {
      await setNits("inline");
      const inline = rechecking().h;
      const before = await run(inline, 1, [nit, sum]);
      await setNits("collapsed");
      const { h } = rechecking();
      const { posted } = await run(h, 1, [nit, sum]);
      expect(reviews(inline)[0]?.comments.map((comment) => comment.line)).toEqual([3, 4]);
      expect(reviews(inline)[0]?.body).not.toContain("<summary>🔵");
      expect(reviews(h)[0]?.comments.map((comment) => comment.line)).toEqual([4]);
      expect(reviews(h)[0]?.body).toContain("<summary>🔵 1 nit</summary>");
      expect(posted.event).toBe(before.posted.event);
      const check = (from: ReturnType<typeof harness>) => {
        const { conclusion, title, annotations } =
          shadowRecords(from.objects, "check-run")[0] ?? {};
        return { conclusion, title, annotations };
      };
      expect(check(h)).toEqual(check(inline));
      // Stored like a finding outside the diff: open, with no comment.
      expect(h.findings.rows).toMatchObject([
        { severity: "nit", status: "open", githubCommentId: undefined },
        { severity: "should_fix", status: "open", githubCommentId: 1000 },
      ]);
    });

    it("isn't repeated on the next push, and closes once its line is fixed", async () => {
      await setNits("collapsed");
      const { h, writes } = rechecking();
      expect((await run(h, 1, [nit])).posted).toMatchObject({ event: "APPROVE" });
      await push("second");
      await run(h, 2, [nit]);
      expect(h.findings.rows).toMatchObject([{ severity: "nit", status: "open" }]);
      expect(reviews(h).filter((review) => review.body.includes("<summary>🔵"))).toHaveLength(1);
      await push("fix", TOTAL);
      await run(h, 3, [], [{ id: "F1", confirmed: false, reason: "The loop counts every item." }]);
      expect(h.findings.rows).toMatchObject([{ status: "fixed" }]);
      // No thread, so nothing to reply in or resolve.
      expect(writes).toEqual([]);
    });

    it("leaves a nit posted inline before the setting as it is", async () => {
      await setNits("inline");
      const { h } = rechecking();
      await run(h, 1, [nit]);
      await setNits("collapsed");
      await run(h, 2, [nit]);
      expect(h.findings.rows).toMatchObject([{ status: "open", githubCommentId: 1000 }]);
      expect(reviews(h).some((review) => review.body.includes("<summary>🔵"))).toBe(false);
    });

    it("posts a nit raised again as blocking inline, once, and then replies there", async () => {
      await setNits("collapsed");
      const { h, writes } = rechecking();
      await run(h, 1, [nit]);
      await push("second");
      const { posted } = await run(h, 2, [{ ...nit, severity: "should_fix" }]);
      // Not a new finding, and already told apart from one by its comment.
      expect(posted).toMatchObject({ findings: 0, reviewed: true });
      expect(h.findings.rows).toMatchObject([{ severity: "should_fix", githubCommentId: 1000 }]);
      expect(reviews(h).at(-1)?.comments).toMatchObject([
        { line: 3, body: expect.stringMatching(/\*\*Should fix\*\*[^]*Name the bound/) },
      ]);
      expect(writes).toEqual([]);

      await push("third");
      await run(h, 3, [{ ...nit, severity: "blocking" }]);
      expect(reviews(h).at(-1)?.comments).toEqual([]);
      expect(writes).toEqual([expect.stringMatching(/^reply 1000: This now counts as/)]);
    });
  });

  describe("a finding raised again as more severe (NIC-2120)", () => {
    const loop = finding({ severity: "nit" });
    const sum = finding({
      severity: "nit",
      line: 4,
      title: "Missing price adds NaN",
      body: "An item without a price makes the sum NaN.",
      evidence: "sum += items[i].price;",
    });
    const as = (raised: Finding, severity: Finding["severity"]) => ({ ...raised, severity });
    const comments = (h: ReturnType<typeof harness>) =>
      shadowRecords(h.objects, "review").map((review) => (review.comments as unknown[]).length);
    const push = async (name: string) => {
      const text = HEAD_TOTAL.replace("return sum;", `return sum; // ${name}`);
      setHeadSha(await commit({ "src/total.ts": text }, name));
    };

    it("replies in its thread at each higher severity, and not at the same or a lower one", async () => {
      const { h, writes } = rechecking();
      await run(h, 1, [loop]);
      for (const [i, severity] of (
        ["should_fix", "blocking", "blocking", "nit"] as const
      ).entries()) {
        await push(severity + i);
        await run(h, i + 2, [as(loop, severity)]);
        if (i === 0) {
          expect(writes).toEqual([
            `reply 1000: This now counts as **should-fix**, up from nit: the review of ${headSha.slice(0, 7)} raised it again at that severity.\n\n<!-- lgtmoose:reply -->`,
          ]);
        }
      }
      expect(writes).toHaveLength(2);
      expect(writes[1]).toContain("as **blocking**, up from should-fix");
      expect(h.findings.rows).toMatchObject([{ severity: "blocking", status: "open" }]);
      // Only the first review has a comment.
      expect(comments(h).reduce((total, count) => total + count, 0)).toBe(1);
    });

    it("replies once per thread and comments once when the post fails half way", async () => {
      const setup: Setup = {};
      const { h, writes } = rechecking(setup);
      const third = finding({
        severity: "nit",
        line: 2,
        title: "Name the sum",
        evidence: "let sum",
      });
      setup.commentIds = false;
      await run(h, 1, [third]);
      setup.commentIds = true;
      await push("more");
      // A full review someone asks for: another would leave new nits on unchanged lines out.
      await run(h, 2, [loop, sum], undefined, FULL_REVIEW);
      expect(h.findings.rows.map((row) => row.githubCommentId)).toEqual([undefined, 1000, 1001]);

      await push("again");
      const before = comments(h).length;
      // The attempt dies saving its progress after the first reply went out.
      const replace = h.deps.store.replaceText.bind(h.deps.store);
      h.deps.store.replaceText = async (...args) => {
        if (writes.length === 1) throw new Error("S3 is down");
        return replace(...args);
      };
      const raised = [third, loop, sum].map((raisedNow) => as(raisedNow, "blocking"));
      await expect(run(h, 3, raised)).rejects.toThrow("S3 is down");
      h.deps.store.replaceText = replace;
      const runId = [...h.runs.runs.keys()].at(-1) ?? "";
      h.tasks.clear();
      await post(h.deps, runId);
      expect(writes.map((write) => write.slice(0, 11))).toEqual(["reply 1000:", "reply 1001:"]);
      expect(comments(h).slice(before)).toEqual([1]);
      expect(h.findings.rows.map((row) => row.githubCommentId)).toEqual([1002, 1000, 1001]);
    });

    it("doesn't fail the post when the reply does", async () => {
      const { h, writes, fail } = rechecking();
      await run(h, 1, [loop]);
      await push("again");
      fail.replies = [new Error("GitHub 502")];
      const { posted } = await run(h, 2, [as(loop, "blocking")]);
      expect(posted).toMatchObject({ event: "REQUEST_CHANGES" });
      expect(writes).toEqual([]);
      expect(h.logs).toContain("higher severity not said in the finding's thread");
    });

    it("lists one whose line isn't in the diff in the review body", async () => {
      const text = (first: string) =>
        [first, ...Array.from({ length: 30 }, (_, i) => `f(${i});`)].join("\n");
      setBaseSha(await commit({ "src/long.ts": text("a();") }, "base"));
      setHeadSha(await commit({ "src/long.ts": text("b();") }, "change"));
      const far = finding({ severity: "nit", path: "src/long.ts", line: 25, evidence: "f(23);" });
      const { h } = rechecking();
      await run(h, 1, [far]);
      setHeadSha(await commit({ "src/long.ts": text("c();") }, "again"));
      await run(h, 2, [as(far, "should_fix")]);
      const review = shadowRecords(h.objects, "review").at(-1);
      expect(review).toMatchObject({ comments: [] });
      expect(review?.body).toMatch(/src\/long\.ts`:25: 🟠 \*\*Should fix/);
    });

    it("posts nothing for one a person resolved, or in shadow mode", async () => {
      const setup: Setup = {};
      const { h, writes } = rechecking(setup);
      await run(h, 1, [loop, sum]);
      setup.threads = () => [{ resolved: true, firstCommentId: 1000, resolvedBy: "lead" }];
      await push("again");
      await run(h, 2, [as(loop, "blocking")]);
      h.deps.shadow = true;
      await push("shadow");
      await run(h, 3, [as(sum, "blocking")]);
      expect(h.findings.rows).toMatchObject([
        { severity: "nit", status: "resolved_by_human" },
        { severity: "blocking", status: "open", githubCommentId: 1001 },
      ]);
      expect(writes).toEqual([]);
      expect(
        comments(h)
          .slice(1)
          .every((count) => count === 0),
      ).toBe(true);
    });
  });

  describe("a finding whose fix is in a lockfile it names (NIC-2271)", () => {
    const LOCK = "package-lock.json";
    const NESTED = "apps/web/package.json";
    /** `left-pad` in the lockfile, from `host`, with a checksum or none. */
    const lockText = (integrity: boolean, host = "registry.npmjs.org") =>
      `${JSON.stringify(
        {
          lockfileVersion: 3,
          packages: {
            "node_modules/left-pad": {
              version: "1.3.0",
              resolved: `https://${host}/left-pad/-/left-pad-1.3.0.tgz`,
              ...(integrity ? { integrity: "sha512-abc" } : {}),
            },
          },
        },
        null,
        2,
      )}\n`;
    const manifestText = (name: string) =>
      `{\n  "name": "${name}",\n  "dependencies": { "left-pad": "1.3.0" }\n}\n`;
    const noChecksum = (overrides: Partial<Finding> = {}) =>
      finding({
        rule_category: "wiring",
        path: "package.json",
        line: 3,
        title: "The new dependency can't be installed or verified",
        body: `left-pad 1.3.0 has no GitHub release yet, so its download fails, and its entry in \`${LOCK}\` has no \`integrity\`.`,
        evidence: '"dependencies": { "left-pad": "1.3.0" }',
        ...overrides,
      });
    const gone = [{ id: "F1", confirmed: false, reason: `${LOCK} line 7 now has the checksum.` }];
    const still = [{ id: "F1", confirmed: true, reason: `${LOCK} still has no checksum.` }];
    const fixLock = async (host?: string) => {
      setHeadSha(await commit({ [LOCK]: lockText(true, host) }, "add the checksum"));
    };
    const promptOf = (
      h: ReturnType<typeof rechecking>["h"],
      { prepared, manifest }: Awaited<ReturnType<typeof run>>,
    ) => {
      const key = runKeys(prepared.runId).batchInput(manifest.recheck?.index ?? -1);
      return (JSON.parse(h.objects.get(key) ?? "{}") as { prompt?: string }).prompt ?? "";
    };

    beforeEach(async () => {
      setHeadSha(
        await commit(
          {
            "package.json": manifestText("root"),
            [NESTED]: manifestText("web"),
            [LOCK]: lockText(false),
          },
          "add left-pad",
        ),
      );
    });

    it("closes it on a push that changes only the lockfile", async () => {
      const { h } = rechecking();
      const { posted: first } = await run(h, 1, [noChecksum()]);
      expect(first).toMatchObject({ event: "REQUEST_CHANGES" });
      await fixLock();
      const second = await run(h, 2, [], gone);
      // Nothing to review: the recheck is the run's only batch, and it's shown the lockfile.
      expect(second.manifest.review.jobs).toEqual([]);
      expect(second.prepared.batches).toHaveLength(1);
      expect(second.manifest.recheck?.targets).toMatchObject([
        { findingId: "f0", related: [LOCK], lockfiles: [LOCK] },
      ]);
      expect(promptOf(h, second)).toContain('+      "integrity": "sha512-abc"');
      expect(h.findings.rows).toMatchObject([{ status: "fixed" }]);
      expect(second.posted).toMatchObject({ event: "APPROVE" });
    });

    it("keeps it open when the recheck still finds it", async () => {
      const { h } = rechecking();
      await run(h, 1, [noChecksum()]);
      await fixLock();
      const { posted } = await run(h, 2, [], still);
      expect(h.findings.rows).toMatchObject([{ status: "open" }]);
      expect(posted).toMatchObject({ event: "REQUEST_CHANGES" });
    });

    // The recheck can't see from the code that the release now exists: unsure is still there.
    it("keeps it open when the recheck can't tell", async () => {
      const { h } = rechecking();
      await run(h, 1, [noChecksum()]);
      await fixLock();
      const unsure = `${LOCK} has the checksum, but nothing here shows the release exists.`;
      const { posted } = await run(h, 2, [], [{ id: "F1", confirmed: true, reason: unsure }]);
      expect(h.findings.rows).toMatchObject([{ status: "open" }]);
      expect(posted).toMatchObject({ event: "REQUEST_CHANGES" });
    });

    it("still picks and closes it after its author resolved the thread, which didn't count", async () => {
      const setup: Setup = {};
      const { h } = rechecking(setup);
      await run(h, 1, [noChecksum()]);
      setup.threads = () => [{ resolved: true, firstCommentId: 1000, resolvedBy: "dev" }];
      const { posted: held } = await run(h, 2);
      expect(held).toMatchObject({ event: "REQUEST_CHANGES" });
      expect(h.findings.rows).toMatchObject([{ status: "open" }]);
      await fixLock();
      const { manifest, posted } = await run(h, 3, [], gone);
      expect(manifest.recheck?.targets).toMatchObject([{ findingId: "f0", lockfiles: [LOCK] }]);
      expect(h.findings.rows).toMatchObject([{ status: "fixed" }]);
      expect(posted).toMatchObject({ event: "APPROVE" });
    });

    it("keeps it open when the recheck gives no verdict", async () => {
      const { h } = rechecking();
      await run(h, 1, [noChecksum()]);
      await fixLock();
      const { posted } = await run(h, 2);
      expect(h.findings.rows).toMatchObject([{ status: "open" }]);
      expect(posted).toMatchObject({ event: "REQUEST_CHANGES" });
    });

    it("closes one on a package in another folder than the lockfile", async () => {
      const { h } = rechecking();
      await run(h, 1, [noChecksum({ path: NESTED })]);
      expect(h.findings.rows).toMatchObject([{ path: NESTED, status: "open" }]);
      await fixLock();
      const { posted } = await run(h, 2, [], gone);
      expect(h.findings.rows).toMatchObject([{ status: "fixed" }]);
      expect(posted).toMatchObject({ event: "APPROVE" });
    });

    it("closes one already stuck on a full review, with no new push", async () => {
      const { h } = rechecking();
      await run(h, 1, [noChecksum({ path: NESTED })]);
      await fixLock();
      await run(h, 2, [], still);
      expect(h.findings.rows).toMatchObject([{ status: "open" }]);
      const third = await run(h, 3, [], gone, FULL_REVIEW);
      expect(third.manifest.recheck).toMatchObject({ mode: "full" });
      expect(promptOf(h, third)).toContain('+      "integrity": "sha512-abc"');
      expect(h.findings.rows).toMatchObject([{ status: "fixed" }]);
      expect(third.posted).toMatchObject({ event: "APPROVE" });
    });

    it("closes one already stuck once it's marked fixed, with no new push", async () => {
      const { h } = rechecking();
      await run(h, 1, [noChecksum({ path: NESTED })]);
      await fixLock();
      await run(h, 2, [], still);
      const row = h.findings.rows[0];
      if (row === undefined) throw new Error("no finding");
      row.fixClaimedAt = new Date().toISOString();
      const asked: WorkflowJob = { ...JOB, requested: "review", actor: "dev", claimsOnly: true };
      const third = await run(h, 3, [], gone, asked);
      expect(third.prepared.batches).toHaveLength(1);
      expect(promptOf(h, third)).toContain('+      "integrity": "sha512-abc"');
      expect(row.status).toBe("fixed");
      expect(third.posted).toMatchObject({ event: "APPROVE" });
    });

    it("closes an outdated one on a push that changes only the lockfile", async () => {
      const { h } = rechecking();
      await run(h, 1, [noChecksum()]);
      setHeadSha(
        await commit(
          { "package.json": manifestText("root").replace('"1.3.0"', '"^1.3.0"') },
          "loosen the range",
        ),
      );
      await run(h, 2, [], still);
      expect(h.findings.rows).toMatchObject([{ status: "outdated" }]);
      await fixLock();
      await run(h, 3, [], gone);
      expect(h.findings.rows).toMatchObject([{ status: "fixed" }]);
    });

    it("never lets the lockfile clear a protected one", async () => {
      const { h } = rechecking();
      await run(h, 1, [noChecksum({ rule_category: "secrets" })]);
      await fixLock();
      const second = await run(h, 2, [], gone);
      expect(promptOf(h, second)).toContain("## Finding F1");
      expect(promptOf(h, second)).not.toContain("sha512-abc");
      expect(h.findings.rows).toMatchObject([{ status: "open" }]);
      expect(second.posted).toMatchObject({ event: "REQUEST_CHANGES" });
    });

    it.each(["real bytes", "a -diff attribute", "an outdated finding"])(
      "neither picks nor counts a binary one, nor crowds out another finding's fix (%s)",
      async (kind) => {
        const generated = Object.fromEntries(
          Array.from({ length: 30 }, (_, i) => [`src/g${i + 10}.generated.ts`, "before;\n"]),
        );
        const bytes = kind === "a -diff attribute" ? "" : "\0";
        if (bytes === "") {
          await git(work, "checkout", "--quiet", "main");
          setBaseSha(await commit({ ".gitattributes": `${LOCK} -diff\n` }, "lockfiles as binary"));
          await git(work, "checkout", "--quiet", "feature");
          await git(work, "rebase", "--quiet", "main");
        }
        setHeadSha(await commit({ ...generated, [LOCK]: bytes + lockText(false) }, "regenerate"));
        const { h } = rechecking();
        await run(h, 1, [noChecksum({ path: NESTED }), finding()]);
        expect(h.findings.rows).toHaveLength(2);
        if (kind === "an outdated finding") {
          const ranged = manifestText("web").replace('"1.3.0"', '"^1.3.0"');
          setHeadSha(await commit({ [NESTED]: ranged }, "loosen the range"));
          await run(h, 2, [], still);
          expect(h.findings.rows[0]).toMatchObject({ path: NESTED, status: "outdated" });
        }
        const large = "after;\n".repeat(600);
        setHeadSha(
          await commit(
            {
              ...Object.fromEntries(Object.keys(generated).map((path) => [path, large])),
              [LOCK]: bytes + lockText(true),
              "src/z.ts": "export const fix = 1;\n",
            },
            "fix in another file",
          ),
        );
        const second = await run(h, 3);
        expect(second.manifest.recheck?.targets).toMatchObject([{ path: "src/total.ts" }]);
        expect(promptOf(h, second)).toContain("diff --git a/src/z.ts");
      },
    );

    it("still holds approval for the lockfile's own note once it's closed", async () => {
      const { h } = rechecking();
      await run(h, 1, [noChecksum()]);
      await fixLock("packages.example.test");
      const { posted } = await run(h, 2, [], gone);
      expect(h.findings.rows).toMatchObject([{ status: "fixed" }]);
      expect(posted).toMatchObject({ event: "COMMENT" });
    });
  });

  describe("a finding on a file outside the diff (NIC-1774)", () => {
    const TYPES = "src/api/types.generated.ts";
    const CLIENT = "src/api/client.ts";
    const CLIENT_TEXT =
      'import type { Price } from "./types.generated.js";\nexport const zero: Price = 0;\n';
    /** A broken use of the generated file in a file the PR doesn't change (NIC-1767). */
    const outsideUse = finding({
      path: CLIENT,
      line: 2,
      title: "Uses a type the regenerated file removed",
      body: `\`${TYPES}\` no longer exports \`Price\`, which this line uses.`,
      evidence: "export const zero: Price = 0;",
    });

    /** Another user, in another folder, by a path alias: no import or folder relates the two. */
    const ALIASED = "web/prices.ts";
    const ALIASED_TEXT =
      'import type { Price } from "@api/types.generated";\nexport const shown: Price = 1;\n';
    /** The fix: regenerated with `Price` back. */
    const fixTypes = async () => {
      setHeadSha(
        await commit(
          { [TYPES]: "export type Cost = number;\nexport type Price = number;\n" },
          "regenerate with Price",
        ),
      );
    };
    const fixedVerdict = [{ id: "F1", confirmed: false, reason: `${TYPES} exports Price again.` }];

    /** The base has the generated file and its users; the PR regenerates it without `Price`. */
    beforeEach(async () => {
      await git(work, "checkout", "--quiet", "main");
      setBaseSha(
        await commit(
          {
            [TYPES]: "export type Price = number;\n",
            [CLIENT]: CLIENT_TEXT,
            [ALIASED]: ALIASED_TEXT,
          },
          "api types",
        ),
      );
      await git(work, "checkout", "--quiet", "feature");
      await git(work, "rebase", "--quiet", "main");
      setHeadSha(await commit({ [TYPES]: "export type Cost = number;\n" }, "regenerate"));
    });

    /** Run 1 posts the finding in the review body: open, with no inline comment. */
    const raised = async (h: ReturnType<typeof rechecking>["h"]) => {
      const { posted } = await run(h, 1, [outsideUse]);
      expect(posted).toMatchObject({ event: "REQUEST_CHANGES" });
      expect(h.findings.rows).toMatchObject([
        { path: CLIENT, status: "open", githubCommentId: undefined },
      ]);
    };

    it("keeps it standing on a push that doesn't touch the generated file", async () => {
      const { h } = rechecking();
      await raised(h);
      setHeadSha(await commit({ "lib/other.ts": "export const rate = 6;\n" }, "unrelated"));
      const { manifest, posted } = await run(h, 2);
      expect(manifest.recheck?.targets ?? []).toEqual([]);
      expect(h.findings.rows).toMatchObject([{ path: CLIENT, status: "open" }]);
      expect(posted).toMatchObject({ event: "REQUEST_CHANGES" });
    });

    it("lets the recheck close it once the generated file is fixed", async () => {
      const { h } = rechecking();
      await raised(h);
      await fixTypes();
      const { manifest, posted } = await run(h, 2, [], fixedVerdict);
      expect(manifest.recheck?.targets).toMatchObject([{ id: "F1", findingId: "f0" }]);
      expect(h.findings.rows).toMatchObject([{ status: "fixed" }]);
      expect(posted).toMatchObject({ event: "APPROVE" });
    });

    // NIC-1785: a full review reads none of the outside file, as an incremental one doesn't.
    it("lets a full review's recheck close it once the generated file is fixed", async () => {
      const { h } = rechecking();
      await raised(h);
      await fixTypes();
      const { manifest, posted } = await run(h, 2, [], fixedVerdict, FULL_REVIEW);
      expect(manifest.recheck).toMatchObject({
        mode: "full",
        targets: [{ id: "F1", findingId: "f0" }],
      });
      expect(h.findings.rows).toMatchObject([{ status: "fixed" }]);
      expect(posted).toMatchObject({ event: "APPROVE" });
    });

    it("keeps it open when a full review's recheck still finds it", async () => {
      const { h } = rechecking();
      await raised(h);
      await fixTypes();
      const { posted } = await run(
        h,
        2,
        [],
        [{ id: "F1", confirmed: true, reason: `${CLIENT} line 2 still uses Price.` }],
        FULL_REVIEW,
      );
      expect(h.findings.rows).toMatchObject([{ status: "open" }]);
      expect(posted).toMatchObject({ event: "REQUEST_CHANGES" });
    });

    it("closes a claimed one when the generated file is fixed", async () => {
      const { h } = rechecking();
      await raised(h);
      const row = h.findings.rows[0];
      if (row === undefined) throw new Error("no finding");
      row.fixClaimedAt = new Date().toISOString();
      await fixTypes();
      const { manifest, posted } = await run(h, 2, [], fixedVerdict);
      expect(manifest.recheck?.targets).toMatchObject([
        { id: "F1", findingId: "f0", fixClaimedAt: row.fixClaimedAt },
      ]);
      expect(row.status).toBe("fixed");
      expect(posted).toMatchObject({ event: "APPROVE" });
    });

    it("picks and closes one in another folder, imported by a path alias", async () => {
      const { h } = rechecking();
      await run(h, 1, [
        { ...outsideUse, path: ALIASED, evidence: "export const shown: Price = 1;" },
      ]);
      expect(h.findings.rows).toMatchObject([{ path: ALIASED, status: "open" }]);
      await fixTypes();
      const { manifest, posted } = await run(h, 2, [], fixedVerdict);
      expect(manifest.recheck?.targets).toMatchObject([{ id: "F1", findingId: "f0" }]);
      expect(h.findings.rows).toMatchObject([{ status: "fixed" }]);
      expect(posted).toMatchObject({ event: "APPROVE" });
    });

    it("closes a money one through the recheck, which names the generated file", async () => {
      const { h } = rechecking();
      const { posted: first } = await run(h, 1, [{ ...outsideUse, rule_category: "money" }]);
      expect(first).toMatchObject({ event: "REQUEST_CHANGES" });
      await fixTypes();
      const { posted } = await run(h, 2, [], fixedVerdict);
      expect(h.findings.rows).toMatchObject([{ status: "fixed" }]);
      expect(posted).toMatchObject({ event: "APPROVE" });
    });

    it("goes outdated once its file is deleted", async () => {
      const { h } = rechecking();
      await raised(h);
      await git(work, "rm", "--quiet", CLIENT);
      setHeadSha(await commit({}, "drop the client"));
      const { posted } = await run(h, 2);
      expect(h.findings.rows).toMatchObject([{ status: "outdated" }]);
      expect(posted).toMatchObject({ event: "APPROVE" });
    });

    it("goes outdated once the PR no longer changes the generated file", async () => {
      const { h } = rechecking();
      await raised(h);
      setHeadSha(await commit({ [TYPES]: "export type Price = number;\n" }, "undo the regenerate"));
      const { posted } = await run(h, 2);
      expect(h.findings.rows).toMatchObject([{ status: "outdated" }]);
      expect(posted).toMatchObject({ event: "APPROVE" });
    });

    /** Prepares run `n` and writes its batches' outputs, finding `found`, without posting. */
    const unposted = async (h: ReturnType<typeof rechecking>["h"], n: number, found: Finding[]) => {
      const prepared = await prepare(h.deps, JOB, exec(n), SETTINGS);
      for (const batch of prepared.batches) {
        h.objects.set(
          runKeys(prepared.runId).batchOutput(batch.index),
          JSON.stringify(output({ index: batch.index, findings: found })),
        );
      }
    };

    it("survives a resumed run", async () => {
      const { h } = rechecking();
      // Run 1 finds it and never posts: a push stops it.
      await unposted(h, 1, [outsideUse]);
      setHeadSha(await commit({ "lib/other.ts": "export const rate = 6;\n" }, "unrelated"));
      const { posted } = await run(h, 2);
      expect(h.findings.rows).toMatchObject([{ path: CLIENT, status: "open" }]);
      expect(posted).toMatchObject({ event: "REQUEST_CHANGES" });
    });

    it("isn't carried when the generated file was regenerated since", async () => {
      const { h } = rechecking();
      await unposted(h, 1, [outsideUse]);
      setHeadSha(
        await commit(
          { [TYPES]: "export type Cost = number;\nexport type Price = number;\n" },
          "regenerate with Price",
        ),
      );
      const { posted } = await run(h, 2);
      expect(h.findings.rows).toEqual([]);
      expect(posted).toMatchObject({ event: "APPROVE" });
    });
  });

  it("rechecks one whose cited line is back as open, without the edited-line note", async () => {
    const { h } = rechecking();
    await run(h, 1, [finding()]);
    setHeadSha(await commit({ "src/total.ts": HEAD_TOTAL.replace("i++", "i += 1") }, "reword"));
    await run(h, 2, [], [{ id: "F1", confirmed: true, reason: "Still one short." }]);
    expect(h.findings.rows).toMatchObject([{ status: "outdated" }]);
    // Reverted: the cited line is back, and something next to it changes.
    setHeadSha(
      await commit(
        { "src/total.ts": HEAD_TOTAL, "src/checkout.ts": "export const x = 1;\n" },
        "revert",
      ),
    );
    const { prepared, manifest } = await run(
      h,
      3,
      [],
      [{ id: "F1", confirmed: true, reason: "Still one short." }],
    );
    expect(manifest.recheck?.targets).toMatchObject([{ findingId: "f0" }]);
    expect(manifest.recheck?.targets[0]?.outdated).toBeUndefined();
    const input = JSON.parse(
      h.objects.get(runKeys(prepared.runId).batchInput(manifest.recheck?.index ?? -1)) ?? "{}",
    ) as Record<string, unknown>;
    expect(input.prompt).not.toContain("The cited line has been edited or deleted since.");
    expect(h.findings.rows).toMatchObject([{ status: "open" }]);
  });

  it("resolves an outdated nit that's fixed, on a full review too", async () => {
    const { h, writes } = rechecking();
    await run(h, 1, [finding({ severity: "nit", title: "Loop bound reads oddly" })]);
    await commitSuggestion();
    const { manifest } = await run(
      h,
      2,
      [],
      [{ id: "F1", confirmed: false, reason: "src/total.ts line 3 loops over every item." }],
      FULL_REVIEW,
    );
    expect(manifest.recheck).toMatchObject({
      mode: "full",
      targets: [{ findingId: "f0", severity: "nit", outdated: true }],
    });
    expect(h.findings.rows).toMatchObject([{ status: "fixed" }]);
    expect(writes).toEqual([
      "resolve PRRT_1",
      expect.stringMatching(/^reply 1000: This looks fixed at/),
    ]);
  });

  it("doesn't recheck a finding on a file the PR no longer changes", async () => {
    const { h, writes } = rechecking();
    await run(h, 1, [finding()]);
    // The base takes the PR's change and the PR merges it: the PR no longer changes the file,
    // though the cited line is still there. Nothing reviews the file, so nothing could close it.
    await git(work, "checkout", "--quiet", "main");
    setBaseSha(await commit({ "src/total.ts": HEAD_TOTAL }, "take the fix on main"));
    await git(work, "checkout", "--quiet", "feature");
    await git(work, "merge", "--quiet", "--no-edit", "main");
    setHeadSha(
      await commit(
        { "src/checkout.ts": "export const items = (all: Item[]) => [...all, { price: 0 }];\n" },
        "caller",
      ),
    );
    const { manifest } = await run(
      h,
      2,
      [],
      [{ id: "F1", confirmed: false, reason: "src/checkout.ts line 1 fixes it." }],
    );
    expect(manifest.review.files.map((file) => file.path)).not.toContain("src/total.ts");
    expect(manifest.recheck).toBeUndefined();
    expect(h.findings.rows[0]?.status).not.toBe("fixed");
    expect(writes).toEqual([]);
  });

  it("keeps a protected finding open on a full review after a force-push dropped its commit", async () => {
    const { h, writes } = rechecking();
    await run(h, 1, [
      finding({ rule_category: "authz", title: "Total is computed for any caller" }),
    ]);
    // Rebased onto the base again: the commit it was raised at isn't in head's history, so its
    // diff to head would hold whatever the rebase brought in.
    await git(work, "reset", "--quiet", "--hard", baseSha);
    setHeadSha(
      await commit(
        {
          "src/total.ts": `${HEAD_TOTAL}// rebased\n`,
          "src/checkout.ts": "export const guarded = (user: User) => user.admin;\n",
        },
        "rebased",
      ),
    );
    const { manifest } = await run(
      h,
      2,
      [],
      [{ id: "F1", confirmed: false, reason: "src/checkout.ts line 1 checks the caller." }],
      FULL_REVIEW,
    );
    expect(manifest.recheck).toMatchObject({ mode: "full", targets: [{ related: [] }] });
    expect(h.logs).toContain(
      "protected finding can't close on this run: its commit isn't in head's history",
    );
    expect(h.findings.rows[0]?.status).not.toBe("fixed");
    expect(writes).toEqual([]);
  });

  it("keeps a full review's fix in the recheck's diff ahead of many unrelated files", async () => {
    const { h } = rechecking();
    await run(h, 1, [finding()]);
    // About 100 unrelated files that sort ahead of the fix, far more diff than the budget.
    const filler = "export const filler = [\n" + '  "0123456789abcdef",\n'.repeat(60) + "];\n";
    const unrelated = Object.fromEntries(
      Array.from({ length: 100 }, (_, i) => [`lib/a${String(i).padStart(3, "0")}.ts`, filler]),
    );
    setHeadSha(
      await commit(
        {
          ...unrelated,
          "src/checkout.ts": "export const items = (all: Item[]) => [...all, { price: 0 }];\n",
        },
        "a big change and the fix",
      ),
    );
    const { prepared, manifest } = await run(
      h,
      2,
      [],
      [{ id: "F1", confirmed: true, reason: "Still there." }],
      FULL_REVIEW,
    );
    expect(manifest.recheck?.changed[0]).toMatch(/^lib\//);
    const input = JSON.parse(
      h.objects.get(runKeys(prepared.runId).batchInput(manifest.recheck?.index ?? -1)) ?? "{}",
    ) as Record<string, unknown>;
    expect(input.prompt).toContain("+++ b/src/checkout.ts");
    expect(input.prompt).toContain("the rest of the diff is left out");
  });

  it("tells a full review's recheck that a fix must come after each finding's commit", async () => {
    const { h } = rechecking();
    await run(h, 1, [finding()]);
    await fixElsewhere();
    const { prepared, manifest } = await run(
      h,
      2,
      [],
      [{ id: "F1", confirmed: true, reason: "Still there." }],
      FULL_REVIEW,
    );
    const input = JSON.parse(
      h.objects.get(runKeys(prepared.runId).batchInput(manifest.recheck?.index ?? -1)) ?? "{}",
    ) as Record<string, unknown>;
    expect(input.prompt).toContain("only a change made after that commit can be its fix");
  });

  it("doesn't recheck without the store's support", async () => {
    const plain = harness({ commentIds: true });
    await run(plain, 1, [finding()]);
    setHeadSha(await commit({ "src/checkout.ts": "export const later = 1;\n" }, "later"));
    const { manifest } = await run(plain, 2);
    expect(manifest.recheck).toBeUndefined();
  });
});
