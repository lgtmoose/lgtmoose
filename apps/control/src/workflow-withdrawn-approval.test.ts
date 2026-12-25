/** Our approval of a commit, once a later decision on that same commit is a comment (NIC-2453). */
import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import type { DecisionOutcome, Finding, HoldReason } from "@lgtmoose/core";
import { MIGRATIONS_FOLDER } from "@lgtmoose/db/migrate";
import { runKeys } from "@lgtmoose/pipeline";
import { GitHubClient, GitHubPoster } from "@lgtmoose/poster";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { drizzleFindingStore, drizzleRunStore } from "./aws.js";
import { drizzleDispatchStore } from "./dispatch-aws.js";
import type { WorkflowJob } from "./job.js";
import { post, reviewMarker, withdrawsApproval } from "./post.js";
import { prepare } from "./prepare.js";
import type { ReviewThread } from "./threads.js";
import {
  commit,
  EXECUTION,
  finding,
  harness,
  headSha,
  JOB,
  output,
  setHeadSha,
  SETTINGS,
  type Setup,
  shadowRecords,
  useRepository,
} from "./testing/workflow-harness.js";

useRepository();

const OURS = { login: "lgtmoose[bot]", type: "Bot" };
const SHOULD_FIX = finding({ severity: "should_fix" });
/** `@lgtmoose review` on a commit whose decision may be out of date: it reviews no code. */
const REVIEW: WorkflowJob = { ...JOB, requested: "review", actor: "dev", claimsOnly: true };
const FULL: WorkflowJob = { ...JOB, requested: "full_review", actor: "dev" };

interface Review {
  id: number;
  state: string;
  commit_id: string;
  body: string;
  html_url: string;
  user: { login: string; type: string };
  /** Why it was dismissed. */
  message?: string;
}

/** The PR's reviews on a fake GitHub, which `GitHubPoster` reads, posts and dismisses. */
function fakeReviews() {
  const reviews: Review[] = [];
  const comments: Record<string, unknown>[] = [];
  /** Every write, such as "APPROVE 1" and "dismiss 1". */
  const writes: string[] = [];
  /** The status the next dismissals are refused with. */
  const refuse: number[] = [];
  const add = (state: string, sha: string, user = OURS, body = "") => {
    const id = reviews.length + 1;
    const html_url = `https://github.com/acme/shop/pull/7#pullrequestreview-${id}`;
    reviews.push({ id, state, commit_id: sha, body, html_url, user });
    return id;
  };
  const STATES = {
    APPROVE: "APPROVED",
    COMMENT: "COMMENTED",
    REQUEST_CHANGES: "CHANGES_REQUESTED",
  };
  const answer = (method: string, path: string, body: unknown): [unknown, number?] => {
    const dismissed = /\/reviews\/(\d+)\/dismissals$/.exec(path);
    if (dismissed !== null) {
      const status = refuse.shift();
      if (status !== undefined) return [{ message: "refused" }, status];
      const review = reviews.find(({ id }) => id === Number(dismissed[1]));
      if (review === undefined) return [{}, 404];
      review.state = "DISMISSED";
      review.message = (body as { message: string }).message;
      writes.push(`dismiss ${review.id}`);
      return [review];
    }
    if (method === "GET") return [path.endsWith("/comments") ? comments : reviews];
    const sent = body as {
      commit_id: string;
      event: keyof typeof STATES;
      body: string;
      comments: Record<string, unknown>[];
    };
    const id = add(STATES[sent.event], sent.commit_id, OURS, sent.body);
    writes.push(`${sent.event} ${id}`);
    for (const comment of sent.comments) {
      comments.push({ ...comment, id: 1000 + comments.length, pull_request_review_id: id });
    }
    return [{ id }];
  };
  const fetchFn = (async (url: string, init?: RequestInit) => {
    const { pathname } = new URL(url);
    const sent: unknown = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    const [body, status = 200] = answer(init?.method ?? "GET", pathname, sent);
    return new Response(JSON.stringify(body), { status });
  }) as typeof fetch;
  const poster = new GitHubPoster(new GitHubClient({ token: async () => "", fetch: fetchFn }), {
    appSlug: async () => "lgtmoose",
  });
  return { reviews, writes, refuse, add, poster };
}

