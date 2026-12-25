import { NAMED_CHECK_LIMITS } from "@lgtmoose/config";
import {
  CHECK_UNFINISHED,
  checksFingerprint,
  namedChecksOutputSchema,
  settleChecks,
  type CheckResult,
  type DefinedCheck,
  type NamedCheckResult,
  type SettledCheck,
} from "@lgtmoose/core";
import { headKeys, runKeys, type PreparedReview } from "@lgtmoose/pipeline";
import { buildNamedChecksPrompt } from "@lgtmoose/roles";
import { z } from "zod";
import type { ArtifactStore, RunRecord, RunStore } from "./ports.js";

/**
 * Named checks in the review workflow (NIC-1241).
 *
 * - **Prepare** (`prepareNamedChecks`), in the control task: reads `checks` from the repo config
 *   already taken from the base branch, reuses a complete result cached for this head while the
 *   questions, the merge base and the base ref are unchanged (never for a full review), and
 *   otherwise adds one sandbox batch.
 * - **The sandbox** runs it on the fast tier and writes pass, fail or inconclusive per check.
 * - **Post** (`namedCheckReview`) reads the result, keeps a complete one for later runs at this
 *   head, applies overrides, and hands the settled rows to `finishReview`. Once the decision is
 *   posted, `recordNamedCheckDecision` stores what it settled.
 * - **`override`** records an override in the database (`NamedCheckStore`), where it doesn't
 *   expire with the artifact bucket's objects. On a reviewed head it asks for a claims-only run,
 *   which decides again when the head's last decision is out of date (`overridesChanged`): an
 *   override it doesn't reflect, or a check the base branch added or changed since (with no
 *   decision rows at the head, any check the base asks).
 */

/** The longest the named-check batch may take: it reads the pull request's change once. */
export const NAMED_CHECKS_TIMEOUT_MS = 5 * 60_000;

/** What the summary says when a spend cap kept the batch from running. */
export const CHECK_SPEND_CAP_NOTE = "Not checked: a spend cap was reached.";

/** The most overrides kept for a pull request: one per check the config may define. */
export const MAX_CHECK_OVERRIDES = NAMED_CHECK_LIMITS.checks;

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

/** An override as stored: the check, the instruction and mode it was given for, and who. */
export interface StoredCheckOverride {
  name: string;
  instruction: string;
  mode: "warning" | "error";
  login: string;
}

/** One check as a posted decision settled it. */
export interface DecidedCheck {
  headSha: string;
  /** The base its checks were asked against (`baseOf`): the merge base and base branch. */
  base: string;
  name: string;
  instruction: string;
  mode: "warning" | "error";
  result: CheckResult;
  overridden: boolean;
  /** The run that posted the decision, as read back. Undefined when it isn't known. */
  runId?: string;
}

/**
 * Overrides and the last posted decision's checks, per pull request (`repo` is `owner/name`, in
 * any case). Kept in the database: the artifact bucket's objects expire.
 */
export interface NamedCheckStore {
  /** The PR's overrides, at most `MAX_CHECK_OVERRIDES`, the newest last. */
  overrides(repo: string, prNumber: number): Promise<StoredCheckOverride[]>;
  /**
   * Records an override, replacing an earlier one for the same check, and drops those for checks
   * `defined` (every check the base branch defines, turned off or not) no longer has. One turned
   * off keeps its override: it applies again once the check is back with the same question and
   * mode.
   */
  saveOverride(
    repo: string,
    prNumber: number,
    override: StoredCheckOverride,
    defined: readonly { name: string }[],
  ): Promise<void>;
  /** The checks as the PR's last posted decision settled them. */
  decided(repo: string, prNumber: number): Promise<DecidedCheck[]>;
  /**
   * Replaces the PR's decided checks with a decision `runId` just posted, unless the rows stored
   * came from a run that started after it: a newer run's decision is never replaced by an older
   * run's late one.
   */
  recordDecision(
    repo: string,
    prNumber: number,
    checks: readonly DecidedCheck[],
    runId?: string,
  ): Promise<void>;
}

