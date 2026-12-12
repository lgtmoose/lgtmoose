import { describe, expect, it } from "vitest";
import {
  eligibleActiveContributors,
  getBillingPeriodKey,
  isBotLogin,
  isBotUser,
  normalizeContributorLogin,
} from "./contributors.js";

describe("bot detection and billing period helpers (NIC-1553)", () => {
  it("excludes [bot] accounts case-insensitively, type=Bot, and known automation logins", () => {
    for (const bot of [
      "dependabot[bot]",
      "Dependabot[BOT]",
      "dependabot",
      "dependabot-preview",
      "renovate",
      "renovate[bot]",
      "github-actions",
      "github-actions[bot]",
      "lgtmoose",
      "lgtmoose[bot]",
      "web-flow",
      "ghost",
      "   ",
    ]) {
      expect(isBotLogin(bot), bot).toBe(true);
      expect(isBotUser({ login: bot }), bot).toBe(true);
    }
    expect(isBotUser({ login: "custom-ci", type: "Bot" })).toBe(true);
    expect(isBotUser({ login: "custom-ci", botActor: true })).toBe(true);
    expect(isBotUser({ login: "alice", type: "User" })).toBe(false);
    expect(normalizeContributorLogin("  Alice-Dev ")).toBe("alice-dev");
  });

  it("formats UTC billing periods as YYYY-MM and rejects invalid dates", () => {
    expect(getBillingPeriodKey(new Date("2026-11-30T23:59:59.999Z"))).toBe("2026-11");
    expect(getBillingPeriodKey(new Date("2026-12-01T00:00:00.000Z"))).toBe("2026-12");
    expect(() => getBillingPeriodKey(new Date("invalid"))).toThrow(RangeError);
  });
});

describe("eligibleActiveContributors", () => {
  it("counts 0 contributors when no code review executed", () => {
    expect(
      eligibleActiveContributors({
        executedReview: false,
        prAuthor: { login: "alice", userId: 10 },
        job: { kind: "pr_opened", actor: "alice" },
      }),
    ).toEqual([]);
  });

  it("deduplicates same human opening and pushing, and preserves distinct co-pushers", () => {
    expect(
      eligibleActiveContributors({
        executedReview: true,
        prAuthor: { login: "Alice", userId: 42 },
        job: { kind: "pr_updated", actor: "alice" },
        commitAuthors: [{ login: "alice", userId: 42 }],
      }),
    ).toEqual([{ login: "alice", userId: 42, sourceKind: "pr_opened" }]);

    expect(
      eligibleActiveContributors({
        executedReview: true,
        prAuthor: { login: "alice", userId: 42 },
        job: { kind: "pr_updated", actor: "bob" },
        commitAuthors: [
          { login: "alice", userId: 42 },
          { login: "bob", userId: 99 },
          { login: "dependabot[bot]", userId: 49699333, type: "Bot" },
        ],
      }),
    ).toEqual([
      { login: "alice", userId: 42, sourceKind: "pr_opened" },
      { login: "bob", userId: 99, sourceKind: "pr_push" },
    ]);
  });

  it("excludes comment-only reviewers and bot PR authors", () => {
    expect(
      eligibleActiveContributors({
        executedReview: true,
        prAuthor: { login: "dependabot[bot]", userId: 1, type: "Bot" },
        job: { kind: "comment", actor: "charlie" },
        commitAuthors: [{ login: "dependabot[bot]", userId: 1, type: "Bot" }],
      }),
    ).toEqual([]);

    expect(
      eligibleActiveContributors({
        executedReview: true,
        prAuthor: { login: "alice", userId: 42 },
        job: { kind: "review_comment", actor: "charlie" },
      }),
    ).toEqual([{ login: "alice", userId: 42, sourceKind: "pr_opened" }]);
  });
});
