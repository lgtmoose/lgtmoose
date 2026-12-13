import { ABUSE_GUARD_NAMESPACE, ABUSE_GUARD_SCOPE } from "@lgtmoose/config";

/**
 * Multi-tenant Cloud webhook abuse guard (`NIC-1072`):
 * - Per-installation sliding-window rate limiter (`CLOUD_WEBHOOK_INSTALL_RATE_PER_MIN`, default 120/min)
 * - Spam installation / account blocklist (`CLOUD_BLOCKED_INSTALLATION_IDS`, `CLOUD_BLOCKED_ACCOUNT_LOGINS`)
 * - Excessive single-delivery repository onboarding cap (`CLOUD_MAX_INSTALL_REPOS_PER_EVENT`, default 500)
 *
 * Self-hosted deployments (`cloudInstallations !== true`) never invoke this guard.
 */

export const DEFAULT_CLOUD_WEBHOOK_INSTALL_RATE_PER_MIN = 120;
export const DEFAULT_CLOUD_MAX_INSTALL_REPOS_PER_EVENT = 500;
const RATE_LIMIT_WINDOW_MS = 60_000;
const MAX_TRACKED_INSTALLATIONS = 10_000;
const SLIDING_WINDOW_LOG_MAX_LIMIT = 2_000;

export type SpamBlockReason =
  "blocked_installation" | "blocked_account" | "excessive_installation_repos";

export interface CloudAbuseGuardConfig {
  /** Maximum verified webhook deliveries per installation per minute (`CLOUD_WEBHOOK_INSTALL_RATE_PER_MIN`). */
  ratePerMin?: number | undefined;
  /** Blocked numeric GitHub App installation IDs (`CLOUD_BLOCKED_INSTALLATION_IDS`). */
  blockedInstallationIds?: Iterable<number> | undefined;
  /** Blocked GitHub account/org logins, compared case-insensitively (`CLOUD_BLOCKED_ACCOUNT_LOGINS`). */
  blockedAccountLogins?: Iterable<string> | undefined;
  /** Maximum repositories allowed in a single installation event (`CLOUD_MAX_INSTALL_REPOS_PER_EVENT`). */
  maxInstallReposPerEvent?: number | undefined;
  /** Rate-limiter window duration in ms (defaults to 60_000). */
  windowMs?: number | undefined;
  /** Maximum tracked installation buckets held in memory (defaults to 10_000). */
  maxTrackedInstallations?: number | undefined;
}

export interface ParsedCloudAbuseGuardConfig {
  ratePerMin: number;
  blockedInstallationIds: ReadonlySet<number>;
  blockedAccountLogins: ReadonlySet<string>;
  maxInstallReposPerEvent: number;
  windowMs: number;
  maxTrackedInstallations: number;
}

export interface WebhookAbuseContext {
  installationId?: number | undefined;
  accountLogin?: string | undefined;
  repoCount?: number | undefined;
}

export type AbuseCheckResult =
  | { allowed: true }
  | {
      allowed: false;
      kind: "spam";
      reason: SpamBlockReason;
      installationId?: number | undefined;
      repoCount?: number | undefined;
    }
  | {
      allowed: false;
      kind: "rate_limit";
      installationId: number;
      retryAfterSeconds: number;
      limitPerMin: number;
    };

export interface GatewayAbuseGuard {
  check(input: {
    event: string;
    installationId?: number | undefined;
    accountLogin?: string | undefined;
    repoCount?: number | undefined;
    now: Date;
  }): AbuseCheckResult;
}

function parsePositiveIntEnv(raw: string | undefined, fallback: number): number {
  const trimmed = raw?.trim();
  if (trimmed === undefined || trimmed === "") return fallback;
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) return fallback;
  return parsed;
}

function parseInstallationIdsEnv(raw: string | undefined): Set<number> {
  const ids = new Set<number>();
  if (raw === undefined) return ids;
  for (const part of raw.split(",")) {
    const trimmed = part.trim();
    if (trimmed === "") continue;
    const parsed = Number(trimmed);
    if (Number.isSafeInteger(parsed) && parsed > 0) ids.add(parsed);
  }
  return ids;
}

function parseAccountLoginsEnv(raw: string | undefined): Set<string> {
  const logins = new Set<string>();
  if (raw === undefined) return logins;
  for (const part of raw.split(",")) {
    const normalized = part.trim().toLowerCase();
    if (normalized !== "") logins.add(normalized);
  }
  return logins;
}

