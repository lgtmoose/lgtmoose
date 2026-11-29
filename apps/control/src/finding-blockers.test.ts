import { describe, expect, it } from "vitest";
import { runBlockers } from "./finding-blockers.js";

/**
 * NIC-1202: what the post step records as each open finding's reason it can't close yet, from
 * what this run saw: a held decline first, then the recheck's verdict, then why prepare didn't
 * take it.
 */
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
    reraised: new Set<string>(),
    posted: [],
    // When this run read the findings.
    readAt: "2026-11-28T12:00:00.000Z",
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
    expect(
      runBlockers({
        ...empty,
        records: [record("a")],
        targets: new Map([["a", { reason: "still_present", detail: "recheck" }]]),
        authorDeclined: new Map([["a", held]]),
      }),
    ).toEqual([{ fingerprint: "fp-a", blocker: held }]);
    // The next run keeps one a held `ignore` wrote between runs (no run's head on it)...
    expect(
      runBlockers({
        ...empty,
        records: [record("a", { blocker: held })],
        prepared: new Map([["a", { reason: "recheck_limit" }]]),
      }),
    ).toEqual([{ fingerprint: "fp-a", blocker: held }]);
    // ...but not one a run derived: unless this run sees the hold again (the thread was
    // unresolved since, say), what's underneath shows.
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
        // The claim came before this run read the findings.
        records: [record("a", { blocker: held, fixClaimedAt: "2026-11-28T10:00:00.000Z" })],
        prepared: new Map([["a", { reason: "no_related_change" }]]),
      }),
    ).toEqual([{ fingerprint: "fp-a", blocker: { reason: "no_related_change" } }]);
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
