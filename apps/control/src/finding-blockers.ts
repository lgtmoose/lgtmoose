import type { FindingBlocker, RecheckReason } from "@lgtmoose/core";
import type { FindingRecord } from "./ports.js";

/** One open finding's reason, by fingerprint (a new finding has no ID yet). */
export interface RunBlocker {
  fingerprint: string;
  blocker: FindingBlocker;
  /**
   * A reason an earlier run (or a held `ignore`) recorded, which this run had nothing newer to
   * say over: shown, but not saved again, so it keeps the head and time it was said at.
   */
  carried?: true;
  /**
   * A person's decline that didn't count, said once (a reply): saved with no run's head, so later
   * runs carry it until something newer applies. A thread's hold is seen again by every run while
   * the thread stays resolved, so it's saved with this run's head and holds only while it does.
   */
  headless?: true;
  /**
   * What the last recheck of it said (NIC-2353, `withRecheckReasons`), for the summary. Null when
   * there's none any more. Left out: there was none.
   */
  recheck?: RecheckReason | null;
}

/**
 * `blockers` with what the last recheck of each finding said (NIC-2353): this run's, else the
 * stored one, which names the head it was about. One this review posted again, or whose line came
 * back, has only what was said since: nothing, or this run's for the latter. Pure.
 */
export function withRecheckReasons(
  blockers: readonly RunBlocker[],
  input: {
    records: readonly Pick<FindingRecord, "id" | "fingerprint" | "recheckReason">[];
    /** What this run's recheck said, by finding ID (`recheckReasons`). */
    said: ReadonlyMap<string, RecheckReason | null>;
    /** The IDs of findings this run reopens: their line is back. */
    reopened: readonly string[];
    posted: readonly { fingerprint: string }[];
  },
): RunBlocker[] {
  const posted = new Set(input.posted.map((entry) => entry.fingerprint));
  const byPrint = new Map(input.records.map((record) => [record.fingerprint, record]));
  return blockers.map((entry) => {
    const record = byPrint.get(entry.fingerprint);
    if (record === undefined) return entry;
    if (posted.has(entry.fingerprint)) return { ...entry, recheck: null };
    const stored = input.reopened.includes(record.id) ? null : record.recheckReason;
    const said = input.said.get(record.id);
    const recheck = said === undefined ? stored : said;
    return recheck === undefined ? entry : { ...entry, recheck };
  });
}

/**
 * Why each of a PR's open findings can't close yet (NIC-1202), as the post step records it from
 * what its run saw. Pure. In order, the first that applies:
 *
 * 1. the PR's author declined it in a reply, and that didn't count;
 * 2. this run's review raised it again, or posted it again at a new place (an outdated one back);
 * 3. the recheck's verdict on it (`recheckBlockers`);
 * 4. prepare kept it out on the recheck limit: it's checked first next run;
 * 5. a decline said once (a reply or `ignore`, stored with no run's head) that still stands, or
 *    a thread hold when this run couldn't read the threads; not while a fix claim waits for a
 *    recheck (one not checked at this head);
 * 6. why prepare didn't take it (`RunManifest.blockers`);
 * 7. what it had (`carried`): this run had nothing to say about it (no new commits, say);
 * 8. the PR's author resolved its thread, which didn't count, and it has no fix claim (NIC-2273:
 *    a resolve makes one when it can, so what the recheck said comes first);
 * 9. nothing related changed.
 *
 * A stored reason older than a fix claim (the claim at or after it, as the dashboard reads it)
 * no longer applies. A thread hold a run derived, that this run doesn't see again (the thread
 * was unresolved), doesn't either. A finding marked fixed after the run read the findings
 * (`readAt`, to the millisecond, the same one counting as after) gets none: no run has looked at
 * that claim. A finding this review posted that the PR didn't have open is `new`.
 */