/** Reads Cloud webhook abuse-guard settings from environment variables with safe defaults. */
export function readCloudAbuseGuardConfig(
  env: Readonly<Record<string, string | undefined>> = process.env,
): ParsedCloudAbuseGuardConfig {
  return {
    ratePerMin: parsePositiveIntEnv(
      env.CLOUD_WEBHOOK_INSTALL_RATE_PER_MIN,
      DEFAULT_CLOUD_WEBHOOK_INSTALL_RATE_PER_MIN,
    ),
    blockedInstallationIds: parseInstallationIdsEnv(env.CLOUD_BLOCKED_INSTALLATION_IDS),
    blockedAccountLogins: parseAccountLoginsEnv(env.CLOUD_BLOCKED_ACCOUNT_LOGINS),
    maxInstallReposPerEvent: parsePositiveIntEnv(
      env.CLOUD_MAX_INSTALL_REPOS_PER_EVENT,
      DEFAULT_CLOUD_MAX_INSTALL_REPOS_PER_EVENT,
    ),
    windowMs: RATE_LIMIT_WINDOW_MS,
    maxTrackedInstallations: MAX_TRACKED_INSTALLATIONS,
  };
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

function positiveInt(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) return undefined;
  return value;
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * Extracts `installationId`, `accountLogin`, and installation `repoCount` from a verified GitHub
 * webhook payload without logging or persisting payload contents.
 */
export function extractWebhookAbuseContext(event: string, payload: unknown): WebhookAbuseContext {
  const body = asRecord(payload);
  if (body === undefined) return {};
  const installation = asRecord(body.installation);
  const installationId = positiveInt(installation?.id);
  const installAccount = asRecord(installation?.account);
  const repoOwner = asRecord(asRecord(body.repository)?.owner);
  const org = asRecord(body.organization);
  const accountLogin =
    nonEmptyString(installAccount?.login) ??
    nonEmptyString(repoOwner?.login) ??
    nonEmptyString(org?.login);
  const action = nonEmptyString(body.action);

  let repoCount: number | undefined;
  if (event === "installation" && action !== "deleted" && action !== "suspend") {
    if (Array.isArray(body.repositories)) repoCount = body.repositories.length;
  } else if (event === "installation_repositories" && action !== "removed") {
    if (Array.isArray(body.repositories_added)) repoCount = body.repositories_added.length;
  }

  return {
    ...(installationId === undefined ? {} : { installationId }),
    ...(accountLogin === undefined ? {} : { accountLogin }),
    ...(repoCount === undefined ? {} : { repoCount }),
  };
}

function normalizePositiveInt(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value) || value < 1) return fallback;
  return Math.floor(value);
}

/**
 * Creates an in-memory per-installation webhook rate limiter and spam-install guard for Cloud mode.
 */
