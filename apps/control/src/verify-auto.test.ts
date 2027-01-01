import { parseVerifyRunsBlock } from "@lgtmoose/config";
import { GitHubError } from "@lgtmoose/poster";
import { describe, expect, it } from "vitest";
import { latestBranchActivity } from "./github-access.js";
import {
  AUTOMATIC_READ_FAILED,
  automaticRequestKey,
  automaticRunRefusal,
  isAutomaticRun,
  personType,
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
    log: () => undefined,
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

  it.each<[string, () => Promise<never>, object]>([
    [
      "a refusal, with GitHub's status",
      async () => {
        throw new GitHubError(403, "Resource not accessible by integration", "GET", "/activity");
      },
      { status: 403, error: expect.stringContaining("Resource not accessible by integration") },
    ],
    ["any other failure", fails, { error: "GitHub is down" }],
    [
      "an answer in another format, without what it said",
      () =>
        latestBranchActivity(
          { request: async () => [{ ref: "secret" }] } as never,
          { owner: "acme", repo: "web" },
          "feature",
        ) as Promise<never>,
      { error: "GitHub's answer had another format" },
    ],
  ])("logs why a read failed: %s", async (_, read, why) => {
    const logs: unknown[] = [];
    const log = (message: string, fields?: object) => logs.push({ message, ...fields });
    await refusal({ latestActivity: read, log });
    await refusal({ pull: read, log });
    expect(logs).toEqual(
      ["pusher_unread", "pull_unread"].map((reason) => ({
        message: AUTOMATIC_READ_FAILED,
        reason,
        headSha: HEAD,
        ...why,
      })),
    );
  });

  it("refuses, and never throws, on a read that fails", async () => {
    expect(await refusal({ pull: fails })).toBe("pull_unread");
    expect(await refusal({ permission: fails })).toBe("author_without_write_access");
    expect(await refusal({ latestActivity: fails })).toBe("pusher_unread");
  });
});

describe("personType", () => {
  it("takes only a User without a bot's login for a person, and nothing as unknown", () => {
    expect(personType("dev", "User")).toBe("human");
    for (const type of ["Bot", "Organization", "Mannequin"]) {
      expect(personType("dev", type)).toBe("bot");
    }
    expect(personType("helper[bot]", "User")).toBe("bot");
    expect(personType("renovate", undefined)).toBe("bot");
    expect(personType("dev", undefined)).toBeUndefined();
  });
});

describe("requestAutomaticRun (NIC-1987)", () => {
  const block = parseVerifyRunsBlock(`
verify:
  image: node24
  start: [pnpm dev]
  ready: { port: 3000 }
  environment: staging
  branches: [main]
  trigger: after_review
`);

  function request(overrides: Partial<AutomaticRunRequest> = {}) {
    const recorded: VerifyRunRecord[] = [];
    const started: string[] = [];
    const logs: unknown[] = [];
    const given: AutomaticRunRequest = {
      policy: { repos: ["acme/web"], hosts: [], images: ["node24"], allowAfterReview: true },
      repo: "acme/web",
      prNumber: 12,
      headSha: HEAD,
      pull: async () => ({
        headSha: HEAD,
        headRef: "feature",
        headRepo: "Acme/Web",
        baseRef: "main",
        defaultBranch: "main",
        author: "dev",
        authorAccountType: "User",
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
    expect(await r.run()).toEqual({ started: true });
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
    expect(await r.run()).toEqual({ started: true });
    expect(r.recorded.map((run) => run.headSha)).toEqual([HEAD]);
    expect(reads).toBe(1);
  });

  it("reads nothing when the deployment doesn't allow it", async () => {
    const r = request({
      policy: { repos: ["acme/web"], hosts: [], images: ["node24"] },
      pull: fails,
      branchTip: fails,
    });
    expect(await r.run()).toEqual({ started: false, reason: "trigger" });
    expect(r.recorded).toEqual([]);
    expect(r.logs).toEqual([]);
  });

  it("reads each branch's block once, so what's recorded is what was checked", async () => {
    const tips = ["d".repeat(40), "f".repeat(40)];
    let reads = 0;
    const r = request({ branchTip: async () => tips[reads++]! });
    expect(await r.run()).toEqual({ started: true });
    expect(reads).toBe(1);
    expect(r.recorded.map((run) => run.configSha)).toEqual([tips[0]]);
  });

  it("records nothing when the pull request or a block can't be read, and says why", async () => {
    const pull = request({ pull: fails });
    expect(await pull.run()).toEqual({ started: false, reason: "pull_unread" });
    const tip = request({ branchTip: fails });
    expect(await tip.run()).toEqual({ started: false, reason: "verify_block_unread" });
    expect([pull.recorded, tip.recorded]).toEqual([[], []]);
    expect([pull.logs, tip.logs]).toEqual([["pull_unread"], ["verify_block"]]);
  });

  it("refuses what the command refuses: a repository the deployment doesn't list", async () => {
    const policy = { repos: ["acme/other"], hosts: [], images: ["node24"], allowAfterReview: true };
    const r = request({ policy: { ...policy, allowAfterReview: true } });
    expect(await r.run()).toEqual({
      started: false,
      reason: expect.stringContaining("`verify.repos`"),
    });
    expect(r.recorded).toEqual([]);
  });

  it("runs only the apps without a run at the head", async () => {
    const app = (name: string) =>
      `    - { name: ${name}, paths: ["**"], start: [a], ready: { port: 1 }, environment: qa }`;
    const apps = parseVerifyRunsBlock(
      `verify:\n  image: node24\n  branches: [main]\n  trigger: after_review\n  apps:\n${app("web")}\n${app("api")}\n`,
    );
    const asked: string[] = [];
    const r = request({
      blockAt: async () => apps,
      alreadyRun: async (sha) => {
        asked.push(sha);
        return new Set(["web"]);
      },
    });
    expect(await r.run()).toEqual({ started: true });
    expect(asked).toEqual([HEAD]);
    expect(r.recorded.map((run) => run.app)).toEqual(["api"]);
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
