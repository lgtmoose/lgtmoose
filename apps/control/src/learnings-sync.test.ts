import {
  LEARNINGS_FILE_PATH,
  memoryLearningStore,
  type NewLearning,
  type Permission,
} from "@lgtmoose/learnings";
import { GitHubError } from "@lgtmoose/poster";
import { describe, expect, it } from "vitest";
import {
  SYNC_BRANCH,
  syncLearnings,
  type LearningSyncRecord,
  type LearningSyncStore,
  type LearningsSyncDeps,
  type LearningsSyncRepos,
  type SyncPull,
} from "./learnings-sync.js";

const ENABLED = "learnings:\n  sync:\n    enabled: true\n";

/** One repository on a fake GitHub: files by commit, a default branch, the sync PR. */
interface FakeRepo {
  files: Map<string, Map<string, string>>;
  tip: string;
  pulls: Map<number, SyncPull>;
  commits: { branch: string; content: string }[];
  refuseWrites?: boolean;
}

function fakeRepo(config: string | undefined): FakeRepo {
  const files = new Map<string, string>();
  if (config !== undefined) files.set(".lgtmoose.yaml", config);
  return { files: new Map([["main-1", files]]), tip: "main-1", pulls: new Map(), commits: [] };
}

function fakeGitHub(
  repos: Record<string, FakeRepo>,
  options: { canWrite?: boolean; permissions?: Record<string, Permission> } = {},
): LearningsSyncDeps["github"] {
  let nextCommit = 1;
  let nextPull = 100;
  const repo = (name: string) => {
    const found = repos[name];
    if (found === undefined) throw new Error(`no repo ${name}`);
    return found;
  };
  const github: LearningsSyncRepos = {
    repositories: async () => Object.keys(repos),
    async defaultBranch(name) {
      const { tip } = repo(name);
      return { name: "main", sha: tip, treeSha: `tree-${tip}` };
    },
    async fileAt(name, path, ref) {
      return repo(name).files.get(ref)?.get(path);
    },
    async pull(name, number) {
      const pull = repo(name).pulls.get(number);
      if (pull === undefined) throw new Error("no such PR");
      return pull;
    },
    async openPull(name) {
      for (const [number, pull] of repo(name).pulls) if (pull.state === "open") return number;
      return undefined;
    },
    async commit(name, branch, base, file) {
      const target = repo(name);
      if (target.refuseWrites === true) {
        throw new GitHubError(403, "Resource not accessible by integration", "POST", "/git/trees");
      }
      const sha = `sync-${nextCommit++}`;
      const files = new Map(target.files.get(base.sha));
      files.set(file.path, file.content);
      target.files.set(sha, files);
      target.commits.push({ branch, content: file.content });
      return sha;
    },
    async createPull(name) {
      const number = nextPull++;
      repo(name).pulls.set(number, {
        state: "open",
        merged: false,
        mergeCommitSha: undefined,
        mergedBy: undefined,
      });
      return number;
    },
    permissions: async (_repo, login) => options.permissions?.[login] ?? "none",
    orgRoles: async () => "none",
  };
  return {
    installations: async () => [{ id: 1, account: "acme", canWrite: options.canWrite ?? true }],
    forInstallation: async () => github,
  };
}

function memorySyncStore(): LearningSyncStore & {
  rows: (LearningSyncRecord & { settled: boolean })[];
} {
  const rows: (LearningSyncRecord & { settled: boolean })[] = [];
  return {
    rows,
    async latest(repo) {
      return rows.filter((row) => row.repo === repo && !row.settled).at(-1);
    },
    async record(input) {
      for (const row of rows) if (row.repo === input.repo) row.settled = true;
      rows.push({ ...input, id: `sync-row-${rows.length + 1}`, settled: false });
    },
    async settle(id) {
      for (const row of rows) if (row.id === id) row.settled = true;
    },
  };
}

function learning(overrides: Partial<NewLearning> = {}): NewLearning {
  return {
    org: "acme",
    repo: "acme/shop",
    pathGlob: undefined,
    kind: "convention",
    category: undefined,
    text: "Amounts are in cents.",
    status: "active",
    sourceRepo: "acme/shop",
    sourcePr: 3,
    sourceCommentId: undefined,
    author: "dana",
    authorPermission: "write",
    ...overrides,
  };
}