export function createCloudAbuseGuard(config: CloudAbuseGuardConfig = {}): GatewayAbuseGuard {
  const ratePerMin = normalizePositiveInt(
    config.ratePerMin,
    DEFAULT_CLOUD_WEBHOOK_INSTALL_RATE_PER_MIN,
  );
  const maxInstallReposPerEvent = normalizePositiveInt(
    config.maxInstallReposPerEvent,
    DEFAULT_CLOUD_MAX_INSTALL_REPOS_PER_EVENT,
  );
  const windowMs = normalizePositiveInt(config.windowMs, RATE_LIMIT_WINDOW_MS);
  const maxTrackedInstallations = normalizePositiveInt(
    config.maxTrackedInstallations,
    MAX_TRACKED_INSTALLATIONS,
  );

  const blockedInstallationIds = new Set<number>();
  for (const id of config.blockedInstallationIds ?? []) {
    if (Number.isSafeInteger(id) && id > 0) blockedInstallationIds.add(id);
  }
  const blockedAccountLogins = new Set<string>();
  for (const login of config.blockedAccountLogins ?? []) {
    const normalized = login.trim().toLowerCase();
    if (normalized !== "") blockedAccountLogins.add(normalized);
  }

  const slidingBuckets = new Map<number, number[]>();
  const fixedBuckets = new Map<number, { windowStartMs: number; count: number }>();

  const pruneSliding = (nowMs: number) => {
    const cutoff = nowMs - windowMs;
    for (const [id, timestamps] of slidingBuckets) {
      const active = timestamps.filter((t) => t > cutoff);
      if (active.length === 0) {
        slidingBuckets.delete(id);
      } else if (active.length !== timestamps.length) {
        slidingBuckets.set(id, active);
      }
    }
    while (slidingBuckets.size > maxTrackedInstallations) {
      const oldestKey = slidingBuckets.keys().next().value;
      if (oldestKey === undefined) break;
      slidingBuckets.delete(oldestKey);
    }
  };

  const pruneFixed = (nowMs: number) => {
    for (const [id, bucket] of fixedBuckets) {
      if (nowMs - bucket.windowStartMs >= windowMs) {
        fixedBuckets.delete(id);
      }
    }
    while (fixedBuckets.size > maxTrackedInstallations) {
      const oldestKey = fixedBuckets.keys().next().value;
      if (oldestKey === undefined) break;
      fixedBuckets.delete(oldestKey);
    }
  };

  const checkRateLimit = (installationId: number, nowMs: number): AbuseCheckResult => {
    if (ratePerMin <= SLIDING_WINDOW_LOG_MAX_LIMIT) {
      const cutoff = nowMs - windowMs;
      const existing = slidingBuckets.get(installationId) ?? [];
      const active = existing.filter((t) => t > cutoff);
      if (active.length >= ratePerMin) {
        slidingBuckets.delete(installationId);
        slidingBuckets.set(installationId, active);
        const oldest = active[0] ?? nowMs;
        const retryAfterMs = Math.max(1000, oldest + windowMs - nowMs);
        return {
          allowed: false,
          kind: "rate_limit",
          installationId,
          retryAfterSeconds: Math.max(1, Math.ceil(retryAfterMs / 1000)),
          limitPerMin: ratePerMin,
        };
      }
      active.push(nowMs);
      slidingBuckets.delete(installationId);
      slidingBuckets.set(installationId, active);
      if (slidingBuckets.size > maxTrackedInstallations) pruneSliding(nowMs);
      return { allowed: true };
    }

    const current = fixedBuckets.get(installationId);
    let bucket = current;
    if (bucket === undefined || nowMs - bucket.windowStartMs >= windowMs) {
      bucket = { windowStartMs: nowMs, count: 0 };
    }
    if (bucket.count >= ratePerMin) {
      fixedBuckets.delete(installationId);
      fixedBuckets.set(installationId, bucket);
      const retryAfterMs = Math.max(1000, bucket.windowStartMs + windowMs - nowMs);
      return {
        allowed: false,
        kind: "rate_limit",
        installationId,
        retryAfterSeconds: Math.max(1, Math.ceil(retryAfterMs / 1000)),
        limitPerMin: ratePerMin,
      };
    }
    bucket.count += 1;
    fixedBuckets.delete(installationId);
    fixedBuckets.set(installationId, bucket);
    if (fixedBuckets.size > maxTrackedInstallations) pruneFixed(nowMs);
    return { allowed: true };
  };

  return {
    check({ installationId, accountLogin, repoCount, now }) {
      if (installationId !== undefined && blockedInstallationIds.has(installationId)) {
        return {
          allowed: false,
          kind: "spam",
          reason: "blocked_installation",
          installationId,
        };
      }
      if (
        accountLogin !== undefined &&
        blockedAccountLogins.has(accountLogin.trim().toLowerCase())
      ) {
        return {
          allowed: false,
          kind: "spam",
          reason: "blocked_account",
          ...(installationId === undefined ? {} : { installationId }),
        };
      }
      if (repoCount !== undefined && repoCount > maxInstallReposPerEvent) {
        return {
          allowed: false,
          kind: "spam",
          reason: "excessive_installation_repos",
          ...(installationId === undefined ? {} : { installationId }),
          repoCount,
        };
      }
      if (installationId !== undefined) {
        const nowMs = Number.isFinite(now.getTime()) ? now.getTime() : Date.now();
        return checkRateLimit(installationId, nowMs);
      }
      return { allowed: true };
    },
  };
}

/** Builds structured CloudWatch EMF payload for `GatewayInstallationRateLimited` without PII or secrets. */
export function buildGatewayRateLimitedEmf(input: {
  event: string;
  deliveryId: string;
  installationId: number;
  retryAfterSeconds: number;
  limitPerMin: number;
  now: Date;
}): Record<string, unknown> {
  return {
    _aws: {
      Timestamp: input.now.getTime(),
      CloudWatchMetrics: [
        {
          Namespace: ABUSE_GUARD_NAMESPACE,
          Dimensions: [["Scope"]],
          Metrics: [{ Name: "GatewayInstallationRateLimited", Unit: "Count" }],
        },
      ],
    },
    Scope: ABUSE_GUARD_SCOPE,
    GatewayInstallationRateLimited: 1,
    event: input.event,
    deliveryId: input.deliveryId,
    installationId: input.installationId,
    retryAfterSeconds: input.retryAfterSeconds,
    limitPerMin: input.limitPerMin,
  };
}

/** Builds structured CloudWatch EMF payload for `GatewaySpamInstallBlocked` without PII or secrets. */
export function buildGatewaySpamBlockedEmf(input: {
  event: string;
  deliveryId: string;
  reason: SpamBlockReason;
  installationId?: number | undefined;
  repoCount?: number | undefined;
  now: Date;
}): Record<string, unknown> {
  return {
    _aws: {
      Timestamp: input.now.getTime(),
      CloudWatchMetrics: [
        {
          Namespace: ABUSE_GUARD_NAMESPACE,
          Dimensions: [["Scope"]],
          Metrics: [{ Name: "GatewaySpamInstallBlocked", Unit: "Count" }],
        },
      ],
    },
    Scope: ABUSE_GUARD_SCOPE,
    GatewaySpamInstallBlocked: 1,
    event: input.event,
    deliveryId: input.deliveryId,
    reason: input.reason,
    ...(input.installationId === undefined ? {} : { installationId: input.installationId }),
    ...(input.repoCount === undefined ? {} : { repoCount: input.repoCount }),
  };
}
