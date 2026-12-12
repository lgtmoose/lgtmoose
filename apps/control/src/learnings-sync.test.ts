import {
  LEARNINGS_FILE_PATH,
  memoryLearningStore,
  renderLearningsFile,
  type NewLearning,
  type Permission,
} from "@lgtmoose/learnings";
import { GitHubError } from "@lgtmoose/poster";
import { describe, expect, it } from "vitest";
import {
  SYNC_BRANCH,
  SYNC_INTERVAL_MS,
  SyncFileUnreadable,
  SyncWriteRefused,
  pullBody,
  syncLearnings,
  type LearningSyncRecord,
  type LearningSyncStore,
  type LearningsSyncDeps,
  type LearningsSyncRepos,
  type SyncPull,
} from "./learnings-sync.js";

const ENABLED = "learnings:\n  sync:\n    enabled: true\n";
const DISABLED = "learnings:\n  sync:\n    enabled: false\n";

/** One repository on a fake GitHub: files by commit, a default branch, the sync PR. */
interface FakeRepo {
  files: Map<string, Map<string, string>>;
  /** Undefined: an empty repository. */
  tip: string | undefined;
  pulls: Map<number, SyncPull>;
  commits: { branch: string; content: string; fresh?: boolean }[];
  /** How GitHub refuses the branch update, if it does. */
  refuse?: "forbidden" | "ruleset" | "workflows";
  /** A 403 reading the branch, before any write, once. */
  refuseBranchRead?: boolean;
  /** GitHub refuses to open a PR, once. */
  refusePull?: boolean;
  /** GitHub refuses to read `.lgtmoose.yaml` with a 403, once. */
  refuseConfigRead?: boolean;
  archived?: boolean;
  /** Runs as a commit is made, before the branch moves. */
  onCommit?: () => void;
  /** Refs where the learnings file isn't a readable file (a directory, or over 1 MB). */
  unreadable?: Set<string>;
  /** Reads of the learnings file that fail with a 502 before one succeeds. */
  failingReads?: number;
  /** The default branch's name: `main` unless set. */
  defaultName?: string;
  /** The bodies of the PRs the sync opened. */
  bodies?: string[];
  /** The sync branch's tip, and each commit's parent. */
  branchHead?: string;
  parents: Map<string, string>;
}

function fakeRepo(config: string | undefined): FakeRepo {
  const files = new Map<string, string>();
  if (config !== undefined) files.set(".lgtmoose.yaml", config);
  return {
    files: new Map([["main-1", files]]),
    tip: "main-1",
    pulls: new Map(),
    commits: [],
    parents: new Map(),
  };
}

/** Sets the default branch's config, as a push to it would. */
function setConfig(repo: FakeRepo, config: string) {
  const sha = `config-${repo.files.size}`;
  const files = new Map(repo.files.get(repo.tip ?? ""));
  files.set(".lgtmoose.yaml", config);
  repo.files.set(sha, files);
  repo.tip = sha;
}

interface FakeInstallation {
  account: string;
  canWrite: boolean;
  /** GitHub refuses a suspended installation a token. */
  suspended?: boolean;
  repos: Record<string, FakeRepo>;
}

function fakeGitHub(
  installations: FakeInstallation[],
  permissions: Record<string, Permission | "unreadable">,
  calls: string[],
): LearningsSyncDeps["github"] {
  let nextCommit = 1;
  let nextPull = 100;
  const forRepos = (repos: Record<string, FakeRepo>): LearningsSyncRepos => {
    const repo = (name: string) => {
      calls.push(name);
      const found = repos[name];
      if (found === undefined) throw new Error(`no repo ${name}`);
      return found;
    };
    return {
      repositories: async () =>
        Object.entries(repos).map(([name, found]) => ({
          repo: name,
          archived: found.archived === true,
        })),
      async defaultBranch(name) {
        const { tip } = repo(name);
        const { defaultName = "main" } = repo(name);
        return tip === undefined
          ? undefined
          : { name: defaultName, sha: tip, treeSha: `tree-${tip}` };
      },
      async fileAt(name, path, ref) {
        const target = repo(name);
        if (path === ".lgtmoose.yaml" && target.refuseConfigRead === true) {
          target.refuseConfigRead = false;
          throw new GitHubError(403, "Resource not accessible by integration", "GET", "/x");
        }
        if (path === LEARNINGS_FILE_PATH) {
          if (target.unreadable?.has(ref) === true) {
            throw new SyncFileUnreadable(`${path} is a directory.`);
          }
          if ((target.failingReads ?? 0) > 0) {
            target.failingReads = (target.failingReads ?? 0) - 1;
            throw new GitHubError(502, "Bad gateway", "GET", "/contents");
          }
        }
        return target.files.get(ref)?.get(path);
      },
      async pull(name, number) {
        const pull = repo(name).pulls.get(number);
        if (pull === undefined) throw new Error("no such PR");
        return pull;
      },
      async isAncestor(name, ancestor, head) {
        const { parents } = repo(name);
        for (let at: string | undefined = head; at !== undefined; at = parents.get(at)) {
          if (at === ancestor) return true;
        }
        return false;
      },
      async openPulls(name) {
        // PRs from the sync branch, into whichever branch each targets: they share its head.
        return [...repo(name).pulls]
          .filter(([, pull]) => pull.state === "open")
          .map(([number, pull]) => ({ number, baseRef: pull.baseRef ?? "main" }));
      },
      async commit(name, branch, base, file, _message, { fresh }) {
        const target = repo(name);
        if (target.refuseBranchRead === true) {
          target.refuseBranchRead = false;
          throw new GitHubError(403, "Resource not accessible by integration", "GET", "/git/ref");
        }
        if (target.refuse === "forbidden") {
          // The real `commit` maps a refused write to `SyncWriteRefused` itself.
          throw new SyncWriteRefused("Resource not accessible by integration");
        }
        if (target.refuse === "ruleset") throw new SyncWriteRefused("Repository rule violations");
        if (target.refuse === "workflows") {
          throw new SyncWriteRefused("refusing to allow a GitHub App", { retryNextDay: true });
        }
        target.onCommit?.();
        const sha = `sync-${nextCommit++}`;
        const files = new Map(target.files.get(base.sha));
        files.set(file.path, file.content);
        target.files.set(sha, files);
        target.commits.push({ branch, content: file.content, fresh });
        target.parents.set(sha, base.sha);
        target.branchHead = sha;
        return sha;
      },
      async createPull(name, pull) {
        (repo(name).bodies ??= []).push(pull.body);
        if (repo(name).refusePull === true) {
          repo(name).refusePull = false;
          throw new GitHubError(403, "Resource not accessible by integration", "POST", "/pulls");
        }
        const number = nextPull++;
        repo(name).pulls.set(number, {
          state: "open",
          merged: false,
          mergeCommitSha: undefined,
          mergedBy: undefined,
          headSha: undefined,
          baseRef: pull.base,
        });
        return number;
      },
      async closePull(name, number) {
        repo(name).pulls.set(number, {
          state: "closed",
          merged: false,
          mergeCommitSha: undefined,
          mergedBy: undefined,
          headSha: undefined,
          baseRef: "main",
        });
      },
      async permissions(_repo, login) {
        const permission = permissions[login] ?? "none";
        if (permission === "unreadable") throw new GitHubError(502, "Bad gateway", "GET", "/x");
        return permission;
      },
      orgRoles: async () => "none",
    };
  };
  return {
    installations: async () =>
      installations.map((installation, index) => ({
        id: index + 1,
        account: installation.account,
        canWrite: installation.canWrite,
        ...(installation.suspended === true ? { suspended: true } : {}),
      })),
    forInstallation: async (id) => {
      if (installations[id - 1]?.suspended === true) {
        throw new GitHubError(403, "This installation has been suspended", "POST", "/token");
      }
      return forRepos(installations[id - 1]?.repos ?? {});
    },
  };
}

