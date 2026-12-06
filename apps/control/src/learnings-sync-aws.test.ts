import { GitHubClient } from "@lgtmoose/poster";
import { describe, expect, it } from "vitest";
import { installationLearningsSync } from "./learnings-sync-aws.js";

/** A fetch that answers `METHOD path` from `replies` (404 otherwise), and records each request. */
function fakeFetch(replies: Record<string, { status?: number; body: unknown }>) {
  const asked: { key: string; body: unknown }[] = [];
  const fetchFn = (async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const key = `${init?.method ?? "GET"} ${url.pathname}${url.search}`;
    asked.push({
      key,
      body: init?.body === undefined ? undefined : JSON.parse(init.body as string),
    });
    const reply = replies[key] ?? { status: 404, body: { message: "Not Found" } };
    return new Response(JSON.stringify(reply.body), { status: reply.status ?? 200 });
  }) as typeof fetch;
  return { fetchFn, asked };
}

const client = (fetchFn: typeof fetch) =>
  new GitHubClient({ token: async () => "t", fetch: fetchFn });

describe("installationLearningsSync", () => {
  it("commits the file on the default branch's tip and creates the branch when it's missing", async () => {
    const { fetchFn, asked } = fakeFetch({
      "POST /repos/acme/shop/git/trees": { status: 201, body: { sha: "tree-2" } },
      "POST /repos/acme/shop/git/commits": { status: 201, body: { sha: "commit-2" } },
      "PATCH /repos/acme/shop/git/refs/heads/lgtmoose/learnings-sync": {
        status: 422,
        body: { message: "Reference does not exist" },
      },
      "POST /repos/acme/shop/git/refs": { status: 201, body: { ref: "x" } },
    });
    const github = installationLearningsSync(client(fetchFn), () => {});
    const sha = await github.commit(
      "acme/shop",
      "lgtmoose/learnings-sync",
      { sha: "main-1", treeSha: "tree-1" },
      { path: ".lgtmoose/learnings.md", content: "# x\n" },
      "Sync",
    );
    expect(sha).toBe("commit-2");
    expect(asked.map((request) => request.body)).toEqual([
      {
        base_tree: "tree-1",
        tree: [{ path: ".lgtmoose/learnings.md", mode: "100644", type: "blob", content: "# x\n" }],
      },
      { message: "Sync", tree: "tree-2", parents: ["main-1"] },
      { sha: "commit-2", force: true },
      { ref: "refs/heads/lgtmoose/learnings-sync", sha: "commit-2" },
    ]);
  });

  it("reads a merged PR and the open sync PR from the repository's own branch", async () => {
    const { fetchFn } = fakeFetch({
      "GET /repos/acme/shop/pulls/7": {
        body: {
          state: "closed",
          merged: true,
          merge_commit_sha: "m1",
          merged_by: { login: "maya" },
        },
      },
      "GET /repos/acme/shop/pulls?state=open&head=acme%3Algtmoose%2Flearnings-sync&per_page=1": {
        body: [{ number: 9 }],
      },
    });
    const github = installationLearningsSync(client(fetchFn), () => {});
    expect(await github.pull("acme/shop", 7)).toEqual({
      state: "closed",
      merged: true,
      mergeCommitSha: "m1",
      mergedBy: "maya",
    });
    expect(await github.openPull("acme/shop", "lgtmoose/learnings-sync")).toBe(9);
  });
});
