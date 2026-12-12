import { describe, expect, it } from "vitest";
import {
  CLOUD_MAX_CODE_ARTIFACT_RETENTION_HOURS,
  CLOUD_MIN_CODE_ARTIFACT_RETENTION_HOURS,
  CODE_ARTIFACT_RETENTION_HOURS,
  SELF_HOSTED_CODE_ARTIFACT_RETENTION_HOURS,
  codeArtifactCutoffDate,
  codeArtifactRetentionHours,
} from "./retention.js";

describe("plan-based code-bearing artifact retention windows (NIC-1070)", () => {
  it("maps Cloud plans strictly inside [24, 72] hours and preserves self-hosted 30d default", () => {
    expect(CODE_ARTIFACT_RETENTION_HOURS).toEqual({
      enterprise: 24,
      business: 24,
      pro: 48,
      trial: 72,
      open_source: 72,
      self_hosted: SELF_HOSTED_CODE_ARTIFACT_RETENTION_HOURS,
    });
    for (const plan of ["enterprise", "business", "pro", "trial", "open_source"] as const) {
      const hours = codeArtifactRetentionHours(plan);
      expect(hours).toBeGreaterThanOrEqual(CLOUD_MIN_CODE_ARTIFACT_RETENTION_HOURS);
      expect(hours).toBeLessThanOrEqual(CLOUD_MAX_CODE_ARTIFACT_RETENTION_HOURS);
    }
    expect(codeArtifactRetentionHours("self_hosted")).toBe(720);
  });

  it("clamps per-tenant overrides inside [24, 72] hours for Cloud plans", () => {
    expect(codeArtifactRetentionHours("pro", { artifactRetentionHours: 200 })).toBe(72);
    expect(codeArtifactRetentionHours("enterprise", { artifactRetentionHours: 6 })).toBe(24);
    expect(codeArtifactRetentionHours("pro", { artifactRetentionHours: 36 })).toBe(36);
    expect(codeArtifactRetentionHours("unknown_plan")).toBe(72);
  });

  it("computes deterministic UTC cutoff timestamps", () => {
    const now = new Date("2026-12-12T12:00:00Z");
    expect(codeArtifactCutoffDate("enterprise", now).toISOString()).toBe(
      "2026-12-11T12:00:00.000Z",
    );
    expect(codeArtifactCutoffDate("pro", now).toISOString()).toBe("2026-12-10T12:00:00.000Z");
    expect(codeArtifactCutoffDate("trial", now).toISOString()).toBe("2026-12-09T12:00:00.000Z");
  });

  it("validates optional logRetentionDays against supported CloudWatch Logs periods", async () => {
    const { parseDeployConfig } = await import("./deploy.js");
    const valid = parseDeployConfig({
      allowedOrgs: ["acme"],
      providers: [{ id: "b", harness: "claude-code", auth: "bedrock" }],
      logRetentionDays: 90,
    });
    expect(valid.logRetentionDays).toBe(90);

    expect(() =>
      parseDeployConfig({
        allowedOrgs: ["acme"],
        providers: [{ id: "b", harness: "claude-code", auth: "bedrock" }],
        logRetentionDays: 45,
      }),
    ).toThrow(/retention/i);
  });
});
