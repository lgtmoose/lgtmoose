import { parseRepoConfig, type RepoConfig } from "@lgtmoose/config";
import type { ReviewJob } from "@lgtmoose/core";
import { executionName, parseQueuedJob, runsWhenPaused } from "./dispatch.js";
import { describe, expect, it } from "vitest";
import { carriedOf } from "./job.js";
import { liftsPrCaps } from "./spend.js";
import { reviewGate } from "./trigger.js";
import {
  LOOKBACK_UNKNOWN,
  MAX_CLOSED_CHECKS,
  MAX_COMMENTS_QUEUED,
  MAX_CREDENTIAL_LOOKUPS,
  MAX_FULL_REVIEWS_QUEUED,
  labelDrifted,
  metricsLine,
  reconcile,
  reconcileDeliveryId,
  type ChecksWaitRow,
  type CredentialsWaitRow,
  type HumanComment,
  type InstallationGitHub,
  type OpenPull,
  type PostedRun,
  type ReconcileDeps,
  type RecordedPull,
} from "./reconcile.js";

const HEAD = "a".repeat(40);
const OLD = "b".repeat(40);
const BASE = "c".repeat(40);
const STATUS = ["Ready for Review", "Requires Changes", "LGTM"] as const;

function pull(overrides: Partial<OpenPull> = {}): OpenPull {
  return {
    number: 7,
    headSha: HEAD,
    baseSha: BASE,
    baseRef: "main",
    author: "dev",
    authorIsBot: false,
    draft: false,
    labels: [],
    updatedAt: "2026-11-14T10:00:00Z",
    ...overrides,
  };
}

function recorded(overrides: Partial<RecordedPull> = {}): RecordedPull {
  return {
    id: "pr-1",
    headSha: HEAD,
    lastReviewedSha: HEAD,
    statusLabel: undefined,
    commentsThrough: undefined,
    // A live install's record: its label is GitHub's (NIC-1141).
    reviewLive: true,
    ...overrides,
  };
}

interface Setup {
  pulls?: OpenPull[];
  records?: Map<number, RecordedPull>;
  posted?: PostedRun;
  restored?: boolean;
  comments?: HumanComment[];
  shadow?: boolean;
  installations?: { id: number; account: string }[];
  repos?: string[];
  failPulls?: boolean;
  syncOk?: boolean;
  /** The repo config's `review` settings; left out, the reconciler can't read them. */
  review?: RepoConfig["review"];
  /** PRs open when read on their own (`pullOpen`); any other is closed. */
  openNow?: number[];
}

function setup(options: Setup = {}) {
  const sent: { job: ReviewJob; groupId: string; dedupeId: string }[] = [];
  const synced: { repo: string; number: number; target: string }[] = [];
  const restores: { id: string; recordedHead: string; run: PostedRun }[] = [];
  const logs: string[] = [];
  const configReads: string[] = [];
  const stateReads: number[] = [];
  const github: InstallationGitHub = {
    repositories: async () => (options.repos ?? ["acme/shop"]).map((repo) => ({ repo })),
    openPulls: async () => {
      if (options.failPulls) throw new Error("boom");
      return options.pulls ?? [pull()];
    },
    pullOpen: async (_repo, number) => {
      stateReads.push(number);
      return options.openNow?.includes(number) ?? false;
    },
    statusLabels: async (_repo, baseSha) => {
      configReads.push(baseSha);
      return STATUS;
    },
    ...(options.review === undefined
      ? {}
      : { reviewSettings: async () => options.review as RepoConfig["review"] }),
    humanComments: async () => options.comments ?? [],
    syncLabel: async (repo, number, target) => {
      synced.push({ repo, number, target });
      return options.syncOk === false ? { ok: false, problem: "missing label" } : { ok: true };
    },
  };
  const deps: ReconcileDeps = {
    github: {
      installations: async () => options.installations ?? [{ id: 11, account: "acme" }],
      forInstallation: async () => github,
    },
    store: {
      pullRequests: async () => options.records ?? new Map(),
      postedRunAt: async () => options.posted,
      restore: async (id, recordedHead, run) => {
        restores.push({ id, recordedHead, run });
        return options.restored ?? true;
      },
    },
    queue: {
      send: async (job, sendOptions) => {
        sent.push({ job, ...sendOptions });
      },
    },
    allowedOrgs: ["Acme"],
    shadow: options.shadow ?? false,
    lookbackMs: 24 * 3_600_000,
    log: (message) => logs.push(message),
    now: () => new Date("2026-11-14T12:00:00Z"),
  };
  return { deps, github, sent, synced, restores, logs, configReads, stateReads };
}