export function runBlockers(input: {
  /** The PR's open and outdated findings as this run read them. */
  records: readonly Pick<
    FindingRecord,
    | "id"
    | "fingerprint"
    | "blocker"
    | "blockerSha"
    | "blockerAt"
    | "fixClaimedAt"
    | "fixClaimCheckedSha"
  >[];
  /** The recheck's targets that stay open, by finding ID. */
  targets: ReadonlyMap<string, FindingBlocker>;
  /** Why prepare didn't take the others, by finding ID. */
  prepared: ReadonlyMap<string, FindingBlocker>;
  /** Findings whose thread the PR's author resolved, which this run held, by finding ID. */
  authorDeclined: ReadonlyMap<string, FindingBlocker>;
  /** Findings the PR's author declined in a reply this run held, by finding ID. */
  heldDeclines: ReadonlyMap<string, FindingBlocker>;
  /** The fingerprints of earlier findings this run's review raised again. */
  reraised: ReadonlySet<string>;
  /** What this run's review posted. */
  posted: readonly { fingerprint: string }[];
  /** When the run read the findings: an ISO time. */
  readAt: string;
  /** The run's head: a fix claim checked at it no longer waits for a recheck. */
  headSha: string;
  /**
   * Whether this run read the PR's review threads. When it couldn't, a thread hold an earlier
   * run saw can't be seen again, so it's carried as far as the run can tell.
   */
  threadsRead: boolean;
}): RunBlocker[] {
  const postedPrints = new Set(input.posted.map((entry) => entry.fingerprint));
  const reraised: FindingBlocker = { reason: "still_present", detail: "reraised" };
  const ms = (at: string) => Math.trunc(Date.parse(at));
  const readMs = ms(input.readAt);
  const earlier = input.records.flatMap((record): RunBlocker[] => {
    const claim = record.fixClaimedAt;
    if (claim !== undefined && !(ms(claim) < readMs)) return [];
    // A claim at or after the stored reason was said makes it stale.
    const stale =
      claim !== undefined && (record.blockerAt === undefined || ms(claim) >= ms(record.blockerAt));
    const stored = stale ? undefined : record.blocker;
    const isHold = stored?.reason === "needs_other_decline";
    // A claim still waiting for a recheck (none checked it at this head) is what it shows, as
    // `heldDecline` reads it.
    const claimWaits = claim !== undefined && record.fixClaimCheckedSha !== input.headSha;
    // Said once, by a person, between or in runs (no run's head on it), or a thread hold this run
    // couldn't look for.
    const standing =
      isHold && !claimWaits && (record.blockerSha === undefined || !input.threadsRead)
        ? stored
        : undefined;
    const { fingerprint, id } = record;
    const reply = input.heldDeclines.get(id);
    if (reply !== undefined) return [{ fingerprint, blocker: reply, headless: true }];
    const again = input.reraised.has(fingerprint) || postedPrints.has(fingerprint);
    if (again) return [{ fingerprint, blocker: reraised }];
    const target = input.targets.get(id);
    if (target !== undefined) return [{ fingerprint, blocker: target }];
    const prepared = input.prepared.get(id);
    if (prepared?.reason === "recheck_limit") return [{ fingerprint, blocker: prepared }];
    if (standing !== undefined) return [{ fingerprint, blocker: standing, carried: true }];
    if (prepared !== undefined) return [{ fingerprint, blocker: prepared }];
    // A thread hold nobody sees again no longer applies.
    if (stored !== undefined && !isHold) return [{ fingerprint, blocker: stored, carried: true }];
    // Claimed since its reason, and nothing newer said: it waits for a run to check the claim,
    // as the dashboard shows it.
    if (stale && record.blocker !== undefined) return [];
    const thread = input.authorDeclined.get(id);
    if (thread !== undefined && claim === undefined) return [{ fingerprint, blocker: thread }];
    return [{ fingerprint, blocker: { reason: "no_related_change" } }];
  });
  const known = new Set(input.records.map((record) => record.fingerprint));
  const fresh = [...postedPrints]
    .filter((fingerprint) => !known.has(fingerprint))
    .map((fingerprint) => ({ fingerprint, blocker: { reason: "new" } satisfies FindingBlocker }));
  return [...earlier, ...fresh];
}
