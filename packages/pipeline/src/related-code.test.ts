import type { FileDiff, Repo } from "@lgtmoose/git";
import { describe, expect, it } from "vitest";
import { relatedCodeByBatch } from "./related-code.js";

describe("relatedCodeByBatch", () => {
  it("logs one line and finds no related code when finding it throws (NIC-1682)", async () => {
    const file = {
      path: "a.ts",
      status: "modified",
      newBlob: "b1",
      hunks: [],
    } as unknown as FileDiff;
    const repo = {
      readBlobs: () => Promise.reject(new Error("cat-file died")),
    } as unknown as Repo;
    const lines: string[] = [];
    const related = await relatedCodeByBatch(
      repo,
      {
        kind: "incremental",
        config: { review: { related_code: true } } as never,
        plan: {
          batches: [{ index: 0, changedLines: 1, files: [{ file, depth: "full" }] }],
        } as never,
        done: new Set(),
      },
      (line) => lines.push(line),
    );
    expect(related.size).toBe(0);
    expect(lines).toEqual(["Related code skipped: cat-file died"]);
  });
});
