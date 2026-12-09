import { describe, expect, it } from "vitest";
import type { ControlDeps } from "./ports.js";
import { clearFixClaims } from "./post.js";
import {
  checkedFixClaims,
  claimFixCounts,
  fixedByRecheck,
  recheckOutcome,
  settledFixClaims,
  verdictCounts,
  type RecheckEntry,
  type RecheckWrites,
} from "./recheck.js";

/**
 * Settling the fix claims a run's recheck looked at (NIC-1140, NIC-1201): one it found still
 * there, one the review raised again, or one whose "gone" verdict names a changed file the
 * review could read (`claimFixCounts`, the rule that closes a claimed finding). Any other claim
 * stays for the next run.
 */

const RUN = "4c1f8a2e-6b3d-4e5f-9a7b-1c2d3e4f5a6b";
const CLAIMED = "2026-11-23T10:00:00.000Z";

const target = (
  id: string,
  findingId: string,
  claimed = true,
  path = "src/a.ts",
  over: Partial<RecheckEntry> = {},
): RecheckEntry => ({
  id,
  findingId,
  fingerprint: `fp-${findingId}`,
  path,
  ruleCategory: "correctness",
  severity: "should_fix",
  ...(claimed ? { fixClaimedAt: CLAIMED } : {}),
  ...over,
});

const verdict = (id: string, confirmed: boolean) => ({
  id,
  confirmed,
  reason: confirmed ? "Still there." : "The guard handles it now.",
});

describe("settledFixClaims", () => {
  // An incremental run that reviewed src/a.ts and src/fix.ts, and changed src/skipped.ts without
  // reviewing it (a failed batch, or the planner skipped it as generated).
  const fixCounts = claimFixCounts({
    mode: "incremental",
    reviewed: new Set(["src/a.ts", "src/fix.ts"]),
    unreviewed: new Set(["src/skipped.ts"]),
  });
  const claimedOn = (findingId: string, related: string[]) =>
    target(`F-${findingId}`, findingId, true, "src/a.ts", { related });
  const named = (id: string, reason: string) => ({ id, confirmed: false, reason });
  const none = { reraised: new Set<string>(), fixCounts };

  it("settles a claim the recheck found still there", () => {
    const targets = [claimedOn("f1", ["src/fix.ts"])];
    expect(settledFixClaims(targets, [verdict("F-f1", true)], none)).toEqual(["f1"]);
  });

  it("settles one found still there though its own file wasn't read (generated, or old side)", () => {
    const targets = [
      target("F1", "f1", true, "src/skipped.ts", { related: ["src/fix.ts"] }),
      target("F2", "f2", true, "src/a.ts", { related: ["src/fix.ts"], oldSide: true }),
    ];
    const verdicts = [verdict("F1", true), verdict("F2", true)];
    expect(settledFixClaims(targets, verdicts, none)).toEqual(["f1", "f2"]);
  });

  it("settles one whose 'gone' verdict names a changed file the review could read", () => {
    const targets = [claimedOn("f1", ["src/fix.ts"])];
    const verdicts = [named("F-f1", "Fixed in src/fix.ts: the guard rejects it.")];
    expect(settledFixClaims(targets, verdicts, none)).toEqual(["f1"]);
  });

  it("settles one a re-raise held open: the review says it's still there", () => {
    const targets = [claimedOn("f1", ["src/fix.ts"])];
    const reraised = { reraised: new Set(["fp-f1"]), fixCounts };
    expect(settledFixClaims(targets, [verdict("F-f1", false)], reraised)).toEqual(["f1"]);
  });

  it("keeps one whose 'gone' verdict names no changed file, or one the review didn't read", () => {
    const targets = [claimedOn("f1", ["src/fix.ts"]), claimedOn("f2", ["src/skipped.ts"])];
    const verdicts = [
      verdict("F-f1", false),
      named("F-f2", "Regenerated in src/skipped.ts, so it's gone."),
    ];
    expect(settledFixClaims(targets, verdicts, none)).toEqual([]);
  });

  it("keeps one with no verdict, and ignores unclaimed targets", () => {
    const targets = [claimedOn("f1", ["src/fix.ts"]), target("F2", "f2", false)];
    expect(settledFixClaims(targets, [verdict("F2", true)], none)).toEqual([]);
  });
});

