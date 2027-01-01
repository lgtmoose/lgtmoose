import { parseVerifyRunsBlock } from "@lgtmoose/config";
import { describe, expect, it } from "vitest";
import {
  automaticRequestKey,
  automaticRunRefusal,
  isAutomaticRun,
  requestAutomaticRun,
  type AutomaticFacts,
  type AutomaticPull,
  type AutomaticRunRequest,
} from "./verify-auto.js";
import type { VerifyRunRecord } from "./verify-run.js";

const HEAD = "c".repeat(40);
const PULL: AutomaticPull = {
  open: true,
  draft: false,
  sameRepository: true,
  headSha: HEAD,
  headRef: "feature",
  author: "dev",
  authorType: "human",
};
const PUSH = {
  ref: "refs/heads/feature",
  type: "push",
  after: HEAD,
  actor: { login: "maint", type: "User" },
};
const fails = async () => {
  throw new Error("GitHub is down");
};

const refusal = (facts: Partial<AutomaticFacts> = {}) =>
  automaticRunRefusal({
    headSha: HEAD,
    pull: async () => PULL,
    permission: async () => "write",
    latestActivity: async () => PUSH,
    ...facts,
  });

describe("automaticRunRefusal: which heads may get a run nobody asked for (NIC-1987)", () => {
  it.each(["push", "force_push", "branch_creation"])(
    "takes a head a person with write access left with a %s",
    async (type) => {
      expect(await refusal({ latestActivity: async () => ({ ...PUSH, type }) })).toBeUndefined();
    },
  );

  it.each([
    ["closed", { open: false }],
    ["draft", { draft: true }],
    ["draft", { draft: undefined }],
    ["not_same_repository", { sameRepository: false }],
    ["head_moved", { headSha: "a".repeat(40) }],
    ["author_not_a_person", { authorType: "bot" as const }],
    // A deleted account: GitHub doesn't say what it was.
    ["author_not_a_person", { authorType: undefined }],
  ])("refuses as %s: %j", async (reason, pull) => {
    expect(await refusal({ pull: async () => ({ ...PULL, ...pull }) })).toBe(reason);
  });

  it.each([
    ["pusher_no_entry", undefined],
    ["pusher_no_entry", { ...PUSH, ref: "refs/heads/other" }],
    ["pusher_other_commit", { ...PUSH, after: "a".repeat(40) }],
    ["pusher_not_a_push", { ...PUSH, type: "pr_merge" }],
    ["pusher_not_a_push", { ...PUSH, type: "something_new" }],
    ["pusher_unknown", { ref: PUSH.ref, type: "push", after: HEAD }],
    ["pusher_not_a_person", { ...PUSH, actor: { login: "github-actions[bot]", type: "Bot" } }],
    ["pusher_not_a_person", { ...PUSH, actor: { login: "helper[bot]", type: "User" } }],
    ["pusher_not_a_person", { ...PUSH, actor: { login: "acme", type: "Organization" } }],
  ])("refuses as %s: %j", async (reason, latest) => {
    expect(await refusal({ latestActivity: async () => latest })).toBe(reason);
  });

  it("needs write access of both the author and the pusher", async () => {
    const only = (writer: string) => async (login: string) =>
      login === writer ? ("write" as const) : ("triage" as const);
    expect(await refusal({ permission: only("maint") })).toBe("author_without_write_access");
    expect(await refusal({ permission: only("dev") })).toBe("pusher_without_write_access");
  });

  it("refuses, and never throws, on a read that fails", async () => {
    expect(await refusal({ pull: fails })).toBe("pull_unread");
    expect(await refusal({ permission: fails })).toBe("author_without_write_access");
    expect(await refusal({ latestActivity: fails })).toBe("pusher_unread");
  });
});

describe("requestAutomaticRun (NIC-1987), which nothing calls yet", () => {
  const block = parseVerifyRunsBlock(`
verify:
  image: node24
  start: [pnpm dev]
  ready: { port: 3000 }
  environment: staging
  branches: [main]
`);

  function request(overrides: Partial<AutomaticRunRequest> = {}) {
    const recorded: VerifyRunRecord[] = [];
    const started: string[] = [];
    const logs: unknown[] = [];
    const given: AutomaticRunRequest = {
      policy: { repos: ["acme/web"], hosts: [], images: ["node24"] },
      repo: "acme/web",
      prNumber: 12,
      headSha: HEAD,
      allowAfterReview: true,
      triggers: { base: "after_review", defaultBranch: "after_review" },
      pull: async () => ({
        headSha: HEAD,
        headRef: "feature",
        headRepo: "Acme/Web",
        baseRef: "main",
        defaultBranch: "main",
        author: "dev",
        authorType: "human",
        open: true,
        draft: false,
      }),
      permission: async () => "write",
      latestActivity: async () => PUSH,
      branchTip: async () => "d".repeat(40),
      blockAt: async () => block,
      files: async () => ({ paths: ["src/app.ts"], listed: 1 }),
      record: async (run) => {
        recorded.push(run);
        return "run-1";
      },
      start: async (id) => void started.push(id),
      log: (_message, fields) => logs.push(fields?.reason),
      ...overrides,
    };
    return { given, recorded, started, logs, run: () => requestAutomaticRun(given) };
  }

  it("records and starts one under the head's own key, in the author's name", async () => {
    const r = request();
    expect(await r.run()).toBe(true);
    expect(r.recorded).toEqual([
      expect.objectContaining({
        headSha: HEAD,
        requestKey: `auto-${HEAD}`,
        requestedBy: "dev",
        status: "queued",
      }),
    ]);
    expect(r.started).toEqual(["run-1"]);
  });

  it("records the head it checked, though a push lands right after", async () => {
    const first = await request().given.pull();
    let reads = 0;
    const r = request({
      pull: async () => {
        reads += 1;
        return reads === 1 ? first : { ...first, headSha: "a".repeat(40) };
      },
    });
    expect(await r.run()).toBe(true);
    expect(r.recorded.map((run) => run.headSha)).toEqual([HEAD]);
    expect(reads).toBe(1);
  });

  it.each<[string, Partial<AutomaticRunRequest>]>([
    ["the deployment doesn't allow it", { allowAfterReview: false }],
    ["the base branch doesn't", { triggers: { base: "command", defaultBranch: "after_review" } }],
    [
      "the default branch doesn't",
      { triggers: { base: "after_review", defaultBranch: "command" } },
    ],
  ])("reads and records nothing when %s", async (_, overrides) => {
    const r = request({ ...overrides, pull: fails });
    expect(await r.run()).toBe(false);
    expect(r.recorded).toEqual([]);
    expect(r.logs).toEqual([]);
  });

  it("logs why a head doesn't qualify, and records nothing", async () => {
    const r = request({ latestActivity: async () => undefined });
    expect(await r.run()).toBe(false);
    expect(r.recorded).toEqual([]);
    expect(r.logs).toEqual(["pusher_no_entry"]);
  });

  it("refuses what the command refuses: a repository the deployment doesn't list", async () => {
    const r = request({ policy: { repos: ["acme/other"], hosts: [], images: ["node24"] } });
    expect(await r.run()).toBe(false);
    expect(r.recorded).toEqual([]);
    expect(r.logs).toEqual([expect.stringContaining("`verify.repos`")]);
  });
});

describe("automaticRequestKey", () => {
  it("is told from a command's: a comment's ID or review-<id>", () => {
    expect(isAutomaticRun({ requestKey: automaticRequestKey(HEAD) })).toBe(true);
    for (const requestKey of ["900", "review-5", ""]) {
      expect(isAutomaticRun({ requestKey })).toBe(false);
    }
  });
});
