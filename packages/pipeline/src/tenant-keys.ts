/**
 * Canonical per-tenant S3 key namespacing and KMS encryption-context helpers (NIC-1549).
 *
 * Self-hosted (`DEFAULT_TENANT_ID` or omitted `tenantId`) keeps root-level keys (`runs/...`,
 * `reports/...`, `credentials/...`) for full backward compatibility. Non-default tenants are
 * strictly isolated under `tenants/<lowercase-uuid>/...`.
 */

export const DEFAULT_TENANT_ID = "00000000-0000-0000-0000-000000000000";
export const TENANT_PREFIX = "tenants/";
export const TENANT_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isTenantKeyId(value: string): boolean {
  return typeof value === "string" && TENANT_ID_PATTERN.test(value);
}

/** Validates a canonical UUID tenant ID and normalizes it to lowercase. */
export function normalizeTenantId(tenantId: string): string {
  if (!isTenantKeyId(tenantId)) {
    throw new Error("Invalid tenant ID: expected a canonical UUID.");
  }
  return tenantId.toLowerCase();
}

/** Returns `""` for self-hosted (`undefined` or `DEFAULT_TENANT_ID`), or `tenants/<uuid>/`. */
export function tenantKeyPrefix(tenantId?: string): string {
  if (tenantId === undefined) return "";
  const normalized = normalizeTenantId(tenantId);
  return normalized === DEFAULT_TENANT_ID ? "" : `${TENANT_PREFIX}${normalized}/`;
}

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function assertCleanPath(value: string, allowTrailingSlash: boolean): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error("Invalid artifact key: key must not be empty.");
  }
  if (value.startsWith("/") || value.includes("\\") || hasControlChar(value)) {
    throw new Error(`Invalid artifact key: ${JSON.stringify(value)}`);
  }
  if (!allowTrailingSlash && value.endsWith("/")) {
    throw new Error(`Invalid artifact key: ${JSON.stringify(value)}`);
  }
  const trimmed = allowTrailingSlash && value.endsWith("/") ? value.slice(0, -1) : value;
  const segments = trimmed.split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
    throw new Error(`Invalid artifact key path segment: ${JSON.stringify(value)}`);
  }
  return value;
}

/** Validates an S3 object key (no leading/trailing slashes, backslashes, or dot segments). */
export function assertRelativeArtifactKey(key: string): string {
  return assertCleanPath(key, false);
}

/**
 * Resolves `key` into `tenantId`'s S3 key namespace.
 *
 * - Validates `key` against traversal / empty / malformed segments.
 * - For `DEFAULT_TENANT_ID` (or omitted), keeps unprefixed keys and rejects `tenants/...`.
 * - For a non-default tenant, prefixes relative keys with `tenants/<id>/`, keeps keys already
 *   prefixed for the same tenant (case-normalized on UUID only after exact match check), and
 *   rejects keys targeting any other tenant.
 */
export function scopeArtifactKey(tenantId: string | undefined, key: string): string {
  const clean = assertRelativeArtifactKey(key);
  const prefix = tenantKeyPrefix(tenantId);
  if (prefix === "") {
    if (clean.startsWith(TENANT_PREFIX)) {
      throw new Error("Cross-tenant artifact key rejected: default tenant cannot access tenants/.");
    }
    return clean;
  }
  if (clean.startsWith(prefix)) {
    const rest = clean.slice(prefix.length);
    if (rest.length === 0 || rest.startsWith(TENANT_PREFIX)) {
      throw new Error(`Invalid tenant-scoped artifact key: ${JSON.stringify(key)}`);
    }
    return clean;
  }
  if (clean.startsWith(TENANT_PREFIX)) {
    throw new Error("Cross-tenant artifact key rejected: key belongs to another tenant.");
  }
  return `${prefix}${clean}`;
}

/**
 * Validates and scopes an S3 prefix (for ListObjectsV2 or bulk prefix operations). Passing `""`
 * for a non-default tenant scopes to `tenants/<id>/`.
 */
export function assertTenantPrefix(tenantId: string | undefined, prefix: string): string {
  const tenantPrefix = tenantKeyPrefix(tenantId);
  if (prefix === "") return tenantPrefix;
  const clean = assertCleanPath(prefix, true);
  if (tenantPrefix === "") {
    if (clean.startsWith(TENANT_PREFIX)) {
      throw new Error("Cross-tenant prefix rejected: default tenant cannot access tenants/.");
    }
    return clean;
  }
  if (clean.startsWith(tenantPrefix)) {
    const rest = clean.slice(tenantPrefix.length);
    if (rest.startsWith(TENANT_PREFIX)) {
      throw new Error(`Invalid tenant-scoped prefix: ${JSON.stringify(prefix)}`);
    }
    return clean;
  }
  if (clean.startsWith(TENANT_PREFIX)) {
    throw new Error("Cross-tenant prefix rejected: prefix belongs to another tenant.");
  }
  return `${tenantPrefix}${clean}`;
}

/** KMS encryption context binding S3 objects or secrets to a single tenant. */
export function tenantEncryptionContext(tenantId: string): { tenant_id: string } {
  return { tenant_id: normalizeTenantId(tenantId) };
}

/** Base64-encoded JSON string expected by S3 `SSEKMSEncryptionContext`. */
export function encodeKmsEncryptionContext(context: Readonly<Record<string, string>>): string {
  return Buffer.from(JSON.stringify(context), "utf8").toString("base64");
}