describe("claimFixCounts (NIC-1201)", () => {
  it("on a full review, counts a named fix only in a file the review read", () => {
    const counts = claimFixCounts({
      mode: "full",
      reviewed: new Set(["src/fix.ts"]),
      unreviewed: new Set(),
    });
    const entry = target("F1", "f1", true, "src/a.ts", { related: ["src/fix.ts", "src/b.ts"] });
    expect(counts(entry, "The fix is in src/fix.ts.")).toBe(true);
    expect(counts(entry, "The fix is in src/b.ts.")).toBe(false);
    expect(counts(entry, "It's gone.")).toBe(false);
  });

  it("doesn't need the claimed finding's own file to have been read", () => {
    // The finding is on a skipped generated file; its fix is in a source file the review read.
    const counts = claimFixCounts({
      mode: "incremental",
      reviewed: new Set(["packages/schemas/src/day-part.ts"]),
      unreviewed: new Set(["packages/api-types/src/generated.d.ts"]),
    });
    const entry = target("F1", "f1", true, "packages/api-types/src/generated.d.ts", {
      related: ["packages/schemas/src/day-part.ts", "packages/api-types/src/generated.d.ts"],
    });
    expect(counts(entry, "Fixed in packages/schemas/src/day-part.ts.")).toBe(true);
    expect(counts(entry, "Regenerated: packages/api-types/src/generated.d.ts.")).toBe(false);
  });

  it("on an incremental run, needs the named file read now or by an earlier recorded review", () => {
    // src/merged.ts came in with a merge of the base: no review read it.
    const counts = claimFixCounts({
      mode: "incremental",
      reviewed: new Set(["src/a.ts"]),
      unreviewed: new Set(["src/changed-unread.ts"]),
    });
    const entry = target("F1", "f1", true, "src/a.ts", {
      related: ["src/merged.ts", "src/earlier.ts", "src/changed-unread.ts"],
      reviewedBefore: ["src/earlier.ts", "src/changed-unread.ts"],
    });
    expect(counts(entry, "Fixed in src/merged.ts.")).toBe(false);
    expect(counts(entry, "Fixed in src/earlier.ts.")).toBe(true);
    expect(counts(entry, "Fixed in src/changed-unread.ts.")).toBe(false);
  });
});

describe("checkedFixClaims (NIC-1201)", () => {
  const read = {
    mode: "incremental" as const,
    reviewed: new Set<string>(),
    unreviewed: new Set<string>(),
  };
  it("lists the claimed targets that got a verdict and weren't settled or closed", () => {
    const targets = [
      target("F1", "f1"),
      target("F2", "f2"),
      target("F3", "f3"),
      target("F4", "f4", false),
    ];
    const verdicts = [verdict("F1", false), verdict("F2", true), verdict("F4", false)];
    expect(checkedFixClaims(targets, verdicts, new Set(["f2"]), read)).toEqual(["f1"]);
  });

  it("marks a LEFT outdated claim the recheck answered, whatever its file", () => {
    // An old-side claim: no place at head, never `outdated` on the entry.
    const left = target("F1", "f1", true, "packages/api-types/src/generated.d.ts", {
      oldSide: true,
      related: ["packages/schemas/src/operations/day-part.ts"],
    });
    expect(checkedFixClaims([left], [verdict("F1", false)], new Set(), read)).toEqual(["f1"]);
    // No verdict (the batch failed): not marked, so the next run checks it.
    expect(checkedFixClaims([left], [], new Set(), read)).toEqual([]);
  });

  it("doesn't mark one whose candidate file wasn't read, or whose verdict named an unread one", () => {
    const context = {
      mode: "incremental" as const,
      reviewed: new Set(["src/a.ts"]),
      // src/failed.ts changed, and its batch failed.
      unreviewed: new Set(["src/failed.ts"]),
    };
    const failed = target("F1", "f1", true, "src/x.ts", { related: ["src/a.ts", "src/failed.ts"] });
    expect(checkedFixClaims([failed], [verdict("F1", false)], new Set(), context)).toEqual([]);
    const unread = target("F2", "f2", true, "src/x.ts", {
      related: ["src/a.ts", "src/later.ts"],
    });
    const naming = { id: "F2", confirmed: false, reason: "The guard in src/later.ts handles it." };
    expect(checkedFixClaims([unread], [naming], new Set(), context)).toEqual([]);
    // Named a file the review read: checked.
    const named = { id: "F2", confirmed: false, reason: "src/a.ts handles it, maybe." };
    expect(checkedFixClaims([unread], [named], new Set(), context)).toEqual(["f2"]);
  });
});

