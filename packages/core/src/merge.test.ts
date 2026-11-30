import { describe, expect, it } from "vitest";
import type { Finding } from "./finding.js";
import { dedupeFindings, fingerprintParts } from "./fingerprint.js";
import {
  MAX_LISTED_PLACES,
  alsoAtText,
  compareSpecificity,
  looksDerived,
  mergeSameIssue,
  sameIssue,
} from "./merge.js";

const finding = (overrides: Partial<Finding> = {}): Finding => ({
  rule_category: "correctness",
  severity: "should_fix",
  path: "src/cache.ts",
  line: 10,
  side: "RIGHT",
  title: "Loop skips the last item",
  body: "The loop stops one short, so the last item is never totalled. Use `<=`.",
  evidence: "for (let i = 0; i < items.length - 1; i++) {",
  ...overrides,
});

// The pilot's generated-file shape (NIC-1220): one schema bug, on the OpenAPI document and on
// the types generated from it.
const schemaBody =
  "The `status` enum leaves out `archived`, which the API returns for closed orders, so clients reject those responses. Add `archived` to the enum.";
const onOpenapi = finding({
  rule_category: "contracts",
  path: "api/openapi.json",
  line: 412,
  title: "Order `status` enum is missing `archived`",
  body: schemaBody,
  evidence: '"enum": ["open", "paid"]',
});
const onTypes = finding({
  rule_category: "contracts",
  path: "packages/client/src/types.d.ts",
  line: 88,
  severity: "blocking",
  title: "Order `status` enum is missing `archived`",
  body: schemaBody,
  evidence: 'status: "open" | "paid";',
});

describe("sameIssue", () => {
  it("matches one bug reported on a file and the file generated from it", () => {
    expect(sameIssue(onOpenapi, onTypes)).toBe(true);
    expect(sameIssue(onTypes, onOpenapi)).toBe(true);
  });

  it("matches a .get()/.set() pair on adjacent lines", () => {
    const get = finding({
      line: 20,
      title: "`cache.get()` ignores the tenant id",
      body: "The cache key leaves out the tenant id, so one tenant can read another's entry.",
    });
    const set = finding({
      line: 21,
      title: "`cache.set()` ignores the tenant id",
      body: "The cache key leaves out the tenant id, so one tenant can overwrite another's entry.",
    });
    expect(sameIssue(get, set)).toBe(true);
  });

  it("keeps two different issues on adjacent lines apart", () => {
    const nullCheck = finding({
      line: 20,
      title: "`user` can be null here",
      body: "`findUser` returns null for a deleted account, and this dereferences it.",
    });
    const offByOne = finding({
      line: 21,
      title: "Loop skips the last item",
      body: "The loop stops one short, so the last item is never totalled. Use `<=`.",
    });
    expect(sameIssue(nullCheck, offByOne)).toBe(false);
  });

  it("keeps similar titles far apart in one file apart unless they're near-identical", () => {
    const a = finding({ line: 10, title: "`cache.get()` ignores the tenant id", body: "One." });
    const b = finding({ line: 80, title: "`cache.set()` ignores the tenant id", body: "Two." });
    expect(sameIssue(a, b)).toBe(false);
  });

  it("keeps adjacent problems told in the same words apart when their titles share nothing", () => {
    const body = "The bound drops the last item from the total.";
    const loop = finding({ line: 3, title: "Loop skips the last item", body });
    const price = finding({ line: 4, title: "Total adds the price before the discount", body });
    expect(sameIssue(loop, price)).toBe(false);
    // With some title words in common, the same body makes them one issue.
    expect(sameIssue(loop, { ...price, title: "Loop drops the last item" })).toBe(true);
  });

  it("needs the same rule category", () => {
    expect(sameIssue(onOpenapi, { ...onTypes, rule_category: "tests" })).toBe(false);
  });

  it("never merges a protected category or the injection detector's", () => {
    expect(
      sameIssue({ ...onOpenapi, rule_category: "authz" }, { ...onTypes, rule_category: "authz" }),
    ).toBe(false);
    expect(
      sameIssue(
        { ...onOpenapi, rule_category: "prompt_injection" },
        { ...onTypes, rule_category: "prompt_injection" },
      ),
    ).toBe(false);
  });

  it("needs the same side of the file for adjacent lines", () => {
    const a = finding({ line: 20, title: "Stub is never restored", body: "Add a restore." });
    const b = finding({
      line: 21,
      side: "LEFT",
      title: "Stub is never restored",
      body: "Add a restore.",
    });
    // Near-identical title and body: still the same issue, by the rule for places anywhere.
    expect(sameIssue(a, b)).toBe(true);
    expect(sameIssue(a, { ...b, title: "Spy never restored after test" })).toBe(false);
  });
});

