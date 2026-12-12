/**
 * Shared review-unit accounting formula (NIC-1555).
 *
 * Normalizes every LGTMoose run to deterministic, non-negative review units so billing/allowances
 * and provider analytics stay consistent across full reviews, small incremental pushes,
 * lightweight commands (`@lgtmoose`, `explain`, reply judgements), and zero-work / skipped runs.
 */

/** Decimal precision stored and returned for review units (matches `provider_usage.review_units`). */
export const REVIEW_UNIT_PRECISION = 4;
const UNIT_SCALE = 10 ** REVIEW_UNIT_PRECISION;

/**
 * Fixed base units for an executed full or incremental code-review run.
 * Applied at most once per run (never multiplied by batch count).
 */
export const REVIEW_BASE_UNITS = 0.1;

/**
 * Reference `linesRead` for an ordinary code-review run whose total equals `1.0000` units:
 * `0.1000 + 500 * 0.0018 = 1.0000`.
 */
export const REVIEW_REFERENCE_LINES = 500;

/**
 * Per-line review units added proportionally to `linesRead`:
 * `(1 - REVIEW_BASE_UNITS) / REVIEW_REFERENCE_LINES = 0.0018` units/line.
 * Small fix-up incremental pushes (e.g. 20 lines) therefore cost `0.1360` units.
 */
export const REVIEW_LINE_UNITS = (1 - REVIEW_BASE_UNITS) / REVIEW_REFERENCE_LINES;

/** Fixed unit costs for lightweight (non-code-review) model runs, all strictly below `1.0`. */
export const LIGHTWEIGHT_REVIEW_UNITS = {
  /** `@lgtmoose` commands (`verify-plan`, standalone recheck/checks/tickets). */
  command: 0.1,
  /** `@lgtmoose explain` answers (`explainer`). */
  explain: 0.1,
  /** Reply judgements (`replyJudge`). */
  reply_judgement: 0.05,
} as const;

export const ZERO_WORK_OUTCOMES = [
  "skipped",
  "paused",
  "waiting_for_trigger",
  "waiting_for_checks",
  "deduped",
  "empty_diff",
] as const;

export type ZeroWorkOutcome = (typeof ZERO_WORK_OUTCOMES)[number];
export type LightweightRunKind = keyof typeof LIGHTWEIGHT_REVIEW_UNITS;
export type CodeReviewRunKind = "full" | "incremental";

export type ReviewUnitInput =
  | {
      kind: CodeReviewRunKind;
      /** Diff lines actually read across executed review batches (`>= 0`). `0` yields `0` units. */
      linesRead: number;
      outcome?: "executed" | ZeroWorkOutcome;
    }
  | {
      kind: LightweightRunKind;
      outcome?: "executed" | ZeroWorkOutcome;
    }
  | {
      kind: ZeroWorkOutcome;
    };

function isZeroWorkKind(kind: string): kind is ZeroWorkOutcome {
  return (ZERO_WORK_OUTCOMES as readonly string[]).includes(kind);
}

/** Rounds a non-negative finite number to `REVIEW_UNIT_PRECISION` decimal places. */
export function roundReviewUnits(units: number): number {
  if (!Number.isFinite(units) || units < 0) {
    throw new RangeError(`Review units must be a finite non-negative number, got ${units}.`);
  }
  const rounded = Math.round(units * UNIT_SCALE) / UNIT_SCALE;
  return rounded === 0 ? 0 : rounded;
}

/**
 * Computes deterministic review units for a single run (or lightweight task).
 *
 * - Non-executed / zero-work outcomes (`skipped`, `paused`, `waiting_for_trigger`,
 *   `waiting_for_checks`, `deduped`, `empty_diff`, or `linesRead === 0` for code reviews): `0`.
 * - Full / incremental code reviews: `REVIEW_BASE_UNITS + linesRead * REVIEW_LINE_UNITS`.
 * - Lightweight tasks (`command`, `explain`, `reply_judgement`): fixed fractional cost `< 1`.
 */
export function computeReviewUnits(input: ReviewUnitInput): number {
  if (isZeroWorkKind(input.kind)) return 0;
  if ("outcome" in input && input.outcome !== undefined && input.outcome !== "executed") {
    return 0;
  }
  if (input.kind === "full" || input.kind === "incremental") {
    if (!Number.isFinite(input.linesRead) || input.linesRead < 0) {
      throw new RangeError(
        `linesRead must be a finite non-negative number, got ${input.linesRead}.`,
      );
    }
    if (input.linesRead === 0) return 0;
    return roundReviewUnits(REVIEW_BASE_UNITS + input.linesRead * REVIEW_LINE_UNITS);
  }
  return LIGHTWEIGHT_REVIEW_UNITS[input.kind];
}

/**
 * Splits `totalUnits` deterministically across `weights` using largest-remainder integer tick
 * allocation so multi-batch runs preserve exact totals (`sum(result) === roundReviewUnits(totalUnits)`)
 * without ever double-counting fixed run overhead or introducing floating-point drift.
 */
export function allocateReviewUnits(totalUnits: number, weights: readonly number[]): number[] {
  const roundedTotal = roundReviewUnits(totalUnits);
  const totalTicks = Math.round(roundedTotal * UNIT_SCALE);
  if (weights.length === 0) return [];
  if (totalTicks === 0) return weights.map(() => 0);

  const sanitized = weights.map((weight) => {
    if (!Number.isFinite(weight) || weight < 0) {
      throw new RangeError(
        `Allocation weight must be a finite non-negative number, got ${weight}.`,
      );
    }
    return weight;
  });
  const totalWeight = sanitized.reduce((sum, weight) => sum + weight, 0);
  const effective = totalWeight > 0 ? sanitized : sanitized.map(() => 1);
  const denom = totalWeight > 0 ? totalWeight : effective.length;

  const exact = effective.map((weight) => (totalTicks * weight) / denom);
  const floors = exact.map((value) => Math.floor(value));
  let remainder = totalTicks - floors.reduce((sum, ticks) => sum + ticks, 0);

  if (remainder > 0) {
    const order = exact
      .map((value, index) => ({ index, frac: value - (floors[index] ?? 0) }))
      .sort((a, b) => b.frac - a.frac || a.index - b.index);
    for (let i = 0; i < remainder; i += 1) {
      const slot = order[i];
      if (slot !== undefined) floors[slot.index] = (floors[slot.index] ?? 0) + 1;
    }
  }

  return floors.map((ticks) => (ticks === 0 ? 0 : ticks / UNIT_SCALE));
}
