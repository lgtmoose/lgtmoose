import type { FindingBlocker } from "@lgtmoose/core";
import type { FindingRecord } from "./ports.js";

/** One open finding's reason, by fingerprint (a new finding has no ID yet). */
export interface RunBlocker {
  fingerprint: string;
  blocker: FindingBlocker;
  /**
   * A reason an earlier run (or a held `ignore`) recorded, which this run had nothing to say
   * about: shown, but not saved again, so it keeps the head and time it was said at.
   */
  carried?: true;
}

/**
 * Why each of a PR's open findings can't close yet (NIC-1202), as the post step records it from
 * what its run saw. Pure. In order, the first that applies:
 *
 * 1. the PR's author declined it (a reply, or resolving its thread) and that didn't count;
 * 2. this run's review raised it again, or posted it again at a new place (an outdated one back);
 * 3. the recheck's verdict on it (`recheckBlockers`);
 * 4. a held `ignore` recorded since the last run (it has no run's head), unless someone has said
 *    it's fixed since: a hold a run derived applies only while a run sees it again;
 * 5. why prepare didn't take it (`RunManifest.blockers`);
 * 6. what it had (`carried`): this run didn't consider it (nothing new since the last review);
 * 7. nothing related changed.
 *
 * A finding marked fixed after the run read the findings (`readAt`, to the millisecond, the same
 * one counting as after) gets none: no run has looked at that claim, and the dashboard says it
 * waits for one. A finding this review posted that the PR didn't have open is `new`.
 */
export function runBlockers(input: {
  /** The PR's open and outdated findings as this run read them. */
  records: readonly Pick<
    FindingRecord,
    "id" | "fingerprint" | "blocker" | "blockerSha" | "fixClaimedAt"
  >[];
  /** The recheck's targets that stay open, by finding ID. */
  targets: ReadonlyMap<string, FindingBlocker>;
  /** Why prepare didn't take the others, by finding ID. */
  prepared: ReadonlyMap<string, FindingBlocker>;
  /** Findings whose decline by the PR's author this run held, by finding ID. */
  authorDeclined: ReadonlyMap<string, FindingBlocker>;
  /** The fingerprints of earlier findings this run's review raised again. */
  reraised: ReadonlySet<string>;
  /** What this run's review posted. */
  posted: readonly { fingerprint: string }[];
  /** When the run read the findings: an ISO time. */
  readAt: string;
}): RunBlocker[] {
  const postedPrints = new Set(input.posted.map((entry) => entry.fingerprint));
  const reraised: FindingBlocker = { reason: "still_present", detail: "reraised" };
  const readMs = Math.trunc(Date.parse(input.readAt));
  const claimedSince = (at: string | undefined) => at !== undefined && !(Date.parse(at) < readMs);
  const earlier = input.records.flatMap((record): RunBlocker[] => {
    if (claimedSince(record.fixClaimedAt)) return [];
    const stored = record.blocker;
    const heldDecline = stored?.reason === "needs_other_decline";
    // Written by a held `ignore` between runs: no run's head on it yet.
    const heldBetween =
      heldDecline && record.blockerSha === undefined && record.fixClaimedAt === undefined
        ? stored
        : undefined;
    const again = input.reraised.has(record.fingerprint) || postedPrints.has(record.fingerprint);
    const fresh =
      input.authorDeclined.get(record.id) ??
      (again ? reraised : undefined) ??
      input.targets.get(record.id) ??
      heldBetween ??
      input.prepared.get(record.id);
    const { fingerprint } = record;
    if (fresh !== undefined) return [{ fingerprint, blocker: fresh }];
    // A hold a run derived, and nobody saw again: it no longer applies.
    if (stored !== undefined && !heldDecline)
      return [{ fingerprint, blocker: stored, carried: true }];
    return [{ fingerprint, blocker: { reason: "no_related_change" } }];
  });
  const known = new Set(input.records.map((record) => record.fingerprint));
  const fresh = [...postedPrints]
    .filter((fingerprint) => !known.has(fingerprint))
    .map((fingerprint) => ({ fingerprint, blocker: { reason: "new" } satisfies FindingBlocker }));
  return [...earlier, ...fresh];
}
