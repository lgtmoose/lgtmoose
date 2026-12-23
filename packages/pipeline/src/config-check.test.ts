import { yamlKeyLine } from "@lgtmoose/config";
import type { FileDiff } from "@lgtmoose/git";
import { describe, expect, it, vi } from "vitest";
import {
  MAX_CHECKED_CONFIG,
  checkChangedConfig,
  invalidBaseConfigSummary,
} from "./config-check.js";

// The real one, with its calls counted.
vi.mock("@lgtmoose/config", { spy: true });

/** A diff that adds the lines of `text` numbered in `added`, every one by default. */
function diffOf(text: string, added?: readonly number[]): FileDiff {
  const lines = text.split("\n").map((line, i) => ({ text: line, newLine: i + 1 }));
  return {
    path: ".lgtmoose.yaml",
    status: "modified",
    oldBlob: undefined,
    newBlob: undefined,
    submodule: false,
    moved: false,
    mechanical: false,
    binary: false,
    hunks: [
      {
        oldStart: 1,
        oldLines: 1,
        newStart: 1,
        newLines: lines.length,
        lines: lines.map((line) => ({
          ...line,
          kind: added === undefined || added.includes(line.newLine) ? "add" : "context",
        })),
      },
    ],
  } as FileDiff;
}

const check = (text: string, added?: readonly number[]) =>
  checkChangedConfig(diffOf(text, added), text);

describe("checkChangedConfig", () => {
  it("says nothing about a valid or an empty copy", () => {
    expect(check("gate:\n  approve: false\n")).toBeUndefined();
    expect(check("")).toBeUndefined();
  });

  it("names nested keys and list items on their own lines", () => {
    const text =
      "gate:\n  approve: true\n  aprove: false\nreview:\n  trusted_bots:\n    - a[bot]\n    - b\n";
    expect(check(text, [3])).toMatchObject({
      inline: true,
      finding: { line: 3, title: "This `.lgtmoose.yaml` is invalid: `gate.aprove`" },
    });
    expect(check(text, [7])).toMatchObject({
      inline: true,
      finding: { line: 7, title: "This `.lgtmoose.yaml` is invalid: `review.trusted_bots[1]`" },
    });
  });

  it("shows no empty key for a file that isn't a set of keys", async () => {
    for (const text of ["- a\n- b\n", "just text\n"]) {
      const finding = check(text)?.finding;
      expect(finding?.title).toBe("This `.lgtmoose.yaml` is invalid: the file as a whole");
      expect(finding?.body).toContain("\n- Invalid input: expected object");
      const summary = await invalidBaseConfigSummary(text, async () => text);
      expect(summary).toContain("\n- Invalid input: expected object");
    }
  });

  it("is outside the diff when the change adds no line", () => {
    expect(check("a: 1\n", [])).toMatchObject({ inline: false, finding: { line: 1 } });
  });

  it("never repeats a value, nor a credential typed as a key", () => {
    const token = `ghp_${"aB3dE6gH9k".repeat(4)}`;
    for (const text of [
      `gate: ${token}\n`,
      `${token}: 1\n`,
      `gate:\n  ${token}: 1\n`,
      `skip: "${token}\n`,
      `skip: [${token}\ngate: {}\n`,
      `skip: *${token}\n`,
    ]) {
      const result = check(text);
      expect(result, text).toBeDefined();
      expect(JSON.stringify(result)).not.toContain(token.slice(0, 12));
    }
  });

  it("keeps a key from breaking out of its code span, and limits what it lists", () => {
    const result = check(`"x\`\\n\\n@team <b>\\u202e": 1\n${"k".repeat(1000)}: 1\n`);
    expect(result?.finding.title).toBe("This `.lgtmoose.yaml` is invalid: `x @team <b>`");
    expect(result?.finding.body.length).toBeLessThan(1500);

    const many = check(Array.from({ length: 40 }, (_, i) => `key${i}: 1\n`).join(""));
    expect(many?.finding.body).toContain("`key4`: unknown key\n- and 35 more\n");
  });

  it("looks for the line of the listed bad keys only", () => {
    vi.mocked(yamlKeyLine).mockClear();
    const text = Array.from({ length: 50 }, (_, i) => `key${i}: 1\n`).join("");
    expect(check(text)?.finding.line).toBe(1);
    // Each look parses the whole file again.
    expect(yamlKeyLine).toHaveBeenCalledTimes(5);
  });

  it("survives aliases, nesting and size meant to exhaust the parser", () => {
    const row = (name: string, of: string) => `${name}: &${name} [${`*${of},`.repeat(9)}]\n`;
    const bomb = `a: &a [x]\n${row("b", "a")}${row("c", "b")}${row("d", "c")}${row("e", "d")}`;
    expect(check(bomb)?.finding.body).toContain("can't be read as YAML");
    expect(check(`skip: ${"[".repeat(20_000)}`)).toBeDefined();
    expect(check(`gaet: "${"x".repeat(MAX_CHECKED_CONFIG)}"\n`)).toBeUndefined();
  });
});

describe("invalidBaseConfigSummary", () => {
  it("escapes the rules, and says how the fix gets here", async () => {
    const summary = await invalidBaseConfigSummary("review:\n  trigger: x\n", async () => "");
    expect(summary).toContain("- `review.trigger`: Invalid option: expected one of");
    expect(summary).toContain("\\|");
    expect(summary).toContain("merge the base branch into this pull request's branch");
  });

  it("says nothing when the base is valid", async () => {
    expect(await invalidBaseConfigSummary(undefined, async () => "gaet: 1")).toBeUndefined();
  });

  it("still names the base's error when the head can't be read", async () => {
    const summary = await invalidBaseConfigSummary("gaet: 1\n", async () => {
      throw new Error("boom");
    });
    expect(summary).toContain("`gaet`: unknown key");
    expect(summary).not.toContain("The copy on this pull request's branch");
  });
});
