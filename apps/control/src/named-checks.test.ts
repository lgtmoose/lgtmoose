import { CHECK_UNFINISHED, type NamedCheckResult } from "@lgtmoose/core";
import { headKeys, runKeys, type PreparedReview } from "@lgtmoose/pipeline";
import { describe, expect, it } from "vitest";
import {
  CHECK_SPEND_CAP_NOTE,
  baseOf,
  decisionChangedBy,
  memoryNamedCheckStore,
  namedCheckReview,
  overridesChanged,
  prepareNamedChecks,
  recordNamedCheckDecision,
  CHECK_FROM_LAST_DECISION,
  type ChecksManifest,
} from "./named-checks.js";
import type { ArtifactStore } from "./ports.js";

const REPO = "acme/shop";
const RUN = "00000000-0000-4000-8000-000000000001";
const HEAD = "a".repeat(40);

function memoryStore(): ArtifactStore & { objects: Map<string, string> } {
  const objects = new Map<string, string>();
  return {
    objects,
    putText: async (key, body) => {
      objects.set(key, body);
    },
    createText: async () => undefined,
    replaceText: async () => undefined,
    getTagged: async () => undefined,
    deleteIfMatch: async () => undefined,
    putFile: async () => undefined,
    getText: async (key) => objects.get(key),
    delete: async (key) => void objects.delete(key),
  };
}

const rollback = {
  name: "migration-rollback",
  instruction: "A migration has a rollback.",
  mode: "error" as const,
};
const openapi = {
  name: "openapi",
  instruction: "An API change updates the OpenAPI file.",
  mode: "warning" as const,
};

function prepared(
  checks: { name: string; instruction: string; mode: string }[],
  base: { mergeBase?: string; baseRef?: string } = {},
): PreparedReview {
  return {
    target: { owner: "acme", repo: "shop", number: 7 },
    pr: { title: "Pay", headSha: HEAD, baseRef: base.baseRef ?? "main" },
    mergeBase: base.mergeBase ?? "b".repeat(40),
    files: [{ path: "db/1.sql", status: "added" }],
    config: { checks },
  } as unknown as PreparedReview;
}

const headKey = headKeys(REPO, 7, HEAD);

function batchOutput(index: number, results: unknown[]): string {
  return JSON.stringify({ version: 1, index, transcriptKeys: [], checks: { results } });
}

const failed = (name: string): NamedCheckResult => ({ name, result: "fail", reason: "Not done." });
const log = () => undefined;

/** Runs a first review's checks batch, with `results`, and posts it. */
async function firstReview(
  store: ReturnType<typeof memoryStore>,
  review: PreparedReview,
  results: unknown[],
) {
  const first = await prepareNamedChecks({ store, log }, review, 1);
  store.objects.set(runKeys(RUN).batchOutput(1), batchOutput(1, results));
  return namedCheckReview(store, undefined, RUN, review, first.manifest as ChecksManifest);
}

describe("named-check results kept for the head (NIC-1241)", () => {
  it("keeps a result that answers every check, and the next run reuses it", async () => {
    const store = memoryStore();
    const review = prepared([rollback, openapi]);
    await firstReview(store, review, [failed("migration-rollback"), failed("openapi")]);
    const again = await prepareNamedChecks({ store, log }, review, 1);
    expect(again.batch).toBeUndefined();
    expect(again.manifest?.results).toHaveLength(2);
  });

  it("doesn't keep an empty or partial result: the next run asks again", async () => {
    for (const results of [[], [failed("migration-rollback")]]) {
      const store = memoryStore();
      const review = prepared([rollback, openapi]);
      const settled = await firstReview(store, review, results);
      // This run still settles what it got: an unanswered check is inconclusive.
      expect(settled.find((check) => check.name === "openapi")?.result).toBe("inconclusive");
      expect(store.objects.has(headKey.namedChecks)).toBe(false);
      const again = await prepareNamedChecks({ store, log }, review, 1);
      expect(again.batch?.index).toBe(1);
    }
  });

  it("asks again on another merge base or base branch, and on a full review", async () => {
    const store = memoryStore();
    const review = prepared([rollback]);
    await firstReview(store, review, [failed("migration-rollback")]);
    expect((await prepareNamedChecks({ store, log }, review, 1)).batch).toBeUndefined();
    for (const moved of [
      prepared([rollback], { mergeBase: "c".repeat(40) }),
      prepared([rollback], { baseRef: "release" }),
    ]) {
      expect((await prepareNamedChecks({ store, log }, moved, 1)).batch?.index).toBe(1);
    }
    expect((await prepareNamedChecks({ store, log }, review, 1, { full: true })).batch?.index).toBe(
      1,
    );
  });

  it("says a spend cap kept the checks from running", async () => {
    const settled = await namedCheckReview(memoryStore(), undefined, RUN, prepared([rollback]), {
      defined: [rollback],
      note: CHECK_SPEND_CAP_NOTE,
    });
    expect(settled).toEqual([
      expect.objectContaining({ result: "inconclusive", reason: CHECK_SPEND_CAP_NOTE }),
    ]);
  });
});

