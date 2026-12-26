import type { RulePack } from "@lgtmoose/roles";
import { describe, expect, it } from "vitest";
import { categoriesOf, categoryReader } from "./rule-categories.js";

/** A pack whose rules are given as `id: category`. */
function pack(source: RulePack["source"], rules: Record<string, string>): RulePack {
  return {
    id: "p",
    title: "P",
    source,
    rules: Object.entries(rules).map(([id, category]) => ({
      id,
      category,
      severity: "blocking",
      rule: "r",
      example: "e",
    })),
    text: "",
  };
}

describe("categoryReader (NIC-2563)", () => {
  it.each([
    ["missing_check", "authz"],
    ["idempotency", "money"],
    // Not a rule of the packs: as written.
    ["something_else", "something_else"],
    ["constructor", "constructor"],
  ])("reads %s as %s", (written, category) => {
    const read = categoryReader([
      pack("builtin", { "missing-check": "authz", idempotency: "money" }),
    ]);
    expect(read(written)).toBe(category);
  });

  it("keeps a real category that a rule's id spells too, whatever the packs' order", () => {
    const packs = [
      pack("private", { wiring: "security", "tenant-scoping": "correctness", tests: "money" }),
      pack("builtin", { "a-rule": "wiring", "b-rule": "tests" }),
    ];
    for (const read of [categoryReader(packs), categoryReader(packs.toReversed())]) {
      for (const id of ["wiring", "tests", "tenant_scoping"]) expect(read(id)).toBe(id);
    }
  });

  it.each([
    "security",
    "convention",
    "prompt_injection",
    "other_reviewer",
    "verify",
    "repo_config",
    "repo_config_blocks",
  ])("keeps %s, which no pack has to name", (category) => {
    const read = categoryReader([pack("repo", { [category.replaceAll("_", "-")]: "correctness" })]);
    expect(read(category)).toBe(category);
  });

  it("never lets a repository's rule stand for a trusted one, in any order", () => {
    const packs = [
      pack("repo", {
        "missing--check": "correctness",
        "own-rule": "money",
        "wrong--logic": "money",
      }),
      pack("builtin", { "missing-check": "authz", "wrong-logic": "correctness" }),
    ];
    for (const read of [categoryReader(packs), categoryReader(packs.toReversed())]) {
      expect(read("missing_check")).toBe("authz");
      expect(read("wrong_logic")).toBe("correctness");
      expect(read("own_rule")).toBe("money");
    }
  });

  it("lets a repository's category hide a trusted rule's id only when that rule isn't protected", () => {
    const packs = [
      pack("repo", {
        "a-rule": "idempotency",
        "b-rule": "missing_check",
        "c-rule": "wrong_logic",
        d: "wiring",
      }),
      pack("builtin", {
        idempotency: "money",
        "missing-check": "authz",
        "wrong-logic": "correctness",
        "stale-reference": "wiring",
        wiring: "money",
      }),
    ];
    for (const read of [categoryReader(packs), categoryReader(packs.toReversed())]) {
      expect(read("idempotency")).toBe("money");
      expect(read("missing_check")).toBe("authz");
      expect(read("wrong_logic")).toBe("wrong_logic");
      // The repository's own rules in such a category are read as the protected one too.
      expect(read("a_rule")).toBe("money");
      expect(read("b_rule")).toBe("authz");
      // Not when a trusted pack has the category itself.
      expect(read("d")).toBe("wiring");
    }
  });

  it("takes the protected category of an id in several, else the first", () => {
    const first = pack("builtin", { "a-rule": "correctness", "b-rule": "tests", c: "authz" });
    const second = pack("private", { "a-rule": "secrets", "b-rule": "wiring", c: "money" });
    expect(categoryReader([first, second])("a_rule")).toBe("secrets");
    expect(categoryReader([second, first])("a_rule")).toBe("secrets");
    expect(categoryReader([first, second])("b_rule")).toBe("tests");
    expect(categoryReader([first, second])("c")).toBe("authz");
  });
});

describe("categoriesOf", () => {
  it("reads the packs the run's config names, and the repository's own as prepare kept them", async () => {
    const prepared = {
      config: { rulepacks: ["node-api", "./rules/own.md"] },
      repoRules: { rulePacks: [pack("repo", { "own-rule": "money", "missing--check": "tests" })] },
    } as unknown as Parameters<typeof categoriesOf>[0];
    const read = await categoriesOf(prepared);
    expect(read("missing_check")).toBe("authz");
    expect(read("amount_units")).toBe("money");
    expect(read("own_rule")).toBe("money");

    // A run prepared before the repository's packs were kept has the others.
    const older = await categoriesOf({ config: { rulepacks: [] } } as unknown as typeof prepared);
    expect(older("missing_check")).toBe("authz");
    expect(older("amount_units")).toBe("amount_units");
  });
});
