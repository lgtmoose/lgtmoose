import { describe, expect, it } from "vitest";
import {
  BLOCKER_DETAILS,
  BLOCKER_REASONS,
  blockerLine,
  blockerText,
  isBlockerReason,
  readBlocker,
  type FindingBlocker,
} from "./finding-blocker.js";

/** NIC-1202: why an open finding can't close yet, and who can unblock it, in one place. */
describe("blockerText", () => {
  it("says why and who can unblock it for every reason and every detail", () => {
    const blockers: FindingBlocker[] = BLOCKER_REASONS.flatMap((reason) => [
      { reason },
      ...(BLOCKER_DETAILS[reason] ?? []).map((detail) => ({ reason, detail })),
    ]);
    for (const blocker of blockers) {
      const { why, unblock } = blockerText(blocker);
      expect(why, JSON.stringify(blocker)).toMatch(/^[A-Z].*\.$/);
      expect(unblock, JSON.stringify(blocker)).toMatch(/^[A-Z].*\.$/);
    }
  });

  it("says nothing related changed, and to push a fix to a related file", () => {
    const { why, unblock } = blockerText({ reason: "no_related_change" });
    // Accurate on either review, and for one no run looked at: what changed since the last one.
    expect(why).toBe(
      "Not rechecked: nothing related to it changed in the commits the latest review looked at (since the review before it, or on a full review since it was raised).",
    );
    expect(unblock).toContain("push a fix to its file or a related one");
  });

  it("doesn't say whose spend cap was reached (NIC-2427)", () => {
    for (const detail of ["spend_cap", "review_capped"]) {
      expect(blockerText({ reason: "not_rechecked", detail }).unblock).toMatch(
        /^Whoever sets the spend cap that was reached: raise it, or wait /,
      );
    }
  });

  // Whoever reads it: `decline.blocking_by` may list the author, for a blocking one only (NIC-1203).
  it("says who can decline it, a listed author included", () => {
    expect(blockerText({ reason: "still_present" }).unblock).toContain(
      "from the pull request's author only when `decline.blocking_by` lists them, never for a protected one or a possible prompt injection",
    );
  });

  it("says a finding past the recheck limit is checked first on the next run", () => {
    expect(blockerText({ reason: "recheck_limit" }).why).toContain("recheck limit");
    expect(blockerText({ reason: "recheck_limit" }).unblock).toContain("checked first");
  });

  it("names what a fix the recheck saw still needs, by why it needs a name", () => {
    expect(blockerText({ reason: "fix_not_named", detail: "protected" }).why).toContain(
      "protected category",
    );
    expect(blockerText({ reason: "fix_not_named", detail: "claim" }).why).toContain("marked fixed");
    expect(blockerText({ reason: "fix_not_named", detail: "old_side" }).why).toContain("removed");
    expect(blockerText({ reason: "fix_not_named", detail: "merge_base" }).why).toContain(
      "merge base",
    );
  });

  it("says why a fix claim can't be checked yet", () => {
    expect(blockerText({ reason: "claim_unverifiable", detail: "history_unread" }).why).toContain(
      "history",
    );
    expect(
      blockerText({ reason: "claim_unverifiable", detail: "merge_base_unread" }).why,
    ).toContain("merge base");
    expect(
      blockerText({ reason: "claim_unverifiable", detail: "commit_not_in_history" }).why,
    ).toContain("isn't in the pull request's history");
  });

  it("points a held author decline at another collaborator, or decline.blocking_by", () => {
    const blocking = blockerText({ reason: "needs_other_decline", detail: "blocking" });
    expect(blocking.unblock).toContain("collaborator with write access");
    expect(blocking.unblock).toContain("decline.blocking_by");
    // A protected finding is never the author's, whatever the list says.
    const protectedOne = blockerText({ reason: "needs_other_decline", detail: "protected" });
    expect(protectedOne.unblock).toContain("collaborator with write access");
    expect(protectedOne.unblock).not.toContain("decline.blocking_by");
  });

  it("says a fix the recheck saw wasn't applied when the run couldn't close it", () => {
    const { why, unblock } = blockerText({ reason: "fix_not_applied" });
    expect(why).toContain("couldn't close it");
    expect(unblock).toContain("next review");
  });

  it("says a protected finding whose commit left the history can't close on a fix", () => {
    const { why, unblock } = blockerText({ reason: "history_gone" });
    expect(why).toContain("isn't in the pull request's history");
    expect(unblock).toContain("other than the pull request's author");
    expect(unblock).not.toContain("related file");
  });

  it("sends an unread lockfile fix to someone who can check it, not to another review", () => {
    const { why, unblock } = blockerText({ reason: "fix_not_reviewed", detail: "lockfile" });
    expect(why).toContain("the lockfile it names");
    expect(unblock).toContain("decline it");
    expect(unblock).not.toContain("full review");
  });

  it("never sends anyone to a full review (NIC-2607)", () => {
    for (const blocker of [
      { reason: "recheck_limit" },
      { reason: "fix_not_reviewed" },
      { reason: "not_rechecked", detail: "unplaced" },
    ] as const) {
      expect(blockerText(blocker).unblock).not.toContain("`full review`");
    }
  });

  it("falls back to the reason's own words for a detail it doesn't know", () => {
    expect(blockerText({ reason: "fix_not_named", detail: "something-new" })).toEqual(
      blockerText({ reason: "fix_not_named" }),
    );
  });
});

describe("blockerLine", () => {
  it("puts why and who can unblock it on one line", () => {
    expect(blockerLine({ reason: "still_present", detail: "recheck" })).toBe(
      `${blockerText({ reason: "still_present", detail: "recheck" }).why} ${blockerText({ reason: "still_present", detail: "recheck" }).unblock}`,
    );
  });
});

describe("readBlocker", () => {
  it("reads a stored reason and detail, and nothing else", () => {
    expect(readBlocker("recheck_limit", null)).toEqual({ reason: "recheck_limit" });
    expect(readBlocker("fix_not_named", "claim")).toEqual({
      reason: "fix_not_named",
      detail: "claim",
    });
    expect(readBlocker(null, null)).toBeUndefined();
    expect(readBlocker("made_up", null)).toBeUndefined();
    expect(isBlockerReason("still_present")).toBe(true);
    expect(isBlockerReason("toString")).toBe(false);
  });
});
