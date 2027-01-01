/** A PR's later runs: what they carry over, explain and judge. */
import { budgetsSchema } from "@lgtmoose/config";
import type { Finding } from "@lgtmoose/core";
import {
  type BatchOutput,
  type HeadChecks,
  headKeys,
  type PullComment,
  runKeys,
} from "@lgtmoose/pipeline";
import { GitHubError, type Poster } from "@lgtmoose/poster";
import { THREAD_NOT_RESOLVED } from "@lgtmoose/summary";
import { beforeEach, describe, expect, it } from "vitest";
import type { WorkflowJob } from "./job.js";
import { GraphQlError, type ReviewThread } from "./threads.js";
import { post, reasonTitle } from "./post.js";
import { prepare, readManifest, RESUME_RUNS, type RunManifest } from "./prepare.js";
import { SPEND_CAP_TITLE } from "./spend.js";
import {
  baseSha,
  commit,
  EXECUTION,
  finding,
  git,
  harness,
  HEAD_TOTAL,
  headSha,
  HOOK_TIMEOUT,
  JOB,
  liveCheckRuns,
  memoryChecksWaits,
  memorySpend,
  output,
  remote,
  RUN_ID,
  setBaseSha,
  setHeadSha,
  SETTINGS,
  type Setup,
  shadowRecords,
  TOTAL,
  useRepository,
  work,
} from "./testing/workflow-harness.js";

useRepository();

