import { describe, expect, it } from "vitest";
import type { ReviewAt } from "./ports.js";
import { skippedUnread } from "./unread-files.js";

const file = (path: string, newBlob = `${path}-head`) => ({
  path,
  oldBlob: `${path}-base`,
  newBlob,
});
const planned = (...paths: string[]) => paths.map((path) => ({ file: file(path), depth: "full" }));
const recorded = (path: string) => ({
  path,
  blobSha: `${path}-head`,
  baseBlobSha: `${path}-base`,
  depth: "full" as const,
});

interface Review extends Omit<ReviewAt, "runId"> {
  files?: string[];
  skipped?: string[];
  /** On record as read. */
  read?: string[];
  mergeBase?: string;
  /** Its manifest, when it isn't a readable one. */
  manifest?: string;
}

/** What the run finds, with `reviews` of its commit, newest first. */
function find(reviews: Review[], plan: { files: string[]; done?: string[]; reviewed?: string[] }) {
  const ids = reviews.map((_, i) => `00000000-0000-4000-8000-00000000000${i}`);
  const at = (text: string) => reviews[ids.findIndex((id) => text.includes(id))] as Review;
  const deps = {
    runs: {
      reviewsAt: async () => reviews.map((review, i) => ({ ...review, runId: ids[i] })),
      filesOf: async (id: string) => (at(id).read ?? []).map(recorded),
    },
    store: {
      getText: async (key: string) => {
        const { files = [], skipped = [], mergeBase = "m", manifest } = at(key);
        return (
          manifest ??
          JSON.stringify({
            version: 1,
            review: { plan: { files: planned(...files), skipped: planned(...skipped) }, mergeBase },
          })
        );
      },
    },
    log: () => undefined,
  };
  return skippedUnread(
    deps as unknown as Parameters<typeof skippedUnread>[0],
    { runId: "run", pullRequestId: "pr" },
    {
      pr: { headSha: "h" },
      plan: { files: planned(...plan.files) },
      done: (plan.done ?? []).map((path) => ({ path })),
      mergeBase: "m",
    } as unknown as Parameters<typeof skippedUnread>[2],
    (plan.reviewed ?? []).map((path) => ({ ...recorded(path), reviewedAt: "h" })),
  );
}
const NONE = { files: [], settled: false };

describe("skippedUnread (NIC-2604)", () => {
  const skipping: Review = { complete: true, files: ["a"], skipped: ["b"] };

  it("finds a planned file a complete review of the commit skipped and none read", async () => {
    expect(await find([skipping], { files: ["a", "b"] })).toEqual({ ...NONE, files: ["b"] });
    expect(await find([], { files: ["a", "b"] })).toEqual(NONE);
  });

  it("leaves out one that's read: done already, on record, or planned by a complete review", async () => {
    const files = ["a", "b"];
    expect(await find([skipping], { files, done: ["b"] })).toEqual(NONE);
    expect(await find([skipping], { files, reviewed: ["b"] })).toEqual(NONE);
    // On record for an incomplete review only: the PR's newest record may be of another commit.
    expect(await find([{ complete: false, read: ["b"] }, skipping], { files })).toEqual(NONE);
    expect(await find([skipping, { complete: true, files }], { files })).toEqual(NONE);
  });

  it("leaves out a file no review skipped: that one's incomplete as it always was", async () => {
    expect(await find([{ complete: false, read: ["a"] }], { files: ["a", "b"] })).toEqual(NONE);
    expect(await find([skipping], { files: ["a", "c"] })).toEqual(NONE);
  });

  it("lets the complete review stand only after one incomplete for such files alone", async () => {
    const plan = { files: ["a"] };
    const failed: Review = { complete: false, skippedUnread: true, read: [] };
    expect(await find([failed, skipping], plan)).toEqual({ files: [], settled: true });
    expect(await find([{ complete: false }, skipping], plan)).toEqual(NONE);
    expect(await find([failed, { ...skipping, mergeBase: "other" }], plan)).toEqual(NONE);
    expect(await find([failed], plan)).toEqual(NONE);
    // Of two complete reviews, the newer is the one that would stand.
    const other = { ...skipping, mergeBase: "other" };
    expect((await find([failed, skipping, other], plan)).settled).toBe(true);
    expect((await find([failed, other, skipping], plan)).settled).toBe(false);
    expect((await find([failed, skipping], { files: ["a", "b"] })).settled).toBe(false);
  });

  it("finds nothing when a manifest can't be read", async () => {
    const lost = { ...skipping, manifest: "{" };
    const plan = { files: ["a", "b"] };
    expect(await find([lost], plan)).toEqual(NONE);
    // Nor by another's: the lost one may have read the file.
    expect(await find([lost, skipping], plan)).toEqual(NONE);
  });
});
