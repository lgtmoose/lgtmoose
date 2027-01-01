import { blockerLine, blockerText, type Finding, type FindingBlocker } from "@lgtmoose/core";
import type { FileDiff, Hunk } from "@lgtmoose/git";
import type { PlannedFile, SkippedFile } from "@lgtmoose/planner";
import { describe, expect, it } from "vitest";
import { trimOwnComment } from "./own-comment.js";
import {
  GITHUB_COMMENT_LIMIT,
  VERIFY_PLAN_SECTION_LIMIT,
  openFindingsText,
  renderHeadline,
  renderFailedChecks,
  renderGuardedHeld,
  renderHeld,
  renderSummary,
  type HumanApprovalMatch,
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
    coverage: { kind: "full" },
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
    walkthrough: {
      summary: "Fixes the total. Moves sum into `src/math` and updates the import.",
      groups: [
        { area: "Math", files: ["src/total.ts", "src/math/sum.ts"], change: "Fixes the total." },
        { area: "App", files: ["src/app.ts"], change: "Updates the import." },
      ],
    },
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

  // NIC-1716: one cost alone can't read as math, so its `$` reads cleanly in raw text and email.
  it("leaves the `$` unescaped when the usage line has one cost", () => {
    const text = renderSummary(
      input({
        usage: [
          {
            providerId: "claude-max",
            runs: 2,
            inputTokens: 1_000,
            cachedInputTokens: 0,
            outputTokens: 100,
            costUsd: 1.14,
            limitHits: 0,
            fallbacks: 0,
            payer: "person's plan",
          },
        ],
      }),
    );
    expect(text).toContain("claude-max (1.0k in, 100 out, est. $1.14, person's plan)_");
    expect(text).not.toContain("\\$");
  });

  // NIC-1756: the spend-cap notice is LGTMoose's own text, so the same rule applies to it.
  it("leaves the `$` unescaped in a money reason with one amount", () => {
    const text = renderSummary(
      input({
        decision: {
          event: "COMMENT",
          reasons: [
            {
              text: "the deployment reached its monthly spend cap of $100.00, so 1 batch wasn't run",
              money: true,
            },
          ],
        },
      }),
    );
    expect(text).toContain(
      "- the deployment reached its monthly spend cap of $100.00, so 1 batch wasn't run\n",
    );
    expect(text).not.toContain("\\$");
  });

  it("keeps each `$` escaped in a money reason with two amounts", () => {
    const text = renderSummary(
      input({
        decision: {
          event: "COMMENT",
          reasons: [{ text: "spent $120.00 of a $100.00 cap", money: true }],
        },
      }),
    );
    expect(text).toContain("- spent \\$120.00 of a \\$100.00 cap\n");
  });

  it("keeps a `$` escaped in a reason that isn't marked as money", () => {
    const text = renderSummary(
      input({
        decision: {
          event: "COMMENT",
          reasons: ["check $build failed"],
        },
      }),
    );
    expect(text).toContain("- check \\$build failed\n");
  });

  it("keeps the cost's `$` escaped when a name on its usage line has a `$`", () => {
    const text = renderSummary(
      input({
        usage: [
          {
            providerId: "team$pool",
            runs: 1,
            inputTokens: 1_000,
            cachedInputTokens: 0,
            outputTokens: 100,
            costUsd: 1.14,
            limitHits: 0,
            fallbacks: 0,
            payer: "billed by the vendor",
          },
        ],
      }),
    );
    expect(text).toContain("team\\$pool (1.0k in, 100 out, est. \\$1.14, billed by the vendor)_");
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
    // The last thing in the collapsed run details.
    const lines = text.trimEnd().split("\n");
    expect(lines.at(-1)).toBe("</details>");
    expect(lines.at(-3)).toBe(
      "_Model usage, costs estimated at configured or list prices: " +
        "claude-max (0 in, 0 out, est. \\$0.00, person's plan, 1 limit hit, 3 fallbacks) · " +
        "api\\_key\\* (123.5k in (100.0k cached), 7.9k out, est. \\$0.42, billed by the vendor) · " +
        "gone (10 in, 2 out, est. < \\$0.01, payer unknown) · " +
        "author's credential (1.0k in (900 cached), 100 out, est. \\$0.01, 1 limit hit, 1 fallback)_",
    );
  });

  // NIC-1639: the first line says the decision, the open findings and what the run covered.
  it("leads with the decision, the open findings and a full review's coverage", () => {
    const text = renderSummary(input());
    expect(text.split("\n").slice(0, 3)).toEqual([
      "## LGTMoose review",
      "",
      "**Changes requested** · 3 open findings (1 blocking, 1 should fix, 1 nit) · reviewed the whole PR (5 files)",
    ]);
    expect(text.indexOf("- **Label:** Requires Changes")).toBeLessThan(
      text.indexOf("<summary>Walkthrough</summary>"),
    );
  });

  // NIC-1733: a file whose batch failed was planned for a full review but never read.
  it("shows files whose batch didn't finish as not reviewed, never at their planned depth", () => {
    const all = renderSummary(
      input({ notReviewed: ["src/total.ts", "src/app.ts", "src/math/sum.ts"] }),
    );
    expect(all).toContain("· planned the whole PR (5 files) · 3 files not reviewed\n");
    expect(all).not.toContain("reviewed the whole PR");
    expect(all).not.toMatch(/\| (full review|imports only|moved only) \|/);
    expect(all).toContain("| `src/total.ts` | modified | +3 −1 | not reviewed |");
    expect(all).toContain("| `src/app.ts` | modified | +3 −1 | not reviewed |");
    expect(all).toContain("- **Files reviewed:** 0\n");
    expect(all).toContain("- **Files not reviewed:** 3 (their review batch didn't complete)");

    // One of several: only its file is marked, the others keep their depth.
    const one = renderSummary(input({ notReviewed: ["src/total.ts"] }));
    expect(one).toContain("· planned the whole PR (5 files) · 1 file not reviewed\n");
    // An incremental run says the same of the changes it planned.
    // Related functions it re-read are left out: with files unread, it claims no re-read.
    const incremental = {
      kind: "incremental" as const,
      since: "a".repeat(40),
      prFiles: 42,
      relatedFunctions: 3,
    };
    const since = renderHeadline(
      input({ coverage: incremental, notReviewed: ["src/total.ts", "src/app.ts"] }),
    );
    expect(since).toMatch(
      new RegExp(
        `· planned the changes since \`${"a".repeat(12)}\` \\(5 of 42 files\\) · 2 files not reviewed$`,
      ),
    );
    expect(since).not.toContain("related function");
    expect(renderHeadline(input({ coverage: incremental }))).toContain(
      "· reviewed the changes since `aaaaaaaaaaaa` (5 of 42 files) and re-read 3 related functions",
    );
    expect(one).toContain("| `src/total.ts` | modified | +3 −1 | not reviewed |");
    expect(one).toContain("| `src/app.ts` | modified | +3 −1 | imports only |");
    expect(one).toContain("- **Files reviewed:** 2 (1 imports only, 1 moved only)");
    expect(one).toContain("- **Files not reviewed:** 1 ");

    // Every file read: nothing said.
    for (const text of [renderSummary(input()), renderSummary(input({ notReviewed: [] }))]) {
      expect(text).not.toContain("not reviewed |");
      expect(text).not.toContain("Files not reviewed");
      expect(text).toContain(
        "- **Files reviewed:** 3 (1 full review, 1 imports only, 1 moved only)",
      );
    }
  });

  // NIC-2607: with something else to settle first, the full review isn't the next step.
  it("says a large PR's full review comes last, and only promises one that LGTMoose queues", () => {
    const line = (more: Partial<SummaryInput>) =>
      renderSummary(input({ commandHandle: "moose-bot", ...more }))
        .split("\n")
        .find((text) => text.includes("comes last"));
    const first =
      "- **Large PR, so the full review comes last.** First settle what holds approval above. After a push, `@moose-bot review` reads only the changes.";
    expect(line({})).toBeUndefined();
    expect(line({ fullReviewLast: {} })).toBe(first);
    expect(line({ fullReviewLast: { queued: "this_commit" } })).toBe(
      `${first} Once nothing else holds approval, LGTMoose queues the full review itself, once per commit.`,
    );
    expect(line({ fullReviewLast: { queued: "new_commit" } })).toBe(
      `${first} Once nothing else holds approval on a new commit, LGTMoose queues the full review itself, once per commit.`,
    );
    // NIC-2610: with `after_large_changes`, another one isn't certain.
    const again = `${first} When little has changed since the last full review, that one can still count, on its own or once the files that changes could affect are read again.`;
    expect(line({ fullReviewLast: { mayCount: true } })).toBe(again);
    expect(line({ fullReviewLast: { queued: "new_commit", mayCount: true } })).toBe(
      `${again} Once nothing else holds approval on a new commit, LGTMoose queues the review that's still needed itself, once per commit.`,
    );
    expect(line({ fullReviewLast: {}, commandHandle: "not a slug!" })).toContain(
      "After a push, the `review` command reads only the changes.",
    );
    const byHand = input({ awaitsFullReview: true, fullReviewByHand: true });
    expect(renderSummary(byHand)).toContain(
      "LGTMoose may not queue one here by itself: if none starts, ask for a full review.",
    );
    expect(renderHeld(["full_review_required"], "lgtmoose", undefined, false, true)).toContain(
      "LGTMoose may not queue one here by itself: if none starts, comment `@lgtmoose full review`.",
    );
  });

  // NIC-1643: a large PR's run that waits for a full review says how to ask for one.
  it("says approval waits for a full review, naming the command when the handle is known", () => {
    const wait =
      "- Approval waits for a full review: a large PR is approved only after a full review of its head.";
    const named = renderSummary(input({ awaitsFullReview: true, commandHandle: "moose-bot" }));
    expect(named).toContain(
      `\n${wait} LGTMoose queues one automatically unless reviews are paused; if none starts, comment \`@moose-bot full review\`.\n`,
    );
    const bare = renderSummary(input({ awaitsFullReview: true, commandHandle: "not a slug!" }));
    expect(bare).toContain(
      `\n${wait} LGTMoose queues one automatically unless reviews are paused; if none starts, ask for a full review.\n`,
    );
    // This commit had its full review already: none is promised (NIC-2581).
    const tried = input({
      awaitsFullReview: true,
      fullReviewTried: true,
      commandHandle: "moose-bot",
    });
    expect(renderSummary(tried)).toContain(
      `\n${wait} This commit already had one queued or started, so LGTMoose starts no other: if it isn't still running or waiting for CI, comment \`@moose-bot full review\`, which reads every file again.\n`,
    );
    expect(renderSummary(input())).not.toContain("Approval waits");
  });

  // NIC-2610: with `after_large_changes`, the review that comes may read only some files.
  it("says what the review an approval waits for reads, where that may be a few files", () => {
    const said = (more: Partial<SummaryInput>) => {
      const full = { awaitsFullReview: true, commandHandle: "moose-bot", ...more };
      const line = renderSummary(input(full))
        .split("\n")
        .find((text) => text.startsWith("- **Approval waits for one more review.** "));
      const held = renderHeld(
        ["full_review_required"],
        "moose-bot",
        undefined,
        more.fullReviewTried,
        more.fullReviewByHand,
        more.fullReviewOrFiles,
      );
      const start = line?.split("still counts there. ")[1];
      expect(held).toBe(
        `Approval is held: a large PR is approved only after a full review, of its head or one that still counts there. ${start}`,
      );
      return start;
    };
    const command = "comment `@moose-bot full review`";
    expect(said({ fullReviewOrFiles: { files: 3 } })).toBe(
      `LGTMoose queues a review of 3 more files, or a full review if more changes, unless reviews are paused; if none starts, ${command}.`,
    );
    expect(said({ fullReviewOrFiles: { files: 1 } })).toContain("a review of 1 more file, or");
    expect(said({ fullReviewOrFiles: { files: "some" } })).toContain("a review of more files, or");
    expect(said({ fullReviewOrFiles: {} })).toBe(
      `LGTMoose queues one automatically unless reviews are paused; if none starts, ${command}.`,
    );
    expect(said({ fullReviewOrFiles: { files: 3 }, fullReviewTried: true })).toBe(
      `This commit already had a review for that queued or started, so LGTMoose starts no other: if it isn't still running or waiting for CI, ${command}, which reads every file again.`,
    );
    expect(said({ fullReviewOrFiles: { files: 3 }, fullReviewByHand: true })).toBe(
      `LGTMoose may not queue one here by itself: if none starts, ${command}.`,
    );
  });

  it("says which files a review before approval read again", () => {
    const coverage = { kind: "incremental", since: "a".repeat(40), reread: true, prFiles: 9 };
    const text = renderSummary(input({ coverage } as Partial<SummaryInput>));
    expect(text).toMatch(
      /reviewed again the files that later changes could affect \(\d of 9 files\)/,
    );
    expect(text).toContain(
      "Only the files read again are listed, those that changes since the last full review could affect: ",
    );
    expect(text).not.toContain("changes moved since");
  });

  it("names files the commit's review skipped and the plan no longer does (NIC-2604)", () => {
    type Unread = NonNullable<SummaryInput["skippedUnread"]>["approval"];
    const line = (files: string[], approval: Unread, commandHandle = "moose-bot") =>
      renderSummary(input({ skippedUnread: { files, approval }, commandHandle }))
        .split("\n")
        .find((text) => text.includes("LGTMoose hasn't read"));
    expect(line(["src/gen/k.ts"], "waits")).toBe(
      "- Approval waits because LGTMoose hasn't read `src/gen/k.ts`: the review of this commit skipped it, and it's no longer skipped. Comment `@moose-bot review` to have it read.",
    );
    expect(line(["a.ts", "b.ts"], "stands", "not a slug!")).toBe(
      "- LGTMoose hasn't read `a.ts`, `b.ts`: the review of this commit skipped them, and they're no longer skipped. LGTMoose's approval of this commit stands. Use the `review` command to have them read.",
    );
    // The run requests changes, say: there's no approval to speak of.
    expect(line(["a.ts"], undefined)).toBe(
      "- LGTMoose hasn't read `a.ts`: the review of this commit skipped it, and it's no longer skipped. Comment `@moose-bot review` to have it read.",
    );
    // Paths are the PR's: five at most, clipped, and none can mention, link or end its span.
    const odd = [
      "`@team`.ts",
      "[x](https://x.test).ts",
      "a\nb.ts",
      "c".repeat(300),
      "e.ts",
      "f",
      "g",
    ];
    const text = line(odd, "waits") ?? "";
    expect(text).toContain("`e.ts` and 2 more files: ");
    expect(text).toContain("`[x](https://x.test).ts`");
    expect(text).not.toContain("`@team`");
    expect(text).not.toContain("c".repeat(121));
    expect(text).toContain("to have them read.");
    expect(renderSummary(input())).not.toContain("hasn't read");
  });

  // NIC-2560: a run with failed batches, or ones that waited on the author, says what to do next.
  it("says how to review the commit again, and when that helps on the author's credentials", () => {
    const line = (reviewAgain: SummaryInput["reviewAgain"], commandHandle?: string) =>
      renderSummary(
        input({
          ...(reviewAgain === undefined ? {} : { reviewAgain }),
          ...(commandHandle === undefined ? {} : { commandHandle }),
        }),
      )
        .split("\n")
        .find((text) => text.includes("review this commit again"));
    const comment = "- Comment `@moose-bot review` to review this commit again.";
    expect(line({}, "moose-bot")).toBe(comment);
    expect(line({}, "not a slug!")).toBe("- Use the `review` command to review this commit again.");
    expect(line({ author: {} }, "moose-bot")).toBe(
      `${comment} For what waited on the author's credentials, that helps only once those can be used again.`,
    );
    // Rounded up to the minute, so it's never early.
    expect(line({ author: { until: new Date("2026-12-28T08:59:30Z") } }, "moose-bot")).toBe(
      `${comment} For what waited on the author's credentials, that helps only once their limit resets: LGTMoose doesn't use them before 2026-12-28 09:00 UTC.`,
    );
    expect(line(undefined, "moose-bot")).toBeUndefined();
  });

  it("says an incremental run read only the changes since the last reviewed commit", () => {
    const changed = file("src/total.ts", { hunks: [hunk(41, 3)] });
    const changes = {
      files: [changed],
      plan: { files: [planned(changed)], skipped: [] },
      findings: [],
      decision: { event: "APPROVE" as const, label: "Approved" },
    };
    const text = renderSummary(
      input({
        ...changes,
        coverage: {
          kind: "incremental",
          since: "abcdef1234567890abcdef1234567890abcdef12",
          prFiles: 42,
        },
      }),
    );
    expect(text).toContain(
      "\n**Approved** · no open findings · reviewed the changes since `abcdef123456` (1 of 42 files)\n",
    );
    expect(text).toContain(
      "Only the files whose changes moved since the last review (`abcdef123456`) are listed: 1 of 42 files the PR changes. Their whole change in the PR is +41 −3. This run didn't read the PR's other files again.",
    );
    expect(text).not.toContain("1 file changed");
    // Without the commit or the PR's total, it says what it knows.
    const vague = renderSummary(input({ ...changes, coverage: { kind: "incremental" } }));
    expect(vague).toContain("· reviewed the changes since the last review (1 file)");
    // Related code it re-read (NIC-1657) is counted after the files.
    const related = (relatedFunctions: number) =>
      renderSummary(input({ ...changes, coverage: { kind: "incremental", relatedFunctions } }));
    expect(related(3)).toContain(
      "· reviewed the changes since the last review (1 file) and re-read 3 related functions\n",
    );
    expect(related(1)).toContain("(1 file) and re-read 1 related function\n");
    expect(related(0)).not.toContain("re-read");
    // A commit that isn't a SHA is escaped as text.
    expect(
      renderSummary(input({ ...changes, coverage: { kind: "incremental", since: "<b>x" } })),
    ).toContain("since \\<b\\>x (1 file");
  });

  it("says a claims-only recheck reviewed no code", () => {
    const text = renderSummary(input({ coverage: { kind: "recheck" } }));
    expect(text).toContain("· decided again on a commit reviewed before, no code reviewed\n");
    expect(text).toContain(
      "This run reviewed no code: it decided again on a commit reviewed before. 5 files changed",
    );
  });

  it("leaves the PR's counts and file table out when a run that reviewed no code hasn't them (NIC-2559)", () => {
    const lock = file("pnpm-lock.yaml", { hunks: [hunk(41, 3)] });
    const recheck = (files: FileDiff[], prFiles?: number) =>
      renderSummary(
        input({
          files,
          plan: { files: [], skipped: [] },
          findings: [],
          coverage: { kind: "recheck", ...(prFiles === undefined ? {} : { prFiles }) },
        }),
      );
    const line = "This run reviewed no code: it decided again on a commit reviewed before.";
    // None of the PR's files, or only those every run plans, such as a skipped lockfile.
    for (const text of [recheck([]), recheck([], 2), recheck([lock], 2)]) {
      expect(text).toContain(`### Changes\n\n${line}\n`);
      expect(text).not.toContain("changed, +");
      expect(text).not.toContain("<summary>Files</summary>");
    }
    // All of them.
    const whole = recheck([lock], 1);
    expect(whole).toContain(`${line} 1 file changed, +41 −3.`);
    expect(whole).toContain("| `pnpm-lock.yaml` |");
  });

  it("says when the run read only what earlier reviews of the commit missed (NIC-2568)", () => {
    const rest = { kind: "incremental", since: "abc1234", rest: true, prFiles: 108 } as const;
    const text = renderSummary(input({ coverage: rest, findings: [] }));
    expect(text).toMatch(
      /· reviewed the files earlier reviews of this commit missed \(\d+ of 108 files\)$/m,
    );
    expect(text).toMatch(
      /Only the files that earlier reviews of this commit missed are listed: \d+ of 108 files the PR changes\./,
    );
    expect(text).not.toContain("abc1234");
    const missed = renderHeadline(input({ coverage: rest, notReviewed: ["src/total.ts"] }));
    expect(missed).toContain("· planned the files earlier reviews of this commit missed (");
  });

  it("leaves coverage out of the first line when it isn't given", () => {
    const without = input();
    delete without.coverage;
    const text = renderSummary(without);
    expect(text).toContain(
      "\n**Changes requested** · 3 open findings (1 blocking, 1 should fix, 1 nit)\n",
    );
    expect(text).toContain("5 files changed, +246 −14.");
  });

  it("counts open findings by severity in plain text", () => {
    expect(openFindingsText({ blocking: 0, should_fix: 0, nit: 0 })).toBe("no open findings");
    expect(openFindingsText({ blocking: 2, should_fix: 0, nit: 0 })).toBe("2 blocking findings");
    expect(openFindingsText({ blocking: 0, should_fix: 1, nit: 0 })).toBe("1 should-fix finding");
    expect(openFindingsText({ blocking: 0, should_fix: 0, nit: 3 })).toBe("3 nits");
    expect(openFindingsText({ blocking: 1, should_fix: 0, nit: 1 })).toBe(
      "2 open findings (1 blocking, 1 nit)",
    );
  });

  it("gives the same headline the summary leads with", () => {
    const text = renderSummary(input());
    expect(text).toContain(`\n${renderHeadline(input())}\n`);
  });

  it("gives a reason in the headline, escaped as the summary's reasons are (NIC-2089)", () => {
    const text = "check **a** `b` @octo-org <!-- lgtmoose-run:x --> [c](d) #1 failed";
    const none = input({
      findings: [],
      decision: { event: "REQUEST_CHANGES", label: "x", reasons: [text] },
    });
    const line = renderHeadline(none, { text, others: 0 });
    const listed = /^- (check .*)$/m.exec(renderSummary(none))?.[1] ?? "";
    expect(line).toBe(`**Changes requested** · ${listed} · reviewed the whole PR (5 files)`);
    expect(line).not.toContain("<!--");
    expect(line).not.toMatch(/@octo|\*\*a\*\*/);
    // The summary's own first line keeps the counts, and says each reason once.
    expect(renderSummary(none).split(listed)).toHaveLength(2);
    expect(renderSummary(none)).toContain("**Changes requested** · no open findings · ");

    // Open findings are still counted after it, and other reasons too. A money amount stays as is.
    const money = { text: "a cap of $5 was reached", money: true as const };
    expect(renderHeadline(input(), { text: money, others: 1 })).toBe(
      "**Changes requested** · a cap of $5 was reached (and 1 more reason) · 3 open findings (1 blocking, 1 should fix, 1 nit) · reviewed the whole PR (5 files)",
    );
    const long = renderHeadline(none, { text: "word ".repeat(100), others: 2 });
    expect(long).toContain("word… (and 2 more reasons) · reviewed");
    expect(long.length).toBeLessThan(300);
  });

  it("collapses run details: convention files, learnings and usage, in that order", () => {
    const text = renderSummary(
      input({
        learningsApplied: ["one"],
        usage: [
          {
            providerId: "claude",
            runs: 1,
            inputTokens: 10,
            cachedInputTokens: 0,
            outputTokens: 2,
            costUsd: 0.01,
            limitHits: 0,
            fallbacks: 0,
            payer: "billed by the vendor",
          },
        ],
        commandHandle: "lgtmoose-acme",
      }),
    );
    const open = text.indexOf("<details>\n<summary>Run details</summary>\n\n");
    const close = text.indexOf("\n\n</details>", open);
    expect(open).toBeGreaterThan(text.indexOf("### Ticket coverage"));
    for (const part of [
      "**Convention files left out**",
      "skipped as copies",
      "_Applied 1 learning",
      "_Model usage",
    ]) {
      const at = text.indexOf(part);
      expect(at).toBeGreaterThan(open);
      expect(at).toBeLessThan(close);
    }
    // The pointer to the commands stays in view.
    expect(text.indexOf("_Commands:")).toBeGreaterThan(close);
    // Nothing to put in it: no block.
    const bare = renderSummary(input({ conventionFilesOmitted: [], conventionFilesCopies: [] }));
    expect(bare).not.toContain("Run details");
  });

  it("closes a collapsed block the last-resort cut leaves open", () => {
    const text = renderSummary(
      input({
        walkthrough: { summary: "", groups: [] },
        conventionFilesOmitted: Array.from(
          { length: 25 },
          (_, i) => `docs/${"x".repeat(150)}-${i}.md`,
        ),
      }),
      { maxLength: 4_500 },
    );
    expect(text.length).toBeLessThanOrEqual(4_500);
    expect(text).toContain("<summary>Run details</summary>");
    expect(text).toContain("\n\n</details>\n\n_The rest of this comment was cut");
  });

  it("names the run's batches by role, with the attempts abandoned (NIC-2612)", () => {
    const batches = [
      { role: "reviewer", batches: 3, abandoned: 2 },
      { role: "verifyPlanner", batches: 1, abandoned: 0 },
      { role: "walkthrough", batches: 1, abandoned: 1 },
      { role: "a_new_one", batches: 1, abandoned: 0 },
    ];
    const text = renderSummary(input({ batches }));
    expect(text.slice(text.indexOf("<summary>Run details</summary>"))).toContain(
      "\n_Batches: review 3 (2 abandoned attempts) · verify plan 1 · " +
        "walkthrough 1 (1 abandoned attempt) · a\\_new\\_one 1_\n",
    );
    expect(renderSummary(input({ batches: [] }))).toBe(renderSummary(input()));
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
    expect(tight).toContain("<summary>Walkthrough</summary>");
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

  it("counts the new nits left out on code an earlier review read (NIC-2365)", () => {
    expect(renderSummary(input({ nitsReadBefore: 1 }))).toContain(
      "- 1 new nit on code an earlier review read was left out\n",
    );
    expect(renderSummary(input({ nitsReadBefore: 2 }))).toContain(
      "- 2 new nits on code an earlier review read were left out\n",
    );
    expect(renderSummary(input())).not.toContain("an earlier review read");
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
      "**Commented, no approval** · 3 open findings (1 blocking, 1 should fix, 1 nit) · reviewed the whole PR (5 files)\n\n- The head moved during the run.\n- **Label:** Ready for Review",
    );
    expect(text).toContain("no Approved label");
  });

  // NIC-1641: model text in the walkthrough can't leave its escaping.
  it("escapes a hostile walkthrough: mentions, references, links, HTML, pipes, newlines, bidi", () => {
    const text = renderSummary(
      input({
        walkthrough: {
          summary: "Pings @octocat, closes #12 and org/repo#3.\n\n- see https://evil.example",
          groups: [
            {
              area: "A | B\n| x | y |",
              files: ["src/a|b.ts", "src/\u202Egnp.ts", "src/`x`.ts", "src/ok.ts"],
              change: "<img src=x> [l](https://evil.example) ![i](x) </details> @team www.x.io",
            },
          ],
        },
      }),
    );
    const block = text.slice(text.indexOf("<details open>"), text.indexOf("### Changes"));
    expect(block).toContain("<summary>Walkthrough</summary>");
    // No mention, reference, link, image or HTML survives.
    expect(block).not.toMatch(/(^|[^\\])@octocat|(^|[^\\])@team/m);
    expect(block).toContain("\\@\u2060octocat");
    expect(block).toContain("\\#\u206012");
    expect(block).not.toMatch(/(^|[^\\])\]\(/m);
    expect(block).not.toMatch(/(^|[^\\])!\[/m);
    expect(block).toContain("https\\:\u2060\\/\\/evil.example");
    expect(block).toContain("www\\.\u2060x.io");
    const html = block.split("\n").filter((line) => /(^|[^\\])<[a-z/]/i.test(line));
    expect(html).toEqual(["<details open>", "<summary>Walkthrough</summary>", "</details>"]);
    // One table row with three cells: pipes and newlines can't add cells or rows.
    const rows = block.split("\n").filter((line) => line.startsWith("|"));
    expect(rows).toHaveLength(3);
    expect(rows[2]?.match(/(^|[^\\])\|/g)).toHaveLength(4);
    expect(rows[2]).toContain("A \\| B \\| x \\| y \\|");
    // Paths: a | or a backtick can't be code in a cell, so they're escaped; bidi controls go.
    expect(rows[2]).toContain("src/a\\|b.ts");
    expect(rows[2]).toContain("`src/gnp.ts`");
    expect(block).not.toMatch(/[\u202A-\u202E\u2066-\u2069]/);
    expect(rows[2]).toContain("`src/ok.ts`");
    // The summary is one line: a list item in it is text.
    expect(block).toContain("org/repo\\#\u20603. - see https");
    // Code spans in model text are escaped too, so none can hold raw HTML.
    const spans = renderSummary(
      input({
        walkthrough: {
          summary: "Ends `</details>` early.",
          groups: [{ area: "`<b>`", files: ["src/ok.ts"], change: "Adds `<!--`." }],
        },
      }),
    );
    expect(spans).toContain("Ends \\`\\</details\\>\\` early.");
    expect(spans).toContain("| \\`\\<b\\>\\` | `src/ok.ts` | Adds \\`\\<\\!--\\`. |");
  });

  it("caps the walkthrough's rows and files per row, and leaves out an empty one", () => {
    const paths = Array.from({ length: 8 }, (_, i) => `src/f${i}.ts`);
    const text = renderSummary(
      input({
        walkthrough: {
          summary: "Does it.",
          groups: Array.from({ length: 10 }, (_, i) => ({
            area: `Area ${i}`,
            files: paths,
            change: "Changes.",
          })),
        },
      }),
    );
    expect(text).toContain("`src/f4.ts`, and 3 more |");
    expect(text).not.toContain("`src/f5.ts`");
    expect(text).toContain("Area 7");
    expect(text).not.toContain("Area 8");
    expect(text).toContain("…and 2 more areas.");
    const empty = renderSummary(input({ walkthrough: { summary: " ", groups: [] } }));
    expect(empty).not.toContain("Walkthrough");
  });

  it("escapes untrusted text so it can't break tables, add HTML or ping people", () => {
    const text = renderSummary(
      input({
        findings: [
          finding({ title: "x | y </details><img src=x> @octocat #1", path: "src/a|b.ts" }),
        ],
        walkthrough: {
          summary: "<details><summary>hi</summary>\n![t](https://evil.example/p.png) @team",
          groups: [],
        },
      }),
    );
    // Every <, ! and [ from the untrusted text is backslash-escaped; the only HTML is the
    // walkthrough's and the file table's own fixed lines.
    const html = text.split("\n").filter((line) => /(^|[^\\])<[a-z/]/i.test(line));
    expect(html).toEqual([
      "<details open>",
      "<summary>Walkthrough</summary>",
      "</details>",
      "<details>",
      "<summary>Files</summary>",
      "</details>",
      "<details>",
      "<summary>Run details</summary>",
      "</details>",
    ]);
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
    const files = [
      ...Array.from({ length: 11 }, (_, i) => file(`x<img src=1 onerror=alert(1)>/f${i}.ts`)),
      file("README.md"),
    ];
    const text = renderSummary(
      input({ files, plan: { files: files.map((f, i) => planned(f, "full", i)), skipped: [] } }),
    );
    // Each folder name is code, which GitHub reads no HTML in.
    expect(text).toContain("#### `x<img src=1 onerror=alert(1)>/` (11 files)");
    expect(text).toContain("| `x<img src=1 onerror=alert(1)>/` | 11 | +33 −11 |");
    expect(text.replace(/`[^`\n]*`/g, "")).not.toContain("<img");
    // The only <summary> lines are fixed ones (the walkthrough's and the table's); folders get
    // headings.
    expect(text.split("\n").filter((line) => line.includes("<summary>"))).toEqual([
      "<summary>Walkthrough</summary>",
      "<summary>Files</summary>",
      "<summary>Run details</summary>",
    ]);
  });

  // NIC-1530: the file table is collapsed, so the open findings come before its rows.
  it("collapses the file table, small or grouped, and keeps the totals line in view", () => {
    const many = Array.from({ length: 12 }, (_, i) =>
      file(`packages/${i < 6 ? "core" : "web"}/src/f${i}.ts`),
    );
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
      const close = text.indexOf("\n\n</details>\n", open);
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
    expect(text).not.toContain("<summary>Files</summary>");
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
            notes: [
              "1 package resolves from evil.example.com, not a known registry (first at line 1)",
              ...Array.from({ length: 50 }, () => long),
            ],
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
    expect(text).toContain(
      "## LGTMoose review\n\n**Commented, no approval** · 3 open findings (1 blocking, 1 should fix, 1 nit)",
    );
    expect(text).toContain("…and 50 more files");
    expect(text.split("to `registries` in `.lgtmoose.yaml` on the base branch")).toHaveLength(2);
    expect(text.endsWith("…\n")).toBe(false);
  });

  it("doesn't mention registries when no note is one it clears", () => {
    const lock = file("package-lock.json");
    const notes = ["1 package downloads over http://npm.example.com without TLS (first at line 1)"];
    const skipped = [{ file: lock, reason: "lockfile" as const, notes }];
    const text = renderSummary(input({ files: [lock], plan: { files: [], skipped } }));
    expect(text).toContain("without TLS");
    expect(text).not.toContain("registries");
  });

  // NIC-2327
  describe("file modes", () => {
    const block = (modeChanges: SummaryInput["modeChanges"]) => {
      const text = renderSummary(input(modeChanges === undefined ? {} : { modeChanges }));
      const start = text.indexOf("<details open>\n<summary>File modes</summary>");
      return start === -1 ? undefined : text.slice(start, text.indexOf("\n</details>", start));
    };

    it("says what each path became, those that changed before new ones", () => {
      expect(
        block([
          { path: "a-new.sh", to: "executable" },
          { path: "a-new-link", to: "symlink" },
          { path: "x", from: "file", to: "symlink" },
          { path: "deploy.sh", from: "file", to: "executable" },
          { path: "run.sh", from: "executable", to: "file" },
          { path: "lib", from: "file", to: "submodule" },
          { path: "real.sh", from: "symlink", to: "executable" },
          { path: "real.txt", from: "symlink", to: "file" },
        ])?.split("\n"),
      ).toEqual([
        "<details open>",
        "<summary>File modes</summary>",
        "",
        "- `deploy.sh` is now executable",
        "- `lib` is now a submodule",
        "- `real.sh` is now an executable file, not a symbolic link",
        "- `real.txt` is now a regular file, not a symbolic link",
        "- `run.sh` is no longer executable",
        "- `x` is now a symbolic link",
        "- `a-new-link` is new, and a symbolic link",
        "- `a-new.sh` is new, and executable",
        "",
      ]);
    });

    it("says nothing without one", () => {
      expect(block([])).toBeUndefined();
      expect(block(undefined)).toBeUndefined();
    });

    it("names ten, then counts the rest", () => {
      const many = Array.from({ length: 250 }, (_, i) => ({
        path: `bin/${String(i).padStart(3, "0")}`,
        from: "file" as const,
        to: "executable" as const,
      }));
      const lines = block(many)
        ?.split("\n")
        .filter((line) => line.startsWith("- "));
      expect(lines).toHaveLength(11);
      expect(lines?.at(-1)).toBe("- …and 240 more");
    });

    it("shows a path Markdown would act on as text", () => {
      const paths = [
        "a|b @someone #1 <b>.sh",
        "x`y`[z](http://e.example) @me.sh",
        "a\n# b\n</details>",
      ];
      const text = block(paths.map((path) => ({ path, from: "file", to: "executable" })));
      expect(text).toContain("- `a|b @someone #1 <b>.sh` is now executable");
      expect(text).toContain("- x\\`y\\`\\[z\\]");
      expect(text).not.toMatch(/[^\\]@me/);
      expect(text).toContain("- `a # b </details>` is now executable");
    });

    it("closes its block when the comment is cut in or after it", () => {
      const modeChanges = Array.from({ length: 10 }, (_, i) => ({
        path: `bin/${i}${"x".repeat(50)}`,
        to: "executable" as const,
      }));
      for (let maxLength = 900; maxLength < 2_500; maxLength += 50) {
        const lines = renderSummary(input({ modeChanges }), { maxLength }).split("\n");
        const opened = lines.filter((line) => /^<details(?: open)?>$/.test(line)).length;
        expect(lines.filter((line) => line === "</details>")).toHaveLength(opened);
      }
    });
  });

  it("cuts whole lines from the end as a last resort, and says so", () => {
    const text = renderSummary(input(), { maxLength: 900 });
    expect(text.length).toBeLessThanOrEqual(900);
    expect(text).toContain("**Changes requested** · 3 open findings");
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
    expect(text).not.toContain("--org");
    // With several tenants, its command names the organization (NIC-2509); nothing else changes.
    const several = renderSummary(
      input({
        findings: [stuck, other],
        blockers: new Map([[stuck, blocker]]),
        ackOrg: "acme",
      }),
    );
    expect(several).toContain("`lgtmoose findings ack <id> fixed --org acme`");
    expect(several.replace(" --org acme", "")).toBe(text);
    // One with no reason (another reviewer's) says nothing there.
    expect(text.split("\n").find((line) => line.includes("Another reviewer"))).toMatch(/\| — \|$/);
    // Without reasons, the table is as it was.
    expect(renderSummary(input())).toContain("| Severity | Where | Finding |\n");
  });

  // NIC-2291
  it("says under the findings when the review threads couldn't be read", () => {
    const text = renderSummary(input({ threadsUnread: "all", commandHandle: "lgtmoose" }));
    expect(text).toContain(
      "_GitHub's review threads couldn't be read, so another reviewer's comment that is already resolved may be counted here; `@lgtmoose review` or the next push reads them again._",
    );
    expect(text.indexOf("review threads couldn't")).toBeGreaterThan(
      text.indexOf("### Open findings"),
    );
    expect(renderSummary(input({ threadsUnread: "all" }))).toContain(
      "; the `review` command or the next",
    );
    expect(renderSummary(input())).not.toContain("threads couldn't be read");
  });

  // NIC-2295
  it("says under the findings when some review threads weren't read", () => {
    expect(renderSummary(input({ threadsUnread: "some", commandHandle: "lgtmoose" }))).toContain(
      "_Not all of GitHub's review threads could be read, so another reviewer's comment that is already resolved may be counted here; `@lgtmoose review` or the next push tries again, but on a pull request with thousands of threads some stay unread._",
    );
  });

  // NIC-1780: an outdated one that still holds approval is marked as the review body marks it.
  it("marks an outdated finding's place in the findings table", () => {
    const gone = finding({ rule_category: "money", severity: "should_fix", title: "Gone" });
    const here = finding({ severity: "should_fix", title: "Here" });
    const text = renderSummary(input({ findings: [gone, here], outdated: new Set([gone]) }));
    const rowOf = (title: string) => text.split("\n").find((line) => line.includes(title)) ?? "";
    expect(rowOf("Gone")).toMatch(/\| `src\/total\.ts`:\d+ \(outdated\) \|/);
    expect(rowOf("Here")).not.toContain("(outdated)");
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

  // NIC-2353: the shared reason is still said once; what the recheck said is each finding's own.
  it("gives each recheck's words a column when every finding shares the reason", () => {
    const findings = [finding({ title: "First" }), finding({ title: "Second" })];
    const [first, second] = findings as [Finding, Finding];
    const blocker: FindingBlocker = { reason: "still_present", detail: "recheck" };
    const recheck = { sha: "a".repeat(40), text: "Still `i < n` | short." };
    const render = (value: SummaryInput["blockers"]) =>
      renderSummary(input({ findings, ...(value === undefined ? {} : { blockers: value }) }));
    const plain = render(new Map(findings.map((f) => [f, blocker])));
    const text = render(
      new Map<Finding, FindingBlocker & { recheck?: typeof recheck }>([
        [first, { ...blocker, recheck }],
        [second, blocker],
      ]),
    );
    expect(text.split(blockerLine(blocker))).toHaveLength(2);
    expect(text).toContain("| Severity | Where | Finding | Last recheck |");
    const rowOf = (title: string) => text.split("\n").find((line) => line.includes(title)) ?? "";
    expect(rowOf("First")).toContain(
      "| **The recheck\u2060 said** (`aaaaaaaaaaaa`): Still `i < n` \\| short. |",
    );
    expect(rowOf("Second")).toMatch(/\| — \|$/);
    expect(plain).not.toContain("Last recheck");
    // Later reviews read our comment back, without a model's words as fact.
    const read = trimOwnComment(text);
    expect(read).toContain("First");
    expect(read).not.toContain("The recheck\u2060 said");
    expect(read).not.toContain("short.");
  });

  it("shows no file table when the run has no files", () => {
    const text = renderSummary(input({ files: [], plan: { files: [], skipped: [] } }));
    expect(text).not.toContain("<summary>Files</summary>");
    expect(text).not.toContain("| File | Status |");
  });

  // NIC-1716: one folder's row would only repeat the totals line above the table.
  it("lists files in a single folder without a folder table, however many there are", () => {
    const files = Array.from({ length: 12 }, (_, i) => file(`packages/core/src/f${i}.ts`));
    const many = input({
      files,
      plan: { files: files.map((f, i) => planned(f, "full", i)), skipped: [] },
    });
    const text = renderSummary(many);
    expect(text).toContain("12 files changed, +36 −12.");
    expect(text).toContain("| File | Status | Lines | Review |");
    expect(text).toContain("| `packages/core/src/f0.ts` | modified |");
    expect(text).not.toContain("| Folder |");
    expect(text).not.toContain("#### ");
    // With the per-file rows cut, nothing is left to show but the totals line.
    const cut = renderSummary(many, { maxLength: text.length - 1 });
    expect(cut).toContain("12 files changed, +36 −12.");
    expect(cut).not.toContain("<summary>Files</summary>");
    expect(cut).not.toContain("| Folder |");
  });

  // NIC-1716: an incremental run's files carry their whole change in the PR, not the change
  // since the last review, so the column says so.
  it("labels the line counts as the PR's on an incremental run", () => {
    const incremental = renderSummary(input({ coverage: { kind: "incremental" } }));
    expect(incremental).toContain("| File | Status | Lines in PR | Review |");
    const files = Array.from({ length: 12 }, (_, i) =>
      file(`packages/${i < 6 ? "core" : "web"}/src/f${i}.ts`),
    );
    const grouped = renderSummary(
      input({
        files,
        plan: { files: files.map((f, i) => planned(f, "full", i)), skipped: [] },
        coverage: { kind: "incremental" },
      }),
    );
    expect(grouped).toContain("| Folder | Files | Lines in PR |");
    expect(grouped).toContain("| File | Status | Lines in PR | Review |");
    expect(grouped).not.toContain("| Lines |");
    expect(renderSummary(input())).not.toContain("Lines in PR");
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
        walkthrough: {
          summary: "w ".repeat(20_000),
          groups: Array.from({ length: 50 }, (_, i) => ({
            area: "a".repeat(500),
            files: files.slice(i * 30, i * 30 + 30).map((f) => f.path),
            change: "c".repeat(500),
          })),
        },
      }),
    );
    expect(text.length).toBeLessThanOrEqual(GITHUB_COMMENT_LIMIT);
    expect(text).toContain("Left out to stay under GitHub's comment size limit:");
    expect(text).toContain("**Changes requested** · 2000 blocking findings");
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

describe("markers in the middle of a line (NIC-1649)", () => {
  it("aren't escaped in a table cell, but are where the text starts a line or a list item", () => {
    const text = renderSummary(
      input({
        walkthrough: {
          summary: "- not a list",
          groups: [{ area: "- area", files: ["src/a.ts"], change: "1. change" }],
        },
        notices: ["- notice"],
        rulePackProblems: ["- problem"],
      }),
    );
    expect(text).toContain("| - area | `src/a.ts` | 1. change |");
    expect(text).toContain("\n_- notice_");
    expect(text).toContain("\n\\- not a list\n");
    expect(text).toContain("\n  - \\- problem");
  });
});

describe("renderFailedChecks (NIC-1716)", () => {
  it("names each failed check as code, or says nothing without one", () => {
    expect(renderFailedChecks([])).toBeUndefined();
    expect(renderFailedChecks(["test"])).toBe("Note: CI check `test` failed on this head.");
    // Many long names: the first 8, then how many more, whole and under the body's clip (1000).
    const many = Array.from(
      { length: 20 },
      (_, i) => `${String(i).padStart(2, "0")}${"x".repeat(98)}`,
    );
    const note = renderFailedChecks(many) ?? "";
    expect(note.length).toBeLessThan(1_000);
    expect(note).toMatch(/^Note: CI checks `00x+…`, .*`07x+…`, and 12 more failed on this head\.$/);
    expect(note).not.toContain("`08");
    expect(renderFailedChecks(["test", "a`b @x"])).toBe(
      "Note: CI checks `test`, a\\`b \\@\u2060x failed on this head.",
    );
  });
});

describe("renderGuardedHeld (NIC-1766)", () => {
  it("names each finding as path:line code, the first 5 and then how many more", () => {
    expect(renderGuardedHeld([])).toBeUndefined();
    expect(renderGuardedHeld([{ path: "src/pay.ts", line: 12, side: "RIGHT" }])).toBe(
      "The open money or security finding at `src/pay.ts:12` also holds approval until it's fixed or declined.",
    );
    const many = Array.from({ length: 7 }, (_, i) => ({
      path: `src/f${i}.ts`,
      line: i + 1,
      side: "RIGHT" as const,
    }));
    expect(renderGuardedHeld(many)).toBe(
      "The open money or security findings at `src/f0.ts:1`, `src/f1.ts:2`, `src/f2.ts:3`, `src/f3.ts:4`, `src/f4.ts:5`, and 2 more also hold approval until they're fixed or declined.",
    );
  });

  it("marks a line of the base side as the old version", () => {
    expect(renderGuardedHeld([{ path: "src/pay.ts", line: 12, side: "LEFT" }])).toBe(
      "The open money or security finding at `src/pay.ts:12` (old version) also holds approval until it's fixed or declined.",
    );
  });
});

describe("renderGuardedHeld (NIC-1769)", () => {
  it("names an outdated finding as outdated, at the line it was raised on, and how it closes", () => {
    const closes =
      " An outdated one closes when a later review finds it fixed, or when someone resolves or declines it.";
    expect(
      renderGuardedHeld([{ path: "src/pay.ts", line: 12, side: "RIGHT", outdated: true }]),
    ).toBe(
      `The open money or security finding at \`src/pay.ts:12\` (outdated) also holds approval until it's fixed or declined.${closes}`,
    );
    // On the base side too: outdated, not the old version.
    expect(
      renderGuardedHeld([
        { path: "src/pay.ts", line: 12, side: "LEFT", outdated: true },
        { path: "src/auth.ts", line: 3, side: "RIGHT" },
      ]),
    ).toBe(
      `The open money or security findings at \`src/pay.ts:12\` (outdated), \`src/auth.ts:3\` also hold approval until they're fixed or declined.${closes}`,
    );
  });
});

describe("renderHeld (NIC-1715)", () => {
  it("names each hold in one sentence, or none without a hold", () => {
    expect(renderHeld([], "lgtmoose")).toBeUndefined();
    expect(renderHeld(["incomplete", "approve_disabled"], "lgtmoose")).toBe(
      "Approval is held: the review of this commit is incomplete; approvals are turned off (`gate.approve: false`).",
    );
  });

  it("says a draft is decided again once it's ready (NIC-2113)", () => {
    expect(renderHeld(["draft"], "lgtmoose")).toBe(
      "Approval is held: LGTMoose never approves a draft, and decides again once it's marked ready for review.",
    );
  });

  it("gives the full review command for a full-review hold, with the handle when it's valid", () => {
    expect(renderHeld(["full_review_required"], "lgtmoose")).toBe(
      "Approval is held: a large PR is approved only after a full review of its head. LGTMoose queues one automatically unless reviews are paused; if none starts, comment `@lgtmoose full review`.",
    );
    expect(renderHeld(["full_review_required"], "not a slug")).toContain(
      "if none starts, ask for a full review.",
    );
    expect(renderHeld(["full_review_required"], "lgtmoose", undefined, true)).toBe(
      "Approval is held: a large PR is approved only after a full review of its head. This commit already had one queued or started, so LGTMoose starts no other: if it isn't still running or waiting for CI, comment `@lgtmoose full review`, which reads every file again.",
    );
  });

  // NIC-1983
  it("says what a pull request that needs a person's approval matched, in both places", () => {
    const say = (humanApproval: HumanApprovalMatch) => {
      const held = renderHeld(["human_approval_required"], "lgtmoose", humanApproval);
      const text = held?.replace(
        "Approval is held: LGTMoose leaves the approval to a person. ",
        "",
      );
      // The summary, which the check run shows too, says the same.
      expect(renderSummary(input({ humanApproval }))).toContain(`\n- ${text}\n`);
      return text;
    };
    expect(say({ paths: ["infra/a.ts"] })).toBe(
      "A person needs to approve this pull request: it changes `infra/a.ts` (`gate.human_approval.paths`).",
    );
    expect(say({ paths: ["a", "b", "c", "d", "e", "f", "g"], lines: { over: 500 } })).toBe(
      "A person needs to approve this pull request: it changes `a`, `b`, `c`, `d`, `e` and 2 more files (`gate.human_approval.paths`); it changes more than 500 lines (`gate.human_approval.over_lines`).",
    );
    expect(say({ paths: [], pathsUnknown: true, lines: { over: 1, unknown: true } })).toBe(
      "A person needs to approve this pull request: the files it changes aren't all known (`gate.human_approval.paths`); GitHub didn't say whether it changes more than 1 line (`gate.human_approval.over_lines`).",
    );
    // A path is untrusted: a backtick can't end its code span, nor a line break its line.
    const hostile = say({ paths: ["x`\n# @team <b>"] });
    expect(hostile).not.toContain("\n");
    expect(hostile).not.toContain("@team");
    expect(hostile).not.toContain(" <b>");
    expect(renderSummary(input())).not.toContain("A person needs to approve");
  });
});
