import { syncStatusLabel } from "@lgtmoose/summary";
import { describe, expect, it } from "vitest";
import {
  CLOSED_CHECK_MARKER,
  annotationsFor,
  type CloseCheckRunInput,
  queuedCheckExternalId,
} from "./check-run.js";
import { MAX_MARKER_LENGTH, SUMMARY_MARKER_ROOM } from "@lgtmoose/summary";
import { GitHubClient, GitHubError } from "./github.js";
import {
  DismissalError,
  GitHubPoster,
  changesRequestedBefore,
  dismissalMessage,
} from "./poster.js";
import { buildReview, reviewMarkerComment } from "./review.js";
import { ShadowPoster } from "./shadow.js";
import { fakeCheckRunsApi, fakeFetch, fileDiff, finding } from "./testing/fixtures.js";

const PULL = { owner: "acme", repo: "app", pull: 7 };
const TOKEN = "ghs_secret_installation_token";

function poster(responses: { status: number; body?: unknown }[]) {
  const fake = fakeFetch(responses);
  const github = new GitHubClient({ token: async () => TOKEN, fetch: fake.fetch });
  return { poster: new GitHubPoster(github), github, calls: fake.calls };
}

describe("GitHubClient", () => {
  it("never puts the token in an error", async () => {
    const { github } = poster([{ status: 401, body: { message: `Bad credentials ${TOKEN}` } }]);
    const error = await github.request("GET", "/user").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(GitHubError);
    expect(String(error)).not.toContain(TOKEN);
  });

  it("keeps GitHub's message readable when the token is empty", async () => {
    const fake = fakeFetch([{ status: 401, body: { message: "Bad credentials" } }]);
    const github = new GitHubClient({ token: async () => "", fetch: fake.fetch });
    await expect(github.request("GET", "/user")).rejects.toThrow("Bad credentials");
  });

  it("sends GraphQL to the API base's GraphQL endpoint, for github.com and Enterprise", async () => {
    for (const [apiUrl, url] of [
      [undefined, "https://api.github.com/graphql"],
      ["https://ghe.example.com/api/v3", "https://ghe.example.com/api/graphql"],
      ["https://ghe.example.com/api/v3/", "https://ghe.example.com/api/graphql"],
    ] as const) {
      const fake = fakeFetch([{ status: 200, body: { data: { ok: true } } }]);
      const github = new GitHubClient({
        token: async () => TOKEN,
        fetch: fake.fetch,
        ...(apiUrl === undefined ? {} : { apiUrl }),
      });
      expect(github.graphqlUrl).toBe(url);
      expect(await github.graphql("query { ok }", { n: 1 })).toEqual({ data: { ok: true } });
      expect(fake.calls[0]).toMatchObject({
        method: "POST",
        url,
        body: { query: "query { ok }", variables: { n: 1 } },
        auth: `Bearer ${TOKEN}`,
      });
    }
  });

  it("gives up on a request that takes longer than its timeout", async () => {
    const hang: typeof fetch = (_url, init) =>
      new Promise((_, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
      });
    const github = new GitHubClient({ token: async () => TOKEN, fetch: hang, timeoutMs: 20 });
    await expect(github.request("POST", "/x", {})).rejects.toThrow();
  });

  it("throws on a 2xx whose body isn't JSON, rather than give back nothing", async () => {
    const empty: typeof fetch = async () => new Response("", { status: 201 });
    const github = new GitHubClient({ token: async () => TOKEN, fetch: empty });
    await expect(github.request("POST", "/x", {})).rejects.toThrow("without a JSON body");
  });

  it("follows pages until a short one", async () => {
    const page = Array.from({ length: 100 }, (_, i) => ({ name: `l${i}` }));
    const { github, calls } = poster([
      { status: 200, body: page },
      { status: 200, body: [{ name: "last" }] },
    ]);
    expect(await github.list("/repos/acme/app/labels")).toHaveLength(101);
    expect(calls.map((c) => c.url)).toEqual([
      "https://api.github.com/repos/acme/app/labels?per_page=100&page=1",
      "https://api.github.com/repos/acme/app/labels?per_page=100&page=2",
    ]);
  });
});

