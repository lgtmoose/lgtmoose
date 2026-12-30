/** The post step and the check run it reports on. */
import { budgetsSchema, parseDeployConfig } from "@lgtmoose/config";
import type { Finding, ReviewDecision } from "@lgtmoose/core";
import { headKeys, runKeys } from "@lgtmoose/pipeline";
import { DismissalError, GitHubError, type Poster, queuedCheckExternalId } from "@lgtmoose/poster";
import { describe, expect, it } from "vitest";
import { endCheckRun, startCheckRun } from "./check-run-lifecycle.js";
import { parseJob, type WorkflowJob } from "./job.js";
import {
  clearsChangesRequested,
  coveringReviews,
  OFF_ECS_CLAIM_TTL_MS,
  post,
  type PostAttempt,
  reviewMarker,
  SUMMARY_MARKER,
} from "./post.js";
import { prepare, type RunManifest } from "./prepare.js";
import { runCommand } from "./run.js";
import {
  baseSha,
  commit,
  EXECUTION,
  finding,
  git,
  harness,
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

useRepository();

describe("a finding with a character Postgres can't store (NIC-2374)", () => {
  it("is stored without it, and the check run, summary and label are written", async () => {
    const h = harness();
    await prepare(h.deps, JOB, EXECUTION, SETTINGS);
    const findings = [
      finding({ title: "Loop skips \u0000 the last item", body: "Bad \ud83d end." }),
    ];
    h.objects.set(runKeys(RUN_ID).batchOutput(0), JSON.stringify(output({ findings })));

    const result = await post(h.deps, RUN_ID, { attempt: { id: "a1", taskArn: undefined } });

    expect(result).toMatchObject({ posted: true, event: "REQUEST_CHANGES" });
    // The review goes out first; each of the rest comes after the findings are saved.
    expect(JSON.parse(h.objects.get(runKeys(RUN_ID).posted) ?? "{}")).toMatchObject({
      review: true,
      findings: true,
      checkRun: true,
      summary: true,
      label: true,
    });
    expect(h.findings.rows).toMatchObject([
      { title: "Loop skips \ufffd the last item", body: "Bad \ufffd end." },
    ]);
  });
});

describe("a rule's id written as the category (NIC-2563)", () => {
  const written = finding({ rule_category: "missing_check" });

  it("is stored and posted as the rule's category", async () => {
    const h = harness();
    await prepare(h.deps, JOB, EXECUTION, SETTINGS);
    h.objects.set(runKeys(RUN_ID).batchOutput(0), JSON.stringify(output({ findings: [written] })));
    expect(await post(h.deps, RUN_ID)).toMatchObject({ posted: true, event: "REQUEST_CHANGES" });
    expect(h.findings.rows).toMatchObject([{ ruleCategory: "authz" }]);
  });

  it("is carried into the next run as the rule's category", async () => {
    const h = harness();
    await prepare(h.deps, JOB, EXECUTION, SETTINGS);
    h.objects.set(runKeys(RUN_ID).batchOutput(0), JSON.stringify(output({ findings: [written] })));
    // The first run never posts, so the next one picks up its batch.
    setHeadSha(await commit({ "src/other.ts": "export const rate = 5;\n" }, "unrelated"));
    const next = await prepare(h.deps, JOB, `${EXECUTION}-next`, SETTINGS);
    expect(next.runId).not.toBe(RUN_ID);
    const manifest = JSON.parse(h.objects.get(runKeys(next.runId).prepared) ?? "{}") as RunManifest;
    expect(manifest.review.carried).toMatchObject([{ findings: [{ rule_category: "authz" }] }]);
  });
});

describe("dismissing our earlier request for changes (NIC-1744)", () => {
  /** Posts a run with `findings`, its review ID 77; `dismiss` stands in for GitHub. */
  async function postWith(
    findings: Finding[],
    dismiss: Poster["dismissChangesRequested"] = async () => [],
  ) {
    const h = harness();
    await prepare(h.deps, JOB, EXECUTION, SETTINGS);
    h.objects.set(runKeys(RUN_ID).batchOutput(0), JSON.stringify(output({ findings })));
    const calls: string[] = [];
    const asked: (number | undefined)[] = [];
    const github = h.deps.github.bind(h.deps);
    h.deps.github = async (installationId) => {
      const real = await github(installationId);
      return {
        ...real,
        poster: (runId, pull) => {
          const poster = real.poster(runId, pull);
          const submit = poster.submitReview.bind(poster);
          poster.submitReview = async (...args) => {
            calls.push("submitReview");
            return { ...(await submit(...args)), id: 77 };
          };
          poster.dismissChangesRequested = async (ref, supersededBy) => {
            calls.push("dismissChangesRequested");
            asked.push(supersededBy);
            return dismiss(ref, supersededBy);
          };
          return poster;
        },
      };
    };
    const result = await post(h.deps, RUN_ID, { attempt: { id: "a1", taskArn: undefined } });
    return { h, result, calls, asked };
  }

  it("dismisses it after posting a COMMENT review with no blocking finding open", async () => {
    const { h, result, calls, asked } = await postWith(
      [finding({ severity: "should_fix" })],
      async () => [5],
    );
    expect(result).toMatchObject({ posted: true, event: "COMMENT" });
    // The new review first, so the PR never has neither.
    expect(calls).toEqual(["submitReview", "dismissChangesRequested"]);
    expect(asked).toEqual([77]);
    expect(h.logs).toContain("dismissed our earlier request for changes");
  });

  it("leaves it while a blocking finding is open: the review requests changes itself", async () => {
    const { result, calls } = await postWith([finding()]);
    expect(result).toMatchObject({ posted: true, event: "REQUEST_CHANGES" });
    expect(calls).toEqual(["submitReview"]);
  });

  it("logs a failure before any dismissal, and the run still succeeds", async () => {
    const { h, result } = await postWith([finding({ severity: "should_fix" })], async () => {
      throw new Error("The reviews couldn't be read");
    });
    expect(result).toMatchObject({ posted: true, event: "COMMENT" });
    expect(h.logFields).toContainEqual({
      message: "our earlier request for changes not dismissed",
      runId: RUN_ID,
      error: "The reviews couldn't be read",
    });
    expect(h.runs.runs.get(RUN_ID)?.status).toBe("succeeded");
  });

  it.each([{ dismissed: [] }, { dismissed: [5] }])(
    "logs the reviews already dismissed ($dismissed) and the one that failed (NIC-1859)",
    async ({ dismissed }) => {
      const { h } = await postWith([finding({ severity: "should_fix" })], async () => {
        throw new DismissalError(dismissed, 7, new Error("HTTP 403: dismissals are restricted"));
      });
      expect(h.logFields).toContainEqual({
        message: "our earlier request for changes not dismissed",
        runId: RUN_ID,
        dismissed,
        failed: 7,
        error: "HTTP 403: dismissals are restricted",
      });
      expect(h.runs.runs.get(RUN_ID)?.status).toBe("succeeded");
    },
  );

  // NIC-2203: a brief failure at GitHub would leave the old review until another run.
  it("tries again after a brief failure, three times at most, and not after a refusal", async () => {
    const attempts = async (...failures: Error[]) => {
      let tries = 0;
      const { h } = await postWith([finding({ severity: "should_fix" })], async () => {
        const failure = failures[tries];
        tries += 1;
        if (failure !== undefined) throw failure;
        return [5];
      });
      expect(h.runs.runs.get(RUN_ID)?.status).toBe("succeeded");
      return { tries, logs: h.logs.filter((message) => message.includes("dismissed")) };
    };
    const answer = (status: number, rateLimited = false) =>
      new GitHubError(status, undefined, "PUT", "/dismissals", rateLimited);
    const refused = "our earlier request for changes not dismissed";
    const again = `${refused}; trying again`;
    const done = "dismissed our earlier request for changes";

    // The list failed, then one dismissal did, timed out or rate limited; then it worked.
    expect(await attempts(answer(502), new DismissalError([], 5, answer(403, true)))).toEqual({
      tries: 3,
      logs: [again, again, done],
    });
    expect(
      await attempts(new DismissalError([], 5, new DOMException("timed out", "TimeoutError"))),
    ).toEqual({ tries: 2, logs: [again, done] });
    const down = new DismissalError([], 5, answer(503));
    expect(await attempts(down, down, down, down)).toEqual({
      tries: 3,
      logs: [again, again, refused],
    });
    for (const status of [403, 404, 422]) {
      expect(await attempts(new DismissalError([], 5, answer(status)))).toEqual({
        tries: 1,
        logs: [refused],
      });
    }
  });

  // NIC-1858: the post step dies between its review and the dismissal.
  describe("when an earlier attempt posted the review and died before dismissing", () => {
    const NEWER_HEAD = "f".repeat(40);
    /**
     * A run whose first attempt dies as it dismisses, or as GitHub has just accepted its review
     * (`accepted`), its COMMENT review (ID 77) on GitHub, and `retry`, its next attempt. `asked`
     * holds each dismissal's `supersededBy`.
     */
    async function died(
      when: "dismissing" | "accepted" = "dismissing",
      setup: Setup = {},
      findings = [finding({ severity: "should_fix" })],
    ) {
      const h = harness(setup);
      await prepare(h.deps, JOB, EXECUTION, SETTINGS);
      h.objects.set(runKeys(RUN_ID).batchOutput(0), JSON.stringify(output({ findings })));
      const asked: (number | undefined)[] = [];
      let submitted = 0;
      const crash = { on: true, reached: () => {} };
      const reached = new Promise<void>((resolve) => {
        crash.reached = resolve;
      });
      const github = h.deps.github.bind(h.deps);
      h.deps.github = async (installationId) => {
        const real = await github(installationId);
        return {
          ...real,
          poster: (runId, pull) => {
            const poster = real.poster(runId, pull);
            const submit = poster.submitReview.bind(poster);
            poster.submitReview = async (ref, commitId, payload) => {
              submitted += 1;
              const state = payload.event === "COMMENT" ? "COMMENTED" : "CHANGES_REQUESTED";
              h.addReview(commitId, markerIn(payload.body), state, false, 77);
              if (when === "accepted") {
                crash.reached();
                return new Promise<never>(() => undefined);
              }
              return { ...(await submit(ref, commitId, payload)), id: 77 };
            };
            poster.dismissChangesRequested = async (_ref, supersededBy) => {
              // The task is killed here: nothing after it runs or is saved.
              if (crash.on) {
                crash.reached();
                return new Promise<never>(() => undefined);
              }
              asked.push(supersededBy);
              return [5];
            };
            return poster;
          },
        };
      };
      void post(h.deps, RUN_ID, { attempt: { id: "a1", taskArn: undefined } });
      await reached;
      crash.on = false;
      let attempts = 1;
      const retry = async () => {
        attempts += 1;
        return post(h.deps, RUN_ID, { attempt: { id: `a${attempts}`, taskArn: undefined } });
      };
      const progress = () =>
        JSON.parse(h.objects.get(runKeys(RUN_ID).posted) ?? "{}") as Record<string, unknown>;
      return { h, setup, asked, retry, progress, submitted: () => submitted };
    }

    it("the retry dismisses it, once, and posts no second review", async () => {
      const { asked, retry, progress, submitted } = await died();
      expect(progress()).toMatchObject({ review: true, reviewId: 77, owesDismissal: true });
      expect(await retry()).toMatchObject({ posted: true, event: "COMMENT" });
      expect(asked).toEqual([77]);
      expect(progress()).toMatchObject({ owesDismissal: false });
      await retry();
      expect(asked).toEqual([77]);
      expect(submitted()).toBe(1);
    });

    it("resumes progress saved before what it owes was kept", async () => {
      const { h, asked, retry, progress } = await died();
      const before = progress();
      delete before.owesDismissal;
      h.objects.set(runKeys(RUN_ID).posted, JSON.stringify(before));
      await retry();
      expect(asked).toEqual([77]);
    });

    it("still dismisses it when the head moved and nothing newer was posted", async () => {
      const { setup, asked, retry } = await died();
      setup.head = NEWER_HEAD;
      await retry();
      expect(asked).toEqual([77]);
    });

    it("dismisses it when the first attempt died before saving its review's ID", async () => {
      const { h, asked, retry, progress, submitted } = await died("accepted");
      expect(progress().review).toBeUndefined();
      expect(await retry()).toMatchObject({ posted: true, event: "COMMENT" });
      expect(asked).toEqual([77]);
      expect(submitted()).toBe(1);
      // The PR's record has the review it found too.
      expect(h.runs.runs.get(RUN_ID)?.result?.review).toMatchObject({ event: "COMMENT", id: 77 });
      await retry();
      expect(asked).toEqual([77]);
    });

    it("does so when the head moved too, or an earlier version saved no ID", async () => {
      const moved = await died("accepted");
      moved.setup.head = NEWER_HEAD;
      await moved.retry();
      expect(moved.asked).toEqual([77]);

      const older = await died("accepted");
      older.h.objects.set(runKeys(RUN_ID).posted, JSON.stringify({ review: true }));
      await older.retry();
      expect(older.asked).toEqual([77]);
    });

    it.each<["dismissing" | "accepted"]>([["dismissing"], ["accepted"]])(
      "leaves it when its own review was dismissed since (died %s)",
      async (when) => {
        const { h, asked, retry } = await died(when);
        const [own] = h.reviewsOnGitHub.get(headSha) ?? [];
        if (own !== undefined) own.state = "DISMISSED";
        await retry();
        expect(asked).toEqual([]);
        expect(h.logFields).toContainEqual({
          message: "our earlier request for changes left as it is",
          runId: RUN_ID,
          reason: "this run's review isn't a standing comment",
        });
      },
    );

    it("leaves it when a blocking finding is open by the retry", async () => {
      const { h, asked, retry } = await died("accepted");
      h.deps.findings.openVerifyBlocking = async () => 1;
      await retry();
      expect(asked).toEqual([]);
    });

    it("leaves it when the retry requests changes for a should-fix finding (NIC-2364)", async () => {
      for (const failOn of ["blocking", "should_fix"]) {
        const config = `gate: { approve: false, fail_on: ${failOn} }\n`;
        await git(work, "checkout", "--quiet", "main");
        setBaseSha(await commit({ ".lgtmoose.yaml": config }, "gate"));
        await git(work, "checkout", "--quiet", "-B", "feature");
        setHeadSha(await commit({ "src/total.ts": `${HEAD_TOTAL}// ${failOn}\n` }, "head"));
        // Another reviewer's comment, its thread resolved at first and open again by the retry.
        const setup: Setup = {
          comments: () => [
            {
              id: 9,
              author: "other[bot]",
              authorType: "bot",
              body: "Major: the total is wrong.",
              path: "src/total.ts",
              line: 2,
            },
          ],
          threads: () => [{ resolved: true, firstCommentId: 9, id: "PRRT_9" }],
        };
        const { asked, retry } = await died("accepted", setup, []);
        setup.threads = () => [{ resolved: false, firstCommentId: 9, id: "PRRT_9" }];
        await retry();
        expect(asked, failOn).toEqual(failOn === "blocking" ? [77] : []);
      }
    });

    it.each<[string, (from: Awaited<ReturnType<typeof died>>) => void]>([
      [
        "at the new head",
        ({ h, setup }) => {
          setup.head = NEWER_HEAD;
          h.addReview(NEWER_HEAD, reviewMarker("newer", true), "CHANGES_REQUESTED");
        },
      ],
      [
        "at the same head",
        ({ h }) => h.addReview(headSha, reviewMarker("newer", true), "CHANGES_REQUESTED"),
      ],
      [
        "by the PR's record: a newer run that let it stand posted no review",
        ({ h }) => {
          h.runs.newer.posted = true;
          h.runs.pr.lastReviewEvent = "REQUEST_CHANGES";
        },
      ],
    ])("leaves it when a newer review requests changes %s", async (_where, newer) => {
      for (const when of ["dismissing", "accepted"] as const) {
        const from = await died(when);
        newer(from);
        expect(await from.retry()).toMatchObject({ posted: true });
        expect(from.asked).toEqual([]);
        expect(from.h.logFields).toContainEqual({
          message: "our earlier request for changes left as it is",
          runId: RUN_ID,
          reason: "a newer review requests changes",
        });
      }
    });

    it("leaves it, and says so, when the review it finds has no ID", async () => {
      const { h, asked, retry, submitted } = await died("accepted");
      delete h.reviewsOnGitHub.get(headSha)?.[0]?.id;
      expect(await retry()).toMatchObject({ posted: true });
      expect(submitted()).toBe(1);
      expect(asked).toEqual([]);
      expect(h.logFields).toContainEqual({
        message: "our earlier request for changes left as it is",
        runId: RUN_ID,
        reason: "this run's review ID isn't known",
      });
    });

    it("leaves it when the review it posted requested changes itself", async () => {
      const { h, asked, retry, progress } = await died();
      // As the version before this saved it, for a review that requested changes.
      const before = progress();
      delete before.owesDismissal;
      h.objects.set(runKeys(RUN_ID).posted, JSON.stringify(before));
      const [own] = h.reviewsOnGitHub.get(headSha) ?? [];
      if (own !== undefined) own.state = "CHANGES_REQUESTED";
      await retry();
      expect(asked).toEqual([]);
    });
  });

  it("clears it only for a COMMENT decision that counts no blocking finding", () => {
    const decision = (
      outcome: ReviewDecision["outcome"],
      event: ReviewDecision["event"],
      blocking: number,
    ): ReviewDecision => ({
      outcome,
      event,
      label: undefined,
      conclusion: undefined,
      holds: [],
      counts: { blocking, should_fix: 0, nit: 0 },
    });
    expect(clearsChangesRequested(decision("comment", "COMMENT", 0))).toBe(true);
    expect(clearsChangesRequested(decision("approve", "COMMENT", 0))).toBe(true);
    expect(clearsChangesRequested(decision("request_changes", "REQUEST_CHANGES", 1))).toBe(false);
    expect(clearsChangesRequested(decision("approve", "APPROVE", 0))).toBe(false);
    // The head moved: posted as a comment whatever it found.
    expect(clearsChangesRequested(decision("skipped", "COMMENT", 1))).toBe(false);
    expect(clearsChangesRequested(decision("skipped", "COMMENT", 0))).toBe(false);
  });
});

describe("post", () => {
  const shadowed = (h: ReturnType<typeof harness>) =>
    [...h.objects.keys()].filter((key) => key.startsWith("shadow/"));

  it.each([
    ["the PR's head moved on", { head: "f".repeat(40) }, true],
    ["the PR is closed", { state: "closed" }, true],
    ["its execution was stopped", {}, false],
  ])("posts nothing and records nothing when %s", async (reason, change, running) => {
    const setup: Setup = {};
    const h = harness(setup);
    await prepare(h.deps, JOB, EXECUTION, SETTINGS);
    h.objects.set(runKeys(RUN_ID).batchOutput(0), JSON.stringify(output()));
    Object.assign(setup, change);
    const result = await post(h.deps, RUN_ID, { running: async () => running });
    expect(result).toMatchObject({ posted: false });
    // Only the check run it showed in progress, closed (NIC-1755), never passing a required
    // check: a force-push can go back to this head (NIC-2098), and a PR closed there can be
    // reopened as it is.
    expect(shadowed(h).map((key) => key.replace(/^.*\/\d{3}-/, ""))).toEqual([
      "check-run-start.json",
      "check-run-close.json",
    ]);
    expect(shadowRecords(h.objects, "check-run-close")).toMatchObject([
      "head" in change
        ? { conclusion: "action_required", title: "Superseded", external_id: RUN_ID }
        : { conclusion: "action_required", title: "Stopped", external_id: RUN_ID },
    ]);
    // Superseded, with nothing recorded for the PR.
    expect(h.runs.runs.get(RUN_ID)?.status).toBe("superseded");
    expect(h.runs.runs.get(RUN_ID)).not.toHaveProperty("result");
    expect(h.logs).toContain("not posted");
    expect(reason).toBeTruthy();
  });

  it.each([
    ["the request, when someone asked for it", { requested: "full_review" }, 1],
    ["the push, for any other", {}, 60],
  ])("counts the time to the first comment from %s (NIC-2156)", async (_name, asked, minutes) => {
    const ago = (count: number) => new Date(Date.now() - count * 60_000).toISOString();
    const h = harness();
    h.deps.multiTenant = true;
    // Nothing of ours is on the PR yet.
    h.runs.pr.summaryCommentId = undefined;
    // As the execution's input has it: the last push an hour ago, the delivery a minute ago.
    const queued = { ...JOB, ...asked, eventAt: ago(60), receivedAt: ago(1) };
    await prepare(h.deps, parseJob(JSON.stringify(queued)), EXECUTION, SETTINGS);
    h.objects.set(runKeys(RUN_ID).batchOutput(0), JSON.stringify(output()));
    await post(h.deps, RUN_ID);
    const timing = h.logFields.find((entry) => entry.message === "scheduler run timing metric");
    const counted = Number(timing?.TimeToFirstCommentMs) - minutes * 60_000;
    expect(counted).toBeGreaterThanOrEqual(0);
    expect(counted).toBeLessThan(60_000);
  });

  /**
   * Counts the poster's calls, and fails the first `fail` calls of the named one. The poster
   * itself is changed, not spread: a spread would lose its class's other methods.
   */
  function countingPoster(
    h: ReturnType<typeof harness>,
    fail?: { what: keyof Poster; times: number },
  ) {
    const calls: string[] = [];
    const github = h.deps.github.bind(h.deps);
    h.deps.github = async (installationId) => {
      const real = await github(installationId);
      return {
        ...real,
        poster: (runId, pull) => {
          const poster = real.poster(runId, pull);
          const wrap = <K extends keyof Poster>(what: K) => {
            const original = (poster[what] as (...a: Parameters<Poster[K]>) => unknown).bind(
              poster,
            );
            return async (...args: Parameters<Poster[K]>) => {
              calls.push(what);
              if (fail?.what === what && fail.times > 0) {
                fail.times -= 1;
                throw new Error("GitHub 502");
              }
              return original(...args);
            };
          };
          const labels = poster.labels.bind(poster);
          return Object.assign(poster, {
            submitReview: wrap("submitReview"),
            completeCheckRun: wrap("completeCheckRun"),
            upsertSummaryComment: wrap("upsertSummaryComment"),
            startCheckRun: wrap("startCheckRun"),
            labels: (ref: Parameters<Poster["labels"]>[0]) => {
              calls.push("labels");
              return labels(ref);
            },
          });
        },
      };
    };
    return calls;
  }

  it("records the review when a later write fails, and a retry finishes the rest", async () => {
    const h = harness();
    await prepare(h.deps, JOB, EXECUTION, SETTINGS);
    h.objects.set(runKeys(RUN_ID).batchOutput(0), JSON.stringify(output()));
    const calls = countingPoster(h, { what: "upsertSummaryComment", times: 1 });
    // Off ECS, as on a laptop: the retry, a new attempt, takes the first one's claim over.
    const offEcs = (id: string) => ({ attempt: { id, taskArn: undefined } });
    await expect(post(h.deps, RUN_ID, offEcs("a1"))).rejects.toThrow("GitHub 502");
    // The review is on GitHub, so the run is recorded, with the summary comment it already had.
    expect(h.runs.runs.get(RUN_ID)).toMatchObject({
      status: "succeeded",
      result: { headSha, summaryCommentId: 41 },
    });
    // The retry doesn't post the review or the check run again.
    calls.length = 0;
    expect(await post(h.deps, RUN_ID, offEcs("a2"))).toMatchObject({ posted: true });
    expect(calls).toEqual(["upsertSummaryComment", "labels"]);
    expect(h.runs.runs.get(RUN_ID)?.status).toBe("succeeded");
  });

  it("carries on a retry whose review is posted even if the head moved meanwhile", async () => {
    const setup: Setup = {};
    const h = harness(setup);
    await prepare(h.deps, JOB, EXECUTION, SETTINGS);
    h.objects.set(runKeys(RUN_ID).batchOutput(0), JSON.stringify(output()));
    countingPoster(h, { what: "completeCheckRun", times: 1 });
    await expect(
      post(h.deps, RUN_ID, { attempt: { id: "a1", taskArn: undefined } }),
    ).rejects.toThrow("GitHub 502");
    setup.head = "f".repeat(40);
    expect(
      await post(h.deps, RUN_ID, {
        attempt: { id: "a2", taskArn: undefined },
        running: async () => false,
      }),
    ).toMatchObject({ posted: true });
  });

  const TASK_A = "arn:aws:ecs:eu-west-1:123456789012:task/lgtmoose/aaa";
  const TASK_B = "arn:aws:ecs:eu-west-1:123456789012:task/lgtmoose/bbb";
  const TASK_C = "arn:aws:ecs:eu-west-1:123456789012:task/lgtmoose/ccc";
  const as = (taskArn: string, id = taskArn): { attempt: PostAttempt } => ({
    attempt: { id, taskArn },
  });
  async function ready(setup: Setup = {}) {
    const h = harness(setup);
    await prepare(h.deps, JOB, EXECUTION, SETTINGS);
    h.objects.set(runKeys(RUN_ID).batchOutput(0), JSON.stringify(output()));
    const calls = countingPoster(h);
    const taskStatus = (arn: string) => h.deps.taskStatus(arn);
    return { h, calls, claim: runKeys(RUN_ID).reviewClaim, taskStatus };
  }
  const reviews = (calls: string[]) => calls.filter((call) => call === "submitReview");

  it("posts the review once when a retry overlaps the attempt it replaced", async () => {
    const { h, calls, claim, taskStatus } = await ready();
    h.tasks.set(TASK_A, "RUNNING");
    h.tasks.set(TASK_B, "RUNNING");
    // Both attempts read no saved progress, as when they overlap: the first claims the review,
    // the second finds the claim held by a running task and backs off.
    const getTagged = h.deps.store.getTagged.bind(h.deps.store);
    h.deps.store.getTagged = async (key) =>
      key === runKeys(RUN_ID).posted ? undefined : getTagged(key);
    const [first, second] = await Promise.allSettled([
      post(h.deps, RUN_ID, { ...as(TASK_A), taskStatus }),
      post(h.deps, RUN_ID, { ...as(TASK_B), taskStatus }),
    ]);
    expect(reviews(calls)).toHaveLength(1);
    expect([first.status, second.status].sort()).toEqual(["fulfilled", "rejected"]);
    const holder = (JSON.parse(h.objects.get(claim) ?? "{}") as { taskArn?: string }).taskArn;
    expect([TASK_A, TASK_B]).toContain(holder);
  });

  it("finds a review on GitHub that a stopped claimer posted", async () => {
    const { h, calls, claim, taskStatus } = await ready();
    h.objects.set(claim, JSON.stringify({ attempt: "old", taskArn: TASK_A }));
    h.addReview(headSha, reviewMarker(RUN_ID, true));
    expect(await post(h.deps, RUN_ID, { ...as(TASK_B), taskStatus })).toMatchObject({
      posted: true,
    });
    expect(reviews(calls)).toEqual([]);
  });

  it("waits for a running claimer, and takes the claim over once its task has stopped", async () => {
    const { h, calls, claim, taskStatus } = await ready();
    await h.deps.store.createText(claim, JSON.stringify({ attempt: "old", taskArn: TASK_A }));
    h.tasks.set(TASK_A, "RUNNING");
    await expect(post(h.deps, RUN_ID, { ...as(TASK_B), taskStatus })).rejects.toThrow(
      "task RUNNING",
    );
    expect(reviews(calls)).toEqual([]);
    h.tasks.set(TASK_A, "STOPPED");
    expect(await post(h.deps, RUN_ID, { ...as(TASK_B), taskStatus })).toMatchObject({
      posted: true,
    });
    expect(reviews(calls)).toHaveLength(1);
    expect(JSON.parse(h.objects.get(claim) ?? "{}")).toMatchObject({ taskArn: TASK_B });
  });

  it("records a review a dead holder posted, even after the head has moved on", async () => {
    const setup: Setup = {};
    const h = harness(setup);
    await prepare(h.deps, JOB, EXECUTION, SETTINGS);
    h.objects.set(runKeys(RUN_ID).batchOutput(0), JSON.stringify(output()));
    const calls = countingPoster(h);
    const claim = runKeys(RUN_ID).reviewClaim;
    await h.deps.store.createText(claim, JSON.stringify({ attempt: "old", taskArn: TASK_A }));
    h.tasks.set(TASK_A, "STOPPED");
    // It posted the review and died before saving; a push has come in since.
    h.addReview(headSha, reviewMarker(RUN_ID, true));
    setup.head = "f".repeat(40);
    const taskStatus = (arn: string) => h.deps.taskStatus(arn);
    expect(await post(h.deps, RUN_ID, { ...as(TASK_B), taskStatus })).toMatchObject({
      posted: true,
    });
    expect(calls).not.toContain("submitReview");
    expect(h.runs.runs.get(RUN_ID)).toMatchObject({ status: "succeeded" });
  });

  /** A second run of the same PR at the same head, ready to post. */
  function secondRun(h: ReturnType<typeof harness>, runId: string) {
    const first = h.runs.runs.get(RUN_ID);
    if (first === undefined) throw new Error("prepare first");
    h.runs.runs.set(runId, { ...first, runId, status: "running" });
    h.objects.set(runKeys(runId).prepared, h.objects.get(runKeys(RUN_ID).prepared) ?? "");
    h.objects.set(runKeys(runId).batchOutput(0), JSON.stringify(output()));
  }
  const RUN_2 = "0b6f6d8e-3c1a-4c3e-9a51-6f1f0e0c2a22";
  const RUN_3 = "0b6f6d8e-3c1a-4c3e-9a51-6f1f0e0c2a33";
  /** The covering run's saved progress once it has written its check run and summary. */
  const theirOutputs = {
    attempt: "x",
    writes: 3,
    review: true,
    checkRun: true,
    summary: true,
    summaryBody: "their summary",
    label: true,
  };

  it("posts nothing of its own when the covering run wrote the head's outputs", async () => {
    // A stopped run's post finished after the PR was reopened; the reopen's retry is a new run.
    const { h, calls, taskStatus } = await ready();
    secondRun(h, RUN_2);
    h.addReview(headSha, reviewMarker(RUN_ID, true));
    // The covering run wrote its outputs and recorded the PR at this head.
    await h.deps.store.createText(
      runKeys(RUN_ID).posted,
      JSON.stringify({ ...theirOutputs, labelTarget: "Approved" }),
    );
    expect(await post(h.deps, RUN_2, { ...as(TASK_B), taskStatus })).toMatchObject({
      posted: false,
      coveredBy: reviewMarker(RUN_ID, true),
    });
    // No review or check run, and no summary or label from a decision that was never posted:
    // their summary and label, put back on the PR (idempotent when they're there already).
    expect(calls).toEqual(["upsertSummaryComment", "labels"]);
    const [summary] = shadowRecords(h.objects, "summary-comment");
    expect(summary).toMatchObject({ body: "their summary" });
    // Succeeded, without touching the PR's record (that's the posting run's).
    expect(h.runs.runs.get(RUN_2)).toMatchObject({ status: "covered", covered: true });
    expect(h.runs.runs.get(RUN_2)).not.toHaveProperty("result");
    // A retry of it carries on covered, writing nothing more.
    calls.length = 0;
    expect(await post(h.deps, RUN_2, { ...as(TASK_B), taskStatus })).toMatchObject({
      coveredBy: reviewMarker(RUN_ID, true),
    });
    expect(calls).toEqual([]);
  });

  it("lets a retry post when an attempt timed out without posting", async () => {
    const { h, taskStatus } = await ready();
    const calls = countingPoster(h, { what: "submitReview", times: 1 });
    await expect(post(h.deps, RUN_ID, { ...as(TASK_A), taskStatus })).rejects.toThrow("GitHub 502");
    h.tasks.set(TASK_A, "STOPPED");
    // Nothing reached GitHub, so the head has no review of ours: the retry posts it.
    expect(await post(h.deps, RUN_ID, { ...as(TASK_B), taskStatus })).toMatchObject({
      posted: true,
    });
    expect(reviews(calls)).toHaveLength(2);
    expect(h.runs.runs.get(RUN_ID)?.status).toBe("succeeded");
  });

  it("posts a complete review over an incomplete COMMENT one", async () => {
    const { h, calls, taskStatus } = await ready();
    secondRun(h, RUN_2);
    // An earlier run's batches failed: its review is incomplete.
    h.addReview(headSha, reviewMarker(RUN_ID, false), "COMMENTED");
    expect(await post(h.deps, RUN_2, { ...as(TASK_B), taskStatus })).toMatchObject({
      posted: true,
      complete: true,
    });
    expect(reviews(calls)).toHaveLength(1);
    const [review] = shadowRecords(h.objects, "review");
    expect(JSON.stringify(review)).toContain(`<!-- ${reviewMarker(RUN_2, true)} -->`);
  });

  it("doesn't approve past an incomplete run's blocking finding", async () => {
    const h = harness();
    await prepare(h.deps, JOB, EXECUTION, SETTINGS);
    const prepared = h.objects.get(runKeys(RUN_ID).prepared) ?? "";
    // The first run is incomplete (a second batch never wrote its output) and posts a blocking
    // finding.
    const manifest = JSON.parse(prepared) as RunManifest;
    manifest.review.jobs.push({ index: 1, files: ["src/total.ts"], prompt: "never run" });
    h.objects.set(runKeys(RUN_ID).prepared, JSON.stringify(manifest));
    h.objects.set(runKeys(RUN_ID).batchOutput(0), JSON.stringify(output()));
    const first = await post(h.deps, RUN_ID, as(TASK_A));
    expect(first).toMatchObject({ posted: true, complete: false, event: "REQUEST_CHANGES" });
    expect(h.findings.rows).toMatchObject([{ status: "open", severity: "blocking" }]);
    h.addReview(headSha, reviewMarker(RUN_ID, false), "CHANGES_REQUESTED");

    // A complete run at the same head finds nothing new: it posts its own review, and the
    // incomplete run's finding still holds the decision.
    secondRun(h, RUN_2);
    h.objects.set(runKeys(RUN_2).prepared, prepared);
    h.objects.set(runKeys(RUN_2).batchOutput(0), JSON.stringify(output({ findings: [] })));
    const second = await post(h.deps, RUN_2, as(TASK_B));
    expect(second).toMatchObject({ posted: true, complete: true, event: "REQUEST_CHANGES" });
    expect(second.coveredBy).toBeUndefined();
  });

  it("requests changes for the PR's open blocking verify findings (NIC-1380)", async () => {
    const h = harness();
    await prepare(h.deps, JOB, EXECUTION, SETTINGS);
    h.objects.set(runKeys(RUN_ID).batchOutput(0), JSON.stringify(output({ findings: [] })));
    const asked: string[] = [];
    h.deps.findings.openVerifyBlocking = async (pullRequestId) => {
      asked.push(pullRequestId);
      return 1;
    };
    const result = await post(h.deps, RUN_ID, as(TASK_A));
    expect(result).toMatchObject({ posted: true, event: "REQUEST_CHANGES" });
    expect(asked).toEqual([h.runs.runs.get(RUN_ID)?.pullRequestId]);
  });

  it("lists the reviews that could cover a run by their completeness and state", () => {
    const review = (complete: boolean, state = "COMMENTED", run = RUN_ID) => ({
      marker: reviewMarker(run, complete),
      state,
    });
    expect(coveringReviews([], true)).toEqual([]);
    expect(coveringReviews([review(true)], true)).toEqual([review(true)]);
    expect(coveringReviews([review(true)], false)).toEqual([review(true)]);
    expect(coveringReviews([review(false)], true)).toEqual([]);
    expect(coveringReviews([review(false)], false)).toEqual([review(false)]);
    // Whatever it decided: its findings count in the complete run's decision.
    expect(coveringReviews([review(false, "CHANGES_REQUESTED")], true)).toEqual([]);
    // The complete ones first.
    expect(coveringReviews([review(false), review(true, "COMMENTED", RUN_2)], false)).toEqual([
      review(true, "COMMENTED", RUN_2),
      review(false),
    ]);
  });

  it("takes turns with another run at the same head, through the head's claim", async () => {
    const { h, calls, taskStatus } = await ready();
    secondRun(h, RUN_2);
    // Another run at this head holds the head's claim, its task still running.
    const pullKey = headKeys("acme/shop", 7, headSha).reviewClaim;
    await h.deps.store.createText(pullKey, JSON.stringify({ attempt: "other", taskArn: TASK_A }));
    h.tasks.set(TASK_A, "RUNNING");
    await expect(post(h.deps, RUN_2, { ...as(TASK_B), taskStatus })).rejects.toThrow(
      "this head's post",
    );
    expect(reviews(calls)).toEqual([]);
    // It posted and stopped: this run finds its review and posts none.
    h.addReview(headSha, reviewMarker(RUN_ID, true));
    h.tasks.set(TASK_A, "STOPPED");
    expect(await post(h.deps, RUN_2, { ...as(TASK_B), taskStatus })).toMatchObject({
      coveredBy: reviewMarker(RUN_ID, true),
    });
    expect(reviews(calls)).toEqual([]);
    // And this run lets go of the head's claim once it's done there.
    expect(h.objects.has(pullKey)).toBe(false);
  });

  it("goes by the new name when the repository was renamed since it was prepared (NIC-2510)", async () => {
    const { h, calls, taskStatus } = await ready();
    const run = h.runs.runs.get(RUN_ID);
    if (run === undefined) throw new Error("no run");
    run.repo = "Acme/Renamed";
    // A run at this head that started after the rename has the head's claim.
    const claim = headKeys("Acme/Renamed", 7, headSha).reviewClaim;
    await h.deps.store.createText(claim, JSON.stringify({ attempt: "other", taskArn: TASK_B }));
    h.tasks.set(TASK_B, "RUNNING");
    await expect(post(h.deps, RUN_ID, { ...as(TASK_A), taskStatus })).rejects.toThrow(
      "this head's post",
    );
    expect(reviews(calls)).toEqual([]);
    h.tasks.set(TASK_B, "STOPPED");
    expect(await post(h.deps, RUN_ID, { ...as(TASK_A), taskStatus })).toMatchObject({
      posted: true,
    });
    expect(reviews(calls)).toHaveLength(1);
  });

  it("posts a second review when the run whose review is on the head never finished it", async () => {
    const { h, calls, taskStatus } = await ready();
    secondRun(h, RUN_2);
    // The first run's review goes up, then its check run fails; the second run comes along.
    const github = h.deps.github.bind(h.deps);
    let checkRuns = 0;
    const checkIds: (string | undefined)[] = [];
    h.deps.github = async (id) => {
      const real = await github(id);
      return {
        ...real,
        poster: (runId, pull) => {
          const poster = real.poster(runId, pull);
          return {
            ...poster,
            labels: poster.labels.bind(poster),
            startCheckRun: poster.startCheckRun.bind(poster),
            upsertSummaryComment: poster.upsertSummaryComment.bind(poster),
            markersAt: poster.markersAt.bind(poster),
            submitReview: async (ref, commitId, payload) => {
              h.addReview(commitId, markerIn(payload.body), "CHANGES_REQUESTED", false);
              return poster.submitReview(ref, commitId, payload);
            },
            completeCheckRun: async (ref, input) => {
              checkRuns += 1;
              checkIds.push(input.externalId);
              if (checkRuns === 1) throw new Error("GitHub 502");
              return poster.completeCheckRun(ref, input);
            },
          };
        },
      };
    };
    const first = post(h.deps, RUN_ID, { ...as(TASK_A), taskStatus });
    await expect(first).rejects.toThrow("GitHub 502");
    // The first run's check run never got in, so its review doesn't cover the second run,
    // which posts one of its own, and its own check run, summary and label.
    expect(await post(h.deps, RUN_2, { ...as(TASK_B), taskStatus })).toMatchObject({
      posted: true,
    });
    expect(h.reviewsOnGitHub.get(headSha)?.map((review) => review.marker)).toEqual([
      reviewMarker(RUN_ID, true),
      reviewMarker(RUN_2, true),
    ]);
    expect(checkIds).toEqual([RUN_ID, RUN_2]);
    expect(reviews(calls)).toHaveLength(2);
    expect(h.runs.runs.get(RUN_2)?.status).toBe("succeeded");
  });

  it("takes over an off-ECS claim, of either kind, once it has expired", async () => {
    const { h, calls, claim, taskStatus } = await ready();
    const old = Date.now() - OFF_ECS_CLAIM_TTL_MS - 1;
    await h.deps.store.createText(claim, JSON.stringify({ attempt: "laptop", claimedAt: old }));
    const headClaim = headKeys("acme/shop", 7, headSha).reviewClaim;
    await h.deps.store.createText(headClaim, JSON.stringify({ attempt: "laptop", claimedAt: old }));
    expect(await post(h.deps, RUN_ID, { ...as(TASK_A), taskStatus })).toMatchObject({
      posted: true,
    });
    expect(reviews(calls)).toHaveLength(1);
    expect(JSON.parse(h.objects.get(claim) ?? "{}")).toMatchObject({ taskArn: TASK_A });
  });

  it("records a covered run as covered even when that fails the first time", async () => {
    const { h, taskStatus } = await ready();
    secondRun(h, RUN_2);
    h.addReview(headSha, reviewMarker(RUN_ID, true));
    const coverRun = h.runs.coverRun.bind(h.runs);
    let tries = 0;
    h.runs.coverRun = async (runId, result) => {
      tries += 1;
      if (tries === 1) throw new Error("database blip");
      return coverRun(runId, result);
    };
    await expect(post(h.deps, RUN_2, { ...as(TASK_B), taskStatus })).rejects.toThrow("blip");
    // Never recorded as posted over the PR's record.
    expect(h.runs.runs.get(RUN_2)).toMatchObject({ status: "covered" });
    expect(h.runs.runs.get(RUN_2)).not.toHaveProperty("result");
  });

  it("takes its own run's review, found under the head's claim, as its own", async () => {
    const { h, calls, taskStatus } = await ready();
    // An earlier attempt of this run posted and died before saving; no takeover is involved
    // (its claim was released), so it's the head's check that finds it.
    h.addReview(headSha, reviewMarker(RUN_ID, true));
    expect(await post(h.deps, RUN_ID, { ...as(TASK_A), taskStatus })).toMatchObject({
      posted: true,
    });
    expect(reviews(calls)).toEqual([]);
    expect(calls).toContain("completeCheckRun");
    expect(h.runs.runs.get(RUN_ID)?.status).toBe("succeeded");
  });

  it("holds the head's claim for its whole post, so another run at the head waits", async () => {
    const { h, calls, taskStatus } = await ready();
    secondRun(h, RUN_2);
    // The first run's review goes up, then its check run fails: it keeps the head's claim
    // (its task still running) until its retry finishes or it stops.
    const github = h.deps.github.bind(h.deps);
    let failCheck = true;
    h.deps.github = async (id) => {
      const real = await github(id);
      return {
        ...real,
        poster: (runId, pull) => {
          const poster = real.poster(runId, pull);
          return {
            ...poster,
            labels: poster.labels.bind(poster),
            startCheckRun: poster.startCheckRun.bind(poster),
            upsertSummaryComment: poster.upsertSummaryComment.bind(poster),
            markersAt: poster.markersAt.bind(poster),
            submitReview: async (ref, commitId, payload) => {
              h.addReview(commitId, markerIn(payload.body), "COMMENTED", false);
              return poster.submitReview(ref, commitId, payload);
            },
            completeCheckRun: async (ref, input) => {
              if (failCheck) throw new Error("GitHub 502");
              return poster.completeCheckRun(ref, input);
            },
          };
        },
      };
    };
    h.tasks.set(TASK_A, "RUNNING");
    await expect(post(h.deps, RUN_ID, { ...as(TASK_A), taskStatus })).rejects.toThrow("GitHub 502");
    // The second run can't start writing at this head between the first run's writes.
    await expect(post(h.deps, RUN_2, { ...as(TASK_B), taskStatus })).rejects.toThrow(
      "this head's post",
    );
    expect(calls.filter((call) => call !== "submitReview")).toEqual([]);
    // The first run's retry finishes, and lets the head go.
    failCheck = false;
    h.tasks.set(TASK_A, "STOPPED");
    expect(await post(h.deps, RUN_ID, as(TASK_C))).toMatchObject({ posted: true });
    expect(h.objects.has(headKeys("acme/shop", 7, headSha).reviewClaim)).toBe(false);
  });

  it("brings the PR up to the covering run's summary and label when it's at this head", async () => {
    const { h, calls, taskStatus } = await ready();
    secondRun(h, RUN_2);
    h.addReview(headSha, reviewMarker(RUN_ID, true));
    // The covering run wrote its summary and label, but deferred its record to this run,
    // whose event is later (a reopen).
    await h.deps.store.createText(
      runKeys(RUN_ID).posted,
      JSON.stringify({ ...theirOutputs, labelTarget: "Approved" }),
    );
    expect(await post(h.deps, RUN_2, { ...as(TASK_B), taskStatus })).toMatchObject({
      coveredBy: reviewMarker(RUN_ID, true),
    });
    expect(calls).toEqual(["upsertSummaryComment", "labels"]);
    const [summary] = shadowRecords(h.objects, "summary-comment");
    expect(summary).toMatchObject({ body: "their summary" });
    expect(h.runs.runs.get(RUN_2)?.status).toBe("covered");
    expect(h.runs.runs.get(RUN_2)?.coverResult).toMatchObject({
      pr: { headSha, statusLabel: "Approved" },
    });
  });

  it("posts its own review when the covering run never finished the head", async () => {
    const { h, calls, taskStatus } = await ready();
    secondRun(h, RUN_2);
    // The other run posted its review and died: no check run, and its retries are spent.
    h.addReview(headSha, reviewMarker(RUN_ID, true), "CHANGES_REQUESTED", false);
    await h.deps.store.createText(
      runKeys(RUN_ID).posted,
      JSON.stringify({ attempt: "x", writes: 1, review: true }),
    );
    expect(await post(h.deps, RUN_2, { ...as(TASK_B), taskStatus })).toMatchObject({
      posted: true,
    });
    expect(calls).toEqual(["submitReview", "completeCheckRun", "upsertSummaryComment", "labels"]);
    expect(h.runs.runs.get(RUN_2)?.status).toBe("succeeded");
  });

  it("is covered by a run that finished the head, past one that didn't", async () => {
    const { h, calls, taskStatus } = await ready();
    secondRun(h, RUN_2);
    secondRun(h, RUN_3);
    // RUN_ID's run died after its review; RUN_2 posted another and finished.
    h.addReview(headSha, reviewMarker(RUN_ID, true), "COMMENTED", false);
    h.addReview(headSha, reviewMarker(RUN_2, true));
    expect(await post(h.deps, RUN_3, { ...as(TASK_B), taskStatus })).toMatchObject({
      coveredBy: reviewMarker(RUN_2, true),
    });
    expect(reviews(calls)).toEqual([]);
  });

  it("goes by the covering run's readable progress over a check run on GitHub", async () => {
    const { h, calls, taskStatus } = await ready();
    secondRun(h, RUN_2);
    // Its check run is on GitHub, but its progress says it didn't finish it (it died mid-way
    // through the annotation pages, say): not finished.
    h.addReview(headSha, reviewMarker(RUN_ID, true));
    await h.deps.store.createText(
      runKeys(RUN_ID).posted,
      JSON.stringify({ attempt: "x", writes: 1, review: true }),
    );
    expect(await post(h.deps, RUN_2, { ...as(TASK_B), taskStatus })).toMatchObject({
      posted: true,
    });
    expect(reviews(calls)).toHaveLength(1);
  });

  it("takes a check run sent in full, though never saved as done, as finishing the head", async () => {
    const { h, calls, taskStatus } = await ready();
    secondRun(h, RUN_2);
    // The covering run saved how many annotations its check run was to have, sent them all,
    // and died before saving that it was done.
    h.addReview(headSha, reviewMarker(RUN_ID, true), "COMMENTED", false);
    await h.deps.store.createText(
      runKeys(RUN_ID).posted,
      JSON.stringify({ attempt: "x", writes: 2, review: true, checkRunAnnotations: 2 }),
    );
    h.checkRunsOnGitHub.add(RUN_ID);
    h.checkRunAnnotations.set(RUN_ID, 2);
    expect(await post(h.deps, RUN_2, { ...as(TASK_B), taskStatus })).toMatchObject({
      coveredBy: reviewMarker(RUN_ID, true),
    });
    expect(reviews(calls)).toEqual([]);
  });

  it("doesn't take a check run with annotations still to come as finishing the head", async () => {
    const { h, calls, taskStatus } = await ready();
    secondRun(h, RUN_2);
    h.addReview(headSha, reviewMarker(RUN_ID, true), "COMMENTED", false);
    await h.deps.store.createText(
      runKeys(RUN_ID).posted,
      JSON.stringify({ attempt: "x", writes: 2, review: true, checkRunAnnotations: 120 }),
    );
    h.checkRunsOnGitHub.add(RUN_ID);
    h.checkRunAnnotations.set(RUN_ID, 50);
    expect(await post(h.deps, RUN_2, { ...as(TASK_B), taskStatus })).toMatchObject({
      posted: true,
    });
    expect(reviews(calls)).toHaveLength(1);
  });

  it("finds the covering run's check run on GitHub when its progress is gone", async () => {
    const { h, calls, taskStatus } = await ready();
    secondRun(h, RUN_2);
    // No posted.json (it expires): the check run under that run's external ID says it finished.
    h.addReview(headSha, reviewMarker(RUN_ID, true));
    expect(await post(h.deps, RUN_2, { ...as(TASK_B), taskStatus })).toMatchObject({
      coveredBy: reviewMarker(RUN_ID, true),
    });
    // Covered, with nothing to bring the PR up to: no summary or label of theirs to copy.
    expect(calls).toEqual([]);
    expect(h.runs.runs.get(RUN_2)?.coverResult).not.toHaveProperty("pr");
    // Unreadable progress goes the same way.
    secondRun(h, RUN_3);
    await h.deps.store.createText(runKeys(RUN_ID).posted, "not json");
    expect(await post(h.deps, RUN_3, { ...as(TASK_C), taskStatus })).toMatchObject({
      coveredBy: reviewMarker(RUN_ID, true),
    });
    expect(calls).toEqual([]);
  });

  it("records a covered run on the PR once it has written the PR's summary, even failing", async () => {
    const { h, calls, taskStatus } = await ready();
    secondRun(h, RUN_2);
    h.addReview(headSha, reviewMarker(RUN_ID, true));
    await h.deps.store.createText(
      runKeys(RUN_ID).posted,
      JSON.stringify({ ...theirOutputs, labelTarget: "Approved" }),
    );
    // The database blips before the label: the summary is written, the label isn't.
    const newer = h.runs.newerRunPosted.bind(h.runs);
    let looks = 0;
    h.runs.newerRunPosted = async (run) => {
      looks += 1;
      if (looks === 3) throw new Error("database blip");
      return newer(run);
    };
    await expect(post(h.deps, RUN_2, { ...as(TASK_B), taskStatus })).rejects.toThrow("blip");
    expect(calls).toEqual(["upsertSummaryComment"]);
    // Recorded with the label it set out to write, never none.
    expect(h.runs.runs.get(RUN_2)?.coverResult).toMatchObject({
      pr: { headSha, statusLabel: "Approved" },
    });
    // Its retry, with the covering run's progress gone meanwhile, still owes the label and
    // writes it.
    h.objects.delete(runKeys(RUN_ID).posted);
    h.tasks.set(TASK_B, "STOPPED");
    await post(h.deps, RUN_2, { ...as(TASK_C), taskStatus });
    expect(calls).toEqual(["upsertSummaryComment", "labels"]);
    expect(h.runs.runs.get(RUN_2)?.coverResult).toMatchObject({
      pr: { headSha, statusLabel: "Approved" },
    });
  });

  it("leaves the PR to a covering run that may still be retried", async () => {
    const { h, calls, taskStatus } = await ready();
    secondRun(h, RUN_2);
    h.addReview(headSha, reviewMarker(RUN_ID, true));
    // It wrote its check run and summary, but not yet its label, and its execution runs on:
    // its retry writes that, and would leave it to this newer run if this run wrote anything.
    await h.deps.store.createText(
      runKeys(RUN_ID).posted,
      JSON.stringify({ ...theirOutputs, label: false, decisionLabel: "Requires Changes" }),
    );
    const executionStatus = async () => "RUNNING";
    await post(h.deps, RUN_2, { ...as(TASK_B), taskStatus, executionStatus });
    expect(calls).toEqual([]);
    expect(h.runs.runs.get(RUN_2)?.coverResult).not.toHaveProperty("pr");
  });

  it("sets the label the covering run's decision called for when it never set it", async () => {
    const { h, calls, taskStatus } = await ready();
    secondRun(h, RUN_2);
    h.addReview(headSha, reviewMarker(RUN_ID, true));
    await h.deps.store.createText(
      runKeys(RUN_ID).posted,
      JSON.stringify({ ...theirOutputs, label: false, decisionLabel: "Requires Changes" }),
    );
    await post(h.deps, RUN_2, { ...as(TASK_B), taskStatus });
    expect(calls).toEqual(["upsertSummaryComment", "labels"]);
    expect(h.runs.runs.get(RUN_2)?.coverResult).toMatchObject({
      pr: { headSha, statusLabel: "Requires Changes" },
    });
  });

  it("sets no label of its own when the covering run's decision set none", async () => {
    const { h, calls, taskStatus } = await ready();
    secondRun(h, RUN_2);
    h.addReview(headSha, reviewMarker(RUN_ID, true));
    await h.deps.store.createText(
      runKeys(RUN_ID).posted,
      JSON.stringify({ ...theirOutputs, label: false }),
    );
    await post(h.deps, RUN_2, { ...as(TASK_B), taskStatus });
    // Their summary only: this run's own decision was never posted.
    expect(calls).toEqual(["upsertSummaryComment"]);
    const result = h.runs.runs.get(RUN_2)?.coverResult;
    expect(result).toMatchObject({ pr: { headSha } });
    // Recorded without a label, which leaves the PR's recorded one as it is.
    expect(result?.pr?.statusLabel).toBeUndefined();
  });

  it("lets another run's off-ECS head claim expire before taking it over", async () => {
    const { h, calls } = await ready();
    const headClaim = headKeys("acme/shop", 7, headSha).reviewClaim;
    const laptop = { attempt: { id: "mine", taskArn: undefined } };
    // Fresh, from another run: even an off-ECS attempt waits.
    await h.deps.store.createText(
      headClaim,
      JSON.stringify({ attempt: "other", runId: RUN_2, claimedAt: Date.now() }),
    );
    await expect(post(h.deps, RUN_ID, laptop)).rejects.toThrow("off ECS");
    expect(reviews(calls)).toEqual([]);
    // Expired: taken over.
    const stale = Date.now() - OFF_ECS_CLAIM_TTL_MS - 1;
    const read = await h.deps.store.getTagged(headClaim);
    await h.deps.store.replaceText(
      headClaim,
      JSON.stringify({ attempt: "other", runId: RUN_2, claimedAt: stale }),
      read?.etag ?? "",
    );
    expect(
      await post(h.deps, RUN_ID, { attempt: { id: "mine-2", taskArn: undefined } }),
    ).toMatchObject({
      posted: true,
    });
    expect(reviews(calls)).toHaveLength(1);
  });

  it("treats an off-ECS claim without a time as fresh", async () => {
    const { h, calls, claim, taskStatus } = await ready();
    await h.deps.store.createText(claim, JSON.stringify({ attempt: "laptop", runId: RUN_ID }));
    await expect(post(h.deps, RUN_ID, { ...as(TASK_A), taskStatus })).rejects.toThrow("off ECS");
    expect(calls).toEqual([]);
  });

  it("leaves an off-ECS holder's claim alone when on ECS", async () => {
    const { h, calls, claim, taskStatus } = await ready();
    await h.deps.store.createText(
      claim,
      JSON.stringify({ attempt: "laptop", claimedAt: Date.now() }),
    );
    await expect(post(h.deps, RUN_ID, { ...as(TASK_A), taskStatus })).rejects.toThrow("off ECS");
    expect(calls).toEqual([]);
  });

  it("looks the head's reviews up once per post, takeover or not", async () => {
    const { h, claim, taskStatus } = await ready();
    let lookups = 0;
    const github = h.deps.github.bind(h.deps);
    h.deps.github = async (id) => {
      const real = await github(id);
      return {
        ...real,
        poster: (runId, pull) => {
          const poster = real.poster(runId, pull);
          const markersAt = poster.markersAt.bind(poster);
          poster.markersAt = async (ref, commitId, prefix) => {
            lookups += 1;
            expect(prefix).toBe("lgtmoose-run:");
            return markersAt(ref, commitId, prefix);
          };
          return poster;
        },
      };
    };
    await post(h.deps, RUN_ID, { ...as(TASK_A), taskStatus });
    expect(lookups).toBe(1);
    // A takeover reuses the one listing, for its own review and for whether it's covered.
    h.objects.delete(runKeys(RUN_ID).posted);
    h.tasks.set(TASK_A, "STOPPED");
    await post(h.deps, RUN_ID, { ...as(TASK_B), taskStatus });
    expect(lookups).toBe(2);
    expect(JSON.parse(h.objects.get(claim) ?? "{}")).toMatchObject({ taskArn: TASK_B });
  });

  it("records nothing when it doesn't hold the claim", async () => {
    const { h, claim, taskStatus } = await ready();
    await h.deps.store.createText(claim, JSON.stringify({ attempt: "old", taskArn: TASK_A }));
    h.tasks.set(TASK_A, "RUNNING");
    // The holder has posted the review and is still at the rest.
    const progress = JSON.stringify({ attempt: "old", writes: 1, review: true });
    await h.deps.store.createText(runKeys(RUN_ID).posted, progress);
    await expect(post(h.deps, RUN_ID, { ...as(TASK_B), taskStatus })).rejects.toThrow();
    expect(h.runs.runs.get(RUN_ID)?.status).toBe("running");
    expect(h.objects.get(runKeys(RUN_ID).posted)).toBe(progress);
  });

  it("lets only one attempt take over a stopped claimer's claim", async () => {
    const { h, calls, claim, taskStatus } = await ready();
    await h.deps.store.createText(claim, JSON.stringify({ attempt: "old", taskArn: TASK_A }));
    h.tasks.set(TASK_A, "STOPPED");
    // Another attempt takes it over between this one's read and its write.
    const { store } = h.deps;
    const getTagged = store.getTagged.bind(store);
    store.getTagged = async (key) => {
      const read = await getTagged(key);
      if (read !== undefined) {
        await store.replaceText(key, JSON.stringify({ attempt: "x", taskArn: TASK_B }), read.etag);
      }
      return read;
    };
    await expect(post(h.deps, RUN_ID, { ...as(TASK_B, "mine"), taskStatus })).rejects.toThrow(
      "took over",
    );
    expect(reviews(calls)).toEqual([]);
  });

  it("releases its claim when GitHub refuses the review, and keeps it when unsure", async () => {
    const { h, claim, taskStatus } = await ready();
    const github = h.deps.github.bind(h.deps);
    let failure: Error = new GitHubError(422, "Unprocessable", "POST", "/reviews");
    h.deps.github = async (id) => {
      const real = await github(id);
      return {
        ...real,
        poster: (runId, pull) => ({
          ...real.poster(runId, pull),
          submitReview: async () => {
            throw failure;
          },
        }),
      };
    };
    await expect(post(h.deps, RUN_ID, { ...as(TASK_A), taskStatus })).rejects.toThrow();
    expect(h.objects.has(claim)).toBe(false);
    // A timeout: the review may be on GitHub, so the claim stays for a later attempt to check.
    failure = Object.assign(new Error("timed out"), { name: "TimeoutError" });
    await expect(post(h.deps, RUN_ID, { ...as(TASK_A), taskStatus })).rejects.toThrow();
    expect(h.objects.has(claim)).toBe(true);
  });

  it("keeps GitHub's refusal as the error when releasing the claim fails too", async () => {
    const { h, taskStatus } = await ready();
    const github = h.deps.github.bind(h.deps);
    h.deps.github = async (id) => {
      const real = await github(id);
      return {
        ...real,
        poster: (runId, pull) => ({
          ...real.poster(runId, pull),
          submitReview: async () => {
            throw new GitHubError(422, "Unprocessable", "POST", "/reviews");
          },
        }),
      };
    };
    h.deps.store.deleteIfMatch = async () => {
      throw new Error("S3 down");
    };
    await expect(post(h.deps, RUN_ID, { ...as(TASK_A), taskStatus })).rejects.toThrow("HTTP 422");
    expect(h.logs).toContain("releasing a claim failed");
  });

  it("takes over a claim whose holder's task ECS has deleted", async () => {
    const { h, calls, claim, taskStatus } = await ready();
    await h.deps.store.createText(claim, JSON.stringify({ attempt: "old", taskArn: TASK_A }));
    h.tasks.set(TASK_A, "DELETED");
    expect(await post(h.deps, RUN_ID, { ...as(TASK_B), taskStatus })).toMatchObject({
      posted: true,
    });
    expect(reviews(calls)).toHaveLength(1);
  });

  it("marks its review so a retry can find it", async () => {
    const h = harness();
    await prepare(h.deps, JOB, EXECUTION, SETTINGS);
    h.objects.set(runKeys(RUN_ID).batchOutput(0), JSON.stringify(output()));
    await post(h.deps, RUN_ID);
    const [review] = shadowRecords(h.objects, "review");
    expect(JSON.stringify(review)).toContain(`<!-- ${reviewMarker(RUN_ID, true)} -->`);
  });

  it("fails its step rather than overwrite progress another attempt saved", async () => {
    const h = harness();
    await prepare(h.deps, JOB, EXECUTION, SETTINGS);
    h.objects.set(runKeys(RUN_ID).batchOutput(0), JSON.stringify(output()));
    const calls = countingPoster(h);
    // Another attempt saves progress after this one read it.
    const { store } = h.deps;
    const getTagged = store.getTagged.bind(store);
    store.getTagged = async (key) => {
      const read = await getTagged(key);
      if (key === runKeys(RUN_ID).posted) await store.createText(key, JSON.stringify({}));
      return read;
    };
    await expect(post(h.deps, RUN_ID)).rejects.toThrow("saved this post's progress");
    // Its first save (its decision's label, before the review) fails: nothing is posted.
    expect(calls).toEqual([]);
  });

  it("saves progress that names its attempt and counts its writes", async () => {
    const h = harness();
    await prepare(h.deps, JOB, EXECUTION, SETTINGS);
    h.objects.set(runKeys(RUN_ID).batchOutput(0), JSON.stringify(output()));
    await post(h.deps, RUN_ID, as(TASK_A, "attempt-1"));
    expect(JSON.parse(h.objects.get(runKeys(RUN_ID).posted) ?? "{}")).toMatchObject({
      attempt: "attempt-1",
      // The decision's label, the review, its findings, the check run, the summary, the label.
      writes: 6,
      findings: true,
      decisionLabel: expect.any(String),
      checkRunAnnotations: expect.any(Number),
      review: true,
      checkRun: true,
      summary: true,
    });
  });

  it("waits for a live earlier attempt before writing anything, the review posted or not", async () => {
    const { h, calls, claim, taskStatus } = await ready();
    await h.deps.store.createText(claim, JSON.stringify({ attempt: "old", taskArn: TASK_A }));
    h.tasks.set(TASK_A, "RUNNING");
    // It posted the review and saved that, and is still sending annotations.
    await h.deps.store.createText(runKeys(RUN_ID).posted, JSON.stringify({ review: true }));
    await expect(post(h.deps, RUN_ID, { ...as(TASK_B), taskStatus })).rejects.toThrow(
      "task RUNNING",
    );
    expect(calls).toEqual([]);
    h.tasks.set(TASK_A, "STOPPED");
    expect(await post(h.deps, RUN_ID, { ...as(TASK_B), taskStatus })).toMatchObject({
      posted: true,
    });
    expect(calls).not.toContain("submitReview");
  });

  it("creates its check run and summary comment idempotently", async () => {
    const h = harness();
    await prepare(h.deps, JOB, EXECUTION, SETTINGS);
    h.objects.set(runKeys(RUN_ID).batchOutput(0), JSON.stringify(output()));
    const seen: { externalId?: string; marker?: string } = {};
    const github = h.deps.github.bind(h.deps);
    h.deps.github = async (id) => {
      const real = await github(id);
      return {
        ...real,
        poster: (runId, pull) => {
          const poster = real.poster(runId, pull);
          return {
            ...poster,
            submitReview: poster.submitReview.bind(poster),
            labels: poster.labels.bind(poster),
            startCheckRun: poster.startCheckRun.bind(poster),
            completeCheckRun: async (ref, input) => {
              if (input.externalId !== undefined) seen.externalId = input.externalId;
              return poster.completeCheckRun(ref, input);
            },
            upsertSummaryComment: async (ref, body, commentId, marker) => {
              if (marker !== undefined) seen.marker = marker;
              return poster.upsertSummaryComment(ref, body, commentId, marker);
            },
          };
        },
      };
    };
    await post(h.deps, RUN_ID);
    // GitHubPoster reuses the check run with this external ID, and the comment with this marker.
    expect(seen).toEqual({ externalId: RUN_ID, marker: SUMMARY_MARKER });
  });

  it("fails rather than start over when its saved progress can't be read", async () => {
    const h = harness();
    await prepare(h.deps, JOB, EXECUTION, SETTINGS);
    h.objects.set(runKeys(RUN_ID).batchOutput(0), JSON.stringify(output()));
    const calls = countingPoster(h);
    for (const bad of ["{", JSON.stringify({ review: "yes" })]) {
      h.objects.set(runKeys(RUN_ID).posted, bad);
      await expect(post(h.deps, RUN_ID)).rejects.toThrow("saved progress");
    }
    expect(calls).toEqual([]);
  });

  describe("a run redriven after it was ended as failed (NIC-2608)", () => {
    const redriven = async (newer: boolean) => {
      const h = harness();
      await prepare(h.deps, JOB, EXECUTION, SETTINGS);
      h.objects.set(runKeys(RUN_ID).batchOutput(0), JSON.stringify(output()));
      const calls = countingPoster(h);
      const getRun = h.runs.getRun.bind(h.runs);
      h.runs.getRun = async (id) => {
        const run = await getRun(id);
        return run === undefined ? undefined : { ...run, failed: true };
      };
      h.runs.newer.posted = newer;
      return { h, calls };
    };

    it("posts nothing over a newer run's result", async () => {
      const { h, calls } = await redriven(true);
      expect(await post(h.deps, RUN_ID)).toMatchObject({ posted: false, stale: "stopped" });
      expect(calls).toEqual([]);
    });

    it("doesn't complete its check run after a newer run's, with its review out", async () => {
      const { h, calls } = await redriven(true);
      h.addReview(headSha, reviewMarker(RUN_ID, true));
      await post(h.deps, RUN_ID);
      expect(calls).toEqual([]);
    });

    it("posts as usual when it's still the newest", async () => {
      const { h, calls } = await redriven(false);
      expect(await post(h.deps, RUN_ID)).toMatchObject({ posted: true });
      expect(calls).toEqual(["submitReview", "completeCheckRun", "upsertSummaryComment", "labels"]);
    });
  });

  it("leaves the summary and label to a run for a later event that already posted", async () => {
    const h = harness();
    await prepare(h.deps, JOB, EXECUTION, SETTINGS);
    h.objects.set(runKeys(RUN_ID).batchOutput(0), JSON.stringify(output()));
    const calls = countingPoster(h);
    h.runs.newer.posted = true;
    expect(await post(h.deps, RUN_ID)).toMatchObject({ posted: true });
    // The check run is the head's: this run holds the head, so it's written.
    expect(calls).toEqual(["submitReview", "completeCheckRun"]);
  });

  it("leaves the label to a newer run that posts while the summary is written", async () => {
    const h = harness();
    await prepare(h.deps, JOB, EXECUTION, SETTINGS);
    h.objects.set(runKeys(RUN_ID).batchOutput(0), JSON.stringify(output()));
    const calls = countingPoster(h);
    let checks = 0;
    h.runs.newerRunPosted = async () => {
      checks += 1;
      // The newer run finishes posting after this run's summary check.
      return checks > 1;
    };
    expect(await post(h.deps, RUN_ID)).toMatchObject({ posted: true });
    expect(calls).toEqual(["submitReview", "completeCheckRun", "upsertSummaryComment"]);
    expect(checks).toBe(2);
  });

  it("records what it posted when it's stopped while posting", async () => {
    const h = harness();
    await prepare(h.deps, JOB, EXECUTION, SETTINGS);
    h.objects.set(runKeys(RUN_ID).batchOutput(0), JSON.stringify(output()));
    let checks = 0;
    const result = await post(h.deps, RUN_ID, {
      running: async () => {
        checks += 1;
        return checks === 1;
      },
    });
    // Checked once, before the first write; after that it records what it posted.
    expect(checks).toBe(1);
    expect(result).toMatchObject({ posted: true });
    expect(shadowed(h).length).toBeGreaterThan(0);
    expect(h.runs.runs.get(RUN_ID)?.status).toBe("succeeded");
  });

  it("posts the batches' findings as one review and records the run", async () => {
    const h = harness();
    await prepare(h.deps, JOB, EXECUTION, SETTINGS);
    h.objects.set(runKeys(RUN_ID).batchOutput(0), JSON.stringify(output()));

    const result = await post(h.deps, RUN_ID);

    expect(result).toEqual({
      runId: RUN_ID,
      posted: true,
      event: "REQUEST_CHANGES",
      complete: true,
      findings: 1,
      reviewed: true,
    });
    // Prepare, post, and the check run's close after it (NIC-1755).
    expect(h.installations).toEqual([99, 99, 99]);
    const [review] = shadowRecords(h.objects, "review");
    expect(review).toMatchObject({ commit_id: headSha });
    expect(JSON.stringify(review)).toContain("Loop skips the last item");
    const [comment] = shadowRecords(h.objects, "summary-comment");
    expect(comment).toMatchObject({ comment_id: 41 });
    expect(h.runs.runs.get(RUN_ID)).toMatchObject({
      status: "succeeded",
      result: { filesDone: 1, headSha, review: { event: "REQUEST_CHANGES" } },
    });
  });

  it("counts a missing batch output as a failed batch, so the review can't approve", async () => {
    const h = harness();
    await prepare(h.deps, JOB, EXECUTION, SETTINGS);

    const result = await post(h.deps, RUN_ID);

    expect(result.complete).toBe(false);
    expect(result.event).not.toBe("APPROVE");
  });

  it("rejects an output that doesn't match its schema or its batch", async () => {
    for (const body of [
      "not json",
      JSON.stringify({ ...output(), extra: true }),
      JSON.stringify(output({ index: 3 })),
    ]) {
      const h = harness();
      await prepare(h.deps, JOB, EXECUTION, SETTINGS);
      h.objects.set(runKeys(RUN_ID).batchOutput(0), body);

      const result = await post(h.deps, RUN_ID);

      expect(result).toMatchObject({ complete: false, findings: 0 });
    }
  });

  it("approves a clean, complete review", async () => {
    const h = harness();
    await prepare(h.deps, JOB, EXECUTION, SETTINGS);
    h.objects.set(runKeys(RUN_ID).batchOutput(0), JSON.stringify(output({ findings: [] })));

    expect(await post(h.deps, RUN_ID)).toMatchObject({ event: "APPROVE", complete: true });
  });
});

describe("an invalid repo config on the base (NIC-2112)", () => {
  const BASE = "gaet:\n  approve: false\n";

  async function failedReview(
    config: string,
    headConfig = config,
    job: Parameters<typeof prepare>[1] = JOB,
  ) {
    const h = harness({ config });
    const github = h.deps.github.bind(h.deps);
    h.deps.github = async (installationId) => {
      const real = await github(installationId);
      const fileAt = async (_target: unknown, sha: string) =>
        sha === headSha ? headConfig : config;
      return { ...real, reader: { ...real.reader, fileAt } };
    };
    const { runs } = liveCheckRuns(h);
    // Prepare's first attempt and its retry.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      await expect(prepare(h.deps, job, EXECUTION, SETTINGS)).rejects.toThrow();
    }
    await runCommand(
      h.deps,
      { command: "fail", executionArn: EXECUTION, error: "Lgtmoose.PrepareFailed" },
      { ...SETTINGS, shadow: false },
    );
    return runs;
  }

  it("names the config error in the failed check", async () => {
    const runs = await failedReview(BASE);
    expect(runs).toMatchObject([
      { conclusion: "action_required", output: { title: "Review failed: invalid config" } },
    ]);
    const summary = runs[0]?.output.summary ?? "";
    expect(summary).toContain("`gaet`: unknown key");
    expect(summary).toContain("base branch");
    // The pull request has the same copy: nothing more to say about it.
    expect(summary).not.toContain("The copy on this pull request's branch");
  });

  it("never passes on a skip_target_branches glob over its limits, and says what one takes", async () => {
    const runs = await failedReview("review:\n  skip_target_branches: ['*a*a*']\n");
    expect(runs).toMatchObject([
      { conclusion: "action_required", output: { title: "Review failed: invalid config" } },
    ]);
    expect(runs[0]?.output.summary).toContain("a branch glob takes at most two");
  });

  it("names one the YAML parser gives up on without a parse error", async () => {
    const runs = await failedReview("skip: *nowhere\n");
    expect(runs[0]?.output.summary).toContain("can't be read as YAML");
    expect(runs[0]?.output.summary).not.toContain("nowhere");
  });

  it("says whether the copy on a pull request that changes it is valid", async () => {
    const fixes = await failedReview(BASE, "gate:\n  approve: false\n");
    expect(fixes[0]?.output.summary).toContain("The copy on this pull request's branch is valid");
    expect(fixes[0]?.conclusion).toBe("action_required");

    const still = await failedReview(BASE, "gate:\n  aprove: false\n");
    expect(still[0]?.output.summary).toContain("is invalid too");
    expect(still[0]?.output.summary).toContain("`gate.aprove`: unknown key");
  });

  it("starts no check run for a run beside another one on the head", async () => {
    expect(await failedReview(BASE, BASE, { ...JOB, conversationOnly: true })).toEqual([]);
  });
});

