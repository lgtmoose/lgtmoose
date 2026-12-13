/**
 * Cloud free-tier repository/PR size limits and abuse-guard telemetry constants (`NIC-1072`).
 *
 * Free plans (`trial` and `open_source`) enforce bounded PR and repository sizes before cloning or
 * invoking models, overridable per tenant via `tenants.limits`. Paid Cloud plans (`pro`,
 * `business`, `enterprise`) and `self_hosted` are unlimited by default.
 */

import { RETENTION_PLANS, type RetentionPlan } from "./retention.js";

export const ABUSE_GUARD_NAMESPACE = "LGTMoose";
export const ABUSE_GUARD_SCOPE = "abuse_guard";

export const FREE_TIER_MAX_CHANGED_FILES = 250;
export const FREE_TIER_MAX_CHANGED_LINES = 25_000;
export const FREE_TIER_MAX_REPO_SIZE_KB = 512_000;

export interface RepoSizeLimits {
  /** Maximum changed files allowed in a single pull request; undefined means unlimited. */
  maxChangedFiles?: number | undefined;
  /** Maximum changed lines (additions + deletions) allowed in a single PR; undefined means unlimited. */
  maxChangedLines?: number | undefined;
  /** Maximum base repository size in KB (`repository.size`); undefined means unlimited. */
  maxRepoSizeKb?: number | undefined;
}

export const FREE_TIER_SIZE_LIMITS: Readonly<Required<RepoSizeLimits>> = {
  maxChangedFiles: FREE_TIER_MAX_CHANGED_FILES,
  maxChangedLines: FREE_TIER_MAX_CHANGED_LINES,
  maxRepoSizeKb: FREE_TIER_MAX_REPO_SIZE_KB,
};

/** Plan defaults for repository & PR size limits (`self_hosted` and paid Cloud plans are unlimited). */
export const DEFAULT_REPO_SIZE_LIMITS: Readonly<Record<RetentionPlan, Readonly<RepoSizeLimits>>> = {
  trial: FREE_TIER_SIZE_LIMITS,
  open_source: FREE_TIER_SIZE_LIMITS,
  pro: {},
  business: {},
  enterprise: {},
  self_hosted: {},
};

function isKnownPlan(value: string): value is RetentionPlan {
  return (RETENTION_PLANS as readonly string[]).includes(value);
}

/** True for free Cloud plans subject to default repository & PR size caps. */
export function isFreeTierPlan(plan: string): boolean {
  return plan === "trial" || plan === "open_source";
}

function resolveLimitField(baseValue: number | undefined, override: unknown): number | undefined {
  if (override === null || override === false) return undefined;
  if (typeof override === "number" && Number.isFinite(override) && override > 0) {
    return Math.floor(override);
  }
  return baseValue;
}

/**
 * Resolves effective repository & PR size caps for `plan` with optional `tenants.limits`
 * overrides (`maxChangedFiles`, `maxChangedLines`, `maxRepoSizeKb`, or `sizeLimitsDisabled`).
 * `self_hosted` is always unlimited regardless of overrides.
 */
export function resolveRepoSizeLimits(
  plan: string,
  limits: Readonly<Record<string, unknown>> = {},
): RepoSizeLimits {
  const normalizedPlan: RetentionPlan = isKnownPlan(plan) ? plan : "trial";
  if (normalizedPlan === "self_hosted" || limits.sizeLimitsDisabled === true) {
    return {};
  }
  const base = DEFAULT_REPO_SIZE_LIMITS[normalizedPlan];
  const maxChangedFiles = resolveLimitField(base.maxChangedFiles, limits.maxChangedFiles);
  const maxChangedLines = resolveLimitField(base.maxChangedLines, limits.maxChangedLines);
  const maxRepoSizeKb = resolveLimitField(base.maxRepoSizeKb, limits.maxRepoSizeKb);
  return {
    ...(maxChangedFiles === undefined ? {} : { maxChangedFiles }),
    ...(maxChangedLines === undefined ? {} : { maxChangedLines }),
    ...(maxRepoSizeKb === undefined ? {} : { maxRepoSizeKb }),
  };
}

export interface RepoSizeMetrics {
  changedFiles?: number | undefined;
  changedLines?: number | undefined;
  repoSizeKb?: number | undefined;
}

export type RepoSizeViolationKind = "repo_size_kb" | "changed_files" | "changed_lines";

export interface RepoSizeViolation {
  kind: RepoSizeViolationKind;
  actual: number;
  limit: number;
}

function validNonNegativeNumber(value: number | undefined): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return undefined;
  return value;
}

/**
 * Checks `metrics` against `limits`, returning the first violated cap or `undefined` if all
 * known metrics are within limits.
 */
export function checkRepoSizeLimits(
  limits: RepoSizeLimits,
  metrics: RepoSizeMetrics,
): RepoSizeViolation | undefined {
  const repoSizeKb = validNonNegativeNumber(metrics.repoSizeKb);
  if (
    limits.maxRepoSizeKb !== undefined &&
    repoSizeKb !== undefined &&
    repoSizeKb > limits.maxRepoSizeKb
  ) {
    return { kind: "repo_size_kb", actual: repoSizeKb, limit: limits.maxRepoSizeKb };
  }
  const changedFiles = validNonNegativeNumber(metrics.changedFiles);
  if (
    limits.maxChangedFiles !== undefined &&
    changedFiles !== undefined &&
    changedFiles > limits.maxChangedFiles
  ) {
    return { kind: "changed_files", actual: changedFiles, limit: limits.maxChangedFiles };
  }
  const changedLines = validNonNegativeNumber(metrics.changedLines);
  if (
    limits.maxChangedLines !== undefined &&
    changedLines !== undefined &&
    changedLines > limits.maxChangedLines
  ) {
    return { kind: "changed_lines", actual: changedLines, limit: limits.maxChangedLines };
  }
  return undefined;
}
