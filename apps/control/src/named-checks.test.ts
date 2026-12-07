import { checkOverridesKey, headKeys, runKeys, type PreparedReview } from "@lgtmoose/pipeline";
import type { NamedCheckResult } from "@lgtmoose/core";
import { describe, expect, it } from "vitest";
import {
  CHECK_SPEND_CAP_NOTE,
  MAX_CHECK_OVERRIDES,
  namedCheckReview,
  overridesChanged,
  prepareNamedChecks,
  readCheckOverrides,
  saveCheckOverride,
  type ChecksManifest,
  type StoredCheckOverride,
} from "./named-checks.js";
import type { ArtifactStore } from "./ports.js";

const REPO = "acme/shop";
const RUN = "00000000-0000-4000-8000-000000000001";

function memoryStore(): ArtifactStore & { objects: Map<string, string> } {
  const objects = new Map<string, string>();
  const etags = new Map<string, string>();
  let version = 0;
  const tagged = (key: string, body: string) => {
    version += 1;
    objects.set(key, body);
    etags.set(key, `"v${version}"`);
    return `"v${version}"`;
  };
  return {
    objects,
    putText: async (key, body) => {
      objects.set(key, body);
    },
    createText: async (key, body) => (objects.has(key) ? undefined : tagged(key, body)),
    replaceText: async (key, body, etag) =>
      etags.get(key) === etag ? tagged(key, body) : undefined,
    getTagged: async (key) => {
      const text = objects.get(key);
      const etag = etags.get(key);
      return text === undefined || etag === undefined ? undefined : { text, etag };
    },
    deleteIfMatch: async () => undefined,
    putFile: async () => undefined,
    getText: async (key) => objects.get(key),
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

function prepared(checks: { name: string; instruction: string; mode: string }[]): PreparedReview {
  return {
    target: { owner: "acme", repo: "shop", number: 7 },
    pr: { title: "Pay", headSha: "a".repeat(40) },
    mergeBase: "b".repeat(40),
    files: [{ path: "db/1.sql", status: "added" }],
    config: { checks },
  } as unknown as PreparedReview;
}

const headKey = headKeys(REPO, 7, "a".repeat(40));

function batchOutput(index: number, results: unknown[]): string {
  return JSON.stringify({ version: 1, index, transcriptKeys: [], checks: { results } });
}

const failed = (name: string) => ({ name, result: "fail", reason: "Not done." });

describe("named-check results kept for the head (NIC-1241)", () => {
  it("keeps a result that answers every check, and the next run reuses it", async () => {
    const store = memoryStore();
    const review = prepared([rollback, openapi]);
    const first = await prepareNamedChecks({ store, log: () => undefined }, review, 1);
    expect(first.batch?.index).toBe(1);
    store.objects.set(
      runKeys(RUN).batchOutput(1),
      batchOutput(1, [failed("migration-rollback"), failed("openapi")]),
    );
    await namedCheckReview(store, RUN, review, first.manifest as ChecksManifest);
    const again = await prepareNamedChecks({ store, log: () => undefined }, review, 1);
    expect(again.batch).toBeUndefined();
    expect(again.manifest?.results).toHaveLength(2);
  });

  it("doesn't keep an empty or partial result: the next run asks again", async () => {
    for (const results of [[], [failed("migration-rollback")]]) {
      const store = memoryStore();
      const review = prepared([rollback, openapi]);
      const first = await prepareNamedChecks({ store, log: () => undefined }, review, 1);
      store.objects.set(runKeys(RUN).batchOutput(1), batchOutput(1, results));
      const settled = await namedCheckReview(store, RUN, review, first.manifest as ChecksManifest);
      // This run still settles what it got: an unanswered check is inconclusive.
      expect(settled.find((check) => check.name === "openapi")?.result).toBe("inconclusive");
      expect(store.objects.has(headKey.namedChecks)).toBe(false);
      const again = await prepareNamedChecks({ store, log: () => undefined }, review, 1);
      expect(again.batch?.index).toBe(1);
    }
  });

  it("says a spend cap kept the checks from running", async () => {
    const store = memoryStore();
    const settled = await namedCheckReview(store, RUN, prepared([rollback]), {
      defined: [rollback],
      note: CHECK_SPEND_CAP_NOTE,
    });
    expect(settled).toEqual([
      expect.objectContaining({ result: "inconclusive", reason: CHECK_SPEND_CAP_NOTE }),
    ]);
  });
});

describe("check overrides (NIC-1241)", () => {
  const row = (name: string, mode: "warning" | "error" = "error"): StoredCheckOverride => ({
    name,
    instruction: `Check ${name}.`,
    mode,
    login: "lead",
  });

  it("drops overrides for checks the base branch no longer defines when one is saved", async () => {
    const store = memoryStore();
    await saveCheckOverride(store, REPO, 7, row("gone"), [{ name: "gone" }]);
    await saveCheckOverride(store, REPO, 7, row("kept"), [{ name: "kept" }, { name: "new" }]);
    await saveCheckOverride(store, REPO, 7, row("new"), [{ name: "kept" }, { name: "new" }]);
    expect((await readCheckOverrides(store, REPO, 7)).map((override) => override.name)).toEqual([
      "kept",
      "new",
    ]);
  });

  it("keeps the newest overrides, not none, when more are stored than fit, and skips a bad row", async () => {
    const store = memoryStore();
    const rows: unknown[] = Array.from({ length: MAX_CHECK_OVERRIDES + 5 }, (_, i) =>
      row(`check-${i}`),
    );
    rows.splice(3, 0, { name: "bad" });
    store.objects.set(checkOverridesKey(REPO, 7), JSON.stringify({ version: 1, overrides: rows }));
    const read = await readCheckOverrides(store, REPO, 7);
    expect(read).toHaveLength(MAX_CHECK_OVERRIDES);
    expect(read.at(-1)?.name).toBe(`check-${MAX_CHECK_OVERRIDES + 4}`);
  });

  it("applies an override only while the check's mode is the one it was given for", async () => {
    const store = memoryStore();
    const asWarning = { ...rollback, mode: "warning" as const };
    await saveCheckOverride(store, REPO, 7, { ...asWarning, login: "lead" }, [asWarning]);
    const results = [failed("migration-rollback")] as NamedCheckResult[];
    const warned = await namedCheckReview(store, RUN, prepared([asWarning]), {
      defined: [asWarning],
      results,
    });
    expect(warned[0]).toMatchObject({ overridden: true, effect: "none" });
    const errored = await namedCheckReview(store, RUN, prepared([rollback]), {
      defined: [rollback],
      results,
    });
    expect(errored[0]).toMatchObject({ overridden: false, effect: "blocking" });
  });

  it("says when the overrides clear a different set of checks than the head's last decision", async () => {
    const store = memoryStore();
    const review = prepared([rollback]);
    const manifest: ChecksManifest = {
      defined: [rollback],
      results: [failed("migration-rollback")] as NamedCheckResult[],
    };
    // The head's decision, made without an override.
    await namedCheckReview(store, RUN, review, manifest);
    expect(await overridesChanged(store, review, manifest)).toBe(false);
    await saveCheckOverride(store, REPO, 7, { ...rollback, login: "lead" }, [rollback]);
    expect(await overridesChanged(store, review, manifest)).toBe(true);
    // Decided again with it: nothing more changes.
    await namedCheckReview(store, RUN, review, manifest);
    expect(await overridesChanged(store, review, manifest)).toBe(false);
    // A run with a checks batch posts anyway; this only looks at a reused result.
    expect(await overridesChanged(store, review, { defined: [rollback], index: 2 })).toBe(false);
  });
});