describe("recheckOutcome on a claim on a skipped file (a private repository's PR, NIC-1201)", () => {
  const GENERATED = "packages/api-types/src/generated.d.ts";
  const FIX = "packages/schemas/src/operations/day-part.ts";
  it("marks it checked once on an unnamed 'gone', though the generated file went unread", () => {
    // Its candidates include the generated file itself, which the plan skipped (so it's among
    // the files this run changed and didn't read), and the schema file, read earlier.
    const entry = target("F1", "4435809a", true, GENERATED, {
      related: [GENERATED, FIX],
      reviewedBefore: [FIX],
      oldSide: true,
    });
    const outcome = recheckOutcome(
      { targets: [entry] },
      [{ id: "F1", confirmed: false, reason: "The types match the API now." }],
      {
        reraised: new Set(),
        open: new Set(["4435809a"]),
        counts: () => false,
        reviewed: new Set(["README.md"]),
        unreviewed: new Set([GENERATED]),
        skipped: new Set([GENERATED]),
      },
    );
    expect(outcome.fixes).toEqual([]);
    expect(outcome.settledClaims).toEqual([]);
    // Marked: the next run at this head doesn't take it again (`fixClaimCheckedSha`).
    expect(outcome.checkedClaims).toEqual(["4435809a"]);
  });

  it("leaves it unmarked when a candidate's batch failed", () => {
    const entry = target("F1", "f1", true, GENERATED, { related: [GENERATED, FIX] });
    const outcome = recheckOutcome(
      { targets: [entry] },
      [{ id: "F1", confirmed: false, reason: "Gone." }],
      {
        reraised: new Set(),
        open: new Set(["f1"]),
        counts: () => false,
        reviewed: new Set(),
        // The schema file changed this run, and its batch failed.
        unreviewed: new Set([GENERATED, FIX]),
        skipped: new Set([GENERATED]),
      },
    );
    expect(outcome.checkedClaims).toEqual([]);
  });
});

describe("a claim never makes closing harder (NIC-1201)", () => {
  // The fix is in the finding's own file, which this run reviewed.
  const counts = verdictCounts({
    mode: "incremental",
    pathNow: new Map([["f1", "src/a.ts"]]),
    outdated: new Set(),
    reviewed: new Set(["src/a.ts"]),
    unreviewed: new Set(),
  });
  const claimCounts = claimFixCounts({
    mode: "incremental",
    reviewed: new Set(["src/a.ts"]),
    unreviewed: new Set(),
    counts,
  });
  const open = { reraised: new Set<string>(), open: new Set(["f1"]) };
  const close = (over: Partial<RecheckEntry>) => {
    const targets = [target("F1", "f1", true, "src/a.ts", over)];
    return fixedByRecheck({ targets }, [verdict("F1", false)], open).filter((fix) =>
      claimCounts(fix.entry, fix.reason),
    );
  };

  it("closes on an unnamed 'gone' when its own file changed since it was raised and was read", () => {
    expect(close({ related: ["src/a.ts", "src/b.ts"] })).toHaveLength(1);
  });

  it("still needs a named file when only another file changed, or it's protected", () => {
    expect(close({ related: ["src/b.ts"] })).toEqual([]);
    expect(close({ related: ["src/a.ts"], ruleCategory: "authz" })).toEqual([]);
    // An old-side one: its removed code being gone is no fix, so a bare "gone" never closes it.
    expect(close({ related: ["src/a.ts"], oldSide: true })).toEqual([]);
  });
});

describe("fixedByRecheck on claimed findings (NIC-1201)", () => {
  const open = { reraised: new Set<string>(), open: new Set(["f1"]) };
  it("needs the verdict to name one of the files changed since it was raised", () => {
    const targets = [target("F1", "f1", true, "src/a.ts", { related: ["src/fix.ts"] })];
    expect(fixedByRecheck({ targets }, [verdict("F1", false)], open)).toEqual([]);
    const fixed = fixedByRecheck(
      { targets },
      [{ id: "F1", confirmed: false, reason: "src/fix.ts now checks it." }],
      open,
    );
    expect(fixed.map((fix) => fix.entry.findingId)).toEqual(["f1"]);
  });
});

