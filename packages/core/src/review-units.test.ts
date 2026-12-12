import { describe, expect, it } from "vitest";
import {
  LIGHTWEIGHT_REVIEW_UNITS,
  REVIEW_BASE_UNITS,
  REVIEW_LINE_UNITS,
  REVIEW_REFERENCE_LINES,
  ZERO_WORK_OUTCOMES,
  allocateReviewUnits,
  computeReviewUnits,
  roundReviewUnits,
} from "./review-units.js";

describe("computeReviewUnits (NIC-1555)", () => {
  it("baseline ordinary review equals 1.0 unit and small incremental pushes are a small fraction", () => {
    expect(REVIEW_BASE_UNITS).toBe(0.1);
    expect(REVIEW_REFERENCE_LINES).toBe(500);
    expect(REVIEW_LINE_UNITS).toBeCloseTo(0.0018, 8);

    expect(computeReviewUnits({ kind: "full", linesRead: 500 })).toBe(1);
    expect(computeReviewUnits({ kind: "incremental", linesRead: 500 })).toBe(1);

    const smallPush = computeReviewUnits({ kind: "incremental", linesRead: 20 });
    expect(smallPush).toBe(0.136);
    expect(smallPush).toBeGreaterThan(0);
    expect(smallPush).toBeLessThan(0.25);

    const largeReview = computeReviewUnits({ kind: "full", linesRead: 2000 });
    expect(largeReview).toBe(3.7);
  });

  it("charges fractional bounded units for lightweight commands, explain, and reply judgements", () => {
    expect(computeReviewUnits({ kind: "command" })).toBe(LIGHTWEIGHT_REVIEW_UNITS.command);
    expect(computeReviewUnits({ kind: "explain" })).toBe(LIGHTWEIGHT_REVIEW_UNITS.explain);
    expect(computeReviewUnits({ kind: "reply_judgement" })).toBe(
      LIGHTWEIGHT_REVIEW_UNITS.reply_judgement,
    );
    for (const value of Object.values(LIGHTWEIGHT_REVIEW_UNITS)) {
      expect(value).toBeGreaterThan(0);
      expect(value).toBeLessThan(1);
    }
  });

  it("returns exact 0 for every non-executed or zero-work outcome", () => {
    for (const kind of ZERO_WORK_OUTCOMES) {
      expect(computeReviewUnits({ kind })).toBe(0);
      expect(computeReviewUnits({ kind: "full", linesRead: 500, outcome: kind })).toBe(0);
      expect(computeReviewUnits({ kind: "explain", outcome: kind })).toBe(0);
    }
    expect(computeReviewUnits({ kind: "full", linesRead: 0 })).toBe(0);
    expect(computeReviewUnits({ kind: "incremental", linesRead: 0 })).toBe(0);
  });

  it("rejects negative or non-finite inputs", () => {
    expect(() => computeReviewUnits({ kind: "full", linesRead: -1 })).toThrow(RangeError);
    expect(() => computeReviewUnits({ kind: "full", linesRead: Number.NaN })).toThrow(RangeError);
    expect(() => computeReviewUnits({ kind: "full", linesRead: Number.POSITIVE_INFINITY })).toThrow(
      RangeError,
    );
    expect(() => roundReviewUnits(-0.01)).toThrow(RangeError);
  });
});

describe("allocateReviewUnits", () => {
  it("distributes review units across batches without double-counting base cost or drifting", () => {
    const total = computeReviewUnits({ kind: "full", linesRead: 500 });
    const split = allocateReviewUnits(total, [200, 300]);
    expect(split).toEqual([0.4, 0.6]);
    expect(roundReviewUnits(split.reduce((a, b) => a + b, 0))).toBe(total);

    const odd = allocateReviewUnits(0.136, [1, 1, 1]);
    expect(odd).toEqual([0.0454, 0.0453, 0.0453]);
    expect(roundReviewUnits(odd.reduce((a, b) => a + b, 0))).toBe(0.136);

    expect(allocateReviewUnits(1, [0, 300])).toEqual([0, 1]);
    expect(allocateReviewUnits(0, [200, 300])).toEqual([0, 0]);
    expect(allocateReviewUnits(1, [])).toEqual([]);
  });

  it("rejects negative or non-finite weights", () => {
    expect(() => allocateReviewUnits(1, [-1, 2])).toThrow(RangeError);
    expect(() => allocateReviewUnits(1, [Number.NaN])).toThrow(RangeError);
  });
});