describe("reconcile", () => {
  it("queues a review for an open PR that was never recorded", async () => {
    const { deps, sent } = setup();
    const counts = await reconcile(deps);
    expect(counts).toMatchObject({ openPullRequests: 1, missedHeads: 1, errors: 0 });
    expect(sent).toEqual([
      {
        job: {
          kind: "pr_opened",
          deliveryId: reconcileDeliveryId(`acme/shop#7@${HEAD}`),
          installationId: 11,
          repo: "acme/shop",
          prNumber: 7,
          headSha: HEAD,
          actor: "dev",
          receivedAt: "2026-11-14T12:00:00.000Z",
          eventAt: "2026-11-14T10:00:00.000Z",
        },
        groupId: "acme/shop#7",
        dedupeId: reconcileDeliveryId(`acme/shop#7@${HEAD}`),
      },
    ]);
  });

  it("starts nothing in a repository turned off, and still records what closed there (NIC-2511)", async () => {
    // Everything the sweep queues or writes for a PR: a missed head, a drifted label, a restored
    // record, a comment, a reply, a wait for CI, a held decision and a full review.
    const pulls = [
      pull({ number: 1 }),
      pull({ number: 2 }),
      pull({ number: 3 }),
      pull({ number: 4, draft: true }),
    ];
    const records = new Map([
      [2, recorded({ id: "pr-2", statusLabel: "LGTM", commentsThrough: new Date(0) })],
      [3, recorded({ id: "pr-3", headSha: OLD, lastReviewedSha: OLD })],
      [4, recorded({ id: "pr-4" })],
    ]);
    const sweep = async (turnedOff: Set<string>) => {
      const context = setup({
        repos: ["Acme/Shop"],
        pulls,
        records,
        comments: [{ id: 9, kind: "comment", author: "dev", createdAt: "2026-11-14T09:30:00Z" }],
      });
      const bootstrapped: string[] = [];
      const out: string[] = [];
      const closed: unknown[] = [];
      Object.assign(context.deps.store, {
        pendingReply: async () => ({ id: "reply", attempts: 0 }),
        heldAsDraft: async () => new Map([[1, HEAD]]),
        heldForFullReview: async () => new Map([[2, HEAD]]),
        closedCandidates: async () => [5],
        markClosedOutOfReview: async (_repo: string, which: unknown) => {
          closed.push(which);
          return 1;
        },
        markOutOfReview: async (id: string) => void out.push(id),
      });
      const counts = await reconcile({
        ...context.deps,
        turnedOff,
        bootstraps: {
          store: {
            requested: async () => [{ id: "b1", repo: "acme/shop" }],
            failStale: async () => 0,
            fail: async () => void bootstrapped.push("failed"),
            start: async () => true,
          } as unknown as NonNullable<ReconcileDeps["bootstraps"]>["store"],
          startExecution: async () => {
            bootstrapped.push("started");
            return "arn";
          },
          maxCostUsd: 5,
        },
      });
      return { ...context, counts, bootstrapped, out, closed };
    };

    const on = await sweep(new Set(["acme/other"]));
    expect(on.sent.length).toBeGreaterThan(4);
    expect(on.synced).toHaveLength(1);
    expect(on.bootstrapped).toEqual(["started"]);

    const off = await sweep(new Set(["acme/shop"]));
    expect(off.sent).toEqual([]);
    expect(off.synced).toEqual([]);
    expect(off.configReads).toEqual([]);
    expect(off.bootstrapped).toEqual(["failed"]);
    expect(off.counts).toMatchObject({ openPullRequests: 0, unreviewed: 0, errors: 0 });
    // The same upkeep as with it on.
    expect(off.closed).toEqual([{ numbers: [5] }]);
    expect(off.out).toEqual(["pr-4"]);
    expect([on.closed, on.out]).toEqual([off.closed, off.out]);
  });

  it("queues a review for a head no run started for, as a push", async () => {
    const { deps, sent } = setup({
      records: new Map([[7, recorded({ headSha: OLD, lastReviewedSha: OLD })]]),
    });
    expect(await reconcile(deps)).toMatchObject({ missedHeads: 1 });
    expect(sent[0]?.job).toMatchObject({ kind: "pr_updated", headSha: HEAD });
  });

  it("queues no review for an unrecorded PR not updated within the lookback", async () => {
    // Now is 2026-11-14T12:00Z; the window is 24 hours.
    const { deps, sent } = setup({ pulls: [pull({ updatedAt: "2026-11-13T11:59:00Z" })] });
    expect(await reconcile(deps)).toMatchObject({ missedHeads: 0, skippedStale: 1 });
    expect(sent).toEqual([]);
  });

  it("queues no review for a missed head not updated within the lookback", async () => {
    const { deps, sent } = setup({
      pulls: [pull({ updatedAt: "2026-10-01T00:00:00Z" })],
      records: new Map([[7, recorded({ headSha: OLD, lastReviewedSha: OLD })]]),
    });
    expect(await reconcile(deps)).toMatchObject({ missedHeads: 0, skippedStale: 1 });
    expect(sent).toEqual([]);
  });

  it("still syncs labels and restores records of PRs older than the lookback", async () => {
    const old = "2026-10-01T00:00:00Z";
    const { deps, synced, restores } = setup({
      pulls: [
        pull({ number: 7, updatedAt: old, labels: [] }),
        pull({ number: 8, updatedAt: old, labels: [] }),
      ],
      records: new Map([
        [7, recorded({ statusLabel: "LGTM" })],
        [8, recorded({ id: "pr-2", headSha: OLD, lastReviewedSha: OLD })],
      ]),
      posted: {
        runId: "run-x",
        headSha: HEAD,
        statusLabel: "Requires Changes",
        reviewEvent: undefined,
        reviewId: undefined,
        shadow: false,
      },
    });
    expect(await reconcile(deps)).toMatchObject({
      labelsResynced: 2,
      statesResynced: 1,
      skippedStale: 0,
    });
    expect(synced.map((entry) => entry.number)).toEqual([7, 8]);
    expect(restores).toHaveLength(1);
  });

  it("queues nothing for a head a run started for that hasn't posted", async () => {
    const { deps, sent } = setup({
      records: new Map([[7, recorded({ headSha: HEAD, lastReviewedSha: OLD })]]),
    });
    expect(await reconcile(deps)).toMatchObject({ unreviewed: 1, missedHeads: 0 });
    expect(sent).toEqual([]);
  });

  describe("a PR waiting for CI (NIC-1078)", () => {
    const records = new Map([[7, recorded({ headSha: HEAD, lastReviewedSha: OLD })]]);
    const at = (iso: string) => new Date(iso);

    it("queues a check job for the head it waits on, once per five minutes", async () => {
      const waits = async () =>
        new Map([[7, { headSha: HEAD, since: at("2026-11-14T11:00:00Z"), state: "pending" }]]);
      const { deps, sent } = setup({ records });
      deps.store.checksWaits = waits;
      expect(await reconcile(deps)).toMatchObject({ checksRechecked: 1, unreviewed: 0 });
      expect(sent[0]?.job).toMatchObject({ kind: "pr_checks", headSha: HEAD, prNumber: 7 });
      // The same delivery within five minutes; a new one after.
      const soon = setup({ records });
      soon.deps.store.checksWaits = waits;
      soon.deps.now = () => at("2026-11-14T12:04:00Z");
      await reconcile(soon.deps);
      expect(soon.sent[0]?.dedupeId).toBe(sent[0]?.dedupeId);
      const later = setup({ records });
      later.deps.store.checksWaits = waits;
      later.deps.now = () => at("2026-11-14T12:06:00Z");
      await reconcile(later.deps);
      expect(later.sent[0]?.dedupeId).not.toBe(sent[0]?.dedupeId);
    });

    it("leaves a wait on another head, and an old failed one, alone", async () => {
      for (const wait of [
        { headSha: OLD, since: at("2026-11-14T11:00:00Z"), state: "pending" },
        { headSha: HEAD, since: at("2026-11-01T00:00:00Z"), state: "failed:test" },
      ]) {
        const { deps, sent } = setup({ records });
        deps.store.checksWaits = async () => new Map([[7, wait]]);
        expect(await reconcile(deps)).toMatchObject({ checksRechecked: 0 });
        expect(sent).toEqual([]);
      }
    });

    // Its head was reviewed already: only a full review runs there again (NIC-1684).
    describe("a full review waiting on a reviewed head (NIC-1746)", () => {
      const wait = { headSha: HEAD, since: at("2026-11-14T11:00:00Z"), state: "pending" };
      const sweep = async (row: ChecksWaitRow, overrides: Partial<OpenPull> = {}) => {
        const { deps, sent } = setup({
          pulls: [pull(overrides)],
          records: new Map([[7, recorded()]]),
        });
        deps.store.checksWaits = async () => new Map([[7, row]]);
        const counts = await reconcile(deps);
        expect(counts.errors).toBe(0);
        expect(counts.checksRechecked).toBe(sent.length);
        return sent.map(({ job }) => job);
      };

      it("queues a check job that carries no request of its own", async () => {
        const jobs = await sweep({ ...wait, full: true });
        expect(jobs).toMatchObject([{ kind: "pr_checks", headSha: HEAD, prNumber: 7 }]);
        expect(jobs[0]?.requested).toBeUndefined();
      });

      it("leaves a plain review or a push, and a wait on another head, alone", async () => {
        expect(await sweep(wait)).toEqual([]);
        expect(await sweep({ ...wait, asked: true })).toEqual([]);
        expect(await sweep({ ...wait, headSha: OLD, full: true })).toEqual([]);
      });

      it("leaves a skip-labelled PR alone, and a draft whose full review nobody asked for", async () => {
        const full = { ...wait, full: true };
        expect(await sweep(full, { labels: ["skip-lgtmoose"] })).toEqual([]);
        expect(await sweep(full, { draft: true })).toEqual([]);
      });

      it("ends: a failed check's after the lookback, a pending one's a day later", async () => {
        // Now is 2026-11-14T12:00Z; the lookback is 24 hours, as is the longest wait timeout.
        for (const [state, since, queued] of [
          ["failed:test", "2026-11-13T12:00:00Z", 1],
          ["failed:test", "2026-11-13T11:59:00Z", 0],
          ["pending", "2026-11-12T12:00:00Z", 1],
          ["pending", "2026-11-12T11:59:00Z", 0],
        ] as const) {
          const jobs = await sweep({ ...wait, state, since: at(since), full: true });
          expect(jobs, `${state} since ${since}`).toHaveLength(queued);
        }
      });
    });
  });

  describe("a missed review label (review.trigger: label)", () => {
    const labelRepo = parseRepoConfig({ review: { trigger: "label" } }).review;
    const waiting = new Map([[7, recorded({ headSha: HEAD, lastReviewedSha: OLD })]]);

    it("queues a label job when the head's run didn't review and the PR has the label", async () => {
      const { deps, sent } = setup({
        pulls: [pull({ labels: ["lgtmoose:review"] })],
        records: waiting,
        review: labelRepo,
      });
      expect(await reconcile(deps)).toMatchObject({ missedLabels: 1, unreviewed: 0 });
      expect(sent).toHaveLength(1);
      expect(sent[0]?.job).toMatchObject({
        kind: "pr_labeled",
        label: "lgtmoose:review",
        headSha: HEAD,
        prNumber: 7,
      });
      expect(sent[0]?.job.botActor).toBeUndefined();
      // Once per head: the same delivery ID on every pass.
      const again = setup({
        pulls: [pull({ labels: ["lgtmoose:review"] })],
        records: waiting,
        review: labelRepo,
      });
      await reconcile(again.deps);
      expect(again.sent[0]?.dedupeId).toBe(sent[0]?.dedupeId);
    });

    it("queues nothing without the label, in auto mode, or outside the lookback", async () => {
      for (const options of [
        { pulls: [pull({ labels: ["bug"] })], review: labelRepo },
        { pulls: [pull({ labels: ["lgtmoose:review"] })], review: parseRepoConfig({}).review },
        {
          pulls: [pull({ labels: ["lgtmoose:review"], updatedAt: "2026-11-01T00:00:00Z" })],
          review: labelRepo,
        },
        // Into a skipped target, a label starts nothing.
        {
          pulls: [pull({ labels: ["lgtmoose:review"], baseRef: "staging" })],
          review: { ...labelRepo, skip_target_branches: ["staging"] },
        },
      ]) {
        const { deps, sent } = setup({ ...options, records: waiting });
        expect(await reconcile(deps)).toMatchObject({ missedLabels: 0, unreviewed: 1 });
        expect(sent).toEqual([]);
      }
    });
  });

  it("leaves drafts, skip-labelled PRs, bots' PRs and other owners alone", async () => {
    const { deps, sent } = setup({
      pulls: [
        pull({ number: 1, draft: true }),
        pull({ number: 2, labels: ["skip-lgtmoose"] }),
        pull({ number: 3, authorIsBot: true, author: "dependabot[bot]" }),
      ],
      repos: ["acme/shop", "evil/fork"],
      installations: [
        { id: 11, account: "acme" },
        { id: 12, account: "other" },
      ],
    });
    expect(await reconcile(deps)).toMatchObject({ openPullRequests: 0, missedHeads: 0 });
    expect(sent).toEqual([]);
  });

  describe("bots the deployment lists (autoReviewBots, NIC-2117)", () => {
    const agent = (overrides: Partial<OpenPull> = {}) =>
      pull({ authorIsBot: true, author: "claude[bot]", ...overrides });
    const listing = (options: Setup, bots = ["Claude[bot]"]) => {
      const context = setup(options);
      context.deps.autoReviewBots = bots;
      return context;
    };

    it("queues a listed bot's missed heads, marked as a bot's, and no other bot's", async () => {
      const { deps, sent } = listing({
        pulls: [
          agent({ number: 1 }),
          agent({ number: 2 }),
          agent({ number: 3, author: "renovate[bot]" }),
        ],
        records: new Map([[2, recorded({ headSha: OLD, lastReviewedSha: OLD })]]),
      });
      expect(await reconcile(deps)).toMatchObject({ openPullRequests: 2, missedHeads: 2 });
      expect(sent.map(({ job }) => job)).toMatchObject([
        { kind: "pr_opened", prNumber: 1, actor: "claude[bot]", botActor: true },
        { kind: "pr_updated", prNumber: 2, actor: "claude[bot]", botActor: true },
      ]);
    });

    it("queues none of its old PRs when the list is first set", async () => {
      const updatedAt = "2026-11-01T10:00:00Z";
      const { deps, sent } = listing({
        pulls: [1, 2, 3].map((number) => agent({ number, updatedAt })),
      });
      expect(await reconcile(deps)).toMatchObject({ missedHeads: 0, skippedStale: 3 });
      expect(sent).toEqual([]);
    });

    it("never queues LGTMoose's own PRs, nor any with an empty list", async () => {
      const own = listing({ pulls: [agent({ author: "lgtmoose[bot]" })] }, ["lgtmoose[bot]"]);
      const none = listing({ pulls: [agent()] }, []);
      for (const { deps, sent } of [own, none]) {
        await reconcile(deps);
        expect(sent).toEqual([]);
      }
    });

    it("doesn't take a label on its PR for a person's", async () => {
      const { deps, sent } = listing({
        pulls: [agent({ labels: ["lgtmoose:review"] })],
        records: new Map([[7, recorded({ lastReviewedSha: OLD })]]),
        review: parseRepoConfig({ review: { trigger: "label" } }).review,
      });
      expect(await reconcile(deps)).toMatchObject({ missedLabels: 0, unreviewed: 1 });
      expect(sent).toEqual([]);
    });

    it("checks its wait for CI again", async () => {
      const { deps, sent } = listing({
        pulls: [agent()],
        records: new Map([[7, recorded({ lastReviewedSha: OLD })]]),
      });
      const since = new Date("2026-11-14T10:00:00Z");
      deps.store.checksWaits = async () =>
        new Map([[7, { headSha: HEAD, since, state: "pending" }]]);
      expect(await reconcile(deps)).toMatchObject({ checksRechecked: 1 });
      expect(sent.map(({ job }) => job.kind)).toEqual(["pr_checks"]);
    });
  });

  it("syncs a drifted status label back to the recorded one", async () => {
    const { deps, synced, configReads } = setup({
      pulls: [
        pull({ number: 7, labels: ["LGTM", "bug"] }),
        pull({ number: 8, labels: ["requires changes"] }),
      ],
      records: new Map([
        [7, recorded({ statusLabel: "Requires Changes" })],
        [8, recorded({ id: "pr-2", statusLabel: "Requires Changes" })],
      ]),
    });
    expect(await reconcile(deps)).toMatchObject({ labelsResynced: 1, errors: 0 });
    // #8 already has it (labels compare without case).
    expect(synced).toEqual([{ repo: "acme/shop", number: 7, target: "Requires Changes" }]);
    // One config read for the base both PRs share.
    expect(configReads).toEqual([BASE]);
  });

  it("counts a label sync that fails as an error", async () => {
    const { deps } = setup({
      pulls: [pull({ labels: [] })],
      records: new Map([[7, recorded({ statusLabel: "LGTM" })]]),
      syncOk: false,
    });
    expect(await reconcile(deps)).toMatchObject({ labelsResynced: 0, errors: 1 });
  });

  it("leaves labels alone in shadow mode", async () => {
    const { deps, synced } = setup({
      shadow: true,
      pulls: [pull({ labels: [] })],
      records: new Map([[7, recorded({ statusLabel: "LGTM" })]]),
    });
    expect(await reconcile(deps)).toMatchObject({ labelsResynced: 0 });
    expect(synced).toEqual([]);
  });

  it("restores the record and label after a force-push back to a reviewed head", async () => {
    const posted: PostedRun = {
      runId: "run-x",
      headSha: HEAD,
      statusLabel: "LGTM",
      reviewEvent: "APPROVE",
      reviewId: 99,
      shadow: false,
    };
    const { deps, sent, restores, synced } = setup({
      pulls: [pull({ labels: ["Requires Changes"] })],
      records: new Map([
        [7, recorded({ headSha: OLD, lastReviewedSha: OLD, statusLabel: "Requires Changes" })],
      ]),
      posted,
    });
    expect(await reconcile(deps)).toMatchObject({
      statesResynced: 1,
      labelsResynced: 1,
      missedHeads: 0,
    });
    expect(restores).toEqual([{ id: "pr-1", recordedHead: OLD, run: posted }]);
    expect(synced).toEqual([{ repo: "acme/shop", number: 7, target: "LGTM" }]);
    expect(sent).toEqual([]);
  });

  it("doesn't put a shadow run's label on GitHub (NIC-1141)", async () => {
    // The record's label came from a shadow run: never on GitHub, so not synced to it.
    const recordedShadow = setup({
      pulls: [pull({ labels: ["Requires Changes"] })],
      records: new Map([[7, { ...recorded({ statusLabel: "LGTM" }), reviewLive: false }]]),
    });
    expect(await reconcile(recordedShadow.deps)).toMatchObject({ labelsResynced: 0 });
    expect(recordedShadow.synced).toEqual([]);

    // Restored to a shadow run's record: restored, but its label isn't synced either.
    const restoredShadow = setup({
      pulls: [pull({ labels: ["Requires Changes"] })],
      records: new Map([
        [7, recorded({ headSha: OLD, lastReviewedSha: OLD, statusLabel: "Requires Changes" })],
      ]),
      posted: {
        runId: "run-shadow",
        headSha: HEAD,
        statusLabel: "LGTM",
        reviewEvent: "APPROVE",
        reviewId: undefined,
        shadow: true,
      },
    });
    expect(await reconcile(restoredShadow.deps)).toMatchObject({
      statesResynced: 1,
      labelsResynced: 0,
    });
    expect(restoredShadow.synced).toEqual([]);
  });

  it("leaves the label alone when the restored run recorded none", async () => {
    const { deps, synced } = setup({
      pulls: [pull({ labels: [] })],
      records: new Map([
        [7, recorded({ headSha: OLD, lastReviewedSha: OLD, statusLabel: "Requires Changes" })],
      ]),
      posted: {
        runId: "run-old",
        headSha: HEAD,
        statusLabel: undefined,
        reviewEvent: undefined,
        reviewId: undefined,
      },
    });
    expect(await reconcile(deps)).toMatchObject({ statesResynced: 1, labelsResynced: 0 });
    expect(synced).toEqual([]);
  });

  it("syncs no label when the record changed meanwhile", async () => {
    const { deps, synced } = setup({
      pulls: [pull({ labels: [] })],
      records: new Map([[7, recorded({ headSha: OLD, lastReviewedSha: OLD })]]),
      posted: {
        runId: "run-x",
        headSha: HEAD,
        statusLabel: "LGTM",
        reviewEvent: undefined,
        reviewId: undefined,
      },
      restored: false,
    });
    expect(await reconcile(deps)).toMatchObject({ statesResynced: 0, labelsResynced: 0 });
    expect(synced).toEqual([]);
  });

  it("queues a comment job for a human comment newer than the record", async () => {
    const { deps, sent } = setup({
      records: new Map([[7, recorded({ commentsThrough: new Date("2026-11-14T09:00:00Z") })]]),
      comments: [
        { id: 555, kind: "review_comment", author: "alice", createdAt: "2026-11-14T09:30:00Z" },
      ],
    });
    expect(await reconcile(deps)).toMatchObject({ missedComments: 1 });
    expect(sent[0]?.job).toMatchObject({
      kind: "review_comment",
      commentId: 555,
      actor: "alice",
      prNumber: 7,
    });
  });

  describe("a PR none of whose comments was handled (NIC-2527)", () => {
    const comment: HumanComment = {
      id: 555,
      kind: "comment",
      author: "alice",
      createdAt: "2026-11-14T09:30:00Z",
    };

    /** A sweep at 12:00 with a 24-hour lookback, and the times comments were read since. */
    async function sweep(record: Partial<RecordedPull>, options: Setup = {}, lookbackMs?: number) {
      const context = setup({
        records: new Map([[7, recorded(record)]]),
        ...options,
      });
      const since: string[] = [];
      context.github.humanComments = async (_repo, _number, after) => {
        since.push(after.toISOString());
        return [comment];
      };
      if (lookbackMs !== undefined) context.deps.lookbackMs = lookbackMs;
      const counts = await reconcile(context.deps);
      expect(counts.errors).toBe(0);
      return { since, counts, comments: context.sent.filter(({ job }) => job.commentId === 555) };
    }

    it("queues one written since the PR was recorded, as a handled PR's", async () => {
      const recordedAt = new Date("2026-11-14T09:00:00Z");
      const { since, counts, comments } = await sweep({ recordedAt });
      expect(since).toEqual(["2026-11-14T09:00:00.000Z"]);
      expect(counts).toMatchObject({ missedComments: 1 });
      const handled = await sweep({ recordedAt, commentsThrough: recordedAt });
      expect(comments).toHaveLength(1);
      expect(comments).toEqual(handled.comments);
    });

    it("reads no further back than the lookback window on a PR recorded before it", async () => {
      const { since } = await sweep({ recordedAt: new Date("2026-10-01T00:00:00Z") });
      expect(since).toEqual(["2026-11-13T12:00:00.000Z"]);
    });

    it("goes by the time comments were handled through once there is one", async () => {
      const recordedAt = new Date("2026-11-14T09:00:00Z");
      const commentsThrough = new Date("2026-11-14T08:00:00Z");
      expect((await sweep({ recordedAt, commentsThrough })).since).toEqual([
        "2026-11-14T08:00:00.000Z",
      ]);
    });

    it("stops looking for one its job always failed on after the lookback window (NIC-2542)", async () => {
      const handled = {
        recordedAt: new Date("2026-10-01T00:00:00Z"),
        commentsThrough: new Date("2026-10-02T00:00:00Z"),
      };
      expect((await sweep(handled)).since).toEqual(["2026-11-13T12:00:00.000Z"]);
      expect((await sweep(handled, {}, LOOKBACK_UNKNOWN)).since).toEqual([]);
    });

    it("asks GitHub nothing for a PR not updated since", async () => {
      const recordedAt = new Date("2026-11-14T10:00:00Z");
      expect((await sweep({ recordedAt })).since).toEqual([]);
      const stale = { pulls: [pull({ updatedAt: "2026-11-13T12:00:00Z" })] };
      const old = { recordedAt: new Date("2026-10-01T00:00:00Z") };
      expect((await sweep(old, stale)).since).toEqual([]);
    });

    it("asks nothing without the time it was recorded, or with an invalid lookback", async () => {
      expect((await sweep({})).since).toEqual([]);
      const recordedAt = new Date("2026-11-14T09:00:00Z");
      expect((await sweep({ recordedAt }, {}, LOOKBACK_UNKNOWN)).since).toEqual([]);
    });

    it("reads a draft's too, and none of a skip-labelled PR or an unlisted bot's", async () => {
      const recordedAt = new Date("2026-11-14T09:00:00Z");
      const read = async (overrides: Partial<OpenPull>) =>
        (await sweep({ recordedAt }, { pulls: [pull(overrides)] })).comments.length;
      expect(await read({ draft: true })).toBe(1);
      expect(await read({ labels: ["skip-lgtmoose"] })).toBe(0);
      expect(await read({ author: "renovate[bot]", authorIsBot: true })).toBe(0);
    });

    it("queues only the review of a PR opened during the outage, never recorded", async () => {
      const { since, counts } = await sweep({}, { records: new Map() });
      expect(since).toEqual([]);
      expect(counts).toMatchObject({ missedHeads: 1, missedComments: 0 });
    });
  });

  describe("several missed comments (NIC-2533)", () => {
    /** `count` comments, one each second but where `same` names the one a comment is written with. */
    const talk = (count: number, same: Record<number, number> = {}): HumanComment[] =>
      Array.from({ length: count }, (_, i) => ({
        id: i + 1,
        kind: "comment",
        author: "alice",
        createdAt: new Date(Date.UTC(2026, 10, 14, 9, 30, same[i + 1] ?? i + 1)).toISOString(),
      }));
    const missed = (comments: HumanComment[]) =>
      setup({
        records: new Map([[7, recorded({ commentsThrough: new Date("2026-11-14T09:00:00Z") })]]),
        comments,
      });
    const ids = (sent: { job: ReviewJob }[]) => sent.map(({ job }) => job.commentId);
    const upTo = (count: number) => Array.from({ length: count }, (_, i) => i + 1);

    it("queues each, in the order given, in the PR's message group", async () => {
      const { deps, sent } = missed(talk(3));
      expect(await reconcile(deps)).toMatchObject({ missedComments: 3, errors: 0 });
      expect(ids(sent)).toEqual([1, 2, 3]);
      expect(new Set(sent.map(({ groupId }) => groupId))).toEqual(new Set(["acme/shop#7"]));
      expect(new Set(sent.map(({ dedupeId }) => dedupeId)).size).toBe(3);
    });

    it("leaves the newest past the limit for the next sweep", async () => {
      const { deps, sent } = missed(talk(MAX_COMMENTS_QUEUED + 5));
      expect(await reconcile(deps)).toMatchObject({ missedComments: MAX_COMMENTS_QUEUED });
      expect(ids(sent)).toEqual(upTo(MAX_COMMENTS_QUEUED));
    });

    it("queues those written in the same second as the last one within the limit too", async () => {
      const [last, next] = [MAX_COMMENTS_QUEUED, MAX_COMMENTS_QUEUED + 1];
      const { deps, sent } = missed(talk(next + 3, { [next]: last }));
      await reconcile(deps);
      expect(ids(sent)).toEqual(upTo(next));
    });

    it("queues none after one it couldn't queue", async () => {
      const { deps, sent } = missed(talk(3));
      const send = deps.queue.send.bind(deps.queue);
      deps.queue.send = async (job, options) => {
        if (job.commentId === 2) throw new Error("throttled");
        await send(job, options);
      };
      expect(await reconcile(deps)).toMatchObject({ missedComments: 1, errors: 1 });
      expect(ids(sent)).toEqual([1]);
    });
  });

  it("asks again for a run for a reply no run judged, once per attempt", async () => {
    const { deps, sent } = setup({ records: new Map([[7, recorded()]]) });
    let waiting: { id: string; attempts: number } | undefined = { id: "r-1", attempts: 1 };
    deps.store.pendingReply = async () => waiting;
    expect(await reconcile(deps)).toMatchObject({ pendingReplies: 1 });
    const replies = sent.filter((entry) => entry.job.requested === "replies");
    expect(replies).toMatchObject([
      {
        job: {
          kind: "pr_updated",
          requested: "replies",
          deliveryId: reconcileDeliveryId("acme/shop#7:replies:r-1:1"),
          prNumber: 7,
        },
        groupId: "acme/shop#7",
      },
    ]);
    waiting = undefined;
    expect(await reconcile(deps)).toMatchObject({ pendingReplies: 0 });
  });

  it("asks for a run for explains for an explain no run answered", async () => {
    const { deps, sent } = setup({ records: new Map([[7, recorded()]]) });
    deps.store.pendingReply = async () => ({ id: "r-2", attempts: 0, kind: "explain_pr" });
    await reconcile(deps);
    expect(sent.filter((entry) => entry.job.requested === "explain")).toMatchObject([
      { job: { deliveryId: reconcileDeliveryId("acme/shop#7:explain:r-2:0") } },
    ]);
  });

  it("counts a repository it can't read as an error and goes on", async () => {
    const { deps } = setup({ failPulls: true, repos: ["acme/a", "acme/b"] });
    expect(await reconcile(deps)).toMatchObject({ errors: 2 });
  });
});

