import { LEARNINGS_FILE_PATH, memoryLearningStore, type LearningStore } from "@lgtmoose/learnings";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { LearningSyncRecord, LearningsSyncGitHub, SyncPull } from "./learnings-sync.js";
import type * as Reconcile from "./reconcile.js";
import type { OpenPull, ReconcileCounts, ReconcileDeps, ReconcileGitHub } from "./reconcile.js";

/**
 * A repository someone turned off (`tenant_repositories.enabled`), through the scheduled Lambdas
 * of a deployment with several tenants (NIC-2511).
 */

const TENANT = "a1111111-1111-4111-8111-111111111111";
const stubs = vi.hoisted(() => ({
  rows: [] as { repo: string; githubRepoId: number | null; enabled: boolean }[],
  syncGithub: undefined as unknown,
  syncStore: undefined as unknown,
  learnings: undefined as unknown,
  reconcileGithub: undefined as unknown,
  reconciled: [] as unknown[],
}));

vi.mock("./database.js", () => ({
  databasePool: async () => ({ on: () => undefined }),
  readSecret: async () => "",
  parseSecret: () => ({ appId: 1, privateKey: "key" }),
}));
vi.mock("@lgtmoose/db", async (actual) => ({
  ...(await actual<object>()),
  listActiveInstallationTenants: async () => [
    { tenantId: TENANT, githubInstallationId: 11, login: "acme" },
  ],
  listTenantRepositories: async () => stubs.rows,
  readSettingOverrides: async () => ({}),
}));
vi.mock("@lgtmoose/learnings", async (actual) => ({
  ...(await actual<object>()),
  drizzleLearningStore: () => stubs.learnings,
}));
vi.mock("./learnings-sync-aws.js", () => ({
  githubLearningsSync: () => stubs.syncGithub,
  drizzleLearningSyncStore: () => stubs.syncStore,
}));
vi.mock("./reconcile-aws.js", async (actual) => ({
  ...(await actual<object>()),
  githubReconcile: () => stubs.reconcileGithub,
}));
vi.mock("./reconcile.js", async (actual) => {
  const real = await actual<{ reconcile(deps: ReconcileDeps): Promise<ReconcileCounts> }>();
  return {
    ...real,
    reconcile: async (deps: ReconcileDeps) => {
      stubs.reconciled.push(deps);
      return real.reconcile({ ...deps, github: { ...deps.github, installations: async () => [] } });
    },
  };
});
vi.mock("./dsar-deletion.js", async (actual) => ({
  ...(await actual<object>()),
  runDueTenantDeletions: async () => ({ errors: 0 }),
}));
vi.mock("./retention-sweep.js", async (actual) => ({
  ...(await actual<object>()),
  runTenantRetentionSweep: async () => ({ errors: 0 }),
}));

beforeEach(() => {
  for (const [name, value] of Object.entries({
    DATABASE_SECRET_ARN: "arn:db",
    DATABASE_NAME: "lgtmoose",
    GITHUB_APP_SECRET_ARN: "arn:app",
    JOB_QUEUE_URL: "https://sqs/jobs.fifo",
    MULTI_TENANT: "true",
    AWS_REGION: "us-east-1",
  })) {
    vi.stubEnv(name, value);
  }
  vi.resetModules();
  stubs.rows = [];
  stubs.reconciled = [];
});

