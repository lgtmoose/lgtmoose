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

  it("keeps a reason when this run didn't consider the finding", () => {
    expect(
      runBlockers({
        ...empty,
        records: [record("a", { blocker: { reason: "fix_not_named", detail: "protected" } })],
      }),
    ).toEqual([{ fingerprint: "fp-a", blocker: { reason: "fix_not_named", detail: "protected" } }]);
  });

  it("says a held decline by the PR's author first, and keeps saying it", () => {
    const held = { reason: "needs_other_decline" as const, detail: "blocking" };
    expect(
      runBlockers({
        ...empty,
        records: [record("a")],
        targets: new Map([["a", { reason: "still_present", detail: "recheck" }]]),
        authorDeclined: new Map([["a", held]]),
      }),
    ).toEqual([{ fingerprint: "fp-a", blocker: held }]);
    // A later run with nothing new to say about it keeps it.
    expect(
      runBlockers({
        ...empty,
        records: [record("a", { blocker: held })],
        prepared: new Map([["a", { reason: "no_related_change" }]]),
      }),
    ).toEqual([{ fingerprint: "fp-a", blocker: held }]);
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