describe("a pull request's check that fails (NIC-2378)", () => {
  const boom = () => Promise.reject(new Error("502"));

  /** A PR with a reply, a comment and a full review waiting, whose head was reviewed or not. */
  function waiting(reviewed: boolean) {
    const context = setup({
      records: new Map([
        [
          7,
          recorded({
            lastReviewedSha: reviewed ? HEAD : OLD,
            statusLabel: "LGTM",
            commentsThrough: new Date("2026-11-14T09:00:00Z"),
          }),
        ],
      ]),
      comments: [{ id: 555, kind: "comment", author: "alice", createdAt: "2026-11-14T09:30:00Z" }],
    });
    const { store } = context.deps;
    store.pendingReply = async () => ({ id: "r-1", attempts: 0 });
    store.heldForFullReview = async () => new Map([[7, HEAD]]);
    store.baseBefore = async () => ({ runId: "run-1", baseSha: OLD });
    context.github.mergeBase = async () => undefined;
    return context;
  }
  const all = { missedBases: 1, labelsResynced: 1, pendingReplies: 1, missedComments: 1 };

  it("queues everything with none failing", async () => {
    const counts = await reconcile(waiting(true).deps);
    expect(counts).toMatchObject({ ...all, fullReviewsQueued: 1, errors: 0 });
  });

  it.each([
    ["mergeBase", "missed base", { missedBases: 0, pendingReplies: 0 }],
    ["statusLabels", "status label", { labelsResynced: 0 }],
    ["humanComments", "missed comment", { missedComments: 0 }],
  ] as const)("counts a %s that throws once and does the others", async (read, check, not) => {
    const { deps, github, logs } = waiting(true);
    const checks: unknown[] = [];
    deps.log = (message, fields) => {
      if (fields?.check !== undefined) checks.push(fields.check);
      logs.push(message);
    };
    github[read] = boom;
    const counts = await reconcile(deps);
    expect(counts).toMatchObject({ ...all, fullReviewsQueued: 1, ...not, errors: 1 });
    expect(logs.filter((log) => log.endsWith("failed"))).toHaveLength(1);
    expect(checks).toEqual([check]);
  });

  it("goes on past review settings it can't read, with the head still unreviewed", async () => {
    const { deps, github } = waiting(false);
    github.reviewSettings = boom;
    deps.store.heldForFullReview = async () => new Map();
    const counts = await reconcile(deps);
    expect(counts).toMatchObject({ unreviewed: 1, pendingReplies: 1, missedComments: 1 });
    expect(counts).toMatchObject({ missedLabels: 0, errors: 1 });
  });

  it("still queues the review that waits for credentials, not a run for its replies", async () => {
    const { deps, github, sent } = waiting(true);
    github.statusLabels = boom;
    deps.store.heldForFullReview = async () => new Map();
    deps.store.waitingOnCredentials = async () =>
      new Map([
        [7, { runId: "run-2", headSha: HEAD, authorId: 1, since: new Date(), waitsFor: "review" }],
      ]);
    deps.credentials = { personalIds: ["claude"], lookup: { stored: async () => ["claude"] } };
    expect(await reconcile(deps)).toMatchObject({ credentialsAdded: 1, errors: 1 });
    expect(sent.some(({ job }) => job.requested === "replies")).toBe(false);
  });
});