describe("the check run while a review runs (NIC-1755)", () => {
  const PULL = { owner: "acme", repo: "shop", pull: 7 };
  const exec = (n: number) => `${EXECUTION}-${n}`;
  const push: WorkflowJob = { ...JOB, kind: "pr_updated", actor: "dev" };
  const onHead = (runs: LiveCheckRun[], sha = headSha) => runs.filter((r) => r.head_sha === sha);

  it("shows in progress while the run goes, and its decision completes that one check run", async () => {
    const h = harness();
    const { runs } = liveCheckRuns(h);
    const prepared = await prepare(h.deps, JOB, EXECUTION, SETTINGS);
    expect(runs).toMatchObject([
      { status: "in_progress", external_id: prepared.runId, output: { title: "Reviewing" } },
    ]);
    h.objects.set(runKeys(prepared.runId).batchOutput(0), JSON.stringify(output()));
    await post(h.deps, prepared.runId);
    expect(runs).toMatchObject([
      { status: "completed", conclusion: "failure", external_id: prepared.runId },
    ]);
  });

  it("takes over the queue's run: the head shows a single LGTMoose check", async () => {
    const h = harness();
    const { runs, live } = liveCheckRuns(h);
    await live.upsertQueuedCheckRun(PULL, {
      headSha,
      status: "in_progress",
      title: "Review starting",
      summary: "Dequeued.",
    });
    const prepared = await prepare(h.deps, JOB, EXECUTION, SETTINGS);
    expect(runs).toMatchObject([{ status: "in_progress", external_id: prepared.runId }]);
    h.objects.set(runKeys(prepared.runId).batchOutput(0), JSON.stringify(output()));
    await post(h.deps, prepared.runId);
    expect(onHead(runs)).toHaveLength(1);
    expect(runs[0]).toMatchObject({ status: "completed", conclusion: "failure" });
    expect(runs.some((run) => run.external_id === queuedCheckExternalId(headSha))).toBe(false);
  });

  describe("superseded, on a head a force-push can go back to (NIC-2098)", () => {
    /** Runs the PR's head through prepare, then post once the head has moved on. */
    async function superseded(setup: Setup, h: ReturnType<typeof harness>, execution = EXECUTION) {
      const prepared = await prepare(h.deps, push, execution, SETTINGS);
      h.objects.set(runKeys(prepared.runId).batchOutput(0), JSON.stringify(output()));
      setup.head = "f".repeat(40);
      expect(await post(h.deps, prepared.runId)).toMatchObject({ posted: false });
      delete setup.head;
      return prepared.runId;
    }

    it.each([
      ["required", "action_required"],
      ["optional", "neutral"],
    ])("with gate.check_run: %s it ends %s, for two requests", async (gate, conclusion) => {
      const setup: Setup = { config: `gate:\n  check_run: ${gate}\n` };
      const h = harness(setup);
      const { runs, calls } = liveCheckRuns(h);
      const runId = await superseded(setup, h);
      expect(runs).toMatchObject([
        { status: "completed", conclusion, external_id: runId, output: { title: "Superseded" } },
      ]);
      // Prepare's list and create, then the close's list and update.
      expect(calls).toEqual(["GET list", "POST run", "GET list", "PATCH run"]);
    });

    it("shows a result another review decided on the commit, such as another PR's", async () => {
      const setup: Setup = {};
      const h = harness(setup);
      const { runs, live } = liveCheckRuns(h);
      await live.completeCheckRun(
        { ...PULL, pull: 8 },
        {
          headSha,
          conclusion: "success",
          title: "Approved: no open findings",
          summary: "Reviewed.",
          annotations: [],
          externalId: "run-of-pr-8",
        },
      );
      const before = structuredClone(runs[0]);
      await superseded(setup, h);
      expect(runs[0]).toEqual(before);
      expect(runs[1]).toMatchObject({
        conclusion: "success",
        output: { title: "Approved: no open findings" },
      });
    });

    it("isn't taken for the head's result by the review a force-push back starts", async () => {
      const setup: Setup = {};
      const h = harness(setup);
      const { runs } = liveCheckRuns(h);
      await superseded(setup, h, exec(1));
      const again = await prepare(h.deps, push, exec(2), SETTINGS);
      h.objects.set(runKeys(again.runId).batchOutput(0), JSON.stringify(output()));
      expect(await post(h.deps, again.runId)).toMatchObject({ posted: true });
      expect(runs.map((run) => run.conclusion)).toEqual(["action_required", "failure"]);
    });
  });

  describe("retried on a draft its author pushed to since (NIC-2454)", () => {
    const REVIEW: WorkflowJob = { ...JOB, requested: "review", actor: "dev" };
    const SUPERSEDED = { status: "completed", output: { title: "Superseded" } };

    /** A draft and two of its commits. `failAt` fails at the clone, after the check run started. */
    async function drafted(config?: string) {
      const setup: Setup = config === undefined ? {} : { config };
      const h = harness(setup);
      const live = liveCheckRuns(h);
      const github = h.deps.github.bind(h.deps);
      h.deps.github = async (id) => {
        const client = await github(id);
        const pull = client.reader.pull.bind(client.reader);
        const draft = async (target: Parameters<typeof pull>[0]) => ({
          ...(await pull(target)),
          draft: true,
        });
        return { ...client, reader: { ...client.reader, pull: draft } };
      };
      const clone = h.deps.clone.bind(h.deps);
      const [a, b] = [headSha, await commit({ "src/new.ts": "export const a = 1;\n" }, "add")];
      const prepareAt = async (sha: string) => {
        setup.head = sha;
        return prepare(h.deps, REVIEW, EXECUTION, SETTINGS);
      };
      const failAt = async (sha: string) => {
        h.deps.clone = () => Promise.reject(new Error("fatal: early EOF"));
        await expect(prepareAt(sha)).rejects.toThrow("EOF");
        h.deps.clone = clone;
      };
      const finish = async ({ runId, batches }: Awaited<ReturnType<typeof prepare>>) => {
        for (const { index } of batches) {
          const none = output({ index, findings: [] });
          h.objects.set(runKeys(runId).batchOutput(index), JSON.stringify(none));
        }
        expect(await post(h.deps, runId)).toMatchObject({ posted: true });
      };
      return { h, a, b, failAt, prepareAt, finish, ...live };
    }

    it.each([
      ["required", "action_required"],
      ["optional", "neutral"],
    ])("closes the older commit's, with gate.check_run: %s as %s", async (gate, conclusion) => {
      const d = await drafted(`gate:\n  check_run: ${gate}\n`);
      await d.failAt(d.a);
      expect(d.runs).toMatchObject([{ status: "in_progress", head_sha: d.a }]);
      const retried = await d.prepareAt(d.b);
      expect(d.runs).toMatchObject([
        { ...SUPERSEDED, head_sha: d.a, conclusion },
        { status: "in_progress", head_sha: d.b, external_id: RUN_ID },
      ]);
      const closed = structuredClone(d.runs[0]);
      await d.finish(retried);
      expect(d.runs).toHaveLength(2);
      expect(d.runs[0]).toEqual(closed);
      expect(d.runs[1]).toMatchObject({ status: "completed", head_sha: d.b });
      expect(d.runs[1]?.output.title).not.toBe("Superseded");
    });

    it("shows the older commit's earlier result again, as any superseded run's does", async () => {
      const d = await drafted();
      const approved = { conclusion: "success", title: "Approved", summary: "Reviewed." } as const;
      const earlier = { headSha: d.a, ...approved, annotations: [], externalId: "earlier-run" };
      await d.live.completeCheckRun(PULL, earlier);
      await d.failAt(d.a);
      await d.prepareAt(d.b);
      expect(d.runs).toMatchObject([
        { head_sha: d.a, conclusion: "success" },
        { head_sha: d.a, conclusion: "success", output: { title: "Approved" } },
        { head_sha: d.b, status: "in_progress" },
      ]);
      expect(d.runs[1]?.output.text).toContain("ended without a new decision: it was superseded");
    });

    it("reuses its check run on the same commit, for no extra request", async () => {
      const d = await drafted();
      await d.failAt(d.a);
      await d.prepareAt(d.a);
      expect(d.runs).toMatchObject([{ status: "in_progress", external_id: RUN_ID }]);
      expect(d.calls).toEqual(["GET list", "POST run", "GET list", "PATCH run"]);
    });

    it("gets a new one when the branch goes back to the first commit", async () => {
      const d = await drafted();
      await d.failAt(d.a);
      await d.failAt(d.b);
      await d.finish(await d.prepareAt(d.a));
      expect(d.runs).toMatchObject([
        { ...SUPERSEDED, head_sha: d.a },
        { ...SUPERSEDED, head_sha: d.b },
        { status: "completed", head_sha: d.a, external_id: RUN_ID },
      ]);
      expect(d.runs[2]?.output.title).not.toBe("Superseded");
    });

    it("reviews the newer commit when the older one's can't be closed, and logs it", async () => {
      const d = await drafted();
      await d.failAt(d.a);
      const close = d.live.closeCheckRun.bind(d.live);
      d.live.closeCheckRun = () => Promise.reject(new Error("GitHub 502"));
      const retried = await d.prepareAt(d.b);
      expect(d.h.logs).toContain("check run not closed");
      d.live.closeCheckRun = close;
      await d.finish(retried);
      // Nothing tries again: the older commit's stays in progress.
      expect(d.runs).toMatchObject([
        { status: "in_progress", head_sha: d.a },
        { status: "completed", head_sha: d.b },
      ]);
    });

    it("leaves both alone when the first attempt still runs and gets there late", async () => {
      const d = await drafted();
      await d.failAt(d.a);
      await d.prepareAt(d.b);
      const before = structuredClone(d.runs);
      const key = runKeys(RUN_ID).checkRun;
      const saved = d.h.objects.get(key);
      const github = await d.h.deps.github(99);
      const gate = { check_run: "required" } as const;
      await startCheckRun(d.h.deps, github, RUN_ID, 99, PULL, d.a, gate);
      expect(d.runs).toEqual(before);
      expect(d.h.objects.get(key)).toBe(saved);
    });

    describe("with the queue's check run still on the older commit (NIC-2471)", () => {
      /** The queue dispatched the review at the first commit; no other review of it is going. */
      async function dequeued(config?: string, approved = false) {
        const d = await drafted(config);
        const at = { installationId: 99, repo: "acme/shop", pull: 7 };
        d.h.deps.runs.headLeftByQueue = async () => ({ ...at, headSha: d.a });
        const dequeue = async (sha: string) =>
          d.live.upsertQueuedCheckRun(PULL, {
            headSha: sha,
            status: "in_progress",
            title: "Review starting",
            summary: "Dequeued.",
          });
        if (approved) {
          await d.live.completeCheckRun(PULL, {
            headSha: d.a,
            conclusion: "success",
            title: "Approved",
            summary: "Reviewed.",
            annotations: [],
            externalId: "earlier-run",
          });
        }
        await dequeue(d.a);
        /** Fails an attempt before its check run starts: before or after it compared the diff. */
        const failEarly = async (sha: string, compared = false) => {
          const { runs } = d.h.deps;
          const what = compared ? "armRequestedReview" : "headReview";
          const down = () => Promise.reject(new Error("database down"));
          const before = { [what]: runs[what] };
          Object.assign(runs, { [what]: down });
          await expect(d.prepareAt(sha)).rejects.toThrow("database down");
          Object.assign(runs, before);
        };
        const on = (sha: string) => d.runs.filter((run) => run.head_sha === sha);
        return { ...d, dequeue, failEarly, on };
      }

      it.each([
        ["required", "action_required"],
        ["optional", "neutral"],
      ])("closes it when the run ends, with gate.check_run: %s as %s", async (gate, conclusion) => {
        const d = await dequeued(`gate:\n  check_run: ${gate}\n`);
        await d.failEarly(d.a);
        const retried = await d.prepareAt(d.b);
        expect(d.on(d.a)).toMatchObject([{ status: "in_progress" }]);
        await d.finish(retried);
        expect(d.on(d.a)).toMatchObject([{ ...SUPERSEDED, conclusion }]);
        expect(d.on(d.b)).toMatchObject([{ status: "completed", external_id: RUN_ID }]);
        expect(d.on(d.b)[0]?.output.title).not.toBe("Superseded");
      });

      it("closes it when the author pushed while the review waited, with no retry", async () => {
        const d = await dequeued();
        await d.finish(await d.prepareAt(d.b));
        expect(d.on(d.a)).toMatchObject([{ ...SUPERSEDED, conclusion: "action_required" }]);
        expect(d.on(d.b)).toMatchObject([{ status: "completed", external_id: RUN_ID }]);
      });

      it("closes it when the run fails", async () => {
        const d = await dequeued();
        await d.failEarly(d.a);
        await d.failAt(d.b);
        const command = { command: "fail", executionArn: EXECUTION, error: "States.TaskFailed" };
        await runCommand(d.h.deps, command as Parameters<typeof runCommand>[1], {
          ...SETTINGS,
          shadow: false,
        });
        expect(d.on(d.a)).toMatchObject([{ ...SUPERSEDED, conclusion: "action_required" }]);
        expect(d.on(d.b)).toMatchObject([{ output: { title: "Review failed" } }]);
      });

      it("leaves it while another review of the commit is queued or running", async () => {
        const d = await dequeued();
        d.h.deps.runs.headLeftByQueue = async () => undefined;
        await d.failEarly(d.a);
        await d.finish(await d.prepareAt(d.b));
        expect(d.on(d.a)).toMatchObject([{ status: "in_progress" }]);
      });

      it("leaves the queue's check run on the newer commit to its own review", async () => {
        const d = await dequeued();
        await d.failEarly(d.a);
        const retried = await d.prepareAt(d.b);
        await d.dequeue(d.b);
        await d.finish(retried);
        expect(d.on(d.a)).toMatchObject([SUPERSEDED]);
        expect(d.on(d.b).map((run) => run.status)).toEqual(["completed", "in_progress"]);
      });

      it("doesn't take the retry's comparison for one of the older commit's diff", async () => {
        const d = await dequeued("gate:\n  check_run: required\n", true);
        await d.failEarly(d.a);
        const retried = await d.prepareAt(d.b);
        expect(d.h.objects.get(runKeys(RUN_ID).sameDiff)).toBe(d.b);
        await d.finish(retried);
        expect(d.on(d.a)[1]).toMatchObject({ ...SUPERSEDED, conclusion: "action_required" });
      });

      it("shows the older commit's approval once its own diff was compared", async () => {
        const d = await dequeued("gate:\n  check_run: required\n", true);
        await d.failEarly(d.a, true);
        // The retry didn't get to note its own.
        const putText = d.h.deps.store.putText.bind(d.h.deps.store);
        d.h.deps.store.putText = async (key, body) => {
          if (key.endsWith("/same-diff.json")) throw new Error("S3 503");
          return putText(key, body);
        };
        await d.finish(await d.prepareAt(d.b));
        expect(d.on(d.a)[1]).toMatchObject({
          status: "completed",
          conclusion: "success",
          output: { title: "Approved" },
        });
      });

      it("is taken over when the branch goes back to the older commit", async () => {
        const d = await dequeued();
        await d.failEarly(d.a);
        await d.failAt(d.b);
        await d.finish(await d.prepareAt(d.a));
        expect(d.on(d.a)).toMatchObject([{ status: "completed", external_id: RUN_ID }]);
        expect(d.on(d.a)[0]?.output.title).not.toBe("Superseded");
        expect(d.on(d.b)).toMatchObject([SUPERSEDED]);
      });

      it.each(["a", "b"] as const)("closes the other when commit %s's can't be", async (fails) => {
        const d = await dequeued();
        await d.failEarly(d.a);
        await d.failAt(d.b);
        const close = d.live.closeCheckRun.bind(d.live);
        d.live.closeCheckRun = async (pull, input) => {
          if (input.headSha === d[fails]) throw new Error("GitHub 502");
          // The base change goes for both commits.
          expect(input.diffChanged).toBe(true);
          return close(pull, input);
        };
        const ended = { runId: RUN_ID };
        expect(await endCheckRun(d.h.deps, ended, "failed", undefined, true)).toBe(false);
        const open = d.runs.filter((run) => run.status === "in_progress");
        expect(open.map((run) => run.head_sha)).toEqual([d[fails]]);
        expect(d.h.logs).toContain("check run not closed");
      });
    });
  });

  describe("retried after its review was posted, once the head has moved (NIC-2099)", () => {
    const attempt = (id: string) => ({ attempt: { id, taskArn: undefined } });
    const progressOf = (h: ReturnType<typeof harness>, runId: string) =>
      JSON.parse(h.objects.get(runKeys(runId).posted) ?? "{}") as Record<string, unknown>;

    /** A run that posts its review, then fails on its check run; the PR's head then moves. */
    async function failedAtCheckRun(setup: Setup = {}, n = 1, on = harness(setup)) {
      const { runs, live } = liveCheckRuns(on);
      const prepared = await prepare(on.deps, push, exec(n), SETTINGS);
      const { runId } = prepared;
      for (const { index } of prepared.batches) {
        on.objects.set(runKeys(runId).batchOutput(index), JSON.stringify(output({ index })));
      }
      const complete = live.completeCheckRun.bind(live);
      live.completeCheckRun = async () => {
        throw new Error("GitHub 502");
      };
      await expect(post(on.deps, runId, attempt("a1"))).rejects.toThrow("GitHub 502");
      live.completeCheckRun = complete;
      setup.head = "f".repeat(40);
      return { h: on, runs, runId, retry: () => post(on.deps, runId, attempt("a2")) };
    }
    /** The same, with this `gate.check_run` at the PR's base. */
    async function gated(gate: string) {
      const yaml = `${WALKTHROUGH_OFF}gate:\n  check_run: ${gate}\n`;
      setBaseSha(await commit({ ".lgtmoose.yaml": yaml, "src/total.ts": TOTAL }, "gate"));
      setHeadSha(await commit({ "src/total.ts": HEAD_TOTAL }, "change"));
      return failedAtCheckRun();
    }

    it.each([
      ["required", "failure"],
      ["optional", "neutral"],
    ])("with gate.check_run: %s it ends %s, as reviewed", async (gate, conclusion) => {
      const from = await gated(gate);
      const { h, runs, runId, retry } = from;
      const { decisionLabel } = progressOf(h, runId);
      expect(decisionLabel).toBeDefined();
      expect(await retry()).toMatchObject({ posted: true, event: "REQUEST_CHANGES" });
      expect(runs).toMatchObject([
        {
          status: "completed",
          conclusion,
          external_id: runId,
          output: { title: "Changes requested: 1 blocking finding" },
        },
      ]);
      expect(runs[0]?.output.summary).not.toContain("head moved");
      // Recorded as decided, with the review that's on GitHub.
      expect(h.runs.runs.get(runId)?.result).toMatchObject({
        review: { event: "REQUEST_CHANGES" },
        decision: { outcome: "request_changes", counts: { blocking: 1 } },
      });
      // The label is the newer head's: neither written nor recorded.
      expect(progressOf(h, runId)).not.toHaveProperty("labelTarget");
      expect(h.runs.runs.get(runId)?.result?.statusLabel).toBeUndefined();
      expect(progressOf(h, runId)).toMatchObject({ decisionLabel });
    });

    it("goes by the review, not by what's open since", async () => {
      const { h, runs, retry } = await failedAtCheckRun();
      // Someone declined the finding at the new head.
      for (const row of h.findings.rows) row.status = "declined";
      await retry();
      expect(runs).toMatchObject([{ conclusion: "failure" }]);
    });

    it("does so for a run that posted no review, since GitHub's already said the same", async () => {
      const setup: Setup = {};
      const h = harness(setup);
      const first = await prepare(h.deps, push, exec(1), SETTINGS);
      h.objects.set(runKeys(first.runId).batchOutput(0), JSON.stringify(output()));
      await post(h.deps, first.runId);
      setHeadSha(await commit({ "src/other.ts": "export const rate = 5;\n" }, "unrelated"));
      const from = await failedAtCheckRun(setup, 2, h);
      expect(progressOf(h, from.runId)).toMatchObject({ quiet: true });
      await from.retry();
      expect(from.runs).toMatchObject([
        { conclusion: "failure", output: { title: "Changes requested: 1 blocking finding" } },
      ]);
    });

    it.each([
      ["required", "action_required"],
      ["optional", "neutral"],
    ])(
      "with gate.check_run: %s it ends %s when an earlier version saved the progress",
      async (gate, conclusion) => {
        const from = await gated(gate);
        const before = progressOf(from.h, from.runId);
        delete before.decided;
        from.h.objects.set(runKeys(from.runId).posted, JSON.stringify(before));
        await from.retry();
        expect(from.runs).toMatchObject([{ status: "completed", conclusion }]);
      },
    );
  });

  describe("failed for good after its review was posted (NIC-2106)", () => {
    const again: WorkflowJob = { ...push, requested: "full_review" };
    const saved = (h: ReturnType<typeof harness>, runId: string) =>
      JSON.parse(h.objects.get(runKeys(runId).posted) ?? "{}") as Record<string, unknown>;
    const resave = (h: ReturnType<typeof harness>, runId: string, progress: object) =>
      h.objects.set(runKeys(runId).posted, JSON.stringify(progress));
    const markFailed = (h: ReturnType<typeof harness>, n: number) =>
      runCommand(
        h.deps,
        { command: "fail", executionArn: exec(n), error: "Lgtmoose.PostFailed" },
        { ...SETTINGS, shadow: false },
      );
    /** One more attempt of run `n`'s post, which fails after its execution was stopped. */
    async function stoppedPost(h: ReturnType<typeof harness>, n: number, runId: string) {
      h.execution.status = "ABORTED";
      h.deps.tokens.fail = async () => {
        throw Object.assign(new Error("Task Timed Out"), { name: "TaskTimedOut" });
      };
      h.deps.taskArn = async () => {
        throw new Error("The task metadata endpoint answered 500.");
      };
      await runCommand(
        h.deps,
        { command: "post", executionArn: exec(n), runId, taskToken: "p" },
        { ...SETTINGS, shadow: false },
      );
      expect(h.logs).toContain("execution stopped during the step");
    }

    async function prepared(h: ReturnType<typeof harness>, n: number, findings: Finding[]) {
      // The head's claim, which a failed run left: its task has stopped.
      h.objects.delete(headKeys("acme/shop", 7, headSha).reviewClaim);
      const { runId, batches } = await prepare(h.deps, again, exec(n), SETTINGS);
      for (const { index } of batches) {
        h.objects.set(
          runKeys(runId).batchOutput(index),
          JSON.stringify(output({ index, findings })),
        );
      }
      return runId;
    }

    /**
     * A head whose first run ended `first`, and a second run there whose every post attempt fails
     * on its check run, once its review is out.
     */
    async function failedPost({
      gate = "required",
      first = [],
      second = [finding()],
    }: {
      gate?: string;
      first?: Finding[];
      second?: Finding[];
    } = {}) {
      const yaml = `${WALKTHROUGH_OFF}gate:\n  check_run: ${gate}\n`;
      setBaseSha(await commit({ ".lgtmoose.yaml": yaml, "src/total.ts": TOTAL }, "gate"));
      setHeadSha(await commit({ "src/total.ts": HEAD_TOTAL }, "change"));
      const h = harness({ config: yaml });
      const github = liveCheckRuns(h);
      await post(h.deps, await prepared(h, 1, first));
      const runId = await prepared(h, 2, second);
      const complete = github.live.completeCheckRun.bind(github.live);
      github.live.completeCheckRun = async () => {
        throw new Error("GitHub 502");
      };
      for (const id of ["a1", "a2"]) {
        await expect(post(h.deps, runId, { attempt: { id, taskArn: undefined } })).rejects.toThrow(
          "GitHub 502",
        );
      }
      github.live.completeCheckRun = complete;
      expect(saved(h, runId)).toMatchObject({ review: true });
      return { h, ...github, runId };
    }

    it.each([
      ["required", "failure"],
      ["optional", "neutral"],
    ])("with gate.check_run: %s it ends %s, over an earlier success", async (gate, conclusion) => {
      const { h, runs, live, runId } = await failedPost({ gate });
      await markFailed(h, 2);
      expect(runs).toMatchObject([
        { conclusion: "success" },
        {
          status: "completed",
          conclusion,
          external_id: runId,
          output: { title: "Changes requested: 1 blocking finding" },
        },
      ]);
      // The run didn't finish the head: a later run there isn't covered by it.
      const finished = await live.checkRunsOn(PULL, headSha);
      expect(finished.map((run) => run.externalId)).toEqual([runs[0]?.external_id]);
      // A later run that decides nothing shows this result, not the success before it.
      await prepared(h, 3, []);
      await markFailed(h, 3);
      expect(runs[2]).toMatchObject({
        conclusion,
        output: { title: "Changes requested: 1 blocking finding" },
      });
      // Another review of the commit gives it a result of its own.
      await post(h.deps, await prepared(h, 4, [finding()]));
      expect(runs[3]).toMatchObject({ status: "completed", conclusion });
    });

    it("ends the same way on an execution that was already stopped (NIC-2108)", async () => {
      const { h, runs, runId } = await failedPost();
      await stoppedPost(h, 2, runId);
      expect(runs).toMatchObject([
        { conclusion: "success" },
        {
          status: "completed",
          conclusion: "failure",
          external_id: runId,
          output: { title: "Changes requested: 1 blocking finding" },
        },
      ]);
    });

    it("shows the earlier result for a stopped run that posted no review (NIC-2108)", async () => {
      const { h, runs, runId } = await failedPost();
      h.objects.delete(runKeys(runId).posted);
      await stoppedPost(h, 2, runId);
      expect(runs[1]).toMatchObject({ status: "completed", conclusion: "success" });
      expect(runs[1]?.output.text).toContain("it was stopped");
    });

    it("never puts a stopped run's result over a newer run's (NIC-2108)", async () => {
      const { h, runs, runId } = await failedPost({
        first: [finding({ severity: "nit" })],
        second: [],
      });
      await post(h.deps, await prepared(h, 3, [finding()]));
      const newer = structuredClone(runs[2]);
      expect(newer).toMatchObject({ status: "completed", conclusion: "failure" });
      await stoppedPost(h, 2, runId);
      expect(runs[2]).toEqual(newer);
      // Its own, an approval, shows the newer result too, whichever of the two GitHub goes by.
      expect(runs[1]).toMatchObject({
        status: "completed",
        conclusion: "failure",
        output: { title: newer?.output.title },
      });
      expect(runs[1]?.output.text).toContain("A newer run");
    });

    it("ends an approval as it was decided", async () => {
      const { h, runs } = await failedPost({ first: [finding({ severity: "nit" })], second: [] });
      await markFailed(h, 2);
      expect(saved(h, runs[1]?.external_id ?? "")).toMatchObject({ decided: { event: "APPROVE" } });
      expect(runs[1]).toMatchObject({ status: "completed", conclusion: "success" });
    });

    it.each([
      ["required", "action_required"],
      ["optional", "neutral"],
    ])(
      "with gate.check_run: %s it ends %s when the decision isn't known",
      async (gate, conclusion) => {
        const from = await failedPost({ gate });
        // An earlier version's progress.
        const before = saved(from.h, from.runId);
        delete before.decided;
        resave(from.h, from.runId, before);
        await markFailed(from.h, 2);
        expect(from.runs[1]).toMatchObject({
          status: "completed",
          conclusion,
          output: { title: "Review result not known" },
        });
        // A review clears it.
        await post(from.h.deps, await prepared(from.h, 3, [finding()]));
        expect(from.runs[2]).toMatchObject({
          conclusion: gate === "optional" ? "neutral" : "failure",
        });
      },
    );

    it("never passes when its progress can't be read", async () => {
      const { h, runs, runId } = await failedPost();
      h.objects.set(runKeys(runId).posted, "{");
      await markFailed(h, 2);
      expect(runs[1]).toMatchObject({ status: "completed", conclusion: "action_required" });
      expect(h.logs).toContain("what the failed run posted isn't known");
    });

    it("finds a review it died before saving, and shows the earlier result without one", async () => {
      for (const onGitHub of [true, false]) {
        const { h, runs, runId } = await failedPost();
        const before = saved(h, runId);
        delete before.review;
        resave(h, runId, before);
        h.reviewsOnGitHub.set(
          headSha,
          onGitHub ? [{ marker: reviewMarker(runId, true), state: "CHANGES_REQUESTED" }] : [],
        );
        await markFailed(h, 2);
        expect(runs[1]).toMatchObject({
          status: "completed",
          conclusion: onGitHub ? "failure" : "success",
        });
      }
    });

    it("goes by the decision of a run that stayed quiet", async () => {
      const { h, runs, runId } = await failedPost();
      resave(h, runId, { ...saved(h, runId), quiet: true });
      await markFailed(h, 2);
      expect(runs[1]).toMatchObject({ status: "completed", conclusion: "failure" });
    });

    it("shows the earlier result for a run another run's review covers", async () => {
      const { h, runs, runId } = await failedPost();
      resave(h, runId, { ...saved(h, runId), coveredBy: "lgtmoose-run:run-0:complete" });
      await markFailed(h, 2);
      expect(runs[1]).toMatchObject({ status: "completed", conclusion: "success" });
    });

    it("leaves a check run that was written before the failure", async () => {
      const { h, runs, runId, live } = await failedPost();
      await live.completeCheckRun(PULL, {
        headSha,
        conclusion: "neutral",
        title: "Written",
        summary: "Written.",
        annotations: [],
        externalId: runId,
      });
      const before = structuredClone(runs);
      await markFailed(h, 2);
      expect(runs).toEqual(before);
    });

    it("only records it in shadow mode", async () => {
      const h = harness();
      h.deps.shadow = true;
      const runId = await prepared(h, 1, [finding()]);
      await post(h.deps, runId);
      await markFailed(h, 1);
      expect(shadowRecords(h.objects, "check-run-close").at(-1)).toMatchObject({
        external_id: runId,
        conclusion: "failure",
      });
    });
  });

  it("leaves no path's check run in progress", async () => {
    const ends: Record<string, LiveCheckRun[]> = {};

    // Superseded: the PR moved on before post.
    {
      const setup: Setup = {};
      const h = harness(setup);
      const { runs } = liveCheckRuns(h);
      const prepared = await prepare(h.deps, JOB, EXECUTION, SETTINGS);
      h.objects.set(runKeys(prepared.runId).batchOutput(0), JSON.stringify(output()));
      setup.head = "f".repeat(40);
      expect(await post(h.deps, prepared.runId)).toMatchObject({ posted: false });
      expect(runs).toMatchObject([
        { conclusion: "action_required", output: { title: "Superseded" } },
      ]);
      ends.superseded = runs;
    }

    // The PR closed during post on an unchanged head: it can be reopened as it is, so the check
    // run doesn't pass, on a head with no earlier result.
    {
      const setup: Setup = {};
      const h = harness(setup);
      const { runs } = liveCheckRuns(h);
      const prepared = await prepare(h.deps, JOB, EXECUTION, SETTINGS);
      h.objects.set(runKeys(prepared.runId).batchOutput(0), JSON.stringify(output()));
      setup.state = "closed";
      expect(await post(h.deps, prepared.runId)).toMatchObject({ posted: false });
      expect(runs).toMatchObject([{ conclusion: "action_required", output: { title: "Stopped" } }]);
      ends.closed = runs;
    }

    // Failed: the failure path completes it, short of passing a required check.
    {
      const h = harness();
      const { runs } = liveCheckRuns(h);
      await prepare(h.deps, JOB, EXECUTION, SETTINGS);
      await runCommand(
        h.deps,
        { command: "fail", executionArn: EXECUTION, error: "States.TaskFailed" },
        { ...SETTINGS, shadow: false },
      );
      expect(runs).toMatchObject([
        { conclusion: "action_required", output: { title: "Review failed" } },
      ]);
      ends.failed = runs;
    }

    // Only answering after it started (a quiet spend cap with replies to answer): its post is no
    // decision, so the stand-in, never a skipped check that passes on unreviewed code.
    {
      const h = harness();
      const { runs } = liveCheckRuns(h);
      h.deps.spend = {
        store: memorySpend({ monthUsd: 9.5 }, "monthly").store,
        budgets: budgetsSchema.parse({ monthlyUsd: 10 }),
      };
      h.deps.runs.carriesConversation = async () => true;
      const answering = await prepare(h.deps, push, EXECUTION, SETTINGS);
      expect(runs).toMatchObject([{ status: "in_progress", external_id: answering.runId }]);
      expect(await post(h.deps, answering.runId)).toMatchObject({ posted: false });
      expect(runs).toMatchObject([
        { conclusion: "action_required", output: { title: "No new decision" } },
      ]);
      ends.conversationOnly = runs;
    }

    // Failed after post recorded its run: the run has ended, and its check run is still closed.
    {
      const h = harness();
      const { runs, live } = liveCheckRuns(h);
      await prepare(h.deps, JOB, EXECUTION, SETTINGS);
      Object.assign(h.runs.runs.get(RUN_ID) ?? {}, { status: "succeeded" });
      await runCommand(
        h.deps,
        { command: "fail", executionArn: EXECUTION, error: "Lgtmoose.PostFailed" },
        { ...SETTINGS, shadow: false },
      );
      expect(runs).toMatchObject([
        { conclusion: "action_required", output: { title: "Review failed" } },
      ]);
      // Closed with no decision, it isn't a run that finished the head: a later run there isn't
      // covered by it.
      expect(await live.checkRunsOn(PULL, headSha)).toEqual([]);
      ends.failedAfterRecord = runs;
    }

    // Turned away after it started: a spend cap.
    {
      const h = harness();
      const { runs } = liveCheckRuns(h);
      h.deps.spend = {
        store: memorySpend({ monthUsd: 10 }, "monthly").store,
        budgets: budgetsSchema.parse({ monthlyUsd: 10 }),
      };
      const capped = await prepare(h.deps, push, EXECUTION, SETTINGS);
      expect(h.runs.runs.get(capped.runId)).toMatchObject({ turnedAway: "spend_cap" });
      expect(runs).toMatchObject([
        { conclusion: "action_required", output: { title: "Not reviewed" } },
      ]);
      ends.turnedAway = runs;
    }

    // Waiting for CI: no check run in progress, only the wait's own, once, however often a run
    // finds the same wait.
    {
      const h = harness({
        config: "review:\n  wait_for_checks: [build]\n  wait_timeout_minutes: 30\n",
        checks: () => ({
          runs: [{ name: "build", status: "in_progress", conclusion: undefined }],
          statuses: [],
        }),
      });
      h.deps.checksWaits = memoryChecksWaits().store;
      const { runs } = liveCheckRuns(h);
      const first = await prepare(h.deps, push, exec(1), SETTINGS);
      const second = await prepare(h.deps, push, exec(2), SETTINGS);
      expect(h.runs.runs.get(second.runId)).toMatchObject({ turnedAway: "checks" });
      expect(runs).toMatchObject([
        {
          external_id: first.runId,
          conclusion: "action_required",
          output: { title: "Waiting for CI" },
        },
      ]);
      ends.waitingForCi = runs;
    }

    // A claims-only recheck with nothing to recheck shows the head's review's result again.
    {
      const h = harness();
      const { runs } = liveCheckRuns(h);
      const reviewed = await prepare(h.deps, JOB, exec(1), SETTINGS);
      h.objects.set(runKeys(reviewed.runId).batchOutput(0), JSON.stringify(output()));
      await post(h.deps, reviewed.runId);
      const recheck = await prepare(
        h.deps,
        { ...push, requested: "review", claimsOnly: true },
        exec(2),
        SETTINGS,
      );
      expect(h.runs.runs.get(recheck.runId)).toMatchObject({ turnedAway: "nothing_to_recheck" });
      expect(runs[1]).toMatchObject({
        external_id: recheck.runId,
        conclusion: "failure",
        output: { title: runs[0]?.output.title },
      });
      ends.claimsOnly = runs;
    }

    for (const [end, runs] of Object.entries(ends)) {
      expect(runs.length, end).toBeGreaterThan(0);
      expect(
        runs.filter((run) => run.status !== "completed"),
        end,
      ).toEqual([]);
    }
  });
});

