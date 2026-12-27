import { parseRepoConfigYaml, type RepoConfig } from "@lgtmoose/config";
import { describe, expect, it } from "vitest";
import type { Repo } from "@lgtmoose/git";
import type { PreparedReview } from "@lgtmoose/pipeline";
import {
  configSha256,
  earlierFullReview,
  fullReviewQueued,
  fullReviewRequired,
  isLargePr,
  rulesDiffer,
} from "./full-before-approval.js";
import type { ControlDeps, FullReviewFacts } from "./ports.js";

describe("isLargePr", () => {
  it("counts a PR at or over the limit as large, never one GitHub gave no count for", () => {
    expect(isLargePr(400, 400)).toBe(true);
    expect(isLargePr(399, 400)).toBe(false);
    expect(isLargePr(undefined, 400)).toBe(false);
    expect(isLargePr(10_000, 0)).toBe(false);
  });
});

describe("fullReviewQueued (NIC-2607)", () => {
  const ask = (
    pr: { author?: string; authorType?: "bot" | "human"; labels?: string[] } = {},
    { review = "{}", capped = false, paused = async () => false } = {},
  ) =>
    fullReviewQueued(
      { runs: { paused } as unknown as ControlDeps["runs"], log: () => {} },
      {
        repo: "acme/shop",
        number: 7,
        pr: { author: "dev", ...pr },
        settings: parseRepoConfigYaml(`review: ${review}`).review,
        capped,
      },
    );

  it("promises a full review only where the reconciler queues one", async () => {
    expect(await ask()).toEqual({ queues: true });
    const never = { queues: false, byHand: true };
    expect(await ask({ author: "agent[bot]" })).toEqual(never);
    // A bot's account without the suffix.
    expect(await ask({ author: "acme-agent", authorType: "bot" })).toEqual(never);
    expect(await ask({ authorType: "human" })).toEqual({ queues: true });
    expect(await ask({ labels: ["skip-lgtmoose"] })).toEqual(never);
    const label = "{ trigger: label, label: review-me }";
    expect(await ask({}, { review: label })).toEqual(never);
    expect(await ask({ labels: ["Review-Me"] }, { review: label })).toEqual({ queues: true });
    const once = "{ trigger: label, label: review-me, label_once: true }";
    expect(await ask({}, { review: once })).toEqual({ queues: true });
  });

  it("promises none while paused, capped, or when the pause can't be read", async () => {
    expect(await ask({}, { capped: true })).toEqual({ queues: false });
    expect(await ask({}, { paused: async () => true })).toEqual({ queues: false });
    const down = async () => {
      throw new Error("down");
    };
    expect(await ask({}, { paused: down })).toEqual({ queues: false });
  });
});

describe("fullReviewRequired (NIC-1643)", () => {
  const large = { changedLines: 500, largeLines: 400 };

  it("holds approval on a large PR's head no full review has read", () => {
    expect(fullReviewRequired({ ...large, fullRun: false, readBefore: false })).toBe(true);
  });

  it("never holds a full run, a head a full review read, or a small PR", () => {
    expect(fullReviewRequired({ ...large, fullRun: true, readBefore: undefined })).toBe(false);
    expect(fullReviewRequired({ ...large, fullRun: false, readBefore: true })).toBe(false);
    expect(
      fullReviewRequired({ changedLines: 50, largeLines: 400, fullRun: false, readBefore: false }),
    ).toBe(false);
    expect(
      fullReviewRequired({ changedLines: 500, largeLines: 0, fullRun: false, readBefore: false }),
    ).toBe(false);
  });

  it("leaves the decision as it was when it can't tell", () => {
    expect(fullReviewRequired({ ...large, fullRun: false, readBefore: undefined })).toBe(false);
    expect(
      fullReviewRequired({
        changedLines: undefined,
        largeLines: 400,
        fullRun: false,
        readBefore: false,
      }),
    ).toBe(false);
  });
});

