import type { FindingBlocker } from "@lgtmoose/core";
import type { FindingRecord } from "./ports.js";

/**
 * Why each of a PR's open findings can't close yet (NIC-1202), as the post step records it from
 * what its run saw, by fingerprint (a new finding has no ID yet). Pure. In order, the first that
 * applies:
 *
 * 1. the PR's author declined it (a reply, or resolving its thread) and that didn't count;
 * 2. this run's review raised it again, or posted it again at a new place (an outdated one back);
 * 3. the recheck's verdict on it (`recheckBlockers`);
 * 4. a held decline an earlier run recorded, unless someone has said it's fixed since;
 * 5. why prepare didn't take it (`RunManifest.blockers`);
 * 6. what it had: this run didn't consider it (nothing new since the last review);
 * 7. nothing related changed.
 *
 * A finding this review posted that the PR didn't have open is `new`.
 */
export function runBlockers(input: {
  /** The PR's open and outdated findings as this run read them. */
  records: readonly Pick<FindingRecord, "id" | "fingerprint" | "blocker" | "fixClaimedAt">[];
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
}): { fingerprint: string; blocker: FindingBlocker }[] {
  const postedPrints = new Set(input.posted.map((entry) => entry.fingerprint));
  const reraised: FindingBlocker = { reason: "still_present", detail: "reraised" };
  const earlier = input.records.map((record) => {
    const stored = record.blocker;
    const heldBefore =
      stored?.reason === "needs_other_decline" && record.fixClaimedAt === undefined
        ? stored
        : undefined;
    const again = input.reraised.has(record.fingerprint) || postedPrints.has(record.fingerprint);
    const blocker = input.authorDeclined.get(record.id) ??
      (again ? reraised : undefined) ??
      input.targets.get(record.id) ??
      heldBefore ??
      input.prepared.get(record.id) ??
      stored ?? { reason: "no_related_change" };
    return { fingerprint: record.fingerprint, blocker };
  });
  const known = new Set(input.records.map((record) => record.fingerprint));
  const fresh = [...postedPrints]
    .filter((fingerprint) => !known.has(fingerprint))
    .map((fingerprint) => ({ fingerprint, blocker: { reason: "new" } satisfies FindingBlocker }));
  return [...earlier, ...fresh];
}