describe("a reply a spend cap turned away (NIC-2389)", () => {
  /** The executions named after the runs asked for by a sweep at each of `times`. */
  async function sweeps(waiting: { capped?: boolean; kind?: string }, times: string[]) {
    const { deps, sent } = setup({ records: new Map([[7, recorded()]]) });
    deps.store.pendingReply = async () => ({ id: "r-1", attempts: 0, ...waiting });
    for (const time of times) {
      deps.now = () => new Date(time);
      await reconcile(deps);
    }
    for (const { job, dedupeId } of sent) expect(dedupeId).toBe(job.deliveryId);
    return new Set(sent.map(({ job }) => executionName("acme/shop", 7, HEAD, job.deliveryId)));
  }
  const day = (n: number) => [`2026-11-${n}T00:10:00Z`, `2026-11-${n}T23:40:00Z`];

  it.each(["reply", "explain"])("starts one run a UTC day while capped (%s)", async (kind) => {
    expect((await sweeps({ capped: true, kind }, day(29))).size).toBe(1);
    const reset = [...day(29), ...day(30), "2026-12-01T00:10:00Z"];
    expect((await sweeps({ capped: true, kind }, reset)).size).toBe(3);
  });

  it("starts one run in all for a reply no cap keeps waiting", async () => {
    expect((await sweeps({}, [...day(14), ...day(15), ...day(16)])).size).toBe(1);
  });
});

describe("labelDrifted", () => {
  it("is false only for exactly the target among the status labels", () => {
    expect(labelDrifted(["lgtm", "bug"], "LGTM", STATUS)).toBe(false);
    expect(labelDrifted([], "LGTM", STATUS)).toBe(true);
    expect(labelDrifted(["LGTM", "Requires Changes"], "LGTM", STATUS)).toBe(true);
    expect(labelDrifted(["Ready for Review"], "LGTM", STATUS)).toBe(true);
  });
});

