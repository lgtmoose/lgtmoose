/**
 * Cloud data-retention windows and per-environment CloudWatch log retention (`NIC-1070`).
 *
 * Code-bearing S3 artifacts (`checkouts/`, `runs/`, `inputs/`, `transcripts/`, `batches/`,
 * `handoffs/`, `credentials/handoffs/`, `verify/`) expire strictly within 24–72 hours for Cloud
 * tenants based on plan tier, while self-hosted deployments keep `30` days (`720` hours).
 */

export const CLOUD_MIN_CODE_ARTIFACT_RETENTION_HOURS = 24;
export const CLOUD_MAX_CODE_ARTIFACT_RETENTION_HOURS = 72;
export const SELF_HOSTED_CODE_ARTIFACT_RETENTION_HOURS = 30 * 24;

export const RETENTION_PLANS = [
  "trial",
  "open_source",
  "pro",
  "business",
  "enterprise",
  "self_hosted",
] as const;

export type RetentionPlan = (typeof RETENTION_PLANS)[number];

/**
 * Default code-bearing artifact retention window (hours) by tenant plan:
 * - `enterprise` / `business`: 24h
 * - `pro`: 48h
 * - `trial` / `open_source`: 72h (maximum Cloud retention backstop)
 * - `self_hosted`: 720h (30 days)
 */
export const CODE_ARTIFACT_RETENTION_HOURS: Readonly<Record<RetentionPlan, number>> = {
  enterprise: 24,
  business: 24,
  pro: 48,
  trial: 72,
  open_source: 72,
  self_hosted: SELF_HOSTED_CODE_ARTIFACT_RETENTION_HOURS,
};

/** Valid CloudWatch Logs `RetentionDays` integer day values accepted by AWS CloudFormation. */
export const SUPPORTED_LOG_RETENTION_DAYS = [
  1, 3, 5, 7, 14, 30, 60, 90, 120, 150, 180, 365, 400, 545, 731, 1096, 1827, 2192, 2557, 2922, 3288,
  3653,
] as const;

export type SupportedLogRetentionDays = (typeof SUPPORTED_LOG_RETENTION_DAYS)[number];

function isRetentionPlan(value: string): value is RetentionPlan {
  return (RETENTION_PLANS as readonly string[]).includes(value);
}

/**
 * Resolves effective code-bearing artifact retention window in hours for `plan` and optional
 * `tenants.limits.artifactRetentionHours`. All Cloud plans remain strictly clamped to `[24, 72]`.
 */
export function codeArtifactRetentionHours(
  plan: string,
  limits: Readonly<Record<string, unknown>> = {},
): number {
  const normalizedPlan: RetentionPlan = isRetentionPlan(plan) ? plan : "trial";
  if (normalizedPlan === "self_hosted") {
    return SELF_HOSTED_CODE_ARTIFACT_RETENTION_HOURS;
  }
  const baseHours = CODE_ARTIFACT_RETENTION_HOURS[normalizedPlan];
  const rawOverride = limits.artifactRetentionHours;
  const candidate =
    typeof rawOverride === "number" && Number.isFinite(rawOverride) && rawOverride > 0
      ? Math.round(rawOverride)
      : baseHours;
  return Math.min(
    CLOUD_MAX_CODE_ARTIFACT_RETENTION_HOURS,
    Math.max(CLOUD_MIN_CODE_ARTIFACT_RETENTION_HOURS, candidate),
  );
}

/** Returns the cutoff `Date`: objects with `LastModified <= cutoff` are eligible for deletion. */
export function codeArtifactCutoffDate(
  plan: string,
  now: Date = new Date(),
  limits: Readonly<Record<string, unknown>> = {},
): Date {
  const hours = codeArtifactRetentionHours(plan, limits);
  return new Date(now.getTime() - hours * 3_600 * 1000);
}
