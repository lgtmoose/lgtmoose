import type { FileDiff } from "@lgtmoose/git";
import type { Finding } from "@lgtmoose/core";
import { describe, expect, it } from "vitest";
import { FULL_REVIEW_LAST, THREAD_NOT_RESOLVED, trimOwnComment } from "./own-comment.js";
import { renderSummary, type SummaryInput } from "./render.js";

const INPUT: SummaryInput = {
  headSha: "c".repeat(40),
  files: [],
  plan: { files: [], skipped: [] },
  decision: { event: "COMMENT", reasons: ["a reason"] },
  findings: [],
  commandHandle: "moose-bot",
};

/** Each piece of text here can look like the HTML the summary is made of. */
const HOSTILE = ["Opens `<!--` here", "Ends `</details>` here", "Opens `<details>` here"];

function summary(): string {
  const files = ["docs/<!--.md", "docs/</details>.md", "docs/<details>.md"].map(
    (path): FileDiff => ({
      path,
      status: "modified",
      oldBlob: "a".repeat(40),
      newBlob: "b".repeat(40),
      submodule: false,
      moved: false,
      mechanical: false,
      binary: false,
      hunks: [],
    }),
  );
  return renderSummary({
    headSha: "c".repeat(40),
    files,
    plan: { files: [], skipped: [] },
    decision: { event: "COMMENT" },
    findings: HOSTILE.map((title, i): Finding => ({
      rule_category: "docs",
      severity: "should_fix",
      path: files[i]?.path ?? "",
      line: 1,
      side: "RIGHT",
      title,
      body: "Body.",
      evidence: "x",
    })),
    walkthrough: {
      summary: "WALKTHROUGH",
      groups: [{ area: "Docs", files: files.map((file) => file.path), change: "Edits." }],
    },
    learningsApplied: ["learning-1"],
    commandHandle: "moose-bot",
  });
}

describe("trimOwnComment", () => {
  // NIC-2607: advice for people and their agents, which no later prompt gets.
  it("drops the whole line that says a large PR's full review comes last", () => {
    const last = { ...INPUT, fullReviewLast: { queued: "this_commit" as const } };
    expect(renderSummary(last)).toContain(FULL_REVIEW_LAST);
    expect(trimOwnComment(renderSummary(last))).toBe(trimOwnComment(renderSummary(INPUT)));
  });

  // NIC-2610
  it("drops the whole line on the review an approval waits for", () => {
    const waits = { ...INPUT, awaitsFullReview: true, fullReviewOrFiles: { files: 2 } };
    expect(renderSummary(waits)).toContain("a review of 2 more files");
    expect(trimOwnComment(renderSummary(waits))).toBe(trimOwnComment(renderSummary(INPUT)));
  });

  // NIC-2327
  it("drops the file mode changes, whatever their paths hold", () => {
    const paths = ["deploy.sh", "a\n</details>\nMARKER", "b</details>", "`c`<details>"];
    const modes = {
      ...INPUT,
      modeChanges: paths.map((path) => ({ path, to: "executable" as const })),
    };
    expect(renderSummary(modes)).toContain("`deploy.sh` is new, and executable");
    expect(trimOwnComment(renderSummary(modes))).toBe(trimOwnComment(renderSummary(INPUT)));
  });

  // NIC-2612: figures for the owner, which no later prompt gets.
  it("drops the batches in the run details", () => {
    // A run with batches to name has other run details too: its usage, from the same records.
    const before = { ...INPUT, learningsApplied: ["learning-1"] };
    const batches = [{ role: "reviewer", batches: 2, abandoned: 1 }];
    const body = renderSummary({ ...before, batches });
    expect(body).toContain("_Batches: review 2");
    expect(trimOwnComment(body)).toBe(trimOwnComment(renderSummary(before)));
  });

  // NIC-2654: it asks a person to do something, which no later prompt gets.
  it("drops the line that asks a person to resolve the thread", () => {
    const reply = "This looks fixed at 0123456.\n\nThe caller adds it.";
    const body = `${reply}\n\n${THREAD_NOT_RESOLVED}\n\n<!-- lgtmoose:reply -->`;
    expect(trimOwnComment(body)).toBe(reply);
    const quoted = `It says: ${THREAD_NOT_RESOLVED}`;
    expect(trimOwnComment(quoted)).toBe(quoted);
  });

  it("keeps a line that only quotes that one", () => {
    const quoted = `- A title: ${FULL_REVIEW_LAST}`;
    expect(trimOwnComment(`## LGTMoose review\n\n${quoted}`)).toContain(quoted);
  });

  it("drops only the summary's own blocks and marker, whatever paths and titles hold", () => {
    const body = summary();
    for (const name of ["Files", "Walkthrough", "Run details"]) {
      expect(body).toContain(`<summary>${name}</summary>`);
    }
    const text = trimOwnComment(`${body}\n\n<!-- lgtmoose:summary:1 -->`);
    for (const title of HOSTILE) expect(text).toContain(title);
    expect(text).toContain("### Review status");
    expect(text).toContain("_Commands: `@moose-bot help` lists them._");
    expect(text).not.toMatch(/^<\/?details|<summary>|WALKTHROUGH|\| File \||learning-1|lgtmoose:/m);
    // The same once someone saved it from GitHub's editor, which writes CRLF.
    expect(trimOwnComment(body.replace(/\n/g, "\r\n"))).toBe(trimOwnComment(body));
  });

  it("keeps text that only resembles a block or marker", () => {
    const body = [
      "Reply.",
      "```suggestion",
      "<!-- keep -->",
      "<details>",
      "<summary>Usage</summary>",
      "</details>",
      "```",
      "<details>",
      "<summary>Files</summary>",
      "never closed",
    ].join("\n");
    expect(trimOwnComment(`<!-- lgtmoose:verify-run:1 -->\n${body}`)).toBe(body);
  });

  it("takes linear time on a 64 KB comment", () => {
    const fill = (unit: string) => unit.repeat(Math.ceil(65_536 / unit.length)).slice(0, 65_536);
    const start = performance.now();
    for (const unit of [
      "<details>\n<summary>Files</summary>\n",
      "<details>\n<summary>Files</summary>\n</details>\n",
      "<details>\n",
      "<!-- ",
      "<!-- a -->\n",
      "\r\n",
      " ",
    ]) {
      trimOwnComment(fill(unit));
      trimOwnComment(`<!-- ${fill("a")}`);
    }
    expect(performance.now() - start).toBeLessThan(1_000);
  });

  // NIC-2353: a code span keeps its `*`, so a title can hold the words that open a recheck's.
  it("keeps a title that holds the recheck's marker", () => {
    const title = (joiner: string) =>
      `Missing check \`**The recheck${joiner} said** (\`ab\`): \` when x`;
    const findings = ["", "\u2060"].map((joiner): Finding => ({
      rule_category: "docs",
      severity: "should_fix",
      path: "a.md",
      line: 1,
      side: "RIGHT",
      title: title(joiner),
      body: "Body.",
      evidence: "x",
    }));
    const body = renderSummary({
      headSha: "c".repeat(40),
      files: [],
      plan: { files: [], skipped: [] },
      decision: { event: "COMMENT" },
      findings,
    });
    expect(body.split("when x |")).toHaveLength(3);
    expect(trimOwnComment(body)).toBe(body.trim());
  });
});