describe("PRs turned away for their author's credentials", () => {
  const waiting = (overrides: Partial<CredentialsWaitRow> = {}): CredentialsWaitRow => ({
    runId: "run-1",
    headSha: HEAD,
    authorId: 583231,
    since: new Date("2026-11-14T09:00:00Z"),
    waitsFor: "review",
    ...overrides,
  });

  function gated(
    stored: string[] | "fails",
    rows: Map<number, CredentialsWaitRow>,
    pulls?: OpenPull[],
    lastReviewedSha = OLD,
    review?: RepoConfig["review"],
  ) {
    const context = setup({
      ...(review === undefined ? {} : { review }),
      records: new Map(
        (pulls ?? [pull()]).map((p) => [
          p.number,
          recorded({ id: `pr-${p.number}`, headSha: p.headSha, lastReviewedSha }),
        ]),
      ),
      ...(pulls === undefined ? {} : { pulls }),
    });
    const lookups: number[] = [];
    const asked: number[][] = [];
    context.deps.store.waitingOnCredentials = async (_repo, numbers) => {
      asked.push([...numbers]);
      return rows;
    };
    context.deps.credentials = {
      personalIds: ["claude", "codex"],
      lookup: {
        async stored(userId, ids) {
          lookups.push(userId);
          if (stored === "fails") throw new Error("Rate exceeded");
          return ids.filter((id) => stored.includes(id));
        },
      },
    };
    return { ...context, lookups, asked };
  }

  it("asks only about the open PRs it checks", async () => {
    const pulls = [pull({ number: 7 }), pull({ number: 8 })];
    const { deps, asked } = gated([], new Map(), pulls);
    await reconcile(deps);
    expect(asked).toEqual([[7, 8]]);
  });

  it("doesn't ask again for replies a credential-less author's run was turned away for", async () => {
    // A reviewed PR whose run for replies the gate turned away (`conversation_credentials`).
    const replies = new Map([[7, waiting({ waitsFor: "replies" })]]);
    for (const kind of [undefined, "explain_pr"]) {
      const none = gated([], replies, [pull({ number: 7 })], HEAD);
      none.deps.store.pendingReply = async () => ({
        id: "r-1",
        attempts: 0,
        ...(kind === undefined ? {} : { kind }),
      });
      // Sweep after sweep: no run that the gate would turn away again.
      for (let sweep = 0; sweep < 3; sweep += 1) {
        expect(await reconcile(none.deps)).toMatchObject({
          pendingReplies: 0,
          credentialsAdded: 0,
        });
      }
      expect(none.sent).toEqual([]);
      // Once the author stores one: a run for them, once per turned-away run.
      const stored = gated(["claude"], replies, [pull({ number: 7 })], HEAD);
      stored.deps.store.pendingReply = async () => ({
        id: "r-1",
        attempts: 0,
        ...(kind === undefined ? {} : { kind }),
      });
      // Its own count: no review was queued.
      expect(await reconcile(stored.deps)).toMatchObject({
        credentialsAdded: 0,
        credentialsRepliesQueued: 1,
      });
      expect(stored.logs).toContain(
        "reconcile: queued a run for replies whose author added credentials",
      );
      const requested = kind === undefined ? "replies" : "explain";
      const deliveryId = reconcileDeliveryId(`acme/shop#7:credentials:run-1:${requested}`);
      expect(stored.sent).toEqual([
        expect.objectContaining({ job: expect.objectContaining({ requested, deliveryId }) }),
      ]);
      expect(stored.sent[0]?.job).not.toHaveProperty("credentialsAdded");
    }
    // Nothing stored: a PR whose replies alone wait isn't counted unreviewed.
    const quiet = gated([], replies, [pull({ number: 7 })], HEAD);
    quiet.deps.store.pendingReply = async () => ({ id: "r-1", attempts: 0 });
    expect(await reconcile(quiet.deps)).toMatchObject({ unreviewed: 0, pendingReplies: 0 });
    // A review row on a head that has been reviewed is a base change's (NIC-2363): its review is
    // queued, and answers the replies.
    for (const stored of [[], ["claude"]]) {
      const reviewed = gated(stored, new Map([[7, waiting()]]), [pull({ number: 7 })], HEAD);
      reviewed.deps.store.pendingReply = async () => ({ id: "r-1", attempts: 0 });
      await reconcile(reviewed.deps);
      expect(reviewed.sent.map((sent) => sent.job.requested)).toEqual(
        stored.length === 0 ? [] : [undefined],
      );
      expect(reviewed.sent.every(({ job }) => job.credentialsAdded === true)).toBe(true);
    }
    // No author ID to look them up by: asked for as before.
    const unknown = gated(
      ["claude"],
      new Map([[7, waiting({ waitsFor: "replies", authorId: undefined })]]),
      [pull({ number: 7 })],
      HEAD,
    );
    unknown.deps.store.pendingReply = async () => ({ id: "r-1", attempts: 0 });
    expect(await reconcile(unknown.deps)).toMatchObject({ pendingReplies: 1 });
    // Replies on a PR whose review waits: only the review, which answers them.
    const review = gated(["claude"], new Map([[7, waiting()]]));
    review.deps.store.pendingReply = async () => ({ id: "r-1", attempts: 0 });
    expect(await reconcile(review.deps)).toMatchObject({ pendingReplies: 0, credentialsAdded: 1 });
    expect(review.sent).toEqual([
      expect.objectContaining({ job: expect.objectContaining({ credentialsAdded: true }) }),
    ]);
  });

  it("queues a review once the author has stored a credential, once per turned-away run", async () => {
    const { deps, sent, lookups } = gated(["codex"], new Map([[7, waiting()]]));
    expect(await reconcile(deps)).toMatchObject({ credentialsAdded: 1, unreviewed: 0, errors: 0 });
    expect(lookups).toEqual([583231]);
    const deliveryId = reconcileDeliveryId(`acme/shop#7:credentials:run-1`);
    expect(sent).toEqual([
      {
        job: expect.objectContaining({
          kind: "pr_updated",
          credentialsAdded: true,
          headSha: HEAD,
          deliveryId,
        }),
        groupId: "acme/shop#7",
        dedupeId: deliveryId,
      },
    ]);
  });

  it("queues the review as the turned-away run's job was: a full review stays full", async () => {
    const cases: [Partial<CredentialsWaitRow>, Record<string, unknown>][] = [
      [
        { kind: "pr_updated", requested: "full_review" },
        { kind: "pr_updated", requested: "full_review" },
      ],
      [
        { kind: "pr_updated", requested: "review" },
        { kind: "pr_updated", requested: "review" },
      ],
      // A label still runs on a paused PR.
      [{ kind: "pr_labeled" }, { kind: "pr_labeled" }],
      // A run for replies gated as a review: the review, which answers them.
      [{ kind: "pr_updated", requested: "replies" }, { kind: "pr_updated" }],
      [{ kind: "pr_opened" }, { kind: "pr_updated" }],
    ];
    for (const [row, job] of cases) {
      const { deps, sent } = gated(["codex"], new Map([[7, waiting(row)]]));
      expect(await reconcile(deps)).toMatchObject({ credentialsAdded: 1 });
      expect(sent[0]?.job).toMatchObject({ ...job, credentialsAdded: true });
      if (job.requested === undefined) expect(sent[0]?.job).not.toHaveProperty("requested");
    }
  });

  it("hands a label review's wait to its trigger gate when the label came off, unless label_once took it", async () => {
    const labelRepo = parseRepoConfig({ review: { trigger: "label" } }).review;
    const once = parseRepoConfig({ review: { trigger: "label", label_once: true } }).review;
    const bare = [pull()];
    const labelled = [pull({ labels: ["lgtmoose:review"] })];
    const rows = () => new Map([[7, waiting({ kind: "pr_labeled" })]]);
    // The label is gone: the job is queued anyway, for its trigger gate to turn away with the
    // waiting-for-label check run, and the wait is stamped so it's never queued again.
    for (const stored of [["codex"], [], "fails"] as const) {
      const gone = gated(stored === "fails" ? "fails" : [...stored], rows(), bare, OLD, labelRepo);
      const stamped: string[] = [];
      gone.deps.store.credentialsRequeued = async (runId) => {
        stamped.push(runId);
      };
      // Whether or not the author stored one, or could be looked up.
      expect(await reconcile(gone.deps)).toMatchObject({ credentialsAdded: 0, unreviewed: 0 });
      expect(gone.sent.map((s) => s.job)).toEqual([
        expect.objectContaining({ kind: "pr_labeled", labelGone: true }),
      ]);
      expect(stamped).toEqual(["run-1"]);
      expect(gone.logs).toContain(
        "reconcile: queued a credentials wait whose review label is gone",
      );
    }
    // A push that ran while the PR carried it, likewise.
    const push = gated([], new Map([[7, waiting({ kind: "pr_updated" })]]), bare, OLD, labelRepo);
    await reconcile(push.deps);
    // As a label job, so the dispatcher starts it on a paused PR too, for its gate to turn away.
    expect(push.sent.map((s) => s.job)).toEqual([
      expect.objectContaining({ kind: "pr_labeled", labelGone: true }),
    ]);
    // Never as a review that passed its gate: a label added back before the run doesn't start one.
    expect(push.sent[0]!.job).not.toHaveProperty("credentialsAdded");
    expect(runsWhenPaused(push.sent[0]!.job)).toBe(true);
    // The label check failing, for an author with nothing stored: still unreviewed, no error.
    const unread = gated([], rows(), bare, OLD, labelRepo);
    unread.github.reviewSettings = async () => {
      throw new Error("config not read");
    };
    expect(await reconcile(unread.deps)).toMatchObject({ unreviewed: 1, errors: 0 });
    expect(unread.sent).toEqual([]);
    // With one stored, an error: left for the next reconcile.
    const stored = gated(["codex"], rows(), bare, OLD, labelRepo);
    stored.github.reviewSettings = async () => {
      throw new Error("config not read");
    };
    expect(await reconcile(stored.deps)).toMatchObject({ credentialsAdded: 0, errors: 1 });
    expect(stored.sent).toEqual([]);
    // Still on, but nothing stored: it still waits on credentials.
    const waits = gated([], rows(), labelled, OLD, labelRepo);
    expect(await reconcile(waits.deps)).toMatchObject({ unreviewed: 1 });
    expect(waits.sent).toEqual([]);
    // Still on: queued.
    const still = gated(["codex"], rows(), labelled, OLD, labelRepo);
    expect(await reconcile(still.deps)).toMatchObject({ credentialsAdded: 1 });
    // label_once took it off when the run passed its trigger: queued all the same.
    const used = gated(["codex"], rows(), bare, OLD, once);
    expect(await reconcile(used.deps)).toMatchObject({ credentialsAdded: 1 });
    // A review command needs no label.
    const asked = gated(
      ["codex"],
      new Map([[7, waiting({ kind: "pr_updated", requested: "review" })]]),
      bare,
      OLD,
      labelRepo,
    );
    expect(await reconcile(asked.deps)).toMatchObject({ credentialsAdded: 1 });
  });

  it("queues a requested review as whoever asked, and a run for replies as the author", async () => {
    const { deps, sent } = gated(
      ["codex"],
      new Map([[7, waiting({ kind: "pr_updated", requested: "review", actor: "lead" })]]),
    );
    await reconcile(deps);
    expect(sent[0]?.job).toMatchObject({ requested: "review", actor: "lead" });
    // A row from before the actor was kept: the author, as before.
    const old = gated(["codex"], new Map([[7, waiting({ kind: "pr_updated" })]]));
    await reconcile(old.deps);
    expect(old.sent[0]?.job).toMatchObject({ actor: "dev" });
  });

  it("records the turned-away run as queued, so a dropped job isn't queued every reconcile", async () => {
    const rows = new Map([[7, waiting({ kind: "pr_updated" })]]);
    const { deps, sent } = gated(["codex"], rows);
    const queued: string[] = [];
    // As the store does: a run queued for waits no more.
    deps.store.credentialsRequeued = async (runId) => {
      queued.push(runId);
      for (const [n, row] of rows) if (row.runId === runId) rows.delete(n);
    };
    expect(await reconcile(deps)).toMatchObject({ credentialsAdded: 1 });
    expect(queued).toEqual(["run-1"]);
    // The dispatcher dropped it (a paused PR): the next reconcile doesn't queue it again.
    expect(await reconcile(deps)).toMatchObject({ credentialsAdded: 0 });
    expect(sent).toHaveLength(1);
  });

  it("counts the job queued when its record can't be written, and sends it again as the same delivery", async () => {
    const first = gated(["codex"], new Map([[7, waiting()]]));
    first.deps.store.credentialsRequeued = async () => {
      throw new Error("connection reset");
    };
    expect(await reconcile(first.deps)).toMatchObject({ credentialsAdded: 1, errors: 1 });
    expect(first.logs).toContain("reconcile: queued run not recorded");
    // Still waiting next time, after a push: the same delivery ID, so the dispatcher starts no
    // second run for the turned-away run on a head it already started one for.
    const again = gated(["codex"], new Map([[7, waiting()]]));
    await reconcile(again.deps);
    expect(again.sent[0]?.dedupeId).toBe(first.sent[0]?.dedupeId);
  });

  it("queues the review on the head a trigger carried the wait to", async () => {
    // Turned away for credentials on OLD, then a push to HEAD its trigger turned away (under
    // `label_once`, the label was used up): the wait carries to HEAD.
    const carried = gated(["codex"], new Map([[7, waiting({ headSha: OLD, carriedTo: HEAD })]]));
    expect(await reconcile(carried.deps)).toMatchObject({ credentialsAdded: 1 });
    expect(carried.sent[0]?.job).toMatchObject({ headSha: HEAD, credentialsAdded: true });
    // Without it, a wait on another head is left alone.
    const moved = gated(["codex"], new Map([[7, waiting({ headSha: OLD })]]));
    expect(await reconcile(moved.deps)).toMatchObject({ credentialsAdded: 0 });
  });

  it("doesn't ask again every sweep for replies on a PR whose carried wait has nothing stored", async () => {
    // label_once → a push its trigger turned away → a run for replies turned away on that head:
    // the review still waits, carried to HEAD, and its replies wait with it.
    for (let sweep = 0; sweep < 2; sweep += 1) {
      const none = gated([], new Map([[7, waiting({ headSha: OLD, carriedTo: HEAD })]]));
      none.deps.store.pendingReply = async () => ({ id: "r-1", attempts: 0 });
      expect(await reconcile(none.deps)).toMatchObject({
        pendingReplies: 0,
        credentialsAdded: 0,
        unreviewed: 1,
      });
      expect(none.sent).toEqual([]);
    }
    // Once they store one: the review, which answers them.
    const stored = gated(["codex"], new Map([[7, waiting({ headSha: OLD, carriedTo: HEAD })]]));
    stored.deps.store.pendingReply = async () => ({ id: "r-1", attempts: 0 });
    expect(await reconcile(stored.deps)).toMatchObject({ credentialsAdded: 1, pendingReplies: 0 });
    expect(stored.sent.map((sent) => sent.job.requested)).toEqual([undefined]);
  });

  it("queues nothing while the author has none, or for another head", async () => {
    const none = gated([], new Map([[7, waiting()]]));
    expect(await reconcile(none.deps)).toMatchObject({ credentialsAdded: 0, unreviewed: 1 });
    expect(none.sent).toEqual([]);
    const moved = gated(["claude"], new Map([[7, waiting({ headSha: OLD })]]));
    expect(await reconcile(moved.deps)).toMatchObject({ credentialsAdded: 0 });
    expect(moved.lookups).toEqual([]);
  });

  it("counts a lookup that fails and queues nothing", async () => {
    const { deps, sent, logs } = gated("fails", new Map([[7, waiting()]]));
    // Not counted unreviewed: whether it still waits isn't known.
    expect(await reconcile(deps)).toMatchObject({ credentialsAdded: 0, errors: 1, unreviewed: 0 });
    expect(sent).toEqual([]);
    expect(logs).toContain("reconcile: author credentials not looked up");
  });

  it("looks up at most MAX_CREDENTIAL_LOOKUPS authors per reconcile", async () => {
    const pulls = Array.from({ length: MAX_CREDENTIAL_LOOKUPS + 5 }, (_, i) =>
      pull({ number: i + 1 }),
    );
    const rows = new Map(
      pulls.map((p) => [
        p.number,
        waiting({ runId: `run-${p.number}`, authorId: 1000 + p.number }),
      ]),
    );
    const { deps, lookups } = gated(["claude"], rows, pulls);
    deps.random = () => 0;
    // Those past the budget aren't looked up: like a failed lookup, they aren't known to wait,
    // so they aren't counted unreviewed.
    expect(await reconcile(deps)).toMatchObject({
      credentialsAdded: MAX_CREDENTIAL_LOOKUPS,
      unreviewed: 0,
    });
    expect(lookups).toHaveLength(MAX_CREDENTIAL_LOOKUPS);
  });

  it("starts from another author each reconcile, so those past the budget are reached", async () => {
    const total = MAX_CREDENTIAL_LOOKUPS + 5;
    const pulls = Array.from({ length: total }, (_, i) => pull({ number: i + 1 }));
    const rows = new Map(
      pulls.map((p) => [
        p.number,
        waiting({ runId: `run-${p.number}`, authorId: 1000 + p.number }),
      ]),
    );
    // Nothing stored yet: each reconcile looks its authors up again.
    const { deps, lookups } = gated([], rows, pulls);
    deps.random = () => 0;
    await reconcile(deps);
    expect(lookups).not.toContain(1000 + total);
    lookups.length = 0;
    // Started past the first ones: the last authors are looked up, wrapping round to the first.
    deps.random = () => 0.9;
    await reconcile(deps);
    expect(lookups).toHaveLength(MAX_CREDENTIAL_LOOKUPS);
    expect(lookups[0]).toBe(1000 + Math.floor(0.9 * total) + 1);
    expect(lookups).toContain(1000 + total);
    expect(lookups).toContain(1001);
  });

  it("looks an author up once however many of their PRs wait", async () => {
    const pulls = [pull({ number: 7 }), pull({ number: 8 })];
    const rows = new Map(pulls.map((p) => [p.number, waiting({ runId: `run-${p.number}` })]));
    const { deps, lookups, sent } = gated(["claude"], rows, pulls);
    expect(await reconcile(deps)).toMatchObject({ credentialsAdded: 2 });
    expect(lookups).toEqual([583231]);
    expect(sent).toHaveLength(2);
  });

  it("counts a head the gate turned away as a bot's or a fork's as handled", async () => {
    const labelRepo = parseRepoConfig({ review: { trigger: "label" } }).review;
    const forked = () => {
      const context = setup({
        pulls: [pull({ labels: ["lgtmoose:review"] })],
        records: new Map([[7, recorded({ headSha: HEAD, lastReviewedSha: OLD })]]),
        review: labelRepo,
      });
      context.deps.credentials = {
        personalIds: ["claude"],
        lookup: {
          async stored() {
            return [];
          },
        },
      };
      return context;
    };
    // Turned away on this head: not unreviewed, and its label doesn't queue it again.
    const skipped = forked();
    const asked: number[][] = [];
    skipped.deps.store.skippedHeads = async (_repo, numbers) => {
      asked.push([...numbers]);
      return new Map([[7, HEAD]]);
    };
    expect(await reconcile(skipped.deps)).toMatchObject({ unreviewed: 0, missedLabels: 0 });
    expect(skipped.sent).toEqual([]);
    expect(asked).toEqual([[7]]);
    // On an older head: the new one is checked as any.
    const older = forked();
    older.deps.store.skippedHeads = async () => new Map([[7, OLD]]);
    expect(await reconcile(older.deps)).toMatchObject({ missedLabels: 1 });
  });

  it("looks nothing up without personal providers", async () => {
    const context = setup({ records: new Map([[7, recorded({ lastReviewedSha: OLD })]]) });
    context.deps.store.waitingOnCredentials = async () => {
      throw new Error("not read without personal providers");
    };
    context.deps.store.skippedHeads = async () => {
      throw new Error("not read without personal providers");
    };
    expect(await reconcile(context.deps)).toMatchObject({ credentialsAdded: 0, errors: 0 });
  });
});