function setup(
  repos: Record<string, FakeRepo>,
  options: { canWrite?: boolean; permissions?: Record<string, Permission> } = {},
) {
  const store = memorySyncStore();
  const learnings = memoryLearningStore();
  const logs: string[] = [];
  const deps: LearningsSyncDeps = {
    github: fakeGitHub(repos, options),
    store,
    learnings,
    allowedOrgs: ["acme"],
    shadow: false,
    log: (message) => logs.push(message),
  };
  return { deps, store, learnings, logs };
}

/** Merges the sync PR: the branch's file, as edited, lands on main at a new commit. */
function merge(repo: FakeRepo, number: number, file: string, mergedBy = "maya") {
  const sha = `merge-${number}`;
  const files = new Map(repo.files.get(repo.tip));
  files.set(LEARNINGS_FILE_PATH, file);
  repo.files.set(sha, files);
  repo.tip = sha;
  repo.pulls.set(number, { state: "closed", merged: true, mergeCommitSha: sha, mergedBy });
}

describe("syncLearnings", () => {
  it("does nothing in a repository that hasn't turned it on", async () => {
    const off = fakeRepo("learnings:\n  sync:\n    enabled: false\n");
    const none = fakeRepo(undefined);
    const { deps, learnings } = setup({ "acme/off": off, "acme/none": none });
    await learnings.insert(learning({ repo: "acme/off" }), []);
    const counts = await syncLearnings(deps);
    expect(counts).toMatchObject({ reposChecked: 2, disabled: 2, pullsUpdated: 0, errors: 0 });
    expect(off.commits).toEqual([]);
    expect(none.commits).toEqual([]);
  });

  it("writes nothing in shadow mode", async () => {
    const shop = fakeRepo(ENABLED);
    const { deps, learnings } = setup({ "acme/shop": shop });
    await learnings.insert(learning(), []);
    expect(await syncLearnings({ ...deps, shadow: true })).toMatchObject({
      reposChecked: 0,
      pullsUpdated: 0,
    });
    expect(shop.commits).toEqual([]);
  });

  it("opens a PR with the repository's learnings and records only its own IDs", async () => {
    const shop = fakeRepo(ENABLED);
    const { deps, store, learnings } = setup({ "acme/shop": shop });
    const own = (await learnings.insert(learning({ text: "Use cents." }), [])).learning;
    const org = (await learnings.insert(learning({ repo: undefined, text: "Short commits." }), []))
      .learning;
    await learnings.insert(learning({ repo: "acme/other", text: "Not this repo." }), []);
    await learnings.insert(learning({ status: "pending", text: "Not yet." }), []);

    const counts = await syncLearnings(deps);
    expect(counts).toMatchObject({ pullsUpdated: 1, errors: 0 });
    expect(shop.commits).toHaveLength(1);
    const file = shop.commits[0]?.content ?? "";
    expect(shop.commits[0]?.branch).toBe(SYNC_BRANCH);
    expect(file).toContain(`<!-- learning:${own.id} --> Use cents.`);
    expect(file).toContain(`<!-- learning:${org.id} --> Short commits.`);
    expect(file).not.toContain("Not this repo.");
    expect(file).not.toContain("Not yet.");
    expect(store.rows).toMatchObject([{ repo: "acme/shop", prNumber: 100, learningIds: [own.id] }]);
  });

  it("pushes nothing when the file hasn't changed", async () => {
    const shop = fakeRepo(ENABLED);
    const { deps, learnings } = setup({ "acme/shop": shop });
    await learnings.insert(learning(), []);
    await syncLearnings(deps);
    // The PR is open with the same file.
    expect(await syncLearnings(deps)).toMatchObject({ unchanged: 1, pullsUpdated: 0 });
    expect(shop.commits).toHaveLength(1);

    // Merged as it was: the default branch has the same file.
    merge(shop, 100, shop.commits[0]?.content ?? "");
    expect(await syncLearnings(deps)).toMatchObject({ unchanged: 1, pullsUpdated: 0 });
    expect(shop.commits).toHaveLength(1);

    // A new learning changes the file: a new PR.
    await learnings.insert(learning({ text: "A new one." }), []);
    expect(await syncLearnings(deps)).toMatchObject({ pullsUpdated: 1 });
    expect(shop.commits).toHaveLength(2);
    expect(shop.pulls.size).toBe(2);
  });

  it("skips, logs and counts a repository the App can't write to, and goes on", async () => {
    const shop = fakeRepo(ENABLED);
    const { deps, learnings, logs } = setup({ "acme/shop": shop }, { canWrite: false });
    await learnings.insert(learning(), []);
    expect(await syncLearnings(deps)).toMatchObject({ skippedPermission: 1, errors: 0 });
    expect(shop.commits).toEqual([]);
    expect(logs.some((line) => line.includes("Contents and Pull requests write"))).toBe(true);

    // GitHub refusing the write (a ruleset, a permission taken away) counts the same way.
    const refused = { ...fakeRepo(ENABLED), refuseWrites: true };
    const other = fakeRepo(ENABLED);
    const second = setup({ "acme/refused": refused, "acme/other": other });
    await second.learnings.insert(learning({ repo: "acme/refused" }), []);
    await second.learnings.insert(learning({ repo: "acme/other" }), []);
    expect(await syncLearnings(second.deps)).toMatchObject({
      skippedPermission: 1,
      pullsUpdated: 1,
      errors: 0,
    });
    expect(other.commits).toHaveLength(1);
  });

  it("retires the recorded learnings a merged PR removed, and keeps newer ones", async () => {
    const shop = fakeRepo(ENABLED);
    const { deps, learnings } = setup({ "acme/shop": shop }, { permissions: { maya: "write" } });
    const kept = (await learnings.insert(learning({ text: "Keep me." }), [])).learning;
    const removed = (await learnings.insert(learning({ text: "Remove me." }), [])).learning;
    const org = (await learnings.insert(learning({ repo: undefined, text: "Org rule." }), []))
      .learning;
    const elsewhere = (await learnings.insert(learning({ repo: "acme/other" }), [])).learning;
    await syncLearnings(deps);
    const file = shop.commits[0]?.content ?? "";

    // Added after the sync: in neither the record nor the file.
    const newer = (await learnings.insert(learning({ text: "Made later." }), [])).learning;
    // The PR deletes one learning's line and the org-wide one's, and adds a marker of its own.
    const edited = file
      .split("\n")
      .filter((line) => !line.includes(removed.id) && !line.includes(org.id))
      .concat(`<!-- learning:${elsewhere.id} -->`)
      .join("\n");
    merge(shop, 100, edited);

    const counts = await syncLearnings(deps);
    expect(counts.learningsRetired).toBe(1);
    expect((await learnings.get(removed.id))?.status).toBe("retired");
    expect(await learnings.events(removed.id)).toMatchObject([
      { type: "retired", actor: "maya", actorPermission: "write" },
    ]);
    for (const id of [kept.id, org.id, elsewhere.id, newer.id]) {
      expect((await learnings.get(id))?.status).toBe("active");
    }
    // The next PR no longer lists it.
    expect(shop.commits.at(-1)?.content).not.toContain(removed.id);
    expect(shop.commits.at(-1)?.content).toContain(newer.id);
  });

  it("retires nothing when the merger lacks write access or the PR was closed", async () => {
    const shop = fakeRepo(ENABLED);
    const { deps, learnings, store } = setup(
      { "acme/shop": shop },
      { permissions: { reader: "read" } },
    );
    const one = (await learnings.insert(learning({ text: "One." }), [])).learning;
    await syncLearnings(deps);
    merge(shop, 100, "# emptied\n", "reader");
    expect(await syncLearnings(deps)).toMatchObject({ learningsRetired: 0 });
    expect((await learnings.get(one.id))?.status).toBe("active");

    // A PR closed without merging is settled, and a new one is opened.
    shop.pulls.set(101, {
      state: "closed",
      merged: false,
      mergeCommitSha: undefined,
      mergedBy: undefined,
    });
    expect(store.rows.at(-1)).toMatchObject({ prNumber: 101, settled: false });
    expect(await syncLearnings(deps)).toMatchObject({ learningsRetired: 0, pullsUpdated: 1 });
    expect(store.rows.filter((row) => !row.settled)).toMatchObject([{ prNumber: 102 }]);
    expect((await learnings.get(one.id))?.status).toBe("active");
  });
});
