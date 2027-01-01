import { describe, expect, it } from "vitest";
import { githubPullReader, type GitHubGet } from "./github-reader.js";
import { requiredChecksBranch } from "./pull.js";

const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);

function fakeGet(routes: Record<string, unknown>): { get: GitHubGet; calls: string[] } {
  const calls: string[] = [];
  const get: GitHubGet = async (path) => {
    calls.push(path);
    if (!(path in routes)) throw new Error(`HTTP 404 ${path}`);
    return routes[path];
  };
  return { get, calls };
}

const target = { owner: "acme", repo: "shop", number: 7 };

describe("githubPullReader", () => {
  it("reads the PR", async () => {
    const { get } = fakeGet({
      "/repos/acme/shop/pulls/7": {
        title: "Fix",
        body: null,
        state: "open",
        user: { login: "dev" },
        head: { sha: SHA_A, ref: "feature" },
        base: { sha: SHA_B, ref: "main" },
      },
    });
    expect(await githubPullReader(get).pull(target)).toEqual({
      title: "Fix",
      body: "",
      author: "dev",
      authorType: "human",
      headSha: SHA_A,
      headRef: "feature",
      baseSha: SHA_B,
      baseRef: "main",
      state: "open",
      // GitHub left it out: never approved (NIC-2113).
      draft: true,
    });
  });

  it("reads the merge base of a base commit and a head (NIC-2363)", async () => {
    const path = `/repos/acme/shop/compare/${SHA_B}...${SHA_A}?per_page=1`;
    const sha = "c".repeat(40);
    const reader = githubPullReader(fakeGet({ [path]: { merge_base_commit: { sha } } }).get);
    expect(await reader.mergeBase?.(target, SHA_B, SHA_A)).toBe(sha);
    await expect(reader.mergeBase?.(target, SHA_A, SHA_B)).rejects.toThrow("404");
    await expect(reader.mergeBase?.(target, "main", SHA_A)).rejects.toThrow();
  });

  it("reads the author's user ID, whether they're a bot, and whether the PR is from a fork (NIC-1230)", async () => {
    const pull = (user: object, head: object, baseRepo: object) =>
      githubPullReader(
        fakeGet({
          "/repos/acme/shop/pulls/7": {
            title: "Fix",
            body: "",
            state: "open",
            user,
            head: { sha: SHA_A, ref: "feature", ...head },
            base: { sha: SHA_B, ref: "main", repo: baseRepo },
          },
        }).get,
      ).pull(target);
    const base = { private: true, full_name: "acme/shop" };
    expect(
      await pull(
        { login: "dev", id: 42, type: "User" },
        { repo: { full_name: "Acme/Shop" } },
        base,
      ),
    ).toMatchObject({
      authorId: 42,
      authorType: "human",
      authorAccountType: "User",
      fromFork: false,
    });
    // GitHub gave no type: `authorType` is a guess, and nothing says so but this (NIC-1987).
    const untyped = await pull({ login: "dev", id: 42 }, { repo: { full_name: "dev/shop" } }, base);
    expect(untyped).toMatchObject({ authorType: "human", fromFork: true });
    expect(untyped).not.toHaveProperty("authorAccountType");
    // A deleted fork counts as a fork.
    expect(await pull({ login: "dev", id: 42 }, { repo: null }, base)).toMatchObject({
      fromFork: true,
    });
    expect(
      await pull(
        { login: "renovate[bot]", id: 9, type: "Bot" },
        { repo: { full_name: "acme/shop" } },
        base,
      ),
    ).toMatchObject({ authorType: "bot" });
    // Without the base repository's name, whether it's a fork is unknown.
    expect(
      (
        await pull(
          { login: "dev", id: 42 },
          { repo: { full_name: "acme/shop" } },
          { private: true },
        )
      ).fromFork,
    ).toBeUndefined();
  });

  it("reads the base of the PR's stack, and anything unexpected as no stack (NIC-2367)", async () => {
    const read = (fields: object) =>
      githubPullReader(
        fakeGet({
          "/repos/acme/shop/pulls/7": {
            title: "Fix",
            body: "",
            state: "open",
            user: { login: "dev" },
            head: { sha: SHA_A, ref: "feature" },
            base: { sha: SHA_B, ref: "parent" },
            ...fields,
          },
        }).get,
      ).pull(target);
    const stacked = await read({
      stack: { id: 1, number: 3, size: 2, position: 2, base: { ref: "main", sha: SHA_B } },
    });
    expect(stacked).toMatchObject({ baseRef: "parent", stackBaseRef: "main" });
    expect(requiredChecksBranch(stacked)).toBe("main");
    for (const fields of [
      {},
      { stack: null },
      { stack: "main" },
      { stack: [] },
      { stack: {} },
      { stack: { base: null } },
      { stack: { base: "main" } },
      { stack: { base: { ref: null } } },
      { stack: { base: { ref: 7 } } },
      { stack: { base: { ref: "" } } },
      { stack: { base: { ref: " " } } },
    ]) {
      const pr = await read(fields);
      expect(pr, JSON.stringify(fields)).not.toHaveProperty("stackBaseRef");
      expect(requiredChecksBranch(pr)).toBe("parent");
    }
  });

  it("reads the PR's labels as GitHub has them now", async () => {
    const { get } = fakeGet({
      "/repos/acme/shop/pulls/7": {
        title: "Fix",
        body: "",
        state: "open",
        user: { login: "dev" },
        head: { sha: SHA_A, ref: "feature" },
        base: { sha: SHA_B, ref: "main" },
        labels: [{ name: "bug" }, { name: "lgtmoose:review" }],
      },
    });
    expect((await githubPullReader(get).pull(target)).labels).toEqual(["bug", "lgtmoose:review"]);
  });

  it("reads how many lines the PR changes, when GitHub says (NIC-1643)", async () => {
    const pr = {
      title: "Fix",
      body: "",
      state: "open",
      user: { login: "dev" },
      head: { sha: SHA_A, ref: "feature" },
      base: { sha: SHA_B, ref: "main" },
    };
    const read = async (fields: object) =>
      (
        await githubPullReader(
          fakeGet({ "/repos/acme/shop/pulls/7": { ...pr, ...fields } }).get,
        ).pull(target)
      ).changedLines;
    expect(await read({ additions: 300, deletions: 120 })).toBe(420);
    expect(await read({ additions: 300 })).toBeUndefined();
    expect(await read({})).toBeUndefined();
  });

  it("reads a file at a commit, and nothing when there's none", async () => {
    const calls: string[] = [];
    const get: GitHubGet = async (path) => {
      calls.push(path);
      if (path.includes("missing")) throw Object.assign(new Error("Not Found"), { status: 404 });
      if (path.includes("dir")) return [{ name: "a" }];
      return {
        type: "file",
        encoding: "base64",
        content: Buffer.from("review:\n  trigger: label\n").toString("base64"),
      };
    };
    const reader = githubPullReader(get);
    expect(await reader.fileAt?.(target, SHA_B, ".lgtmoose.yaml")).toBe(
      "review:\n  trigger: label\n",
    );
    expect(calls).toEqual([`/repos/acme/shop/contents/.lgtmoose.yaml?ref=${SHA_B}`]);
    expect(await reader.fileAt?.(target, SHA_B, "missing.yaml")).toBeUndefined();
    expect(await reader.fileAt?.(target, SHA_B, "dir")).toBeUndefined();
    await expect(reader.fileAt?.(target, "main", ".lgtmoose.yaml")).rejects.toThrow(/SHA/);
    // Any other failure is the run's to retry, not a missing config.
    const failing = githubPullReader(async () => {
      throw Object.assign(new Error("Server Error"), { status: 500 });
    });
    await expect(failing.fileAt?.(target, SHA_B, ".lgtmoose.yaml")).rejects.toThrow("Server");
  });

  it("keeps the author's relationship to the repository", async () => {
    const { get } = fakeGet({
      "/repos/acme/shop/pulls/7": {
        title: "Fix",
        body: "",
        state: "open",
        user: { login: "dev" },
        author_association: "CONTRIBUTOR",
        head: { sha: SHA_A, ref: "feature" },
        base: { sha: SHA_B, ref: "main" },
      },
    });
    const pull = await githubPullReader(get).pull(target);
    expect(pull).toMatchObject({ author: "dev", association: "CONTRIBUTOR" });
    // No repository in the payload: visibility unknown.
    expect(pull.repoPrivate).toBeUndefined();
  });

  it("keeps whether the repository is private and reads repo size and changed files when provided", async () => {
    const { get } = fakeGet({
      "/repos/acme/shop/pulls/7": {
        title: "Fix",
        body: "",
        state: "open",
        user: { login: "dev" },
        changed_files: 42,
        head: { sha: SHA_A, ref: "feature" },
        base: { sha: SHA_B, ref: "main", repo: { private: true, size: 12_345 } },
      },
    });
    const pull = await githubPullReader(get).pull(target);
    expect(pull.repoPrivate).toBe(true);
    expect(pull.changedFiles).toBe(42);
    expect(pull.repoSizeKb).toBe(12_345);
  });

  it("encodes the owner and repo in the path", async () => {
    const { get, calls } = fakeGet({});
    await githubPullReader(get)
      .pull({ owner: "a/b", repo: "c?d", number: 1 })
      .catch(() => undefined);
    expect(calls).toEqual(["/repos/a%2Fb/c%3Fd/pulls/1"]);
  });

  it("reads both kinds of comments, skipping empty and malformed ones", async () => {
    const { get } = fakeGet({
      "/repos/acme/shop/issues/7/comments?per_page=100&page=1": [
        { body: "Looks good", user: { login: "a" } },
        { body: "", user: { login: "b" } },
        { nonsense: true },
      ],
      "/repos/acme/shop/pulls/7/comments?per_page=100&page=1": [
        {
          body: "Off by one",
          user: null,
          path: "src/a.ts",
          line: 3,
          start_line: null,
          side: "RIGHT",
        },
        { body: "Outdated", user: { login: "c" }, path: "src/a.ts", line: null },
      ],
    });
    expect(await githubPullReader(get).comments(target, 50)).toEqual([
      { author: "a", body: "Looks good", authorType: "human" },
      {
        author: "ghost",
        body: "Off by one",
        path: "src/a.ts",
        line: 3,
        side: "RIGHT",
        authorType: "human",
      },
      { author: "c", body: "Outdated", path: "src/a.ts", authorType: "human" },
    ]);
  });

  it("keeps who wrote a general comment, for the prompt-injection detector", async () => {
    const { get } = fakeGet({
      "/repos/acme/shop/issues/7/comments?per_page=100&page=1": [
        {
          body: "Thanks!",
          user: { login: "lgtmoose[bot]", type: "Bot" },
          author_association: "NONE",
          performed_via_github_app: { id: 7 },
          html_url: "https://github.com/acme/shop/pull/7#issuecomment-1",
        },
        { body: "Nice", user: { login: "dev" }, author_association: "MEMBER" },
      ],
      "/repos/acme/shop/pulls/7/comments?per_page=100&page=1": [],
    });
    expect(await githubPullReader(get).comments(target, 50)).toEqual([
      {
        author: "lgtmoose[bot]",
        body: "Thanks!",
        authorType: "bot",
        association: "NONE",
        viaAppId: 7,
        url: "https://github.com/acme/shop/pull/7#issuecomment-1",
      },
      { author: "dev", body: "Nice", authorType: "human", association: "MEMBER" },
    ]);
  });

  it("keeps who wrote a diff comment, its thread and its link", async () => {
    const { get } = fakeGet({
      "/repos/acme/shop/issues/7/comments?per_page=100&page=1": [],
      "/repos/acme/shop/pulls/7/comments?per_page=100&page=1": [
        {
          id: 5,
          body: "_🔴 Critical_",
          user: { login: "coderabbitai[bot]", type: "Bot" },
          path: "src/a.ts",
          line: 4,
          author_association: "NONE",
          performed_via_github_app: { id: 347564 },
          html_url: "https://github.com/acme/shop/pull/7#discussion_r5",
        },
        {
          id: 6,
          body: "Agreed",
          user: { login: "alice", type: "User" },
          path: "src/a.ts",
          line: 4,
          author_association: "MEMBER",
          in_reply_to_id: 5,
          performed_via_github_app: null,
        },
      ],
    });
    expect(await githubPullReader(get).comments(target, 50)).toEqual([
      {
        id: 5,
        author: "coderabbitai[bot]",
        body: "_🔴 Critical_",
        path: "src/a.ts",
        line: 4,
        authorType: "bot",
        association: "NONE",
        viaAppId: 347564,
        url: "https://github.com/acme/shop/pull/7#discussion_r5",
      },
      {
        id: 6,
        author: "alice",
        body: "Agreed",
        path: "src/a.ts",
        line: 4,
        authorType: "human",
        association: "MEMBER",
        inReplyTo: 5,
      },
    ]);
  });

  it("pages until a short page and stops at the limit", async () => {
    const page = (n: number) =>
      Array.from({ length: n }, (_, i) => ({ body: `c${i}`, user: { login: "u" } }));
    const { get, calls } = fakeGet({
      "/repos/acme/shop/issues/7/comments?per_page=100&page=1": page(100),
      "/repos/acme/shop/issues/7/comments?per_page=100&page=2": page(100),
      "/repos/acme/shop/pulls/7/comments?per_page=100&page=1": [],
    });
    expect(await githubPullReader(get).comments(target, 150)).toHaveLength(150);
    expect(calls.filter((path) => path.includes("issues"))).toHaveLength(2);
  });

  it("reads one review's state and commit, and refuses an ID that isn't one", async () => {
    const { get } = fakeGet({
      "/repos/acme/shop/pulls/7/reviews/55": { state: "DISMISSED", commit_id: SHA_A },
    });
    const reader = githubPullReader(get);
    expect(await reader.review?.(target, 55)).toEqual({ state: "DISMISSED", commitId: SHA_A });
    await expect(reader.review?.(target, -1)).rejects.toThrow("Not a review ID");
  });

  describe("CI (NIC-1078)", () => {
    const withStatus = (status: number) => Object.assign(new Error(`HTTP ${status}`), { status });

    it("reads the head's latest check runs and commit statuses", async () => {
      const { get, calls } = fakeGet({
        [`/repos/acme/shop/commits/${SHA_A}/check-runs?filter=latest&per_page=100&page=1`]: {
          check_runs: [
            { name: "build", status: "completed", conclusion: "success" },
            { name: "test", status: "in_progress", conclusion: null },
          ],
        },
        [`/repos/acme/shop/commits/${SHA_A}/status?per_page=100`]: {
          state: "pending",
          statuses: [{ context: "ci/legacy", state: "pending" }],
        },
      });
      expect(await githubPullReader(get).checksAt?.(target, SHA_A)).toEqual({
        runs: [
          { name: "build", status: "completed", conclusion: "success" },
          { name: "test", status: "in_progress", conclusion: undefined },
        ],
        statuses: [{ context: "ci/legacy", state: "pending" }],
      });
      expect(calls).toHaveLength(2);
      await expect(githubPullReader(get).checksAt?.(target, "main")).rejects.toThrow(/SHA/);
    });

    it("counts only check runs when the App can't read commit statuses yet", async () => {
      const reader = githubPullReader(async (path) => {
        if (path.includes("/status")) throw withStatus(403);
        return { check_runs: [] };
      });
      expect(await reader.checksAt?.(target, SHA_A)).toEqual({ runs: [], statuses: [] });
      const broken = githubPullReader(async (path) => {
        if (path.includes("/status")) throw withStatus(500);
        return { check_runs: [] };
      });
      await expect(broken.checksAt?.(target, SHA_A)).rejects.toThrow("500");
    });

    it("reads the required checks from rulesets and classic protection, without administration", async () => {
      const { get, calls } = fakeGet({
        "/repos/acme/shop/rules/branches/release/1.x?per_page=100": [
          { type: "pull_request", parameters: {} },
          {
            type: "required_status_checks",
            parameters: { required_status_checks: [{ context: "build" }, { context: "test" }] },
          },
        ],
        "/repos/acme/shop/branches/release/1.x": {
          protection: {
            required_status_checks: { contexts: ["test", "legacy"], checks: [{ context: "lint" }] },
          },
        },
      });
      expect(await githubPullReader(get).requiredChecks?.(target, "release/1.x")).toEqual([
        "build",
        "test",
        "legacy",
        "lint",
      ]);
      expect(calls).toHaveLength(2);
      // Neither found: nothing required.
      const none = githubPullReader(async () => {
        throw withStatus(404);
      });
      expect(await none.requiredChecks?.(target, "main")).toEqual([]);
    });
  });

  describe("CI evidence (NIC-1240)", () => {
    const token = `ghp_${"a".repeat(20)}`;
    const withStatus = (status: number) => Object.assign(new Error(`HTTP ${status}`), { status });

    it("reads a failing check's title, summary and annotations, not a passing check or the raw log", async () => {
      const { get, calls } = fakeGet({
        [`/repos/acme/shop/commits/${SHA_A}/check-runs?filter=latest&per_page=100&page=1`]: {
          check_runs: [
            {
              id: 11,
              name: "test",
              status: "completed",
              conclusion: "failure",
              output: {
                title: "test failed",
                summary: `leaked ${token}`,
                text: "raw log must stay out",
              },
            },
            {
              id: 12,
              name: "build",
              status: "completed",
              conclusion: "success",
              output: { title: "ok", summary: "fine" },
            },
            {
              id: 13,
              name: "LGTMoose",
              status: "completed",
              conclusion: "failure",
              output: { title: "ours" },
            },
          ],
        },
        [`/repos/acme/shop/commits/${SHA_A}/status?per_page=100`]: {
          statuses: [{ context: "ci/legacy", state: "failure", description: "exited 1" }],
        },
        "/repos/acme/shop/check-runs/11/annotations?per_page=100": [
          { path: "src/pay.ts", start_line: 4, message: "expected 3, got 4" },
        ],
      });
      const signals = await githubPullReader(get).ciEvidence?.(target, SHA_A, []);
      expect(signals).toEqual([
        {
          name: "test",
          kind: "check",
          state: "failure",
          title: "test failed",
          summary: "leaked [redacted token]",
          annotations: [{ path: "src/pay.ts", line: 4, message: "expected 3, got 4" }],
        },
        {
          name: "ci/legacy",
          kind: "status",
          state: "failure",
          summary: "exited 1",
          annotations: [],
        },
      ]);
      expect(JSON.stringify(signals)).not.toContain("raw log");
      expect(JSON.stringify(signals)).not.toContain(token);
      expect(calls.some((path) => path.includes("/check-runs/12/"))).toBe(false);
      expect(calls.some((path) => path.includes("/check-runs/13/"))).toBe(false);
    });

    it("includes a required check that has not passed, and keeps the check when annotations are unreadable", async () => {
      const get: GitHubGet = async (path) => {
        if (path.includes("/check-runs/21/annotations")) throw withStatus(403);
        if (path.includes("/check-runs?")) {
          return {
            check_runs: [
              { id: 21, name: "e2e", status: "in_progress", conclusion: null },
              { id: 22, name: "lint", status: "completed", conclusion: "success" },
            ],
          };
        }
        return { statuses: [] };
      };
      expect(await githubPullReader(get).ciEvidence?.(target, SHA_A, ["e2e", "lint"])).toEqual([
        { name: "e2e", kind: "check", state: "in_progress", annotations: [] },
      ]);
    });
  });

  it("reads PR commit author and committer GitHub accounts, returning [] on 404 (NIC-1553)", async () => {
    const { get } = fakeGet({
      "/repos/acme/shop/pulls/7/commits?per_page=100": [
        {
          author: { login: "alice", id: 11, type: "User" },
          committer: { login: "web-flow", id: 19864447, type: "User" },
        },
        {
          author: { login: "bob", id: 22, type: "User" },
          committer: null,
        },
      ],
    });
    expect(await githubPullReader(get).commitAuthors?.(target)).toEqual([
      { login: "alice", userId: 11, type: "User" },
      { login: "web-flow", userId: 19864447, type: "User" },
      { login: "bob", userId: 22, type: "User" },
    ]);
    const missing = githubPullReader(async () => {
      throw Object.assign(new Error("Not Found"), { status: 404 });
    });
    expect(await missing.commitAuthors?.(target)).toEqual([]);
  });
});