describe("PRs out of review", () => {
  it("reads only the open PRs' records, and none for a repository with no open PR", async () => {
    const context = setup({ pulls: [] });
    const reads: (readonly number[] | undefined)[] = [];
    const read = async (_repo: string, numbers?: readonly number[]) => {
      reads.push(numbers);
      return new Map<number, RecordedPull>();
    };
    context.deps.store.pullRequests = read;
    context.deps.store.markOutOfReview = async () => undefined;
    await reconcile(context.deps);
    expect(reads).toEqual([]);
    const some = setup({ pulls: [pull({ number: 3 }), pull({ number: 5, draft: true })] });
    some.deps.store.pullRequests = read;
    some.deps.store.markOutOfReview = async () => undefined;
    await reconcile(some.deps);
    expect(reads).toEqual([[3, 5]]);
  });

  /** Gives `context` a store whose closed candidates are `candidates`, and records its writes. */
  function withClosed(context: ReturnType<typeof setup>, candidates: number[]) {
    const asked: [string, readonly number[], number][] = [];
    const marks: ({ numbers: number[] } | { except: number[] })[] = [];
    context.deps.store.closedCandidates = async (repo, open, limit) => {
      asked.push([repo, open, limit]);
      return candidates.slice(0, limit);
    };
    context.deps.store.markClosedOutOfReview = async (_repo, which) => {
      marks.push(
        "numbers" in which ? { numbers: [...which.numbers] } : { except: [...which.except] },
      );
      return 1;
    };
    return { asked, marks };
  }

  it("clears the close of the PRs GitHub lists as open, with no other read and nothing queued", async () => {
    const reviewed = { headSha: HEAD, lastReviewedSha: HEAD };
    const pulls = [pull({ number: 3 }), pull({ number: 4, draft: true })];
    const sweep = async (turnedOff = new Set<string>(), fail = false) => {
      const records = new Map([
        [3, recorded({ id: "pr-3", ...reviewed })],
        [4, recorded({ id: "pr-4", ...reviewed })],
      ]);
      const context = setup({ pulls, records });
      const asked: [string, number[]][] = [];
      context.deps.store.clearClosed = async (repo, open) => {
        asked.push([repo, open.map(({ number }) => number)]);
        if (fail) throw new Error("db down");
        return 2;
      };
      const counts = await reconcile({ ...context.deps, turnedOff });
      return { ...context, asked, counts };
    };
    const on = await sweep();
    expect(on.asked).toEqual([["acme/shop", [3, 4]]]);
    expect([on.sent, on.stateReads]).toEqual([[], []]);
    expect(on.counts).toMatchObject({ errors: 0 });
    // In a repository turned off too: it's a record, not a review.
    expect((await sweep(new Set(["acme/shop"]))).asked).toEqual(on.asked);
    // A write that fails is counted, and the sweep goes on.
    expect((await sweep(new Set(), true)).counts).toMatchObject({ openPullRequests: 1, errors: 1 });
  });

  it("clears no close when the open list wasn't read, or is empty", async () => {
    const asked: unknown[] = [];
    const clearClosed = async (repo: string) => asked.push(repo);
    const failing = setup({ pulls: [pull({ number: 3 })] });
    failing.deps.store.clearClosed = clearClosed;
    failing.github.openPulls = async () => {
      throw new Error("rate limited");
    };
    expect(await reconcile(failing.deps)).toMatchObject({ errors: 1 });
    const empty = setup({ pulls: [] });
    empty.deps.store.clearClosed = clearClosed;
    await reconcile(empty.deps);
    expect(asked).toEqual([]);
  });

  it("records closed PRs in one write per repository, once each is read as closed", async () => {
    const context = setup({ pulls: [pull({ number: 3 }), pull({ number: 4 })] });
    const some = withClosed(context, [1, 2]);
    await reconcile(context.deps);
    expect(some.asked).toEqual([["acme/shop", [3, 4], MAX_CLOSED_CHECKS + 1]]);
    expect(context.stateReads).toEqual([1, 2]);
    expect(some.marks).toEqual([{ numbers: [1, 2] }]);
    // With no PR open at all, still.
    const none = setup({ pulls: [] });
    const noneClosed = withClosed(none, [5]);
    expect(await reconcile(none.deps)).toMatchObject({ openPullRequests: 0, errors: 0 });
    expect(noneClosed.asked).toEqual([["acme/shop", [], MAX_CLOSED_CHECKS + 1]]);
    expect(noneClosed.marks).toEqual([{ numbers: [5] }]);
    // Nothing is written when no candidate is closed, or there's none.
    const reopened = setup({ pulls: [], openNow: [6] });
    expect(withClosed(reopened, [6]).marks).toEqual([]);
    await reconcile(reopened.deps);
    const empty = setup({ pulls: [] });
    const emptyClosed = withClosed(empty, []);
    await reconcile(empty.deps);
    expect(emptyClosed.marks).toEqual([]);
    // A failed write is counted, and the sweep goes on.
    const failing = setup({ pulls: [pull({ number: 3 })] });
    withClosed(failing, [1]);
    failing.deps.store.markClosedOutOfReview = async () => {
      throw new Error("db down");
    };
    expect(await reconcile(failing.deps)).toMatchObject({ openPullRequests: 1, errors: 1 });
  });

  it("doesn't record a PR opened after the open list was read as closed", async () => {
    // #8 opened mid-sweep: the list read before it has only #3, but #8 is recorded by then.
    const context = setup({ pulls: [pull({ number: 3 })], openNow: [8] });
    const { marks } = withClosed(context, [8]);
    expect(await reconcile(context.deps)).toMatchObject({ errors: 0 });
    expect(context.stateReads).toEqual([8]);
    expect(marks).toEqual([]);
  });

  it("doesn't record an open PR a page boundary skipped as closed, but does the PR that closed", async () => {
    // #50 closed between two pages, so the second page started one later and #150 was skipped.
    // Only #50 is closed.
    const context = setup({ pulls: [pull({ number: 3 })], openNow: [150] });
    const { marks } = withClosed(context, [150, 50]);
    await reconcile(context.deps);
    expect(marks).toEqual([{ numbers: [50] }]);
  });

  it("past the cap, reads the most recently updated candidates and records the rest unread", async () => {
    // A backlog: the store lists the most recently updated first. #1 and #2 are open.
    const candidates = Array.from({ length: MAX_CLOSED_CHECKS + 5 }, (_, index) => index + 1);
    const context = setup({ pulls: [pull({ number: 100 })], openNow: [1, 2] });
    const { marks } = withClosed(context, candidates);
    expect(await reconcile(context.deps)).toMatchObject({ errors: 0 });
    expect([...context.stateReads].sort((a, b) => a - b)).toEqual(
      candidates.slice(0, MAX_CLOSED_CHECKS),
    );
    // One write for every PR but the open ones: those listed, and those read as open.
    expect(marks).toEqual([{ except: [100, 1, 2] }]);
  });

  it("stops reading at the first read that fails, counts it once, and marks only what was read", async () => {
    const candidates = Array.from({ length: MAX_CLOSED_CHECKS }, (_, index) => index + 1);
    const context = setup({ pulls: [] });
    const reads: number[] = [];
    context.github.pullOpen = async (_repo, number) => {
      reads.push(number);
      if (number === 1) throw new Error("rate limited");
      return false;
    };
    const { marks } = withClosed(context, candidates);
    expect(await reconcile(context.deps)).toMatchObject({ errors: 1 });
    // The reads already started finish; no more start.
    expect(reads.length).toBeLessThan(candidates.length);
    expect(marks).toEqual([{ numbers: reads.filter((number) => number !== 1) }]);
    // Past the cap, the PRs in the read set not read are left out of the write too.
    const backlog = Array.from({ length: MAX_CLOSED_CHECKS + 1 }, (_, index) => index + 1);
    const over = setup({ pulls: [] });
    const overReads: number[] = [];
    over.github.pullOpen = async (_repo, number) => {
      overReads.push(number);
      if (number === 1) throw new Error("rate limited");
      return false;
    };
    const overClosed = withClosed(over, backlog);
    expect(await reconcile(over.deps)).toMatchObject({ errors: 1 });
    const unread = backlog
      .slice(0, MAX_CLOSED_CHECKS)
      .filter((number) => number === 1 || !overReads.includes(number));
    expect(overClosed.marks).toEqual([{ except: unread }]);
  });

  it("puts a reopened PR back in review", async () => {
    const records = new Map([[2, recorded({ id: "pr-2", outOfReview: true })]]);
    const reopened = setup({ pulls: [pull({ number: 2 })], records });
    const back: [string, boolean][] = [];
    reopened.deps.store.markOutOfReview = async (id, out) => {
      back.push([id, out]);
    };
    await reconcile(reopened.deps);
    expect(back).toEqual([["pr-2", false]]);
  });

  it("records a draft or skip-labelled PR as out of review, and back, only when it changed", async () => {
    const pulls = [
      pull({ number: 1, draft: true }),
      pull({ number: 2, labels: ["skip-lgtmoose"] }),
      pull({ number: 3 }),
      pull({ number: 4, draft: true }),
    ];
    const context = setup({
      pulls,
      records: new Map([
        [1, recorded({ id: "pr-1" })],
        [2, recorded({ id: "pr-2" })],
        [3, recorded({ id: "pr-3", outOfReview: true })],
        [4, recorded({ id: "pr-4", outOfReview: true })],
      ]),
    });
    const marked: [string, boolean][] = [];
    context.deps.store.markOutOfReview = async (id, out) => {
      marked.push([id, out]);
    };
    await reconcile(context.deps);
    expect(marked).toEqual([
      ["pr-1", true],
      ["pr-2", true],
      ["pr-3", false],
    ]);
    // Even when no PR is left to review.
    const drafts = setup({ pulls: [pull({ draft: true })], records: new Map([[7, recorded()]]) });
    const only: string[] = [];
    drafts.deps.store.markOutOfReview = async (id) => {
      only.push(id);
    };
    expect(await reconcile(drafts.deps)).toMatchObject({ openPullRequests: 0, errors: 0 });
    expect(only).toEqual(["pr-1"]);
  });
});

