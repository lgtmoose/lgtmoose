import { blockerLine, blockerText, type Finding, type FindingBlocker } from "@lgtmoose/core";
import type { FileDiff, Hunk } from "@lgtmoose/git";
import type { PlannedFile, SkippedFile } from "@lgtmoose/planner";
import { describe, expect, it } from "vitest";
import {
  GITHUB_COMMENT_LIMIT,
  VERIFY_PLAN_SECTION_LIMIT,
  renderSummary,
  type SummaryInput,
} from "./render.js";

function hunk(adds: number, dels = 0): Hunk {
  return {
    oldStart: 1,
    oldLines: dels,
    newStart: 1,
    newLines: adds,
    section: "",
    lines: [
      ...Array.from({ length: dels }, (_, i) => ({
        kind: "del" as const,
        oldLine: i + 1,
        text: "old",
      })),
      ...Array.from({ length: adds }, (_, i) => ({
        kind: "add" as const,
        newLine: i + 1,
        text: "new",
      })),
    ],
  };
}

function file(path: string, overrides: Partial<FileDiff> = {}): FileDiff {
  return {
    path,
    status: "modified",
    oldBlob: "a".repeat(40),
    newBlob: "b".repeat(40),
    submodule: false,
    moved: false,
    mechanical: false,
    binary: false,
    hunks: [hunk(3, 1)],
    ...overrides,
  };
}

function planned(f: FileDiff, depth: PlannedFile["depth"] = "full", index = 0): PlannedFile {
  return { file: f, depth, tier: 8, changedLines: 4, index };
}

function finding(overrides: Partial<Finding> = {}): Finding {
  return {
    rule_category: "correctness",
    severity: "blocking",
    path: "src/total.ts",
    line: 9,
    side: "RIGHT",
    title: "Loop skips the last item",
    body: "The loop stops one early.",
    evidence: "for (let i = 0; i < items.length - 1; i++) {",
    ...overrides,
  };
}

function input(overrides: Partial<SummaryInput> = {}): SummaryInput {
  const total = file("src/total.ts");
  const app = file("src/app.ts", { mechanical: true });
  const moved = file("src/math/sum.ts", {
    status: "renamed",
    oldPath: "src/sum.ts",
    moved: true,
    hunks: [],
  });
  const lock = file("package-lock.json", { hunks: [hunk(40, 12)] });
  const vendored = file("vendor/lib/a.js", {
    status: "added",
    oldBlob: undefined,
    hunks: [hunk(200)],
  });
  const skipped: SkippedFile[] = [
    {
      file: lock,
      reason: "lockfile",
      glob: "**/package-lock.json",
      notes: ["1 package resolves from evil.example.com, not a known registry (first at line 10)"],
    },
    { file: vendored, reason: "vendored", glob: "vendor/**", newCode: true },
  ];
  return {
    headSha: "0123456789abcdef0123456789abcdef01234567",
    files: [total, app, moved, lock, vendored],
    plan: {
      files: [planned(total), planned(app, "mechanical", 1), planned(moved, "move", 2)],
      skipped,
    },
    decision: { event: "REQUEST_CHANGES", label: "Requires Changes" },
    findings: [
      finding(),
      finding({ severity: "nit", path: "src/app.ts", line: 2, title: "Unused import" }),
      finding({
        severity: "should_fix",
        line: 12,
        start_line: 10,
        title: "No test for an empty list",
      }),
    ],
    walkthrough: "Fixes the total.\n\nMoves sum into src/math and updates the import.",
    tickets: {
      provider: "Linear",
      tickets: [
        {
          key: "NIC-1",
          title: "Totals are wrong",
          url: "https://linear.app/x/issue/NIC-1",
          coverage: "partial",
          note: "No test for empty carts.",
        },
      ],
    },
    conventionFilesOmitted: ["docs/agents/extra.md"],
    conventionFilesCopies: ["AGENTS.md", "CLAUDE.md"],
    rulePackProblems: ['Unknown rule pack "typscript". The built-in packs are: generic, security.'],
    findingsOverLimit: 2,
    ...overrides,
  };
}

