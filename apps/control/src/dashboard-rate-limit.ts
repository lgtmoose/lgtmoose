/**
 * Sliding-window / fixed-window per-tenant dashboard API rate limiter (`NIC-1556`).
 * Keeps multi-tenant dashboard requests bounded per tenant and returns `429` + `Retry-After`
 * when exceeded.
 */

export interface DashboardRateLimitResult {
  allowed: boolean;
  remaining: number;
  retryAfterSeconds?: number;
}

export interface DashboardRateLimiter {
  check(tenantId: string, nowMs?: number): DashboardRateLimitResult;
}

export const DEFAULT_DASHBOARD_RATE_LIMIT = {
  maxRequests: 300,
  windowMs: 60_000,
} as const;

/**
 * Creates an in-memory per-tenant fixed-window rate limiter with bounded bucket retention.
 */
export function createMemoryTenantRateLimiter(options?: {
  maxRequests?: number;
  windowMs?: number;
}): DashboardRateLimiter {
  const maxRequests = Math.max(1, options?.maxRequests ?? DEFAULT_DASHBOARD_RATE_LIMIT.maxRequests);
  const windowMs = Math.max(1_000, options?.windowMs ?? DEFAULT_DASHBOARD_RATE_LIMIT.windowMs);
  const buckets = new Map<string, { windowStartMs: number; count: number }>();

  return {
    check(tenantId, nowMs = Date.now()) {
      // Bound map growth in long-lived Lambda / server processes.
      if (buckets.size > 1000) {
        for (const [key, entry] of buckets) {
          if (nowMs - entry.windowStartMs >= windowMs) {
            buckets.delete(key);
          }
        }
      }

      const existing = buckets.get(tenantId);
      if (existing === undefined || nowMs - existing.windowStartMs >= windowMs) {
        buckets.set(tenantId, { windowStartMs: nowMs, count: 1 });
        return { allowed: true, remaining: Math.max(0, maxRequests - 1) };
      }

      if (existing.count >= maxRequests) {
        const retryAfterMs = Math.max(1_000, existing.windowStartMs + windowMs - nowMs);
        return {
          allowed: false,
          remaining: 0,
          retryAfterSeconds: Math.ceil(retryAfterMs / 1000),
        };
      }

      existing.count += 1;
      return { allowed: true, remaining: Math.max(0, maxRequests - existing.count) };
    },
  };
}