describe(
  "our approval of a commit that a later decision doesn't approve",
  { timeout: 60_000 },
  () => {
    const client = new PGlite({ extensions: { vector } });
    const db = drizzle(client);
    let prNumber = 2453;
    let executions = 0;

    beforeAll(async () => {
      await migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });
    }, 60_000);
    afterAll(async () => {
      await client.close();
    });

    /** A PR of its own, with the real stores, whose reviews are posted live to a fake GitHub. */
    function live(setup: Setup = {}) {
      prNumber += 1;
      const number = prNumber;
      const threads: ReviewThread[] = [];
      const h = harness(Object.assign(setup, { threads: setup.threads ?? (() => threads) }));
      h.deps.runs = drizzleRunStore(db);
      h.deps.findings = drizzleFindingStore(db);
      const github = fakeReviews();
      const real = h.deps.github.bind(h.deps);
      h.deps.github = async (installationId) => {
        const found = await real(installationId);
        return {
          ...found,
          reader: {
            ...found.reader,
            review: async (_target, id) => {
              const review = github.reviews.find((entry) => entry.id === id);
              if (review === undefined) throw new Error("GitHub: 404");
              return { state: review.state, commitId: review.commit_id };
            },
          },
          poster: (runId, pull) => {
            const poster = found.poster(runId, pull);
            if (h.deps.shadow === true) return poster;
            const { poster: on } = github;
            return Object.assign(poster, {
              submitReview: on.submitReview.bind(on),
              markersAt: on.markersAt.bind(on),
              dismissChangesRequested: on.dismissChangesRequested.bind(on),
              dismissApprovals: on.dismissApprovals.bind(on),
            });
          },
        };
      };
      const plan = (job: WorkflowJob) => {
        const execution = `${EXECUTION}-${(executions += 1)}`;
        return prepare(h.deps, { ...job, prNumber: number }, execution, SETTINGS);
      };
      const start = async (job: WorkflowJob, found: Finding[] = [], planned = plan(job)) => {
        const prepared = await planned;
        for (const { index } of prepared.batches) {
          const key = runKeys(prepared.runId).batchOutput(index);
          h.objects.set(key, JSON.stringify(output({ index, findings: found })));
        }
        return prepared;
      };
      /** A whole run: the event it posted or stands by, or undefined when it was turned away. */
      const run = async (job: WorkflowJob, found?: Finding[]) => {
        const { superseded, runId } = await start(job, found);
        return superseded ? undefined : (await post(h.deps, runId)).event;
      };
      /** `lead` resolves or reopens the first finding's thread: the webhook, and what GitHub says. */
      const follow = async (resolved: boolean) => {
        threads[0] = { resolved, firstCommentId: 1000, ...(resolved && { resolvedBy: "lead" }) };
        await drizzleDispatchStore(db).followThread("acme/shop", number, 1000, resolved, "lead");
      };
      const check = () => shadowRecords(h.objects, "check-run").at(-1)?.conclusion;
      return { h, ...github, plan, start, run, follow, check };
    }

    it("goes when its should-fix finding is reopened, and comes back once that's resolved", async () => {
      const { run, follow, writes, reviews, check } = live();
      expect(await run(JOB, [SHOULD_FIX])).toBe("COMMENT");
      await follow(true);
      expect(await run(REVIEW)).toBe("APPROVE");
      await follow(false);
      expect(await run(REVIEW)).toBe("COMMENT");
      expect(check()).toBe("neutral");
      expect(writes).toEqual(["COMMENT 1", "APPROVE 2", "COMMENT 3", "dismiss 2"]);
      expect(reviews[1]?.message).toBe(
        `LGTMoose no longer approves this commit: its latest review (${reviews[2]?.html_url}) doesn't approve it.`,
      );
      // Nothing changed: turned away, or decided again for nothing.
      expect(await run(REVIEW)).toBeUndefined();
      expect(await run({ ...REVIEW, verifySettled: true })).toBe("COMMENT");
      expect(writes).toHaveLength(4);
      await follow(true);
      expect(await run(REVIEW)).toBe("APPROVE");
      expect(await run({ ...REVIEW, verifySettled: true })).toBe("APPROVE");
      expect(writes.slice(4)).toEqual(["APPROVE 4"]);
      expect(check()).toBe("success");
    });

    it("goes when a review of the same commit raises one", async () => {
      const { run, writes } = live();
      expect(await run(JOB)).toBe("APPROVE");
      expect(await run(FULL, [SHOULD_FIX])).toBe("COMMENT");
      expect(writes).toEqual(["APPROVE 1", "COMMENT 2", "dismiss 1"]);
    });

    it("leaves our approval of an earlier commit, and everyone else's", async () => {
      const { run, writes, add, reviews } = live();
      expect(await run(JOB)).toBe("APPROVE");
      setHeadSha(await commit({ "src/other.ts": "export const other = 1;\n" }, "push"));
      add("APPROVED", headSha, { login: "dev", type: "User" });
      add("APPROVED", headSha, { login: "other[bot]", type: "Bot" });
      const there = { path: "src/other.ts", line: 1, evidence: "export const other = 1;" };
      expect(await run(JOB, [{ ...SHOULD_FIX, ...there }])).toBe("COMMENT");
      expect(writes).toEqual(["APPROVE 1", "COMMENT 4"]);
      expect(reviews.filter(({ state }) => state === "APPROVED")).toHaveLength(3);
    });

    it("stays while the PR is a draft, until a finding is reopened", async () => {
      const { h, run, follow, writes } = live();
      await run(JOB, [SHOULD_FIX]);
      await follow(true);
      expect(await run(REVIEW)).toBe("APPROVE");
      const real = h.deps.github.bind(h.deps);
      h.deps.github = async (installationId) => {
        const found = await real(installationId);
        const pull: typeof found.reader.pull = async (target) => ({
          ...(await found.reader.pull(target)),
          draft: true,
        });
        return { ...found, reader: { ...found.reader, pull } };
      };
      expect(await run({ ...REVIEW, verifySettled: true })).toBe("COMMENT");
      expect(writes).toEqual(["COMMENT 1", "APPROVE 2", "COMMENT 3"]);
      await follow(false);
      await run(REVIEW);
      expect(writes).toContain("dismiss 2");
    });

    it("goes on a later quiet run when GitHub refused to dismiss it", async () => {
      const { h, run, refuse, writes } = live();
      await run(JOB);
      refuse.push(403);
      expect(await run(FULL, [SHOULD_FIX])).toBe("COMMENT");
      expect(h.logs).toContain("our earlier approval not dismissed");
      expect(writes).toEqual(["APPROVE 1", "COMMENT 2"]);
      expect(await run({ ...REVIEW, verifySettled: true })).toBe("COMMENT");
      expect(writes.slice(2)).toEqual(["dismiss 1"]);
    });

    it.each([
      { third: "raises it too", found: [SHOULD_FIX] },
      { third: "finds nothing", found: [] },
    ])("doesn't cover later reviews of the commit; the third $third", async ({ found }) => {
      const { plan, start, h, writes } = live();
      // Planned side by side, so none reuses another's batches.
      const plans = [await plan(JOB), await plan(JOB), await plan(JOB)].map((planned, i) =>
        start(JOB, [[], [SHOULD_FIX], found][i], Promise.resolve(planned)),
      );
      const [first, second, third] = (await Promise.all(plans)).map(({ runId }) => runId);
      expect(await post(h.deps, first ?? "")).toMatchObject({ event: "APPROVE" });
      expect(await post(h.deps, second ?? "")).toMatchObject({ posted: true, event: "COMMENT" });
      // Dismissed, it's the comment that covers the next one.
      expect(await post(h.deps, third ?? "")).toMatchObject({
        posted: false,
        coveredBy: reviewMarker(second ?? "", true),
      });
      expect(writes).toEqual(["APPROVE 1", "COMMENT 2", "dismiss 1"]);
    });

    it.each([
      { what: "a post", by: "what its review said", quiet: false, approves: false },
      { what: "a quiet post", by: "what it decided", quiet: true, approves: false },
      { what: "a post", by: "a newer run's approval", quiet: false, approves: true },
    ])(
      "a retry of $what that died before dismissing it goes by $by",
      async ({ quiet, approves }) => {
        const { h, start, run, refuse, writes, poster } = live();
        await run(JOB);
        if (quiet) {
          // Refused, so the approval is left for the next run, which has no review to post.
          refuse.push(403);
          await run(FULL, [SHOULD_FIX]);
        }
        const { runId } = quiet
          ? await start({ ...REVIEW, verifySettled: true })
          : await start(FULL, [SHOULD_FIX]);
        const attempt = (id: string) =>
          post(h.deps, runId, { attempt: { id, taskArn: undefined } });
        const dismiss = poster.dismissApprovals.bind(poster);
        // The task is killed as it dismisses: nothing after it runs or is saved.
        await new Promise<void>((resolve) => {
          poster.dismissApprovals = () => {
            resolve();
            return new Promise<never>(() => undefined);
          };
          void attempt("a1");
        });
        poster.dismissApprovals = dismiss;
        // Once the head has moved, the retry can't decide again: it goes by what was saved.
        setHeadSha(await commit({ "src/other.ts": "export const other = 1;\n" }, "push"));
        if (approves) {
          h.deps.runs.newerRunPosted = async () => true;
          const getRun = h.deps.runs.getRun.bind(h.deps.runs);
          h.deps.runs.getRun = async (id) => {
            const found = await getRun(id);
            return found && { ...found, lastReviewEvent: "APPROVE" };
          };
        }
        await attempt("a2");
        await attempt("a3");
        expect(writes).toEqual(["APPROVE 1", "COMMENT 2", ...(approves ? [] : ["dismiss 1"])]);
      },
    );

    it("stays in shadow mode", async () => {
      const { h, run, writes } = live();
      await run(JOB);
      h.deps.shadow = true;
      expect(await run(FULL, [SHOULD_FIX])).toBe("COMMENT");
      expect(writes).toEqual(["APPROVE 1"]);
    });

    it("comes back on a large PR with no new full review of the commit", async () => {
      const { run, follow, writes } = live({ changedLines: 5_000 });
      await run(JOB);
      await run(FULL, [SHOULD_FIX]);
      await follow(true);
      expect(await run(REVIEW)).toBe("APPROVE");
      expect(writes).toEqual(["APPROVE 1", "COMMENT 2", "dismiss 1", "APPROVE 3"]);
    });
  },
);