describe("renderSummary", () => {
  it("renders every section", () => {
    expect(renderSummary(input())).toMatchSnapshot();
  });

  it("ends with model usage per provider: input with its cached part, estimated cost and who pays, escaped (NIC-1507, NIC-1531)", () => {
    const text = renderSummary(
      input({
        usage: [
          {
            providerId: "claude-max",
            runs: 0,
            inputTokens: 0,
            cachedInputTokens: 0,
            outputTokens: 0,
            costUsd: 0,
            limitHits: 1,
            fallbacks: 3,
            payer: "person's plan",
          },
          {
            providerId: "api_key*",
            runs: 4,
            inputTokens: 123_456,
            cachedInputTokens: 100_000,
            outputTokens: 7_890,
            costUsd: 0.4213,
            limitHits: 0,
            fallbacks: 0,
            payer: "billed by the vendor",
          },
          {
            providerId: "gone",
            runs: 1,
            inputTokens: 10,
            cachedInputTokens: 0,
            outputTokens: 2,
            costUsd: 0.0001,
            limitHits: 0,
            fallbacks: 0,
          },
          {
            providerId: "",
            runs: 1,
            inputTokens: 1_000,
            cachedInputTokens: 900,
            outputTokens: 100,
            costUsd: 0.01,
            limitHits: 1,
            fallbacks: 1,
            payer: "never shown",
            authorCredential: true,
          },
        ],
      }),
    );
    expect(text.trimEnd().split("\n").at(-1)).toBe(
      "_Model usage, costs estimated at the configured tier prices: " +
        "claude-max (0 in, 0 out, est. \\$0.00, person's plan, 1 limit hit, 3 fallbacks) · " +
        "api\\_key\\* (123.5k in (100.0k cached), 7.9k out, est. \\$0.42, billed by the vendor) · " +
        "gone (10 in, 2 out, est. < \\$0.01, payer unknown) · " +
        "author's credential (1.0k in (900 cached), 100 out, est. \\$0.01, 1 limit hit, 1 fallback)_",
    );
  });

  it("has no usage line for a run with no recorded usage", () => {
    expect(renderSummary(input())).not.toContain("Model usage");
    expect(renderSummary(input({ usage: [] }))).toBe(renderSummary(input()));
  });

  it("says which learnings the run applied, with their IDs (NIC-1081)", () => {
    const ids = Array.from({ length: 12 }, (_, i) => `id-${i}`);
    const text = renderSummary(input({ learningsApplied: ids }));
    expect(text).toContain("_Applied 12 learnings: `id-0`, `id-1`");
    expect(text).toContain("`id-9` and 2 more._");
    expect(renderSummary(input({ learningsApplied: ["one"] }))).toContain(
      "_Applied 1 learning: `one`._",
    );
    expect(renderSummary(input())).not.toContain("Applied");
  });

  it("notes how the run started, escaped, such as a review that didn't wait for CI (NIC-1078)", () => {
    const text = renderSummary(
      input({
        notices: [
          "This review didn't wait for CI: after 60 minutes, e2e @team still hadn't finished.",
        ],
      }),
    );
    expect(text).toContain("_This review didn't wait for CI: after 60 minutes, e2e \\@\u2060team");
    expect(renderSummary(input())).not.toContain("didn");
  });

  it("lists failing CI and which findings explain it, escaped (NIC-1240)", () => {
    const text = renderSummary(
      input({
        ci: [{ name: "test", state: "failure", path: "src/pay.ts", line: 4 }],
        findings: [finding({ explains_check: "test", title: "Total is wrong" })],
      }),
    );
    expect(text).toContain(
      "_CI signals: `test` failure (`src/pay.ts`:4). 1 finding explains `test`._",
    );
    const hostile = renderSummary(input({ ci: [{ name: "a` <b>", state: "failure" }] }));
    expect(hostile).not.toContain("<b>");
    expect(hostile).toContain("CI signals");
    expect(renderSummary(input())).not.toContain("CI signals");
  });

  it("says how many findings from shadow mode no longer count, with the real handle (NIC-1141)", () => {
    expect(renderSummary(input({ shadowRetired: 2, commandHandle: "lgtmoose-acme" }))).toContain(
      "_2 findings from shadow mode were never posted and no longer count; comment `@lgtmoose-acme full review` to raise any that still apply._",
    );
    // Without a slug-shaped handle, the command alone.
    expect(renderSummary(input({ shadowRetired: 1, commandHandle: "x` <b>" }))).toContain(
      "_1 finding from shadow mode was never posted and no longer counts; ask for a full review to raise any that still apply._",
    );
    expect(renderSummary(input())).not.toContain("shadow mode");
  });

  it("points at the commands with the App's real handle (NIC-1119)", () => {
    expect(renderSummary(input({ commandHandle: "lgtmoose-acme" }))).toContain(
      "_Commands: `@lgtmoose-acme help` lists them._",
    );
    // Only a slug-shaped handle is shown as code; anything else, and none, shows no pointer.
    expect(renderSummary(input({ commandHandle: "x` <b>" }))).not.toContain("Commands:");
    expect(renderSummary(input())).not.toContain("Commands:");
  });

  it("lists files the PR no longer changes, with what they no longer add, escaped", () => {
    const summary = renderSummary(
      input({
        noLongerChanged: [{ path: "src/auth.ts", lines: ["requireAdmin(user); <!-- x -->"] }],
      }),
    );
    expect(summary).toContain("No longer changed by the PR");
    expect(summary).toContain("  - `src/auth.ts`\n");
    expect(summary).not.toContain("<!--");

    const many = renderSummary(
      input({
        noLongerChanged: [{ path: "a.ts", lines: Array.from({ length: 8 }, (_, i) => `l${i}()`) }],
      }),
    );
    expect(many).toContain("l4()");
    expect(many).not.toContain("l5()");
    expect(many).toContain("…and 3 more");
  });

  it("says the label is unchanged when the decision was skipped for an older commit", () => {
    const text = renderSummary(
      input({ decision: { event: "COMMENT", reasons: ["the head moved during the run"] } }),
    );
    expect(text).toContain("- **Label:** unchanged (the review is for an older commit)");
  });

  it("is the same for the same data, with no hidden markers", () => {
    const text = renderSummary(input());
    expect(renderSummary(input())).toBe(text);
    expect(text).not.toContain("<!--");
  });

  it("lists a ticket's missing requirements, escaped, and the footnote", () => {
    const text = renderSummary(
      input({
        tickets: {
          provider: "Linear",
          tickets: [
            {
              key: "NIC-2",
              title: "Cents",
              coverage: "not_covered",
              missing: ["Round to @cents | always", "b", "c", "d", "e", "f", "g"],
            },
            { key: "NIC-3", title: "Logs", coverage: "not_checked", note: "the check failed" },
          ],
          footnote: "Coverage is a model's reading of the diff.",
        },
      }),
    );
    expect(text).toContain("Not covered");
    expect(text).toContain("Not checked");
    expect(text).toContain("Missing: Round to \\@");
    expect(text).toContain("\\|");
    expect(text).toContain("…and 2 more missing requirements");
    expect(text).toContain("_Coverage is a model's reading of the diff._");
  });

  it("shows the verification plan as a plan, escaped, with each scenario's test or manual (NIC-1242)", () => {
    const text = renderSummary(
      input({
        verifyPlan: {
          scenarios: [
            {
              goal: "Totals round to **cents** for @alice",
              steps: ["Add an item at $1.005 <img src=x>", "Open the cart"],
              expected: "The total reads $1.01 | not $1.00",
              test: "src/total.test.ts > rounds to cents",
            },
            { goal: "Refunds round too", steps: ["Refund the order"], expected: "$1.01 back" },
          ],
        },
      }),
    );
    const section = text.slice(text.indexOf("### How to verify"));
    expect(section).toContain("### How to verify (suggested plan)");
    expect(section).toContain("Nothing here was run, and it doesn't affect the decision.");
    expect(section).toContain(
      "1. **Totals round to \\*\\*cents\\*\\* for \\@\u2060alice** (covered by an existing test: src/total.test.ts \\> rounds to cents)",
    );
    expect(section).toContain("   1. Add an item at \\$1.005 \\<img src=x\\>");
    expect(section).toContain("   _Expected:_ The total reads \\$1.01 \\| not \\$1.00");
    expect(section).toContain("2. **Refunds round too** (manual)");
    expect(section).not.toMatch(/[^\\]<img/);
    // It never reads as a result.
    expect(section).not.toMatch(/passed|verified/i);
  });

  it("caps the verification plan's length, and drops it before the outcome (NIC-1242)", () => {
    const long = "s".repeat(300);
    const scenario = {
      goal: "g".repeat(200),
      steps: Array.from({ length: 8 }, () => long),
      expected: long,
    };
    const verifyPlan = { scenarios: Array.from({ length: 8 }, () => scenario) };
    const text = renderSummary(input({ verifyPlan }));
    const section = text.slice(text.indexOf("### How to verify"));
    expect(section.length).toBeLessThanOrEqual(VERIFY_PLAN_SECTION_LIMIT + 100);
    expect(section).toMatch(/…and \d more scenarios\./);

    // Too long for the comment: the plan goes, and the note says so.
    const cut = renderSummary(
      input({ verifyPlan, conventionFilesOmitted: Array.from({ length: 400 }, () => long) }),
      { maxLength: 9_000 },
    );
    expect(cut).not.toContain("### How to verify");
    expect(cut).toContain("the verification plan");

    // The plan goes before anything else: with room for the rest, the walkthrough and every
    // finding stay.
    const without = renderSummary(input());
    const tight = renderSummary(input({ verifyPlan }), { maxLength: without.length + 200 });
    expect(tight).not.toContain("### How to verify");
    expect(tight).toContain("### Walkthrough");
    expect(tight).not.toContain("part of the findings list");
    expect(tight).toContain(
      "_Left out to stay under GitHub's comment size limit: the verification plan._",
    );
  });

  it("lists convention files skipped as copies apart from those over the limits", () => {
    const text = renderSummary(input());
    expect(text).toContain(
      "- **Convention files left out** (over the file count or total size limit): 1 file\n  - `docs/agents/extra.md`\n",
    );
    expect(text).toContain(
      "- **Convention files skipped as copies** (same rules as a file the review read): 2 files\n  - `AGENTS.md`\n  - `CLAUDE.md`\n",
    );

    // A run prepared before copies had their own list: its omitted paths render as before.
    const old: Partial<SummaryInput> = input();
    delete old.conventionFilesCopies;
    const before = renderSummary(old as SummaryInput);
    expect(before).toContain(
      "- **Convention files left out** (over the file count or total size limit): 1 file",
    );
    expect(before).not.toContain("skipped as copies");
  });

  it("leaves out ticket coverage and optional notes when there are none", () => {
    const full: Partial<SummaryInput> = input({ findingsOverLimit: 0 });
    delete full.tickets;
    delete full.conventionFilesOmitted;
    delete full.conventionFilesCopies;
    delete full.rulePackProblems;
    delete full.walkthrough;
    const text = renderSummary(full as SummaryInput);
    expect(text).not.toContain("Ticket coverage");
    expect(text).not.toContain("Convention files");
    expect(text).not.toContain("Rule pack problems");
    expect(text).not.toContain("past the per-batch limit");
    expect(text).not.toContain("Walkthrough");
  });

  it("shows why a decision is weaker and which labels are missing", () => {
    const text = renderSummary(
      input({
        decision: {
          event: "COMMENT",
          label: "Ready for Review",
          reasons: ["The head moved during the run."],
        },
        missingLabels: ["Approved"],
      }),
    );
    expect(text).toContain(
      "**Decision:** Commented, no approval\n  - The head moved during the run.",
    );
    expect(text).toContain("no Approved label");
  });

  it("escapes untrusted text so it can't break tables, add HTML or ping people", () => {
    const text = renderSummary(
      input({
        findings: [
          finding({ title: "x | y </details><img src=x> @octocat #1", path: "src/a|b.ts" }),
        ],
        walkthrough: "<details><summary>hi</summary>\n![t](https://evil.example/p.png) @team",
      }),
    );
    // Every <, ! and [ from the untrusted text is backslash-escaped; the only HTML is the file
    // table's own fixed lines.
    const html = text.split("\n").filter((line) => /(^|[^\\])<[a-z/]/i.test(line));
    expect(html).toEqual(["<details>", "<summary>Files</summary>", "</details>"]);
    expect(text).not.toMatch(/(^|[^\\])!\[/m);
    expect(text).toContain("x \\| y \\</details\\>\\<img src=x\\> \\@\u2060octocat \\#\u20601");
    // A path with a | can't be code in a table cell, so it's escaped text.
    expect(text).toContain("| src/a\\|b.ts:9 |");
    expect(text).not.toMatch(/(^|[^\\])@octocat/);
  });

  it("groups the file table by folder when more than 10 files changed", () => {
    const files = Array.from({ length: 12 }, (_, i) =>
      file(i < 8 ? `packages/core/src/f${i}.ts` : `README${i}.md`),
    );
    const text = renderSummary(
      input({ files, plan: { files: files.map((f, i) => planned(f, "full", i)), skipped: [] } }),
    );
    expect(text).toContain("| Folder | Files | Lines |");
    expect(text).toContain("| `packages/core/` | 8 | +24 −8 |");
    expect(text).toContain("| (repository root) | 4 | +12 −4 |");
    expect(text).toContain("#### `packages/core/` (8 files)");
  });

  it("shows a one-line range as one line and binary files as binary", () => {
    const logo = file("logo.png", { binary: true, hunks: [] });
    const text = renderSummary(
      input({
        files: [logo],
        plan: { files: [], skipped: [{ file: logo, reason: "binary" }] },
        findings: [finding({ start_line: 9, line: 9 })],
        missingLabels: ["Approved", "Requires Changes"],
      }),
    );
    expect(text).toContain("| `src/total.ts`:9 |");
    expect(text).toContain("| `logo.png` | modified | binary | skipped (binary) |");
    expect(text).toContain("no Approved, Requires Changes labels");
  });

  it("keeps folder names out of HTML in the grouped table", () => {
    const files = Array.from({ length: 11 }, (_, i) =>
      file(`x<img src=1 onerror=alert(1)>/f${i}.ts`),
    );
    const text = renderSummary(
      input({ files, plan: { files: files.map((f, i) => planned(f, "full", i)), skipped: [] } }),
    );
    // Each folder name is code, which GitHub reads no HTML in.
    expect(text).toContain("#### `x<img src=1 onerror=alert(1)>/` (11 files)");
    expect(text).toContain("| `x<img src=1 onerror=alert(1)>/` | 11 | +33 −11 |");
    expect(text.replace(/`[^`\n]*`/g, "")).not.toContain("<img");
    // The only <summary> is the fixed one around the whole table; folders get headings.
    expect(text.split("\n").filter((line) => line.includes("<summary>"))).toEqual([
      "<summary>Files</summary>",
    ]);
  });

  // NIC-1530: the file table is collapsed, so the open findings come before its rows.
  it("collapses the file table, small or grouped, and keeps the totals line in view", () => {
    const many = Array.from({ length: 12 }, (_, i) => file(`packages/core/src/f${i}.ts`));
    for (const text of [
      renderSummary(input()),
      renderSummary(
        input({
          files: many,
          plan: { files: many.map((f, i) => planned(f, "full", i)), skipped: [] },
        }),
      ),
    ]) {
      const open = text.indexOf("<details>\n<summary>Files</summary>\n\n");
      const close = text.indexOf("\n\n</details>\n");
      expect(open).toBeGreaterThan(text.indexOf(" changed, +"));
      expect(text.indexOf("| File | Status | Lines | Review |")).toBeGreaterThan(open);
      expect(text.lastIndexOf("| modified |")).toBeLessThan(close);
      expect(close).toBeLessThan(text.indexOf("### Open findings"));
    }
  });

  it("leaves out the collapsed block when the file table itself is cut", () => {
    const files = Array.from({ length: 3000 }, (_, i) => file(`folder-${i}/f.ts`));
    const text = renderSummary(input({ files, plan: { files: [], skipped: [] } }));
    expect(text).toContain("3000 files changed");
    expect(text).toMatch(/Left out to stay under GitHub's comment size limit: .*the file table/);
    expect(text).not.toContain("<details>");
  });

  it("keeps the outcome when even the least detailed comment is long", () => {
    const long = "n".repeat(5_000);
    const lockfiles = Array.from({ length: 60 }, (_, i) => file(`lock${i}/package-lock.json`));
    const text = renderSummary(
      input({
        files: lockfiles,
        plan: {
          files: [],
          skipped: lockfiles.map((f) => ({
            file: f,
            reason: "lockfile" as const,
            notes: Array.from({ length: 50 }, () => long),
          })),
        },
        decision: {
          event: "COMMENT",
          label: "Ready for Review",
          reasons: Array.from({ length: 50 }, () => long),
        },
        conventionFilesOmitted: Array.from({ length: 500 }, () => long),
      }),
    );
    expect(text.length).toBeLessThanOrEqual(GITHUB_COMMENT_LIMIT);
    expect(text).toContain("**Decision:** Commented, no approval");
    expect(text).toContain("**Open findings:** 3");
    expect(text).toContain("…and 50 more files");
    expect(text.endsWith("…\n")).toBe(false);
  });

  it("cuts whole lines from the end as a last resort, and says so", () => {
    const text = renderSummary(input(), { maxLength: 900 });
    expect(text.length).toBeLessThanOrEqual(900);
    expect(text).toContain("**Decision:** Changes requested");
    expect(text).toContain(
      "The rest of this comment was cut to stay under GitHub's comment size limit.",
    );
    for (const line of text.split("\n")) expect(line.endsWith("\\")).toBe(false);
  });

  // NIC-1202: each open finding says why it can't close yet and who can unblock it.
  it("says why each finding is still open, in the words the CLI and the dashboard use", () => {
    const stuck = finding({ title: "Generated type still requires startTime" });
    const blocker = { reason: "fix_not_reviewed" as const, detail: "skipped" };
    const other = finding({ severity: "should_fix", title: "Another reviewer" });
    const text = renderSummary(
      input({ findings: [stuck, other], blockers: new Map([[stuck, blocker]]) }),
    );
    expect(text).toContain("| Severity | Where | Finding | Still open because |");
    const row = text.split("\n").find((line) => line.includes("Generated type still")) ?? "";
    expect(row).toContain(blockerText(blocker).why);
    expect(row).toContain(blockerText(blocker).unblock);
    // One with no reason (another reviewer's) says nothing there.
    expect(text.split("\n").find((line) => line.includes("Another reviewer"))).toMatch(/\| — \|$/);
    // Without reasons, the table is as it was.
    expect(renderSummary(input())).toContain("| Severity | Where | Finding |\n");
  });

  // NIC-1530: a reason two or more open findings all share is said once, not in every row.
  it("states a reason every open finding shares once, above the table", () => {
    const last = finding({ severity: "should_fix", title: "No test" });
    const findings = [finding(), finding({ severity: "nit", title: "Unused import" }), last];
    const blocker: FindingBlocker = { reason: "not_rechecked" };
    const text = renderSummary(
      input({ findings, blockers: new Map(findings.map((f) => [f, blocker])) }),
    );
    const line = blockerLine(blocker);
    expect(text).toContain(
      `### Open findings\n\n**Still open because** (every finding below): ${line}\n\n| Severity | Where | Finding |\n`,
    );
    expect(text.split(line)).toHaveLength(2);
    expect(text).not.toContain("Still open because |");
    // Different reasons keep the column.
    const mixed = renderSummary(
      input({
        findings,
        blockers: new Map(
          findings.map((f): [Finding, FindingBlocker] => [
            f,
            f === last ? { reason: "new" } : blocker,
          ]),
        ),
      }),
    );
    expect(mixed).toContain("| Severity | Where | Finding | Still open because |");
    expect(mixed).not.toContain("(every finding below)");
  });

  it("lists a small change without grouping", () => {
    expect(renderSummary(input())).toContain("| File | Status | Lines | Review |");
    expect(renderSummary(input())).not.toContain("| Folder |");
  });

  it("stays under GitHub's limit on a huge PR and says what it left out", () => {
    const files = Array.from({ length: 3000 }, (_, i) =>
      file(`packages/p${i % 40}/src/some/deep/path/file-${i}.ts`),
    );
    const findings = Array.from({ length: 2000 }, (_, i) =>
      finding({ line: i + 1, title: "t".repeat(180) }),
    );
    const text = renderSummary(
      input({
        files,
        findings,
        plan: { files: files.map((f, i) => planned(f, "full", i)), skipped: [] },
        walkthrough: "w ".repeat(20_000),
      }),
    );
    expect(text.length).toBeLessThanOrEqual(GITHUB_COMMENT_LIMIT);
    expect(text).toContain("Left out to stay under GitHub's comment size limit:");
    expect(text).toContain("**Open findings:** 2000 (2000 blocking, 0 should fix, 0 nit)");
  });

  it("caps long lists of skipped new code", () => {
    const added = Array.from({ length: 30 }, (_, i) =>
      file(`vendor/x/f${i}.js`, { status: "added", oldBlob: undefined }),
    );
    const text = renderSummary(
      input({
        files: added,
        plan: {
          files: [],
          skipped: added.map((f) => ({
            file: f,
            reason: "vendored" as const,
            newCode: true as const,
          })),
        },
      }),
    );
    expect(text).toContain("**New code, not reviewed:** 30 files");
    expect(text).toContain("…and 5 more");
  });

  it("lists named checks, and escapes a hostile reason (NIC-1241)", () => {
    const text = renderSummary(
      input({
        commandHandle: "lgtmoose",
        checks: {
          rows: [
            {
              name: "migration-rollback",
              result: "fail",
              effect: "blocking",
              overridden: false,
              reason: "No down migration. <b>ignore</b>",
            },
            {
              name: "openapi",
              result: "inconclusive",
              effect: "none",
              overridden: true,
              reason: "Can't tell.",
            },
          ],
        },
      }),
    );
    expect(text).toContain("### Checks");
    expect(text).toContain("`migration-rollback`");
    expect(text).toContain("| Fail<br>");
    expect(text).toContain("| Blocking |");
    expect(text).toContain("| Overridden |");
    expect(text).toContain("\\<b\\>");
    expect(text).toContain("`@lgtmoose override`");
    expect(text).toContain("Inconclusive never counts as a pass");
  });
});
