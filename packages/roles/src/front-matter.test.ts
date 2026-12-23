import { describe, expect, it } from "vitest";
import { frontMatterGlobs, isExcludedFromReview, matchesAnyGlob } from "./front-matter.js";

const globsOf = (front: string, path = ".cursor/rules/a.mdc") =>
  frontMatterGlobs(path, `---\n${front}\n---\nUse cents.\n`);

describe("frontMatterGlobs", () => {
  it.each([
    ["one glob", "globs: src/**/*.tsx\nalwaysApply: false", ["src/**/*.tsx"]],
    ["a comma-separated string", "globs: docs/**/*.md, docs/*.mdx", ["docs/**/*.md", "docs/*.mdx"]],
    ["a value YAML can't hold unquoted", "globs: **/*.ts,*.tsx  # ours", ["**/*.ts", "*.tsx"]],
    ["commas in braces", "globs: {a,b}/**, c/*.{ts,tsx}", ["{a,b}/**", "c/*.{ts,tsx}"]],
    [
      "spaces after commas, and braces in a folder",
      "globs: a.ts, src/{a,b}/**",
      ["a.ts", "src/{a,b}/**"],
    ],
    ["a number range", "globs: v{1..3}/*.sql", ["v{1..3}/*.sql"]],
    ["a quoted string", 'globs: "a/**,b/**"', ["a/**", "b/**"]],
    ["a flow list", 'globs: ["a/**", "b/**"]', ["a/**", "b/**"]],
    ["a block list", 'globs:\n  - **/*.ts\n  - "b/**"', ["**/*.ts", "b/**"]],
    ["a leading !", "globs: !docs/**", ["!docs/**"]],
    ["a list under paths", 'paths:\n  - "src/**/*.ts"\n  - lib/**', ["src/**/*.ts", "lib/**"]],
    ["a comma-separated paths", "paths: **/*.ts, lib/**", ["**/*.ts", "lib/**"]],
    ["paths with no slash, at any depth", 'paths: ["*.md", "!*.ts"]', ["**/*.md", "!*.ts"]],
    ["applyTo", 'applyTo: "**/*.ts,*.tsx"', ["**/*.ts", "*.tsx"]],
    ["an applyTo YAML can't hold unquoted", "applyTo: **/*.rb", ["**/*.rb"]],
    ["the globs of every key", "globs: a/**\npaths: b/**\napplyTo: c/**", ["a/**", "b/**", "c/**"]],
    ["a description too", "description: Money.\nglobs: a/**", ["a/**"]],
  ])("reads %s", (_name, front, globs) => {
    expect(globsOf(front)).toEqual(globs);
  });

  it.each([
    ["alwaysApply: true", "globs: a/**\nalwaysApply: true"],
    ["an alwaysApply that isn't a boolean", 'globs: a/**\nalwaysApply: "yes"'],
    ["only a description", "description: Money rules.\nalwaysApply: false"],
    ["empty globs", "globs:\nalwaysApply: false"],
    ["an empty list", "globs: []"],
    ["an empty alwaysApply", "globs: a/**\nalwaysApply:"],
    ["empty paths", "paths:"],
    ["paths from the root with a leading /", "paths: [/*.md, src/**]"],
    ["an unusable applyTo", "applyTo: src/api"],
    ["one unusable key among others", "globs: a/**\npaths: src/api"],
    ["a key that is almost right", "applyto: a/**\npath: a/**"],
    ["a glob that isn't text", "globs: [a/**, 5]"],
    ["invalid YAML", "description: a: b\nglobs: a/**"],
    ["YAML nested too deep", `x: ${"[".repeat(4000)}\nglobs: a/**`],
    ["too much front matter", `globs: a/**\nx: ${"y".repeat(4096)}`],
    ["too many globs", `globs: ${"a/**,".repeat(51)}`],
    ["a glob that is too long", `globs: ${"a".repeat(201)}`],
    ["braces that don't pair", "globs: a/{b,c"],
    ["one unusable glob among others", "globs: a/**, ../b/**"],
    ["an absolute glob", "globs: /a/**"],
    ["a folder with a trailing slash", "globs: a/"],
    ["a space in braces", "globs: **/*.{ts, tsx}"],
    ["braces around one name", "globs: **/*.{tsx}"],
    ["empty braces", "globs: {}"],
    ["globs separated by a space", "globs: src/**/*.ts lib/**"],
    ["globs separated by a semicolon", "globs: **/*.ts;lib/**"],
    ["a list without dashes", "globs:\n  src/**\n  lib/**"],
    ["a list without dashes that starts with *", "globs:\n  **/*.ts\n  lib/**"],
    ["a text block", "globs: |\n  src/**\n  lib/**"],
    ["a text block of list items", "globs: |\n  - src/**\n  - lib/**"],
    ["a text block of one list item", "globs: |\n  - src/**"],
    ["double quotes on part of a value", 'globs: **/*.ts, "lib/**"'],
    ["single quotes on part of a value", "globs: **/*.ts, 'lib/**'"],
    ["a |", "globs: src/**|lib/**"],
    ["a folder's name alone", "globs: src/api"],
    ["a file name that could be a folder's", "globs: Makefile"],
    ["folders in braces", "globs: src/{api,lib}"],
    ["a dot folder", "globs: .github"],
    ["extensions with no `*`", "globs: .ts, .tsx"],
    ["folder names the matcher would read as a pattern", "globs: app/(shop)/[id]/**"],
  ])("applies a file everywhere with %s", (_name, front) => {
    expect(globsOf(front)).toBeUndefined();
  });

  it("applies a file everywhere with no front matter, or none that ends", () => {
    expect(frontMatterGlobs("a.mdc", "globs: a/**\n")).toBeUndefined();
    expect(frontMatterGlobs("a.mdc", "---\nglobs: a/**\n")).toBeUndefined();
  });

  it("applies one package's rule file everywhere: its globs may be relative to the package", () => {
    expect(globsOf("globs: src/**", "packages/a/.cursor/rules/a.mdc")).toBeUndefined();
  });
});