describe("the queue's check run when its review decides nothing (NIC-1758, NIC-1759)", () => {
  const PULL = { owner: "acme", repo: "shop", pull: 7 };
  const exec = (n: number) => `${EXECUTION}-${n}`;
  const push: WorkflowJob = { ...JOB, kind: "pr_updated", actor: "dev" };
  const FAIL = { command: "fail", executionArn: EXECUTION, error: "States.TaskFailed" } as const;

  const left = async () => ({ installationId: 99, repo: "acme/shop", pull: 7, headSha });
  const OFF = "gate:\n  check_run: off\n";
  const CHECK_OFF = {
    status: "completed",
    conclusion: "neutral",
    output: { title: "Check run off" },
  };

  /** A harness whose runs the queue dispatched: `dequeue` opens its check run on the head. */
  function queued(setup: Setup = {}) {
    const h = harness(setup);
    const github = liveCheckRuns(h);
    h.deps.runs.headLeftByQueue = left;
    const dequeue = () =>
      github.live.upsertQueuedCheckRun(PULL, {
        headSha,
        status: "in_progress",
        title: "Review starting",
        summary: "Dequeued.",
      });
    return { h, ...github, dequeue };
  }

  function asBot(h: ReturnType<typeof harness>, fileAt?: () => Promise<string>) {
    const github = h.deps.github.bind(h.deps);
    h.deps.github = async (id) => {
      const real = await github(id);
      const reader: typeof real.reader = {
        ...real.reader,
        pull: async (target) => ({ ...(await real.reader.pull(target)), authorType: "bot" }),
        ...(fileAt === undefined ? {} : { fileAt }),
      };
      return { ...real, reader };
    };
    const providers = [
      { id: "codex", harness: "codex", credentials: "personal", auth: ["api-key"] },
      { id: "bedrock", harness: "claude-code", auth: "bedrock" },
    ];
    return { ...SETTINGS, chain: parseDeployConfig({ allowedOrgs: ["lgtmoose"], providers }) };
  }

  it("closes it when the review is turned away by a path that writes no check run", async () => {
    // A bot's PR.
    const bot = queued();
    await bot.dequeue();
    const settings = asBot(bot.h);
    const skipped = await prepare(bot.h.deps, push, EXECUTION, settings);
    expect(bot.h.runs.runs.get(skipped.runId)).toMatchObject({ turnedAway: "bot_or_fork" });
    expect(bot.runs).toMatchObject([
      { status: "completed", conclusion: "action_required", output: { title: "Not reviewed" } },
    ]);
    // The step again: nothing more is written.
    await prepare(bot.h.deps, push, EXECUTION, settings);
    expect(bot.runs).toHaveLength(1);
    expect(bot.calls.filter((call) => call === "PATCH run")).toHaveLength(1);

    // A spend cap with nothing to post, on a run that shows no check run of its own.
    const capped = queued({ config: OFF });
    capped.h.deps.spend = {
      store: memorySpend({ monthUsd: 10 }, "monthly").store,
      budgets: budgetsSchema.parse({ monthlyUsd: 10 }),
    };
    await capped.dequeue();
    const run = await prepare(capped.h.deps, push, EXECUTION, SETTINGS);
    expect(capped.h.runs.runs.get(run.runId)).toMatchObject({ turnedAway: "spend_cap" });
    expect(capped.runs).toMatchObject([CHECK_OFF]);
  });

  it("closes it as neutral after a completed review with gate.check_run: off", async () => {
    await git(work, "checkout", "--quiet", "main");
    setBaseSha(await commit({ ".lgtmoose.yaml": `${WALKTHROUGH_OFF}${OFF}` }, "off"));
    await git(work, "checkout", "--quiet", "-B", "feature");
    setHeadSha(await commit({ "src/total.ts": HEAD_TOTAL }, "head"));
    for (const [findings, event] of [
      [[], "APPROVE"],
      [[finding()], "REQUEST_CHANGES"],
    ] as const) {
      for (const fromQueue of [true, false]) {
        const { h, runs, calls, dequeue } = queued({ config: OFF });
        if (fromQueue) await dequeue();
        else h.deps.runs.headLeftByQueue = async () => undefined;
        const prepared = await prepare(h.deps, JOB, EXECUTION, SETTINGS);
        h.objects.set(
          runKeys(prepared.runId).batchOutput(0),
          JSON.stringify(output({ findings: [...findings] })),
        );
        await post(h.deps, prepared.runId);
        expect(shadowRecords(h.objects, "review")).toMatchObject([{ event }]);
        expect(runs).toMatchObject(fromQueue ? [CHECK_OFF] : []);
        // Not queued: no request, no saved check run, and the config read once, as before.
        expect(h.objects.has(runKeys(prepared.runId).checkRun)).toBe(false);
        if (!fromQueue) expect([calls, h.fileReads.length]).toEqual([[], 1]);
      }
    }
  });

  it("goes by the gate at the PR's base, and never passes when it can't be read", async () => {
    const optional = queued({ config: "gate:\n  check_run: optional\n" });
    await optional.dequeue();
    await prepare(optional.h.deps, push, EXECUTION, asBot(optional.h));
    expect(optional.runs).toMatchObject([
      { conclusion: "neutral", output: { title: "Not reviewed" } },
    ]);
    expect(optional.h.fileReads).toEqual([`${baseSha}:.lgtmoose.yaml`]);

    const unread = queued({ config: OFF });
    await unread.dequeue();
    const settings = asBot(unread.h, async () => Promise.reject(new Error("GitHub 502")));
    await prepare(unread.h.deps, push, EXECUTION, settings);
    expect(unread.runs).toMatchObject([{ conclusion: "action_required" }]);
  });

  it("closes it with the wait's result when a run finds the same wait for CI", async () => {
    const { h, runs, dequeue } = queued({
      config: "review:\n  wait_for_checks: [build]\n  wait_timeout_minutes: 30\n",
      checks: () => ({
        runs: [{ name: "build", status: "in_progress", conclusion: undefined }],
        statuses: [],
      }),
    });
    h.deps.checksWaits = memoryChecksWaits().store;
    for (const n of [1, 2, 3]) {
      await dequeue();
      await prepare(h.deps, { ...push, kind: "pr_checks" }, exec(n), SETTINGS);
    }
    expect(runs).toHaveLength(3);
    for (const run of runs) {
      expect(run).toMatchObject({
        status: "completed",
        conclusion: "action_required",
        output: { title: "Waiting for CI" },
      });
    }
  });

  it("closes it when the run fails, also before it had a run", async () => {
    const { h, runs, dequeue } = queued();
    await dequeue();
    const asked: unknown[] = [];
    h.deps.runs.headLeftByQueue = async (ended) => {
      asked.push(ended);
      return left();
    };
    await runCommand(h.deps, FAIL, { ...SETTINGS, shadow: false });
    expect(asked).toEqual([{ executionArn: EXECUTION }]);
    expect(runs).toMatchObject([
      { conclusion: "action_required", output: { title: "Review failed" } },
    ]);
    // GitHub shows a check run's external ID to anyone who can read the repository.
    expect(runs[0]?.external_id).toBe(`lgtmoose-closed-${headSha}`);
  });

  it("leaves it while another review of the head is running or queued", async () => {
    const { h, runs, calls, dequeue } = queued();
    await dequeue();
    calls.length = 0;
    h.deps.runs.headLeftByQueue = async () => undefined;
    await prepare(h.deps, push, EXECUTION, asBot(h));
    expect(runs).toMatchObject([{ status: "in_progress" }]);
    expect(calls).toEqual([]);
  });

  it("never passes when a superseded run closes a canceled entry's check run too (NIC-2090)", async () => {
    const setup: Setup = {};
    const { h, runs, dequeue } = queued(setup);
    await dequeue();
    const prepared = await prepare(h.deps, JOB, EXECUTION, SETTINGS);
    // A second entry's, created beside the run's own.
    await dequeue();
    h.objects.set(runKeys(prepared.runId).batchOutput(0), JSON.stringify(output()));
    setup.head = "f".repeat(40);
    expect(await post(h.deps, prepared.runId)).toMatchObject({ posted: false });
    expect(runs.map((run) => [run.status, run.conclusion])).toEqual(
      Array(2).fill(["completed", "action_required"]),
    );
  });

  it("only records the close in shadow mode", async () => {
    const h = harness();
    h.deps.runs.headLeftByQueue = left;
    await prepare(h.deps, push, EXECUTION, asBot(h));
    expect(shadowRecords(h.objects, "check-run-close")).toMatchObject([
      { head_sha: headSha, conclusion: "action_required" },
    ]);
  });

  it("costs a run that decides no extra request", async () => {
    const review = async (fromQueue: boolean) => {
      const { h, runs, calls, dequeue } = queued();
      if (!fromQueue) delete h.deps.runs.headLeftByQueue;
      await dequeue();
      const prepared = await prepare(h.deps, JOB, EXECUTION, SETTINGS);
      h.objects.set(runKeys(prepared.runId).batchOutput(0), JSON.stringify(output()));
      await post(h.deps, prepared.runId);
      expect(runs).toMatchObject([{ status: "completed", conclusion: "failure" }]);
      return calls;
    };
    expect(await review(true)).toEqual(await review(false));
  });

  it("doesn't fail the run when it can't be looked up or closed", async () => {
    const { h, runs, dequeue } = queued();
    await dequeue();
    const settings = asBot(h);
    h.deps.runs.headLeftByQueue = async () => {
      throw new Error("database down");
    };
    expect(await prepare(h.deps, push, exec(1), settings)).toMatchObject({ superseded: true });
    h.deps.runs.headLeftByQueue = left;
    const github = h.deps.github.bind(h.deps);
    h.deps.github = async (id) => {
      const real = await github(id);
      const closeCheckRun = async () => {
        throw new Error("GitHub 502");
      };
      return {
        ...real,
        poster: (runId, pull) => Object.assign(real.poster(runId, pull), { closeCheckRun }),
      };
    };
    expect(await prepare(h.deps, push, exec(2), settings)).toMatchObject({ superseded: true });
    expect(runs).toMatchObject([{ status: "in_progress" }]);
  });
});