/** A `NamedCheckStore` in memory, for tests and local runs without a database. */
export function memoryNamedCheckStore(): NamedCheckStore & {
  rows: Map<string, StoredCheckOverride[]>;
  decisions: Map<string, DecidedCheck[]>;
} {
  const rows = new Map<string, StoredCheckOverride[]>();
  const decisions = new Map<string, DecidedCheck[]>();
  const key = (repo: string, prNumber: number) => `${repo.toLowerCase()}#${prNumber}`;
  return {
    rows,
    decisions,
    overrides: async (repo, prNumber) =>
      (rows.get(key(repo, prNumber)) ?? []).slice(-MAX_CHECK_OVERRIDES),
    async saveOverride(repo, prNumber, override, defined) {
      const names = new Set(defined.map((check) => check.name.toLowerCase()));
      const prior = rows.get(key(repo, prNumber)) ?? [];
      rows.set(key(repo, prNumber), [
        ...prior.filter((row) => names.has(row.name) && row.name !== override.name.toLowerCase()),
        { ...override, name: override.name.toLowerCase() },
      ]);
    },
    decided: async (repo, prNumber) => decisions.get(key(repo, prNumber)) ?? [],
    // In memory, runs have no start times: the last write wins.
    async recordDecision(repo, prNumber, checks, runId) {
      decisions.set(
        key(repo, prNumber),
        checks.map((check) => (runId === undefined ? check : { ...check, runId })),
      );
    },
  };
}

const cachedSchema = z.object({
  version: z.literal(1),
  fingerprint: z.string(),
  results: namedChecksOutputSchema.shape.results,
});

/**
 * What a cached result stands for: the questions (names and instructions, not modes), and the
 * merge base and base branch they were asked against. A result for the same questions on
 * another base isn't reused. One whose checks only changed mode is: `overridesChanged` then
 * finds the head's decision out of date, and the run posts a new one.
 */
function cacheFingerprint(defined: readonly DefinedCheck[], prepared: PreparedReview): string {
  return JSON.stringify({
    checks: checksFingerprint(defined),
    mergeBase: prepared.mergeBase,
    baseRef: prepared.pr.baseRef,
  });
}

