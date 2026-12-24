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
  checkChangedConfig(diffOf(text, added), text)[0];

/** A valid single-app `verify` block. */
const VERIFY =
  "verify:\n  image: node24\n  start: [a]\n  ready: { port: 3000 }\n  environment: qa\n  branches: [main]\n";

describe("checkChangedConfig", () => {
  it("says nothing about a valid or an empty copy", () => {
    expect(check("gate:\n  approve: false\n")).toBeUndefined();
    expect(check("")).toBeUndefined();
  });

  it("names a gate.fail_on it can't use (NIC-2364)", () => {
    expect(check("gate:\n  fail_on: should_fix\n")).toBeUndefined();
    expect(check("gate:\n  fail_on: nit\n", [2])).toMatchObject({
      inline: true,
      finding: { line: 2, title: "This `.lgtmoose.yaml` is invalid: `gate.fail_on`" },
    });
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

describe("checkChangedConfig on the verify and decline blocks (NIC-2121)", () => {
  it("says nothing about valid or empty ones", () => {
    expect(check(`${VERIFY}decline:\n  blocking_by: [nick]\n`)).toBeUndefined();
    expect(check("verify:\ndecline:\n")).toBeUndefined();
  });

  it("names the bad keys on their lines, and that the block is ignored, not that reviews fail", () => {
    const text = `${VERIFY}  hsots: [a.example.com]\n`;
    expect(checkChangedConfig(diffOf(text, [6, 7]), text)).toMatchObject([
      {
        inline: true,
        finding: {
          severity: "should_fix",
          line: 7,
          title: "This `.lgtmoose.yaml` has a block that's ignored: `verify.hsots`",
        },
      },
    ]);
    const body = check(text)?.finding.body;
    expect(body).toContain("can't use the `verify` block in this copy");
    expect(body).toContain("- `verify.hsots`: unknown key\n");
    expect(body).toContain("no verify run starts");
    expect(body).toContain("upgrade LGTMoose before using it");
    expect(body).not.toContain("every review");
    expect(body).not.toContain("nobody can decline");

    const decline = check("decline:\n  blocking_by: [ok, '@alice']\n  blocking: []\n")?.finding;
    expect(decline?.line).toBe(2);
    expect(decline?.body).toContain(
      "- `decline.blocking_by[1]`: decline.blocking_by holds GitHub logins\n- `decline.blocking`: unknown key\n",
    );
    expect(decline?.body).toContain("nobody can decline a blocking finding");
    expect(decline?.body).not.toContain("no verify run");
  });

  it("raises one finding for both blocks, beside the one for the rest of the file", () => {
    const text = "gaet: 1\nverify: [1]\ndecline:\n  others: []\n";
    const [file, blocks, ...rest] = checkChangedConfig(diffOf(text), text);
    expect(rest).toEqual([]);
    expect(file).toEqual(check("gaet: 1\n"));
    expect(blocks?.finding.line).toBe(2);
    expect(blocks?.finding.body).toContain("the `verify` and `decline` blocks in this copy");
    expect(blocks?.finding.body).toMatch(/- `verify`: .*\n- `decline\.others`: unknown key\n/);
  });

  it("leaves a file that isn't YAML to the file's finding", () => {
    for (const text of ['verify: "x\n', "verify: *x\n", "- verify\n"]) {
      const found = checkChangedConfig(diffOf(text), text);
      expect(found.map(({ finding }) => finding.rule_category)).toEqual(["repo_config"]);
    }
  });

  it("never repeats a value, nor a credential typed as a key", () => {
    // Also a plain host and name, which no redaction would catch.
    const host = "internal-host.example.org";
    const token = `ghp_${"aB3dE6gH9k".repeat(4)}`;
    const app = `    - { name: secret-name, paths: ["**"], start: [a], ready: { url: "https://${host}/x" }, environment: qa }\n`;
    for (const text of [
      `verify:\n  image: node24\n  branches: [main]\n  apps:\n${app}${app}`,
      VERIFY.replace("{ port: 3000 }", `{ url: "https://${host}/x" }`),
      `${VERIFY}  ${token}: 1\n`,
      `verify: ${token}\n`,
      `decline:\n  ${token}: 1\n`,
      `decline:\n  blocking_by: [${token}, ${host}]\n`,
    ]) {
      const result = check(text);
      expect(result, text).toBeDefined();
      for (const value of [host, "secret-name", token.slice(0, 12)]) {
        expect(JSON.stringify(result)).not.toContain(value);
      }
    }
  });

  it("keeps a key from breaking out of its code span, and limits what it lists", () => {
    const odd = check(`decline:\n  "x\`\\n\\n@team <b>\\u202e": 1\n  ${"k".repeat(1000)}: 1\n`);
    expect(odd?.finding.body).toContain("\n- `decline.x @team <b>`: unknown key\n");
    expect(odd?.finding.body.length).toBeLessThan(1500);
    const many = Array.from({ length: 40 }, (_, i) => `  key${i}: 1\n`).join("");
    expect(check(VERIFY + many)?.finding.body).toContain(
      "`verify.key4`: unknown key\n- and 35 more\n",
    );
  });
});

describe("invalidBaseConfigSummary", () => {
  it("isn't for an invalid verify or decline block, which fails no review", async () => {
    const base = "verify: 1\ndecline: 1\n";
    expect(await invalidBaseConfigSummary(base, async () => "")).toBeUndefined();
  });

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