describe("which comments take our approval of the commit back", () => {
  const none = { blocking: 0, should_fix: 0, nit: 1 };
  const one = { ...none, should_fix: 1 };
  const comment = (
    holds: HoldReason[] = [],
    { openCounts = none, others = 0, ticketGaps = 0, outcome = "comment" as DecisionOutcome } = {},
  ) => {
    const event = "COMMENT" as const;
    const decision = {
      outcome,
      event,
      label: undefined,
      conclusion: undefined,
      holds,
      counts: openCounts,
    };
    return { decision, openCounts, others, ticketGaps };
  };
  const warning = (
    result: "fail" | "inconclusive",
    effect: "should_fix" | "none" = "should_fix",
  ) => [{ result, effect }];

  it.each<[string, Parameters<typeof withdrawsApproval>]>([
    ["an open should-fix finding", [comment([], { openCounts: one })]],
    ["one in an incomplete review", [comment(["incomplete"], { openCounts: one })]],
    ["one of ours with the threads unread", [comment([], { openCounts: one }), [], true]],
    ["another reviewer's comment", [comment([], { openCounts: one, others: 1 })]],
    ["a flagged prompt injection", [comment(["prompt_injection"])]],
    ["a ticket's missing requirement", [comment([], { ticketGaps: 1 })]],
    ["a failed warning check", [comment(), warning("fail")]],
  ])("%s does", (_name, input) => {
    expect(withdrawsApproval(...input)).toBe(true);
  });

  it.each<[string, Parameters<typeof withdrawsApproval>]>([
    ["an incomplete review", [comment(["incomplete"])]],
    ["a draft", [comment(["draft"])]],
    ["a wait for a full review", [comment(["full_review_required"])]],
    ["an inconclusive warning check", [comment(), warning("inconclusive")]],
    ["an overridden check", [comment(), warning("fail", "none")]],
    [
      "another reviewer's comment whose thread wasn't read",
      [comment([], { openCounts: one, others: 1 }), [], true],
    ],
    ["`gate.approve: false`", [comment(["approve_disabled"], { outcome: "approve" })]],
    [
      "a decision skipped for a newer commit",
      [comment([], { openCounts: one, outcome: "skipped" })],
    ],
  ])("%s doesn't", (_name, input) => {
    expect(withdrawsApproval(...input)).toBe(false);
  });
});