/** Unclaimed findings keep the rule from NIC-1140: their own file must have been read. */
describe("verdictCounts", () => {
  const context = (pathNow: [string, string][], outdated: string[] = []) =>
    verdictCounts({
      mode: "incremental",
      pathNow: new Map(pathNow),
      outdated: new Set(outdated),
      reviewed: new Set(["src/a.ts", "src/new-name.ts"]),
      unreviewed: new Set(["src/skipped.ts"]),
    });

  it("doesn't count a verdict on a file changed and not read", () => {
    expect(context([["f1", "src/skipped.ts"]])(target("F1", "f1", false, "src/skipped.ts"))).toBe(
      false,
    );
    expect(context([["f1", "src/a.ts"]])(target("F1", "f1", false))).toBe(true);
  });

  it("needs a renamed file reviewed under its new name", () => {
    const entry = target("F1", "f1", false, "src/old-name.ts");
    expect(context([["f1", "src/other-name.ts"]])(entry)).toBe(false);
    expect(context([["f1", "src/new-name.ts"]])(entry)).toBe(true);
  });

  it("counts a finding whose line is gone only when prepare saw it gone too", () => {
    expect(context([])(target("F1", "f1", false))).toBe(false);
    expect(context([], ["f1"])(target("F1", "f1", false))).toBe(false);
    const outdated = target("F1", "f1", false, "src/a.ts", { outdated: true });
    expect(context([], ["f1"])(outdated)).toBe(true);
  });
});

function setup() {
  const cleared: { findingId: string; fixClaimedAt: string }[][] = [];
  const checked: { claims: { findingId: string; fixClaimedAt: string }[]; headSha: string }[] = [];
  const deps = {
    findings: {
      async clearFixClaims(claims: readonly { findingId: string; fixClaimedAt: string }[]) {
        cleared.push([...claims]);
      },
      async markFixClaimsChecked(
        claims: readonly { findingId: string; fixClaimedAt: string }[],
        headSha: string,
      ) {
        checked.push({ claims: [...claims], headSha });
      },
    },
    log: () => undefined,
  } as unknown as ControlDeps;
  const manifest = {
    review: { pr: { headSha: "h".repeat(40) } },
    recheck: {
      index: 4,
      sinceSha: "a".repeat(40),
      changed: ["src/a.ts"],
      targets: [target("F1", "f1"), target("F2", "f2"), target("F3", "f3", false)],
    },
  } as unknown as Parameters<typeof clearFixClaims>[2];
  return { deps, manifest, cleared, checked };
}

const writes = (fixed: string[], settledClaims?: string[]): RecheckWrites => ({
  version: 1,
  fixed: fixed.map((findingId) => ({ findingId, reason: "Gone." })),
  ...(settledClaims === undefined ? {} : { settledClaims }),
});

describe("clearFixClaims", () => {
  it("clears the claims of findings the plan closed or settled, as the run saw them", async () => {
    const { deps, manifest, cleared } = setup();
    await clearFixClaims(deps, RUN, manifest, writes(["f3"], ["f1"]));
    // F2 wasn't settled: its claim stays. F3 was closed but had no claim.
    expect(cleared).toEqual([[{ findingId: "f1", fixClaimedAt: CLAIMED }]]);
  });

  it("clears a closed finding's claim from a plan saved before settled claims were kept", async () => {
    const { deps, manifest, cleared } = setup();
    await clearFixClaims(deps, RUN, manifest, writes(["f2"]));
    expect(cleared).toEqual([[{ findingId: "f2", fixClaimedAt: CLAIMED }]]);
  });

  it("clears a held claim (judged as unclaimed) by the time the run saw it", async () => {
    const { deps, manifest, cleared } = setup();
    manifest.recheck?.targets.push(target("F4", "f4", false, "src/a.ts", { claimHeldAt: CLAIMED }));
    await clearFixClaims(deps, RUN, manifest, writes([], ["f4"]));
    expect(cleared).toEqual([[{ findingId: "f4", fixClaimedAt: CLAIMED }]]);
  });

  it("clears nothing when the recheck settled nothing", async () => {
    const { deps, manifest, cleared, checked } = setup();
    await clearFixClaims(deps, RUN, manifest, writes([]));
    expect(cleared).toEqual([]);
    expect(checked).toEqual([]);
  });

  it("marks the claims it checked and didn't settle as checked at this head (NIC-1201)", async () => {
    const { deps, manifest, cleared, checked } = setup();
    await clearFixClaims(deps, RUN, manifest, { ...writes([], ["f1"]), checkedClaims: ["f2"] });
    expect(cleared).toEqual([[{ findingId: "f1", fixClaimedAt: CLAIMED }]]);
    expect(checked).toEqual([
      { claims: [{ findingId: "f2", fixClaimedAt: CLAIMED }], headSha: "h".repeat(40) },
    ]);
  });
});
