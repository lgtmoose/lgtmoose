import { describe, expect, it } from "vitest";
import { formatComment, suggestionBlock } from "./format.js";
import { buildReview, reviewMarkerComment, withCommentsInBody } from "./review.js";
import { fileDiff, finding } from "./testing/fixtures.js";

describe("formatComment", () => {
  it("shows the severity, category, title, body and a suggestion", () => {
    const text = formatComment(finding({ suggestion: "  for (const item of items) {" }));
    expect(text).toBe(
      "🔴 **Blocking** · `correctness`\n\n**Off by one**\n\nThe loop skips the last item.\n\n```suggestion\n  for (const item of items) {\n```",
    );
  });

  it("escapes the title and body so they can't add links, mentions or HTML", () => {
    const text = formatComment(
      finding({ title: "See [here](https://evil.example)", body: "@admin <img src=x> **bold**" }),
    );
    expect(text).not.toContain("](https://");
    expect(text).toContain("\\<img");
    expect(text).toContain("\\@\u2060admin");
  });

  it("leads with each severity's icon and the category, and keeps the bold title closed", () => {
    expect(formatComment(finding({ severity: "should_fix", rule_category: "tests" }))).toMatch(
      /^🟠 \*\*Should fix\*\* · `tests`\n\n\*\*Off by one\*\*\n\n/,
    );
    const nit = formatComment(finding({ severity: "nit", title: "a ** b *c*" }));
    expect(nit).toMatch(/^🔵 \*\*Nit\*\* · `correctness`\n\n\*\*a \\\*\\\* b \\\*c\\\*\*\*\n\n/);
  });

  it("keeps inline code spans in the title and body as code", () => {
    const text = formatComment(
      finding({
        title: "`total()` skips the last item",
        body: "The loop in `sum(items)` stops at `items.length - 1`.\nAn unclosed ` then @admin.",
      }),
    );
    expect(text).toBe(
      "🔴 **Blocking** · `correctness`\n\n**`total()` skips the last item**\n\nThe loop in `sum(items)` stops at `items.length - 1`.\\\nAn unclosed \\` then \\@\u2060admin.",
    );
  });

  it("keeps a code span with a | in it as code, and the body's list as a list (NIC-1637)", () => {
    const text = formatComment(
      finding({
        title: "`a || b` treats 0 as missing",
        body: "Two places:\n- `src/a.ts` uses `x || 1`, see @admin\n- the cache.\nUse `??`.",
      }),
    );
    expect(text).toBe(
      "🔴 **Blocking** · `correctness`\n\n**`a || b` treats 0 as missing**\n\nTwo places:\n\n- `src/a.ts` uses `x || 1`, see \\@\u2060admin\n- the cache.\n\nUse `??`.",
    );
  });

  it("uses a fence longer than any backtick run in the suggestion", () => {
    expect(suggestionBlock("a ```` b")).toBe("`````suggestion\na ```` b\n`````");
  });
});

