import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  FINDING_LIMITS,
  findingSchema,
  fingerprint,
  isProtectedCategory,
  keepMostSevere,
  reviewerOutputSchema,
  sameIssue,
  type Finding,
} from "./index.js";

const finding: Finding = {
  rule_category: "correctness",
  severity: "blocking",
  path: "src/total.ts",
  line: 12,
  side: "RIGHT",
  title: "The loop skips the last item",
  body: "`i < items.length - 1` stops one short, so the total misses the last price.",
  evidence: "for (let i = 0; i < items.length - 1; i++) {",
};

describe("findingSchema", () => {
  it("accepts a minimal finding", () => {
    expect(findingSchema.parse(finding)).toEqual(finding);
  });

  it("accepts a range with a suggestion", () => {
    const range = { ...finding, start_line: 10, suggestion: "for (const item of items) {" };
    expect(findingSchema.parse(range)).toEqual(range);
  });

  it("accepts a deleted line on the LEFT side", () => {
    expect(findingSchema.safeParse({ ...finding, side: "LEFT" }).success).toBe(true);
  });

  it("keeps explains_check when it names a CI signal (NIC-1240)", () => {
    expect(findingSchema.parse({ ...finding, explains_check: "test" })).toEqual({
      ...finding,
      explains_check: "test",
    });
    expect(findingSchema.safeParse({ ...finding, explains_check: "" }).success).toBe(false);
  });

  it.each([
    ["an unknown severity", { severity: "critical" }],
    ["an unknown side", { side: "BOTH" }],
    ["line 0", { line: 0 }],
    ["a fractional line", { line: 1.5 }],
    ["an empty path", { path: "" }],
    ["empty evidence", { evidence: "" }],
    ["an empty category", { rule_category: "" }],
    ["a category with nothing usable", { rule_category: " -- " }],
    ["a category in another script", { rule_category: "安全" }],
    ["a category that starts with a digit", { rule_category: "2fa" }],
    ["a category that is null", { rule_category: null }],
    ["start_line after line", { start_line: 13 }],
  ])("rejects %s", (_name, change) => {
    expect(findingSchema.safeParse({ ...finding, ...change }).success).toBe(false);
  });

  it("rejects a finding with a required field missing", () => {
    const partial: Partial<Finding> = { ...finding };
    delete partial.evidence;
    expect(findingSchema.safeParse(partial).success).toBe(false);
  });
});

describe("a category in another style (NIC-2555)", () => {
  const read = (category: string) =>
    findingSchema.parse({ ...finding, rule_category: category }).rule_category;

  it.each([
    ["tenant-scoping", "tenant_scoping"],
    ["Tenant Scoping", "tenant_scoping"],
    ["tenantScoping", "tenant_scoping"],
    ["TENANT_SCOPING", "tenant_scoping"],
    ["tenant - scoping", "tenant_scoping"],
    ["AuthZ", "authz"],
    ["Authz", "authz"],
    [" money\n", "money"],
    ["`secrets`", "secrets"],
    ["error/handling:", "error_handling"],
    ["n-plus-1", "n_plus_1"],
  ])("reads %j as %s", (written, id) => {
    expect(read(written)).toBe(id);
  });

  it.each(["correctness", "tenant_scoping", "other_reviewer", "a__b", "a_"])(
    "leaves %s, valid already, as it is, so a stored finding still matches itself",
    (id) => {
      expect(read(id)).toBe(id);
    },
  );

  it("protects a protected category whatever its style", () => {
    const [stored, now] = ["tenant_scoping", "Tenant-Scoping"].map((category) =>
      findingSchema.parse({ ...finding, rule_category: category }),
    ) as [Finding, Finding];
    expect(isProtectedCategory(now.rule_category)).toBe(true);
    // Alike in all else, but one that's protected is never merged.
    expect(sameIssue(stored, now)).toBe(false);
    const print = ({ rule_category: ruleCategory, path, title, evidence }: Finding) =>
      fingerprint({ ruleCategory, path, title, code: [evidence] });
    expect(print(now)).toBe(print(stored));
  });

  // A change here changes what the model sees, which needs an eval.
  it("doesn't change the JSON Schema the model sees", () => {
    for (const options of [{}, { io: "input", target: "draft-7" }] as const) {
      const json = z.toJSONSchema(findingSchema, options);
      expect(JSON.stringify(json.properties?.rule_category)).toBe(
        '{"type":"string","pattern":"^[a-z][a-z0-9_]*$","description":"The rule category this finding falls under, such as correctness or tests. Use a category id from the rule packs, or convention for a rule from the repo\'s convention files."}',
      );
      expect(json.required).toContain("rule_category");
    }
  });

  it("asks for a repair in the same words", () => {
    const { error } = findingSchema.safeParse({ ...finding, rule_category: "--" });
    expect(z.prettifyError(error!)).toBe(
      "✖ Invalid string: must match pattern /^[a-z][a-z0-9_]*$/\n  → at rule_category",
    );
  });
});

describe("reviewerOutputSchema", () => {
  it("accepts an empty list", () => {
    expect(reviewerOutputSchema.parse({ findings: [] })).toEqual({ findings: [] });
  });

  it("converts to JSON Schema for the harness", () => {
    expect(z.toJSONSchema(reviewerOutputSchema)).toMatchSnapshot();
  });
});

describe("finding limits", () => {
  const base = {
    rule_category: "correctness",
    severity: "nit",
    path: "a.ts",
    line: 1,
    side: "RIGHT",
    title: "t",
    body: "b",
    evidence: "e",
  };

  it("accepts more than the soft limit but refuses a flood", () => {
    const many = Array.from({ length: FINDING_LIMITS.findingsPerRun + 5 }, () => base);
    expect(reviewerOutputSchema.safeParse({ findings: many }).success).toBe(true);
    const flood = Array.from({ length: FINDING_LIMITS.findingsHardMax + 1 }, () => base);
    expect(reviewerOutputSchema.safeParse({ findings: flood }).success).toBe(false);
  });

  it("keeps the most severe findings, in order", () => {
    const at = (severity: Finding["severity"], line: number) =>
      ({ ...base, severity, line }) as Finding;
    const findings = [at("nit", 1), at("blocking", 2), at("should_fix", 3), at("blocking", 4)];
    expect(keepMostSevere(findings, 3)).toEqual({
      kept: [at("blocking", 2), at("should_fix", 3), at("blocking", 4)],
      dropped: 1,
    });
    expect(keepMostSevere(findings).dropped).toBe(0);
  });

  it.each(["body", "evidence", "suggestion"] as const)("refuses an overlong %s", (field) => {
    const text = "x".repeat(FINDING_LIMITS[field] + 1);
    expect(findingSchema.safeParse({ ...base, [field]: text }).success).toBe(false);
  });
});