describe("reconcile: drafts (NIC-2113)", () => {
  it("queues the decision of a ready PR held as a draft, within the lookback window", async () => {
    const { deps, sent } = setup({
      pulls: [
        pull(),
        pull({ number: 8, draft: true }),
        pull({ number: 9, updatedAt: "2026-11-01T10:00:00Z" }),
      ],
      records: new Map([7, 8, 9].map((n) => [n, recorded({ id: `pr-${n}` })])),
    });
    deps.store.heldAsDraft = async (_repo, numbers) => new Map(numbers.map((n) => [n, HEAD]));
    await reconcile(deps);
    expect(sent.map(({ job }) => job)).toMatchObject([
      { kind: "pr_ready", prNumber: 7, headSha: HEAD },
    ]);
  });

  it("queues that decision for a bot's PR too, and nothing else for one", async () => {
    // Recorded at an older head: a person's PR would get a missed-head review.
    const { deps, sent } = setup({
      pulls: [7, 8].map((number) => pull({ number, authorIsBot: true, author: "agent[bot]" })),
      records: new Map([7, 8].map((n) => [n, recorded({ headSha: OLD, lastReviewedSha: OLD })])),
    });
    deps.store.heldAsDraft = async () => new Map([[7, HEAD]]);
    expect(await reconcile(deps)).toMatchObject({ openPullRequests: 0, missedHeads: 0, errors: 0 });
    expect(sent.map(({ job }) => job)).toMatchObject([
      { kind: "pr_ready", prNumber: 7, headSha: HEAD, actor: "agent[bot]" },
    ]);
  });

  it("checks again only a draft's wait for CI that someone's command holds", async () => {
    for (const asked of [true, false]) {
      const { deps, sent } = setup({
        pulls: [pull({ draft: true })],
        records: new Map([[7, recorded({ lastReviewedSha: OLD })]]),
      });
      const wait = { headSha: HEAD, since: new Date("2026-11-14T10:00:00Z"), state: "pending" };
      deps.store.checksWaits = async () => new Map([[7, asked ? { ...wait, asked } : wait]]);
      // The missed head itself is never queued, and the PR isn't counted.
      expect(await reconcile(deps)).toMatchObject({ openPullRequests: 0, missedHeads: 0 });
      expect(sent.map(({ job }) => job.kind)).toEqual(asked ? ["pr_checks"] : []);
    }
  });
});

// NIC-1659: a PR the approval gate holds (NIC-1643) gets its full review without a command.
describe("reconcile: full reviews the approval gate waits for", () => {
  const DELIVERY = reconcileDeliveryId(`acme/shop#7@${HEAD}:full_for_approval`);

  function held(heads: Map<number, string>, options: Setup = {}) {
    const context = setup({
      records: new Map([[7, recorded()]]),
      review: parseRepoConfig({}).review,
      ...options,
    });
    const asked: { repo: string; numbers: readonly number[] }[] = [];
    context.deps.store.heldForFullReview = async (repo, numbers) => {
      asked.push({ repo, numbers });
      return heads;
    };
    return { ...context, asked };
  }

  it("queues a full review of the held head, as a push that carries no request", async () => {
    const { deps, sent, asked, logs } = held(new Map([[7, HEAD]]));
    expect(await reconcile(deps)).toMatchObject({ fullReviewsQueued: 1, errors: 0 });
    // Only the open PRs it would review are looked up.
    expect(asked).toEqual([{ repo: "acme/shop", numbers: [7] }]);
    expect(sent).toEqual([
      {
        job: {
          kind: "pr_updated",
          fullForApproval: true,
          deliveryId: DELIVERY,
          installationId: 11,
          repo: "acme/shop",
          prNumber: 7,
          headSha: HEAD,
          actor: "dev",
          receivedAt: "2026-11-14T12:00:00.000Z",
          eventAt: "2026-11-14T10:00:00.000Z",
        },
        groupId: "acme/shop#7",
        dedupeId: DELIVERY,
      },
    ]);
    expect(sent[0]?.job.requested).toBeUndefined();
    expect(logs).toContain("reconcile: queued a full review for a PR whose approval waits for one");
  });

  it("sends the same delivery ID on every sweep, so the head gets one full review", async () => {
    const { deps, sent } = held(new Map([[7, HEAD]]));
    await reconcile(deps);
    await reconcile(deps);
    expect(sent.map((entry) => entry.dedupeId)).toEqual([DELIVERY, DELIVERY]);
    expect(sent.map((entry) => entry.job.deliveryId)).toEqual([DELIVERY, DELIVERY]);
  });

  it("queues nothing once the head moved, or for a PR not held", async () => {
    const moved = held(new Map([[7, OLD]]));
    expect(await reconcile(moved.deps)).toMatchObject({ fullReviewsQueued: 0 });
    expect(moved.sent.filter((entry) => entry.job.fullForApproval === true)).toEqual([]);

    const none = held(new Map());
    expect(await reconcile(none.deps)).toMatchObject({ fullReviewsQueued: 0 });
    expect(none.sent).toEqual([]);
  });

  it("queues nothing where the repo's setting is 0 now, or past the lookback window", async () => {
    const off = held(new Map([[7, HEAD]]), {
      review: parseRepoConfig({ review: { full_before_approval_lines: 0 } }).review,
    });
    expect(await reconcile(off.deps)).toMatchObject({ fullReviewsQueued: 0 });
    expect(off.sent).toEqual([]);

    // Or the deployment's is never (NIC-2610).
    const never = held(new Map([[7, HEAD]]));
    never.deps.fullBeforeApproval = "never";
    expect(await reconcile(never.deps)).toMatchObject({ fullReviewsQueued: 0 });
    expect(never.sent).toEqual([]);

    const stale = held(new Map([[7, HEAD]]), {
      pulls: [pull({ updatedAt: "2026-11-12T10:00:00Z" })],
    });
    expect(await reconcile(stale.deps)).toMatchObject({ fullReviewsQueued: 0 });
    expect(stale.sent).toEqual([]);
  });

  it("queues at most MAX_FULL_REVIEWS_QUEUED a reconcile", async () => {
    const numbers = Array.from({ length: MAX_FULL_REVIEWS_QUEUED + 2 }, (_, i) => i + 1);
    const { deps, sent } = held(new Map(numbers.map((number) => [number, HEAD])), {
      pulls: numbers.map((number) => pull({ number })),
      records: new Map(numbers.map((number) => [number, recorded({ id: `pr-${number}` })])),
    });
    expect(await reconcile(deps)).toMatchObject({ fullReviewsQueued: MAX_FULL_REVIEWS_QUEUED });
    expect(sent).toHaveLength(MAX_FULL_REVIEWS_QUEUED);
  });

  it("queues a job that lifts no cap, waits for CI and paused PRs, and restarts no count", async () => {
    const { deps, sent } = held(new Map([[7, HEAD]]));
    await reconcile(deps);
    const job = parseQueuedJob(JSON.stringify(sent[0]?.job));
    if (!("prNumber" in job) || job.kind === "verify_after_review") {
      throw new Error("not a review job");
    }
    expect(job).toMatchObject({ fullForApproval: true, kind: "pr_updated" });
    // A spend cap stays, even with an admin's name on it.
    expect(
      await liftsPrCaps(
        { ...job, actor: "lead" },
        async () => "admin",
        () => {},
      ),
    ).toBe(false);
    // Not run on a paused PR, and no command a later push would carry on.
    expect(runsWhenPaused(job)).toBe(false);
    expect(carriedOf(job).command).toBeUndefined();
    // Its trigger gate lets it through, as the run held for it was: past `auto_pause_after` too,
    // since a full review isn't counted. Under a label trigger, only while the label is on.
    const pausing = parseRepoConfig({ review: { auto_pause_after: 1 } }).review;
    expect(reviewGate(pausing, job, { labels: [] }, true, 5)).toEqual({ review: true });
    const label = parseRepoConfig({ review: { trigger: "label" } }).review;
    expect(reviewGate(label, job, { labels: [] }, true)).toMatchObject({ review: false });
  });
});

