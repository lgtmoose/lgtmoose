import { describe, expect, it } from "vitest";
import { ConfigError } from "./errors.js";
import {
  DEFAULT_CONVENTIONS,
  parseDeclineList,
  parseRepoConfigYaml,
  yamlKeyLine,
  statusLabels,
} from "./repo.js";

describe("parseRepoConfigYaml", () => {
  it("gives the defaults for a missing or empty file", () => {
    const expected = {
      rulepacks: ["generic"],
      conventions: [...DEFAULT_CONVENTIONS],
      tiers: {},
      skip: [],
      include: [],
      registries: [],
      gate: { check_run: "required", approve: true, nit_cap: 10, nits: "inline" },
      injection: { allow: [] },
      secrets: { allow: [] },
      review: {
        trigger: "auto",
        on_push: "auto",
        label: "lgtmoose:review",
        label_once: false,
        trusted_bots: [],
        wait_for_checks: "off",
        wait_timeout_minutes: 60,
        full_before_approval_lines: 400,
        related_code: true,
      },
      decline: { blocking_by: [] },
      checks: [],
      labels: { pending: "Ready for Review", changes: "Requires Changes", approved: "Approved" },
      verify_plan: { enabled: false },
      walkthrough: { enabled: true },
      learnings: { sync: { enabled: false } },
      budgets: { per_pull_request: {} },
    };
    expect(parseRepoConfigYaml(undefined)).toEqual(expected);
    expect(parseRepoConfigYaml("")).toEqual(expected);
  });

  it("opts in to the verification plan (NIC-1242)", () => {
    expect(parseRepoConfigYaml("verify_plan:\n  enabled: true\n").verify_plan).toEqual({
      enabled: true,
    });
    expect(() => parseRepoConfigYaml("verify_plan:\n  enabled: yes please\n")).toThrow(ConfigError);
  });

  it("turns the walkthrough off (NIC-1641)", () => {
    expect(parseRepoConfigYaml("walkthrough:\n  enabled: false\n").walkthrough).toEqual({
      enabled: false,
    });
    expect(() => parseRepoConfigYaml("walkthrough:\n  enabled: maybe\n")).toThrow(ConfigError);
  });

  it("opts in to the learnings sync PR (NIC-838)", () => {
    expect(parseRepoConfigYaml("learnings:\n  sync:\n    enabled: true\n").learnings).toEqual({
      sync: { enabled: true },
    });
    expect(() => parseRepoConfigYaml("learnings:\n  sync:\n    on: true\n")).toThrow(ConfigError);
  });

  it("reads who may decline blocking findings, lowercased, as GitHub logins (NIC-1203)", () => {
    expect(
      parseRepoConfigYaml("decline:\n  blocking_by: [NickM, nickm, alex-b]\n").decline,
    ).toEqual({ blocking_by: ["nickm", "alex-b"] });
    expect(parseDeclineList("decline:\n  blocking_by: [NickM, nickm]\n")).toEqual(["nickm"]);
    expect(parseDeclineList(undefined)).toEqual([]);
  });

  it("never fails the whole config on an invalid decline list, which is validated on its own (NIC-1203)", () => {
    const many = Array.from({ length: 21 }, (_, i) => `u${i}`).join(", ");
    for (const text of [
      "decline:\n  blocking_by: ['@alice']\nskip: ['docs/**']\n",
      "decline:\n  others: []\nskip: ['docs/**']\n",
      `decline:\n  blocking_by: [${many}]\nskip: ['docs/**']\n`,
    ]) {
      // The review reads the rest, and the list as empty.
      const config = parseRepoConfigYaml(text);
      expect(config.decline).toEqual({ blocking_by: [] });
      expect(config.skip).toEqual(["docs/**"]);
      // The decline paths are told it's invalid, with its keys.
      expect(() => parseDeclineList(text)).toThrow(ConfigError);
    }
    try {
      parseDeclineList("decline:\n  blocking_by: ['@alice']\n");
    } catch (error) {
      expect((error as ConfigError).issues.map((issue) => issue.path)).toEqual([
        "decline.blocking_by[0]",
      ]);
    }
    // A problem elsewhere in the file doesn't touch the list.
    expect(parseDeclineList("decline:\n  blocking_by: [nick]\nnot_a_key: 1\n")).toEqual(["nick"]);
  });

  it("parses the example from the architecture doc", () => {
    const config = parseRepoConfigYaml(`
rulepacks: [generic, security, typescript, ./rules/our-tenancy.md]
conventions: [CLAUDE.md, AGENTS.md, .cursor/rules/*.mdc]
tiers:
  1: ["src/middleware/**", "src/auth/**"]
  2: ["src/payments/**"]
skip: ["**/generated/**", "dist/**"]
gate: { check_run: required, approve: true, nit_cap: 10 }
labels: { pending: "Ready for Review", changes: "Requires Changes", approved: "Approved" }
`);
    expect(config.rulepacks).toContain("./rules/our-tenancy.md");
    expect(config.tiers).toEqual({
      "1": ["src/middleware/**", "src/auth/**"],
      "2": ["src/payments/**"],
    });
    expect(config.gate.nit_cap).toBe(10);
  });

  it("takes inline or collapsed for gate.nits (NIC-2115)", () => {
    expect(parseRepoConfigYaml("gate: { nits: collapsed }\n").gate.nits).toBe("collapsed");
    expect(() => parseRepoConfigYaml("gate: { nits: hidden }\n")).toThrow(ConfigError);
  });

  it("parses include globs and rejects empty ones", () => {
    expect(parseRepoConfigYaml('include: ["src/build/**"]\n').include).toEqual(["src/build/**"]);
    expect(() => parseRepoConfigYaml('include: [""]\n')).toThrow(ConfigError);
  });

  it("fills missing nested defaults when a section is partly set", () => {
    const config = parseRepoConfigYaml("gate:\n  approve: false\nlabels:\n  approved: LGTM\n");
    expect(config.gate).toEqual({
      check_run: "required",
      approve: false,
      nit_cap: 10,
      nits: "inline",
    });
    expect(statusLabels(config)).toEqual(["Ready for Review", "Requires Changes", "LGTM"]);
  });

  it("names the bad key", () => {
    try {
      parseRepoConfigYaml("tiers:\n  9: ['src/**']\n");
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigError);
      expect((error as ConfigError).issues[0]?.path).toBe("tiers.9");
    }
  });

  it("reports invalid YAML with its line number", () => {
    expect(() => parseRepoConfigYaml("rulepacks: [generic\nskip: x\n")).toThrow(
      /\.lgtmoose\.yaml is invalid:\n {2}- \(root\): not valid YAML/,
    );
  });

  it("rejects unknown keys", () => {
    expect(() => parseRepoConfigYaml("rulepack: [generic]\n")).toThrow(/rulepack/);
  });

  it("takes target branches whose PRs start no automatic review", () => {
    const parse = (text: string) => parseRepoConfigYaml(text).review;
    // No key without it: the config's hash, which an earlier full review is matched by, stays.
    expect(parse("")).not.toHaveProperty("skip_target_branches");
    expect(
      parse("review:\n  skip_target_branches: [staging, release/*]\n").skip_target_branches,
    ).toEqual(["staging", "release/*"]);
    for (const value of ["staging", '[""]', "[1]"]) {
      expect(() => parse(`review:\n  skip_target_branches: ${value}\n`)).toThrow(
        /skip_target_branches/,
      );
    }
    // Limited, since matching one backtracks.
    const list = (globs: string[]) =>
      parse(`review:\n  skip_target_branches: ${JSON.stringify(globs)}\n`);
    const most = Array.from({ length: 20 }, () => "*".padEnd(99, "a") + "*");
    expect(list([...most.slice(4), "**", "release/**", "*/v[0-9]?", "a+b@c!d"])).toBeDefined();
    expect(() => list([...most, "main"])).toThrow(/skip_target_branches/);
    expect(() => list(["a".repeat(101)])).toThrow(/at most 100 characters/);
    for (const bad of ["*a*a*", "**/*", "{a,b}", "@(a|b)", "!(main)", "+(a)", "a)"]) {
      expect(() => list([bad])).toThrow(/at most two \* .* no braces or parentheses/);
    }
  });

  it("pauses after a set number of automatic reviews, and never when unset", () => {
    expect(parseRepoConfigYaml("").review.auto_pause_after).toBeUndefined();
    expect(parseRepoConfigYaml("review:\n  auto_pause_after: 3\n").review.auto_pause_after).toBe(3);
    expect(() => parseRepoConfigYaml("review:\n  auto_pause_after: 0\n")).toThrow(
      /auto_pause_after/,
    );
    expect(() => parseRepoConfigYaml("review:\n  auto_pause_after: 51\n")).toThrow(
      /auto_pause_after/,
    );
  });

  it("reads gate.human_approval strictly, and leaves it unset by default (NIC-1983)", () => {
    const read = (yaml: string) =>
      parseRepoConfigYaml(`gate:\n  human_approval: ${yaml}\n`).gate.human_approval;
    expect(parseRepoConfigYaml("").gate.human_approval).toBeUndefined();
    expect(read("{ paths: ['infra/**'], over_lines: 500 }")).toEqual({
      paths: ["infra/**"],
      over_lines: 500,
    });
    expect(read("{ over_lines: 1 }")).toEqual({ over_lines: 1 });
    for (const bad of [
      "{ paths: 'infra/**' }",
      "{ paths: [''] }",
      "{ over_lines: 0 }",
      "{ over_lines: 1.5 }",
      "{ over_lines: '500' }",
      "{ over_lines: 1000001 }",
      "{ path: ['infra/**'] }",
      "true",
    ]) {
      expect(() => read(bad), bad).toThrow(/gate\.human_approval/);
    }
  });

  it("reads gate.fail_on, and leaves it unset by default (NIC-2364)", () => {
    // Unset, not filled in: a config is compared with the one an earlier review stored.
    expect(parseRepoConfigYaml("gate: { approve: true }").gate).not.toHaveProperty("fail_on");
    for (const value of ["blocking", "should_fix"]) {
      expect(parseRepoConfigYaml(`gate:\n  fail_on: ${value}\n`).gate.fail_on).toBe(value);
    }
    for (const bad of ["nit", "should-fix", "true", "[should_fix]"]) {
      expect(() => parseRepoConfigYaml(`gate:\n  fail_on: ${bad}\n`), bad).toThrow(/gate\.fail_on/);
    }
  });

  it("reads named checks, and refuses a duplicate or a name that can't be cited (NIC-1241)", () => {
    expect(parseRepoConfigYaml("").checks).toEqual([]);
    expect(
      parseRepoConfigYaml(
        "checks:\n  - name: migration-rollback\n    instruction: A migration has a rollback.\n    mode: error\n",
      ).checks,
    ).toEqual([
      {
        name: "migration-rollback",
        instruction: "A migration has a rollback.",
        mode: "error",
      },
    ]);
    expect(() =>
      parseRepoConfigYaml(
        "checks:\n  - name: Migration\n    instruction: A migration has a rollback.\n    mode: error\n",
      ),
    ).toThrow(/checks\[0\]\.name/);
    expect(() =>
      parseRepoConfigYaml(`checks:
  - name: migration-rollback
    instruction: A migration has a rollback.
    mode: error
  - name: migration-rollback
    instruction: Something else.
    mode: warning
`),
    ).toThrow(/unique/);
  });

  it("applies defaultRulepacks when .lgtmoose.yaml omits rulepacks and lets explicit YAML override", () => {
    expect(
      parseRepoConfigYaml(undefined, { defaultRulepacks: ["generic", "security", "typescript"] })
        .rulepacks,
    ).toEqual(["generic", "security", "typescript"]);
    expect(
      parseRepoConfigYaml("skip: [dist/**]\n", {
        defaultRulepacks: ["generic", "security", "react"],
      }).rulepacks,
    ).toEqual(["generic", "security", "react"]);
    expect(
      parseRepoConfigYaml("rulepacks: [generic, ci-cd]\n", {
        defaultRulepacks: ["generic", "security", "react"],
      }).rulepacks,
    ).toEqual(["generic", "ci-cd"]);
  });
});

