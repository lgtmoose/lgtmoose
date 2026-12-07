import {
  checksFingerprint,
  namedChecksOutputSchema,
  settleChecks,
  type DefinedCheck,
  type NamedCheckResult,
  type SettledCheck,
} from "@lgtmoose/core";
import { checkOverridesKey, headKeys, runKeys, type PreparedReview } from "@lgtmoose/pipeline";
import { buildNamedChecksPrompt } from "@lgtmoose/roles";
import { NAMED_CHECK_LIMITS } from "@lgtmoose/config";
import { z } from "zod";
import type { ArtifactStore } from "./ports.js";

/**
 * Named checks in the review workflow (NIC-1241).
 *
 * - **Prepare** (`prepareNamedChecks`), in the control task: reads `checks` from the repo config
 *   already taken from the base branch, reuses a result cached for this head while those
 *   questions are unchanged, and otherwise adds one sandbox batch.
 * - **The sandbox** runs it on the fast tier and writes pass, fail or inconclusive per check.
 * - **Post** (`namedCheckReview`) reads the result, keeps a complete one for later runs at this
 *   head, applies overrides, records which it applied, and hands the settled rows to
 *   `finishReview`.
 * - **`override`** records an override; on a reviewed head it asks for a claims-only run, which
 *   decides again when the overrides now clear a different set of checks (`overridesChanged`).
 */

/** The longest the named-check batch may take: it reads the pull request's change once. */
export const NAMED_CHECKS_TIMEOUT_MS = 5 * 60_000;

/** What the summary says when a spend cap kept the batch from running. */
export const CHECK_SPEND_CAP_NOTE = "Not checked: a spend cap was reached.";

/** Active checks as the run's manifest records them. `off` is already left out. */
export interface ChecksManifest {
  defined: DefinedCheck[];
  /** This run's batch. Left out when the result was reused or the batch didn't run. */
  index?: number;
  /** A result from an earlier run at this head, for these same checks. */
  results?: NamedCheckResult[];
  /** Why there's no result, in plain code text. */
  note?: string;
}

const cachedSchema = z.object({
  version: z.literal(1),
  fingerprint: z.string(),
  results: namedChecksOutputSchema.shape.results,
});

/** The most overrides kept for a pull request: one per check the config may define. */
export const MAX_CHECK_OVERRIDES = NAMED_CHECK_LIMITS.checks;

const overrideRowSchema = z.object({
  name: z.string(),
  instruction: z.string(),
  mode: z.enum(["warning", "error"]),
  login: z.string(),
});

/** The stored object. Rows are checked one by one, so one bad or extra row loses no other. */
const overridesSchema = z.object({
  version: z.literal(1),
  overrides: z.array(z.unknown()),
});

export type StoredCheckOverride = z.infer<typeof overrideRowSchema>;

/** The valid rows, the newest `MAX_CHECK_OVERRIDES` of them. */
function overrideRows(rows: readonly unknown[]): StoredCheckOverride[] {
  const valid = rows.flatMap((row) => {
    const parsed = overrideRowSchema.safeParse(row);
    return parsed.success ? [parsed.data] : [];
  });
  return valid.slice(-MAX_CHECK_OVERRIDES);
}

const appliedSchema = z.object({
  version: z.literal(1),
  overridden: z.array(z.string()),
});