describe("looksDerived and compareSpecificity", () => {
  it("knows generated files by their path", () => {
    expect(looksDerived("packages/client/src/types.d.ts")).toBe(true);
    expect(looksDerived("src/__generated__/schema.ts")).toBe(true);
    expect(looksDerived("src/api.generated.ts")).toBe(true);
    expect(looksDerived("api/openapi.json")).toBe(false);
    expect(looksDerived("src/generate.ts")).toBe(false);
  });

  it("puts a source file before a derived one, then the new side, path and line", () => {
    expect(compareSpecificity(onOpenapi, onTypes)).toBeLessThan(0);
    expect(compareSpecificity(finding({ side: "LEFT" }), finding())).toBeGreaterThan(0);
    expect(compareSpecificity(finding({ path: "a.ts" }), finding({ path: "b.ts" }))).toBeLessThan(
      0,
    );
    expect(compareSpecificity(finding({ line: 3 }), finding({ line: 9 }))).toBeLessThan(0);
  });
});

describe("mergeSameIssue", () => {
  it("posts one bug on two files once, at the source, listing the generated file", () => {
    const merged = mergeSameIssue([onTypes, onOpenapi]);
    expect(merged).toHaveLength(1);
    const [only] = merged;
    expect(only?.primary).toBe(onOpenapi);
    expect(only?.merged).toEqual([onTypes]);
    expect(only?.alsoAt).toEqual([
      { path: "packages/client/src/types.d.ts", line: 88, side: "RIGHT" },
    ]);
    // At the group's most severe severity, its body listing the other place.
    expect(only?.finding.path).toBe("api/openapi.json");
    expect(only?.finding.severity).toBe("blocking");
    expect(only?.finding.body).toBe(
      `${schemaBody}\n\nThe same issue is also at:\npackages/client/src/types.d.ts:88`,
    );
  });

  it("picks the same place whatever order the batches came in", () => {
    const a = mergeSameIssue([onOpenapi, onTypes])[0]?.finding;
    const b = mergeSameIssue([onTypes, onOpenapi])[0]?.finding;
    expect(a).toEqual(b);
  });

  it("leaves two different issues on adjacent lines as two findings", () => {
    const a = finding({ line: 20, title: "`user` can be null here", body: "Check for null." });
    const b = finding({ line: 21 });
    const merged = mergeSameIssue([a, b]);
    expect(merged.map((entry) => entry.finding)).toEqual([a, b]);
    expect(merged.every((entry) => entry.merged.length === 0)).toBe(true);
  });

  it("groups transitively and keeps the order of each group's first finding", () => {
    const other = finding({ path: "src/other.ts", title: "Unrelated", body: "Unrelated." });
    const restore = (line: number) =>
      finding({
        rule_category: "tests",
        path: "test/cache.test.ts",
        line,
        title: "`sinon.restore()` is never called",
        body: "Stubs leak into the next test. Call `sinon.restore()` in `afterEach`.",
      });
    const merged = mergeSameIssue([other, restore(30), restore(33), restore(36)]);
    expect(merged).toHaveLength(2);
    expect(merged[0]?.finding).toBe(other);
    expect(merged[1]?.finding.line).toBe(30);
    expect(merged[1]?.alsoAt.map((place) => place.line)).toEqual([33, 36]);
  });

  it("lists at most MAX_LISTED_PLACES places, and counts the rest", () => {
    const places = Array.from({ length: MAX_LISTED_PLACES + 2 }, (_, i) => ({
      path: `src/f${String(i).padStart(2, "0")}.ts`,
      line: 1,
      side: "RIGHT" as const,
    }));
    const text = alsoAtText(places);
    expect(text.split("\n")).toHaveLength(MAX_LISTED_PLACES + 2);
    expect(text.endsWith("and 2 more places")).toBe(true);
  });
});

describe("dedupeFindings with merged candidates", () => {
  const parts = (f: Finding) =>
    fingerprintParts({
      ruleCategory: f.rule_category,
      path: f.path,
      title: f.title,
      code: [f.evidence],
    });

  it("drops a merged finding when one of its other places is already on the PR", () => {
    const known = [{ fingerprint: "fp1:known", parts: parts(onTypes) }];
    const result = dedupeFindings(
      [{ finding: onOpenapi, parts: parts(onOpenapi), others: [parts(onTypes)] }],
      known,
    );
    expect(result.kept).toEqual([]);
    expect(result.dropped).toEqual([
      { finding: onOpenapi, reason: "similar", matched: "fp1:known" },
    ]);
  });

  it("keeps the fingerprint of its most specific place", () => {
    const result = dedupeFindings(
      [{ finding: onOpenapi, parts: parts(onOpenapi), others: [parts(onTypes)] }],
      [],
    );
    const alone = dedupeFindings([{ finding: onOpenapi, parts: parts(onOpenapi) }], []);
    expect(result.kept[0]?.fingerprint).toBe(alone.kept[0]?.fingerprint);
  });
});