describe("the learnings sync of a tenant's repositories", () => {
  /** The learning `acme/off` has. */
  let ownId: string;
  /** What was written to GitHub, by repository. */
  let written: string[];
  let settled: string[];
  let pending: LearningSyncRecord[];
  let pull: SyncPull;
  let learnings: LearningStore;
  const file = new Map<string, string>();

  beforeEach(async () => {
    written = [];
    settled = [];
    pending = [];
    learnings = memoryLearningStore();
    stubs.learnings = learnings;
    for (const repo of ["acme/on", "acme/off"]) {
      const { learning } = await learnings.insert(
        {
          org: "acme",
          repo,
          pathGlob: undefined,
          kind: "convention",
          category: undefined,
          text: "Amounts are in cents.",
          status: "active",
          sourceRepo: repo,
          sourcePr: 3,
          sourceCommentId: undefined,
          author: "dana",
          authorPermission: "write",
        },
        [],
      );
      ownId = learning.id;
    }
    file.clear();
    pull = {
      state: "closed",
      merged: true,
      mergeCommitSha: "merged",
      mergedBy: "maya",
      headSha: "pushed",
      baseRef: "main",
    };
    stubs.syncStore = {
      latest: async (repo: string) => pending.find((row) => row.repo === repo),
      record: async () => undefined,
      settle: async (id: string) => void settled.push(id),
      unsettledRepos: async () => new Set(pending.map((row) => row.repo)),
      checks: async () => new Map(),
      markChecked: async () => undefined,
    };
    stubs.syncGithub = {
      installations: async () => [{ id: 11, account: "acme", canWrite: true }],
      forInstallation: async () => ({
        repositories: async () => [
          { repo: "acme/on", githubRepoId: 1, archived: false },
          { repo: "Acme/Off", githubRepoId: 2, archived: false },
        ],
        defaultBranch: async () => ({ name: "main", sha: "tip", treeSha: "tree" }),
        fileAt: async (_repo, path, ref) =>
          path === LEARNINGS_FILE_PATH ? file.get(ref) : "learnings:\n  sync:\n    enabled: true\n",
        pull: async () => pull,
        isAncestor: async () => true,
        openPulls: async () => [],
        commit: async (repo) => {
          written.push(repo);
          return "pushed";
        },
        createPull: async () => 5,
        closePull: async (repo) => void written.push(repo),
        permissions: async () => "write",
        orgRoles: async () => "none",
      }),
    } satisfies LearningsSyncGitHub;
  });

  const run = async () => {
    const { handler } = await import("./learnings-sync-lambda.js");
    return handler();
  };

  it("leaves a turned-off one alone, and syncs the others", async () => {
    stubs.rows = [
      { repo: "acme/off", githubRepoId: null, enabled: false },
      { repo: "acme/on", githubRepoId: null, enabled: true },
    ];
    pull = { ...pull, state: "open", merged: false };
    expect(await run()).toMatchObject({ reposChecked: 1, errors: 0 });
    expect(written).toEqual(["acme/on"]);
  });

  it("syncs none when all are off, and all when none is stored", async () => {
    pull = { ...pull, state: "open", merged: false };
    stubs.rows = [
      { repo: "acme/off", githubRepoId: null, enabled: false },
      { repo: "acme/on", githubRepoId: null, enabled: false },
    ];
    expect(await run()).toMatchObject({ reposChecked: 0, errors: 0 });
    expect(written).toEqual([]);
    stubs.rows = [];
    expect(await run()).toMatchObject({ reposChecked: 2, errors: 0 });
    expect(written).toEqual(["acme/on", "Acme/Off"]);
  });

  it("leaves a repository alone whose name is another one's in the rows (NIC-2501)", async () => {
    pull = { ...pull, state: "open", merged: false };
    // `acme/off` was renamed, and repository 2 took its name.
    stubs.rows = [
      { repo: "acme/off", githubRepoId: 7, enabled: true },
      { repo: "acme/on", githubRepoId: 1, enabled: true },
    ];
    expect(await run()).toMatchObject({ reposChecked: 1, errors: 0 });
    expect(written).toEqual(["acme/on"]);
  });

  it("still settles a sync PR merged in one before it was turned off", async () => {
    pending = [
      {
        id: "row-1",
        repo: "acme/off",
        prNumber: 5,
        commitSha: "pushed",
        contentSha256: "x",
        learningIds: [ownId],
      },
    ];
    // Whoever merged it took the learning out of the file.
    file.set("merged", "# Learnings\n");
    stubs.rows = [{ repo: "acme/off", githubRepoId: null, enabled: false }];
    expect(await run()).toMatchObject({ learningsRetired: 1, expired: 0, reposChecked: 0 });
    expect(settled).toEqual(["row-1"]);
    expect(written).toEqual([]);
  });
});

describe("the reconciler's pass for a tenant", () => {
  const run = async () => {
    const { handler } = await import("./reconcile-lambda.js");
    await handler();
    const deps = stubs.reconciled.at(-1) as ReconcileDeps;
    const github = await deps.github.forInstallation(11);
    return {
      repositories: (await github.repositories()).map(({ repo }) => repo),
      turnedOff: deps.turnedOff,
    };
  };

  beforeEach(() => {
    stubs.learnings = memoryLearningStore();
    stubs.reconcileGithub = {
      installations: async () => [{ id: 11, account: "acme" }],
      forInstallation: async () => ({
        repositories: async () =>
          ["acme/on", "Acme/Off", "acme/unknown"].map((repo) => ({ repo, githubRepoId: 1 })),
      }),
    } as unknown as ReconcileGitHub;
  });

  it("knows which of its repositories are turned off", async () => {
    stubs.rows = [
      { repo: "acme/off", githubRepoId: null, enabled: false },
      { repo: "acme/on", githubRepoId: null, enabled: true },
    ];
    expect(await run()).toEqual({
      repositories: ["acme/on", "Acme/Off"],
      turnedOff: new Set(["acme/off"]),
    });
  });

  it("has every repository on when none is stored", async () => {
    expect(await run()).toEqual({
      repositories: ["acme/on", "Acme/Off", "acme/unknown"],
      turnedOff: new Set(),
    });
  });

  // `shop` (1) was renamed and went quiet, then `shop-v2` (2) took its name: 2's webhooks are
  // handled under `shop-v2`, and the row named `shop` is still 1's.
  it.each([true, false])(
    "queues no second review for a repository that took another's name, its own row on: %s",
    async (enabled) => {
      stubs.rows = [
        { repo: "acme/on", githubRepoId: 3, enabled: true },
        { repo: "acme/shop", githubRepoId: 1, enabled: true },
        { repo: "acme/shop-v2", githubRepoId: 2, enabled },
      ];
      const pulls: OpenPull[] = [
        {
          number: 7,
          headSha: "a".repeat(40),
          baseSha: "b".repeat(40),
          baseRef: "main",
          author: "dana",
          authorIsBot: false,
          draft: false,
          labels: [],
          updatedAt: "2026-07-01T10:00:00Z",
        },
      ];
      stubs.reconcileGithub = {
        installations: async () => [{ id: 11, account: "acme" }],
        forInstallation: async () => ({
          repositories: async () => [
            { repo: "acme/on", githubRepoId: 3 },
            { repo: "acme/shop", githubRepoId: 2 },
          ],
          openPulls: async () => pulls,
        }),
      } as unknown as ReconcileGitHub;
      await run();
      const { reconcile } = await vi.importActual<typeof Reconcile>("./reconcile.js");
      const queued: string[] = [];
      await reconcile({
        ...(stubs.reconciled.at(-1) as ReconcileDeps),
        // Its pull request is recorded under `shop-v2`, so nothing is under `shop`.
        store: { pullRequests: async () => new Map() } as unknown as ReconcileDeps["store"],
        queue: { send: async (job) => void queued.push(job.repo) },
        now: () => new Date("2026-07-01T10:05:00Z"),
      });
      expect(queued).toEqual(["acme/on"]);
    },
  );
});
