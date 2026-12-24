import { describe, expect, it } from "vitest";
import { buildRecheckPrompt } from "./recheck.js";
import { REPO_SETTINGS_LIMIT, renderRepoSettings } from "./repo-settings.js";
import { buildReviewerParts, type ReviewerPromptInput } from "./reviewer.js";
import { TOTAL_PATCH, fileDiff } from "./testing/fixtures.js";

const settings = [{ key: "registries", description: "Extra hosts to trust." }];

const reviewer: ReviewerPromptInput = {
  pr: { title: "t", body: "b", author: "a", baseRef: "main", headRef: "h" },
  conventions: [],
  rulePacks: [],
  batch: { files: [{ file: fileDiff(TOTAL_PATCH), depth: "full" }] },
};

const recheck = {
  targets: [
    {
      id: "F1",
      severity: "blocking" as const,
      ruleCategory: "security",
      title: "Trusts a whole host",
      body: "Scope it.",
      path: ".lgtmoose.yaml",
      line: 2,
      raisedAtSha: "a".repeat(40),
    },
  ],
  headSha: "b".repeat(40),
  sinceSha: "c".repeat(40),
  diff: "+x",
};

describe("renderRepoSettings (NIC-2333)", () => {
  it("describes each setting, and leaves the judgement to the reader", () => {
    const text = renderRepoSettings(settings);
    expect(text).toContain("- `registries`: Extra hosts to trust.");
    expect(text).toContain("no reason to accept its value");
    expect(text).not.toContain("left out");
    expect(renderRepoSettings([])).toBeUndefined();
  });

  it("stops at the limit, keeps whole descriptions and counts the rest", () => {
    const many = Array.from({ length: 50 }, (_, i) => ({
      key: `k${i}`,
      description: "d".repeat(i === 1 ? REPO_SETTINGS_LIMIT : 500),
    }));
    const text = renderRepoSettings(many) ?? "";
    const lines = text.split("\n").filter((line) => line.startsWith("- `k"));
    expect(lines.join("\n").length).toBeLessThanOrEqual(REPO_SETTINGS_LIMIT);
    expect(lines.every((line) => line.endsWith("d".repeat(500)))).toBe(true);
    // One too long for what's left doesn't stop those after it.
    expect(text).toContain("- `k2`");
    expect(text).not.toContain("- `k1`");
    expect(text).toContain(`${50 - lines.length} more of the file's settings are left out here`);
  });

  it("goes in the reviewer's own batch part, and changes nothing without settings", () => {
    const without = buildReviewerParts(reviewer);
    const parts = buildReviewerParts({ ...reviewer, repoSettings: settings });
    expect(parts.system).toBe(without.system);
    expect(parts.shared).toBe(without.shared);
    expect(parts.prompt).toBe(`${renderRepoSettings(settings)}\n\n${without.prompt}`);
    expect(buildReviewerParts({ ...reviewer, repoSettings: [] })).toEqual(without);
  });

  it("goes before the recheck's diff, and changes nothing without settings", () => {
    const without = buildRecheckPrompt(recheck);
    const text = buildRecheckPrompt({ ...recheck, repoSettings: settings });
    expect(text.replace(`${renderRepoSettings(settings)}\n\n`, "")).toBe(without);
    expect(text.indexOf("# Settings in")).toBeLessThan(text.indexOf("# What changed since"));
    expect(buildRecheckPrompt({ ...recheck, repoSettings: [] })).toBe(without);
  });
});