describe("check overrides (NIC-1241)", () => {
  const manifest: ChecksManifest = { defined: [rollback], results: [failed("migration-rollback")] };

  it("applies an override only while the check's mode is the one it was given for", async () => {
    const checks = memoryNamedCheckStore();
    const asWarning = { ...rollback, mode: "warning" as const };
    await checks.saveOverride(REPO, 7, { ...asWarning, login: "lead" }, [asWarning]);
    const warned = await namedCheckReview(memoryStore(), checks, RUN, prepared([asWarning]), {
      defined: [asWarning],
      results: manifest.results ?? [],
    });
    expect(warned[0]).toMatchObject({ overridden: true, effect: "none" });
    const errored = await namedCheckReview(
      memoryStore(),
      checks,
      RUN,
      prepared([rollback]),
      manifest,
    );
    expect(errored[0]).toMatchObject({ overridden: false, effect: "blocking" });
  });

  it("with no decision at the head, counts any check the base asks as a change", async () => {
    const checks = memoryNamedCheckStore();
    await checks.saveOverride(REPO, 7, { ...rollback, login: "lead" }, [rollback]);
    const overrides = await checks.overrides(REPO, 7);
    // A decision at an earlier commit only: none at this head.
    const earlier = (result: "pass" | "fail") => [
      {
        headSha: "e".repeat(40),
        base: "{}",
        name: rollback.name,
        instruction: rollback.instruction,
        mode: rollback.mode,
        result,
        overridden: false,
      },
    ];
    expect(decisionChangedBy(earlier("fail"), overrides, HEAD, [rollback])).toBe(true);
    // The check passed at an earlier head, but this head's decision (posted, not recorded) may
    // have failed it: an earlier result says nothing about this head, so it counts.
    expect(decisionChangedBy(earlier("pass"), overrides, HEAD, [rollback])).toBe(true);
    expect(decisionChangedBy([], overrides, HEAD, [rollback])).toBe(true);
    // A claims-only run's prepare decides by the same rule, so it never runs what `review` won't
    // ask for, nor turns away what it does.
    await checks.recordDecision(REPO, 7, earlier("pass"));
    expect(await overridesChanged(checks, prepared([rollback]), manifest)).toBe(true);
    // Not once the base stops asking it. Asked differently, it's still a check the head's
    // decision didn't ask, so it counts.
    expect(decisionChangedBy([], overrides, HEAD, [])).toBe(false);
    expect(
      decisionChangedBy([], overrides, HEAD, [{ ...rollback, instruction: "Another question." }]),
    ).toBe(true);
  });

  it("says a check didn't finish on a claims-only run when another took the head's last decision", async () => {
    const checks = memoryNamedCheckStore();
    const review = prepared([rollback, openapi]);
    // Only migration-rollback has a row at the head.
    await checks.recordDecision(REPO, 7, [
      { headSha: HEAD, base: baseOf(review), ...rollback, result: "pass", overridden: false },
    ]);
    const settled = await namedCheckReview(
      memoryStore(),
      checks,
      RUN,
      review,
      { defined: [rollback, openapi], index: 1 },
      { claimsOnly: true },
    );
    expect(settled).toEqual([
      expect.objectContaining({ name: "migration-rollback", reason: CHECK_FROM_LAST_DECISION }),
      expect.objectContaining({
        name: "openapi",
        result: "inconclusive",
        reason: CHECK_UNFINISHED,
      }),
    ]);
  });

  it("counts a check the base added or changed since the head's decision as a change", async () => {
    const checks = memoryNamedCheckStore();
    await checks.saveOverride(REPO, 7, { ...rollback, login: "lead" }, [rollback]);
    const overrides = await checks.overrides(REPO, 7);
    const review = prepared([rollback]);
    const atHead = [
      {
        headSha: HEAD,
        base: baseOf(review),
        ...rollback,
        result: "fail" as const,
        overridden: true,
      },
    ];
    // As asked then: the decision already counts the override.
    expect(decisionChangedBy(atHead, overrides, HEAD, [rollback])).toBe(false);
    const changed = { ...rollback, instruction: "A migration has a tested rollback." };
    for (const now of [
      [changed],
      [{ ...rollback, mode: "warning" as const }],
      [rollback, openapi],
    ]) {
      expect(decisionChangedBy(atHead, overrides, HEAD, now)).toBe(true);
      // With no overrides at all, too: the decision is out of date.
      expect(decisionChangedBy(atHead, [], HEAD, now)).toBe(true);
    }
    // A check the base turned off or removed since doesn't count.
    expect(
      decisionChangedBy([...atHead, { ...atHead[0]!, ...openapi }], overrides, HEAD, [rollback]),
    ).toBe(false);
    // With no rows at the head (decided with no checks, or not recorded), any check asked counts,
    // and none asked counts for nothing.
    expect(decisionChangedBy([], [], HEAD, [rollback])).toBe(true);
    expect(decisionChangedBy([], overrides, HEAD, [])).toBe(false);
    // Prepare agrees, on a result kept for the changed check.
    await checks.recordDecision(REPO, 7, atHead);
    expect(
      await overridesChanged(checks, prepared([changed]), {
        defined: [changed],
        results: [failed("migration-rollback")],
      }),
    ).toBe(true);
  });

  it("on a claims-only run, settles from the head's last decision though the check's mode changed since", async () => {
    const checks = memoryNamedCheckStore();
    const asWarning = { ...rollback, mode: "warning" as const };
    // The head was decided with the check as a warning, and it passed.
    const before = prepared([asWarning]);
    await checks.recordDecision(REPO, 7, [
      { headSha: HEAD, base: baseOf(before), ...asWarning, result: "pass", overridden: false },
    ]);
    // The base makes it an error; the claims-only run's batch fails.
    const settled = await namedCheckReview(
      memoryStore(),
      checks,
      RUN,
      prepared([rollback]),
      { defined: [rollback], index: 1 },
      { claimsOnly: true },
    );
    expect(settled).toEqual([
      expect.objectContaining({
        name: "migration-rollback",
        mode: "error",
        result: "pass",
        reason: CHECK_FROM_LAST_DECISION,
        effect: "none",
      }),
    ]);
  });

  it("on a claims-only run, settles a check its batch didn't answer from the head's last decision", async () => {
    const checks = memoryNamedCheckStore();
    const review = prepared([rollback, openapi]);
    await checks.recordDecision(REPO, 7, [
      { headSha: HEAD, base: baseOf(review), ...rollback, result: "pass", overridden: false },
      {
        headSha: HEAD,
        base: baseOf(review),
        ...openapi,
        instruction: "An older question.",
        result: "pass",
        overridden: false,
      },
    ]);
    // The batch didn't finish: no output at all.
    const failedBatch: ChecksManifest = { defined: [rollback, openapi], index: 1 };
    const settled = await namedCheckReview(memoryStore(), checks, RUN, review, failedBatch, {
      claimsOnly: true,
    });
    expect(settled).toEqual([
      expect.objectContaining({
        name: "migration-rollback",
        result: "pass",
        reason: CHECK_FROM_LAST_DECISION,
      }),
      // Asked differently then: no result to keep, so inconclusive.
      expect.objectContaining({ name: "openapi", result: "inconclusive" }),
    ]);
    // Not on a run that isn't claims-only: its own batch is what counts.
    const plain = await namedCheckReview(memoryStore(), checks, RUN, review, failedBatch);
    expect(plain[0]).toMatchObject({ result: "inconclusive" });
    // Nor at another commit's decision.
    const moved = await namedCheckReview(
      memoryStore(),
      checks,
      RUN,
      { ...review, pr: { ...review.pr, headSha: "f".repeat(40) } } as PreparedReview,
      failedBatch,
      { claimsOnly: true },
    );
    expect(moved[0]).toMatchObject({ result: "inconclusive" });
  });

  it("doesn't fall back on a decision made against another base: a retargeted PR's check is inconclusive", async () => {
    const checks = memoryNamedCheckStore();
    const before = prepared([rollback]);
    await checks.recordDecision(REPO, 7, [
      { headSha: HEAD, base: baseOf(before), ...rollback, result: "pass", overridden: false },
    ]);
    const failedBatch: ChecksManifest = { defined: [rollback], index: 1 };
    // Retargeted to another branch, or the merge base moved: same head, another question.
    for (const after of [
      prepared([rollback], { baseRef: "release" }),
      prepared([rollback], { mergeBase: "c".repeat(40) }),
    ]) {
      const settled = await namedCheckReview(memoryStore(), checks, RUN, after, failedBatch, {
        claimsOnly: true,
      });
      expect(settled[0]).toMatchObject({ result: "inconclusive" });
    }
    // On the same base it does.
    const same = await namedCheckReview(memoryStore(), checks, RUN, before, failedBatch, {
      claimsOnly: true,
    });
    expect(same[0]).toMatchObject({ result: "pass" });
  });

  it("records what a posted decision settled, with each check's instruction", async () => {
    const checks = memoryNamedCheckStore();
    const review = prepared([rollback]);
    const settled = await namedCheckReview(memoryStore(), checks, RUN, review, manifest);
    await recordNamedCheckDecision(checks, review, manifest, settled);
    expect(await checks.decided(REPO, 7)).toEqual([
      {
        headSha: HEAD,
        base: baseOf(review),
        name: "migration-rollback",
        instruction: rollback.instruction,
        mode: "error",
        result: "fail",
        overridden: false,
      },
    ]);
  });

  it("says when the overrides clear a different set of checks than the head's last decision", async () => {
    const checks = memoryNamedCheckStore();
    const store = memoryStore();
    const review = prepared([rollback]);
    // The head's decision, made and posted without an override.
    await recordNamedCheckDecision(
      checks,
      review,
      manifest,
      await namedCheckReview(store, checks, RUN, review, manifest),
    );
    expect(await overridesChanged(checks, review, manifest)).toBe(false);
    await checks.saveOverride(REPO, 7, { ...rollback, login: "lead" }, [rollback]);
    expect(await overridesChanged(checks, review, manifest)).toBe(true);
    expect(
      decisionChangedBy(await checks.decided(REPO, 7), await checks.overrides(REPO, 7), HEAD, [
        rollback,
      ]),
    ).toBe(true);
    // Decided again with it and posted: nothing more changes.
    await recordNamedCheckDecision(
      checks,
      review,
      manifest,
      await namedCheckReview(store, checks, RUN, review, manifest),
    );
    expect(await overridesChanged(checks, review, manifest)).toBe(false);
    expect(
      decisionChangedBy(await checks.decided(REPO, 7), await checks.overrides(REPO, 7), HEAD, [
        rollback,
      ]),
    ).toBe(false);
    // A run with a checks batch posts anyway; this only looks at a reused result.
    expect(await overridesChanged(checks, review, { defined: [rollback], index: 2 })).toBe(false);
  });
});