describe("GitHubPoster", () => {
  const review = buildReview({
    event: "REQUEST_CHANGES",
    inline: [finding()],
    outsideDiff: [],
    files: [fileDiff()],
    nitCap: 10,
  });

  it("submits one review with its comments", async () => {
    const { poster: p, calls } = poster([{ status: 200, body: { id: 11 } }]);
    const posted = await p.submitReview(PULL, "abc", review);
    expect(posted).toMatchObject({ id: 11, movedToBody: false });
    expect(calls[0]).toMatchObject({
      method: "POST",
      url: "https://api.github.com/repos/acme/app/pulls/7/reviews",
      body: { commit_id: "abc", event: "REQUEST_CHANGES", comments: [expect.any(Object)] },
      auth: `Bearer ${TOKEN}`,
    });
  });

  /**
   * A fake GitHub for `submitReview` that answers by URL, as GitHub does: the review's own
   * comments endpoint gives no line or side (only a diff position), and the PR's comments
   * endpoint gives them with each comment's review ID, a page of up to 100 at a time.
   */
  function reviewApi(
    reviewId: number,
    pages: readonly unknown[][] | "fail",
  ): { poster: GitHubPoster; urls: string[] } {
    const [comment] = review.comments;
    if (comment === undefined) throw new Error("expected a comment");
    const urls: string[] = [];
    const json = (status: number, body: unknown) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json" },
      });
    const fetchFn = (async (url: string | URL, init?: RequestInit) => {
      const href = String(url);
      urls.push(href);
      const { pathname, searchParams } = new URL(href);
      if (init?.method === "POST" && pathname === "/repos/acme/app/pulls/7/reviews") {
        return json(200, { id: reviewId });
      }
      if (pathname === `/repos/acme/app/pulls/7/reviews/${reviewId}/comments`) {
        const placeless = { line: null, side: null, original_line: null, original_side: null };
        return json(200, [
          {
            id: 999,
            pull_request_review_id: reviewId,
            path: comment.path,
            position: 3,
            ...placeless,
          },
        ]);
      }
      if (pathname === "/repos/acme/app/pulls/7/comments") {
        if (pages === "fail") return json(500, { message: "Server Error" });
        return json(200, pages[Number(searchParams.get("page")) - 1] ?? []);
      }
      return json(404, { message: "Not Found" });
    }) as typeof fetch;
    const github = new GitHubClient({ token: async () => TOKEN, fetch: fetchFn });
    return { poster: new GitHubPoster(github), urls };
  }

  it("reads back each inline comment's ID from the PR's comments, matched by place", async () => {
    const [comment] = review.comments;
    if (comment === undefined) throw new Error("expected a comment");
    const at = { path: comment.path, side: comment.side, line: comment.line };

    // Another review's comment at the same place comes first: only this review's is taken.
    const { poster: p, urls } = reviewApi(11, [
      [
        { id: 800, pull_request_review_id: 10, ...at, original_line: comment.line },
        { id: 900, pull_request_review_id: 11, ...at, path: "other.ts" },
        { id: 901, pull_request_review_id: 11, ...at, original_line: comment.line },
      ],
    ]);
    const posted = await p.submitReview(PULL, "abc", review);
    expect(posted.commentIds).toEqual([901]);
    expect(urls).toContain(
      "https://api.github.com/repos/acme/app/pulls/7/comments?per_page=100&page=1",
    );

    // Outdated already (the PR moved on): no line, only the original one.
    const { poster: o } = reviewApi(13, [
      [
        {
          id: 902,
          pull_request_review_id: 13,
          path: comment.path,
          side: null,
          line: null,
          original_side: comment.side,
          original_line: comment.line,
        },
      ],
    ]);
    expect((await o.submitReview(PULL, "abc", review)).commentIds).toEqual([902]);

    // Moved by a push meanwhile: the original line is the posted one.
    const { poster: m } = reviewApi(14, [
      [
        {
          id: 903,
          pull_request_review_id: 14,
          ...at,
          line: comment.line + 5,
          original_side: comment.side,
          original_line: comment.line,
        },
        {
          id: 904,
          pull_request_review_id: 14,
          ...at,
          original_side: comment.side,
          original_line: comment.line - 2,
        },
      ],
    ]);
    expect((await m.submitReview(PULL, "abc", review)).commentIds).toEqual([903]);

    // The review is posted either way: an ID that can't be read is left out.
    const { poster: q } = reviewApi(12, "fail");
    expect((await q.submitReview(PULL, "abc", review)).commentIds).toEqual([undefined]);
  });

  it("finds the review's comment on a later page of the PR's comments", async () => {
    const [comment] = review.comments;
    if (comment === undefined) throw new Error("expected a comment");
    const others = Array.from({ length: 100 }, (_, i) => ({
      id: 700 + i,
      pull_request_review_id: 10,
      path: comment.path,
      side: comment.side,
      line: comment.line,
    }));
    const { poster: p, urls } = reviewApi(11, [
      others,
      [
        {
          id: 905,
          pull_request_review_id: 11,
          path: comment.path,
          side: comment.side,
          line: comment.line,
        },
      ],
    ]);
    expect((await p.submitReview(PULL, "abc", review)).commentIds).toEqual([905]);
    expect(urls).toContain(
      "https://api.github.com/repos/acme/app/pulls/7/comments?per_page=100&page=2",
    );
  });

  it("moves comments into the body and retries once when GitHub refuses a position", async () => {
    const { poster: p, calls } = poster([
      { status: 422, body: { message: "Unprocessable Entity" } },
      { status: 200, body: { id: 12 } },
    ]);
    const posted = await p.submitReview(PULL, "abc", review);
    expect(posted).toMatchObject({ id: 12, movedToBody: true });
    const retry = calls[1]?.body as { comments: unknown[]; body: string } | undefined;
    expect(retry?.comments).toEqual([]);
    expect(retry?.body).toContain("`src/total.ts`:9");
  });

  it("doesn't retry other errors, or a 422 with no comments to move", async () => {
    const { poster: p } = poster([{ status: 500 }]);
    await expect(p.submitReview(PULL, "abc", review)).rejects.toThrow("HTTP 500");
    const bare = { ...review, comments: [], commented: [] };
    const { poster: q, calls } = poster([{ status: 422 }]);
    await expect(q.submitReview(PULL, "abc", bare)).rejects.toThrow("HTTP 422");
    expect(calls).toHaveLength(1);
  });

  it("completes the check run, sending annotations 50 at a time", async () => {
    const many = Array.from({ length: 120 }, (_, i) => finding({ line: i + 1 }));
    const { poster: p, calls } = poster([
      { status: 200, body: { id: 5 } },
      { status: 200, body: { id: 5 } },
      { status: 200, body: { id: 5 } },
    ]);
    const id = await p.completeCheckRun(PULL, {
      headSha: "abc",
      conclusion: "failure",
      title: "Changes requested",
      summary: "…",
      annotations: annotationsFor(many),
      existingId: 5,
    });
    expect(id).toBe(5);
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      "PATCH https://api.github.com/repos/acme/app/check-runs/5",
      "PATCH https://api.github.com/repos/acme/app/check-runs/5",
      "PATCH https://api.github.com/repos/acme/app/check-runs/5",
    ]);
    const sizes = calls.map(
      (c) => ((c.body as { output: { annotations?: unknown[] } }).output.annotations ?? []).length,
    );
    expect(sizes).toEqual([50, 50, 20]);
    expect(calls[0]?.body).toMatchObject({ status: "completed", conclusion: "failure" });
  });

  it("creates the check run when there's no earlier one", async () => {
    const { poster: p, calls } = poster([{ status: 201, body: { id: 9 } }]);
    await p.completeCheckRun(PULL, {
      headSha: "abc",
      conclusion: "action_required",
      title: "Review incomplete",
      summary: "ok",
      annotations: [],
      detailsUrl: "https://github.com/acme/app/pull/7#issuecomment-1",
    });
    expect(calls[0]).toMatchObject({
      method: "POST",
      body: {
        name: "LGTMoose",
        head_sha: "abc",
        conclusion: "action_required",
        details_url: "https://github.com/acme/app/pull/7#issuecomment-1",
      },
    });
  });

  it("reuses the check run with its external ID, else creates it with one", async () => {
    const input = {
      headSha: "abc",
      conclusion: "success" as const,
      title: "No changes needed",
      summary: "ok",
      annotations: [],
      externalId: "run-1",
    };
    const found = poster([
      {
        status: 200,
        body: {
          check_runs: [
            { id: 3, external_id: "other" },
            { id: 4, external_id: "run-1" },
          ],
        },
      },
    ]);
    expect(await found.poster.completeCheckRun(PULL, input)).toBe(4);
    expect(found.calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      "GET https://api.github.com/repos/acme/app/commits/abc/check-runs?check_name=LGTMoose&filter=all&per_page=100&page=1",
    ]);
    const created = poster([
      { status: 200, body: { check_runs: [] } },
      { status: 201, body: { id: 9 } },
    ]);
    expect(await created.poster.completeCheckRun(PULL, input)).toBe(9);
    expect(created.calls[1]).toMatchObject({ method: "POST", body: { external_id: "run-1" } });
  });

  it("lists our App's check runs on the head with their annotation counts", async () => {
    const { poster: p, calls } = poster([
      {
        status: 200,
        body: {
          check_runs: [
            { id: 4, external_id: "run-1", app: { id: 99 }, output: { annotations_count: 3 } },
            { id: 5, external_id: null, app: { id: 99 } },
          ],
        },
      },
    ]);
    expect(await p.checkRunsOn(PULL, "abc")).toEqual([{ externalId: "run-1", annotations: 3 }]);
    expect(calls[0]?.url).toContain("/commits/abc/check-runs?check_name=LGTMoose&filter=all");
  });

  it("ignores a check run forged with our name and a run's external ID", async () => {
    // A workflow in the PR, with its GITHUB_TOKEN's checks: write, made this one.
    const forged = { id: 6, external_id: "run-1", app: { id: 15368 } };
    const listing = { status: 200, body: { check_runs: [forged] } };
    const github = (responses: { status: number; body?: unknown }[]) => {
      const fake = fakeFetch(responses);
      const client = new GitHubClient({ token: async () => TOKEN, fetch: fake.fetch });
      return { poster: new GitHubPoster(client, { appId: 99 }), calls: fake.calls };
    };
    expect(await github([listing]).poster.checkRunsOn(PULL, "abc")).toEqual([]);
    // Nor does completing our check run take the forged one over: it creates ours.
    const created = github([listing, { status: 201, body: { id: 9 } }]);
    const input = {
      headSha: "abc",
      conclusion: "success" as const,
      title: "t",
      summary: "s",
      annotations: [],
      externalId: "run-1",
    };
    expect(await created.poster.completeCheckRun(PULL, input)).toBe(9);
    expect(created.calls[1]).toMatchObject({ method: "POST" });
  });

  it("sends the annotation pages an earlier attempt didn't get to", async () => {
    const annotations = Array.from({ length: 120 }, (_, i) => ({
      path: "a.ts",
      start_line: i + 1,
      end_line: i + 1,
      annotation_level: "warning" as const,
      title: "t",
      message: `m${i}`,
    }));
    const { poster: p, calls } = poster([
      // The earlier attempt created the run with its first page, then died.
      {
        status: 200,
        body: { check_runs: [{ id: 4, external_id: "run-1", output: { annotations_count: 50 } }] },
      },
      { status: 200, body: { id: 4 } },
      { status: 200, body: { id: 4 } },
    ]);
    await p.completeCheckRun(PULL, {
      headSha: "abc",
      conclusion: "neutral",
      title: "t",
      summary: "s",
      annotations,
      externalId: "run-1",
    });
    const sent = calls.slice(1).map((c) => {
      const output = (c.body as { output: { annotations: { message: string }[] } }).output;
      return [c.method, output.annotations[0]?.message, output.annotations.length];
    });
    expect(sent).toEqual([
      ["PATCH", "m50", 50],
      ["PATCH", "m100", 20],
    ]);
  });

  it("creates, refreshes in place, and adopts a queued check run when completing (NIC-1565)", async () => {
    const sha = "abc123";
    const created = poster([
      { status: 200, body: { check_runs: [] } },
      { status: 201, body: { id: 77 } },
    ]);
    const id = await created.poster.upsertQueuedCheckRun(PULL, {
      headSha: sha,
      title: "Queued — Lane 2 (First PR review), #2 of 4, est. start ~2m",
      summary: "Waiting for burst refill.",
    });
    expect(id).toBe(77);
    expect(created.calls[1]).toMatchObject({
      method: "POST",
      body: {
        name: "LGTMoose",
        head_sha: sha,
        status: "queued",
        external_id: queuedCheckExternalId(sha),
      },
    });

    const refreshed = poster([{ status: 200, body: { id: 77 } }]);
    expect(
      await refreshed.poster.upsertQueuedCheckRun(PULL, {
        headSha: sha,
        existingId: 77,
        title: "Queued — Lane 2 (First PR review), #1 of 4, est. start ~1m",
        summary: "Next up.",
      }),
    ).toBe(77);
    expect(refreshed.calls[0]).toMatchObject({
      method: "PATCH",
      url: "https://api.github.com/repos/acme/app/check-runs/77",
      body: { status: "queued" },
    });

    const completed = poster([
      { status: 200, body: { check_runs: [{ id: 77, external_id: queuedCheckExternalId(sha) }] } },
      { status: 200, body: { id: 77 } },
    ]);
    expect(
      await completed.poster.completeCheckRun(PULL, {
        headSha: sha,
        conclusion: "success",
        title: "No changes needed",
        summary: "ok",
        annotations: [],
        externalId: "run-99",
      }),
    ).toBe(77);
    expect(completed.calls[1]).toMatchObject({
      method: "PATCH",
      url: "https://api.github.com/repos/acme/app/check-runs/77",
      body: { status: "completed", conclusion: "success", external_id: "run-99" },
    });
  });

  describe("the check run while a review runs (NIC-1755)", () => {
    const sha = "def456";
    const live = () => {
      const api = fakeCheckRunsApi();
      const github = new GitHubClient({ token: async () => TOKEN, fetch: api.fetch });
      return { api, poster: new GitHubPoster(github) };
    };
    const start = { headSha: sha, externalId: "run-1", title: "Reviewing", summary: "…" };
    const close = {
      headSha: sha,
      externalId: "run-1",
      conclusion: "action_required" as const,
      title: "Review failed",
      summary: "It failed.",
      note: "No new decision.",
    };
    const decided = {
      headSha: sha,
      conclusion: "failure" as const,
      title: "Changes requested: 1 blocking finding",
      summary: "summary",
      annotations: annotationsFor([finding()]),
      externalId: "run-1",
    };

    describe("a re-run (NIC-2114)", () => {
      const repo = { owner: "acme", repo: "app" };

      it("knows our check run and its suite from another app's", async () => {
        const { api, poster: p } = live();
        await p.completeCheckRun(PULL, decided);
        Object.assign(api.runs[0] ?? {}, { check_suite: { id: 40 }, app: { id: 9 } });
        expect(await p.isOurCheck(repo, sha, { checkRunId: 1 })).toBe(true);
        expect(await p.isOurCheck(repo, sha, { checkSuiteId: 40 })).toBe(true);
        expect(await p.isOurCheck(repo, sha, { checkRunId: 2 })).toBe(false);
        expect(await p.isOurCheck(repo, sha, { checkSuiteId: 41 })).toBe(false);
        // A workflow's check run with our name isn't ours.
        const github = new GitHubClient({ token: async () => TOKEN, fetch: api.fetch });
        const other = new GitHubPoster(github, { appId: 8 });
        expect(await other.isOurCheck(repo, sha, { checkRunId: 1 })).toBe(false);
      });

      it("writes only the newest result again, as it was, with one note", async () => {
        const { api, poster: p } = live();
        await p.completeCheckRun(PULL, decided);
        await p.startCheckRun(PULL, { ...start, externalId: "run-2" });
        await p.closeCheckRun(PULL, { ...close, externalId: "run-2" });
        const [older, newest] = api.runs;
        if (older === undefined || newest === undefined) throw new Error("no check runs");
        older.completed_at = "2026-12-01T00:00:00Z";
        newest.completed_at = "2026-12-02T00:00:00Z";
        const before = structuredClone(api.runs);
        const text = newest.output.text ?? "";
        expect(text).toContain(CLOSED_CHECK_MARKER);

        expect(await p.restoreCheckRun(repo, sha)).toBe(newest.id);
        expect(api.runs).toEqual(before);
        await p.restoreCheckRun(repo, sha, "First.");
        await p.restoreCheckRun(repo, sha, "Second.");
        expect(api.runs[0]).toEqual(before[0]);
        expect(newest).toMatchObject({
          status: "completed",
          conclusion: "failure",
          completed_at: "2026-12-02T00:00:00Z",
          output: { title: decided.title, summary: decided.summary },
        });
        expect(newest.output.text).toContain("**Re-run:** Second.");
        expect(newest.output.text).not.toContain("First.");
        expect(newest.output.text?.endsWith(text)).toBe(true);
      });

      it("leaves the check alone while a review is queued or running on the commit", async () => {
        const { api, poster: p } = live();
        // Also one that started before the newest result.
        await p.startCheckRun(PULL, start);
        await p.completeCheckRun(PULL, { ...decided, externalId: "run-2" });
        const before = structuredClone(api.runs);
        expect(await p.restoreCheckRun(repo, sha, "Note.")).toBeUndefined();
        expect(api.runs).toEqual(before);
      });
    });

    it("starts the run's check run in progress, and its decision completes that same run", async () => {
      const { api, poster: p } = live();
      await p.startCheckRun(PULL, start);
      expect(api.runs).toMatchObject([
        { status: "in_progress", external_id: "run-1", output: { title: "Reviewing" } },
      ]);
      // In progress, it isn't a run that finished the head.
      expect(await p.checkRunsOn(PULL, sha)).toEqual([]);
      await p.completeCheckRun(PULL, decided);
      expect(api.runs).toMatchObject([
        {
          status: "completed",
          conclusion: "failure",
          external_id: "run-1",
          output: { annotations_count: 1 },
        },
      ]);
      expect(await p.checkRunsOn(PULL, sha)).toEqual([{ externalId: "run-1", annotations: 1 }]);
      // Closing after the decision changes nothing.
      expect(await p.closeCheckRun(PULL, close)).toBeUndefined();
      expect(api.runs).toMatchObject([{ conclusion: "failure" }]);
    });

    it("takes over the queue's open run, so the head keeps a single LGTMoose check", async () => {
      const { api, poster: p } = live();
      await p.upsertQueuedCheckRun(PULL, { headSha: sha, title: "Queued", summary: "…" });
      await p.upsertQueuedCheckRun(PULL, {
        headSha: sha,
        existingId: 1,
        status: "in_progress",
        title: "Review starting",
        summary: "…",
      });
      await p.startCheckRun(PULL, start);
      // A retry of the step finds it again.
      await p.startCheckRun(PULL, start);
      await p.completeCheckRun(PULL, decided);
      expect(api.runs).toHaveLength(1);
      expect(api.runs[0]).toMatchObject({
        status: "completed",
        conclusion: "failure",
        external_id: "run-1",
      });
    });

    it.each([
      ["success", "action_required"],
      ["neutral", "action_required"],
      ["failure", "failure"],
    ] as const)(
      "after the diff changed, an earlier %s leaves the commit at %s (NIC-2363)",
      async (conclusion, shown) => {
        const { api, poster: p } = live();
        await p.completeCheckRun(PULL, { ...decided, conclusion });
        await p.startCheckRun(PULL, { ...start, externalId: "run-2" });
        await p.closeCheckRun(PULL, { ...close, externalId: "run-2", diffChanged: true });
        expect(api.runs[1]).toMatchObject({ status: "completed", conclusion: shown });
        // Nor does one that ends before it can tell show the pass again, and none counts as done.
        await p.startCheckRun(PULL, { ...start, externalId: "run-3" });
        await p.closeCheckRun(PULL, { ...close, externalId: "run-3" });
        expect(api.runs[2]).toMatchObject({ status: "completed", conclusion: shown });
        expect(await p.checkRunsOn(PULL, sha)).toMatchObject([{ externalId: "run-1" }]);
      },
    );

    describe("an older run whose base changed the diff, with a newer result there (NIC-2392)", () => {
      const at = "2026-12-02T00:00:00Z";
      const newer = {
        ...decided,
        externalId: "run-2",
        conclusion: "success" as const,
        title: "OK",
      };
      /** Run 1 still going, and run 2's result on the commit, completed at `at`. */
      const both = async (conclusion: "success" | "neutral" | "failure" = "success") => {
        const { api, poster: p } = live();
        await p.startCheckRun(PULL, start);
        await p.completeCheckRun(PULL, { ...newer, conclusion });
        Object.assign(api.runs[1] ?? {}, { completed_at: at, html_url: "https://gh.test/runs/2" });
        return { api, p };
      };
      const stale = { ...close, title: "Stopped", diffChanged: true as const };

      it("shows the newer approval, with its time and a link, as no decision of its own", async () => {
        const { api, p } = await both();
        await p.closeCheckRun(PULL, { ...stale, newerApproval: "run-2" });
        expect(api.runs[0]).toMatchObject({
          status: "completed",
          conclusion: "success",
          completed_at: at,
          output: { title: "OK" },
        });
        expect(api.runs[0]?.output.text).toContain("(https://gh.test/runs/2)");
        expect(await p.checkRunsOn(PULL, sha)).toMatchObject([{ externalId: "run-2" }]);
      });

      it.each([
        ["no approval is known to stand", "success", at, undefined],
        ["another run's approval stands", "success", at, "run-0"],
        ["its completion time isn't known", "success", undefined, "run-2"],
        ["it's no approval", "neutral", at, "run-2"],
      ] as const)("doesn't pass when %s", async (_name, conclusion, time, newerApproval) => {
        const { api, p } = await both(conclusion);
        Object.assign(api.runs[1] ?? {}, { completed_at: time });
        await p.closeCheckRun(PULL, {
          ...stale,
          ...(newerApproval === undefined ? {} : { newerApproval }),
        });
        expect(api.runs[0]).toMatchObject({
          conclusion: "action_required",
          output: { title: "Stopped" },
        });
      });

      it("shows a newer request for changes with its time, whatever is said to stand", async () => {
        const { api, p } = await both("failure");
        await p.closeCheckRun(PULL, stale);
        expect(api.runs[0]).toMatchObject({ conclusion: "failure", completed_at: at });
      });

      describe("checks the time GitHub kept", () => {
        const exact = "2026-12-02T00:00:00.750Z";
        const LATER = "2026-12-04T00:00:00Z";
        const NOT_CONFIRMED = "a newer pass isn't shown: its completion time wasn't confirmed";
        /**
         * Runs 0 and 1 going when run 2 approves; run 0 then requests changes, and run 1 closes.
         * The API keeps `stored` of a time it's sent; `fails` says whether the nth update fails.
         */
        const closes = async (
          stored: (sent: string) => string | undefined,
          fails: (update: number) => boolean = () => false,
          input: CloseCheckRunInput = { ...stale, newerApproval: "run-2" },
        ) => {
          const api = fakeCheckRunsApi(stored);
          const logs: string[] = [];
          let updates: number | undefined;
          const fetchFn = (async (url: string, init?: RequestInit) => {
            if (init?.method === "PATCH" && updates !== undefined) {
              updates += 1;
              if (fails(updates)) return new Response("{}", { status: 502 });
            }
            return api.fetch(url, init);
          }) as typeof fetch;
          const github = new GitHubClient({ token: async () => TOKEN, fetch: fetchFn });
          const p = new GitHubPoster(github, { log: (message) => logs.push(message) });
          await p.startCheckRun(PULL, { ...start, externalId: "run-0" });
          await p.startCheckRun(PULL, start);
          await p.completeCheckRun(PULL, newer);
          await p.completeCheckRun(PULL, { ...decided, externalId: "run-0" });
          Object.assign(api.runs[2] ?? {}, { completed_at: exact });
          Object.assign(api.runs[0] ?? {}, { completed_at: "2026-12-03T00:00:00Z" });
          updates = 0;
          const done = p.closeCheckRun(PULL, input);
          const failed = await done.then(
            () => false,
            () => true,
          );
          return { runs: api.runs, logs, failed, updates };
        };
        const STOPPED = { conclusion: "action_required", output: { title: "Stopped" } };

        it("takes the pass back when GitHub ignores it, with a request for changes since", async () => {
          const { runs, logs, updates } = await closes(() => LATER);
          expect(runs).toMatchObject([
            { conclusion: "failure" },
            STOPPED,
            { external_id: "run-2" },
          ]);
          // The approval is the only pass, and it completed before the request for changes.
          expect(runs.filter((run) => run.conclusion === "success")).toMatchObject([
            { external_id: "run-2", completed_at: exact },
          ]);
          expect(updates).toBe(2);
          expect(logs).toEqual([NOT_CONFIRMED]);
        });

        it("takes it back when the answer has no time", async () => {
          const { runs, logs } = await closes(() => undefined);
          expect(runs[1]).toMatchObject(STOPPED);
          expect(logs).toEqual([NOT_CONFIRMED]);
        });

        it.each([
          ["as sent", (sent: string) => sent],
          ["without fractions of a second", (sent: string) => sent.replace(/\.\d+Z$/, "Z")],
          ["in another format", (sent: string) => sent.replace("Z", "+00:00")],
        ])("keeps the pass when the time is kept %s", async (_name, stored) => {
          const { runs, logs, updates } = await closes(stored);
          expect(runs[1]).toMatchObject({ conclusion: "success", completed_at: stored(exact) });
          expect(updates).toBe(1);
          expect(logs).toEqual([]);
        });

        it("tries again when taking it back fails", async () => {
          const { runs, logs, failed } = await closes(
            () => LATER,
            (update) => update === 2 || update === 3,
          );
          expect(runs[1]).toMatchObject(STOPPED);
          expect(failed).toBe(false);
          expect(logs).toEqual([NOT_CONFIRMED]);
        });

        it("fails and logs it when taking it back keeps failing", async () => {
          const { runs, logs, failed, updates } = await closes(
            () => LATER,
            (update) => update > 1,
          );
          expect(runs[1]).toMatchObject({ conclusion: "success" });
          expect(failed).toBe(true);
          expect(updates).toBe(4);
          expect(logs).toEqual([
            NOT_CONFIRMED,
            "check run may pass wrongly: a pass couldn't be taken back",
          ]);
        });

        it("doesn't pass when the first write fails: it may have gone through", async () => {
          const { runs } = await closes(
            (sent) => sent,
            (update) => update === 1,
          );
          expect(runs[1]).toMatchObject(STOPPED);
        });

        it("doesn't put a run's own pass there instead", async () => {
          const own = { ...close, conclusion: "success" as const, posted: true };
          const { runs } = await closes(() => LATER, undefined, own);
          expect(runs[1]).toMatchObject({
            conclusion: "action_required",
            output: { title: "Result not confirmed" },
          });
        });
      });

      it("never passes an older check run with an approval from before it", async () => {
        const { api, poster: p } = live();
        await p.completeCheckRun(PULL, { ...newer, externalId: "run-0" });
        Object.assign(api.runs[0] ?? {}, { completed_at: at });
        await p.startCheckRun(PULL, start);
        await p.closeCheckRun(PULL, { ...stale, newerApproval: "run-0" });
        expect(api.runs[1]).toMatchObject({ conclusion: "action_required" });
      });
    });

    it("leaves a completed run as it is when started again", async () => {
      const { api, poster: p } = live();
      await p.startCheckRun(PULL, start);
      await p.completeCheckRun(PULL, decided);
      await p.startCheckRun(PULL, start);
      expect(api.runs).toMatchObject([{ status: "completed", conclusion: "failure" }]);
    });

    it("closes a run with no decision with the given result on a head with no earlier one", async () => {
      const { api, poster: p } = live();
      // Never started: nothing to close, and nothing created.
      expect(await p.closeCheckRun(PULL, close)).toBeUndefined();
      expect(api.runs).toEqual([]);
      // A run the queue closed isn't an earlier result.
      await p.upsertQueuedCheckRun(PULL, { headSha: sha, title: "Queued", summary: "…" });
      await p.completeCheckRun(PULL, {
        headSha: sha,
        existingId: 1,
        conclusion: "skipped",
        title: "Removed from priority queue",
        summary: "…",
        annotations: [],
      });
      await p.startCheckRun(PULL, start);
      await p.closeCheckRun(PULL, close);
      expect(api.runs[1]).toMatchObject({
        status: "completed",
        conclusion: "action_required",
        output: { title: "Review failed", summary: "It failed." },
      });
    });

    it("shows the head's earlier result again when a later run there ends with no decision", async () => {
      const { api, poster: p } = live();
      await p.startCheckRun(PULL, { ...start, externalId: "run-0" });
      await p.completeCheckRun(PULL, { ...decided, externalId: "run-0" });
      await p.startCheckRun(PULL, start);
      await p.closeCheckRun(PULL, close);
      expect(api.runs[1]).toMatchObject({
        external_id: "run-1",
        status: "completed",
        conclusion: "failure",
        output: {
          title: "Changes requested: 1 blocking finding",
          summary: "summary",
          text: `No new decision.\n\n${CLOSED_CHECK_MARKER}`,
        },
      });
      expect(api.runs.every((run) => run.status === "completed")).toBe(true);
      // Neither close holds its run's decision: only the decided run finished the head.
      expect(await p.checkRunsOn(PULL, sha)).toEqual([{ externalId: "run-0", annotations: 1 }]);
    });

    it("closes with its own result, over an earlier one, a run whose review is out (NIC-2106)", async () => {
      const { api, poster: p } = live();
      await p.startCheckRun(PULL, { ...start, externalId: "run-0" });
      await p.completeCheckRun(PULL, { ...decided, externalId: "run-0", conclusion: "success" });
      await p.startCheckRun(PULL, start);
      await p.closeCheckRun(PULL, { ...close, conclusion: "failure", posted: true });
      expect(api.runs[1]).toMatchObject({ status: "completed", conclusion: "failure" });
      // Its run didn't finish the head, but a later close shows its result.
      expect(await p.checkRunsOn(PULL, sha)).toEqual([{ externalId: "run-0", annotations: 1 }]);
      await p.startCheckRun(PULL, { ...start, externalId: "run-2" });
      await p.closeCheckRun(PULL, { ...close, externalId: "run-2" });
      expect(api.runs[2]).toMatchObject({ conclusion: "failure", output: { title: close.title } });
    });

    it("closes a run whose review is out with a newer run's result (NIC-2108)", async () => {
      const { api, poster: p } = live();
      await p.startCheckRun(PULL, start);
      await p.startCheckRun(PULL, { ...start, externalId: "run-2" });
      await p.completeCheckRun(PULL, { ...decided, externalId: "run-2" });
      await p.closeCheckRun(PULL, { ...close, conclusion: "success", posted: true });
      expect(api.runs).toMatchObject([
        { conclusion: "failure", output: { title: decided.title } },
        { conclusion: "failure", external_id: "run-2" },
      ]);
      // It's the newer run's result, not a decision of its own.
      expect(await p.checkRunsOn(PULL, sha)).toEqual([{ externalId: "run-2", annotations: 1 }]);
    });

    it("closes the queue's open run too, only when asked, and frees its ID", async () => {
      const { api, poster: p } = live();
      const queue = { headSha: sha, title: "Queued", summary: "…" };
      await p.startCheckRun(PULL, { ...start, externalId: "run-0" });
      await p.completeCheckRun(PULL, { ...decided, externalId: "run-0" });
      await p.upsertQueuedCheckRun(PULL, queue);
      expect(await p.closeCheckRun(PULL, close)).toBeUndefined();
      expect(api.runs[1]).toMatchObject({ status: "queued" });
      // The head's earlier result again: a blocking one stays blocking.
      expect(await p.closeCheckRun(PULL, { ...close, queued: true })).toBe(2);
      expect(api.runs[1]).toMatchObject({
        status: "completed",
        conclusion: "failure",
        external_id: `lgtmoose-closed-${sha}`,
      });
      // A retry finds nothing open.
      expect(await p.closeCheckRun(PULL, { ...close, queued: true })).toBeUndefined();
      // The next queued review gets a new check run, so the newest one is the newest result.
      await p.upsertQueuedCheckRun(PULL, queue);
      expect(api.runs).toHaveLength(3);
      // The run's own and the queue's, both open (NIC-1760): both are closed.
      await p.startCheckRun(PULL, start);
      await p.upsertQueuedCheckRun(PULL, queue);
      await p.closeCheckRun(PULL, { ...close, queued: true });
      expect(api.runs.map((run) => run.conclusion)).toEqual(Array(4).fill("failure"));
      // The dispatcher's update lands after the run took the check run over: still closed.
      await p.upsertQueuedCheckRun(PULL, queue);
      await p.startCheckRun(PULL, { ...start, externalId: "run-2" });
      await p.upsertQueuedCheckRun(PULL, { ...queue, existingId: 5, status: "in_progress" });
      await p.closeCheckRun(PULL, { ...close, externalId: "run-2", queued: true });
      expect(api.runs[4]).toMatchObject({ status: "completed", conclusion: "failure" });
    });

    it("never shows a close that held no decision again: it's no review's result", async () => {
      const { api, poster: p } = live();
      const queue = { headSha: sha, title: "Queued", summary: "…" };
      for (const conclusion of ["neutral", "action_required", "neutral"] as const) {
        await p.upsertQueuedCheckRun(PULL, queue);
        await p.closeCheckRun(PULL, { ...close, conclusion, queued: true });
        expect(api.runs.at(-1)).toMatchObject({ status: "completed", conclusion });
      }
    });

    it("clears a closed check run's marker when a decision is written to it", async () => {
      const { api, poster: p } = live();
      await p.startCheckRun(PULL, start);
      await p.closeCheckRun(PULL, close);
      expect(api.runs[0]?.output.text).toContain(CLOSED_CHECK_MARKER);
      await p.completeCheckRun(PULL, decided);
      expect(api.runs).toMatchObject([{ conclusion: "failure", output: { text: "" } }]);
      expect(await p.checkRunsOn(PULL, sha)).toEqual([{ externalId: "run-1", annotations: 1 }]);
    });

    it("never shows a skipped run's result again: it says nothing about the head", async () => {
      const { api, poster: p } = live();
      await p.startCheckRun(PULL, { ...start, externalId: "run-0" });
      await p.closeCheckRun(PULL, { ...close, externalId: "run-0", conclusion: "skipped" });
      await p.startCheckRun(PULL, start);
      await p.closeCheckRun(PULL, close);
      expect(api.runs[1]).toMatchObject({
        conclusion: "action_required",
        output: { title: "Review failed" },
      });
    });
  });

  it("finds the summary comment by its marker when there's no stored ID", async () => {
    const { poster: p, calls } = poster([
      {
        status: 200,
        body: [
          { id: 5, body: "someone else" },
          // Someone quoting the marker: not ours, so never edited.
          { id: 8, body: "> <!-- lgtmoose-summary -->", user: { type: "User" } },
          { id: 6, body: "x\n\n<!-- lgtmoose-summary -->", user: { type: "Bot" } },
        ],
      },
      { status: 200, body: { id: 6 } },
      { status: 200, body: [] },
      { status: 201, body: { id: 7 } },
    ]);
    expect(await p.upsertSummaryComment(PULL, "body", undefined, "lgtmoose-summary")).toEqual({
      id: 6,
      created: false,
    });
    expect(calls[1]).toMatchObject({
      method: "PATCH",
      url: "https://api.github.com/repos/acme/app/issues/comments/6",
      body: { body: "body\n\n<!-- lgtmoose-summary -->" },
    });
    expect(await p.upsertSummaryComment(PULL, "body", undefined, "lgtmoose-summary")).toEqual({
      id: 7,
      created: true,
    });
  });

  it("edits a marked comment only when there is one, and only when it changes", async () => {
    const marker = "lgtmoose:credentials-required";
    const { poster: p, calls } = poster([
      { status: 200, body: [{ id: 5, body: "someone else" }] },
      {
        status: 200,
        body: [{ id: 6, body: `old\n\n<!-- ${marker} -->`, user: { type: "Bot" } }],
      },
      { status: 200, body: { id: 6 } },
      {
        status: 200,
        body: [{ id: 6, body: `new\n\n<!-- ${marker} -->`, user: { type: "Bot" } }],
      },
    ]);
    expect(await p.editMarkedComment(PULL, marker, "new")).toBe("none");
    expect(await p.editMarkedComment(PULL, marker, "new")).toBe("edited");
    expect(calls[2]).toMatchObject({
      method: "PATCH",
      url: "https://api.github.com/repos/acme/app/issues/comments/6",
      body: { body: `new\n\n<!-- ${marker} -->` },
    });
    expect(await p.editMarkedComment(PULL, marker, "new")).toBe("unchanged");
    expect(calls).toHaveLength(4);
  });

  it("matches only the App's own comment when it knows the App's ID", async () => {
    const fake = fakeFetch([
      {
        status: 200,
        body: [
          {
            id: 5,
            body: "<!-- lgtmoose-summary -->",
            user: { type: "Bot" },
            performed_via_github_app: { id: 1 },
          },
          {
            id: 6,
            body: "<!-- lgtmoose-summary -->",
            user: { type: "Bot" },
            performed_via_github_app: { id: 42 },
          },
        ],
      },
      { status: 200, body: { id: 6 } },
    ]);
    const github = new GitHubClient({ token: async () => TOKEN, fetch: fake.fetch });
    const p = new GitHubPoster(github, { appId: 42 });
    expect(await p.upsertSummaryComment(PULL, "b", undefined, "lgtmoose-summary")).toEqual({
      id: 6,
      created: false,
    });
  });

  it("creates a new summary comment when editing the old one is refused", async () => {
    const { poster: p, calls } = poster([
      { status: 403, body: { message: "Forbidden" } },
      { status: 201, body: { id: 9 } },
    ]);
    expect(await p.upsertSummaryComment(PULL, "b", 5, "lgtmoose-summary")).toEqual({
      id: 9,
      created: true,
    });
    expect(calls.map((c) => c.method)).toEqual(["PATCH", "POST"]);
  });

  it("rethrows a 403 that's a rate limit instead of creating a second comment", async () => {
    for (const reply of [
      { message: "You have exceeded a secondary rate limit." },
      { message: "API rate limit exceeded for installation." },
    ]) {
      const { poster: p, calls } = poster([{ status: 403, body: reply }]);
      await expect(p.upsertSummaryComment(PULL, "b", 5, "lgtmoose-summary")).rejects.toThrow(
        "HTTP 403",
      );
      expect(calls.map((c) => c.method)).toEqual(["PATCH"]);
    }
    const limited: typeof fetch = async () =>
      new Response(JSON.stringify({ message: "Forbidden" }), {
        status: 403,
        headers: { "x-ratelimit-remaining": "0" },
      });
    const github = new GitHubClient({ token: async () => TOKEN, fetch: limited });
    const error = await github.request("PATCH", "/x", {}).catch((e: unknown) => e);
    expect(error).toMatchObject({ status: 403, rateLimited: true });
  });

  it("finds a review of ours on a commit, from any run, matching the App's bot user", async () => {
    const ours = { login: "lgtmoose[bot]", type: "Bot" };
    const reviews = [
      {
        commit_id: "c1",
        body: "<!-- lgtmoose-run:r1 -->",
        user: { login: "other[bot]", type: "Bot" },
      },
      { commit_id: "c2", body: "> <!-- lgtmoose-run:r2 -->", user: { login: "dev", type: "User" } },
      {
        id: 3,
        commit_id: "c3",
        state: "COMMENTED",
        body: "x\n\n<!-- lgtmoose-run:r3 -->",
        user: ours,
      },
      { commit_id: "c4", body: "no marker", user: ours },
    ];
    const fake = fakeFetch(Array.from({ length: 5 }, () => ({ status: 200, body: reviews })));
    const github = new GitHubClient({ token: async () => TOKEN, fetch: fake.fetch });
    const p = new GitHubPoster(github, { appSlug: async () => "lgtmoose" });
    expect(await p.markersAt(PULL, "c1", "lgtmoose-run:")).toEqual([]);
    expect(await p.markersAt(PULL, "c2", "lgtmoose-run:")).toEqual([]);
    expect(await p.markersAt(PULL, "c3", "lgtmoose-run:")).toEqual([
      { id: 3, marker: "lgtmoose-run:r3", state: "COMMENTED" },
    ]);
    expect(await p.markersAt(PULL, "c4", "lgtmoose-run:")).toEqual([]);
    expect(await p.markersAt(PULL, "c9", "lgtmoose-run:")).toEqual([]);
    // Without the App's slug, any bot's review is listed, so none is given by its ID.
    const anyBot = fakeFetch([{ status: 200, body: reviews }]);
    const unsure = new GitHubPoster(
      new GitHubClient({ token: async () => TOKEN, fetch: anyBot.fetch }),
    );
    expect(await unsure.markersAt(PULL, "c3", "lgtmoose-run:")).toEqual([
      { marker: "lgtmoose-run:r3", state: "COMMENTED" },
    ]);
  });

  describe("dismissing our earlier request for changes (NIC-1744)", () => {
    const ours = { login: "lgtmoose[bot]", type: "Bot" };
    const NEW_URL = "https://github.com/acme/app/pull/7#pullrequestreview-9";
    const reviewsOf = () => [
      { id: 1, state: "CHANGES_REQUESTED", user: ours },
      { id: 2, state: "APPROVED", user: ours },
      { id: 3, state: "CHANGES_REQUESTED", user: { login: "dev", type: "User" } },
      { id: 4, state: "CHANGES_REQUESTED", user: { login: "other[bot]", type: "Bot" } },
      { id: 5, state: "CHANGES_REQUESTED", user: ours },
      { id: 6, state: "COMMENTED", user: ours },
      { id: 7, state: "CHANGES_REQUESTED", user: ours },
      { id: 9, state: "COMMENTED", user: ours, html_url: NEW_URL },
      // A newer run's review, posted after ours: it may stand, so it's left alone.
      { id: 10, state: "CHANGES_REQUESTED", user: ours },
    ];

    it("picks ours that request changes before the new review, back to our last approval", () => {
      expect(changesRequestedBefore(reviewsOf(), "lgtmoose[bot]", 9)).toEqual([5, 7]);
      // Already dismissed: nothing older is touched again.
      const dismissed = reviewsOf().map((review) =>
        review.id === 7 ? { ...review, state: "DISMISSED" } : review,
      );
      expect(changesRequestedBefore(dismissed, "lgtmoose[bot]", 9)).toEqual([]);
      // The new review isn't listed: nothing, since a later one may be a newer run's.
      expect(changesRequestedBefore(reviewsOf(), "lgtmoose[bot]", 99)).toEqual([]);
    });

    it("dismisses each with a message that points to the new review", async () => {
      const fake = fakeFetch([
        { status: 200, body: reviewsOf() },
        { status: 200, body: {} },
        { status: 200, body: {} },
      ]);
      const github = new GitHubClient({ token: async () => TOKEN, fetch: fake.fetch });
      const p = new GitHubPoster(github, { appSlug: async () => "lgtmoose" });
      expect(await p.dismissChangesRequested(PULL, 9)).toEqual([5, 7]);
      expect(fake.calls.slice(1).map((call) => [call.method, call.url, call.body])).toEqual(
        [5, 7].map((id) => [
          "PUT",
          `https://api.github.com/repos/acme/app/pulls/7/reviews/${id}/dismissals`,
          { message: dismissalMessage(NEW_URL), event: "DISMISS" },
        ]),
      );
      expect(dismissalMessage(NEW_URL)).toBe(
        `Superseded: LGTMoose's latest review (${NEW_URL}) has no open blocking findings, so it no longer requests changes.`,
      );
    });

    it.each([
      { refused: "the first", before: [], dismissed: [], failed: 5 },
      { refused: "a later one", before: [{ status: 200, body: {} }], dismissed: [5], failed: 7 },
    ])(
      "stops when GitHub refuses $refused, and says which were dismissed (NIC-1859)",
      async ({ before, dismissed, failed }) => {
        const fake = fakeFetch([
          { status: 200, body: reviewsOf() },
          ...before,
          { status: 403, body: { message: "Resource not accessible by integration" } },
        ]);
        const github = new GitHubClient({ token: async () => TOKEN, fetch: fake.fetch });
        const p = new GitHubPoster(github, { appSlug: async () => "lgtmoose" });
        const error = await p.dismissChangesRequested(PULL, 9).catch((e: unknown) => e);
        expect(error).toBeInstanceOf(DismissalError);
        const { cause, message } = error as DismissalError;
        expect(error).toMatchObject({ dismissed, failed });
        expect(cause).toBeInstanceOf(GitHubError);
        expect(cause).toMatchObject({ status: 403, message });
        // The list, the ones dismissed and the refused one: nothing after it.
        expect(fake.calls).toHaveLength(2 + dismissed.length);
      },
    );

    it("dismisses nothing without the new review's ID or the App's slug", async () => {
      const { poster: p, calls } = poster([]);
      expect(await p.dismissChangesRequested(PULL, undefined)).toEqual([]);
      await expect(p.dismissChangesRequested(PULL, 9)).rejects.toThrow("slug");
      expect(calls).toEqual([]);
    });
  });

  describe("dismissing our earlier approvals (NIC-2000)", () => {
    const ours = { login: "lgtmoose[bot]", type: "Bot" };
    const reviewsOf = () => [
      { id: 1, state: "APPROVED", user: ours },
      { id: 2, state: "APPROVED", user: { login: "dev", type: "User" } },
      { id: 3, state: "APPROVED", user: { login: "other[bot]", type: "Bot" } },
      // GitHub no longer names its author.
      { id: 4, state: "APPROVED", user: null },
      { id: 5, state: "DISMISSED", user: ours },
      { id: 6, state: "CHANGES_REQUESTED", user: ours },
      { id: 8, state: "APPROVED", user: { ...ours, type: "User" } },
      { id: 7, state: "APPROVED", user: ours },
      { id: 9, state: "COMMENTED", user: ours },
      // A newer run's, posted after ours: it stands.
      { id: 10, state: "APPROVED", user: ours },
    ];
    const posterWith = (replies: Parameters<typeof fakeFetch>[0]) => {
      const fake = fakeFetch(replies);
      const github = new GitHubClient({ token: async () => TOKEN, fetch: fake.fetch });
      return { fake, p: new GitHubPoster(github, { appSlug: async () => "lgtmoose" }) };
    };

    it("dismisses only the App's own standing approvals before the review, newest first", async () => {
      const done = { status: 200, body: {} };
      const { fake, p } = posterWith([{ status: 200, body: reviewsOf() }, done, done]);
      expect(await p.dismissApprovals(PULL, 9)).toEqual([7, 1]);
      expect(fake.calls.slice(1).map((call) => [call.method, call.url, call.body])).toEqual(
        [7, 1].map((id) => [
          "PUT",
          `https://api.github.com/repos/acme/app/pulls/7/reviews/${id}/dismissals`,
          {
            message:
              "LGTMoose no longer approves this pull request: a person needs to approve it (`gate.human_approval`).",
            event: "DISMISS",
          },
        ]),
      );
    });

    it("says so when the diff changed with its base (NIC-2363)", async () => {
      const done = { status: 200, body: {} };
      const { fake, p } = posterWith([{ status: 200, body: reviewsOf() }, done, done]);
      expect(await p.dismissApprovals(PULL, 9, true)).toEqual([7, 1]);
      expect(fake.calls[1]?.body).toMatchObject({
        message: expect.stringContaining("diff changed with its base") as string,
      });
    });

    it("dismisses only those of the commit it no longer approves (NIC-2453)", async () => {
      const at = reviewsOf().map((review) => ({
        ...review,
        commit_id: review.id === 1 ? "old" : "head",
        html_url: `https://github.com/r/${review.id}`,
      }));
      const { fake, p } = posterWith([
        { status: 200, body: at },
        { status: 200, body: {} },
      ]);
      expect(await p.dismissApprovals(PULL, 9, false, "head")).toEqual([7]);
      expect(fake.calls[1]?.body).toMatchObject({
        message:
          "LGTMoose no longer approves this commit: its latest review (https://github.com/r/9) doesn't approve it.",
      });
    });

    it("sends nothing for approvals already dismissed, or a review that isn't listed", async () => {
      const gone = reviewsOf().map((review) =>
        review.id === 1 || review.id === 7 ? { ...review, state: "DISMISSED" } : review,
      );
      const again = posterWith([{ status: 200, body: gone }]);
      expect(await again.p.dismissApprovals(PULL, 9)).toEqual([]);
      expect(again.fake.calls).toHaveLength(1);
      const unlisted = posterWith([{ status: 200, body: reviewsOf() }]);
      expect(await unlisted.p.dismissApprovals(PULL, 99)).toEqual([]);
      expect(unlisted.fake.calls).toHaveLength(1);
    });

    it("stops when GitHub refuses one, and says which were dismissed", async () => {
      const { p } = posterWith([
        { status: 200, body: reviewsOf() },
        { status: 200, body: {} },
        { status: 403, body: { message: "Resource not accessible by integration" } },
      ]);
      const error = await p.dismissApprovals(PULL, 9).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(DismissalError);
      expect(error).toMatchObject({ dismissed: [7], failed: 1 });
    });

    it("dismisses nothing without the review's ID or the App's slug", async () => {
      const { poster: p, calls } = poster([]);
      expect(await p.dismissApprovals(PULL, undefined)).toEqual([]);
      await expect(p.dismissApprovals(PULL, 9)).rejects.toThrow("slug");
      expect(calls).toEqual([]);
    });
  });

  it("leaves room in the summary for the longest marker", async () => {
    const longest = "m".repeat(MAX_MARKER_LENGTH);
    const { poster: p, calls } = poster([{ status: 200, body: { id: 1 } }]);
    await p.upsertSummaryComment(PULL, "x".repeat(65_536 - SUMMARY_MARKER_ROOM), 1, longest);
    const body = (calls[0]?.body as { body: string } | undefined)?.body ?? "";
    expect(body.length).toBe(65_536);
    expect(() => reviewMarkerComment(`${longest}m`)).toThrow();
  });

  it("fits the summary comment's marker in the room the summary leaves", async () => {
    const { poster: p, calls } = poster([{ status: 200, body: { id: 1 } }]);
    await p.upsertSummaryComment(PULL, "x".repeat(65_536 - 100), 1, "lgtmoose-summary");
    const body = (calls[0]?.body as { body: string } | undefined)?.body ?? "";
    expect(body.endsWith("<!-- lgtmoose-summary -->")).toBe(true);
    // A body with no room for it is a caller's bug, not something to cut silently.
    await expect(
      p.upsertSummaryComment(PULL, "x".repeat(65_536), 1, "lgtmoose-summary"),
    ).rejects.toThrow("too long");
  });

  it("edits the summary comment in place, or creates it when it's gone", async () => {
    const { poster: p, calls } = poster([
      { status: 200, body: {} },
      { status: 404, body: { message: "Not Found" } },
      { status: 201, body: { id: 99 } },
    ]);
    expect(await p.upsertSummaryComment(PULL, "body", 42)).toEqual({ id: 42, created: false });
    expect(await p.upsertSummaryComment(PULL, "body", 43)).toEqual({ id: 99, created: true });
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      "PATCH https://api.github.com/repos/acme/app/issues/comments/42",
      "PATCH https://api.github.com/repos/acme/app/issues/comments/43",
      "POST https://api.github.com/repos/acme/app/issues/7/comments",
    ]);
  });

  it("syncs status labels through GitHub, encoding names and never creating labels", async () => {
    const { poster: p, calls } = poster([
      {
        status: 200,
        body: [{ name: "Ready for Review" }, { name: "Requires Changes" }, { name: "Approved" }],
      },
      { status: 200, body: [{ name: "Ready for Review" }, { name: "bug" }] },
      { status: 204 },
      { status: 200, body: [] },
      { status: 200, body: [{ name: "bug" }, { name: "Approved" }] },
    ]);
    const result = await syncStatusLabel(p.labels(PULL), {
      target: "Approved",
      statusLabels: ["Ready for Review", "Requires Changes", "Approved"],
    });
    expect(result.ok).toBe(true);
    expect(calls.map((c) => `${c.method} ${c.url.replace(/\?.*/, "")}`)).toEqual([
      "GET https://api.github.com/repos/acme/app/labels",
      "GET https://api.github.com/repos/acme/app/issues/7/labels",
      "DELETE https://api.github.com/repos/acme/app/issues/7/labels/Ready%20for%20Review",
      "POST https://api.github.com/repos/acme/app/issues/7/labels",
      "GET https://api.github.com/repos/acme/app/issues/7/labels",
    ]);
  });

  it("treats removing a label that's already gone as done", async () => {
    const { poster: p } = poster([{ status: 404 }]);
    await expect(p.labels(PULL).removePrLabel("x")).resolves.toBeUndefined();
  });
});

