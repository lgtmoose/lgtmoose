import { describe, expect, it } from "vitest";
import {
  ABUSE_GUARD_NAMESPACE,
  ABUSE_GUARD_SCOPE,
  DEFAULT_REPO_SIZE_LIMITS,
  FREE_TIER_MAX_CHANGED_FILES,
  FREE_TIER_MAX_CHANGED_LINES,
  FREE_TIER_MAX_REPO_SIZE_KB,
  checkRepoSizeLimits,
  isFreeTierPlan,
  resolveRepoSizeLimits,
} from "./abuse.js";

describe("free-tier repo and PR size limits (NIC-1072)", () => {
  it("exports expected abuse-guard telemetry constants and free-tier plan defaults", () => {
    expect(ABUSE_GUARD_NAMESPACE).toBe("LGTMoose");
    expect(ABUSE_GUARD_SCOPE).toBe("abuse_guard");
    expect(FREE_TIER_MAX_CHANGED_FILES).toBe(250);
    expect(FREE_TIER_MAX_CHANGED_LINES).toBe(25_000);
    expect(FREE_TIER_MAX_REPO_SIZE_KB).toBe(512_000);

    expect(isFreeTierPlan("trial")).toBe(true);
    expect(isFreeTierPlan("open_source")).toBe(true);
    expect(isFreeTierPlan("pro")).toBe(false);
    expect(isFreeTierPlan("self_hosted")).toBe(false);

    expect(DEFAULT_REPO_SIZE_LIMITS.trial).toEqual({
      maxChangedFiles: 250,
      maxChangedLines: 25_000,
      maxRepoSizeKb: 512_000,
    });
    expect(DEFAULT_REPO_SIZE_LIMITS.open_source).toEqual(DEFAULT_REPO_SIZE_LIMITS.trial);
    expect(DEFAULT_REPO_SIZE_LIMITS.pro).toEqual({});
    expect(DEFAULT_REPO_SIZE_LIMITS.business).toEqual({});
    expect(DEFAULT_REPO_SIZE_LIMITS.enterprise).toEqual({});
    expect(DEFAULT_REPO_SIZE_LIMITS.self_hosted).toEqual({});
  });

  it("supports per-tenant limits overrides while keeping self_hosted always unlimited", () => {
    expect(
      resolveRepoSizeLimits("trial", {
        maxChangedFiles: 400,
        maxChangedLines: null,
        maxRepoSizeKb: 1_024_000,
      }),
    ).toEqual({
      maxChangedFiles: 400,
      maxRepoSizeKb: 1_024_000,
    });

    expect(resolveRepoSizeLimits("open_source", { sizeLimitsDisabled: true })).toEqual({});
    expect(resolveRepoSizeLimits("pro", { maxChangedFiles: 100 })).toEqual({
      maxChangedFiles: 100,
    });
    expect(
      resolveRepoSizeLimits("self_hosted", {
        maxChangedFiles: 10,
        maxChangedLines: 100,
        maxRepoSizeKb: 1000,
      }),
    ).toEqual({});
    // Unknown plan fails safe to trial caps.
    expect(resolveRepoSizeLimits("unknown_plan")).toEqual(DEFAULT_REPO_SIZE_LIMITS.trial);
    // Invalid override values fall back to plan defaults.
    expect(resolveRepoSizeLimits("trial", { maxChangedFiles: -5, maxChangedLines: "bad" })).toEqual(
      DEFAULT_REPO_SIZE_LIMITS.trial,
    );
  });

  it("evaluates repoSizeKb, changedFiles, and changedLines cleanly against caps", () => {
    const trialLimits = resolveRepoSizeLimits("trial");
    expect(
      checkRepoSizeLimits(trialLimits, {
        repoSizeKb: 512_000,
        changedFiles: 250,
        changedLines: 25_000,
      }),
    ).toBeUndefined();

    expect(
      checkRepoSizeLimits(trialLimits, {
        repoSizeKb: 512_001,
        changedFiles: 300,
        changedLines: 30_000,
      }),
    ).toEqual({ kind: "repo_size_kb", actual: 512_001, limit: 512_000 });

    expect(
      checkRepoSizeLimits(trialLimits, {
        repoSizeKb: 10_000,
        changedFiles: 251,
        changedLines: 30_000,
      }),
    ).toEqual({ kind: "changed_files", actual: 251, limit: 250 });

    expect(
      checkRepoSizeLimits(trialLimits, {
        repoSizeKb: 10_000,
        changedFiles: 10,
        changedLines: 25_001,
      }),
    ).toEqual({ kind: "changed_lines", actual: 25_001, limit: 25_000 });

    expect(checkRepoSizeLimits({}, { repoSizeKb: 10_000_000, changedFiles: 9999 })).toBeUndefined();
  });
});
