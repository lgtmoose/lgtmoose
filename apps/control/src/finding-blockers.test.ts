import { describe, expect, it } from "vitest";
import { runBlockers, withRecheckReasons } from "./finding-blockers.js";

/**
 * NIC-1202: what the post step records as each open finding's reason it can't close yet, from
 * what this run saw: a held decline first, then the recheck's verdict, then why prepare didn't
 * take it.
 */
const HEAD = "c".repeat(40);

describe("runBlockers", () => {
  const record = (id: string, over: Record<string, unknown> = {}) => ({
    id,
    fingerprint: `fp-${id}`,
    ...over,
  });
  const none = new Map();
  const empty = {
    targets: none,
    prepared: none,
    authorDeclined: none,
    heldDeclines: none,
    reraised: new Set<string>(),
    posted: [],
    // When this run read the findings, and its head.
    readAt: "2026-11-28T12:00:00.000Z",
    headSha: HEAD,
    threadsRead: true,
  };

  it("takes the recheck's verdict for a target, and prepare's reason for the rest", () => {
    expect(
      runBlockers({
        ...empty,
        records: [record("a"), record("b"), record("c")],
        targets: new Map([["a", { reason: "fix_not_named", detail: "claim" }]]),
        prepared: new Map([["b", { reason: "recheck_limit" }]]),
      }),
    ).toEqual([
      { fingerprint: "fp-a", blocker: { reason: "fix_not_named", detail: "claim" } },
      { fingerprint: "fp-b", blocker: { reason: "recheck_limit" } },
      // Considered by nothing this run: nothing related changed since the last review.
      { fingerprint: "fp-c", blocker: { reason: "no_related_change" } },
    ]);
  });

  it("carries a reason when this run didn't consider the finding, without making it its own", () => {
    expect(
      runBlockers({
        ...empty,
        records: [record("a", { blocker: { reason: "fix_not_named", detail: "protected" } })],
      }),
    ).toEqual([
      // Shown, but kept with the run that said it: not re-stamped as this run's.
      {
        fingerprint: "fp-a",
        blocker: { reason: "fix_not_named", detail: "protected" },
        carried: true,
      },
    ]);
  });

  // Marked fixed after this run read the findings: no reason, as the dashboard waits too.
  it("gives no reason for one marked fixed after the run read the findings", () => {
    expect(
      runBlockers({
        ...empty,
        records: [
          record("a", { fixClaimedAt: "2026-11-28T12:00:01.000Z" }),
          // In the same millisecond: it may have come after, so it counts as newer.
          record("b", { fixClaimedAt: "2026-11-28T12:00:00.000Z" }),
          record("c", { fixClaimedAt: "2026-11-28T11:59:59.999Z" }),
        ],
        prepared: new Map([
          ["a", { reason: "no_related_change" }],
          ["b", { reason: "no_related_change" }],
          ["c", { reason: "no_related_change" }],
        ]),
      }),
    ).toEqual([{ fingerprint: "fp-c", blocker: { reason: "no_related_change" } }]);
  });

  it("says a held decline by the PR's author first, only while the hold still applies", () => {
    const held = { reason: "needs_other_decline" as const, detail: "blocking" };
    // A thread the author resolved: seen again by every run while it stays resolved.
    expect(
      runBlockers({
        ...empty,
        records: [record("a")],
        authorDeclined: new Map([["a", held]]),
      }),
    ).toEqual([{ fingerprint: "fp-a", blocker: held }]);
    // A reply that declined it: said once, so saved with no run's head, to stand.
    expect(
      runBlockers({
        ...empty,
        records: [record("a")],
        heldDeclines: new Map([["a", held]]),
      }),
    ).toEqual([{ fingerprint: "fp-a", blocker: held, headless: true }]);
    // One said once (a held `ignore` or reply: no run's head) stands run after run, shown but
    // not saved again, over a run with nothing newer to say...
    for (let run = 0; run < 3; run += 1) {
      expect(
        runBlockers({
          ...empty,
          records: [record("a", { blocker: held, blockerAt: "2026-11-28T09:00:00.000Z" })],
          prepared: new Map([["a", { reason: "no_related_change" }]]),
        }),
      ).toEqual([{ fingerprint: "fp-a", blocker: held, carried: true }]);
    }
    // ...but not over the promise of the next check.
    expect(
      runBlockers({
        ...empty,
        records: [record("a", { blocker: held })],
        prepared: new Map([["a", { reason: "recheck_limit" }]]),
      }),
    ).toEqual([{ fingerprint: "fp-a", blocker: { reason: "recheck_limit" } }]);
    // One a run derived from a thread holds only while a run sees it again: unresolved since,
    // what's underneath shows.
    expect(
      runBlockers({
        ...empty,
        records: [record("a", { blocker: held, blockerSha: "c".repeat(40) })],
        prepared: new Map([["a", { reason: "recheck_limit" }]]),
      }),
    ).toEqual([{ fingerprint: "fp-a", blocker: { reason: "recheck_limit" } }]);
    expect(
      runBlockers({
        ...empty,
        records: [record("a", { blocker: held, blockerSha: "c".repeat(40) })],
      }),
    ).toEqual([{ fingerprint: "fp-a", blocker: { reason: "no_related_change" } }]);
    // A recheck's verdict, or a fix claim since, is newer.
    expect(
      runBlockers({
        ...empty,
        records: [record("a", { blocker: held })],
        targets: new Map([["a", { reason: "still_present", detail: "recheck" }]]),
      }),
    ).toEqual([{ fingerprint: "fp-a", blocker: { reason: "still_present", detail: "recheck" } }]);
    expect(
      runBlockers({
        ...empty,
        // The claim came after the hold, and before this run read the findings.
        records: [
          record("a", {
            blocker: held,
            blockerAt: "2026-11-28T09:00:00.000Z",
            fixClaimedAt: "2026-11-28T10:00:00.000Z",
          }),
        ],
        prepared: new Map([["a", { reason: "no_related_change" }]]),
      }),
    ).toEqual([{ fingerprint: "fp-a", blocker: { reason: "no_related_change" } }]);
    // A hold written after a claim this run doesn't take (checked at this head) stands...
    const afterClaim = {
      blocker: held,
      blockerAt: "2026-11-28T11:00:00.000Z",
      fixClaimedAt: "2026-11-28T10:00:00.000Z",
    };
    expect(
      runBlockers({
        ...empty,
        records: [record("a", { ...afterClaim, fixClaimCheckedSha: HEAD })],
      }),
    ).toEqual([{ fingerprint: "fp-a", blocker: held, carried: true }]);
    // ...but after a push, the claim waits for a recheck again, as `heldDecline` reads it.
    expect(
      runBlockers({
        ...empty,
        records: [record("a", { ...afterClaim, fixClaimCheckedSha: "b".repeat(40) })],
      }),
    ).toEqual([{ fingerprint: "fp-a", blocker: { reason: "no_related_change" } }]);
  });

  // NIC-2273: the resolve is a claim that it's fixed, so what the recheck said is the reason.
  it("says the recheck's reason, not the author's resolved thread, once there is one", () => {
    const held = { reason: "needs_other_decline" as const, detail: "blocking" };
    const seen = { ...empty, authorDeclined: new Map([["a", held]]) };
    const recheck = { reason: "fix_not_named" as const, detail: "claim" };
    const only = (blocker: unknown) => [{ fingerprint: "fp-a", blocker }];
    expect(
      runBlockers({ ...seen, records: [record("a")], targets: new Map([["a", recheck]]) }),
    ).toEqual(only(recheck));
    // Stored as the author's decline by a run before this: the next reason replaces it.
    const before = record("a", { blocker: held, blockerSha: "b".repeat(40) });
    const prepared = new Map([["a", { reason: "no_related_change" as const }]]);
    expect(runBlockers({ ...seen, records: [before], prepared })).toEqual(only(prepared.get("a")));
    expect(runBlockers({ ...seen, records: [before] })).toEqual(only(held));
    // Claimed: it isn't called declined, even with no reason stored.
    const claimed = record("a", { fixClaimedAt: "2026-11-28T10:00:00.000Z" });
    expect(runBlockers({ ...seen, records: [claimed] })).toEqual(
      only({ reason: "no_related_change" }),
    );
    // A later run with nothing to say keeps the recheck's.
    expect(runBlockers({ ...seen, records: [record("a", { blocker: recheck })] })).toEqual([
      { fingerprint: "fp-a", blocker: recheck, carried: true },
    ]);
  });

  // A thread hold this run couldn't look for (the threads couldn't be read) still applies, as far
  // as it can tell.
  it("carries a thread hold when the threads couldn't be read", () => {
    const held = { reason: "needs_other_decline" as const, detail: "blocking" };
    const thread = record("a", { blocker: held, blockerSha: "b".repeat(40) });
    expect(runBlockers({ ...empty, records: [thread], threadsRead: false })).toEqual([
      { fingerprint: "fp-a", blocker: held, carried: true },
    ]);
    expect(runBlockers({ ...empty, records: [thread] })).toEqual([
      { fingerprint: "fp-a", blocker: { reason: "no_related_change" } },
    ]);
  });

  // Round 3: a claim since the stored reason was said makes it stale, as the dashboard reads it.
  it("carries no reason older than a claim made since", () => {
    const stored = { reason: "fix_not_named" as const, detail: "claim" };
    expect(
      runBlockers({
        ...empty,
        records: [
          record("a", {
            blocker: stored,
            blockerAt: "2026-11-28T09:00:00.000Z",
            fixClaimedAt: "2026-11-28T09:00:00.000Z",
          }),
          record("b", {
            blocker: stored,
            blockerAt: "2026-11-28T09:00:00.000Z",
            fixClaimedAt: "2026-11-28T08:59:59.999Z",
          }),
        ],
      }),
    ).toEqual([{ fingerprint: "fp-b", blocker: stored, carried: true }]);
  });

  it("says this review raised one again, and that a new one is new", () => {
    expect(
      runBlockers({
        ...empty,
        records: [record("a"), record("b")],
        prepared: new Map([["a", { reason: "no_related_change" }]]),
        reraised: new Set(["fp-a"]),
        // fp-b was outdated and is raised again at its new place; fp-new is new.
        posted: [{ fingerprint: "fp-b" }, { fingerprint: "fp-new" }],
      }),
    ).toEqual([
      { fingerprint: "fp-a", blocker: { reason: "still_present", detail: "reraised" } },
      { fingerprint: "fp-b", blocker: { reason: "still_present", detail: "reraised" } },
      { fingerprint: "fp-new", blocker: { reason: "new" } },
    ]);
  });
});

// NIC-2353
describe("withRecheckReasons", () => {
  it("drops the stored words of a finding posted again or reopened, but not this run's on a reopened one", () => {
    const old = { sha: "a".repeat(40), text: "Old." };
    const now = { sha: "b".repeat(40), text: "Now." };
    const ids = ["kept", "posted", "reopened", "checked"];
    const got = withRecheckReasons(
      ids.map((id) => ({ fingerprint: `fp-${id}`, blocker: { reason: "still_present" } })),
      {
        records: ids.map((id) => ({ id, fingerprint: `fp-${id}`, recheckReason: old })),
        said: new Map([
          ["posted", now],
          ["checked", now],
        ]),
        reopened: ["reopened", "checked"],
        posted: [{ fingerprint: "fp-posted" }],
      },
    );
    expect(got.map((entry) => entry.recheck)).toEqual([old, null, null, now]);
  });
});