describe("annotationsFor", () => {
  it("maps severities and leaves out findings on deleted lines", () => {
    const annotations = annotationsFor([
      finding({ start_line: 8 }),
      finding({ severity: "nit" }),
      finding({ side: "LEFT" }),
    ]);
    expect(annotations).toEqual([
      expect.objectContaining({ start_line: 8, end_line: 9, annotation_level: "failure" }),
      expect.objectContaining({ annotation_level: "notice" }),
    ]);
  });
});

describe("ShadowPoster", () => {
  it("records every call in order and posts nothing", async () => {
    const puts = new Map<string, string>();
    const logs: string[] = [];
    const shadow = new ShadowPoster({
      store: { put: async (key, body) => void puts.set(key, body) },
      runId: "run-1",
      log: (message) => logs.push(message),
      labelReader: {
        listRepoLabels: async () => ["Ready for Review", "Requires Changes", "Approved"],
        listPrLabels: async () => ["Ready for Review"],
      },
    });
    const review = buildReview({
      event: "COMMENT",
      inline: [finding()],
      outsideDiff: [],
      files: [fileDiff()],
      nitCap: 1,
    });
    expect(await shadow.submitReview(PULL, "abc", review)).toMatchObject({ id: undefined });
    expect(await shadow.upsertSummaryComment(PULL, "summary")).toEqual({
      id: undefined,
      created: true,
    });
    const sync = await syncStatusLabel(shadow.labels(PULL), {
      target: "Requires Changes",
      statusLabels: ["Ready for Review", "Requires Changes", "Approved"],
    });
    expect(sync.ok).toBe(true);
    expect([...puts.keys()]).toEqual([
      "shadow/acme/app/7/run-1/001-review.json",
      "shadow/acme/app/7/run-1/002-summary-comment.json",
      "shadow/acme/app/7/run-1/003-labels-remove.json",
      "shadow/acme/app/7/run-1/004-labels-add.json",
    ]);
    expect(JSON.parse(puts.get("shadow/acme/app/7/run-1/001-review.json") ?? "{}")).toMatchObject({
      event: "COMMENT",
      commit_id: "abc",
    });
    expect(logs).toHaveLength(4);
  });

  it("records a dismissal and dismisses nothing", async () => {
    const puts = new Map<string, string>();
    const shadow = new ShadowPoster({
      store: { put: async (key, body) => void puts.set(key, body) },
      runId: "run-1",
    });
    expect(await shadow.dismissChangesRequested(PULL, undefined)).toEqual([]);
    expect(await shadow.dismissApprovals(PULL, 9)).toEqual([]);
    expect([...puts.keys()]).toEqual([
      "shadow/acme/app/7/run-1/001-review-dismissal.json",
      "shadow/acme/app/7/run-1/002-approval-dismissal.json",
    ]);
  });
});

it("sends nothing once the client's signal is aborted, also when the token arrives after", async () => {
  const signal = AbortSignal.abort();
  // Rejects as `fetch` does, so a sent request would resolve.
  const fetchFn: typeof fetch = async (_url, init) => {
    init?.signal?.throwIfAborted();
    return new Response("{}");
  };
  const github = new GitHubClient({ token: async () => TOKEN, signal, fetch: fetchFn });
  await expect(github.request("PATCH", "/x", {})).rejects.toThrow("aborted");
});