describe("metricsLine", () => {
  it("is one embedded-metric-format line with every count", () => {
    const line = JSON.parse(
      metricsLine(
        {
          openPullRequests: 3,
          missedHeads: 1,
          missedLabels: 6,
          missedComments: 0,
          checksRechecked: 0,
          pendingReplies: 0,
          credentialsAdded: 2,
          credentialsRepliesQueued: 1,
          fullReviewsQueued: 3,
          missedBases: 2,
          labelsResynced: 2,
          statesResynced: 0,
          unreviewed: 1,
          skippedStale: 4,
          learningsRetired: 5,
          feedbackCommentsRead: 7,
          categoriesFlagged: 2,
          bootstrapsStarted: 1,
          errors: 0,
        },
        new Date(1000),
      ),
    ) as Record<string, unknown> & {
      _aws: { Timestamp: number; CloudWatchMetrics: { Namespace: string; Metrics: unknown[] }[] };
    };
    expect(line._aws.Timestamp).toBe(1000);
    expect(line._aws.CloudWatchMetrics[0]?.Namespace).toBe("LGTMoose");
    expect(line._aws.CloudWatchMetrics[0]?.Metrics).toHaveLength(19);
    expect(line).toMatchObject({
      BootstrapsStarted: 1,
      CredentialsAdded: 2,
      CredentialsRepliesQueued: 1,
      FullReviewsQueued: 3,
      MissedBases: 2,
      MissedLabels: 6,
      LearningsRetired: 5,
      FeedbackCommentsRead: 7,
      CategoriesFlagged: 2,
      OpenPullRequests: 3,
      MissedHeads: 1,
      LabelsResynced: 2,
      SkippedStale: 4,
    });
  });
});

describe("reconcile multi-tenant mode (NIC-1561)", () => {
  it("skips allowedOrgs and propagates tenantId into queued jobs when multiTenant is true", async () => {
    const TENANT_A = "11111111-1111-4111-8111-111111111111";
    const context = setup({ pulls: [pull()] });
    context.deps.allowedOrgs = [];
    context.deps.multiTenant = true;
    context.deps.tenantId = TENANT_A;

    const counts = await reconcile(context.deps);
    expect(counts).toMatchObject({ openPullRequests: 1, missedHeads: 1, errors: 0 });
    expect(context.sent).toHaveLength(1);
    expect(context.sent[0]?.job).toMatchObject({
      kind: "pr_opened",
      repo: "acme/shop",
      prNumber: 7,
      tenantId: TENANT_A,
    });
  });
});

describe("a missed base change (NIC-2363)", () => {
  const WAS = "1".repeat(40);
  const FORK = "2".repeat(40);
  const NOW = "3".repeat(40);

  /** A reviewed PR whose base was `WAS`; `bases` are the merge bases GitHub gives, by the base. */
  function moved(bases: Partial<Record<string, string>>, options: Setup = {}) {
    const context = setup({
      records: new Map([[7, recorded({ lastReviewedSha: HEAD, headSha: HEAD })]]),
      pulls: [pull({ baseSha: NOW, ...options.pulls?.[0] })],
    });
    context.deps.store.baseBefore = async (_id, _head, now) =>
      now === WAS ? undefined : { runId: "run-1", baseSha: WAS };
    const compared: string[] = [];
    context.github.mergeBase = async (_repo, base, head) => {
      compared.push(`${base[0]}...${head[0]}`);
      return bases[head === NOW ? "forward" : base];
    };
    return { ...context, compared };
  }

  it("queues the job the webhook would have, with one delivery ID for every sweep", async () => {
    const { deps, sent } = moved({ [WAS]: WAS, [NOW]: FORK, forward: FORK });
    expect(await reconcile(deps)).toMatchObject({ missedBases: 1, missedHeads: 0, errors: 0 });
    await reconcile(deps);
    expect(sent[0]?.job).toMatchObject({ kind: "pr_updated", baseChanged: true, headSha: HEAD });
    expect(sent[0]?.job.requested).toBeUndefined();
    expect(parseQueuedJob(JSON.stringify(sent[0]?.job))).toMatchObject({ baseChanged: true });
    expect(new Set(sent.map(({ job }) => job.deliveryId)).size).toBe(1);
  });

  it("gives a second base change, and another review, a delivery ID of its own", async () => {
    const idOf = async (runId: string, mergeBase: string) => {
      const { deps, sent } = moved({ [WAS]: WAS, [NOW]: mergeBase, forward: FORK });
      deps.store.baseBefore = async () => ({ runId, baseSha: WAS });
      await reconcile(deps);
      expect(sent).toHaveLength(1);
      return sent[0]?.job.deliveryId;
    };
    const ids = [
      await idOf("run-1", FORK),
      await idOf("run-1", "4".repeat(40)),
      await idOf("run-2", FORK),
    ];
    expect(new Set(ids).size).toBe(3);
  });

  it("queues nothing for a push to the base, even one that holds the PR's commits", async () => {
    const pushed = moved({ [WAS]: WAS, [NOW]: FORK, forward: WAS });
    expect(await reconcile(pushed.deps)).toMatchObject({ missedBases: 0, errors: 0 });
    expect(pushed.sent).toEqual([]);
    expect(pushed.compared).toHaveLength(1);
  });

  it("queues nothing when the diff is the same, or the base is", async () => {
    const same = moved({ [WAS]: FORK, [NOW]: FORK, forward: FORK });
    expect(await reconcile(same.deps)).toMatchObject({ missedBases: 0 });
    const still = moved({}, { pulls: [pull({ baseSha: WAS })] });
    expect(await reconcile(still.deps)).toMatchObject({ missedBases: 0 });
    expect([...same.sent, ...still.sent]).toEqual([]);
    expect(still.compared).toEqual([]);
  });

  it("queues one when GitHub no longer has a commit, and tries again when it fails", async () => {
    const gone = moved({});
    expect(await reconcile(gone.deps)).toMatchObject({ missedBases: 1 });
    const failing = moved({});
    failing.github.mergeBase = async () => {
      throw new Error("502");
    };
    expect(await reconcile(failing.deps)).toMatchObject({ missedBases: 0, errors: 1 });
    expect(failing.sent).toEqual([]);
  });

  it("finds a base changed while the PR had `skip-lgtmoose`, once the label is off", async () => {
    const bases = { [WAS]: WAS, [NOW]: FORK, forward: FORK };
    const skipped = moved(bases, { pulls: [pull({ baseSha: NOW, labels: ["skip-lgtmoose"] })] });
    expect(await reconcile(skipped.deps)).toMatchObject({ missedBases: 0 });
    expect(skipped.sent).toEqual([]);
    expect(await reconcile(moved(bases).deps)).toMatchObject({ missedBases: 1 });
  });

  it("leaves alone a draft and a PR not updated within the lookback window", async () => {
    for (const other of [{ draft: true }, { updatedAt: "2026-11-12T10:00:00Z" }]) {
      const { deps, sent } = moved({}, { pulls: [pull({ baseSha: NOW, ...other })] });
      expect(await reconcile(deps)).toMatchObject({ missedBases: 0 });
      expect(sent).toEqual([]);
    }
  });
});

describe("runtime settings that can't be read (NIC-1457)", () => {
  /** #7's reviewed head has a reply no run judged, #8's head waits for CI, and #9's was missed. */
  function waiting(overrides: Partial<ReconcileDeps>) {
    const { deps, sent } = setup({
      pulls: [pull(), pull({ number: 8 }), pull({ number: 9 })],
      records: new Map([
        [7, recorded()],
        [8, recorded({ id: "pr-2", lastReviewedSha: OLD })],
      ]),
    });
    deps.store.pendingReply = async (id) =>
      id === "pr-1" ? { id: "r-1", attempts: 0 } : undefined;
    const wait = { headSha: HEAD, since: new Date("2026-11-14T11:00:00Z"), state: "pending" };
    deps.store.checksWaits = async () => new Map([[8, wait]]);
    return { deps: { ...deps, ...overrides }, prs: () => sent.map(({ job }) => job.prNumber) };
  }

  it("queues all of them with every setting valid", async () => {
    const { deps, prs } = waiting({});
    await reconcile(deps);
    expect(prs()).toEqual([7, 8, 9]);
  });

  it("queues no job while jobs are held, whatever waits for one", async () => {
    const { deps, prs } = waiting({ holdJobs: true, lookbackMs: LOOKBACK_UNKNOWN });
    expect(await reconcile(deps)).toMatchObject({ errors: 0, openPullRequests: 3 });
    expect(prs()).toEqual([]);
  });

  it("queues only what no lookback decides while it's unknown", async () => {
    // Nor #7's reply: whether its base changed isn't compared.
    const { deps, prs } = waiting({ lookbackMs: LOOKBACK_UNKNOWN });
    await reconcile(deps);
    expect(prs()).toEqual([8]);
  });
});