/** The base a run's checks are asked against: its merge base and base branch. */
export function baseOf(prepared: PreparedReview): string {
  return JSON.stringify({ mergeBase: prepared.mergeBase, baseRef: prepared.pr.baseRef });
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
 * this head for the current questions and base. A full review (`full`) always asks again.
 * Nothing when the base branch configures none that run.
 */
export async function prepareNamedChecks(
  deps: { store: ArtifactStore; log(message: string, fields?: Record<string, unknown>): void },
  prepared: PreparedReview,
  index: number,
  options: { full?: boolean } = {},
): Promise<{ manifest?: ChecksManifest; batch?: { index: number; prompt: string } }> {
  const defined: DefinedCheck[] = [];
  for (const check of prepared.config.checks) {
    if (check.mode === "off") continue;
    defined.push({ name: check.name, instruction: check.instruction, mode: check.mode });
  }
  if (defined.length === 0) return {};
  const { pr, target } = prepared;
  const cacheKey = headKeys(
    `${target.owner}/${target.repo}`,
    target.number,
    pr.headSha,
  ).namedChecks;
  const cached =
    options.full === true
      ? undefined
      : await cachedResults(deps.store, cacheKey, cacheFingerprint(defined, prepared));
  if (cached !== undefined) {
    deps.log("named checks reused", { checks: defined.length });
    return { manifest: { defined, results: cached } };
  }
  const prompt = buildNamedChecksPrompt({
    checks: defined.map((check) => ({ name: check.name, instruction: check.instruction })),
    prTitle: pr.title,
    mergeBase: prepared.mergeBase,
    headSha: pr.headSha,
    // The whole PR, though an incremental review plans only what moved since and a claims-only
    // run nothing: each check is a question about the whole pull request.
    files: (prepared.prFiles ?? prepared.files).map((file) => ({
      path: file.path,
      status: file.status,
    })),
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

/** Whether `results` answer every one of `defined`, so they can stand for the head. */
function answersAll(defined: readonly DefinedCheck[], results: readonly NamedCheckResult[]) {
  const answered = new Set(results.map((row) => row.name.toLowerCase()));
  return defined.every((check) => answered.has(check.name.toLowerCase()));
}

const repoOf = (prepared: PreparedReview) => `${prepared.target.owner}/${prepared.target.repo}`;

/** The reason a check settled from the head's last decision gives. */
export const CHECK_FROM_LAST_DECISION = "As this commit's last decision settled it.";

/**
 * The run's settled checks for `finishReview`. A result made this run is kept for later runs at
 * this head, until the questions or the base change, only when it answers every check: a partial
 * one is asked again. A batch that didn't finish leaves every check inconclusive, with the
 * manifest's note as the reason when it has one (a spend cap). Without a `NamedCheckStore`, no
 * override applies.
 *
 * A claims-only run (`claimsOnly`, NIC-1206) only decides again: a check its batch didn't answer
 * (the batch failed, answered part, or a spend cap left it out) takes the result the head's last
 * posted decision gave it, when that decision asked the same question against the same base, in
 * whatever mode (the model never sees it: the result stands, counted in the mode asked now).
 * Only a check with no such result is inconclusive, so a failed batch can't turn an approved
 * head into one that asks for changes.
 */
export async function namedCheckReview(
  store: ArtifactStore,
  checks: NamedCheckStore | undefined,
  runId: string,
  prepared: PreparedReview,
  manifest: ChecksManifest,
  options: { claimsOnly?: boolean } = {},
): Promise<SettledCheck[]> {
  const { target, pr } = prepared;
  let results = manifest.results;
  if (results === undefined && manifest.index !== undefined) {
    results = await readNamedCheckResults(store, runId, manifest.index);
    if (results !== undefined && answersAll(manifest.defined, results)) {
      try {
        await store.putText(
          headKeys(repoOf(prepared), target.number, pr.headSha).namedChecks,
          JSON.stringify({
            version: 1,
            fingerprint: cacheFingerprint(manifest.defined, prepared),
            results,
          }),
        );
      } catch {
        // Not kept: the next run at this head asks again.
      }
    }
  }
  const overrides = (await checks?.overrides(repoOf(prepared), target.number)) ?? [];
  const answered = new Set((results ?? []).map((row) => row.name.toLowerCase()));
  const fromDecision: NamedCheckResult[] = [];
  if (
    options.claimsOnly === true &&
    checks !== undefined &&
    !answersAll(manifest.defined, results ?? [])
  ) {
    // That decision's rows at this head, asked against the same base: one made before the PR
    // was retargeted, or before its merge base moved, answered another question.
    const base = baseOf(prepared);
    const decided = (await checks.decided(repoOf(prepared), target.number)).filter(
      (check) => check.headSha === pr.headSha && check.base === base,
    );
    for (const check of manifest.defined) {
      if (answered.has(check.name)) continue;
      const row = decided.find(
        (candidate) => candidate.name === check.name && candidate.instruction === check.instruction,
      );
      if (row !== undefined) {
        fromDecision.push({
          name: check.name,
          result: row.result,
          reason: CHECK_FROM_LAST_DECISION,
        });
      }
    }
  }
  const settledFrom = fromDecision.length === 0 ? results : [...(results ?? []), ...fromDecision];
  // A check the batch didn't finish, and no decision settled: the manifest's note (a spend cap),
  // or that it didn't finish, though another check took the head's last decision.
  return settleChecks(manifest.defined, settledFrom, overrides).map((check) =>
    results === undefined &&
    !answered.has(check.name) &&
    !fromDecision.some((row) => row.name === check.name)
      ? { ...check, reason: manifest.note ?? CHECK_UNFINISHED }
      : check,
  );
}

/**
 * Whether the decision stored at the run's head is the last one made there, so `namedCheckReview`
 * may fall back on it (NIC-2408). Recording one can fail once it's posted, and so can the run
 * before that: the rows are then an earlier decision's, whose pass the later one may have failed.
 * So any later run there that failed or was superseded stops the fallback, also one that decided
 * nothing (it only made a verification plan, say): an `error` check then asks for changes until
 * a `full review` gets it answered, or `review` if a spend cap left it out. False when the run
 * that made the decision isn't known.
 */
export async function lastDecisionStands(
  checks: NamedCheckStore | undefined,
  runs: Pick<RunStore, "decidedSince">,
  prepared: PreparedReview,
  run: Pick<RunRecord, "runId" | "pullRequestId">,
): Promise<boolean> {
  const { headSha } = prepared.pr;
  const rows = (await checks?.decided(repoOf(prepared), prepared.target.number)) ?? [];
  const runId = rows.find((row) => row.headSha === headSha)?.runId;
  if (runId === undefined || runs.decidedSince === undefined) return false;
  return !(await runs.decidedSince(run.pullRequestId, headSha, runId, run.runId));
}

/**
 * Stores the checks a decision settled, once it's posted (or recorded, in shadow mode): what
 * `override` and `overridesChanged` read. A run that fails, goes stale or is superseded before
 * then records nothing, and a run older than the one whose decision is stored replaces nothing.
 */
export async function recordNamedCheckDecision(
  checks: NamedCheckStore | undefined,
  prepared: PreparedReview,
  manifest: ChecksManifest,
  settled: readonly SettledCheck[],
  runId?: string,
): Promise<void> {
  if (checks === undefined) return;
  const instructions = new Map(manifest.defined.map((check) => [check.name, check.instruction]));
  await checks.recordDecision(
    repoOf(prepared),
    prepared.target.number,
    settled.map((check) => ({
      headSha: prepared.pr.headSha,
      base: baseOf(prepared),
      name: check.name,
      instruction: instructions.get(check.name) ?? "",
      mode: check.mode,
      result: check.result,
      overridden: check.overridden,
    })),
    runId,
  );
}

/**
 * Whether `overrides` would clear a different set of the checks the PR's last decision at
 * `headSha` settled than that decision did: a check it didn't count as overridden that one now
 * clears (its instruction and mode the same, and not a pass), or one it did that none clears now.
 * Only checks the base branch still asks (`current`, those not off) count: one it turned off or
 * removed since doesn't. A check it asks that the decision didn't ask in that form (one the base
 * branch added or changed since: a new instruction or mode) is a change too, overrides or not:
 * that decision is out of date.
 *
 * So with no rows at that head, any check the base asks counts: the head's decision asked no
 * checks (it was made before the base added them; an empty decision stores no rows), or it was
 * posted but not recorded, and an earlier head's result says nothing about this one. Once a run
 * records its decision, its rows match the checks it asked, so this settles. `review`, `override`
 * and a claims-only run's prepare (`overridesChanged`) all decide by this rule, so `review` never
 * queues a run prepare turns away as having nothing to recheck. Prepare can still turn it away
 * for the spend cap, when the cap leaves out the checks batch a changed check needs.
 */
export function decisionChangedBy(
  decided: readonly DecidedCheck[],
  overrides: readonly StoredCheckOverride[],
  headSha: string,
  current: readonly { name: string; instruction: string; mode: string }[],
): boolean {
  const asked = (check: { name: string; instruction: string; mode: string }) =>
    current.some(
      (now) =>
        now.name.toLowerCase() === check.name.toLowerCase() &&
        now.instruction === check.instruction &&
        now.mode === check.mode,
    );
  const atHead = decided.filter((check) => check.headSha === headSha);
  // A check the base branch added or changed since the head's decision (with no rows at the
  // head, any check it asks): that decision is out of date, and a claims-only run decides again
  // (asking it again for a new instruction, which the head's kept result no longer matches; a
  // new mode alone reuses that result). One it turned off or removed doesn't count.
  const unasked = current.some(
    (now) =>
      !atHead.some(
        (check) =>
          check.name.toLowerCase() === now.name.toLowerCase() &&
          check.instruction === now.instruction &&
          check.mode === now.mode,
      ),
  );
  if (unasked) return true;
  return atHead.filter(asked).some((check) => {
    const clears =
      check.result !== "pass" &&
      overrides.some(
        (override) =>
          override.name.toLowerCase() === check.name &&
          override.instruction === check.instruction &&
          override.mode === check.mode,
      );
    return clears !== check.overridden;
  });
}

/**
 * Whether the head's last posted decision is out of date for the named checks: an override it
 * doesn't reflect, or a check the base branch added or changed since (with no decision rows at
 * the head, any check the base asks). Then a claims-only run (NIC-1206) has a new decision to
 * post, though it has no claim to recheck. Only with a result reused for the head
 * (`manifest.results`); a run with a checks batch posts anyway. Decided by `decisionChangedBy`,
 * against the run's checks, the same rule `review` uses.
 */
export async function overridesChanged(
  checks: NamedCheckStore | undefined,
  prepared: PreparedReview,
  manifest: ChecksManifest | undefined,
): Promise<boolean> {
  if (checks === undefined || manifest?.results === undefined) return false;
  const repo = repoOf(prepared);
  return decisionChangedBy(
    await checks.decided(repo, prepared.target.number),
    await checks.overrides(repo, prepared.target.number),
    prepared.pr.headSha,
    manifest.defined,
  );
}
