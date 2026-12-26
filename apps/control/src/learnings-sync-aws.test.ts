import { generateKeyPairSync } from "node:crypto";
import { GitHubClient, GitHubError } from "@lgtmoose/poster";
import { describe, expect, it } from "vitest";
import { SyncFileUnreadable, SyncWriteRefused } from "./learnings-sync.js";
import { githubLearningsSync, installationLearningsSync } from "./learnings-sync-aws.js";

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
  it("reads a path that isn't a readable file as unreadable, and a failed read as an error", async () => {
    const contents = "GET /repos/acme/shop/contents/.lgtmoose/learnings.md?ref=";
    const { fetchFn } = fakeFetch({
      [`${contents}dir`]: { body: [{ name: "a.md", type: "file" }] },
      [`${contents}big`]: { body: { type: "file", content: "", encoding: "none" } },
      [`${contents}sub`]: { body: { type: "submodule", submodule_git_url: "x" } },
      [`${contents}ok`]: {
        body: {
          type: "file",
          content: Buffer.from("# x\n").toString("base64"),
          encoding: "base64",
        },
      },
      [`${contents}broken`]: { status: 502, body: { message: "Bad gateway" } },
    });
    const github = installationLearningsSync(client(fetchFn), () => {});
    const read = (ref: string) => github.fileAt("acme/shop", ".lgtmoose/learnings.md", ref);
    for (const ref of ["dir", "big", "sub"]) {
      await expect(read(ref)).rejects.toBeInstanceOf(SyncFileUnreadable);
    }
    expect(await read("ok")).toBe("# x\n");
    expect(await read("missing")).toBeUndefined();
    const failed = await read("broken").catch((error: unknown) => error);
    expect(failed).toBeInstanceOf(Error);
    expect(failed).not.toBeInstanceOf(SyncFileUnreadable);
  });

  it("lists archived repositories too, marked, so a merged sync PR in one is still settled", async () => {
    const { fetchFn } = fakeFetch({
      "GET /installation/repositories?per_page=100&page=1": {
        body: {
          total_count: 2,
          repositories: [
            { id: 1, full_name: "acme/shop", archived: false },
            { id: 2, full_name: "acme/old", archived: true },
          ],
        },
      },
    });
    expect(await installationLearningsSync(client(fetchFn), () => {}).repositories()).toEqual([
      { repo: "acme/shop", githubRepoId: 1, archived: false },
      { repo: "acme/old", githubRepoId: 2, archived: true },
    ]);
  });

  const commit = (fetchFn: typeof fetch, fresh = false) =>
    installationLearningsSync(client(fetchFn), () => {}).commit(
      "acme/shop",
      "lgtmoose/learnings-sync",
      { sha: "main-1", treeSha: "tree-1" },
      { path: ".lgtmoose/learnings.md", content: "# x\n" },
      "Sync",
      { fresh },
    );
  const objects = {
    "POST /repos/acme/shop/git/trees": { status: 201, body: { sha: "tree-2" } },
    "POST /repos/acme/shop/git/commits": { status: 201, body: { sha: "commit-2" } },
  };

  it("commits the file on the default branch's tip and creates the branch when it's missing", async () => {
    const { fetchFn, asked } = fakeFetch({
      ...objects,
      "POST /repos/acme/shop/git/refs": { status: 201, body: { ref: "x" } },
    });
    expect(await commit(fetchFn)).toBe("commit-2");
    expect(asked.map((request) => request.key)).toEqual([
      "POST /repos/acme/shop/git/trees",
      "POST /repos/acme/shop/git/commits",
      "GET /repos/acme/shop/git/ref/heads/lgtmoose/learnings-sync",
      "POST /repos/acme/shop/git/refs",
    ]);
    expect(asked.map((request) => request.body)).toEqual([
      {
        base_tree: "tree-1",
        tree: [{ path: ".lgtmoose/learnings.md", mode: "100644", type: "blob", content: "# x\n" }],
      },
      { message: "Sync", tree: "tree-2", parents: ["main-1"] },
      undefined,
      { ref: "refs/heads/lgtmoose/learnings-sync", sha: "commit-2" },
    ]);
  });

  it("moves the branch when it exists, and reads a 422 as a refusal, not a missing branch", async () => {
    const ref = "/repos/acme/shop/git/ref/heads/lgtmoose/learnings-sync";
    const refs = "/repos/acme/shop/git/refs/heads/lgtmoose/learnings-sync";
    const moved = fakeFetch({
      ...objects,
      [`GET ${ref}`]: { body: { ref: "x" } },
      [`PATCH ${refs}`]: { body: { ref: "x" } },
    });
    expect(await commit(moved.fetchFn)).toBe("commit-2");
    expect(moved.asked.at(-1)).toEqual({
      key: `PATCH ${refs}`,
      body: { sha: "commit-2", force: true },
    });

    const ruleset = fakeFetch({
      ...objects,
      [`GET ${ref}`]: { body: { ref: "x" } },
      [`PATCH ${refs}`]: { status: 422, body: { message: "Repository rule violations found" } },
    });
    await expect(commit(ruleset.fetchFn)).rejects.toBeInstanceOf(SyncWriteRefused);
    expect(ruleset.asked.map((request) => request.key)).not.toContain(
      "POST /repos/acme/shop/git/refs",
    );
  });

  it("names workflow files as the likely cause when moving an open sync PR's branch is refused", async () => {
    const ref = "/repos/acme/shop/git/ref/heads/lgtmoose/learnings-sync";
    const refs = "/repos/acme/shop/git/refs/heads/lgtmoose/learnings-sync";
    for (const status of [403, 422]) {
      const { fetchFn } = fakeFetch({
        ...objects,
        [`GET ${ref}`]: { body: { ref: "x" } },
        [`PATCH ${refs}`]: { status, body: { message: "refusing to allow a GitHub App" } },
      });
      const error = await commit(fetchFn).catch((thrown: unknown) => thrown);
      expect(error).toBeInstanceOf(SyncWriteRefused);
      expect(String(error)).toContain(".github/workflows");
      // Looked at again the next day, so closing the PR takes effect then.
      expect((error as SyncWriteRefused).options.retryNextDay).toBe(true);
      expect(String(error)).toContain("closing the sync PR lets the next day's run recreate");
    }
  });

  it("deletes and recreates the branch when no sync PR is open, never moving a stale tip", async () => {
    const refs = "/repos/acme/shop/git/refs/heads/lgtmoose/learnings-sync";
    for (const deleted of [
      { status: 200, body: {} },
      { status: 422, body: { message: "Reference does not exist" } },
      { status: 404, body: { message: "Not Found" } },
    ]) {
      const { fetchFn, asked } = fakeFetch({
        ...objects,
        [`DELETE ${refs}`]: deleted,
        "POST /repos/acme/shop/git/refs": { status: 201, body: { ref: "x" } },
      });
      expect(await commit(fetchFn, true)).toBe("commit-2");
      expect(asked.map((request) => request.key)).toEqual([
        "POST /repos/acme/shop/git/trees",
        "POST /repos/acme/shop/git/commits",
        `DELETE ${refs}`,
        "POST /repos/acme/shop/git/refs",
      ]);
    }
    // A deletion GitHub refuses (say a ruleset) is a refusal, and nothing is created.
    const { fetchFn, asked } = fakeFetch({
      ...objects,
      [`DELETE ${refs}`]: { status: 422, body: { message: "Repository rule violations found" } },
    });
    const refused = await commit(fetchFn, true).catch((thrown: unknown) => thrown);
    expect(refused).toBeInstanceOf(SyncWriteRefused);
    expect((refused as SyncWriteRefused).options.retryNextDay).toBeUndefined();
    expect(asked.map((request) => request.key)).not.toContain("POST /repos/acme/shop/git/refs");
  });

  it("reads a tree GitHub won't build (`.lgtmoose` is a file) as a refusal", async () => {
    const { fetchFn } = fakeFetch({
      "POST /repos/acme/shop/git/trees": {
        status: 422,
        body: { message: "GitHub tree creation failed" },
      },
    });
    const error = await commit(fetchFn, true).catch((thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(SyncWriteRefused);
    expect(String(error)).toContain(".lgtmoose/learnings.md can't be written there");
  });

  it("reads a 403 on a write as a refusal, but a 403 reading the branch as a plain error", async () => {
    const forbidden = { status: 403, body: { message: "Resource not accessible by integration" } };
    for (const write of ["POST /repos/acme/shop/git/trees", "POST /repos/acme/shop/git/commits"]) {
      const { fetchFn } = fakeFetch({ ...objects, [write]: forbidden });
      expect(await commit(fetchFn).catch((thrown: unknown) => thrown)).toBeInstanceOf(
        SyncWriteRefused,
      );
    }
    // A failed read isn't GitHub refusing a write: it's retried the next day, not parked.
    const { fetchFn, asked } = fakeFetch({
      ...objects,
      "GET /repos/acme/shop/git/ref/heads/lgtmoose/learnings-sync": forbidden,
    });
    const error = await commit(fetchFn).catch((thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(GitHubError);
    expect(error).not.toBeInstanceOf(SyncWriteRefused);
    expect(asked.map((request) => request.key)).not.toContain("POST /repos/acme/shop/git/refs");
  });

  it("reads an empty repository as having no default branch", async () => {
    const { fetchFn } = fakeFetch({
      "GET /repos/acme/empty": { body: { default_branch: "main" } },
    });
    const github = installationLearningsSync(client(fetchFn), () => {});
    expect(await github.defaultBranch("acme/empty")).toBeUndefined();
  });

  it("reads a merged PR and the open sync PR from the repository's own branch", async () => {
    const { fetchFn } = fakeFetch({
      "GET /repos/acme/shop/pulls/7": {
        body: {
          state: "closed",
          merged: true,
          merge_commit_sha: "m1",
          merged_by: { login: "maya" },
          head: { sha: "h1" },
          base: { ref: "main" },
        },
      },
      "GET /repos/acme/shop/pulls?state=open&head=acme%3Algtmoose%2Flearnings-sync&per_page=100": {
        body: [
          { number: 9, base: { ref: "main" } },
          { number: 12, base: { ref: "release" } },
        ],
      },
    });
    const github = installationLearningsSync(client(fetchFn), () => {});
    expect(await github.pull("acme/shop", 7)).toEqual({
      state: "closed",
      merged: true,
      mergeCommitSha: "m1",
      mergedBy: "maya",
      headSha: "h1",
      baseRef: "main",
    });
    // Every open PR from the branch, with the branch each one targets.
    expect(await github.openPulls("acme/shop", "lgtmoose/learnings-sync")).toEqual([
      { number: 9, baseRef: "main" },
      { number: 12, baseRef: "release" },
    ]);
  });

  it("tells whether the recorded push is in a head's history", async () => {
    const compare = "GET /repos/acme/shop/compare";
    const { fetchFn } = fakeFetch({
      [`${compare}/c2...c2`]: { body: { status: "identical" } },
      [`${compare}/c2...edit`]: { body: { status: "ahead" } },
      [`${compare}/c2...c1`]: { body: { status: "behind" } },
      [`${compare}/c2...other`]: { body: { status: "diverged" } },
      [`${compare}/c2...broken`]: { status: 502, body: { message: "Bad gateway" } },
    });
    const github = installationLearningsSync(client(fetchFn), () => {});
    expect(await github.isAncestor("acme/shop", "c2", "c2")).toBe(true);
    expect(await github.isAncestor("acme/shop", "c2", "edit")).toBe(true);
    expect(await github.isAncestor("acme/shop", "c2", "c1")).toBe(false);
    expect(await github.isAncestor("acme/shop", "c2", "other")).toBe(false);
    // Unknown to GitHub (404): not in the history.
    expect(await github.isAncestor("acme/shop", "c2", "gone")).toBe(false);
    await expect(github.isAncestor("acme/shop", "c2", "broken")).rejects.toThrow();
  });

  it("tells a failed permission read from no access", async () => {
    const path = "/repos/acme/shop/collaborators";
    const { fetchFn } = fakeFetch({
      [`GET ${path}/maya/permission`]: { body: { permission: "write", role_name: "maintain" } },
      [`GET ${path}/down/permission`]: { status: 502, body: { message: "Bad gateway" } },
    });
    const github = installationLearningsSync(client(fetchFn), () => {});
    expect(await github.permissions("acme/shop", "maya")).toBe("maintain");
    expect(await github.permissions("acme/shop", "ghost")).toBe("none");
    await expect(github.permissions("acme/shop", "down")).rejects.toThrow("HTTP 502");
  });
});

const { privateKey: appKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const APP = { appId: 1, privateKey: appKey.export({ type: "pkcs1", format: "pem" }).toString() };

describe("githubLearningsSync", () => {
  it("marks a suspended installation", async () => {
    const { fetchFn } = fakeFetch({
      "GET /app/installations?per_page=100&page=1": {
        body: [
          {
            id: 1,
            account: { login: "acme" },
            permissions: { contents: "write", pull_requests: "write" },
            suspended_at: null,
          },
          {
            id: 2,
            account: { login: "beta" },
            permissions: { contents: "read" },
            suspended_at: "2026-11-01T00:00:00Z",
          },
        ],
      },
    });
    const github = githubLearningsSync(APP, { timeoutMs: 1000, log: () => {}, fetch: fetchFn });
    expect(await github.installations()).toEqual([
      { id: 1, account: "acme", canWrite: true, suspended: false },
      { id: 2, account: "beta", canWrite: false, suspended: true },
    ]);
  });

  it("reads the App's slug once with the App JWT", async () => {
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const { fetchFn, asked } = fakeFetch({ "GET /app": { body: { slug: "lgtmoose-acme" } } });
    const github = githubLearningsSync(
      { appId: 1, privateKey: privateKey.export({ type: "pkcs1", format: "pem" }).toString() },
      { timeoutMs: 1000, log: () => {}, fetch: fetchFn },
    );
    expect(await github.slug?.()).toBe("lgtmoose-acme");
    expect(await github.slug?.()).toBe("lgtmoose-acme");
    expect(asked.map((request) => request.key)).toEqual(["GET /app"]);
  });
});