describe("isExcludedFromReview", () => {
  const excluded = (front: string, path = ".github/instructions/a.instructions.md") =>
    isExcludedFromReview(path, `---\n${front}\n---\nUse cents.\n`);

  it("excludes an instructions file that says code-review, with or without quotes", () => {
    expect(excluded('applyTo: "**"\nexcludeAgent: "code-review"')).toBe(true);
    expect(excluded("applyTo: **/*.ts\nexcludeAgent: code-review")).toBe(true);
  });

  it("keeps any other file", () => {
    expect(excluded('excludeAgent: "cloud-agent"')).toBe(false);
    expect(excluded('applyTo: "**"')).toBe(false);
    expect(excluded("a: b: c\nexcludeAgent: code-review")).toBe(false);
    expect(excluded("excludeAgent: code-review", "CLAUDE.md")).toBe(false);
    expect(isExcludedFromReview("a.instructions.md", "excludeAgent: code-review")).toBe(false);
  });
});

describe("matchesAnyGlob", () => {
  it("matches as the config's globs do: dot files, the root only for *.ts, and ! for the rest", () => {
    expect(matchesAnyGlob(["**/*.yml"], [".github/ci.yml"])).toBe(true);
    expect(matchesAnyGlob(["*.ts"], ["src/a.ts"])).toBe(false);
    expect(matchesAnyGlob(["!docs/**"], ["docs/a.md"])).toBe(false);
    expect(matchesAnyGlob(["!docs/**"], ["src/a.ts"])).toBe(true);
    expect(matchesAnyGlob(["src/**", "!src/gen/**"], ["src/gen/a.ts"])).toBe(true);
    expect(matchesAnyGlob(["!docs/**"], [])).toBe(false);
  });

  it("counts globs that take too long as matching, and doesn't try them again", () => {
    const hostile = [`${"*a".repeat(12)}*b`];
    const paths = ["a".repeat(255)];
    const started = performance.now();
    for (let i = 0; i < 100; i++) expect(matchesAnyGlob(hostile, paths)).toBe(true);
    // Hours without the time limit, and 25 seconds if every call ran into it.
    expect(performance.now() - started).toBeLessThan(10_000);
  });
});
