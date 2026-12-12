import { describe, expect, it } from "vitest";
import { fullReviewRequired, isLargePr } from "./full-before-approval.js";

describe("isLargePr", () => {
  it("counts a PR at or over the limit as large, never one GitHub gave no count for", () => {
    expect(isLargePr(400, 400)).toBe(true);
    expect(isLargePr(399, 400)).toBe(false);
    expect(isLargePr(undefined, 400)).toBe(false);
    expect(isLargePr(10_000, 0)).toBe(false);
  });
});

describe("fullReviewRequired (NIC-1643)", () => {
  const large = { changedLines: 500, largeLines: 400 };

  it("holds approval on a large PR's head no full review has read", () => {
    expect(fullReviewRequired({ ...large, fullRun: false, readBefore: false })).toBe(true);
  });

  it("never holds a full run, a head a full review read, or a small PR", () => {
    expect(fullReviewRequired({ ...large, fullRun: true, readBefore: undefined })).toBe(false);
    expect(fullReviewRequired({ ...large, fullRun: false, readBefore: true })).toBe(false);
    expect(
      fullReviewRequired({ changedLines: 50, largeLines: 400, fullRun: false, readBefore: false }),
    ).toBe(false);
    expect(
      fullReviewRequired({ changedLines: 500, largeLines: 0, fullRun: false, readBefore: false }),
    ).toBe(false);
  });

  it("leaves the decision as it was when it can't tell", () => {
    expect(fullReviewRequired({ ...large, fullRun: false, readBefore: undefined })).toBe(false);
    expect(
      fullReviewRequired({
        changedLines: undefined,
        largeLines: 400,
        fullRun: false,
        readBefore: false,
      }),
    ).toBe(false);
  });
});