function memorySyncStore(now: () => Date): LearningSyncStore & {
  rows: (LearningSyncRecord & { settled: boolean })[];
} {
  const rows: (LearningSyncRecord & { settled: boolean })[] = [];
  const checks = new Map<string, { at: Date; enabled: boolean }>();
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
    async unsettledRepos() {
      return new Set(rows.filter((row) => !row.settled).map((row) => row.repo));
    },
    async checks() {
      return new Map(checks);
    },
    async markChecked(repo, enabled) {
      checks.set(repo, { at: now(), enabled });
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
  options: {
    canWrite?: boolean;
    permissions?: Record<string, Permission | "unreadable">;
    more?: FakeInstallation[];
  } = {},
) {
  let clock = new Date("2026-03-01T06:17:00Z").getTime();
  const now = () => new Date(clock);
  const store = memorySyncStore(now);
  const learnings = memoryLearningStore(now);
  const logs: string[] = [];
  const calls: string[] = [];
  const deps: LearningsSyncDeps = {
    github: fakeGitHub(
      [{ account: "acme", canWrite: options.canWrite ?? true, repos }, ...(options.more ?? [])],
      options.permissions ?? {},
      calls,
    ),
    store,
    learnings,
    allowedOrgs: ["acme", "beta"],
    shadow: false,
    now,
    log: (message) => logs.push(message),
  };
  return {
    deps,
    store,
    learnings,
    logs,
    calls,
    /** Moves the clock on: a day, or by default past the interval, so repositories are due. */
    later: (ms = SYNC_INTERVAL_MS + 86_400_000) => {
      clock += ms;
    },
    tick: (ms: number) => {
      clock += ms;
    },
  };
}

/**
 * Merges the sync PR: the branch's file, as edited, lands on main at a new commit. The PR's
 * head is the sync branch's tip, with the edit on top, unless `head` says otherwise.
 */
function merge(
  repo: FakeRepo,
  number: number,
  file: string,
  mergedBy = "maya",
  head: string | undefined = repo.branchHead,
) {
  let headSha = head;
  if (head !== undefined && head === repo.branchHead) {
    headSha = `edit-${number}`;
    repo.parents.set(headSha, head);
  }
  const sha = `merge-${number}`;
  const files = new Map(repo.files.get(repo.tip ?? ""));
  files.set(LEARNINGS_FILE_PATH, file);
  repo.files.set(sha, files);
  repo.tip = sha;
  repo.pulls.set(number, {
    state: "closed",
    merged: true,
    mergeCommitSha: sha,
    mergedBy,
    headSha,
    baseRef: "main",
  });
}

describe("syncLearnings", () => {
  it("does nothing in a repository that hasn't turned it on", async () => {
    const off = fakeRepo(DISABLED);
    const none = fakeRepo(undefined);
    const { deps, learnings } = setup({ "acme/off": off, "acme/none": none });
    await learnings.insert(learning({ repo: "acme/off" }), []);
    const counts = await syncLearnings(deps);
    expect(counts).toMatchObject({ reposChecked: 2, disabled: 2, pullsUpdated: 0, errors: 0 });
    expect(off.commits).toEqual([]);
    expect(none.commits).toEqual([]);
  });

  it("skips an empty repository quietly", async () => {
    const empty = { ...fakeRepo(undefined), tip: undefined };
    const { deps } = setup({ "acme/empty": empty });
    expect(await syncLearnings(deps)).toMatchObject({ reposChecked: 0, errors: 0 });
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
    // Org-wide learnings come from other repositories, which may be private.
    expect(file).not.toContain(org.id);
    expect(file).not.toContain("Short commits.");
    expect(file).toContain('<a href="https://github.com/acme/shop/pull/3">acme/shop#3</a>');
    expect(file).not.toContain("Not this repo.");
    expect(file).not.toContain("Not yet.");
    expect(store.rows).toMatchObject([{ repo: "acme/shop", prNumber: 100, learningIds: [own.id] }]);
  });

  it("never records an ID a marker can't hold", async () => {
    const shop = fakeRepo(ENABLED);
    const { deps, store, learnings } = setup({ "acme/shop": shop });
    const ok = (await learnings.insert(learning({ text: "Fine." }), [])).learning;
    const odd = (await learnings.insert(learning({ text: "Odd ID." }), [])).learning;
    // A store whose IDs a marker can't read back, such as upper case.
    const list = learnings.list.bind(learnings);
    deps.learnings = {
      ...learnings,
      list: async (filter) =>
        (await list(filter)).map((row) => (row.id === odd.id ? { ...row, id: "ODD-ID" } : row)),
    };
    await syncLearnings(deps);
    expect(store.rows[0]?.learningIds).toEqual([ok.id]);
  });

  it("pushes nothing when the file hasn't changed, and checks each repository monthly", async () => {
    const shop = fakeRepo(ENABLED);
    const { deps, learnings, later, tick, calls } = setup({ "acme/shop": shop });
    await learnings.insert(learning(), []);
    await syncLearnings(deps);

    // The next day: checked recently, so only the open PR's state is read.
    tick(86_400_000);
    calls.length = 0;
    expect(await syncLearnings(deps)).toMatchObject({ reposChecked: 0, pullsUpdated: 0 });
    expect(calls).toEqual(["acme/shop"]);

    // A month on, the PR is open with the same file.
    later();
    expect(await syncLearnings(deps)).toMatchObject({ unchanged: 1, pullsUpdated: 0 });
    expect(shop.commits).toHaveLength(1);

    // Merged as it was: the default branch has the same file.
    merge(shop, 100, shop.commits[0]?.content ?? "");
    later();
    expect(await syncLearnings(deps)).toMatchObject({ unchanged: 1, pullsUpdated: 0 });
    expect(shop.commits).toHaveLength(1);

    // A new learning changes the file: a new PR.
    await learnings.insert(learning({ text: "A new one." }), []);
    later();
    expect(await syncLearnings(deps)).toMatchObject({ pullsUpdated: 1 });
    expect(shop.commits).toHaveLength(2);
    expect(shop.pulls.size).toBe(2);
  });

  it("closes an open PR once the default branch already has the file", async () => {
    const shop = fakeRepo(ENABLED);
    const { deps, learnings, store, later } = setup({ "acme/shop": shop });
    await learnings.insert(learning({ text: "Kept." }), []);
    await syncLearnings(deps);
    const first = shop.commits[0]?.content ?? "";
    const second = (await learnings.insert(learning({ text: "Added." }), [])).learning;
    later();
    await syncLearnings(deps);
    expect(shop.commits).toHaveLength(2);

    // The new learning is retired another way, and someone commits the first file to main.
    await learnings.transition(second.id, ["active"], "retired", {
      type: "retired",
      actor: "maya",
      actorPermission: "write",
      githubCommentId: undefined,
    });
    const files = new Map(shop.files.get(shop.tip ?? ""));
    files.set(LEARNINGS_FILE_PATH, first);
    shop.files.set("main-2", files);
    shop.tip = "main-2";

    later();
    expect(await syncLearnings(deps)).toMatchObject({ unchanged: 1, pullsClosed: 1 });
    expect(shop.pulls.get(100)?.state).toBe("closed");
    expect(shop.commits).toHaveLength(2);
    expect(store.rows.every((row) => row.settled)).toBe(true);
  });

  it("skips an installation the App can't write to before reading its repositories", async () => {
    const shop = fakeRepo(ENABLED);
    const beta = fakeRepo(ENABLED);
    const { deps, learnings, logs, calls } = setup(
      { "acme/shop": shop },
      { canWrite: false, more: [{ account: "beta", canWrite: true, repos: { "beta/app": beta } }] },
    );
    await learnings.insert(learning(), []);
    await learnings.insert(learning({ org: "beta", repo: "beta/app" }), []);
    expect(await syncLearnings(deps)).toMatchObject({
      skippedPermission: 1,
      pullsUpdated: 1,
      errors: 0,
    });
    expect(shop.commits).toEqual([]);
    expect(calls).not.toContain("acme/shop");
    expect(beta.commits).toHaveLength(1);
    expect(logs.some((line) => line.includes("Contents and Pull requests write"))).toBe(true);
  });

  it("skips a repository whose write GitHub refuses, and goes on", async () => {
    const forbidden = { ...fakeRepo(ENABLED), refuse: "forbidden" as const };
    const ruleset = { ...fakeRepo(ENABLED), refuse: "ruleset" as const };
    const other = fakeRepo(ENABLED);
    const { deps, learnings, later } = setup({
      "acme/forbidden": forbidden,
      "acme/ruleset": ruleset,
      "acme/other": other,
    });
    for (const repo of ["acme/forbidden", "acme/ruleset", "acme/other"]) {
      await learnings.insert(learning({ repo }), []);
    }
    expect(await syncLearnings(deps)).toMatchObject({
      skippedPermission: 2,
      pullsUpdated: 1,
      errors: 0,
    });
    expect(other.commits).toHaveLength(1);
    // Refused repositories wait for next month, not tomorrow.
    later(86_400_000);
    expect(await syncLearnings(deps)).toMatchObject({ skippedPermission: 0, errors: 0 });
  });

  it("stops starting repositories when its time is up, and the next run goes on", async () => {
    const repos = { "acme/a": fakeRepo(ENABLED), "acme/b": fakeRepo(ENABLED) };
    const { deps, learnings, tick } = setup(repos);
    await learnings.insert(learning({ repo: "acme/a" }), []);
    await learnings.insert(learning({ repo: "acme/b" }), []);
    // Each repository takes a minute; the budget is one.
    const list = learnings.list.bind(learnings);
    deps.learnings = {
      ...learnings,
      list: async (filter) => {
        tick(60_000);
        return list(filter);
      },
    };
    expect(await syncLearnings({ ...deps, budgetMs: 60_000 })).toMatchObject({
      pullsUpdated: 1,
      deferred: 1,
    });
    tick(86_400_000);
    expect(await syncLearnings({ ...deps, budgetMs: 60_000 })).toMatchObject({
      pullsUpdated: 1,
      deferred: 0,
    });
    expect(repos["acme/a"].commits).toHaveLength(1);
    expect(repos["acme/b"].commits).toHaveLength(1);
  });

  it("retires the recorded learnings a merged PR removed, and keeps newer ones", async () => {
    const shop = fakeRepo(ENABLED);
    const { deps, learnings, tick } = setup(
      { "acme/shop": shop },
      { permissions: { maya: "write" } },
    );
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

    // Retired the next day, not a month later.
    tick(86_400_000);
    const counts = await syncLearnings(deps);
    expect(counts.learningsRetired).toBe(1);
    expect((await learnings.get(removed.id))?.status).toBe("retired");
    expect(await learnings.events(removed.id)).toMatchObject([
      { type: "retired", actor: "maya", actorPermission: "write" },
    ]);
    for (const id of [kept.id, org.id, elsewhere.id, newer.id]) {
      expect((await learnings.get(id))?.status).toBe("active");
    }
  });

  it("retires what a merged PR removed even after the sync is turned off or write is lost", async () => {
    for (const change of ["disable", "permission"] as const) {
      const shop = fakeRepo(ENABLED);
      const { deps, learnings, tick } = setup(
        { "acme/shop": shop },
        { permissions: { maya: "write" } },
      );
      const removed = (await learnings.insert(learning({ text: "Remove me." }), [])).learning;
      await syncLearnings(deps);
      merge(shop, 100, "# LGTMoose learnings\n");
      let next = deps;
      if (change === "disable") setConfig(shop, DISABLED);
      else {
        next = {
          ...deps,
          github: {
            installations: async () =>
              (await deps.github.installations()).map((i) => ({ ...i, canWrite: false })),
            forInstallation: (id: number) => deps.github.forInstallation(id),
          },
        };
      }
      tick(86_400_000);
      expect(await syncLearnings(next)).toMatchObject({ learningsRetired: 1 });
      expect((await learnings.get(removed.id))?.status).toBe("retired");
    }
  });

  it("retires nothing when the merger lacks write access or the PR was closed", async () => {
    const shop = fakeRepo(ENABLED);
    const { deps, learnings, store, later } = setup(
      { "acme/shop": shop },
      { permissions: { reader: "read" } },
    );
    const one = (await learnings.insert(learning({ text: "One." }), [])).learning;
    await syncLearnings(deps);
    merge(shop, 100, "# emptied\n", "reader");
    later();
    expect(await syncLearnings(deps)).toMatchObject({ learningsRetired: 0 });
    expect((await learnings.get(one.id))?.status).toBe("active");

    // A PR closed without merging is settled, and a new one is opened.
    shop.pulls.set(101, {
      state: "closed",
      merged: false,
      mergeCommitSha: undefined,
      mergedBy: undefined,
      headSha: undefined,
      baseRef: "main",
    });
    expect(store.rows.at(-1)).toMatchObject({ prNumber: 101, settled: false });
    later();
    expect(await syncLearnings(deps)).toMatchObject({ learningsRetired: 0, pullsUpdated: 1 });
    expect(store.rows.filter((row) => !row.settled)).toMatchObject([{ prNumber: 102 }]);
    expect((await learnings.get(one.id))?.status).toBe("active");
  });

  it("leaves a push unsettled when the merger's permission can't be read", async () => {
    const shop = fakeRepo(ENABLED);
    const permissions: Record<string, Permission | "unreadable"> = { maya: "unreadable" };
    const { deps, learnings, store, tick } = setup({ "acme/shop": shop }, { permissions });
    const removed = (await learnings.insert(learning({ text: "Remove me." }), [])).learning;
    await syncLearnings(deps);
    merge(shop, 100, "# LGTMoose learnings\n");

    tick(86_400_000);
    expect(await syncLearnings(deps)).toMatchObject({ learningsRetired: 0, errors: 1 });
    expect((await learnings.get(removed.id))?.status).toBe("active");
    expect(store.rows[0]).toMatchObject({ prNumber: 100, settled: false });
    // Nothing new is pushed over it meanwhile.
    expect(shop.commits).toHaveLength(1);

    // GitHub answers the next day: retired, and settled.
    permissions.maya = "write";
    tick(86_400_000);
    expect(await syncLearnings(deps)).toMatchObject({ learningsRetired: 1, errors: 0 });
    expect((await learnings.get(removed.id))?.status).toBe("retired");
    expect(store.rows[0]?.settled).toBe(true);
  });

  it("settles pending repositories before due ones, within the same budget", async () => {
    const shop = fakeRepo(ENABLED);
    const off = fakeRepo(DISABLED);
    const { deps, learnings, tick } = setup(
      { "acme/off": off, "acme/shop": shop },
      { permissions: { maya: "write" } },
    );
    const removed = (await learnings.insert(learning({ text: "Remove me." }), [])).learning;
    await syncLearnings(deps);
    merge(shop, 100, "# LGTMoose learnings\n");

    // Settling takes a minute; the budget is half that: the merge is acted on first, and the
    // due repository waits.
    const get = learnings.get.bind(learnings);
    deps.learnings = {
      ...learnings,
      get: async (id) => {
        tick(60_000);
        return get(id);
      },
    };
    tick(86_400_000);
    expect(await syncLearnings({ ...deps, budgetMs: 30_000 })).toMatchObject({
      learningsRetired: 1,
      deferred: 1,
      reposChecked: 0,
    });
    expect((await learnings.get(removed.id))?.status).toBe("retired");
  });

  it("counts the budget from the start of the run, settling included", async () => {
    const a = fakeRepo(ENABLED);
    const b = fakeRepo(ENABLED);
    const { deps, learnings, store, tick } = setup(
      { "acme/a": a, "acme/b": b },
      { permissions: { maya: "write" } },
    );
    const inA = (await learnings.insert(learning({ repo: "acme/a", text: "A." }), [])).learning;
    const inB = (await learnings.insert(learning({ repo: "acme/b", text: "B." }), [])).learning;
    await syncLearnings(deps);
    merge(a, 100, "# LGTMoose learnings\n");
    merge(b, 101, "# LGTMoose learnings\n");

    // Each settle takes two minutes; the budget is one: the first is settled, the second left
    // for the next run, and nothing is pushed over it.
    const get = learnings.get.bind(learnings);
    deps.learnings = {
      ...learnings,
      get: async (id) => {
        tick(120_000);
        return get(id);
      },
    };
    tick(86_400_000);
    expect(await syncLearnings({ ...deps, budgetMs: 60_000 })).toMatchObject({
      learningsRetired: 1,
      deferred: 1,
      expired: 0,
      errors: 0,
    });
    expect((await learnings.get(inA.id))?.status).toBe("retired");
    expect((await learnings.get(inB.id))?.status).toBe("active");
    expect(store.rows.find((row) => row.repo === "acme/b")?.settled).toBe(false);
    expect(b.commits).toHaveLength(1);

    tick(86_400_000);
    expect(await syncLearnings({ ...deps, budgetMs: 60_000 })).toMatchObject({
      learningsRetired: 1,
    });
    expect((await learnings.get(inB.id))?.status).toBe("retired");
  });

  it("checks a repository with the sync off again the next day", async () => {
    const shop = fakeRepo(DISABLED);
    const { deps, learnings, tick } = setup({ "acme/shop": shop });
    await learnings.insert(learning(), []);
    expect(await syncLearnings(deps)).toMatchObject({ disabled: 1 });

    // Turned on: the next day's run opens the PR, not a month later.
    setConfig(shop, ENABLED);
    tick(86_400_000);
    expect(await syncLearnings(deps)).toMatchObject({ pullsUpdated: 1 });
    expect(shop.commits).toHaveLength(1);
  });

  it("tries again the next day when the branch was pushed but the PR wasn't opened", async () => {
    const shop = { ...fakeRepo(ENABLED), refusePull: true };
    const { deps, learnings, store, tick } = setup({ "acme/shop": shop });
    await learnings.insert(learning(), []);
    expect(await syncLearnings(deps)).toMatchObject({ pullsUpdated: 0, errors: 1 });
    expect(store.rows).toEqual([]);

    tick(86_400_000);
    expect(await syncLearnings(deps)).toMatchObject({ pullsUpdated: 1, errors: 0 });
    expect(store.rows).toMatchObject([{ prNumber: 100, settled: false }]);
    expect(shop.pulls.size).toBe(1);
  });

  it("reuses the open PR rather than opening another", async () => {
    const shop = fakeRepo(ENABLED);
    shop.pulls.set(7, {
      state: "open",
      merged: false,
      mergeCommitSha: undefined,
      mergedBy: undefined,
      headSha: undefined,
      baseRef: "main",
    });
    const { deps, learnings, store } = setup({ "acme/shop": shop });
    await learnings.insert(learning(), []);
    expect(await syncLearnings(deps)).toMatchObject({ pullsUpdated: 1 });
    expect(shop.pulls.size).toBe(1);
    expect(store.rows).toMatchObject([{ prNumber: 7 }]);
  });

  it("drops a pending push whose repository no installation lists any more", async () => {
    const shop = fakeRepo(ENABLED);
    const repos: Record<string, FakeRepo> = { "acme/shop": shop };
    const { deps, learnings, store, tick, calls } = setup(repos);
    await learnings.insert(learning(), []);
    await syncLearnings(deps);
    delete repos["acme/shop"];
    tick(86_400_000);
    expect(await syncLearnings(deps)).toMatchObject({ expired: 1, errors: 0 });
    expect(store.rows[0]?.settled).toBe(true);
    calls.length = 0;
    tick(86_400_000);
    expect(await syncLearnings(deps)).toMatchObject({ expired: 0 });
  });

  it("never records a push over a PR merged while the branch moved", async () => {
    const shop = fakeRepo(ENABLED);
    const { deps, learnings, store, later, tick } = setup(
      { "acme/shop": shop },
      { permissions: { maya: "write" } },
    );
    const first = (await learnings.insert(learning({ text: "L1." }), [])).learning;
    await syncLearnings(deps);
    const pushed = shop.commits[0]?.content ?? "";
    expect(store.rows).toMatchObject([{ prNumber: 100, learningIds: [first.id] }]);

    // L2 is added; while the next sync pushes, PR #100 is merged with the file it had.
    const second = (await learnings.insert(learning({ text: "L2." }), [])).learning;
    shop.onCommit = () => {
      delete shop.onCommit;
      merge(shop, 100, pushed);
    };
    later();
    const racing = await syncLearnings(deps);

    // The next run settles #100 against what it merged, and opens a new PR with L2.
    tick(86_400_000);
    const next = await syncLearnings(deps);
    // L2 was never in #100, so its merge retires nothing.
    expect((await learnings.get(second.id))?.status).toBe("active");
    expect((await learnings.get(first.id))?.status).toBe("active");
    expect(racing).toMatchObject({ pullsUpdated: 0, errors: 1 });
    expect(next).toMatchObject({ learningsRetired: 0, pullsUpdated: 1, errors: 0 });
    const open = store.rows.filter((row) => !row.settled);
    expect(open).toMatchObject([{ prNumber: 101 }]);
    expect([...(open[0]?.learningIds ?? [])].sort()).toEqual([first.id, second.id].sort());

    // Merged unchanged, #101 retires nothing either.
    merge(shop, 101, shop.commits.at(-1)?.content ?? "");
    tick(86_400_000);
    expect(await syncLearnings(deps)).toMatchObject({ learningsRetired: 0 });
    expect((await learnings.get(second.id))?.status).toBe("active");
  });

  it("reads a refused read as an error, so a repository turned on is synced the next day", async () => {
    const shop = { ...fakeRepo(ENABLED), refuseConfigRead: true };
    const { deps, learnings, tick } = setup({ "acme/shop": shop });
    await learnings.insert(learning(), []);
    expect(await syncLearnings(deps)).toMatchObject({ skippedPermission: 0, errors: 1 });
    expect(shop.commits).toEqual([]);

    tick(86_400_000);
    expect(await syncLearnings(deps)).toMatchObject({ pullsUpdated: 1, errors: 0 });
    expect(shop.commits).toHaveLength(1);
  });

  it("reads a 403 on the branch read as an error, not a refusal, and syncs the next day", async () => {
    const shop = { ...fakeRepo(ENABLED), refuseBranchRead: true };
    const { deps, learnings, tick } = setup({ "acme/shop": shop });
    await learnings.insert(learning(), []);
    expect(await syncLearnings(deps)).toMatchObject({ skippedPermission: 0, errors: 1 });
    expect(shop.commits).toEqual([]);

    tick(86_400_000);
    expect(await syncLearnings(deps)).toMatchObject({ pullsUpdated: 1, errors: 0 });
    expect(shop.commits).toHaveLength(1);
  });

  it("settles a merged sync PR in an archived repository, and never syncs one", async () => {
    const shop = fakeRepo(ENABLED);
    const old = { ...fakeRepo(ENABLED), archived: true };
    const { deps, learnings, store, tick } = setup(
      { "acme/shop": shop, "acme/old": old },
      { permissions: { maya: "write" } },
    );
    const removed = (await learnings.insert(learning({ text: "Remove me." }), [])).learning;
    await learnings.insert(learning({ repo: "acme/old", text: "Archived." }), []);
    await syncLearnings(deps);
    expect(old.commits).toEqual([]);

    // Merged, then archived before the next run.
    merge(shop, 100, "# LGTMoose learnings\n");
    shop.archived = true;
    tick(86_400_000);
    expect(await syncLearnings(deps)).toMatchObject({ learningsRetired: 1, expired: 0 });
    expect((await learnings.get(removed.id))?.status).toBe("retired");
    expect(store.rows.every((row) => row.settled)).toBe(true);
  });

  it("treats an invalid .lgtmoose.yaml as off and looks again the next day", async () => {
    const shop = fakeRepo("learnings:\n  sync:\n    enabled: maybe\n");
    const { deps, learnings, logs, tick } = setup({ "acme/shop": shop });
    await learnings.insert(learning(), []);
    expect(await syncLearnings(deps)).toMatchObject({ disabled: 1, errors: 0 });
    expect(logs).toContain("learnings sync: invalid .lgtmoose.yaml, treated as off");

    setConfig(shop, ENABLED);
    tick(86_400_000);
    expect(await syncLearnings(deps)).toMatchObject({ pullsUpdated: 1, errors: 0 });
  });

  it("keeps going past one repository's database error in the drop and refusal paths", async () => {
    const gone1 = fakeRepo(ENABLED);
    const gone2 = fakeRepo(ENABLED);
    const repos: Record<string, FakeRepo> = { "acme/gone1": gone1, "acme/gone2": gone2 };
    const { deps, learnings, store, tick } = setup(repos);
    await learnings.insert(learning({ repo: "acme/gone1" }), []);
    await learnings.insert(learning({ repo: "acme/gone2" }), []);
    await syncLearnings(deps);
    delete repos["acme/gone1"];
    delete repos["acme/gone2"];
    const refusedRepo = { ...fakeRepo(ENABLED), refuse: "forbidden" as const };
    const other = fakeRepo(ENABLED);
    repos["acme/refused"] = refusedRepo;
    repos["acme/other"] = other;
    await learnings.insert(learning({ repo: "acme/refused" }), []);
    await learnings.insert(learning({ repo: "acme/other" }), []);

    const latest = store.latest.bind(store);
    const markChecked = store.markChecked.bind(store);
    deps.store = {
      ...store,
      latest: async (repo) => {
        if (repo === "acme/gone1") throw new Error("connection reset");
        return latest(repo);
      },
      markChecked: async (repo, enabled) => {
        if (repo === "acme/refused") throw new Error("connection reset");
        return markChecked(repo, enabled);
      },
    };
    tick(86_400_000);
    expect(await syncLearnings(deps)).toMatchObject({
      expired: 1,
      skippedPermission: 1,
      pullsUpdated: 1,
      errors: 2,
    });
    expect(other.commits).toHaveLength(1);
  });

  it("retires nothing when the merged head isn't the recorded push", async () => {
    const shop = fakeRepo(ENABLED);
    const { deps, learnings, store, later, tick, logs } = setup(
      { "acme/shop": shop },
      { permissions: { maya: "write" } },
    );
    const a = (await learnings.insert(learning({ text: "A." }), [])).learning;
    await syncLearnings(deps);
    const c1 = shop.branchHead;
    const fileA = shop.commits[0]?.content ?? "";

    // B is added and pushed to #100 as C2; GitHub still has C1 as the PR's head when it's
    // merged, so the merge has only A.
    const b = (await learnings.insert(learning({ text: "B." }), [])).learning;
    later();
    expect(await syncLearnings(deps)).toMatchObject({ pullsUpdated: 1, errors: 0 });
    expect(store.rows.at(-1)).toMatchObject({ prNumber: 100, commitSha: shop.branchHead });
    merge(shop, 100, fileA, "maya", c1);

    tick(86_400_000);
    expect(await syncLearnings(deps)).toMatchObject({ learningsRetired: 0, errors: 0 });
    expect((await learnings.get(a.id))?.status).toBe("active");
    expect((await learnings.get(b.id))?.status).toBe("active");
    expect(store.rows.every((row) => row.settled)).toBe(true);
    expect(logs).toContain(
      "learnings sync: merged PR didn't merge the recorded push, nothing retired",
    );
  });

  it("leaves a merged push unsettled when the head can't be compared", async () => {
    const shop = fakeRepo(ENABLED);
    const { deps, learnings, store, tick } = setup(
      { "acme/shop": shop },
      { permissions: { maya: "write" } },
    );
    const removed = (await learnings.insert(learning({ text: "Remove me." }), [])).learning;
    await syncLearnings(deps);
    merge(shop, 100, "# LGTMoose learnings\n");
    const github = deps.github;
    let failing = true;
    deps.github = {
      ...github,
      forInstallation: async (id) => {
        const repos = await github.forInstallation(id);
        return {
          ...repos,
          isAncestor: async (...args) => {
            if (failing) throw new GitHubError(502, "Bad gateway", "GET", "/compare");
            return repos.isAncestor(...args);
          },
        };
      },
    };
    tick(86_400_000);
    expect(await syncLearnings(deps)).toMatchObject({ learningsRetired: 0, errors: 1 });
    expect(store.rows[0]?.settled).toBe(false);

    failing = false;
    tick(86_400_000);
    expect(await syncLearnings(deps)).toMatchObject({ learningsRetired: 1, errors: 0 });
    expect((await learnings.get(removed.id))?.status).toBe("retired");
  });

  it("closes a stale open sync PR that has no record", async () => {
    const shop = fakeRepo(ENABLED);
    const { deps, learnings, store } = setup({ "acme/shop": shop });
    await learnings.insert(learning(), []);
    // The default branch has the file already, and an open sync PR nobody recorded.
    const content = renderLearningsFile(
      "acme/shop",
      await learnings.list({ org: "acme", repo: "acme/shop", status: "active" }),
    );
    shop.files.get("main-1")?.set(LEARNINGS_FILE_PATH, content);
    shop.pulls.set(9, {
      state: "open",
      merged: false,
      mergeCommitSha: undefined,
      mergedBy: undefined,
      headSha: undefined,
      baseRef: "main",
    });
    expect(await syncLearnings(deps)).toMatchObject({ unchanged: 1, pullsClosed: 1, errors: 0 });
    expect(shop.pulls.get(9)?.state).toBe("closed");
    expect(store.rows).toEqual([]);
  });

  it("counts the learnings retired before a settle fails partway", async () => {
    const shop = fakeRepo(ENABLED);
    // The merger's permission can be read once, for the first learning, not the second.
    let reads = 0;
    const permissions: Record<string, Permission | "unreadable"> = {};
    Object.defineProperty(permissions, "maya", {
      enumerable: true,
      get: () => (reads++ === 0 ? "write" : "unreadable"),
    });
    const { deps, learnings, tick } = setup({ "acme/shop": shop }, { permissions });
    const one = (await learnings.insert(learning({ text: "One." }), [])).learning;
    const two = (await learnings.insert(learning({ text: "Two." }), [])).learning;
    await syncLearnings(deps);
    merge(shop, 100, "# LGTMoose learnings\n");
    const get = learnings.get.bind(learnings);
    tick(86_400_000);
    expect(await syncLearnings(deps)).toMatchObject({ learningsRetired: 1, errors: 1 });
    const statuses = [(await get(one.id))?.status, (await get(two.id))?.status];
    expect(statuses).toEqual(expect.arrayContaining(["active", "retired"]));
  });

  it("names commands in the PR body with the App's handle", async () => {
    for (const [slug, aliases, handle] of [
      ["lgtmoose-acme", [], "@lgtmoose-acme"],
      [undefined, ["moose"], "@moose"],
      [undefined, [], undefined],
    ] as const) {
      const shop = fakeRepo(ENABLED);
      const { deps, learnings } = setup({ "acme/shop": shop });
      await learnings.insert(learning(), []);
      deps.commandAliases = aliases;
      deps.github = {
        ...deps.github,
        slug: async () => {
          if (slug === undefined) throw new GitHubError(502, "Bad gateway", "GET", "/app");
          return slug;
        },
      };
      expect(await syncLearnings(deps)).toMatchObject({ pullsUpdated: 1, errors: 0 });
      const body = shop.bodies?.[0] ?? "";
      if (handle === undefined) {
        expect(body).toContain("LGTMoose's `forget` command");
        expect(body).not.toContain("@");
      } else {
        expect(body).toContain(`\`${handle} forget\``);
        expect(body).toContain(`\`${handle} learn:\``);
      }
      expect(body).not.toContain("@lgtmoose ");
    }
  });

  it("tells people to merge without rebasing, and logs why a rebased merge retires nothing", async () => {
    expect(pullBody("lgtmoose-acme")).toContain(
      "**Merge without rebasing the branch.** A rebased branch (updated with a rebase, or force-pushed) retires nothing; use `@lgtmoose-acme forget` instead.",
    );
    const shop = fakeRepo(ENABLED);
    const { deps, learnings, tick } = setup(
      { "acme/shop": shop },
      { permissions: { maya: "write" } },
    );
    const removed = (await learnings.insert(learning({ text: "Remove me." }), [])).learning;
    await syncLearnings(deps);
    // Rebased: the merged head has new commits, not the recorded one.
    shop.parents.set("rebased-1", "main-1");
    merge(shop, 100, "# LGTMoose learnings\n", "maya", "rebased-1");
    const fields: Record<string, unknown>[] = [];
    deps.log = (message, extra) => {
      if (message.includes("didn't merge the recorded push")) fields.push(extra ?? {});
    };
    tick(86_400_000);
    expect(await syncLearnings(deps)).toMatchObject({ learningsRetired: 0, errors: 0 });
    expect((await learnings.get(removed.id))?.status).toBe("active");
    expect(String(fields[0]?.why)).toContain("rebased or force-pushed");
  });

  it("settles a merge whose learnings file isn't readable, and syncs again after", async () => {
    const shop = fakeRepo(ENABLED);
    const { deps, learnings, store, logs, tick, later } = setup(
      { "acme/shop": shop },
      { permissions: { maya: "write" } },
    );
    const kept = (await learnings.insert(learning({ text: "Kept." }), [])).learning;
    await syncLearnings(deps);
    // The merge left a directory (or a file over 1 MB) at the path.
    merge(shop, 100, "# LGTMoose learnings\n");
    shop.unreadable = new Set(["merge-100"]);
    tick(86_400_000);
    expect(await syncLearnings(deps)).toMatchObject({ learningsRetired: 0, errors: 0 });
    expect(store.rows.every((row) => row.settled)).toBe(true);
    expect((await learnings.get(kept.id))?.status).toBe("active");
    expect(logs).toContain("learnings sync: merged learnings file can't be read, nothing retired");

    // Not blocked: when it's due, the PR writes the file over what's there.
    later();
    expect(await syncLearnings(deps)).toMatchObject({ pullsUpdated: 1, errors: 0 });
  });

  it("retries a merged learnings file whose read failed", async () => {
    const shop = fakeRepo(ENABLED);
    const { deps, learnings, store, tick } = setup(
      { "acme/shop": shop },
      { permissions: { maya: "write" } },
    );
    const removed = (await learnings.insert(learning({ text: "Remove me." }), [])).learning;
    await syncLearnings(deps);
    merge(shop, 100, "# LGTMoose learnings\n");
    shop.failingReads = 1;
    tick(86_400_000);
    expect(await syncLearnings(deps)).toMatchObject({ learningsRetired: 0, errors: 1 });
    expect(store.rows[0]?.settled).toBe(false);
    tick(86_400_000);
    expect(await syncLearnings(deps)).toMatchObject({ learningsRetired: 1, errors: 0 });
    expect((await learnings.get(removed.id))?.status).toBe("retired");
  });

  it("skips a suspended installation and still drops other accounts' unlisted pushes", async () => {
    const gone = fakeRepo(ENABLED);
    const paused = fakeRepo(ENABLED);
    const acme: Record<string, FakeRepo> = { "acme/gone": gone };
    const betaRepos: Record<string, FakeRepo> = { "beta/paused": paused };
    const beta: FakeInstallation = { account: "beta", canWrite: true, repos: betaRepos };
    const { deps, learnings, store, logs, tick } = setup(acme, { more: [beta] });
    await learnings.insert(learning({ repo: "acme/gone" }), []);
    await learnings.insert(learning({ org: "beta", repo: "beta/paused" }), []);
    await syncLearnings(deps);
    expect(store.rows.filter((row) => !row.settled)).toHaveLength(2);

    delete acme["acme/gone"];
    beta.suspended = true;
    tick(86_400_000);
    expect(await syncLearnings(deps)).toMatchObject({ suspended: 1, expired: 1, errors: 0 });
    expect(logs).toContain("learnings sync: installation suspended, skipped");
    // The suspended account's pending push is kept for when it's back.
    expect(store.rows.filter((row) => !row.settled)).toMatchObject([{ repo: "beta/paused" }]);
  });

  it("logs a merged PR with no merge commit or merger", async () => {
    const shop = fakeRepo(ENABLED);
    const { deps, learnings, store, logs, tick } = setup({ "acme/shop": shop });
    await learnings.insert(learning(), []);
    await syncLearnings(deps);
    shop.pulls.set(100, {
      state: "closed",
      merged: true,
      mergeCommitSha: undefined,
      mergedBy: undefined,
      headSha: shop.branchHead,
      baseRef: "main",
    });
    tick(86_400_000);
    expect(await syncLearnings(deps)).toMatchObject({ learningsRetired: 0, errors: 0 });
    expect(logs).toContain(
      "learnings sync: merged PR has no merge commit or merger, nothing retired",
    );
    expect(store.rows[0]?.settled).toBe(true);
  });

  it("opens no PR only to tidy headings a merge left empty", async () => {
    for (const all of [false, true]) {
      const shop = fakeRepo(ENABLED);
      const { deps, learnings, later } = setup(
        { "acme/shop": shop },
        { permissions: { maya: "write" } },
      );
      const kept = (await learnings.insert(learning({ text: "Kept." }), [])).learning;
      const alone = (
        await learnings.insert(learning({ kind: "correction", text: "Alone under its kind." }), [])
      ).learning;
      await syncLearnings(deps);
      // Delete one learning's line (leaving its heading), or every learning's line.
      const edited = (shop.commits[0]?.content ?? "")
        .split("\n")
        .filter((line) => !line.includes(alone.id) && (!all || !line.includes(kept.id)))
        .join("\n");
      merge(shop, 100, edited);
      later();
      expect(await syncLearnings(deps)).toMatchObject({ learningsRetired: all ? 2 : 1 });
      expect(shop.commits).toHaveLength(1);
      later();
      expect(await syncLearnings(deps)).toMatchObject({ pullsUpdated: 0, unchanged: 1 });
      expect(shop.commits).toHaveLength(1);
    }
  });

  it("treats a .lgtmoose.yaml that isn't a readable file as off, checked daily", async () => {
    const shop = fakeRepo(ENABLED);
    const { deps, learnings, logs, tick } = setup({ "acme/shop": shop });
    await learnings.insert(learning(), []);
    const github = deps.github;
    let unreadable = true;
    deps.github = {
      ...github,
      forInstallation: async (id) => {
        const repos = await github.forInstallation(id);
        return {
          ...repos,
          fileAt: async (name, path, ref) => {
            if (unreadable && path === ".lgtmoose.yaml") {
              throw new SyncFileUnreadable(".lgtmoose.yaml is a directory.");
            }
            return repos.fileAt(name, path, ref);
          },
        };
      },
    };
    const checks = async () => (await deps.store.checks()).get("acme/shop");
    expect(await syncLearnings(deps)).toMatchObject({ disabled: 1, errors: 0 });
    expect(await checks()).toMatchObject({ enabled: false });
    expect(logs).toContain("learnings sync: unreadable .lgtmoose.yaml, treated as off");
    const first = (await checks())?.at.getTime();

    // The next day: looked at again, still no error, and marked checked again.
    tick(86_400_000);
    expect(await syncLearnings(deps)).toMatchObject({ disabled: 1, errors: 0 });
    expect((await checks())?.at.getTime()).toBeGreaterThan(first ?? Infinity);

    // Fixed: synced the day after.
    unreadable = false;
    tick(86_400_000);
    expect(await syncLearnings(deps)).toMatchObject({ pullsUpdated: 1, errors: 0 });
  });

  it("pushes nothing while a PR from the sync branch into another branch is open", async () => {
    const shop = fakeRepo(ENABLED);
    // Someone opened a PR from the sync branch into a release branch.
    shop.pulls.set(7, {
      state: "open",
      merged: false,
      mergeCommitSha: undefined,
      mergedBy: undefined,
      headSha: undefined,
      baseRef: "release",
    });
    const { deps, learnings, store, logs, tick } = setup({ "acme/shop": shop });
    await learnings.insert(learning(), []);
    expect(await syncLearnings(deps)).toMatchObject({ pullsUpdated: 0, errors: 0 });
    // Its head isn't moved, and it isn't adopted.
    expect(shop.commits).toEqual([]);
    expect(store.rows).toEqual([]);
    expect(logs).toContain(
      "learnings sync: sync branch has an open PR into release; close it to resume syncing",
    );

    // Still open the next day: still nothing. Closed: the sync resumes the day after.
    tick(86_400_000);
    expect(await syncLearnings(deps)).toMatchObject({ pullsUpdated: 0, errors: 0 });
    expect(shop.commits).toEqual([]);
    await deps.github.forInstallation(1).then((repos) => repos.closePull("acme/shop", 7));
    tick(86_400_000);
    expect(await syncLearnings(deps)).toMatchObject({ pullsUpdated: 1, errors: 0 });
    expect(store.rows).toMatchObject([{ prNumber: 100 }]);
  });

  it("retires nothing through a sync PR merged into another branch", async () => {
    const shop = fakeRepo(ENABLED);
    const { deps, learnings, store, tick } = setup(
      { "acme/shop": shop },
      { permissions: { maya: "write" } },
    );
    const removed = (await learnings.insert(learning({ text: "Remove me." }), [])).learning;
    await syncLearnings(deps);

    // Retargeted at the release branch and merged there with a line deleted: the default
    // branch doesn't have the merge commit.
    const tip = shop.tip;
    merge(shop, 100, "# LGTMoose learnings\n");
    shop.tip = tip;
    const merged = shop.pulls.get(100);
    if (merged !== undefined) shop.pulls.set(100, { ...merged, baseRef: "release" });
    tick(86_400_000);
    expect(await syncLearnings(deps)).toMatchObject({ learningsRetired: 0, errors: 0 });
    expect((await learnings.get(removed.id))?.status).toBe("active");
    expect(store.rows.every((row) => row.settled)).toBe(true);
  });

  it("retires through a sync PR merged before the default branch was renamed", async () => {
    const shop = fakeRepo(ENABLED);
    const { deps, learnings, tick } = setup(
      { "acme/shop": shop },
      { permissions: { maya: "write" } },
    );
    const removed = (await learnings.insert(learning({ text: "Remove me." }), [])).learning;
    await syncLearnings(deps);
    merge(shop, 100, "# LGTMoose learnings\n");
    // Renamed after the merge: the PR still says `main`, and the merge commit is on `trunk`.
    shop.defaultName = "trunk";
    tick(86_400_000);
    expect(await syncLearnings(deps)).toMatchObject({ learningsRetired: 1, errors: 0 });
    expect((await learnings.get(removed.id))?.status).toBe("retired");
  });

  it("settles an open sync PR retargeted at another branch, and leaves its branch alone", async () => {
    const shop = fakeRepo(ENABLED);
    const { deps, learnings, store, logs, later } = setup({ "acme/shop": shop });
    await learnings.insert(learning({ text: "One." }), []);
    await syncLearnings(deps);
    const pr = shop.pulls.get(100);
    if (pr !== undefined) shop.pulls.set(100, { ...pr, baseRef: "release" });

    // A new learning: #100 is no longer adopted, and its branch isn't pushed while it's open.
    await learnings.insert(learning({ text: "Two." }), []);
    later();
    expect(await syncLearnings(deps)).toMatchObject({ pullsUpdated: 0, errors: 0 });
    expect(shop.commits).toHaveLength(1);
    expect(shop.pulls.get(100)?.state).toBe("open");
    expect(store.rows.every((row) => row.settled)).toBe(true);
    expect(logs).toContain(
      "learnings sync: sync branch has an open PR into release; close it to resume syncing",
    );
  });

  it("recreates the branch when no sync PR is open, and moves it under an open one", async () => {
    const shop = fakeRepo(ENABLED);
    const { deps, learnings, later } = setup({ "acme/shop": shop });
    await learnings.insert(learning({ text: "One." }), []);
    await syncLearnings(deps);
    await learnings.insert(learning({ text: "Two." }), []);
    later();
    await syncLearnings(deps);
    expect(shop.commits.map((commit) => commit.fresh)).toEqual([true, false]);
  });

  it("looks again the next day after a refused move of an open sync PR's branch", async () => {
    const shop = fakeRepo(ENABLED);
    const { deps, learnings, later, tick } = setup({ "acme/shop": shop });
    await learnings.insert(learning({ text: "One." }), []);
    await syncLearnings(deps);
    await learnings.insert(learning({ text: "Two." }), []);
    shop.refuse = "workflows";
    later();
    expect(await syncLearnings(deps)).toMatchObject({ skippedPermission: 1, errors: 0 });

    // Someone closes the sync PR; the next day's run recreates the branch and opens a new one.
    await deps.github.forInstallation(1).then((repos) => repos.closePull("acme/shop", 100));
    delete shop.refuse;
    tick(86_400_000);
    expect(await syncLearnings(deps)).toMatchObject({ pullsUpdated: 1, errors: 0 });
    expect(shop.commits.at(-1)?.fresh).toBe(true);
  });

  it("skips allowedOrgs filtering when multiTenant is true (NIC-1561)", async () => {
    const shop = fakeRepo(ENABLED);
    const { deps, learnings } = setup({ "other-org/shop": shop });
    await learnings.insert(learning({ org: "other-org", repo: "other-org/shop" }), []);
    deps.allowedOrgs = [];
    deps.multiTenant = true;
    expect(await syncLearnings(deps)).toMatchObject({ pullsUpdated: 1, errors: 0 });
    expect(shop.commits).toHaveLength(1);
  });
});