async function cachedResults(
  store: ArtifactStore,
  key: string,
  fingerprint: string,
): Promise<NamedCheckResult[] | undefined> {
  const text = await store.getText(key);
  if (text === undefined) return undefined;
  try {
    const parsed = cachedSchema.safeParse(JSON.parse(text));
    return parsed.success && parsed.data.fingerprint === fingerprint
      ? parsed.data.results
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The pull request's named checks for this run, with one batch when they haven't been judged at
 * this head for the current questions. Nothing when the base branch configures none that run.
 */
export async function prepareNamedChecks(
  deps: { store: ArtifactStore; log(message: string, fields?: Record<string, unknown>): void },
  prepared: PreparedReview,
  index: number,
): Promise<{ manifest?: ChecksManifest; batch?: { index: number; prompt: string } }> {
  const defined: DefinedCheck[] = [];
  for (const check of prepared.config.checks) {
    if (check.mode === "off") continue;
    defined.push({ name: check.name, instruction: check.instruction, mode: check.mode });
  }
  if (defined.length === 0) return {};
  const { pr, target } = prepared;
  const fingerprint = checksFingerprint(defined);
  const cacheKey = headKeys(
    `${target.owner}/${target.repo}`,
    target.number,
    pr.headSha,
  ).namedChecks;
  const cached = await cachedResults(deps.store, cacheKey, fingerprint);
  if (cached !== undefined) {
    deps.log("named checks reused", { checks: defined.length });
    return { manifest: { defined, results: cached } };
  }
  const prompt = buildNamedChecksPrompt({
    checks: defined.map((check) => ({ name: check.name, instruction: check.instruction })),
    prTitle: pr.title,
    mergeBase: prepared.mergeBase,
    headSha: pr.headSha,
    files: prepared.files.map((file) => ({ path: file.path, status: file.status })),
  });
  deps.log("named checks", { checks: defined.length });
  return { manifest: { defined, index }, batch: { index, prompt } };
}

/** The batch's results, when the output is a finished named-check batch. */
export async function readNamedCheckResults(
  store: ArtifactStore,
  runId: string,
  index: number,
): Promise<NamedCheckResult[] | undefined> {
  const text = await store.getText(runKeys(runId).batchOutput(index));
  if (text === undefined) return undefined;
  try {
    const parsed = z
      .object({
        index: z.number(),
        checks: namedChecksOutputSchema.optional(),
        error: z.string().optional(),
      })
      .safeParse(JSON.parse(text));
    if (!parsed.success || parsed.data.index !== index || parsed.data.error !== undefined) {
      return undefined;
    }
    return parsed.data.checks?.results;
  } catch {
    return undefined;
  }
}

/** Overrides recorded for the pull request. Empty when there are none or the object is bad. */
export async function readCheckOverrides(
  store: ArtifactStore,
  repo: string,
  prNumber: number,
): Promise<StoredCheckOverride[]> {
  const text = await store.getText(checkOverridesKey(repo, prNumber));
  if (text === undefined) return [];
  try {
    const parsed = overridesSchema.safeParse(JSON.parse(text));
    return parsed.success ? overrideRows(parsed.data.overrides) : [];
  } catch {
    return [];
  }
}

/**
 * Records an override, replacing an earlier one for the same check. Rows for checks the base
 * branch no longer defines (`defined`, its checks that aren't off) are dropped, so the object
 * never holds more than one row per defined check. Retries a raced write. Throws when it still
 * can't, so the command can say so.
 */
export async function saveCheckOverride(
  store: ArtifactStore,
  repo: string,
  prNumber: number,
  override: StoredCheckOverride,
  defined: readonly { name: string }[],
): Promise<void> {
  const names = new Set(defined.map((check) => check.name.toLowerCase()));
  const key = checkOverridesKey(repo, prNumber);
  for (let attempt = 0; attempt < 5; attempt++) {
    const current = await store.getTagged(key);
    let parsed: ReturnType<typeof overridesSchema.safeParse> | undefined;
    if (current !== undefined) {
      try {
        parsed = overridesSchema.safeParse(JSON.parse(current.text));
      } catch {
        parsed = undefined;
      }
    }
    const prior = parsed?.success === true ? overrideRows(parsed.data.overrides) : [];
    const overrides = [
      ...prior.filter(
        (row) =>
          names.has(row.name.toLowerCase()) &&
          row.name.toLowerCase() !== override.name.toLowerCase(),
      ),
      override,
    ].slice(-MAX_CHECK_OVERRIDES);
    const body = JSON.stringify({ version: 1, overrides });
    if (current === undefined) {
      if ((await store.createText(key, body)) !== undefined) return;
      continue;
    }
    if ((await store.replaceText(key, body, current.etag)) !== undefined) return;
  }
  throw new Error("The check override wasn't saved.");
}

/** Whether `results` answer every one of `defined`, so they can stand for the head. */
function answersAll(defined: readonly DefinedCheck[], results: readonly NamedCheckResult[]) {
  const answered = new Set(results.map((row) => row.name.toLowerCase()));
  return defined.every((check) => answered.has(check.name.toLowerCase()));
}

/** The names of the checks an override clears, sorted, as `namedChecksApplied` records them. */
function overriddenNames(settled: readonly SettledCheck[]): string[] {
  return settled
    .filter((check) => check.overridden)
    .map((check) => check.name)
    .toSorted();
}

/**
 * The run's settled checks for `finishReview`. A result made this run is kept for later runs at
 * this head, until the questions change, only when it answers every check: a partial one is
 * asked again. A batch that didn't finish leaves every check inconclusive, with the manifest's
 * note as the reason when it has one (a spend cap). Which checks an override cleared is recorded
 * for the head, for `overridesChanged`.
 */
export async function namedCheckReview(
  store: ArtifactStore,
  runId: string,
  prepared: PreparedReview,
  manifest: ChecksManifest,
): Promise<SettledCheck[]> {
  const { target, pr } = prepared;
  const repo = `${target.owner}/${target.repo}`;
  const head = headKeys(repo, target.number, pr.headSha);
  let results = manifest.results;
  if (results === undefined && manifest.index !== undefined) {
    results = await readNamedCheckResults(store, runId, manifest.index);
    if (results !== undefined && answersAll(manifest.defined, results)) {
      try {
        await store.putText(
          head.namedChecks,
          JSON.stringify({
            version: 1,
            fingerprint: checksFingerprint(manifest.defined),
            results,
          }),
        );
      } catch {
        // Not kept: the next run at this head asks again.
      }
    }
  }
  const overrides = await readCheckOverrides(store, repo, target.number);
  const settled = settleChecks(manifest.defined, results, overrides).map((check) =>
    results === undefined && manifest.note !== undefined
      ? { ...check, reason: manifest.note }
      : check,
  );
  try {
    await store.putText(
      head.namedChecksApplied,
      JSON.stringify({ version: 1, overridden: overriddenNames(settled) }),
    );
  } catch {
    // Not recorded: a claims-only run at this head decides again when any override applies.
  }
  return settled;
}

/**
 * Whether the PR's overrides now clear a different set of checks at this head than its last
 * posted decision counted (`namedChecksApplied`): then a claims-only run (NIC-1206) has a new
 * decision to post, though it has no claim to recheck. Only with a result reused for the head
 * (`manifest.results`); a run with a checks batch posts anyway. With nothing recorded, any
 * override that clears a check counts as a change.
 */
export async function overridesChanged(
  store: ArtifactStore,
  prepared: PreparedReview,
  manifest: ChecksManifest | undefined,
): Promise<boolean> {
  if (manifest?.results === undefined) return false;
  const { target, pr } = prepared;
  const repo = `${target.owner}/${target.repo}`;
  const overrides = await readCheckOverrides(store, repo, target.number);
  const now = overriddenNames(settleChecks(manifest.defined, manifest.results, overrides));
  let before: string[] = [];
  const text = await store.getText(headKeys(repo, target.number, pr.headSha).namedChecksApplied);
  if (text !== undefined) {
    try {
      const parsed = appliedSchema.safeParse(JSON.parse(text));
      if (parsed.success) before = parsed.data.overridden.toSorted();
    } catch {
      // Unreadable: taken as nothing applied.
    }
  }
  return JSON.stringify(now) !== JSON.stringify(before);
}