describe("buildReview", () => {
  const files = [fileDiff()];

  it("doesn't claim comments on a COMMENT review with no findings", () => {
    const empty = buildReview({ event: "COMMENT", inline: [], outsideDiff: [], files, nitCap: 10 });
    expect(empty.body).toBe(
      "LGTMoose reviewed this pull request and didn't approve it; the summary comment says why.",
    );
    const withFinding = buildReview({
      event: "COMMENT",
      inline: [finding({ severity: "should_fix" })],
      outsideDiff: [],
      files,
      nitCap: 10,
    });
    expect(withFinding.body).toBe("LGTMoose left comments; none of them block the merge.");
  });

  it("puts findings in hunks inline and the rest in the body as path:line", () => {
    const review = buildReview({
      event: "REQUEST_CHANGES",
      inline: [finding(), finding({ line: 120, title: "Far away" })],
      outsideDiff: [finding({ severity: "should_fix", line: 2, title: "Elsewhere" })],
      files,
      nitCap: 10,
    });
    expect(review.comments).toEqual([
      expect.objectContaining({ path: "src/total.ts", line: 9, side: "RIGHT" }),
    ]);
    expect(review.inBody.map((f) => f.title)).toEqual(["Elsewhere", "Far away"]);
    expect(review.body).toContain("`src/total.ts`:120");
    expect(review.body).toContain("`src/total.ts`:2");
  });

  it("keeps a body finding's list inside its list item (NIC-1637)", () => {
    const review = buildReview({
      event: "COMMENT",
      inline: [],
      outsideDiff: [
        finding({
          severity: "should_fix",
          line: 2,
          title: "Elsewhere",
          body: "Two:\n- one\n- two",
        }),
      ],
      files,
      nitCap: 10,
    });
    expect(review.body).toContain(
      "- `src/total.ts`:2: 🟠 **Should fix** · `correctness`\n\n  **Elsewhere**\n\n  Two:\n\n  - one\n  - two",
    );
  });

  it("puts a finding on a file outside the PR into the body", () => {
    const review = buildReview({
      event: "COMMENT",
      inline: [finding({ path: "src/other.ts" })],
      outsideDiff: [],
      files,
      nitCap: 10,
    });
    expect(review.comments).toEqual([]);
    expect(review.inBody).toHaveLength(1);
  });

  it("caps nits and says how many were left out", () => {
    const nit = (line: number) => finding({ severity: "nit", line, title: `Nit ${line}` });
    const review = buildReview({
      event: "COMMENT",
      inline: [nit(9), nit(10), finding()],
      outsideDiff: [nit(2)],
      files,
      nitCap: 1,
    });
    expect(review.comments).toHaveLength(2);
    expect(review.nitsLeftOut).toBe(2);
    expect(review.body).toContain("2 more nits were left out");
  });

  it("counts findings that don't fit under GitHub's limit instead of cutting them off", () => {
    const long = Array.from({ length: 40 }, (_, i) =>
      finding({ line: 200 + i, title: `Far ${i}`, body: "word ".repeat(800) }),
    );
    const review = buildReview({
      event: "COMMENT",
      inline: long,
      outsideDiff: [],
      files,
      nitCap: 10,
    });
    expect(review.body.length).toBeLessThanOrEqual(65_536);
    expect(review.body).toMatch(/…and \d+ more findings that didn't fit in this review/);
  });

  it("keeps the intro when the retry rebuilds the body", () => {
    const review = buildReview({
      event: "COMMENT",
      inline: [finding()],
      outsideDiff: [],
      files,
      nitCap: 10,
      intro: "See the summary comment.",
    });
    expect(withCommentsInBody(review).body.startsWith("See the summary comment.")).toBe(true);
  });

  // NIC-1639: the summary's headline leads, and the sentence that says what the review means
  // follows it.
  it("leads with the intro, then the sentence the event gives", () => {
    const headline =
      "**Approved** · no open findings · reviewed the changes since `abc1234` (2 of 42 files)";
    const review = buildReview({
      event: "APPROVE",
      inline: [],
      outsideDiff: [],
      files,
      nitCap: 10,
      intro: headline,
      marker: "lgtmoose-run:abc-123",
    });
    expect(review.body).toBe(
      `${headline}\n\nLGTMoose found nothing that needs changing.\n\n<!-- lgtmoose-run:abc-123 -->`,
    );
    const blank = buildReview({
      ...review,
      inline: [],
      outsideDiff: [],
      files,
      nitCap: 10,
      intro: " ",
    });
    expect(blank.body).toBe(
      "LGTMoose found nothing that needs changing.\n\n<!-- lgtmoose-run:abc-123 -->",
    );
  });

  it("ends the body with its marker, and keeps it when the retry rebuilds the body", () => {
    const review = buildReview({
      event: "COMMENT",
      inline: [finding()],
      outsideDiff: [],
      files,
      nitCap: 10,
      marker: "lgtmoose-run:abc-123",
    });
    expect(review.body.endsWith("\n\n<!-- lgtmoose-run:abc-123 -->")).toBe(true);
    expect(withCommentsInBody(review).body.endsWith("<!-- lgtmoose-run:abc-123 -->")).toBe(true);
    expect(() => reviewMarkerComment("--> injected")).toThrow();
  });

  it("always has a body", () => {
    const review = buildReview({
      event: "APPROVE",
      inline: [],
      outsideDiff: [],
      files,
      nitCap: 10,
    });
    expect(review.body).not.toBe("");
  });

  it("offers suggestions only on the new version of a file", () => {
    const review = buildReview({
      event: "COMMENT",
      inline: [finding({ side: "LEFT", line: 9, suggestion: "x" })],
      outsideDiff: [],
      files,
      nitCap: 10,
    });
    expect(review.comments[0]?.side).toBe("LEFT");
    expect(review.comments[0]?.body).not.toContain("suggestion");
  });

  it("moves every inline comment into the body for the retry", () => {
    const review = buildReview({
      event: "COMMENT",
      inline: [finding()],
      outsideDiff: [],
      files,
      nitCap: 0,
    });
    const retry = withCommentsInBody(review);
    expect(retry.comments).toEqual([]);
    expect(retry.inBody).toHaveLength(1);
    expect(retry.body).toContain("`src/total.ts`:9");
  });
});
