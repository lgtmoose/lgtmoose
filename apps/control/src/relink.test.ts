import type { ListedReviewComment } from "@lgtmoose/poster";
import { describe, expect, it } from "vitest";
import { relinkFindings, type CommentLink, type UnlinkedFinding } from "./relink.js";

const BOT = "lgtmoose[bot]";

const unlinked = (overrides: Partial<UnlinkedFinding> = {}): UnlinkedFinding => ({
  id: "f-1",
  tracked: true,
  reviewId: 55,
  path: "src/a.ts",
  side: "RIGHT",
  line: 10,
  ...overrides,
});

const comment = (
  id: number,
  overrides: Partial<ListedReviewComment> = {},
): ListedReviewComment => ({
  id,
  pull_request_review_id: 55,
  path: "src/a.ts",
  side: "RIGHT",
  line: 10,
  original_side: "RIGHT",
  original_line: 10,
  user: { login: BOT, type: "Bot" },
  ...overrides,
});

function relink(
  findings: UnlinkedFinding[],
  comments: ListedReviewComment[] | "fail",
  bot: string | undefined = BOT,
) {
  const links: CommentLink[] = [];
  const tried: string[] = [];
  const reads: string[] = [];
  const run = relinkFindings({
    unlinked: async () => findings,
    comments: async () => {
      reads.push("comments");
      if (comments === "fail") throw new Error("GitHub answered 502");
      return comments;
    },
    bot: async () => bot,
    link: async (linked, looked) => {
      links.push(...linked);
      tried.push(...looked);
      return linked.length;
    },
  });
  return { run, links, tried, reads };
}

describe("relinkFindings", () => {
  it("links each finding to our comment of its run's review at its place", async () => {
    const r = relink(
      [unlinked(), unlinked({ id: "f-2", side: "LEFT", line: 4, path: "src/b.ts" })],
      [
        comment(900),
        // Moved by a push since: the original side and line are the posted ones.
        comment(901, {
          path: "src/b.ts",
          side: null,
          line: null,
          original_side: "LEFT",
          original_line: 4,
        }),
      ],
    );
    expect(await r.run).toBe(2);
    expect(r.links).toEqual([
      { findingId: "f-1", commentId: 900 },
      { findingId: "f-2", commentId: 901 },
    ]);
  });

  it("never takes another bot's, a person's or another review's comment", async () => {
    const r = relink(
      [unlinked()],
      [
        comment(800, { user: { login: "other[bot]", type: "Bot" } }),
        comment(801, { user: { login: "dev", type: "User" } }),
        comment(802, { pull_request_review_id: 54 }),
        comment(803, { original_line: 11 }),
        comment(804, { path: "src/c.ts" }),
      ],
    );
    expect(await r.run).toBe(0);
    expect(r.links).toEqual([]);
  });

  it("without the App's login, takes a bot's comment of the review, never a person's", async () => {
    const person = relink(
      [unlinked()],
      [comment(801, { user: { login: "dev", type: "User" } })],
      undefined,
    );
    expect(await person.run).toBe(0);
    const bot = relink([unlinked()], [comment(900)], undefined);
    expect(await bot.run).toBe(1);
  });

  it("leaves a place two findings or two comments share", async () => {
    // One of them went in the review's body: which comment is whose can't be told.
    const findings = relink([unlinked(), unlinked({ id: "f-2", tracked: false })], [comment(900)]);
    expect(await findings.run).toBe(0);
    const comments = relink([unlinked()], [comment(900), comment(901)]);
    expect(await comments.run).toBe(0);
  });

  it("links no closed finding, and reads nothing without an open one", async () => {
    const r = relink([unlinked({ tracked: false })], [comment(900)]);
    expect(await r.run).toBe(0);
    expect(r.reads).toEqual([]);
  });

  it("stores nothing when the comments can't be read", async () => {
    const r = relink([unlinked()], "fail");
    await expect(r.run).rejects.toThrow("502");
    expect(r.links).toEqual([]);
    expect(r.tried).toEqual([]);
  });

  // NIC-1821
  it("hands over the open findings it tried, with or without a comment, once the list is read", async () => {
    const r = relink(
      [
        unlinked(),
        unlinked({ id: "in-body", line: 40 }),
        unlinked({ id: "closed", line: 50, tracked: false }),
      ],
      [comment(900)],
    );
    expect(await r.run).toBe(1);
    expect(r.tried).toEqual(["f-1", "in-body"]);
    const none = relink([unlinked({ id: "in-body" })], []);
    expect(await none.run).toBe(0);
    expect(none.tried).toEqual(["in-body"]);
  });
});