// Each test makes several real clones and pushes: give them room on a loaded machine.
describe("later runs", { timeout: 30_000 }, () => {
  const OTHER = "export const rate = 2;\n";
  const exec = (n: number) => `${EXECUTION}-${n}`;

  /** The PR also changes src/other.ts; returns the new head. */
  async function addOther(text = "export const rate = 3;\n"): Promise<string> {
    setHeadSha(await commit({ "src/other.ts": text }, "other"));
    return headSha;
  }

  /** Prepares and posts run `n` with these findings for each batch. */
  async function review(h: ReturnType<typeof harness>, n: number, found: Finding[] = []) {
    const prepared = await prepare(h.deps, JOB, exec(n), SETTINGS);
    for (const batch of prepared.batches) {
      h.objects.set(
        runKeys(prepared.runId).batchOutput(batch.index),
        JSON.stringify(output({ index: batch.index, findings: found })),
      );
    }
    return { prepared, posted: await post(h.deps, prepared.runId) };
  }

  const promptOf = (h: ReturnType<typeof harness>, id: string, index = 0) =>
    (JSON.parse(h.objects.get(runKeys(id).batchInput(index)) ?? "{}") as { prompt?: string })
      .prompt ?? "";
  const reviews = (h: ReturnType<typeof harness>) => shadowRecords(h.objects, "review").length;

  beforeEach(async () => {
    // The base has src/other.ts too, so the PR modifies it.
    await git(work, "checkout", "--quiet", "main");
    setBaseSha(await commit({ "src/other.ts": OTHER }, "base other"));
    await git(work, "checkout", "--quiet", "feature");
    await git(work, "rebase", "--quiet", "main");
    await git(work, "push", "--quiet", "--force", "--all", "origin");
    setHeadSha(await git(work, "rev-parse", "HEAD"));
  }, HOOK_TIMEOUT);

  it("shows the verification plan where the repo opted in, the same for the head (NIC-1242)", async () => {
    await git(work, "checkout", "--quiet", "main");
    setBaseSha(await commit({ ".lgtmoose.yaml": "verify_plan:\n  enabled: true\n" }, "opt in"));
    await git(work, "checkout", "--quiet", "feature");
    await git(work, "rebase", "--quiet", "main");
    await git(work, "push", "--quiet", "--force", "--all", "origin");
    setHeadSha(await git(work, "rev-parse", "HEAD"));
    const h = harness();
    const manifestOf = (runId: string) =>
      readManifest(h.objects.get(runKeys(runId).prepared) ?? "");
    const plan = {
      scenarios: [
        {
          goal: "The total counts every item",
          steps: ["Call total() with three items"],
          expected: "The sum of all three prices",
          test: "src/total.test.ts > sums every item",
        },
      ],
    };

    const first = await prepare(h.deps, JOB, exec(1), SETTINGS);
    const index = manifestOf(first.runId).verifyPlan?.index;
    expect(index).toBeDefined();
    expect(first.batches.map((batch) => batch.index)).toContain(index);
    const input = JSON.parse(h.objects.get(runKeys(first.runId).batchInput(index ?? -1)) ?? "{}");
    expect(input).toMatchObject({ role: "plan", tier: "fast" });
    expect(input.prompt).toContain('- modified "src/total.ts"');
    for (const batch of first.batches) {
      h.objects.set(
        runKeys(first.runId).batchOutput(batch.index),
        JSON.stringify(
          batch.index === index
            ? { version: 1, index, plan, transcriptKeys: [] }
            : output({ index: batch.index, findings: [] }),
        ),
      );
    }
    // Advice only: the plan doesn't change the decision.
    expect(await post(h.deps, first.runId)).toMatchObject({ event: "APPROVE" });
    const summary = String(shadowRecords(h.objects, "summary-comment").at(-1)?.body);
    expect(summary).toContain("### How to verify (suggested plan)");
    expect(summary).toContain("The total counts every item");

    // A later run at this head reuses it, and has no planner batch; so does one only for replies.
    for (const [n, job] of [
      [2, JOB],
      [3, { ...JOB, requested: "replies" as const }],
    ] as const) {
      const again = await prepare(h.deps, job, exec(n), SETTINGS);
      expect(again.superseded).toBe(false);
      expect(manifestOf(again.runId).verifyPlan).toEqual({ plan });
      expect(again.batches.map((batch) => batch.index)).not.toContain(index);
    }
  });

  describe("the walkthrough (NIC-1641)", () => {
    async function turnOn() {
      await git(work, "checkout", "--quiet", "main");
      setBaseSha(
        await commit({ ".lgtmoose.yaml": "walkthrough:\n  enabled: true\n" }, "walkthrough"),
      );
      await git(work, "checkout", "--quiet", "feature");
      await git(work, "rebase", "--quiet", "main");
      await git(work, "push", "--quiet", "--force", "--all", "origin");
      setHeadSha(await git(work, "rev-parse", "HEAD"));
    }
    const walkthrough = {
      summary: "Fixes the loop bound.",
      groups: [{ area: "Math", files: ["src/total.ts", "src/gone.ts"], change: "The bound." }],
    };

    /** Prepares run `n`, writes `answer` as the walkthrough's output (none: no output), posts. */
    async function walked(h: ReturnType<typeof harness>, n: number, answer?: unknown) {
      const prepared = await prepare(h.deps, JOB, exec(n), SETTINGS);
      const manifest = readManifest(h.objects.get(runKeys(prepared.runId).prepared) ?? "");
      for (const batch of prepared.batches) {
        if (batch.index === manifest.walkthrough?.index && answer === undefined) continue;
        h.objects.set(
          runKeys(prepared.runId).batchOutput(batch.index),
          JSON.stringify(
            batch.index === manifest.walkthrough?.index
              ? { version: 1, index: batch.index, walkthrough: answer, transcriptKeys: [] }
              : output({ index: batch.index, findings: [] }),
          ),
        );
      }
      const posted = await post(h.deps, prepared.runId);
      const summary = String(shadowRecords(h.objects, "summary-comment").at(-1)?.body);
      return { prepared, manifest, posted, summary };
    }

    it("runs on a full review, after every other batch, and not on an incremental one", async () => {
      await turnOn();
      const h = harness();

      const first = await walked(h, 1, walkthrough);
      const index = first.manifest.walkthrough?.index;
      expect(index).toBe(Math.max(...first.manifest.review.jobs.map((job) => job.index)) + 1);
      expect(first.prepared.batches.map((batch) => batch.index)).toContain(index);
      const input = JSON.parse(
        h.objects.get(runKeys(first.prepared.runId).batchInput(index ?? -1)) ?? "{}",
      );
      expect(input).toMatchObject({ role: "walkthrough", tier: "fast" });
      expect(input.prompt).toContain('modified +1 -1 "src/total.ts"');
      // Advice only, with only the PR's files.
      expect(first.posted).toMatchObject({ event: "APPROVE", complete: true });
      expect(first.summary).toContain("<summary>Walkthrough</summary>");
      expect(first.summary).toContain("Fixes the loop bound.");
      expect(first.summary).not.toContain("src/gone.ts");

      await addOther();
      const second = await walked(h, 2, walkthrough);
      expect(second.manifest.review.kind).toBe("incremental");
      expect(second.manifest.walkthrough).toBeUndefined();
      expect(second.summary).not.toContain("Walkthrough");
    });

    it("posts the review without one that failed or doesn't validate", async () => {
      await turnOn();
      const h = harness();
      const failed = await walked(h, 1);
      expect(failed.manifest.walkthrough).toBeDefined();
      expect(failed.posted).toMatchObject({ event: "APPROVE", complete: true });
      expect(failed.summary).not.toContain("Walkthrough");

      const invalid = await walked(harness(), 2, { summary: "", groups: [] });
      expect(invalid.manifest.walkthrough).toBeDefined();
      expect(invalid.posted).toMatchObject({ event: "APPROVE", complete: true });
      expect(invalid.summary).not.toContain("Walkthrough");
    });

    it("is dropped quietly when a spend cap fits only the review", async () => {
      await turnOn();
      const h = harness();
      const spend = memorySpend({ averageBatchUsd: 1 });
      h.deps.spend = {
        store: spend.store,
        budgets: budgetsSchema.parse({ perPullRequest: { costPerDayUsd: 1 } }),
      };
      const capped = await walked(h, 1, walkthrough);
      expect(capped.prepared.batches).toEqual([{ index: capped.manifest.review.jobs[0]?.index }]);
      expect(capped.manifest.walkthrough).toBeUndefined();
      // Only the walkthrough was left out: the review isn't a capped one, and says nothing.
      expect(capped.manifest.spendCap).toBeUndefined();
      expect(spend.capped.size).toBe(0);
      expect(capped.posted).toMatchObject({ event: "APPROVE", complete: true });
      expect(capped.summary).not.toContain("Walkthrough");
    });
  });

  describe("verify-plan (NIC-1284)", () => {
    const plan = {
      scenarios: [
        {
          goal: "The total counts every item, cc @team",
          steps: ["Call total() with three items"],
          expected: "The sum of all three prices",
          test: "src/total.test.ts > sums every item",
        },
      ],
    };
    const asked: WorkflowJob = { ...JOB, requested: "verify_plan", actor: "author" };

    async function optIn() {
      await git(work, "checkout", "--quiet", "main");
      setBaseSha(await commit({ ".lgtmoose.yaml": "verify_plan:\n  enabled: true\n" }, "opt in"));
      await git(work, "checkout", "--quiet", "feature");
      await git(work, "rebase", "--quiet", "main");
      await git(work, "push", "--quiet", "--force", "--all", "origin");
      setHeadSha(await git(work, "rev-parse", "HEAD"));
    }

    /** The comments posted on the PR's conversation. */
    function comments(h: ReturnType<typeof harness>): string[] {
      const posted: string[] = [];
      const github = h.deps.github.bind(h.deps);
      h.deps.github = async (installationId) => ({
        ...(await github(installationId)),
        conversation: {
          reply: async () => {
            throw new Error("no thread replies");
          },
          comment: async (_target, body) => {
            posted.push(body);
          },
          resolveThread: async () => {},
        },
      });
      return posted;
    }

    /** Prepares run `n` for `job`, gives each planner batch `plan`, and posts. */
    async function planned(h: ReturnType<typeof harness>, n: number, job: WorkflowJob = asked) {
      const prepared = await prepare(h.deps, job, exec(n), SETTINGS);
      const manifest = readManifest(h.objects.get(runKeys(prepared.runId).prepared) ?? "");
      for (const batch of prepared.batches) {
        h.objects.set(
          runKeys(prepared.runId).batchOutput(batch.index),
          JSON.stringify(
            batch.index === manifest.verifyPlan?.index
              ? { version: 1, index: batch.index, plan, transcriptKeys: [] }
              : output({ index: batch.index, findings: [] }),
          ),
        );
      }
      return { prepared, manifest, posted: await post(h.deps, prepared.runId) };
    }

    it("makes the plan when the head has none, posts it, and reviews nothing", async () => {
      await optIn();
      const h = harness();
      const posted = comments(h);

      const first = await planned(h, 1);

      // Only the planner batch: no review, so no decision and no check run.
      expect(first.manifest.conversationOnly).toBe(true);
      expect(first.manifest.review.jobs).toEqual([]);
      const index = first.manifest.verifyPlan?.index;
      expect(index).toBeDefined();
      expect(first.prepared.batches.map((batch) => batch.index)).toEqual([index]);
      expect(first.posted).toMatchObject({ posted: false, reviewed: false });
      expect(shadowRecords(h.objects, "check-run")).toEqual([]);
      expect(shadowRecords(h.objects, "summary-comment")).toEqual([]);
      expect(reviews(h)).toBe(0);
      expect(h.runs.pr.lastReviewedSha).toBeUndefined();
      // Rendered as the summary renders it: a plan, escaped.
      expect(posted).toHaveLength(1);
      expect(posted[0]).toContain(`Verification plan for ${headSha.slice(0, 7)}.`);
      expect(posted[0]).toContain("### How to verify (suggested plan)");
      expect(posted[0]).toContain("Nothing here was run");
      expect(posted[0]).toContain("\\@\u2060team");
      // Kept for the head: the review that follows shows the same plan, and makes none.
      expect(h.objects.get(headKeys("acme/shop", 7, headSha).verifyPlan)).toBeDefined();
      const review = await planned(h, 2, JOB);
      expect(review.manifest.verifyPlan).toEqual({ plan });
      const summary = String(shadowRecords(h.objects, "summary-comment").at(-1)?.body);
      const section = posted[0]?.slice(posted[0].indexOf("### How to verify")) ?? "";
      expect(section).not.toBe("");
      expect(summary).toContain(section.slice(0, section.lastIndexOf("\n\n<!--")));
    });

    it("reuses the plan stored for the head, with no planner batch", async () => {
      await optIn();
      const h = harness();
      const posted = comments(h);
      await planned(h, 1, JOB);
      const stored = h.objects.get(headKeys("acme/shop", 7, headSha).verifyPlan);
      expect(stored).toBeDefined();

      const again = await planned(h, 2);

      expect(again.manifest.verifyPlan).toEqual({ plan });
      expect(again.prepared.batches).toEqual([]);
      expect(posted).toHaveLength(1);
      expect(posted[0]).toContain("The total counts every item");
      expect(h.objects.get(headKeys("acme/shop", 7, headSha).verifyPlan)).toBe(stored);
    });

    it("takes no pending replies or explains: they're left to the runs that answer them", async () => {
      await optIn();
      const h = harness();
      const posted = comments(h);
      let taken = 0;
      h.deps.replies = {
        add: async () => true,
        take: async () => {
          taken += 1;
          return [];
        },
        finish: async () => {},
        failed: async () => {},
      };

      const { manifest, prepared } = await planned(h, 1);

      expect(taken).toBe(0);
      expect(prepared.batches.map((batch) => batch.index)).toEqual([manifest.verifyPlan?.index]);
      expect(posted).toEqual([expect.stringContaining("Verification plan for")]);
    });

    it("says why it made no plan when a spend cap stops it, or the head moved on", async () => {
      await optIn();
      const h = harness();
      const posted = comments(h);
      // Capped, though the head's last run didn't say so: the plan is all this run would post.
      const spend = memorySpend({ monthUsd: 10 });
      h.deps.spend = { store: spend.store, budgets: budgetsSchema.parse({ monthlyUsd: 10 }) };
      const capped = await prepare(h.deps, asked, exec(1), SETTINGS);
      expect(capped).toMatchObject({ superseded: true, batches: [] });
      expect(h.runs.runs.get(capped.runId)).toMatchObject({
        status: "turned_away",
        turnedAway: "spend_cap",
        turnedAwayRequested: "verify_plan",
      });
      expect(posted).toEqual([
        expect.stringContaining(
          `No verification plan was made for ${headSha.slice(0, 7)}: a spend cap was reached.`,
        ),
      ]);

      const moved = harness();
      const said = comments(moved);
      const old = "d".repeat(40);
      const stale = await prepare(moved.deps, { ...asked, headSha: old }, exec(2), SETTINGS);
      expect(stale).toMatchObject({ superseded: true, batches: [] });
      expect(said).toEqual([
        expect.stringContaining(
          `No verification plan was made for ${old.slice(0, 7)}: the pull request moved on to ${headSha.slice(0, 7)}.`,
        ),
      ]);
    });

    it("says why its planner batch was left out, as prepare recorded it, or neutrally", async () => {
      await optIn();
      const cases = [
        { skipped: "spend_cap", says: "a spend cap was reached." },
        {
          skipped: "author_budget",
          says: "the author's model credentials had no room left for the planner this run.",
        },
        { skipped: undefined, says: "the planner wasn't run this time." },
      ] as const;
      for (const [n, { skipped, says }] of cases.entries()) {
        const h = harness();
        const posted = comments(h);
        const prepared = await prepare(h.deps, asked, exec(n + 1), SETTINGS);
        const key = runKeys(prepared.runId).prepared;
        // As if the caps or the author's budget had kept the planner batch back.
        const manifest = readManifest(h.objects.get(key) ?? "");
        delete manifest.verifyPlan;
        h.objects.set(
          key,
          JSON.stringify(
            skipped === undefined ? manifest : { ...manifest, verifyPlanSkipped: skipped },
          ),
        );
        await post(h.deps, prepared.runId);
        expect(posted).toEqual([
          expect.stringContaining(
            `No verification plan was made for ${headSha.slice(0, 7)}: ${says}`,
          ),
        ]);
        expect(posted[0]).not.toContain(skipped === undefined ? "spend cap" : "wasn't run");
      }
    });

    it("plans with the linked tickets' text, as a review does, and checks none", async () => {
      await optIn();
      const h = harness();
      comments(h);
      const github = h.deps.github.bind(h.deps);
      h.deps.github = async (installationId) => {
        const client = await github(installationId);
        const { reader } = client;
        return {
          ...client,
          reader: {
            ...reader,
            pull: async (target) => ({
              ...(await reader.pull(target)),
              association: "MEMBER",
              repoPrivate: true,
            }),
          },
        };
      };
      h.deps.tickets = {
        provider: {
          name: "Linear",
          find: () => [{ key: "ENG-7", source: "title" as const }],
          fetch: async (key) => ({
            key,
            title: "Totals count every item",
            description: "A cart of three items totals all three.",
            url: "https://linear.app/acme/issue/ENG-7",
            updatedAt: "2026-11-01T00:00:00.000Z",
            comments: [],
            children: [],
          }),
        },
        maxPerPullRequest: 2,
      };

      const { prepared, manifest } = await planned(h, 1);

      // Only the planner batch: no ticket checker, no ticket section.
      expect(prepared.batches.map((batch) => batch.index)).toEqual([manifest.verifyPlan?.index]);
      expect(manifest.tickets).toBeUndefined();
      const input = h.objects.get(
        runKeys(prepared.runId).batchInput(manifest.verifyPlan?.index ?? -1),
      );
      expect(input).toContain("A cart of three items totals all three.");
    });

    it("says why there's no plan on a repo that hasn't opted in, running nothing", async () => {
      const h = harness();
      const posted = comments(h);

      const { manifest, prepared, posted: result } = await planned(h, 1);

      expect(manifest.verifyPlan).toBeUndefined();
      expect(prepared.batches).toEqual([]);
      expect(result).toMatchObject({ reviewed: false });
      expect(posted).toEqual([expect.stringContaining("Verification plans are off")]);
      expect(shadowRecords(h.objects, "check-run")).toEqual([]);
    });
  });

  it("reviews only the files changed since the last review", async () => {
    const h = harness();
    await addOther();
    await review(h, 1);
    const first = headSha;
    setHeadSha(await commit({ "src/other.ts": "export const rate = 4;\n" }, "again"));

    const { prepared } = await review(h, 2);

    expect(h.runs.runs.get(prepared.runId)).toMatchObject({ kind: "incremental", fromSha: first });
    expect(promptOf(h, prepared.runId)).toContain("src/other.ts");
    expect(promptOf(h, prepared.runId)).not.toContain("src/total.ts");
  });

  // NIC-2327
  it("shows a push that only makes a file executable, with no batch to review it", async () => {
    const h = harness();
    const summary = () => String(shadowRecords(h.objects, "summary-comment").at(-1)?.body);
    await review(h, 1);
    expect(summary()).not.toContain("File modes");

    await git(work, "update-index", "--chmod=+x", "src/total.ts");
    await git(work, "commit", "--quiet", "-m", "mode");
    await git(work, "push", "--quiet", "origin", "HEAD");
    setHeadSha(await git(work, "rev-parse", "HEAD"));
    const { prepared, posted } = await review(h, 2);
    expect(prepared.batches).toEqual([]);
    expect(posted).toMatchObject({ posted: true, event: "APPROVE" });
    expect(summary()).toContain("- `src/total.ts` is now executable");
  });

  it("cuts a title's reason to one plain line that fits GitHub's limit (NIC-1647)", () => {
    expect(reasonTitle("Changes requested", { text: "check `a`\nfailed\u202e", others: 1 })).toBe(
      "Changes requested: check 'a' failed (and 1 more reason)",
    );
    const long = reasonTitle("Reviewed, not approved", { text: "word ".repeat(100), others: 12 });
    expect(long.length).toBeLessThanOrEqual(255);
    expect(long).toMatch(/word… \(and 12 more reasons\)$/);
    // With the open findings' counts when they fit whole (NIC-2089).
    const nit = { blocking: 0, should_fix: 0, nit: 1 };
    expect(reasonTitle("Changes requested", { text: "check a failed", others: 1 }, nit)).toBe(
      "Changes requested: check a failed (and 1 more reason) · 1 nit",
    );
    const most = { text: "x".repeat(300), others: 12 };
    const many = { blocking: 0, should_fix: 100, nit: 100 };
    expect(reasonTitle("Changes requested", most, many)).toBe(
      reasonTitle("Changes requested", most),
    );
  });

  // NIC-1639: the summary, the review body and the check run lead with the decision and counts,
  // and an incremental run says it read only the changes since the last reviewed commit.
  it("says what each run covered, with the open findings' counts", async () => {
    const h = harness();
    await addOther();
    const { prepared: one } = await review(h, 1, [finding()]);
    const full = `**Changes requested** · 1 blocking finding · reviewed the whole PR (`;
    const summaryOf = () => String(shadowRecords(h.objects, "summary-comment").at(-1)?.body);
    expect(summaryOf()).toContain(`## LGTMoose review\n\n${full}`);
    const [firstReview] = shadowRecords(h.objects, "review");
    expect(String(firstReview?.body)).toMatch(
      /^\*\*Changes requested\*\* · 1 blocking finding · reviewed the whole PR \(\d+ files\)\n\nLGTMoose found problems that should be fixed before merging\./,
    );
    expect(shadowRecords(h.objects, "check-run").at(-1)).toMatchObject({
      title: "Changes requested: 1 blocking finding",
    });
    const first = headSha;
    setHeadSha(await commit({ "src/other.ts": "export const rate = 4;\n" }, "again"));

    const { prepared } = await review(h, 2);

    const manifest = JSON.parse(
      h.objects.get(runKeys(prepared.runId).prepared) ?? "",
    ) as RunManifest;
    expect(manifest.fromSha).toBe(first);
    expect(JSON.parse(h.objects.get(runKeys(one.runId).prepared) ?? "")).not.toHaveProperty(
      "fromSha",
    );
    expect(summaryOf()).toContain(
      `**Changes requested** · 1 blocking finding · reviewed the changes since \`${first.slice(0, 12)}\` (1 of 2 files)`,
    );
    expect(summaryOf()).toContain("Only the files whose changes moved since the last review");
    expect(shadowRecords(h.objects, "check-run").at(-1)).toMatchObject({
      title: "Changes requested: 1 blocking finding",
    });
  });

  it("posts no review when nothing new is found, but records the head and keeps the decision", async () => {
    const h = harness();
    await addOther();
    const { posted: first } = await review(h, 1, [finding()]);
    expect(first).toMatchObject({ event: "REQUEST_CHANGES", reviewed: true });
    setHeadSha(await commit({ "src/other.ts": "export const rate = 5;\n" }, "unrelated"));

    const { posted } = await review(h, 2);

    // The loop finding's line is untouched, so it stays open and still requests changes.
    expect(posted).toMatchObject({ event: "REQUEST_CHANGES", findings: 0, reviewed: false });
    expect(reviews(h)).toBe(1);
    expect(h.runs.pr).toMatchObject({ lastReviewedSha: headSha, statusLabel: expect.any(String) });
    expect(shadowRecords(h.objects, "summary-comment")).toHaveLength(2);
    expect(h.findings.rows).toMatchObject([{ status: "open" }]);
    // Both runs record what they decided (NIC-1145), the quiet one too, though it posted no
    // review: the first with its review, the second with none.
    const results = [...h.runs.runs.values()].map((run) => run.result);
    expect(results).toEqual([
      expect.objectContaining({
        review: expect.objectContaining({ event: "REQUEST_CHANGES" }),
        decision: {
          outcome: "request_changes",
          counts: { blocking: 1, should_fix: 0, nit: 0 },
          holds: [],
        },
      }),
      expect.objectContaining({
        review: undefined,
        decision: {
          outcome: "request_changes",
          counts: { blocking: 1, should_fix: 0, nit: 0 },
          holds: [],
        },
      }),
    ]);
  });

  it("posts a review on the first live run even when a shadow run recorded the same decision (NIC-1141)", async () => {
    const h = harness();
    await addOther();
    // Shadow mode: the decision and label are recorded, but nothing is on GitHub.
    h.deps.shadow = true;
    const { posted: first } = await review(h, 1);
    expect(first).toMatchObject({ event: "APPROVE", reviewed: true });
    expect(h.runs.pr.reviewLive).toBeUndefined();
    setHeadSha(await commit({ "src/other.ts": "export const rate = 5;\n" }, "unrelated"));

    // Live, same decision and label: it posts its own review, since the recorded one never was.
    h.deps.shadow = false;
    const { posted } = await review(h, 2);
    expect(posted).toMatchObject({ event: "APPROVE", reviewed: true });
    expect(reviews(h)).toBe(2);
    // From then on the record is GitHub's, and quiet runs go by it as before (the test above).
    expect(h.runs.pr.reviewLive).toBe(true);
  });

  describe("explain answered by the explainer", () => {
    function withExplain(h: ReturnType<typeof harness>, kind: "explain" | "explain_pr") {
      const writes: string[] = [];
      const marked: Record<string, string[]> = {};
      let pending = true;
      // The run that took it (NIC-1210): no other run takes it.
      let claimedBy: string | undefined;
      h.deps.replies = {
        add: async () => true,
        take: async ({ runId }, _limit, what) => {
          const row = h.findings.rows[0];
          if (what !== "explain" || !pending || row === undefined) return [];
          if (claimedBy !== undefined && claimedBy !== runId) return [];
          claimedBy = runId;
          return [
            {
              id: "x1",
              findingId: row.id,
              commentId: 777,
              author: "dev",
              body: "@lgtmoose explain",
              attempts: 0,
              kind,
            },
          ];
        },
        finish: async (ids, status) => {
          if (ids.length > 0) pending = false;
          marked[status] = [...(marked[status] ?? []), ...ids];
        },
        failed: async () => {},
      };
      const github = h.deps.github.bind(h.deps);
      h.deps.github = async (installationId) => ({
        ...(await github(installationId)),
        conversation: {
          reply: async (_target, root, body) => {
            writes.push(`reply ${root}: ${body}`);
          },
          comment: async (_target, body) => {
            writes.push(`comment: ${body}`);
          },
          resolveThread: async (id) => {
            writes.push(`resolve ${id}`);
          },
        },
      });
      return { writes, marked };
    }

    async function explainedRun(
      h: ReturnType<typeof harness>,
      n: number,
      explanation: NonNullable<BatchOutput["explanation"]> | undefined,
      job: WorkflowJob = { ...JOB, requested: "explain" },
    ) {
      const prepared = await prepare(h.deps, job, exec(n), {
        ...SETTINGS,
        maxExplanations: 5,
      });
      const manifest = readManifest(h.objects.get(runKeys(prepared.runId).prepared) ?? "");
      const explains = new Set((manifest.explanations ?? []).map((job) => job.index));
      const answer = (index: number) =>
        explanation === undefined
          ? { version: 1, index, error: "rate limited", transcriptKeys: [] }
          : { version: 1, index, explanation, transcriptKeys: [] };
      for (const batch of prepared.batches) {
        h.objects.set(
          runKeys(prepared.runId).batchOutput(batch.index),
          JSON.stringify(
            explains.has(batch.index)
              ? answer(batch.index)
              : output({ index: batch.index, findings: [] }),
          ),
        );
      }
      return { prepared, manifest, posted: await post(h.deps, prepared.runId) };
    }

    it("answers in the finding's thread on the fast tier, and reuses the answer at the head", async () => {
      const h = harness({ commentIds: true });
      await review(h, 1, [finding()]);
      const x = withExplain(h, "explain");

      const { prepared, manifest } = await explainedRun(h, 2, {
        text: "The bound stops one short, so @dev's last item is never added.",
        line: 3,
      });

      const [job] = manifest.explanations ?? [];
      expect(job).toMatchObject({ replyId: "x1", kind: "explain", threadRootId: 1000 });
      const input = JSON.parse(
        h.objects.get(runKeys(prepared.runId).batchInput(job?.index ?? -1)) ?? "{}",
      ) as Record<string, unknown>;
      expect(input).toMatchObject({ role: "explain", tier: "fast" });
      expect(input.prompt).toContain('<untrusted source="finding">');
      expect(x.writes).toHaveLength(1);
      expect(x.writes[0]).toMatch(/^reply 1000: /);
      expect(x.writes[0]).toContain("\\@\u2060dev");
      expect(x.marked).toMatchObject({ judged: ["x1"] });

      // Asked again at the same head: no explainer batch, the kept answer.
      const again = withExplain(h, "explain_pr");
      const second = await explainedRun(h, 3, undefined);
      expect(second.manifest.explanations?.[0]?.index).toBeUndefined();
      expect(second.manifest.explanations?.[0]?.cached).toBeDefined();
      expect(again.writes[0]).toMatch(/^comment: /);
      expect(again.writes[0]).toContain("The bound stops one short");
    });

    it("says in the summary and the check run that it reviewed no code (NIC-2559)", async () => {
      const h = harness({ commentIds: true });
      await review(h, 1, [finding()]);
      withExplain(h, "explain");

      const { manifest } = await explainedRun(h, 2, { text: "It stops early.", line: 3 });

      // It compared the reviewed commit with itself, and isn't a claims-only run.
      expect(manifest.fromSha).toBe(headSha);
      expect(manifest.reviewedBefore).toBeUndefined();
      const written = [
        String(shadowRecords(h.objects, "summary-comment").at(-1)?.body),
        String(shadowRecords(h.objects, "check-run").at(-1)?.summary),
      ];
      for (const text of written) {
        expect(text).toContain("· decided again on a commit reviewed before, no code reviewed");
        expect(text).not.toContain("the changes since");
        expect(text).not.toContain("0 files changed");
      }
    });

    describe("a review that took over a run for explain (NIC-1204)", () => {
      const running: HeadChecks = {
        runs: [{ name: "build", status: "in_progress", conclusion: undefined }],
        statuses: [],
      };
      const answer = { text: "The bound stops one short.", line: 3 };

      it("answers the explain while the review waits for CI, and records the review waiting", async () => {
        const h = harness({
          commentIds: true,
          config: "review:\n  wait_for_checks: [build]\n",
          checks: () => running,
        });
        await review(h, 1, [finding()]);
        const waits = memoryChecksWaits();
        h.deps.checksWaits = waits.store;
        const x = withExplain(h, "explain");
        // Asked by someone without write access: the review waits for CI.
        const asked: WorkflowJob = {
          ...JOB,
          requested: "review",
          actor: "dev",
          answersConversation: true,
        };
        const { manifest } = await explainedRun(h, 2, answer, asked);
        expect(manifest.conversationOnly).toBe(true);
        expect(x.writes[0]).toMatch(/^reply 1000: /);
        expect(x.marked).toMatchObject({ judged: ["x1"] });
        // The review waits, as asked, for the run the checks start; the duty isn't waiting.
        expect(waits.row?.request).toEqual({
          command: { kind: "review", actor: "dev" },
          labels: [],
        });
        // Not a review of the head: the last reviewed commit stays where it was.
        expect(h.runs.pr.lastReviewedSha).toBe(headSha);
      });

      it("answers the explain when the review's gate turns it away", async () => {
        const h = harness({ commentIds: true, config: "review:\n  on_push: manual\n" });
        await review(h, 1, [finding()]);
        const x = withExplain(h, "explain");
        // A push that took the duty on: under on_push: manual its own trigger turns it away.
        const pushed: WorkflowJob = {
          ...JOB,
          kind: "pr_updated",
          actor: "dev",
          answersConversation: true,
        };
        const { manifest } = await explainedRun(h, 2, answer, pushed);
        expect(manifest.conversationOnly).toBe(true);
        expect(x.writes[0]).toMatch(/^reply 1000: /);
      });
    });

    describe("a run for explain beside a review on its head (NIC-1209)", () => {
      it("answers the explain while the review under way waits for CI, without waiting", async () => {
        const h = harness({
          commentIds: true,
          config: "review:\n  wait_for_checks: [build]\n",
          checks: () => ({
            runs: [{ name: "build", status: "in_progress", conclusion: undefined }],
            statuses: [],
          }),
        });
        await review(h, 1, [finding()]);
        const waits = memoryChecksWaits();
        let waited = 0;
        h.deps.checksWaits = {
          ...waits.store,
          wait: async (...args) => {
            waited += 1;
            return waits.store.wait(...args);
          },
        };
        const x = withExplain(h, "explain");
        // The review under way, asked by someone without write access: it waits for CI, and
        // answers nothing.
        const asked: WorkflowJob = { ...JOB, requested: "review", actor: "dev" };
        const reviewing = await prepare(h.deps, asked, exec(2), {
          ...SETTINGS,
          maxExplanations: 5,
        });
        expect(reviewing.batches).toEqual([]);
        expect(h.runs.runs.get(reviewing.runId)?.status).toBe("turned_away");
        expect(x.marked).toEqual({});
        expect(waited).toBe(1);
        const checkRuns = shadowRecords(h.objects, "check-run").length;
        // The explain's run, started beside it, answers now.
        const { manifest } = await explainedRun(
          h,
          3,
          { text: "The bound stops one short.", line: 3 },
          { ...JOB, requested: "explain", conversationOnly: true },
        );
        expect(manifest.conversationOnly).toBe(true);
        expect(x.writes[0]).toMatch(/^reply 1000: /);
        expect(x.marked).toMatchObject({ judged: ["x1"] });
        // It didn't wait for CI, and left the wait and the check run to the review.
        expect(waited).toBe(1);
        expect(waits.row?.request).toEqual({
          command: { kind: "review", actor: "dev" },
          labels: [],
        });
        expect(shadowRecords(h.objects, "check-run")).toHaveLength(checkRuns);
        expect(h.runs.pr.lastReviewedSha).toBe(headSha);
      });
    });

    it("answers a pending explain in a review a command asked for (NIC-1204)", async () => {
      // A `review` that took over the explain's run before it prepared: the explain waits, and
      // the review's run answers it.
      const h = harness({ commentIds: true });
      await review(h, 1, [finding()]);
      const x = withExplain(h, "explain");
      const asked = { ...JOB, requested: "review" as const, actor: "lead" };
      const { manifest } = await explainedRun(
        h,
        2,
        { text: "The bound stops one short.", line: 3 },
        asked,
      );
      expect(manifest.explanations?.[0]).toMatchObject({ replyId: "x1", kind: "explain" });
      expect(x.writes[0]).toMatch(/^reply 1000: /);
      expect(x.marked).toMatchObject({ judged: ["x1"] });
    });

    it("runs a review beside a run for explain on one head: only the review writes the check, summary and decision (NIC-1204)", async () => {
      const h = harness({ commentIds: true, config: "review:\n  on_push: manual\n" });
      await review(h, 1, [finding()]);
      const x = withExplain(h, "explain");
      // Each run's writes to the PR, by run.
      const writes: string[] = [];
      const github = h.deps.github.bind(h.deps);
      h.deps.github = async (installationId) => {
        const real = await github(installationId);
        return {
          ...real,
          poster: (runId, pull) => {
            const poster = real.poster(runId, pull);
            const wrap =
              <K extends keyof Poster>(what: K) =>
              async (...args: Parameters<Poster[K]>) => {
                writes.push(`${runId} ${what}`);
                return (poster[what] as (...a: Parameters<Poster[K]>) => unknown)(...args);
              };
            return {
              ...poster,
              submitReview: wrap("submitReview"),
              completeCheckRun: wrap("completeCheckRun"),
              upsertSummaryComment: wrap("upsertSummaryComment"),
              startCheckRun: wrap("startCheckRun"),
              labels: (ref) => {
                writes.push(`${runId} labels`);
                return poster.labels(ref);
              },
            } as Poster;
          },
        };
      };
      const explain = await prepare(h.deps, { ...JOB, requested: "explain" }, exec(2), {
        ...SETTINGS,
        maxExplanations: 5,
        maxReplyJudgements: 5,
      });
      const explainManifest = readManifest(h.objects.get(runKeys(explain.runId).prepared) ?? "");
      expect(explainManifest.conversationOnly).toBe(true);
      // The head is reviewed: the explain run's prepare doesn't say the code waits (NIC-2370).
      expect(writes).toEqual([]);

      // A `review` beside it on the same head: it can't take the explain the explain run took,
      // though that run hasn't answered it yet (NIC-1210).
      const asked: WorkflowJob = { ...JOB, requested: "review", actor: "lead" };
      const reviewing = await prepare(h.deps, asked, exec(3), {
        ...SETTINGS,
        maxExplanations: 5,
        maxReplyJudgements: 5,
      });
      const reviewManifest = readManifest(h.objects.get(runKeys(reviewing.runId).prepared) ?? "");
      expect(reviewManifest.conversationOnly).toBeUndefined();
      expect(reviewManifest.explanations ?? []).toEqual([]);
      expect(reviewManifest.judgements ?? []).toEqual([]);

      for (const prepared of [explain, reviewing]) {
        for (const batch of prepared.batches) {
          h.objects.set(
            runKeys(prepared.runId).batchOutput(batch.index),
            JSON.stringify(
              prepared === explain
                ? {
                    version: 1,
                    index: batch.index,
                    explanation: { text: "The bound stops one short.", line: 3 },
                    transcriptKeys: [],
                  }
                : output({ index: batch.index, findings: [] }),
            ),
          );
        }
      }
      // The review posts first, then the explain run: the explain run writes no check run,
      // summary, label or review, and leaves the PR's decision as the review left it.
      expect(await post(h.deps, reviewing.runId)).toMatchObject({ posted: true });
      const decided = { ...h.runs.pr };
      expect(decided.lastReviewedSha).toBe(headSha);
      const before = writes.length;
      await post(h.deps, explain.runId);
      expect(writes.slice(before)).toEqual([]);
      expect(h.runs.pr).toEqual(decided);
      // Answered once, by the explain run.
      expect(x.writes.filter((write) => write.startsWith("reply 1000: "))).toHaveLength(1);
      expect(x.marked).toMatchObject({ judged: ["x1"] });
      // The review run wrote the head's check run and summary.
      const own = writes.filter((write) => write.startsWith(reviewing.runId));
      expect(own).toEqual(
        expect.arrayContaining([
          `${reviewing.runId} completeCheckRun`,
          `${reviewing.runId} upsertSummaryComment`,
        ]),
      );
    });

    it("replies with the stored finding when the explainer fails", async () => {
      const h = harness({ commentIds: true });
      await review(h, 1, [finding()]);
      const x = withExplain(h, "explain");
      await explainedRun(h, 2, undefined);
      expect(x.writes[0]).toContain("Severity: blocking.");
      expect(x.marked).toMatchObject({ judged: ["x1"] });
    });
  });

  describe("replies judged by the reply judge", () => {
    /** Wires the reply judge's stores and GitHub writes into a harness, with one pending reply. */
    function withReplies(h: ReturnType<typeof harness>, reply: { body: string; author: string }) {
      const writes: string[] = [];
      const marked: Record<string, string[]> = {};
      const events: string[] = [];
      let pending = true;
      h.deps.replies = {
        add: async () => true,
        take: async () => {
          const row = h.findings.rows[0];
          return pending && row !== undefined
            ? [{ id: "r1", findingId: row.id, commentId: 555, attempts: 0, ...reply }]
            : [];
        },
        finish: async (ids, status) => {
          if (ids.length > 0) pending = false;
          marked[status] = [...(marked[status] ?? []), ...ids];
        },
        failed: async (ids) => {
          marked.failed = [...(marked.failed ?? []), ...ids];
        },
      };
      h.findings.closeForReply = async (id, status) => {
        const row = h.findings.rows.find((candidate) => candidate.id === id);
        if (row === undefined || (row.status !== "open" && row.status !== "outdated")) return false;
        row.status = status;
        return true;
      };
      h.findings.recordReply = async (id, type) => {
        events.push(`${id} ${type}`);
      };
      h.findings.disputesAnswered = async () => new Set();
      h.findings.fixedCommentIds = async () =>
        h.findings.rows.flatMap((row) =>
          row.status === "fixed" && row.githubCommentId !== undefined ? [row.githubCommentId] : [],
        );
      const github = h.deps.github.bind(h.deps);
      h.deps.github = async (installationId) => ({
        ...(await github(installationId)),
        conversation: {
          reply: async (_target, root, body) => {
            writes.push(`reply ${root}: ${body}`);
          },
          comment: async (_target, body) => {
            writes.push(`comment: ${body}`);
          },
          resolveThread: async (id) => {
            writes.push(`resolve ${id}`);
          },
        },
      });
      return { writes, marked, events };
    }

    /** Prepares a run for replies and writes each batch's output: the judge's for its own. */
    async function judgedRun(
      h: ReturnType<typeof harness>,
      n: number,
      judgement: NonNullable<BatchOutput["judgement"]>,
      found: Finding[] = [],
      job: WorkflowJob = { ...JOB, requested: "replies" },
      options?: Parameters<typeof post>[2],
      beforePost: () => Promise<unknown> = async () => {},
    ) {
      const prepared = await prepare(h.deps, job, exec(n), {
        ...SETTINGS,
        maxReplyJudgements: 10,
      });
      const manifest = readManifest(h.objects.get(runKeys(prepared.runId).prepared) ?? "");
      const judges = new Set((manifest.judgements ?? []).map((judge) => judge.index));
      for (const batch of prepared.batches) {
        h.objects.set(
          runKeys(prepared.runId).batchOutput(batch.index),
          JSON.stringify(
            judges.has(batch.index)
              ? { version: 1, index: batch.index, judgement, transcriptKeys: [] }
              : output({ index: batch.index, findings: found }),
          ),
        );
      }
      await beforePost();
      return { prepared, manifest, posted: await post(h.deps, prepared.runId, options) };
    }

    it("closes a fix the judge saw at head, resolves its thread and approves", async () => {
      const h = harness({
        commentIds: true,
        threads: () => [{ resolved: false, firstCommentId: 1000, id: "PRRT_1" }],
      });
      await review(h, 1, [finding()]);
      expect(h.findings.rows).toMatchObject([{ status: "open", githubCommentId: 1000 }]);
      const r = withReplies(h, { body: "Fixed now.", author: "dev" });
      // The fix lands in the finding's file, away from the cited line.
      setHeadSha(
        await commit(
          {
            "src/total.ts": HEAD_TOTAL.replace("sum += items[i].price;", "sum += items[i].price!;"),
          },
          "fix",
        ),
      );

      const { prepared, manifest, posted } = await judgedRun(h, 2, {
        kind: "fixed",
        fixed_at_head: true,
      });

      const [judge] = manifest.judgements ?? [];
      expect(judge).toMatchObject({ replyId: "r1", commentId: 555, fileChanged: true });
      const input = JSON.parse(
        h.objects.get(runKeys(prepared.runId).batchInput(judge?.index ?? -1)) ?? "{}",
      ) as Record<string, unknown>;
      expect(input).toMatchObject({ role: "judge", tier: "fast" });
      expect(input.prompt).toContain('<untrusted source="reply">\nFixed now.');
      expect(h.findings.rows).toMatchObject([{ status: "fixed" }]);
      expect(posted).toMatchObject({ event: "APPROVE" });
      expect(r.writes).toEqual(["resolve PRRT_1"]);
      expect(r.marked).toMatchObject({ judged: ["r1"] });
    });

    // NIC-2654. A thread its author resolved already needs nobody to.
    it.each([
      ["asks a person to resolve the thread of a fix when GitHub refuses", false],
      ["says nothing when GitHub refuses to resolve a thread that's resolved", true],
    ])("%s", async (_name, resolved) => {
      let now = false;
      const h = harness({
        commentIds: true,
        threads: () => [
          {
            resolved: now,
            firstCommentId: 1000,
            id: "PRRT_1",
            ...(now ? { resolvedBy: "dev" } : {}),
          },
        ],
      });
      await review(h, 1, [finding()]);
      const r = withReplies(h, { body: "Fixed now.", author: "dev" });
      const github = h.deps.github.bind(h.deps);
      h.deps.github = async (installationId) => {
        const client = await github(installationId);
        const { conversation } = client;
        if (conversation === undefined) throw new Error("no conversation");
        return {
          ...client,
          conversation: {
            ...conversation,
            resolveThread: async () => {
              throw new GraphQlError([{ message: "Resource not accessible by integration" }]);
            },
          },
        };
      };
      now = resolved;
      setHeadSha(
        await commit(
          {
            "src/total.ts": HEAD_TOTAL.replace("sum += items[i].price;", "sum += items[i].price!;"),
          },
          "fix",
        ),
      );
      const { posted } = await judgedRun(h, 2, { kind: "fixed", fixed_at_head: true });
      expect(posted).toMatchObject({ event: "APPROVE" });
      expect(h.findings.rows).toMatchObject([{ status: "fixed" }]);
      expect(r.writes).toEqual(resolved ? [] : [expect.stringContaining(THREAD_NOT_RESOLVED)]);
      expect(r.marked).toMatchObject({ judged: ["r1"] });
      expect(
        h.logs.filter((line) => line.startsWith("GitHub doesn't let the App resolve")),
      ).toHaveLength(1);
    });

    // NIC-1780: an outdated money finding that still holds approval leaves the decision once
    // the judge confirms a fix, or a person declines it in a reply.
    describe("an outdated money finding (NIC-1769)", () => {
      /** Run 1 raises it; run 2 rewords its cited line without the fix: it's outdated, and held. */
      const outdated = async (h: ReturnType<typeof harness>) => {
        await review(h, 1, [finding({ rule_category: "money", severity: "should_fix" })]);
        setHeadSha(await commit({ "src/total.ts": HEAD_TOTAL.replace("i++", "i += 1") }, "reword"));
        const { posted } = await review(h, 2);
        expect(h.findings.rows).toMatchObject([{ status: "outdated" }]);
        expect(posted).toMatchObject({ event: "COMMENT" });
      };
      const withThread = () =>
        harness({
          commentIds: true,
          threads: () => [{ resolved: false, firstCommentId: 1000, id: "PRRT_1" }],
        });

      it("stops holding approval once the judge confirms the fix", async () => {
        const h = withThread();
        await outdated(h);
        withReplies(h, { body: "Fixed now.", author: "dev" });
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
        const { posted } = await judgedRun(h, 3, { kind: "fixed", fixed_at_head: true });
        expect(h.findings.rows).toMatchObject([{ status: "fixed" }]);
        expect(posted).toMatchObject({ event: "APPROVE" });
      });

      it("stops holding approval once a maintainer declines it in a reply", async () => {
        const h = withThread();
        await outdated(h);
        withReplies(h, { body: "We keep it: the caller drops the last item.", author: "lead" });
        setHeadSha(await commit({ "src/other.ts": "export const rate = 6;\n" }, "unrelated"));
        const { posted } = await judgedRun(h, 3, { kind: "declined" });
        expect(h.findings.rows).toMatchObject([{ status: "declined" }]);
        expect(posted).toMatchObject({ event: "APPROVE" });
      });
    });

    it("drops the verdict on a reply another run took since, and frees what it left (NIC-1210)", async () => {
      const h = harness({
        commentIds: true,
        threads: () => [{ resolved: false, firstCommentId: 1000, id: "PRRT_1" }],
      });
      await review(h, 1, [finding()]);
      const r = withReplies(h, { body: "Fixed now.", author: "dev" });
      const asked: string[] = [];
      const released: string[] = [];
      const replies = h.deps.replies;
      if (replies === undefined) throw new Error("no reply store");
      // This run was stopped while its post ran, and another run took the reply.
      replies.stillHeld = async (runId) => {
        asked.push(runId);
        return new Set();
      };
      replies.release = async (run) => {
        released.push("runId" in run ? run.runId : run.executionArn);
      };
      setHeadSha(
        await commit(
          {
            "src/total.ts": HEAD_TOTAL.replace("sum += items[i].price;", "sum += items[i].price!;"),
          },
          "fix",
        ),
      );
      const { prepared } = await judgedRun(h, 2, { kind: "fixed", fixed_at_head: true });
      expect(asked).toEqual([prepared.runId]);
      // Not closed, no thread resolved, no reply, nothing marked: the other run acts on it.
      expect(h.findings.rows).toMatchObject([{ status: "open" }]);
      expect(r.writes).toEqual([]);
      expect(r.marked.judged ?? []).toEqual([]);
      // Its post ended: what it left unanswered is free again.
      expect(released).toEqual([prepared.runId]);
    });

    it("answers the replies it closed findings for when the run turns out stale", async () => {
      const h = harness({
        commentIds: true,
        threads: () => [{ resolved: false, firstCommentId: 1000, id: "PRRT_1" }],
      });
      await review(h, 1, [finding()]);
      const r = withReplies(h, { body: "Fixed now.", author: "dev" });
      setHeadSha(
        await commit(
          {
            "src/total.ts": HEAD_TOTAL.replace("sum += items[i].price;", "sum += items[i].price!;"),
          },
          "fix",
        ),
      );
      // The run's execution is stopped while its post runs: it posts no review.
      const { prepared, posted } = await judgedRun(
        h,
        2,
        { kind: "fixed", fixed_at_head: true },
        [],
        { ...JOB, requested: "replies" },
        { running: async () => false },
      );
      expect(posted).toMatchObject({ posted: false, reviewed: false });
      expect(h.runs.runs.get(prepared.runId)?.status).toBe("superseded");
      expect(h.logs).toContain("not posted");
      // The fix it closed is answered all the same: the thread is resolved, the reply judged.
      expect(h.findings.rows).toMatchObject([{ status: "fixed" }]);
      expect(r.writes).toEqual(["resolve PRRT_1"]);
      expect(r.marked).toMatchObject({ judged: ["r1"] });
      expect(r.marked.skipped ?? []).toEqual([]);
    });

    it("supersedes a stale run whose reply write fails, and its stale retry writes it once", async () => {
      const h = harness({
        commentIds: true,
        threads: () => [{ resolved: false, firstCommentId: 1000, id: "PRRT_1" }],
      });
      await review(h, 1, [finding()]);
      const r = withReplies(h, { body: "Fixed now.", author: "dev" });
      let failing = true;
      const github = h.deps.github.bind(h.deps);
      h.deps.github = async (installationId) => {
        const client = await github(installationId);
        const { conversation } = client;
        if (conversation === undefined) return client;
        return {
          ...client,
          conversation: {
            ...conversation,
            reply: async (target, root, body) => {
              if (failing) {
                failing = false;
                throw new GitHubError(502, "Bad Gateway", "POST", "/replies");
              }
              return conversation.reply(target, root, body);
            },
          },
        };
      };
      await touchTotal("items[i].price!");
      const stopped = { running: async () => false };
      // The judge says it's still there: a reply, and the finding stays open.
      await expect(
        judgedRun(
          h,
          2,
          { kind: "fixed", fixed_at_head: false, line: 3, text: "The bound is unchanged." },
          [],
          { ...JOB, requested: "replies" },
          { ...stopped, attempt: { id: "a1", taskArn: undefined } },
        ),
      ).rejects.toThrow("Bad Gateway");
      const runId = [...h.runs.runs.keys()].at(-1) ?? "";
      expect(h.runs.runs.get(runId)?.status).toBe("superseded");
      expect(h.objects.has(headKeys("acme/shop", 7, headSha).reviewClaim)).toBe(false);
      expect(r.writes).toEqual([]);

      const posted = await post(h.deps, runId, {
        ...stopped,
        attempt: { id: "a2", taskArn: undefined },
      });
      expect(posted).toMatchObject({ posted: false, reviewed: false });
      expect(r.writes).toEqual([expect.stringMatching(/^reply 1000: This still looks unfixed/)]);
      expect(r.marked).toMatchObject({ judged: ["r1"] });
    });

    it("leaves a reply that cites the review for the next run when the run turns out stale", async () => {
      const h = harness({
        commentIds: true,
        threads: () => [{ resolved: false, firstCommentId: 1000, id: "PRRT_1" }],
      });
      await review(h, 1, [finding()]);
      const r = withReplies(h, { body: "Fixed now.", author: "dev" });
      const released: string[] = [];
      const replies = h.deps.replies;
      if (replies === undefined) throw new Error("no reply store");
      replies.release = async (run) => {
        released.push("runId" in run ? run.runId : run.executionArn);
      };
      await touchTotal("items[i].price!");
      // The run's own review raises it again, but the run posts no review: no reply cites it.
      const { prepared, posted } = await judgedRun(
        h,
        2,
        { kind: "fixed", fixed_at_head: true },
        [finding()],
        { ...JOB, requested: "replies" },
        { running: async () => false },
      );
      expect(posted).toMatchObject({ posted: false });
      expect(h.findings.rows).toMatchObject([{ status: "open" }]);
      expect(r.writes).toEqual([]);
      expect(r.marked.judged ?? []).toEqual([]);
      // Not marked, and freed when the post ends: the next run answers it.
      expect(released).toEqual([prepared.runId]);
    });

    it("writes nothing for a reply another run took between settling and writing (NIC-1210)", async () => {
      const h = harness({
        commentIds: true,
        threads: () => [{ resolved: false, firstCommentId: 1000, id: "PRRT_1" }],
      });
      await review(h, 1, [finding()]);
      const r = withReplies(h, { body: "Fixed now.", author: "dev" });
      const replies = h.deps.replies;
      if (replies === undefined) throw new Error("no reply store");
      // Held when post settles it; a push superseded the run, and another run took it before
      // the write.
      let asks = 0;
      replies.stillHeld = async (_runId, commentIds) => {
        asks += 1;
        return asks === 1 ? new Set(commentIds) : new Set();
      };
      setHeadSha(
        await commit(
          {
            "src/total.ts": HEAD_TOTAL.replace("sum += items[i].price;", "sum += items[i].price!;"),
          },
          "fix",
        ),
      );
      const learned: string[] = [];
      h.deps.outcomes = {
        fixed: async (fixes) => {
          learned.push(...fixes.map((fix) => `fixed ${fix.findingId}`));
        },
        rejected: async (_installationId, _repo, rejected) => {
          learned.push(...rejected.map((entry) => `rejected ${entry.findingId}`));
        },
      };
      await judgedRun(h, 2, { kind: "fixed", fixed_at_head: true });
      expect(asks).toBeGreaterThan(1);
      // Settled while held, but no resolve or reply was written, and nothing learned from it.
      expect(r.writes).toEqual([]);
      expect(learned).toEqual([]);
    });

    /** Our inline comment on the loop finding, as GitHub lists it among the PR's comments. */
    const ourComment = (): PullComment => ({
      id: 1000,
      author: "lgtmoose[bot]",
      authorType: "bot",
      body: "**Loop skips the last item**\n\nThe bound drops the last item from the total.",
      path: "src/total.ts",
      line: 3,
      side: "RIGHT",
    });
    const touchTotal = async (to: string) => {
      setHeadSha(
        await commit(
          { "src/total.ts": HEAD_TOTAL.replace("sum += items[i].price;", `sum += ${to};`) },
          `touch ${to}`,
        ),
      );
    };

    /** A harness whose PR lists our comment once run 1 has posted it. */
    function withOurComment() {
      let posted = false;
      const h = harness({
        commentIds: true,
        threads: () => [{ resolved: false, firstCommentId: 1000, id: "PRRT_1" }],
        comments: () => (posted ? [ourComment()] : []),
      });
      return {
        h,
        first: async () => {
          await review(h, 1, [finding()]);
          posted = true;
          expect(h.findings.rows).toMatchObject([{ githubCommentId: 1000 }]);
        },
      };
    }

    it("reserves and settles a conversation-only run's judge batches (NIC-1079)", async () => {
      const h = harness({
        commentIds: true,
        threads: () => [{ resolved: false, firstCommentId: 1000, id: "PRRT_1" }],
        config: "review:\n  on_push: manual\n",
      });
      await review(h, 1, [finding()]);
      withReplies(h, { body: "Fixed now.", author: "dev" });
      await touchTotal("items[i].price!");
      const spend = memorySpend({ averageBatchUsd: undefined });
      h.deps.spend = { store: spend.store, budgets: budgetsSchema.parse({ monthlyUsd: 10 }) };

      const { prepared, manifest } = await judgedRun(h, 2, { kind: "fixed", fixed_at_head: true });

      expect(manifest.conversationOnly).toBe(true);
      const judges = (manifest.judgements ?? []).map((judge) => judge.index);
      expect(judges).toHaveLength(1);
      const row = spend.reserved.get(prepared.runId);
      expect(row?.dispatched).toEqual(judges.map((index) => ({ index, tier: "fast" })));
      // Settled by its post at the fast tier's default (the judge's output reported no usage).
      expect(row?.settled).toBeCloseTo((60_000 * 1 + 6_000 * 5) / 1e6, 6);
    });

    it("with on_push: manual, judges a reply after a push without reviewing the new commit", async () => {
      const h = harness({
        commentIds: true,
        threads: () => [{ resolved: false, firstCommentId: 1000, id: "PRRT_1" }],
        config: "review:\n  on_push: manual\n",
      });
      await review(h, 1, [finding()]);
      const firstHead = headSha;
      const r = withReplies(h, { body: "Fixed now.", author: "dev" });
      // A push the repo doesn't review on its own, then a reply on the old finding.
      await touchTotal("items[i].price!");

      const { prepared, manifest, posted } = await judgedRun(h, 2, {
        kind: "fixed",
        fixed_at_head: true,
      });

      // Only the judge ran: no reviewer batch, no ticket batch.
      expect(manifest.conversationOnly).toBe(true);
      expect(manifest.review.jobs).toEqual([]);
      const judges = (manifest.judgements ?? []).map((judge) => judge.index);
      expect(prepared.batches.map((batch) => batch.index)).toEqual(judges);
      expect(judges).toHaveLength(1);
      // The reply is judged and answered. The fix isn't taken: nothing reviewed the new commit.
      expect(r.marked).toMatchObject({ judged: ["r1"] });
      expect(h.findings.rows).toMatchObject([{ status: "open" }]);
      expect(r.writes).toHaveLength(1);
      expect(r.writes[0]).toMatch(/^reply 1000: .*wasn't reviewed again in this run/);
      // No review, and the PR's last reviewed head stays the first one.
      expect(posted).toMatchObject({ posted: false, reviewed: false });
      expect(reviews(h)).toBe(1);
      expect(h.runs.runs.get(prepared.runId)?.status).toBe("superseded");
      expect(h.runs.runs.get(RUN_ID)).toMatchObject({ status: "succeeded", headSha: firstHead });
      // The new commit waits, as a push's run would say.
      const waiting = shadowRecords(h.objects, "check-run").filter(
        (check) => check.title === "Waiting for a trigger",
      );
      expect(waiting).toMatchObject([{ head_sha: headSha, conclusion: "action_required" }]);
      expect(shadowRecords(h.objects, "summary-comment")).toHaveLength(1);
    });

    // NIC-2370: nothing waits on a reviewed commit, so a decline there decides again.
    describe("a decline on a reviewed commit", () => {
      const asked: WorkflowJob = { ...JOB, requested: "review", actor: "dev" };
      const declines = { kind: "declined" } as const;
      const lastCheck = (h: ReturnType<typeof harness>) =>
        shadowRecords(h.objects, "check-run").at(-1);
      const WAITS = { conclusion: "action_required", title: "Waiting for a trigger" };
      /** The PR reviewed at its head with `found`, and a maintainer's decline of the first. */
      const reviewed = async (
        config: string,
        found: Finding[],
        author = "lead",
        setup: Setup = {},
      ) => {
        const h = harness({
          commentIds: true,
          threads: () => [{ resolved: false, firstCommentId: 1000, id: "PRRT_1" }],
          config,
          ...setup,
        });
        const first = await judgedRun(h, 1, declines, found, asked);
        // As if it was one the repository's trigger started, for `auto_pause_after`.
        h.runs.pause.reviews = 1;
        expect(first.posted).toMatchObject({ reviewed: true });
        withReplies(h, { body: "We keep it: the caller drops the last item.", author });
        return h;
      };

      it.each([
        ["review.trigger: command", "review:\n  trigger: command\n"],
        ["on_push: manual", "review:\n  on_push: manual\n"],
        ["auto_pause_after reached", "review:\n  auto_pause_after: 1\n"],
      ])("decides again without reviewing code: %s", async (_name, config) => {
        const h = await reviewed(config, [finding()]);
        expect(lastCheck(h)).toMatchObject({ conclusion: "failure" });
        const checks = shadowRecords(h.objects, "check-run").length;

        const { prepared, manifest, posted } = await judgedRun(h, 2, declines);

        expect(h.findings.rows).toMatchObject([{ status: "declined" }]);
        expect(posted).toMatchObject({ event: "APPROVE", complete: true });
        // The judge's batch only, and one check run: the decision's, never the waiting one.
        expect(prepared.batches).toHaveLength(1);
        expect(manifest).toMatchObject({ judgements: [{}], review: { jobs: [] } });
        expect(h.runs.runs.get(prepared.runId)?.reviewsCode).toBe(false);
        expect(shadowRecords(h.objects, "check-run")).toHaveLength(checks + 1);
        expect(lastCheck(h)).toMatchObject({ head_sha: headSha, conclusion: "success" });
      });

      it("still blocks while another blocking finding is open", async () => {
        const other = finding({ title: "Total is a float", line: 2, evidence: "sum = 0" });
        const h = await reviewed("review:\n  trigger: command\n", [finding(), other]);
        const { posted } = await judgedRun(h, 2, declines);
        expect(h.findings.rows.map((row) => row.status)).toEqual(["declined", "open"]);
        expect(posted).toMatchObject({ event: "REQUEST_CHANGES" });
        expect(lastCheck(h)).toMatchObject({ conclusion: "failure" });
      });

      it("clears a should-fix finding its author declines, with gate.fail_on: should_fix", async () => {
        await git(work, "checkout", "--quiet", "main");
        const config = "review:\n  trigger: command\ngate:\n  fail_on: should_fix\n";
        setBaseSha(await commit({ ".lgtmoose.yaml": config }, "gate"));
        await git(work, "checkout", "--quiet", "feature");
        await git(work, "rebase", "--quiet", "main");
        setHeadSha(await git(work, "rev-parse", "HEAD"));
        await git(work, "push", "--quiet", "--force", "--all", "origin");
        const h = await reviewed(config, [finding({ severity: "should_fix" })], "dev");
        expect(lastCheck(h)).toMatchObject({ conclusion: "failure" });
        expect((await judgedRun(h, 2, declines)).posted).toMatchObject({ event: "APPROVE" });
        expect(lastCheck(h)).toMatchObject({ conclusion: "success" });
      });

      it("decides again when the budget left fits a judge batch, not a review's", async () => {
        const h = await reviewed("review:\n  trigger: command\n", [finding()]);
        const spend = memorySpend({ monthUsd: 9.5 });
        h.deps.spend = { store: spend.store, budgets: budgetsSchema.parse({ monthlyUsd: 10 }) };
        const { posted } = await judgedRun(h, 2, declines);
        expect(h.findings.rows).toMatchObject([{ status: "declined" }]);
        expect(posted).toMatchObject({ event: "APPROVE" });
        expect(lastCheck(h)).toMatchObject({ conclusion: "success" });
      });

      it("doesn't pass a commit whose review was incomplete", async () => {
        const h = await reviewed("review:\n  trigger: command\n", [finding()]);
        const result = h.runs.runs.get(RUN_ID)?.result;
        if (result !== undefined) result.complete = false;
        expect((await judgedRun(h, 2, declines)).posted).toMatchObject({ complete: false });
        expect(lastCheck(h)?.conclusion).not.toBe("success");
      });

      it("waits when the diff changed with the base, or the commit isn't reviewed", async () => {
        const config = "review:\n  trigger: command\n";
        const rebased = await reviewed(config, [finding()]);
        const before = baseSha;
        // An older commit as the base: the PR's diff is another one.
        setBaseSha(await git(work, "rev-parse", `${before}~1`));
        const other = await judgedRun(rebased, 2, declines);
        expect(other.manifest.conversationOnly).toBe(true);
        expect(rebased.findings.rows).toMatchObject([{ status: "declined" }]);
        expect(other.posted).toMatchObject({ posted: false });
        expect(lastCheck(rebased)).toMatchObject(WAITS);

        setBaseSha(before);
        const pushed = await reviewed(config, [finding()]);
        await touchTotal("items[i].price!");
        const waits = await judgedRun(pushed, 2, declines);
        expect(waits.manifest.conversationOnly).toBe(true);
        expect(waits.posted).toMatchObject({ posted: false });
        expect(lastCheck(pushed)).toMatchObject({ ...WAITS, head_sha: headSha });
      });

      /** A push that's reviewed as run `n`, then a force-push back to the commit before it. */
      const backToEarlier = async (h: ReturnType<typeof harness>, n = 2) => {
        const earlier = headSha;
        await touchTotal("items[i].price!");
        const waits = h.deps.checksWaits;
        delete h.deps.checksWaits;
        await review(h, n, []);
        if (waits !== undefined) h.deps.checksWaits = waits;
        await git(work, "reset", "--quiet", "--hard", earlier);
        setHeadSha(earlier);
      };

      describe("when the base changes while it runs", () => {
        const edited: WorkflowJob = { ...JOB, kind: "pr_updated", actor: "dev", baseChanged: true };
        const COMMAND = "review:\n  trigger: command\n";
        const otherBase = async () => {
          setBaseSha(await git(work, "rev-parse", `${baseSha}~1`));
        };

        it.each([
          ["a trigger", COMMAND, undefined, WAITS.title],
          ["CI", "review:\n  wait_for_checks: [build]\n", "in_progress", "Waiting for CI"],
        ])(
          "leaves the base change's check, waiting for %s",
          async (_name, config, status, title) => {
            const runs = [{ name: "build", status: status ?? "", conclusion: undefined }];
            const h = await reviewed(config, [finding()], "lead", {
              checks: () => ({ runs, statuses: [] }),
            });
            h.deps.checksWaits = memoryChecksWaits().store;
            const live = liveCheckRuns(h).runs;
            const { manifest, posted } = await judgedRun(
              h,
              2,
              declines,
              [],
              undefined,
              undefined,
              async () => {
                await otherBase();
                await prepare(h.deps, edited, exec(3), SETTINGS);
              },
            );
            expect(manifest.reviewedBefore).toBeDefined();
            expect(posted).toMatchObject({ posted: false, stale: "base_changed", reviewed: false });
            expect(live).toMatchObject([{ conclusion: "action_required", output: { title } }]);
            expect(reviews(h)).toBe(1);
            // The decline stands, and is answered.
            expect(h.findings.rows).toMatchObject([{ status: "declined" }]);
          },
        );

        it("posts nothing when no other run came yet, and the base change's run still reviews", async () => {
          const h = await reviewed(COMMAND, [finding()]);
          const before = shadowRecords(h.objects, "check-run");
          const { prepared, posted } = await judgedRun(
            h,
            2,
            declines,
            [],
            undefined,
            undefined,
            otherBase,
          );
          expect(posted).toMatchObject({ posted: false, stale: "base_changed" });
          expect(h.runs.runs.get(prepared.runId)?.status).toBe("superseded");
          expect(shadowRecords(h.objects, "check-run")).toEqual(before);
          await prepare(h.deps, edited, exec(3), SETTINGS);
          expect(lastCheck(h)).toMatchObject(WAITS);
        });

        it.each([
          ["keeps its decision when the base only moved forward", {}, true],
          ["posts nothing when GitHub can't compare the bases", { noMergeBase: true }, false],
        ])("%s", async (_name, setup, counts) => {
          const h = await reviewed(COMMAND, [finding()], "lead", setup);
          const forward = async () => {
            await git(work, "checkout", "--quiet", "--detach", baseSha);
            setBaseSha(
              await commit({ "src/other.ts": "export const other = 1;\n" }, "on the base"),
            );
          };
          const { posted } = await judgedRun(h, 2, declines, [], undefined, undefined, forward);
          expect(posted.posted).toBe(counts);
          expect(lastCheck(h)?.conclusion).toBe(counts ? "success" : "failure");
        });
      });

      describe("while a CI job runs again, with wait_for_checks (NIC-2379)", () => {
        const CI = "review:\n  wait_for_checks: [build]\n";
        const CI_WAITS = { conclusion: "action_required", title: "Waiting for CI" };
        const build = (status: string, conclusion?: string): HeadChecks => ({
          runs: [{ name: "build", status, conclusion }],
          statuses: [],
        });
        /** The PR reviewed once CI passed, a decline on it, and then CI at `now`. */
        const rerun = async (now = build("in_progress")) => {
          const ci = { now: build("completed", "success") };
          const h = await reviewed(CI, [finding()], "lead", { checks: () => ci.now });
          const waits = memoryChecksWaits();
          h.deps.checksWaits = waits.store;
          ci.now = now;
          return { h, waits };
        };

        it.each([
          ["running", build("in_progress")],
          ["failed", build("completed", "failure")],
        ])("decides again without waiting: %s", async (_name, now) => {
          const { h, waits } = await rerun(now);
          const checks = shadowRecords(h.objects, "check-run").length;
          const { prepared, manifest, posted } = await judgedRun(h, 2, declines);
          expect(h.findings.rows).toMatchObject([{ status: "declined" }]);
          expect(posted).toMatchObject({ event: "APPROVE", complete: true });
          expect(prepared.batches).toHaveLength(1);
          expect(manifest).toMatchObject({ judgements: [{}], review: { jobs: [] } });
          // The decision's check run only, and no wait that a finishing check would end.
          expect(shadowRecords(h.objects, "check-run")).toHaveLength(checks + 1);
          expect(lastCheck(h)).toMatchObject({ head_sha: headSha, conclusion: "success" });
          expect(waits.row).toBeUndefined();
        });

        it("leaves the check alone for an explain", async () => {
          const { h, waits } = await rerun();
          const before = shadowRecords(h.objects, "check-run");
          const explain: WorkflowJob = { ...JOB, requested: "explain" };
          const { manifest, posted } = await judgedRun(h, 2, declines, [], explain);
          expect(manifest.conversationOnly).toBe(true);
          expect(posted).toMatchObject({ posted: false });
          expect(shadowRecords(h.objects, "check-run")).toEqual(before);
          expect(waits.row).toBeUndefined();
        });

        it("doesn't pass a commit whose review was incomplete", async () => {
          const { h } = await rerun();
          const result = h.runs.runs.get(RUN_ID)?.result;
          if (result !== undefined) result.complete = false;
          expect((await judgedRun(h, 2, declines)).posted).toMatchObject({ complete: false });
          expect(lastCheck(h)?.conclusion).not.toBe("success");
        });

        it("still waits for an unreviewed push, and for a diff that changed with the base", async () => {
          const pushed = await rerun();
          const reviewedHead = headSha;
          await touchTotal("items[i].price!");
          const push = await judgedRun(pushed.h, 2, declines);
          expect(push.manifest.conversationOnly).toBe(true);
          expect(lastCheck(pushed.h)).toMatchObject({ ...CI_WAITS, head_sha: headSha });
          expect(pushed.waits.row).toMatchObject({ headSha });

          await git(work, "reset", "--quiet", "--hard", reviewedHead);
          setHeadSha(reviewedHead);
          const rebased = await rerun();
          setBaseSha(await git(work, "rev-parse", `${baseSha}~1`));
          expect((await judgedRun(rebased.h, 2, declines)).manifest.conversationOnly).toBe(true);
          expect(lastCheck(rebased.h)).toMatchObject(CI_WAITS);
          expect(rebased.waits.row).toMatchObject({ headSha });
        });

        it("still waits on an earlier reviewed commit a force-push went back to", async () => {
          const { h, waits } = await rerun();
          await backToEarlier(h);
          expect((await judgedRun(h, 3, declines)).manifest.conversationOnly).toBe(true);
          expect(lastCheck(h)).toMatchObject({ ...CI_WAITS, head_sha: headSha });
          expect(waits.row).toMatchObject({ headSha });
        });

        it("still waits with a full review that waits for CI there", async () => {
          const { h, waits } = await rerun();
          const full: WorkflowJob = { ...JOB, requested: "full_review", actor: "dev" };
          await prepare(h.deps, full, exec(2), SETTINGS);
          expect(lastCheck(h)).toMatchObject(CI_WAITS);
          const { manifest } = await judgedRun(h, 3, declines);
          expect(manifest.conversationOnly).toBe(true);
          expect(h.findings.rows).toMatchObject([{ status: "declined" }]);
          expect(lastCheck(h)).toMatchObject(CI_WAITS);
          expect(waits.row?.request?.command).toMatchObject({ kind: "full_review" });
        });

        it("still waits when the diff changed on a paused PR, for a trigger (NIC-2373)", async () => {
          const { h, waits } = await rerun();
          h.runs.pause.pr = true;
          setBaseSha(await git(work, "rev-parse", `${baseSha}~1`));
          expect((await judgedRun(h, 2, declines)).manifest.conversationOnly).toBe(true);
          expect(lastCheck(h)).toMatchObject({ conclusion: "action_required" });
          expect(lastCheck(h)?.title).not.toBe(CI_WAITS.title);
          expect(waits.row).toBeUndefined();
        });
      });

      describe("near a spend cap, where pushes start reviews (NIC-2380)", () => {
        /** $0.50 left: room for a judge batch, not for a review's. */
        const nearCap = (h: ReturnType<typeof harness>, monthUsd = 9.5) => {
          const spend = memorySpend({ monthUsd });
          h.deps.spend = { store: spend.store, budgets: budgetsSchema.parse({ monthlyUsd: 10 }) };
          return spend;
        };
        const CAPPED = { status: "turned_away", turnedAway: "spend_cap" };
        /** A run for replies the cap turns away. */
        const turnedAway = async (h: ReturnType<typeof harness>, n: number) => {
          const { runId } = await prepare(h.deps, { ...JOB, requested: "replies" }, exec(n), {
            ...SETTINGS,
            maxReplyJudgements: 10,
          });
          expect(h.runs.runs.get(runId)).toMatchObject({
            ...CAPPED,
            turnedAwayRequested: "replies",
          });
        };

        it("judges the reply and decides again when a judge batch fits", async () => {
          const h = await reviewed("", [finding()]);
          const spend = nearCap(h);
          const { prepared, posted } = await judgedRun(h, 2, declines);
          expect(h.findings.rows).toMatchObject([{ status: "declined" }]);
          expect(posted).toMatchObject({ event: "APPROVE", complete: true });
          expect(prepared.batches).toHaveLength(1);
          expect(spend.capped.size).toBe(0);
          expect(lastCheck(h)).toMatchObject({ conclusion: "success" });
        });

        it("doesn't pass a commit whose review was incomplete", async () => {
          const h = await reviewed("", [finding()]);
          const result = h.runs.runs.get(RUN_ID)?.result;
          if (result !== undefined) result.complete = false;
          nearCap(h);
          expect((await judgedRun(h, 2, declines)).posted).toMatchObject({ complete: false });
          expect(lastCheck(h)?.conclusion).not.toBe("success");
        });

        it("decides again for `review` with no judge, and leaves the reply waiting (NIC-2407)", async () => {
          const h = await reviewed("", [finding()]);
          const r = withReplies(h, { body: "We keep it.", author: "lead" });
          const spend = nearCap(h, 10);
          h.deps.runs.decisionStale = async () => true;
          const asked: WorkflowJob = {
            ...JOB,
            requested: "review",
            actor: "dev",
            claimsOnly: true,
          };
          const { prepared, manifest, posted } = await judgedRun(h, 2, declines, [], asked);
          expect(prepared.batches).toEqual([]);
          expect(manifest.judgements).toBeUndefined();
          // What the reconciler tells it by, to keep asking for the reply (`pendingReply`).
          expect(h.runs.runs.get(prepared.runId)?.reviewsCode).toBe(false);
          expect(posted).toMatchObject({ event: "REQUEST_CHANGES" });
          expect(lastCheck(h)).toMatchObject({ conclusion: "failure" });
          expect(lastCheck(h)?.title).not.toBe(SPEND_CAP_TITLE);
          expect(h.findings.rows).toMatchObject([{ status: "open" }]);
          expect(Object.values(r.marked).flat()).toEqual([]);
          expect(r.writes).toEqual([]);
          expect([spend.reserved.size, spend.capped.size]).toEqual([0, 0]);
          // The reply's own run is still turned away: it only answers.
          await turnedAway(h, 3);
        });

        it("keeps the review's price for an unreviewed push, and for a changed diff", async () => {
          const pushed = await reviewed("", [finding()]);
          const reviewedHead = headSha;
          nearCap(pushed);
          await touchTotal("items[i].price!");
          await turnedAway(pushed, 2);

          await git(work, "reset", "--quiet", "--hard", reviewedHead);
          setHeadSha(reviewedHead);
          const rebased = await reviewed("", [finding()]);
          nearCap(rebased);
          setBaseSha(await git(work, "rev-parse", `${baseSha}~1`));
          const checks = shadowRecords(rebased.objects, "check-run").length;
          await turnedAway(rebased, 2);
          // It says nothing of the new base on the commit (NIC-2390).
          expect(shadowRecords(rebased.objects, "check-run")).toHaveLength(checks);
        });

        it("keeps the review's price on an earlier reviewed commit, and for an explain", async () => {
          const h = await reviewed("", [finding()]);
          nearCap(h);
          const explain: WorkflowJob = { ...JOB, requested: "explain" };
          const { runId } = await prepare(h.deps, explain, exec(2), SETTINGS);
          expect(h.runs.runs.get(runId)).toMatchObject({
            ...CAPPED,
            turnedAwayRequested: "explain",
          });
          delete h.deps.spend;
          await backToEarlier(h, 3);
          nearCap(h);
          await turnedAway(h, 4);
        });

        it("leaves the reply waiting when no judge batch fits, and judges it once one does", async () => {
          const h = await reviewed("", [finding()]);
          nearCap(h, 10);
          await turnedAway(h, 2);
          expect(h.findings.rows).toMatchObject([{ status: "open" }]);
          nearCap(h, 0);
          expect((await judgedRun(h, 3, declines)).posted).toMatchObject({ event: "APPROVE" });
          expect(h.findings.rows).toMatchObject([{ status: "declined" }]);
        });
      });
    });

    it("answers a reply beside a push run that on_push: manual turns away (NIC-1209)", async () => {
      const h = harness({
        commentIds: true,
        threads: () => [{ resolved: false, firstCommentId: 1000, id: "PRRT_1" }],
        config: "review:\n  on_push: manual\n",
      });
      await review(h, 1, [finding()]);
      const r = withReplies(h, { body: "Fixed now.", author: "dev" });
      await touchTotal("items[i].price!");
      // The push's run, running when the reply came: its trigger turns it away.
      const pushed = await prepare(h.deps, { ...JOB, kind: "pr_updated", actor: "dev" }, exec(2), {
        ...SETTINGS,
        maxReplyJudgements: 10,
      });
      expect(h.runs.runs.get(pushed.runId)?.status).toBe("turned_away");
      expect(r.marked).toEqual({});
      const checkRuns = shadowRecords(h.objects, "check-run").length;
      // The reply's run, started beside it, answers.
      const { manifest } = await judgedRun(h, 3, { kind: "fixed", fixed_at_head: true }, [], {
        ...JOB,
        requested: "replies",
        conversationOnly: true,
      });
      expect(manifest.conversationOnly).toBe(true);
      expect(manifest.review.jobs).toEqual([]);
      expect(r.marked).toMatchObject({ judged: ["r1"] });
      expect(r.writes[0]).toMatch(/^reply 1000: /);
      // The push's run said the commit waits; the run beside it posts no check run.
      expect(shadowRecords(h.objects, "check-run")).toHaveLength(checkRuns);
    });

    it("answers a reply carried onto a push run that on_push: manual turns away (NIC-1209)", async () => {
      const h = harness({
        commentIds: true,
        threads: () => [{ resolved: false, firstCommentId: 1000, id: "PRRT_1" }],
        config: "review:\n  on_push: manual\n",
      });
      await review(h, 1, [finding()]);
      const r = withReplies(h, { body: "Fixed now.", author: "dev" });
      await touchTotal("items[i].price!");
      // The reply came while the push's run waited out its debounce: its duty is on that run.
      const asked: string[] = [];
      h.deps.runs.carriesConversation = async (executionArn) => {
        asked.push(executionArn);
        return true;
      };
      const pushed: WorkflowJob = { ...JOB, kind: "pr_updated", actor: "dev" };
      const { prepared, manifest } = await judgedRun(
        h,
        2,
        { kind: "fixed", fixed_at_head: true },
        [],
        pushed,
      );
      expect(asked).toEqual([exec(2)]);
      expect(manifest.conversationOnly).toBe(true);
      expect(manifest.review.jobs).toEqual([]);
      expect(r.marked).toMatchObject({ judged: ["r1"] });
      expect(h.runs.runs.get(prepared.runId)?.status).toBe("superseded");
      // Without it, the push's run is turned away and answers nothing.
      h.deps.runs.carriesConversation = async () => false;
      const again = await prepare(h.deps, pushed, exec(3), { ...SETTINGS, maxReplyJudgements: 10 });
      expect(h.runs.runs.get(again.runId)?.status).toBe("turned_away");
    });

    it("answers a reply carried onto a push run the spend cap turns away, when a judge fits (NIC-1209)", async () => {
      const h = harness({
        commentIds: true,
        threads: () => [{ resolved: false, firstCommentId: 1000, id: "PRRT_1" }],
      });
      await review(h, 1, [finding()]);
      const r = withReplies(h, { body: "Fixed now.", author: "dev" });
      await touchTotal("items[i].price!");
      // Room for a judge batch, not a review batch; the head's last run said the cap already.
      const spend = memorySpend({ monthUsd: 9.5 }, "monthly");
      h.deps.spend = { store: spend.store, budgets: budgetsSchema.parse({ monthlyUsd: 10 }) };
      h.deps.runs.carriesConversation = async () => true;
      const pushed: WorkflowJob = { ...JOB, kind: "pr_updated", actor: "dev" };
      const { manifest } = await judgedRun(
        h,
        2,
        { kind: "fixed", fixed_at_head: true },
        [],
        pushed,
      );
      expect(manifest.conversationOnly).toBe(true);
      expect(manifest.review.jobs).toEqual([]);
      expect(r.marked).toMatchObject({ judged: ["r1"] });
      expect(reviews(h)).toBe(1);
      // Without the duty, it's turned away for the cap.
      h.deps.runs.carriesConversation = async () => false;
      const again = await prepare(h.deps, pushed, exec(3), { ...SETTINGS, maxReplyJudgements: 10 });
      expect(h.runs.runs.get(again.runId)).toMatchObject({
        status: "turned_away",
        turnedAway: "spend_cap",
      });
      // Nor does a duty help when no judge batch fits.
      const full = harness({ commentIds: true });
      full.deps.spend = {
        store: memorySpend({ monthUsd: 10 }, "monthly").store,
        budgets: budgetsSchema.parse({ monthlyUsd: 10 }),
      };
      full.deps.runs.carriesConversation = async () => true;
      const capped = await prepare(full.deps, pushed, exec(4), SETTINGS);
      expect(full.runs.runs.get(capped.runId)).toMatchObject({
        status: "turned_away",
        turnedAway: "spend_cap",
      });
    });

    it("only answers beside a run on its head, though its gate would review (NIC-1209)", async () => {
      const h = harness({
        commentIds: true,
        threads: () => [{ resolved: false, firstCommentId: 1000, id: "PRRT_1" }],
      });
      await review(h, 1, [finding()]);
      const r = withReplies(h, { body: "Fixed now.", author: "dev" });
      // A push the repo reviews: its own run reviews it, so the reply's run beside it doesn't.
      await touchTotal("items[i].price!");
      const { manifest, posted } = await judgedRun(
        h,
        2,
        { kind: "fixed", fixed_at_head: true },
        [],
        { ...JOB, requested: "replies", conversationOnly: true },
      );
      expect(manifest.conversationOnly).toBe(true);
      expect(manifest.review.jobs).toEqual([]);
      expect(r.marked).toMatchObject({ judged: ["r1"] });
      expect(posted).toMatchObject({ posted: false, reviewed: false });
      expect(reviews(h)).toBe(1);
    });

    it("looks for related code only in a run that reviews (NIC-1670)", async () => {
      const receipt = [
        "export function receipt(items: Item[]): string {",
        "  return String(total(items));",
        "}",
        "",
      ].join("\n");
      setHeadSha(await commit({ "src/total.ts": HEAD_TOTAL + receipt }, "receipt"));
      const h = harness({
        commentIds: true,
        threads: () => [{ resolved: false, firstCommentId: 1000, id: "PRRT_1" }],
      });
      await review(h, 1, [finding()]);
      withReplies(h, { body: "Fixed now.", author: "dev" });
      const edited = HEAD_TOTAL.replace("sum += items[i].price;", "sum += items[i].price!;");
      setHeadSha(await commit({ "src/total.ts": edited + receipt }, "touch"));
      const found = () => h.logs.filter((line) => line.startsWith("Related code to re-read"));

      const { manifest } = await judgedRun(h, 2, { kind: "fixed", fixed_at_head: true }, [], {
        ...JOB,
        requested: "replies",
        conversationOnly: true,
      });
      expect(manifest.conversationOnly).toBe(true);
      expect(found()).toEqual([]);
      // The run that reviews the same push finds the caller.
      await prepare(h.deps, JOB, exec(3), SETTINGS);
      expect(found()).toEqual(["Related code to re-read: 1 function."]);
    });

    it("keeps a fix open when the same run's reviewer finds it again", async () => {
      const { h, first } = withOurComment();
      await first();
      const r = withReplies(h, { body: "Fixed: the bound is right now.", author: "dev" });
      // The author touches the file and says it's fixed; the judge is persuaded.
      await touchTotal("items[i].price!");

      const { prepared, posted } = await judgedRun(h, 2, { kind: "fixed", fixed_at_head: true }, [
        finding(),
      ]);

      // The reviewer read the file without our comment on it...
      expect(promptOf(h, prepared.runId)).toContain("src/total.ts");
      expect(promptOf(h, prepared.runId)).not.toContain("The bound drops the last item");
      // ...raised it again, and wins: still open, no approval, one "still there" reply.
      expect(h.findings.rows).toMatchObject([{ status: "open" }]);
      expect(posted).toMatchObject({ event: "REQUEST_CHANGES" });
      expect(r.writes).toHaveLength(1);
      expect(r.writes[0]).toMatch(/^reply 1000: The review of this commit found this again/);
      // Not posted a second time: it's the same finding.
      expect(reviews(h)).toBe(1);
    });

    it("reopens a fixed finding the reviewer raises again in a later run", async () => {
      const { h, first } = withOurComment();
      await first();
      withReplies(h, { body: "Fixed now.", author: "dev" });
      await touchTotal("items[i].price!");
      await judgedRun(h, 2, { kind: "fixed", fixed_at_head: true });
      expect(h.findings.rows).toMatchObject([{ status: "fixed" }]);

      await touchTotal("items[i].price ?? 0");
      const { prepared, posted } = await review(h, 3, [finding()]);

      // Our comment on a fixed finding doesn't stand for it: not in the prompt, and not a
      // duplicate. The re-raise is posted, reopens the finding and counts.
      expect(promptOf(h, prepared.runId)).not.toContain("The bound drops the last item");
      expect(h.findings.rows).toMatchObject([{ status: "open" }]);
      expect(posted).toMatchObject({ event: "REQUEST_CHANGES" });
    });

    it("reopens a fixed nit raised again on its line, though a review read it since (NIC-2365)", async () => {
      const { h, first } = withOurComment();
      await first();
      Object.assign(h.findings.rows[0] ?? {}, { severity: "nit", status: "fixed" });
      h.findings.fixedCommentIds = async () => [1000];
      await touchTotal("items[i].price!");
      const raised = finding({ severity: "nit" });
      const { posted } = await review(h, 2, [raised]);
      expect(posted).toMatchObject({ findings: 1 });
      expect(h.findings.rows).toMatchObject([{ severity: "nit", status: "open" }]);
    });

    it("keeps a blocking finding open when the author says it's fixed but nothing changed", async () => {
      const h = harness({ commentIds: true });
      await review(h, 1, [finding()]);
      const r = withReplies(h, { body: "Done, trust me.", author: "dev" });

      // Same head: the run for replies isn't covered by the head's review.
      const { manifest, posted } = await judgedRun(h, 2, { kind: "fixed", fixed_at_head: true });

      expect(manifest.judgements?.[0]?.fileChanged).toBe(false);
      expect(h.findings.rows).toMatchObject([{ status: "open" }]);
      expect(posted).toMatchObject({ event: "REQUEST_CHANGES" });
      expect(posted.coveredBy).toBeUndefined();
      expect(r.writes).toHaveLength(1);
      expect(r.writes[0]).toMatch(/^reply 1000: .*hasn't changed since this was raised/);
      expect(r.writes[0]).toContain("<!-- lgtmoose:reply -->");
      expect(r.events).toEqual([`${h.findings.rows[0]?.id} replied`]);
    });

    // `automaticReviews` tells an answers-only run by this plan (run-store.test.ts).
    it("plans no files since the head itself when it only answers on a reviewed head (NIC-1621)", async () => {
      for (const requested of ["replies", "explain"] as const) {
        const h = harness({ commentIds: true });
        await review(h, 1, [finding()]);
        withReplies(h, { body: "Why is this a problem?", author: "dev" });
        const { runId } = await prepare(h.deps, { ...JOB, requested }, exec(2), {
          ...SETTINGS,
          maxReplyJudgements: 10,
        });
        expect(h.runs.runs.get(runId)).toMatchObject({
          kind: "incremental",
          headSha,
          fromSha: headSha,
          filesTotal: 0,
          reviewsCode: true,
        });
      }
    });

    it("plans the files a failed batch left when it answers on that head (NIC-1621)", async () => {
      const h = harness({ commentIds: true });
      await review(h, 1, [finding()]);
      await addOther();
      // The next push's batch fails, so its file isn't reviewed.
      const failed = await prepare(h.deps, JOB, exec(2), SETTINGS);
      await post(h.deps, failed.runId);
      expect(h.runs.pr.lastReviewedSha).toBe(headSha);
      withReplies(h, { body: "Why is this a problem?", author: "dev" });
      const { runId } = await prepare(h.deps, { ...JOB, requested: "replies" }, exec(3), {
        ...SETTINGS,
        maxReplyJudgements: 10,
      });
      expect(h.runs.runs.get(runId)).toMatchObject({ fromSha: headSha, filesTotal: 1 });
    });

    it("counts a failed judge as an attempt and leaves the finding as it is", async () => {
      const h = harness({ commentIds: true });
      await review(h, 1, [finding()]);
      const r = withReplies(h, { body: "Why is this a problem?", author: "dev" });
      const prepared = await prepare(h.deps, { ...JOB, requested: "replies" }, exec(2), {
        ...SETTINGS,
        maxReplyJudgements: 10,
      });
      for (const batch of prepared.batches) {
        h.objects.set(
          runKeys(prepared.runId).batchOutput(batch.index),
          JSON.stringify({
            version: 1,
            index: batch.index,
            error: "timeout: slow",
            transcriptKeys: [],
          }),
        );
      }
      await post(h.deps, prepared.runId);
      expect(r.marked).toMatchObject({ failed: ["r1"] });
      expect(r.writes).toEqual([]);
      expect(h.findings.rows).toMatchObject([{ status: "open" }]);
    });
  });

  it("marks a finding outdated once its line changes, and approves", async () => {
    const h = harness();
    await review(h, 1, [finding()]);
    setHeadSha(
      await commit(
        {
          "src/total.ts": HEAD_TOTAL.replace(
            "sum += items[i].price;",
            "sum += items[i].price ?? 0;",
          ),
        },
        "touch other line",
      ),
    );
    // Line 3 (the loop) is untouched: still open.
    // Read again: the reviewer raises it again, so it stands.
    expect((await review(h, 2, [finding()])).posted).toMatchObject({
      event: "REQUEST_CHANGES",
      reviewed: false,
    });

    setHeadSha(
      await commit(
        { "src/total.ts": TOTAL.replace("i < items.length; i++", "i <= items.length - 1; i++") },
        "fix",
      ),
    );
    const { posted } = await review(h, 3);

    expect(h.findings.rows).toMatchObject([{ status: "outdated" }]);
    expect(posted).toMatchObject({ event: "APPROVE", reviewed: true });
    expect(reviews(h)).toBe(2);
  });

  it("doesn't let the PR's author clear a blocking finding by resolving its thread", async () => {
    let threads: ReviewThread[] = [];
    const h = harness({ commentIds: true, threads: () => threads });
    await review(h, 1, [finding()]);

    // The author (`dev`) resolves it: it still counts, and the PR isn't approved.
    threads = [{ resolved: true, firstCommentId: 1000, resolvedBy: "dev" }];
    setHeadSha(await commit({ "src/other.ts": "export const rate = 6;\n" }, "unrelated"));
    const byAuthor = await review(h, 2);
    expect(h.findings.rows).toMatchObject([{ status: "open" }]);
    expect(byAuthor.posted).toMatchObject({ event: "REQUEST_CHANGES" });

    // Someone with read access only: still counts.
    threads = [{ resolved: true, firstCommentId: 1000, resolvedBy: "fan" }];
    setHeadSha(await commit({ "src/other.ts": "export const rate = 7;\n" }, "unrelated, again"));
    await review(h, 3);
    expect(h.findings.rows).toMatchObject([{ status: "open" }]);

    // A maintainer resolves it: it's out of the decision.
    threads = [{ resolved: true, firstCommentId: 1000, resolvedBy: "lead" }];
    setHeadSha(
      await commit({ "src/other.ts": "export const rate = 8;\n" }, "unrelated, once more"),
    );
    const byLead = await review(h, 4);
    expect(h.findings.rows).toMatchObject([{ status: "resolved_by_human" }]);
    expect(byLead.posted).toMatchObject({ event: "APPROVE" });
  });

  it("lets a listed author clear a blocking finding by resolving its thread, checked live (NIC-1203)", async () => {
    let threads: ReviewThread[] = [];
    const decline = {
      baseRef: "main",
      defaultBranch: "main",
      config: "decline:\n  blocking_by: [dev]\n",
      tipReads: [] as string[],
    };
    const h = harness({ commentIds: true, threads: () => threads, decline, writers: ["dev"] });
    await review(h, 1, [finding()]);

    // Retargeted off the default branch since the run was prepared: held, as GitHub says now.
    threads = [{ resolved: true, firstCommentId: 1000, resolvedBy: "dev" }];
    decline.baseRef = "release";
    setHeadSha(await commit({ "src/other.ts": "export const rate = 6;\n" }, "unrelated"));
    await review(h, 2);
    expect(h.findings.rows).toMatchObject([{ status: "open" }]);
    expect(decline.tipReads).toEqual([]);

    // Back on the default branch, whose tip lists them: the resolution counts.
    decline.baseRef = "main";
    setHeadSha(await commit({ "src/other.ts": "export const rate = 7;\n" }, "unrelated, again"));
    const byAuthor = await review(h, 3);
    expect(decline.tipReads).toEqual(["main"]);
    expect(h.findings.rows).toMatchObject([{ status: "resolved_by_human" }]);
    expect(byAuthor.posted).toMatchObject({ event: "APPROVE" });
  });

  it("lets the PR's author resolve a should_fix finding", async () => {
    let threads: ReviewThread[] = [];
    const h = harness({ commentIds: true, threads: () => threads });
    await review(h, 1, [finding({ severity: "should_fix" })]);
    threads = [{ resolved: true, firstCommentId: 1000, resolvedBy: "dev" }];
    setHeadSha(await commit({ "src/other.ts": "export const rate = 6;\n" }, "unrelated"));
    await review(h, 2);
    expect(h.findings.rows).toMatchObject([{ status: "resolved_by_human" }]);
  });

  // NIC-1780: an outdated money finding that still holds approval leaves the decision when a
  // person resolves its thread, but not when only the PR's author does.
  it("holds approval for an outdated money finding until someone other than the author resolves it", async () => {
    let threads: ReviewThread[] = [];
    const h = harness({ commentIds: true, threads: () => threads });
    await review(h, 1, [finding({ rule_category: "money", severity: "should_fix" })]);
    setHeadSha(await commit({ "src/total.ts": HEAD_TOTAL.replace("i++", "i += 1") }, "reword"));
    const outdated = await review(h, 2);
    expect(h.findings.rows).toMatchObject([{ status: "outdated" }]);
    expect(outdated.posted).toMatchObject({ event: "COMMENT" });

    // The author resolves it: held, so it still counts.
    threads = [{ resolved: true, firstCommentId: 1000, resolvedBy: "dev" }];
    setHeadSha(await commit({ "src/other.ts": "export const rate = 6;\n" }, "unrelated"));
    const byAuthor = await review(h, 3);
    expect(h.findings.rows).toMatchObject([{ status: "outdated" }]);
    expect(byAuthor.posted).toMatchObject({ event: "COMMENT" });

    // A maintainer resolves it: it's out of the decision.
    threads = [{ resolved: true, firstCommentId: 1000, resolvedBy: "lead" }];
    setHeadSha(await commit({ "src/other.ts": "export const rate = 7;\n" }, "unrelated, again"));
    const byLead = await review(h, 4);
    expect(h.findings.rows).toMatchObject([{ status: "resolved_by_human" }]);
    expect(byLead.posted).toMatchObject({ event: "APPROVE" });
  });

  it("follows our comment's thread: resolved takes the finding out, unresolved puts it back", async () => {
    let threads: ReviewThread[] = [];
    const h = harness({ commentIds: true, threads: () => threads });
    const first = await review(h, 1, [finding()]);
    expect(first.posted).toMatchObject({ event: "REQUEST_CHANGES" });
    expect(h.findings.rows).toMatchObject([{ status: "open", githubCommentId: 1000 }]);

    // A person resolves the thread; the next run approves, with the finding left alone.
    threads = [{ resolved: true, firstCommentId: 1000, resolvedBy: "lead" }];
    setHeadSha(await commit({ "src/other.ts": "export const rate = 6;\n" }, "unrelated"));
    const resolved = await review(h, 2);
    expect(h.findings.rows).toMatchObject([{ status: "resolved_by_human" }]);
    expect(resolved.posted).toMatchObject({ event: "APPROVE" });

    // The reviewer raises it again: the person's decision wins. Not posted, not counted.
    setHeadSha(await commit({ "src/other.ts": "export const rate = 8;\n" }, "unrelated, again"));
    const reraised = await review(h, 3, [finding()]);
    expect(reraised.posted).toMatchObject({ event: "APPROVE", findings: 0 });
    expect(h.findings.rows).toMatchObject([{ status: "resolved_by_human" }]);

    // Still after the file is renamed: it's followed to the new name, and matched there.
    await git(work, "mv", "src/total.ts", "src/sum.ts");
    setHeadSha(await commit({}, "rename"));
    const renamed = await review(h, 4, [finding({ path: "src/sum.ts" })]);
    expect(renamed.posted).toMatchObject({ event: "APPROVE", findings: 0 });
    expect(h.findings.rows).toHaveLength(1);
    await git(work, "mv", "src/sum.ts", "src/total.ts");
    setHeadSha(await commit({}, "rename back"));

    // Unresolved again: back in the decision.
    threads = [{ resolved: false, firstCommentId: 1000 }];
    setHeadSha(await commit({ "src/other.ts": "export const rate = 7;\n" }, "unrelated again"));
    const reopened = await review(h, 5);
    expect(h.findings.rows).toMatchObject([{ status: "open" }]);
    expect(reopened.posted).toMatchObject({ event: "REQUEST_CHANGES" });
  });

  // NIC-1815: a finding saved before NIC-1814 has no comment ID; the post step links it first.
  it("links a finding saved without its comment ID, then follows its thread", async () => {
    let threads: ReviewThread[] = [];
    const h = harness({ threads: () => threads });
    await review(h, 1, [finding()]);
    const [row] = h.findings.rows;
    if (row === undefined) throw new Error("expected a finding");
    expect(row.githubCommentId).toBeUndefined();
    h.findings.unlinkedFindings = async () =>
      h.findings.rows.flatMap((known) =>
        known.githubCommentId === undefined
          ? [
              {
                id: known.id,
                tracked: known.status === "open",
                reviewId: 77,
                path: known.path,
                side: known.side,
                line: known.line,
              },
            ]
          : [],
      );
    h.findings.linkComments = async (links) => {
      for (const link of links) {
        const known = h.findings.rows.find((candidate) => candidate.id === link.findingId);
        if (known !== undefined) known.githubCommentId = link.commentId;
      }
      return links.length;
    };
    const github = h.deps.github.bind(h.deps);
    h.deps.github = async (installationId) => ({
      ...(await github(installationId)),
      reviewComments: async () => [
        // Another reviewer's comment at the same place, in another review.
        {
          id: 999,
          pull_request_review_id: 78,
          path: row.path,
          side: row.side,
          line: row.line,
          user: { login: "dev", type: "User" },
        },
        {
          id: 1000,
          pull_request_review_id: 77,
          path: row.path,
          side: row.side,
          line: row.line,
          user: { type: "Bot", login: "lgtmoose[bot]" },
        },
      ],
    });

    threads = [{ resolved: true, firstCommentId: 1000, resolvedBy: "lead" }];
    setHeadSha(await commit({ "src/other.ts": "export const rate = 6;\n" }, "unrelated"));
    const resolved = await review(h, 2);
    expect(h.findings.rows).toMatchObject([{ status: "resolved_by_human", githubCommentId: 1000 }]);
    expect(resolved.posted).toMatchObject({ event: "APPROVE" });
  });

  it("leaves findings as they are when the review threads can't be read", async () => {
    const h = harness({
      commentIds: true,
      threads: () => {
        throw new Error("GraphQL is down");
      },
    });
    await review(h, 1, [finding()]);
    setHeadSha(await commit({ "src/other.ts": "export const rate = 6;\n" }, "unrelated"));
    const second = await review(h, 2);
    expect(h.findings.rows).toMatchObject([{ status: "open" }]);
    expect(second.posted).toMatchObject({ event: "REQUEST_CHANGES" });
    expect(h.logs).toContain("review threads unread");
  });

  it("keeps a finding open when the reviewer is quiet about it after a nearby edit", async () => {
    const h = harness();
    await review(h, 1, [finding({ severity: "should_fix" })]);
    // Another line of the block changes, so the file is read again; the loop line is untouched.
    setHeadSha(
      await commit(
        {
          "src/total.ts": HEAD_TOTAL.replace(
            "sum += items[i].price;",
            "sum += items[i].price ?? 0;",
          ),
        },
        "touch another line",
      ),
    );

    // Told not to repeat our comments, the reviewer says nothing: that doesn't clear it.
    const quiet = await review(h, 2);
    expect(h.findings.rows).toMatchObject([{ status: "open", severity: "should_fix" }]);
    expect(quiet.posted).not.toMatchObject({ event: "APPROVE" });

    // Raised again more severely: not posted again, stored and counted as blocking.
    setHeadSha(
      await commit(
        {
          "src/total.ts": HEAD_TOTAL.replace(
            "sum += items[i].price;",
            "sum += items[i].price ?? 1;",
          ),
        },
        "touch it again",
      ),
    );
    const again = await review(h, 3, [finding()]);
    expect(h.findings.rows).toMatchObject([{ status: "open", severity: "blocking" }]);
    expect(again.posted).toMatchObject({ event: "REQUEST_CHANGES", findings: 0 });
  });

  it("reopens a finding raised again where its line moved to", async () => {
    const h = harness();
    await review(h, 1, [finding()]);
    // The loop line is rewritten with a new variable name: its old line is gone, but the same
    // problem (same fingerprint: names don't count) is found on the new one.
    const renamed = HEAD_TOTAL.replaceAll("[i]", "[j]").replace(
      "let i = 0; i < items.length - 1; i++",
      "let j = 0; j < items.length - 1; j++",
    );
    setHeadSha(await commit({ "src/total.ts": renamed }, "rename"));
    const again = { ...finding(), evidence: "for (let j = 0; j < items.length - 1; j++) {" };

    const { posted } = await review(h, 2, [again]);

    expect(posted).toMatchObject({ event: "REQUEST_CHANGES", findings: 1 });
    expect(h.findings.rows).toMatchObject([{ status: "open", raisedAtSha: headSha }]);
  });

  it("posts one issue raised in two files once, and keeps it open until every place is fixed (NIC-1220)", async () => {
    const h = harness();
    setHeadSha(await commit({ "src/sum.ts": HEAD_TOTAL }, "copy the loop"));
    const onSum = finding({ path: "src/sum.ts" });
    const first = await review(h, 1, [finding(), onSum]);
    // One finding, at the first place by path, with the other kept and listed.
    expect(first.posted).toMatchObject({ event: "REQUEST_CHANGES", findings: 1 });
    expect(h.findings.rows).toHaveLength(1);
    expect(h.findings.rows[0]).toMatchObject({
      status: "open",
      path: "src/sum.ts",
      alsoAt: [{ path: "src/total.ts", line: 3, side: "RIGHT" }],
    });
    expect(h.findings.rows[0]?.body).toContain("The same issue is also at:\nsrc/total.ts:3");

    // Fixed in src/sum.ts only: still open, at its place in src/total.ts.
    setHeadSha(
      await commit(
        { "src/sum.ts": TOTAL.replace("i < items.length; i++", "i <= items.length - 1; i++") },
        "fix one copy",
      ),
    );
    const second = await review(h, 2);
    expect(h.findings.rows).toMatchObject([{ status: "open" }]);
    expect(second.posted).toMatchObject({ event: "REQUEST_CHANGES" });

    // Raised again at the other place: matched to it, not a new finding.
    await review(h, 3, [finding()]);
    expect(h.findings.rows).toHaveLength(1);

    // Fixed at both: its lines are gone.
    setHeadSha(
      await commit(
        { "src/total.ts": TOTAL.replace("i < items.length; i++", "i <= items.length - 1; i++") },
        "fix the other copy",
      ),
    );
    const last = await review(h, 4);
    expect(h.findings.rows).toMatchObject([{ status: "outdated" }]);
    expect(last.posted).toMatchObject({ event: "APPROVE" });
  });

  it("reviews every file afresh after a force-push loses the earlier review's commit", async () => {
    const h = harness();
    await addOther();
    const { prepared: first } = await review(h, 1);
    // Rewrite the branch: same src/total.ts, a new src/other.ts, and the old head collected.
    const old = headSha;
    await git(work, "reset", "--quiet", "--hard", baseSha);
    setHeadSha(
      await commit(
        {
          "src/total.ts": TOTAL.replace("i < items.length; i++", "i < items.length - 1; i++"),
          "src/other.ts": "export const rate = 9;\n",
        },
        "rewritten",
      ),
    );
    await git(remote, "reflog", "expire", "--expire=now", "--all");
    await git(remote, "gc", "--quiet", "--prune=now");

    const { prepared } = await review(h, 2);

    expect(h.runs.runs.get(prepared.runId)).toMatchObject({ kind: "full", fromSha: undefined });
    expect(h.logs).toContain("prepared");
    // As on a first review: src/total.ts is the same blob as reviewed, but its earlier review
    // can't be compared with.
    expect(promptOf(h, prepared.runId)).toContain("src/other.ts");
    expect(promptOf(h, prepared.runId)).toContain("src/total.ts");
    expect(
      h.runs.runs
        .get(first.runId)
        ?.files.map((file) => file.path)
        .toSorted(),
    ).toEqual(["src/other.ts", "src/total.ts"]);
    expect(old).not.toBe(headSha);
  });

  it("outdates a finding whose commit is gone after a force-push, and reopens it if raised again", async () => {
    const h = harness();
    await review(h, 1, [finding({ severity: "should_fix" })]);
    // Rewrite the branch: the commit the finding was raised at is gone, the loop line stays.
    await git(work, "reset", "--quiet", "--hard", baseSha);
    setHeadSha(
      await commit(
        {
          "src/total.ts": HEAD_TOTAL.replace(
            "sum += items[i].price;",
            "sum += items[i].price ?? 0;",
          ),
        },
        "rewritten",
      ),
    );
    await git(remote, "reflog", "expire", "--expire=now", "--all");
    await git(remote, "gc", "--quiet", "--prune=now");

    // Its line can't be followed exactly, so it doesn't stand; the PR is reviewed afresh.
    const second = await review(h, 2);
    expect(h.findings.rows).toMatchObject([{ status: "outdated" }]);
    expect(second.posted).toMatchObject({ event: "APPROVE" });

    // Raised again (the same finding): reopened at its new place, not a second row, and at the
    // more severe of the two severities.
    setHeadSha(
      await commit(
        {
          "src/total.ts": HEAD_TOTAL.replace(
            "sum += items[i].price;",
            "sum += items[i].price ?? 1;",
          ),
        },
        "touch total",
      ),
    );
    const third = await review(h, 3, [finding()]);
    expect(h.findings.rows).toMatchObject([{ status: "open", severity: "blocking" }]);
    expect(third.posted).toMatchObject({ event: "REQUEST_CHANGES" });
  });

  it("doesn't follow a closed finding on a file the PR no longer changes", async () => {
    let threads: ReviewThread[] = [];
    const h = harness({ commentIds: true, threads: () => threads });
    await review(h, 1, [finding()]);
    const raisedAt = headSha;
    threads = [{ resolved: true, firstCommentId: 1000, resolvedBy: "lead" }];
    // src/total.ts back as the base has it: the PR no longer changes it.
    setHeadSha(await commit({ "src/total.ts": TOTAL }, "revert total"));
    await review(h, 2);
    expect(h.findings.rows).toMatchObject([{ status: "resolved_by_human" }]);
    expect(h.fetched.flat()).not.toContain(raisedAt);
  });

  it("skips an unreadable earlier manifest instead of failing the run", async () => {
    const h = harness();
    await addOther();
    const stopped = await prepare(h.deps, JOB, exec(1), SETTINGS);
    await h.deps.runs.supersedeRun(stopped.runId);
    h.objects.set(runKeys(stopped.runId).prepared, JSON.stringify({ version: 9 }));
    setHeadSha(await commit({ "src/other.ts": "export const rate = 6;\n" }, "newer push"));

    const { prepared } = await review(h, 2);

    expect(promptOf(h, prepared.runId)).toContain("src/total.ts");
    expect(h.logs).toContain("skipped an unreadable earlier manifest");
  });

  it("picks up a stopped run's finished batch: skips its unchanged files and posts its findings", async () => {
    const h = harness();
    await addOther();
    const stopped = await prepare(h.deps, JOB, exec(1), SETTINGS);
    h.objects.set(runKeys(stopped.runId).batchOutput(0), JSON.stringify(output()));
    await h.deps.runs.supersedeRun(stopped.runId);
    setHeadSha(await commit({ "src/other.ts": "export const rate = 6;\n" }, "newer push"));

    const { prepared, posted } = await review(h, 2);

    expect(promptOf(h, prepared.runId)).not.toContain("src/total.ts");
    expect(posted).toMatchObject({ event: "REQUEST_CHANGES", findings: 1, reviewed: true });
    // Nothing is recorded for the stopped run: only posted runs' files count as reviewed.
    expect(h.runs.runs.get(stopped.runId)?.files).toEqual([]);
  });

  it("reviews a file again rather than lose findings from a run too far back to pick up", async () => {
    const h = harness();
    await addOther();
    const first = await prepare(h.deps, JOB, exec(1), SETTINGS);
    h.objects.set(runKeys(first.runId).batchOutput(0), JSON.stringify(output()));
    await h.deps.runs.supersedeRun(first.runId);
    // Newer pushes to src/other.ts, each stopped after its batch: src/total.ts stays done.
    for (let n = 2; n <= 1 + RESUME_RUNS; n++) {
      setHeadSha(await commit({ "src/other.ts": `export const rate = ${10 + n};\n` }, `push ${n}`));
      const stopped = await prepare(h.deps, JOB, exec(n), SETTINGS);
      expect(promptOf(h, stopped.runId)).not.toContain("src/total.ts");
      h.objects.set(
        runKeys(stopped.runId).batchOutput(0),
        JSON.stringify(output({ findings: [] })),
      );
      await h.deps.runs.supersedeRun(stopped.runId);
    }
    setHeadSha(await commit({ "src/other.ts": "export const rate = 99;\n" }, "last push"));

    // The first run, the only one with the finding, is now out of reach.
    const { prepared } = await review(h, 9);
    expect(promptOf(h, prepared.runId)).toContain("src/total.ts");
  });

  it("reviews no batch and posts no second approval when the head is the one reviewed last", async () => {
    const h = harness();
    await review(h, 1);
    const { prepared, posted } = await review(h, 2);
    expect(prepared.batches).toEqual([]);
    expect(posted).toMatchObject({ event: "APPROVE", reviewed: false });
    expect(reviews(h)).toBe(1);
  });

  it("posts no second approval only while GitHub has it as approved on this head", async () => {
    const cases = [
      // Still approved, on this commit: nothing to post.
      { state: "APPROVED", onHead: true, push: false, again: false },
      // Dismissed without a push: approve again.
      { state: "DISMISSED", onHead: true, push: false, again: true },
      // After a push the approval is of an older commit: approve the latest push.
      { state: "APPROVED", onHead: false, push: true, again: true },
    ];
    for (const { state, onHead, push, again } of cases) {
      const reviewed = headSha;
      const h = harness({
        review: () => ({ state, commitId: onHead ? headSha : reviewed }),
      });
      await review(h, 1);
      // Shadow mode has no review IDs; a real poster records GitHub's.
      h.runs.pr.lastReviewId = 900;
      if (push) {
        setHeadSha(await commit({ "src/other.ts": "export const rate = 11;\n" }, "push"));
      }

      const { posted } = await review(h, 2);

      expect(posted).toMatchObject({ event: "APPROVE", reviewed: again });
      expect(h.reviewReads).toEqual([900]);
    }
  });

  it("approves again after a push when it can't tell whether the approval stands", async () => {
    const h = harness();
    await review(h, 1);
    setHeadSha(await commit({ "src/other.ts": "export const rate = 8;\n" }, "push"));
    expect((await review(h, 2)).posted).toMatchObject({ event: "APPROVE", reviewed: true });
  });

  it("reviews a failed batch's files on later runs, though the range moves on", async () => {
    const h = harness();
    const first = headSha;
    // No batch output: the batch failed. The head still becomes the start of the next range.
    const failed = await prepare(h.deps, JOB, exec(1), SETTINGS);
    expect((await post(h.deps, failed.runId)).complete).toBe(false);
    expect(h.runs.pr.lastReviewedSha).toBe(first);
    setHeadSha(await commit({ "src/other.ts": "export const rate = 7;\n" }, "unrelated"));

    // Fails again: src/total.ts is still unreviewed, however many runs go by.
    const again = await prepare(h.deps, JOB, exec(2), SETTINGS);
    expect(promptOf(h, again.runId)).toContain("src/total.ts");
    // Nothing has been reviewed yet, so there is nothing to compare with: still a full review.
    expect(h.runs.runs.get(again.runId)).toMatchObject({ kind: "full" });
    await post(h.deps, again.runId);
    setHeadSha(await commit({ "src/other.ts": "export const rate = 17;\n" }, "unrelated again"));

    const { prepared } = await review(h, 3);
    expect(promptOf(h, prepared.runId)).toContain("src/total.ts");

    // Once it's been reviewed, it's done.
    setHeadSha(await commit({ "src/other.ts": "export const rate = 27;\n" }, "and again"));
    const { prepared: after } = await review(h, 4);
    expect(promptOf(h, after.runId)).not.toContain("src/total.ts");
  });

  it("reviews a file again when it returns to a blob whose finding was marked outdated", async () => {
    const h = harness();
    await review(h, 1, [finding()]);
    setHeadSha(
      await commit(
        { "src/total.ts": TOTAL.replace("i < items.length; i++", "i <= items.length - 1; i++") },
        "fix",
      ),
    );
    expect((await review(h, 2)).posted).toMatchObject({ event: "APPROVE" });
    expect(h.findings.rows).toMatchObject([{ status: "outdated" }]);
    // Revert the fix: src/total.ts is back at the blob run 1 reviewed.
    setHeadSha(await commit({ "src/total.ts": HEAD_TOTAL }, "revert the fix"));

    const { prepared, posted } = await review(h, 3, [finding()]);

    expect(promptOf(h, prepared.runId)).toContain("src/total.ts");
    // The outdated finding's line is back, so it reopens; the model's repeat isn't posted twice.
    expect(posted).toMatchObject({ event: "REQUEST_CHANGES", findings: 0 });
    expect(h.findings.rows).toMatchObject([{ status: "open" }]);
  });

  it("reopens an outdated finding when its line comes back without the file being reviewed", async () => {
    const h = harness();
    await review(h, 1, [finding()]);
    const reviewed = headSha;
    setHeadSha(
      await commit(
        { "src/total.ts": TOTAL.replace("i < items.length; i++", "i <= items.length - 1; i++") },
        "fix",
      ),
    );
    // The fix's run has a failed batch (no output), so the head it reviewed isn't recorded.
    const fixRun = await prepare(h.deps, JOB, exec(2), SETTINGS);
    await post(h.deps, fixRun.runId);
    expect(h.findings.rows).toMatchObject([{ status: "outdated" }]);
    expect(reviewed).not.toBe(h.runs.pr.lastReviewedSha);
    // Revert the fix: src/total.ts is as it was at the reviewed head, so nothing is in range.
    setHeadSha(await commit({ "src/total.ts": HEAD_TOTAL }, "revert the fix"));

    const { prepared, posted } = await review(h, 3);

    expect(prepared.batches).toEqual([]);
    expect(h.findings.rows).toMatchObject([{ status: "open" }]);
    expect(posted.event).toBe("REQUEST_CHANGES");
  });

  it("posts a review when the event changes though the label doesn't", async () => {
    const h = harness();
    const shouldFix = finding({
      severity: "should_fix",
      line: 6,
      title: "Sum isn't rounded",
      evidence: "return sum;",
    });
    await review(h, 1, [finding(), shouldFix]);
    // Fix the blocking loop; the should-fix line stays.
    setHeadSha(
      await commit(
        { "src/total.ts": TOTAL.replace("i < items.length; i++", "i <= items.length - 1; i++") },
        "fix",
      ),
    );

    // The reviewer raises the should-fix one again; the loop finding is gone with its line.
    const { posted } = await review(h, 2, [shouldFix]);

    // Same "changes" label, but REQUEST_CHANGES became COMMENT: the old review must not stand.
    expect(posted).toMatchObject({ event: "COMMENT", findings: 0, reviewed: true });
    expect(reviews(h)).toBe(2);
    expect(h.runs.pr.lastReviewEvent).toBe("COMMENT");
  });

  it("reopens an outdated old-side finding only once the PR deletes its line again", async () => {
    const h = harness();
    // The PR deletes "return sum;" (line 6 of the base): a finding on the deleted line.
    const without = HEAD_TOTAL.replace("  return sum;\n", "");
    setHeadSha(await commit({ "src/total.ts": without }, "drop the return"));
    const left = finding({
      side: "LEFT",
      line: 6,
      title: "Return was removed",
      evidence: "return sum;",
    });
    await review(h, 1, [left]);
    // Put the return back: the PR no longer deletes the line, so the finding is outdated.
    setHeadSha(await commit({ "src/total.ts": HEAD_TOTAL }, "restore the return"));
    await review(h, 2);
    expect(h.findings.rows).toMatchObject([{ status: "outdated" }]);
    // The file is still in the PR (its loop change), but line 6 isn't deleted: stays outdated.
    setHeadSha(
      await commit(
        { "src/total.ts": HEAD_TOTAL.replace("let sum = 0;", "let sum = 0; // start") },
        "touch another line",
      ),
    );
    await review(h, 3);
    expect(h.findings.rows).toMatchObject([{ status: "outdated" }]);

    setHeadSha(await commit({ "src/total.ts": without }, "drop the return again"));
    // Deleted again: it reopens, and the reviewer, reading the file again, raises it again.
    await review(h, 4, [left]);
    expect(h.findings.rows).toMatchObject([{ status: "open" }]);
  });

  it("keeps a merged finding's old-side place across runs, so a re-raise there matches it (NIC-1220)", async () => {
    const h = harness();
    // The PR deletes "return sum;" from src/total.ts and adds src/sum.ts with one.
    const without = HEAD_TOTAL.replace("  return sum;\n", "");
    setHeadSha(await commit({ "src/total.ts": without, "src/sum.ts": HEAD_TOTAL }, "move it"));
    const left = finding({
      side: "LEFT",
      line: 6,
      title: "Return was removed",
      evidence: "return sum;",
    });
    const onSum = finding({ path: "src/sum.ts", line: 6, title: "Return was removed" });
    await review(h, 1, [left, onSum]);
    expect(h.findings.rows).toHaveLength(1);
    expect(h.findings.rows[0]).toMatchObject({
      path: "src/sum.ts",
      side: "RIGHT",
      alsoAt: [{ path: "src/total.ts", line: 6, side: "LEFT" }],
    });

    // An unrelated push, then the reviewer raises it on the deleted line alone: matched to the
    // merged finding through its old-side place, not a new one.
    setHeadSha(await commit({ "src/other.ts": "export const rate = 6;\n" }, "unrelated"));
    await review(h, 2, [left]);
    expect(h.findings.rows).toHaveLength(1);
    expect(h.findings.rows).toMatchObject([{ status: "open" }]);
  });

  it("outdates an old-side finding whose raised-at commit shares no history with the base", async () => {
    const h = harness();
    const left = finding({
      side: "LEFT",
      line: 3,
      title: "Old bound was right",
      evidence: "for (let i = 0; i < items.length; i++) {",
    });
    await review(h, 1, [left]);
    // A commit with no history in common with the PR (an orphan branch on the remote).
    await git(work, "checkout", "--quiet", "--orphan", "unrelated");
    const orphan = await commit({ "x.txt": "x\n" }, "orphan");
    await git(work, "checkout", "--quiet", "feature");
    const row = h.findings.rows[0];
    if (row === undefined) throw new Error("expected a recorded finding");
    row.raisedAtSha = orphan;
    setHeadSha(await commit({ "src/other.ts": "export const rate = 4;\n" }, "unrelated push"));

    // Its lines can't be followed exactly: it doesn't stand.
    await expect(review(h, 2)).resolves.toBeDefined();
    expect(h.findings.rows).toMatchObject([{ status: "outdated" }]);
  });

  it("reviews a push that only deletes a base line, instead of approving it as covered", async () => {
    const h = harness();
    await review(h, 1);
    expect(h.runs.pr.lastReviewEvent).toBe("APPROVE");
    // Only deletes a line the base has: the PR adds nothing new.
    setHeadSha(
      await commit(
        { "src/total.ts": HEAD_TOTAL.replace("    sum += items[i].price;\n", "") },
        "drop a base line",
      ),
    );

    const { prepared } = await review(h, 2);

    expect(prepared.batches).toHaveLength(1);
    const prompt = promptOf(h, prepared.runId);
    expect(prompt).toContain("src/total.ts");
    expect(prompt).toContain("Deleted since the last review: LEFT line 4.");
  });

  it("doesn't review a file again when only a base merge changed its blob", async () => {
    const h = harness();
    await addOther();
    await review(h, 1);
    // main appends to src/total.ts, far from the PR's change, and the PR merges main.
    await git(work, "checkout", "--quiet", "main");
    setBaseSha(await commit({ "src/total.ts": `${TOTAL}export const unit = 1;\n` }, "main edit"));
    await git(work, "checkout", "--quiet", "feature");
    await git(work, "merge", "--quiet", "--no-edit", "main");
    await git(work, "push", "--quiet", "--force", "--all", "origin");
    setHeadSha(await git(work, "rev-parse", "HEAD"));

    const { prepared } = await review(h, 2);

    expect(h.runs.runs.get(prepared.runId)).toMatchObject({ kind: "incremental" });
    expect(prepared.batches).toEqual([]);
  });

  it("reviews what a failed batch's files stopped adding, on a later run", async () => {
    const h = harness();
    const CHECK = "  if (items.length === 0) return 0;\n";
    // Run 1 reviews a check the PR adds, and a change to src/other.ts.
    const withCheck = HEAD_TOTAL.replace("  let sum = 0;\n", `  let sum = 0;\n${CHECK}`);
    setHeadSha(
      await commit(
        { "src/total.ts": withCheck, "src/other.ts": "export const rate = 3;\n" },
        "add a check",
      ),
    );
    await review(h, 1);
    // The next push drops the check and reverts src/other.ts; that run's batch fails.
    setHeadSha(await commit({ "src/total.ts": HEAD_TOTAL, "src/other.ts": OTHER }, "drop them"));
    const failed = await prepare(h.deps, JOB, exec(2), SETTINGS);
    await post(h.deps, failed.runId);
    expect(h.runs.pr.lastReviewedSha).toBe(headSha);
    // A later, unrelated push: both are still compared with run 1's review.
    setHeadSha(await commit({ "src/new.ts": "export const later = true;\n" }, "later"));

    const { prepared } = await review(h, 3);

    const prompt = promptOf(h, prepared.runId);
    expect(prompt).toContain("src/total.ts");
    expect(prompt).toContain("if (items.length === 0) return 0;");
    expect(prompt).toContain("no longer adds");
    // src/other.ts is back as the base has it: nothing to review. Its revert needs no batch,
    // so run 2's summary already reported what it no longer adds.
    expect(prompt).not.toContain("src/other.ts");
    const summaries = JSON.stringify(shadowRecords(h.objects, "summary-comment"));
    expect(summaries).toContain("No longer changed by the PR");
    expect(summaries).toContain("`src/other.ts`");
  });

  it("follows an old-side finding on a renamed file across base edits", async () => {
    const h = harness();
    // The PR renames src/total.ts and deletes its return; main later edits the file's top.
    await git(work, "mv", "src/total.ts", "src/sum.ts");
    setHeadSha(await commit({ "src/sum.ts": HEAD_TOTAL.replace("  return sum;\n", "") }, "rename"));
    const left = finding({
      path: "src/sum.ts",
      side: "LEFT",
      line: 6,
      title: "Return was removed",
      evidence: "return sum;",
    });
    await review(h, 1, [left]);
    await git(work, "checkout", "--quiet", "main");
    setBaseSha(await commit({ "src/total.ts": `// header\n// more\n${TOTAL}` }, "main edit"));
    await git(work, "checkout", "--quiet", "feature");
    await git(work, "merge", "--quiet", "--no-edit", "main");
    await git(work, "push", "--quiet", "--force", "--all", "origin");
    setHeadSha(await git(work, "rev-parse", "HEAD"));

    // If the reviewer reads the file again, it raises the finding again where the line is now.
    await review(h, 2, [{ ...left, line: 8 }]);

    // Still deleted, two lines further down the base.
    expect(h.findings.rows).toMatchObject([{ status: "open" }]);
  });

  it("places an old-side finding under the file's new name after the PR renames it", async () => {
    const h = harness();
    // The PR deletes the return, and is reviewed; then it renames the file.
    setHeadSha(
      await commit({ "src/total.ts": HEAD_TOTAL.replace("  return sum;\n", "") }, "drop return"),
    );
    const left = finding({
      side: "LEFT",
      line: 6,
      title: "Return was removed",
      evidence: "return sum;",
    });
    await review(h, 1, [left]);
    await git(work, "mv", "src/total.ts", "src/sum.ts");
    setHeadSha(await commit({}, "rename"));

    // Raised again under the new name: the same finding, not posted again.
    const again = await review(h, 2, [{ ...left, path: "src/sum.ts" }]);
    expect(again.posted).toMatchObject({ findings: 0 });
    expect(h.findings.rows).toMatchObject([{ status: "open", path: "src/total.ts" }]);
  });

  it("follows an old-side finding when the base renames the file and the PR is rebased", async () => {
    const h = harness();
    setHeadSha(
      await commit({ "src/total.ts": HEAD_TOTAL.replace("  return sum;\n", "") }, "drop return"),
    );
    const left = finding({
      side: "LEFT",
      line: 6,
      title: "Return was removed",
      evidence: "return sum;",
    });
    await review(h, 1, [left]);
    // Main renames the file; the PR is rebased onto it, so it now deletes the return in
    // src/sum.ts.
    await git(work, "checkout", "--quiet", "main");
    await git(work, "mv", "src/total.ts", "src/sum.ts");
    setBaseSha(await commit({}, "main: rename"));
    await git(work, "checkout", "--quiet", "feature");
    await git(work, "rebase", "--quiet", "main");
    await git(work, "push", "--quiet", "--force", "--all", "origin");
    setHeadSha(await git(work, "rev-parse", "HEAD"));

    await review(h, 2);
    // Still deleted, under the base's new name: it stands.
    expect(h.findings.rows).toMatchObject([{ status: "open" }]);
    // Raised again there: the same finding.
    setHeadSha(await commit({ "src/other.ts": "export const rate = 6;\n" }, "unrelated"));
    const again = await review(h, 3, [{ ...left, path: "src/sum.ts" }]);
    expect(again.posted).toMatchObject({ findings: 0 });
  });

  it("follows a resolved finding when the base renames its file and the PR is rebased", async () => {
    let threads: ReviewThread[] = [];
    const h = harness({ commentIds: true, threads: () => threads });
    await review(h, 1, [finding()]);
    threads = [{ resolved: true, firstCommentId: 1000, resolvedBy: "lead" }];
    // Main renames the file; the PR is rebased onto it, its change now in src/sum.ts.
    await git(work, "checkout", "--quiet", "main");
    await git(work, "mv", "src/total.ts", "src/sum.ts");
    setBaseSha(await commit({}, "main: rename"));
    await git(work, "checkout", "--quiet", "feature");
    await git(work, "rebase", "--quiet", "main");
    await git(work, "push", "--quiet", "--force", "--all", "origin");
    setHeadSha(await git(work, "rev-parse", "HEAD"));

    // Raised again under the new name: the person's decision still wins.
    const again = await review(h, 2, [finding({ path: "src/sum.ts" })]);
    expect(again.posted).toMatchObject({ event: "APPROVE", findings: 0 });
    expect(h.findings.rows).toMatchObject([{ status: "resolved_by_human" }]);
  });

  it("follows a resolved finding on a file the PR added and then renamed", async () => {
    let threads: ReviewThread[] = [];
    const h = harness({ commentIds: true, threads: () => threads });
    setHeadSha(await commit({ "src/rates.ts": "export const rate = 1 / 0;\n" }, "add rates"));
    const added = finding({
      path: "src/rates.ts",
      line: 1,
      title: "Rate divides by zero",
      evidence: "1 / 0",
    });
    await review(h, 1, [added]);
    threads = [{ resolved: true, firstCommentId: 1000, resolvedBy: "lead" }];
    await git(work, "mv", "src/rates.ts", "src/rate.ts");
    setHeadSha(await commit({}, "rename rates"));

    const again = await review(h, 2, [{ ...added, path: "src/rate.ts" }]);
    expect(again.posted).toMatchObject({ event: "APPROVE", findings: 0 });
    expect(h.findings.rows).toMatchObject([{ status: "resolved_by_human" }]);
  });

  it("follows a resolved finding on a rewritten file the PR then renames with a small edit", async () => {
    let threads: ReviewThread[] = [];
    const h = harness({ commentIds: true, threads: () => threads });
    // The PR rewrites src/total.ts: against the base, nothing of it is left.
    const rewritten = [
      "export function grandTotal(orders: Order[]): number {",
      "  return orders.reduce((all, order) => all + order.amount * order.rate, 0);",
      "}",
      "",
      "export function averageOrder(orders: Order[]): number {",
      "  return grandTotal(orders) / orders.length;",
      "}",
      "",
    ].join("\n");
    setHeadSha(await commit({ "src/total.ts": rewritten }, "rewrite total"));
    const average = finding({
      line: 6,
      title: "Average divides by zero for no orders",
      evidence: "grandTotal(orders) / orders.length",
    });
    await review(h, 1, [average]);
    threads = [{ resolved: true, firstCommentId: 1000, resolvedBy: "lead" }];
    // Renamed with a small edit: against the base it's a deletion and an addition, but a rename
    // since the finding's commit.
    await git(work, "mv", "src/total.ts", "src/orders.ts");
    setHeadSha(
      await commit({ "src/orders.ts": `// Order totals.\n${rewritten}` }, "rename to orders.ts"),
    );

    const again = await review(h, 2, [{ ...average, path: "src/orders.ts", line: 7 }]);
    expect(again.posted).toMatchObject({ event: "APPROVE", findings: 0 });
    expect(h.findings.rows).toMatchObject([{ status: "resolved_by_human" }]);
  });

  const REWRITTEN = [
    "export function grandTotal(orders: Order[]): number {",
    "  return orders.reduce((all, order) => all + order.amount * order.rate, 0);",
    "}",
    "",
    "export function averageOrder(orders: Order[]): number {",
    "  return grandTotal(orders) / orders.length;",
    "}",
    "",
  ].join("\n");
  // On the base's `return sum;`, which the rewrite deletes.
  const droppedReturn = finding({
    side: "LEFT",
    line: 6,
    title: "Return was removed",
    evidence: "return sum;",
  });

  it("keeps an old-side finding in a rewritten file the PR then renames", async () => {
    const h = harness();
    setHeadSha(await commit({ "src/total.ts": REWRITTEN }, "rewrite total"));
    await review(h, 1, [droppedReturn]);
    // Renamed with a small edit: on the head side a rename, on the base side src/total.ts is
    // still deleted, its return with it.
    await git(work, "mv", "src/total.ts", "src/orders.ts");
    setHeadSha(await commit({ "src/orders.ts": `// Order totals.\n${REWRITTEN}` }, "rename"));

    const again = await review(h, 2);
    expect(h.findings.rows).toMatchObject([{ status: "open" }]);
    expect(again.posted).toMatchObject({ event: "REQUEST_CHANGES" });
  });

  /** The PR renames src/total.ts to src/sum.ts and drops its return: an old-side finding on it. */
  async function renamedWithDroppedReturn() {
    await git(work, "mv", "src/total.ts", "src/sum.ts");
    setHeadSha(await commit({ "src/sum.ts": HEAD_TOTAL.replace("  return sum;\n", "") }, "rename"));
    return finding({
      path: "src/sum.ts",
      side: "LEFT",
      line: 6,
      title: "Return was removed",
      evidence: "return sum;",
    });
  }

  it("keeps an old-side finding through a second rename by the PR", async () => {
    const h = harness();
    const left = await renamedWithDroppedReturn();
    await review(h, 1, [left]);
    // Renamed again; the base's return is still deleted.
    await git(work, "mv", "src/sum.ts", "src/amount.ts");
    setHeadSha(await commit({}, "rename again"));

    const again = await review(h, 2, [{ ...left, path: "src/amount.ts" }]);
    expect(h.findings.rows).toMatchObject([{ status: "open", basePath: "src/total.ts" }]);
    expect(again.posted).toMatchObject({ event: "REQUEST_CHANGES", findings: 0 });
  });

  /** The PR deletes src/total.ts's return: an old-side finding on it, then its commit is gone. */
  async function droppedReturnThenForcePushed(
    h: ReturnType<typeof harness>,
    redo: () => Promise<void>,
  ) {
    setHeadSha(
      await commit({ "src/total.ts": HEAD_TOTAL.replace("  return sum;\n", "") }, "drop return"),
    );
    await review(h, 1, [droppedReturn]);
    await redo();
    await git(remote, "reflog", "expire", "--expire=now", "--all");
    await git(remote, "gc", "--quiet", "--prune=now");
  }

  it("outdates an old-side finding whose commit is gone once the PR keeps its line", async () => {
    const h = harness();
    await droppedReturnThenForcePushed(h, async () => {
      // Redone: still changes the file, but no longer deletes the return.
      await git(work, "reset", "--quiet", "--hard", baseSha);
      setHeadSha(await commit({ "src/total.ts": HEAD_TOTAL }, "redone, return kept"));
    });

    const again = await review(h, 2);
    expect(h.findings.rows).toMatchObject([{ status: "outdated" }]);
    expect(again.posted).toMatchObject({ event: "APPROVE" });
  });

  it("keeps a resolved old-side finding resolved through a second rename by the PR", async () => {
    let threads: ReviewThread[] = [];
    const h = harness({ commentIds: true, threads: () => threads });
    const left = await renamedWithDroppedReturn();
    await review(h, 1, [left]);
    threads = [{ resolved: true, firstCommentId: 1000, resolvedBy: "lead" }];
    await git(work, "mv", "src/sum.ts", "src/amount.ts");
    setHeadSha(await commit({}, "rename again"));

    const again = await review(h, 2, [{ ...left, path: "src/amount.ts" }]);
    expect(again.posted).toMatchObject({ event: "APPROVE", findings: 0 });
    expect(h.findings.rows).toMatchObject([{ status: "resolved_by_human" }]);
  });

  it("skips following findings when there are none", async () => {
    const h = harness();
    await review(h, 1);
    expect(h.fetched).toEqual([]);
  });

  it("reviews a change again when it's re-applied after a full revert", async () => {
    const h = harness();
    await addOther();
    await review(h, 1);
    // Revert src/other.ts to the base: the PR no longer changes it.
    setHeadSha(await commit({ "src/other.ts": OTHER }, "revert other"));
    await review(h, 2);
    // Re-apply the reviewed change: the same blob as run 1 saw, but run 2 saw the base's.
    setHeadSha(await commit({ "src/other.ts": "export const rate = 3;\n" }, "re-apply"));

    const { prepared } = await review(h, 3);

    expect(promptOf(h, prepared.runId)).toContain("src/other.ts");
  });

  it("fetches the commits of outdated findings only while the PR changes their file", async () => {
    const h = harness();
    await addOther();
    const raised = headSha;
    await review(h, 1, [finding()]);
    // Fix the loop line: the finding goes outdated, but the PR still changes the file.
    setHeadSha(
      await commit(
        { "src/total.ts": TOTAL.replace("i < items.length; i++", "i <= items.length - 1; i++") },
        "fix",
      ),
    );
    await review(h, 2);
    expect(h.findings.rows).toMatchObject([{ status: "outdated" }]);
    expect(h.fetched.at(-1)).toEqual([raised]);
    // Revert src/total.ts to the base: the PR leaves it alone, so the finding isn't followed.
    setHeadSha(await commit({ "src/total.ts": TOTAL }, "leave total.ts alone"));
    await review(h, 3);
    expect(h.fetched.at(-1)).toEqual([]);
  });

  it("logs carried batches and carried findings separately", async () => {
    const h = harness();
    await addOther();
    const stopped = await prepare(h.deps, JOB, exec(1), SETTINGS);
    const two = [
      finding(),
      finding({ title: "Total isn't rounded", line: 6, evidence: "return sum;" }),
    ];
    h.objects.set(runKeys(stopped.runId).batchOutput(0), JSON.stringify(output({ findings: two })));
    await h.deps.runs.supersedeRun(stopped.runId);
    setHeadSha(await commit({ "src/other.ts": "export const rate = 6;\n" }, "newer push"));

    await prepare(h.deps, JOB, exec(2), SETTINGS);

    expect(h.logFields.findLast((entry) => entry.message === "prepared")).toMatchObject({
      carriedBatches: 1,
      carriedFindings: 2,
    });
  });

  it("posts a run prepared before incremental reviews (manifest version 1)", async () => {
    const h = harness();
    const prepared = await prepare(h.deps, JOB, exec(1), SETTINGS);
    const key = runKeys(prepared.runId).prepared;
    const manifest = JSON.parse(h.objects.get(key) ?? "{}") as {
      version: number;
      review: Record<string, unknown>;
    };
    for (const field of ["kind", "done", "carried", "unchanged", "noLongerChanged"]) {
      delete manifest.review[field];
    }
    h.objects.set(key, JSON.stringify({ ...manifest, version: 1 }));
    h.objects.set(runKeys(prepared.runId).batchOutput(0), JSON.stringify(output()));

    expect(await post(h.deps, prepared.runId)).toMatchObject({
      event: "REQUEST_CHANGES",
      findings: 1,
    });
  });

  describe("a draft (NIC-2113)", () => {
    async function drafted() {
      const h = harness();
      const state = { draft: true };
      const reader = (await h.deps.github(99)).reader;
      const original = reader.pull.bind(reader);
      reader.pull = async (target) => ({ ...(await original(target)), draft: state.draft });
      return { h, state };
    }
    const ASKED = { ...JOB, requested: "review" as const, actor: "lead" };
    /** What the dispatcher makes of `ready_for_review` on a reviewed head. */
    const READY: WorkflowJob = {
      ...ASKED,
      kind: "pr_ready",
      claimsOnly: true,
      verifySettled: true,
    };
    async function runJob(h: ReturnType<typeof harness>, n: number, job: WorkflowJob) {
      const prepared = await prepare(h.deps, job, exec(n), SETTINGS);
      for (const batch of prepared.batches) {
        const key = runKeys(prepared.runId).batchOutput(batch.index);
        h.objects.set(key, JSON.stringify(output({ findings: [] })));
      }
      return { prepared, posted: await post(h.deps, prepared.runId) };
    }
    const events = (h: ReturnType<typeof harness>) =>
      shadowRecords(h.objects, "review").map((review) => review.event);

    it("is held when clean, and approved with no new review once it's ready", async () => {
      const { h, state } = await drafted();
      expect((await runJob(h, 1, ASKED)).posted).toMatchObject({ event: "COMMENT" });
      expect(shadowRecords(h.objects, "check-run").at(-1)).toMatchObject({
        conclusion: "action_required",
        title: "Approval waits until this is ready for review: no open findings",
      });
      state.draft = false;
      const ready = await runJob(h, 2, READY);
      expect(ready.prepared.batches).toEqual([]);
      expect(ready.posted).toMatchObject({ event: "APPROVE", reviewed: true });
      // Turned back into a draft and ready again: the approval still stands, so nothing is posted.
      expect((await runJob(h, 3, READY)).posted).toMatchObject({ reviewed: false });
      expect(events(h)).toEqual(["COMMENT", "APPROVE"]);
    });

    it("is read as the decision is made: ready, or a draft, since the run started", async () => {
      for (const draft of [true, false]) {
        const { h, state } = await drafted();
        state.draft = draft;
        const prepared = await prepare(h.deps, ASKED, exec(1), SETTINGS);
        h.objects.set(
          runKeys(prepared.runId).batchOutput(0),
          JSON.stringify(output({ findings: [] })),
        );
        state.draft = !draft;
        expect(await post(h.deps, prepared.runId)).toMatchObject({
          event: draft ? "APPROVE" : "COMMENT",
        });
      }
    });

    it("gets a decision from a full review after a force-push back to an earlier commit", async () => {
      const { h, state } = await drafted();
      const first = headSha;
      await runJob(h, 1, ASKED);
      await addOther();
      await runJob(h, 2, ASKED);
      setHeadSha(first);
      state.draft = false;
      // Marked ready there, its decision isn't made again: the last review was of the other head.
      expect((await prepare(h.deps, READY, exec(3), SETTINGS)).superseded).toBe(true);
      const full = { ...ASKED, requested: "full_review" as const };
      expect((await runJob(h, 4, full)).posted).toMatchObject({ event: "APPROVE", reviewed: true });
    });

    it("answers a reply on an unreviewed head without reviewing it", async () => {
      const { h } = await drafted();
      const reply = { ...ASKED, requested: "replies" as const };
      const prepared = await prepare(h.deps, reply, exec(1), SETTINGS);
      expect(prepared).toMatchObject({ batches: [] });
      const manifest = JSON.parse(h.objects.get(runKeys(prepared.runId).prepared) ?? "") as {
        conversationOnly?: boolean;
      };
      expect(manifest.conversationOnly).toBe(true);
    });
  });

  describe("a verify run's decision on a reviewed head (NIC-1396)", () => {
    /** The job a verify run's finish queues for the head (`decideAfterVerifyRun`). */
    const decide = (head = headSha): WorkflowJob => ({
      ...JOB,
      headSha: head,
      requested: "review",
      actor: "dev",
      claimsOnly: true,
      verifySettled: true,
    });
    const checks = (h: ReturnType<typeof harness>) =>
      shadowRecords(h.objects, "check-run").map((check) => check.conclusion);

    /** A repository whose automatic reviews pause after two. */
    const PAUSING = "review:\n  auto_pause_after: 2\n";

    it("turns the check red for an open blocking verify finding, and clears it once none is open", async () => {
      const h = harness({ config: PAUSING });
      let open = 0;
      h.deps.findings.openVerifyBlocking = async () => open;
      expect((await review(h, 1)).posted).toMatchObject({ event: "APPROVE" });
      expect(checks(h)).toEqual(["success"]);
      const approved = h.runs.pr.statusLabel;
      expect(approved).toBeDefined();

      // A blocking verify run failed a scenario at this head: decided again, with no batches.
      open = 1;
      const failed = await prepare(h.deps, decide(), exec(2), SETTINGS);
      expect(failed).toMatchObject({ superseded: false, batches: [] });
      // Its event isn't the PR's last review's (NIC-1715): it posts the request for changes.
      expect(await post(h.deps, failed.runId)).toMatchObject({
        event: "REQUEST_CHANGES",
        reviewed: true,
      });
      expect(checks(h)).toEqual(["success", "failure"]);
      // No finding is open, so the title says what blocks instead (NIC-1647).
      expect(shadowRecords(h.objects, "check-run").at(-1)).toMatchObject({
        title:
          "Changes requested: a failed verify scenario blocks the merge: raised by a verify run with verify.blocking: true, see its comment",
      });
      expect(h.runs.pr.statusLabel).toBeDefined();
      expect(h.runs.pr.statusLabel).not.toBe(approved);
      expect(String(shadowRecords(h.objects, "summary-comment").at(-1)?.body)).toContain(
        "a failed verify scenario blocks the merge",
      );

      // A later run passes it: decided again, and the check is green.
      open = 0;
      const passed = await prepare(h.deps, decide(), exec(3), SETTINGS);
      expect(passed).toMatchObject({ superseded: false, batches: [] });
      expect(await post(h.deps, passed.runId)).toMatchObject({ event: "APPROVE", findings: 0 });
      expect(checks(h)).toEqual(["success", "failure", "success"]);
      // Each decision whose event changed posts a review (NIC-1715), so the PR's latest review
      // isn't the request for changes the closed finding made.
      expect(shadowRecords(h.objects, "review").map((review) => review.event)).toEqual([
        "APPROVE",
        "REQUEST_CHANGES",
        "APPROVE",
      ]);
      expect(h.runs.pr.lastReviewEvent).toBe("APPROVE");
      expect(h.runs.pr.statusLabel).toBe(approved);
      // Nobody asked for a review: the count isn't started over, and neither decision run takes
      // the place of the run a request left out of it.
      expect(h.runs.pause.arms).toEqual([]);
      expect(h.runs.pause.noted).toEqual([]);
    });

    it("doesn't count decision runs between pushes toward auto_pause_after", async () => {
      const h = harness({ config: PAUSING });
      let open = 0;
      h.deps.findings.openVerifyBlocking = async () => open;
      await review(h, 1);
      // One automatic review so far (the store counts; its query leaves out runs that review no
      // code, run-store.test.ts).
      h.runs.pause.reviews = 1;
      for (const [n, blocking] of [
        [2, 1],
        [3, 0],
      ] as const) {
        open = blocking;
        const prepared = await prepare(h.deps, decide(), exec(n), SETTINGS);
        expect(prepared).toMatchObject({ superseded: false, batches: [] });
        await post(h.deps, prepared.runId);
        expect(h.runs.runs.get(prepared.runId)?.reviewsCode).toBe(false);
      }
      expect(h.runs.pause).toMatchObject({ reviews: 1, arms: [], noted: [], resets: 0 });
      // The next push is reviewed: only one automatic review counts.
      await addOther();
      const next = await review(h, 4);
      expect(next.prepared).toMatchObject({ superseded: false });
      expect(next.posted).toMatchObject({ reviewed: true });
    });

    it("decides nothing on a head that isn't reviewed: its review counts the findings", async () => {
      const h = harness();
      h.deps.findings.openVerifyBlocking = async () => 1;
      const prepared = await prepare(h.deps, decide(), exec(1), SETTINGS);
      expect(prepared).toMatchObject({ superseded: true, batches: [] });
      expect(h.runs.runs.get(prepared.runId)).toMatchObject({
        status: "turned_away",
        turnedAway: "not_a_trigger",
      });
      expect(checks(h)).toEqual([]);
    });

    it("decides nothing for an older head", async () => {
      const h = harness();
      h.deps.findings.openVerifyBlocking = async () => 0;
      await review(h, 1);
      const older = headSha;
      await addOther();
      await review(h, 2);
      h.deps.findings.openVerifyBlocking = async () => 1;
      const prepared = await prepare(h.deps, decide(older), exec(3), SETTINGS);
      expect(prepared).toMatchObject({ superseded: true, batches: [] });
      expect(checks(h)).toEqual(["success", "success"]);
    });

    it("posts a review after shadow mode, though a shadow run recorded the same event (NIC-1745)", async () => {
      const h = harness();
      h.deps.shadow = true;
      h.deps.findings.openVerifyBlocking = async () => 0;
      await review(h, 1);
      // In shadow mode, the record is all there is: the same event posts nothing more.
      const shadow = await prepare(h.deps, decide(), exec(2), SETTINGS);
      expect(await post(h.deps, shadow.runId)).toMatchObject({ event: "APPROVE", reviewed: false });
      expect(h.runs.pr.lastReviewEvent).toBe("APPROVE");

      h.deps.shadow = false;
      const live = await prepare(h.deps, decide(), exec(3), SETTINGS);
      expect(await post(h.deps, live.runId)).toMatchObject({ event: "APPROVE", reviewed: true });
      expect(h.runs.pr.reviewLive).toBe(true);
      // That one is on GitHub: from then on the same event posts nothing.
      const again = await prepare(h.deps, decide(), exec(4), SETTINGS);
      expect(await post(h.deps, again.runId)).toMatchObject({ event: "APPROVE", reviewed: false });
    });

    it("in shadow mode, decides as a shadow run: recorded, never posted", async () => {
      const h = harness();
      h.deps.shadow = true;
      h.deps.findings.openVerifyBlocking = async () => 0;
      await review(h, 1);
      h.deps.findings.openVerifyBlocking = async () => 1;
      const prepared = await prepare(h.deps, decide(), exec(2), SETTINGS);
      expect(await post(h.deps, prepared.runId)).toMatchObject({ event: "REQUEST_CHANGES" });
      // A shadow run: its review, check run and label stay in the shadow records.
      expect(h.runs.runs.get(prepared.runId)?.shadow).toBe(true);
      expect(h.runs.pr.reviewLive).toBeUndefined();
    });
  });
});