describe("yamlKeyLine", () => {
  it("finds a key's line, or its deepest parent's when the key isn't there", () => {
    const text =
      "# top\ngate:\n  approve: true\ntiers:\n  1: [a]\nchecks:\n  - name: x\n  - mode: off\n";
    expect(yamlKeyLine(text, ["gate", "approve"])).toBe(3);
    expect(yamlKeyLine(text, ["tiers", "1"])).toBe(5);
    expect(yamlKeyLine(text, ["checks", 1, "name"])).toBe(8);
    expect(yamlKeyLine(text, ["gone"])).toBeUndefined();
  });
});

describe("registries", () => {
  it("takes hosts, and a GitHub owner or repository (NIC-2272)", () => {
    const good = [
      "npm.acme.internal",
      "github.com",
      "github.com/acme",
      "github.com/acme/my.tool_1",
    ];
    expect(parseRepoConfigYaml(JSON.stringify({ registries: good })).registries).toEqual(good);
    for (const bad of [
      "github.com/",
      "github.com/acme/",
      "github.com/acme/tool/releases",
      "github.com/*",
      "github.com/acme/tool.git",
      "npm.github.com/acme",
      "https://github.com/acme",
      "gitlab.com/acme",
      "Github.com/acme",
      "githubxcom/acme",
    ]) {
      expect(() => parseRepoConfigYaml(JSON.stringify({ registries: [bad] })), bad).toThrow(
        ConfigError,
      );
    }
  });
});
