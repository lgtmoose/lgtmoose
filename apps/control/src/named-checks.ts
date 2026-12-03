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
import { z } from "zod";
import type { ArtifactStore } from "./ports.js";

/**
 * Named checks in the review workflow (NIC-1241).
 *
 * - **Prepare** (`prepareNamedChecks`), in the control task: reads `checks` from the repo config
 *   already taken from the base branch, reuses a result cached for this head while those
 *   questions are unchanged, and otherwise adds one sandbox batch.
 * - **The sandbox** runs it on the fast tier and writes pass, fail or inconclusive per check.
 * - **Post** (`namedCheckReview`) reads the result, keeps it for later runs at this head, applies
 *   overrides, and hands the settled rows to `finishReview`.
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

const overridesSchema = z.object({
  version: z.literal(1),
  overrides: z
    .array(
      z.object({
        name: z.string(),
        instruction: z.string(),
        login: z.string(),
      }),
    )
    .max(20),
});

export interface StoredCheckOverride {
  name: string;
  instruction: string;
  login: string;
}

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
    return parsed.success ? parsed.data.overrides : [];
  } catch {
    return [];
  }
}

/**
 * Records an override, replacing an earlier one for the same check. Retries a raced write.
 * Throws when it still can't, so the command can say so.
 */
export async function saveCheckOverride(
  store: ArtifactStore,
  repo: string,
  prNumber: number,
  override: StoredCheckOverride,
): Promise<void> {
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
    const prior = parsed?.success === true ? parsed.data.overrides : [];
    const overrides = [
      ...prior.filter((row) => row.name.toLowerCase() !== override.name.toLowerCase()),
      override,
    ];
    const body = JSON.stringify({ version: 1, overrides });
    if (current === undefined) {
      if ((await store.createText(key, body)) !== undefined) return;
      continue;
    }
    if ((await store.replaceText(key, body, current.etag)) !== undefined) return;
  }
  throw new Error("The check override wasn't saved.");
}

/**
 * The run's settled checks for `finishReview`. A result made this run is kept for later runs at
 * this head until the questions change. A batch that didn't finish leaves every check
 * inconclusive.
 */
export async function namedCheckReview(
  store: ArtifactStore,
  runId: string,
  prepared: PreparedReview,
  manifest: ChecksManifest,
): Promise<SettledCheck[]> {
  const { target, pr } = prepared;
  let results = manifest.results;
  if (results === undefined && manifest.index !== undefined) {
    results = await readNamedCheckResults(store, runId, manifest.index);
    if (results !== undefined) {
      try {
        await store.putText(
          headKeys(`${target.owner}/${target.repo}`, target.number, pr.headSha).namedChecks,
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
  const overrides = await readCheckOverrides(
    store,
    `${target.owner}/${target.repo}`,
    target.number,
  );
  return settleChecks(manifest.defined, results, overrides);
}
