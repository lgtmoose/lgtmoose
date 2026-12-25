import { parseRepoConfigYaml, type RepoConfig } from "@lgtmoose/config";
import { describe, expect, it } from "vitest";
import { configSha256, fullReviewRequired, isLargePr } from "./full-before-approval.js";

describe("isLargePr", () => {
  it("counts a PR at or over the limit as large, never one GitHub gave no count for", () => {
    expect(isLargePr(400, 400)).toBe(true);
    expect(isLargePr(399, 400)).toBe(false);
    expect(isLargePr(undefined, 400)).toBe(false);
    expect(isLargePr(10_000, 0)).toBe(false);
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