describe("configSha256 (NIC-2418)", () => {
  const config = parseRepoConfigYaml('skip: ["docs/**", "*.lock"]');

  it("is the same whatever full_before_approval says (NIC-2610)", () => {
    const review = { ...config.review, full_before_approval: "never" as const };
    expect(configSha256({ ...config, review })).toBe(configSha256(config));
  });

  it("goes by the values, as the manifest keeps them, not by the order of the keys", () => {
    const turned = Object.fromEntries(Object.entries(config).reverse()) as unknown as RepoConfig;
    expect(Object.keys(turned)).not.toEqual(Object.keys(config));
    const stored = JSON.parse(JSON.stringify(config)) as RepoConfig;
    for (const same of [turned, stored, { ...config, later: undefined }]) {
      expect(configSha256(same)).toBe(configSha256(config));
    }
  });

  it.each([
    ["a value", { ...config, skip: ["docs/**"] }],
    ["the order of a list", { ...config, skip: [...config.skip].reverse() }],
    ["a nested value", { ...config, review: { ...config.review, full_before_approval_lines: 1 } }],
    ["a key a later version adds", { ...config, later: false }],
  ])("changes with %s", (_name, other) => {
    expect(configSha256(other)).not.toBe(configSha256(config));
  });
});

describe("the rules a review went by", () => {
  const config = parseRepoConfigYaml(undefined);
  const sha = (digit: string) => digit.repeat(40);
  const FULL = "33333333-2222-4333-8444-555555555555";
  const pr = { headSha: sha("4"), baseSha: sha("2"), baseRef: "main", changedLines: 500 };
  const planned = { pr, config, mergeBase: sha("3") } as unknown as PreparedReview;
  const then: FullReviewFacts = {
    headSha: sha("5"),
    baseSha: sha("1"),
    mergeBase: sha("6"),
    baseRef: "main",
    configSha256: configSha256(config),
  };
  /** A repository where `changed` changed on the base, and the PR's change is the same. */
  const repoWith = (changed: string[], gone?: string) =>
    ({
      fetchCommits: async () => {},
      git: async (args: string[]) => {
        if (gone !== undefined && args.includes(gone)) throw new Error("bad object");
        return args.includes("--name-only") ? changed.map((path) => `${path}\0`).join("") : "same";
      },
    }) as unknown as Repo;
  const cases: [string, Partial<FullReviewFacts>, string[], string | undefined][] = [
    ["nothing", {}, ["src/a.ts"], undefined],
    ["the base branch", { baseRef: "next" }, [], "the base branch is another one"],
    ["the config", { configSha256: "0" }, [], "the repository's config changed"],
    ["a rule file", {}, ["AGENTS.md"], "rules for reviewers changed on the base branch"],
    ["a nested rule file", {}, ["a/b/CLAUDE.md"], "rules for reviewers changed on the base branch"],
  ];

  it.each(cases)("differ, or not, with %s (NIC-2594)", async (_, change, changed, why) => {
    expect(await rulesDiffer(repoWith(changed), { ...then, ...change }, planned)).toBe(why);
  });

  it.each(cases)(
    "decide whether the last full review counts, with %s",
    async (_, change, changed, why) => {
      const logged: unknown[] = [];
      const deps = {
        runs: { lastFullReview: async () => ({ runId: FULL, kept: { ...then, ...change } }) },
        store: { getText: async () => undefined },
        log: (_message: string, fields: unknown) => logged.push(fields),
      } as unknown as ControlDeps;
      const run = { runId: "now", pullRequestId: "pr-1" };
      const found = await earlierFullReview(deps, repoWith(changed), run, planned);
      expect(found).toEqual(why === undefined ? { runId: FULL, headSha: then.headSha } : undefined);
      expect(logged).toEqual(why === undefined ? [] : [{ runId: "now", reason: why }]);
    },
  );

  it("can't be compared when a commit is gone", async () => {
    await expect(rulesDiffer(repoWith([], then.baseSha), then, planned)).rejects.toThrow("bad");
    const unrecorded: Partial<FullReviewFacts> = { ...then };
    delete unrecorded.baseSha;
    expect(await rulesDiffer(repoWith([]), unrecorded, planned)).toBe(
      "the last review didn't record its base",
    );
  });
});
