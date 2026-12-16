/**
 * Structured CloudWatch EMF onboarding funnel telemetry (`NIC-1569`), aligned with
 * `@lgtmoose-cloud/billing` onboarding stages (`install`, `dashboard_sign_in`, `first_review`,
 * `first_accepted_finding`). Emits zero secrets and zero PII (no logins, emails, or repo names).
 */

export const ONBOARDING_FUNNEL_METRIC = "OnboardingFunnelEvent";
export const TIME_TO_FIRST_REVIEW_METRIC = "TimeToFirstReviewMs";

export const ONBOARDING_FUNNEL_STAGES = [
  "install",
  "dashboard_sign_in",
  "first_review",
  "first_accepted_finding",
] as const;

export type OnboardingFunnelStage = (typeof ONBOARDING_FUNNEL_STAGES)[number];

export interface OnboardingFunnelTelemetryInput {
  tenantId: string;
  stage: OnboardingFunnelStage;
  eventId: string;
  source: string;
  occurredAt?: Date | string;
  timeToFirstReviewMs?: number | undefined;
}

/**
 * Computes non-negative elapsed milliseconds from tenant install/creation to first review.
 * Returns `undefined` when either timestamp is missing or invalid.
 */
export function computeTimeToFirstReviewMs(
  installAt: Date | string | undefined,
  reviewAt: Date | string,
): number | undefined {
  if (installAt === undefined) return undefined;
  const installMs = installAt instanceof Date ? installAt.getTime() : Date.parse(installAt);
  const reviewMs = reviewAt instanceof Date ? reviewAt.getTime() : Date.parse(reviewAt);
  if (!Number.isFinite(installMs) || !Number.isFinite(reviewMs)) return undefined;
  return Math.max(0, Math.round(reviewMs - installMs));
}

function resolveOccurredDate(value: Date | string | undefined): Date {
  if (value === undefined) return new Date();
  return value instanceof Date ? value : new Date(value);
}

/**
 * Builds CloudWatch Embedded Metric Format + structured log fields for one onboarding funnel
 * transition without any PII or secret values.
 */
export function buildOnboardingFunnelLogFields(
  input: OnboardingFunnelTelemetryInput,
): Record<string, unknown> {
  const occurred = resolveOccurredDate(input.occurredAt);
  const timestamp = Number.isFinite(occurred.getTime()) ? occurred.getTime() : Date.now();
  const occurredAt = new Date(timestamp).toISOString();
  const timeToFirstReviewMs =
    input.timeToFirstReviewMs !== undefined && Number.isFinite(input.timeToFirstReviewMs)
      ? Math.max(0, Math.round(input.timeToFirstReviewMs))
      : undefined;

  const metrics: { Name: string; Unit: string }[] = [
    { Name: ONBOARDING_FUNNEL_METRIC, Unit: "Count" },
  ];
  if (timeToFirstReviewMs !== undefined) {
    metrics.push({ Name: TIME_TO_FIRST_REVIEW_METRIC, Unit: "Milliseconds" });
  }

  return {
    _aws: {
      Timestamp: timestamp,
      CloudWatchMetrics: [
        {
          Namespace: "LGTMoose",
          Dimensions: [["Stage", "Source"]],
          Metrics: metrics,
        },
      ],
    },
    Stage: input.stage,
    Source: input.source,
    [ONBOARDING_FUNNEL_METRIC]: 1,
    ...(timeToFirstReviewMs === undefined
      ? {}
      : { [TIME_TO_FIRST_REVIEW_METRIC]: timeToFirstReviewMs }),
    stage: input.stage,
    tenantId: input.tenantId,
    occurredAt,
    eventId: input.eventId,
    source: input.source,
    ...(timeToFirstReviewMs === undefined ? {} : { timeToFirstReviewMs }),
  };
}

/** Emits one onboarding funnel telemetry log line via the control logger (`emit`). */
export function emitOnboardingFunnelEvent(
  emit: (message: string, fields?: Record<string, unknown>) => void,
  input: OnboardingFunnelTelemetryInput,
): void {
  emit("onboarding funnel event", buildOnboardingFunnelLogFields(input));
}
