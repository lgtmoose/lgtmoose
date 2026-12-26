import { randomBytes, randomUUID } from "node:crypto";
import { withoutQueryParams } from "./errors.js";
import { and, desc, eq } from "drizzle-orm";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import { readTenantPlan } from "./exports.js";
import { tenantByoCredentials } from "./schema.js";
import { assertTenantId, withTenant } from "./tenant.js";
import type { TenantPlan } from "./tenants.js";
import type { Database } from "./usage.js";

export const BYO_PROVIDER_KINDS = [
  "anthropic_api_key",
  "openai_api_key",
  "bedrock_assume_role",
] as const;
export type ByoProviderKind = (typeof BYO_PROVIDER_KINDS)[number];

export const BYO_CREDENTIAL_STATUSES = ["active", "error", "disabled"] as const;
export type ByoCredentialStatus = (typeof BYO_CREDENTIAL_STATUSES)[number];

export const BEDROCK_BYO_PLANS = ["business", "enterprise", "self_hosted"] as const;
export const API_KEY_BYO_PLANS = ["pro", "business", "enterprise", "self_hosted"] as const;

export const DEFAULT_BYO_AWS_REGION = "us-east-1";

export type TenantByoCredentialRow = typeof tenantByoCredentials.$inferSelect;

const IAM_ROLE_ARN_PATTERN =
  /^arn:aws:iam::\d{12}:role\/(?:[A-Za-z0-9+=,.@_-]+\/)*[A-Za-z0-9+=,.@_-]+$/;

const AWS_REGION_PATTERN = /^[a-z]{2}(?:-[a-z]+)+-\d+$/;

const SECRET_TOKEN_PATTERNS = [
  /sk-ant-[A-Za-z0-9_-]{8,}/g,
  /sk-[A-Za-z0-9_-]{12,}/g,
  /AKIA[0-9A-Z]{16}/g,
  /ASIA[0-9A-Z]{16}/g,
  /Bearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,
] as const;

export interface PublicByoCredentialView {
  id: string;
  tenantId: string;
  kind: ByoProviderKind;
  secretName: string;
  fingerprint: string;
  roleArn: string | null;
  externalId: string | null;
  region: string | null;
  fallbackToPool: boolean;
  status: ByoCredentialStatus;
  lastError: string | null;
  lastVerifiedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

/** Redacts plaintext secrets/tokens from BYO error messages before persistence or alerts. */
export function redactByoError(message: string): string {
  let out = withoutQueryParams(message);
  for (const pattern of SECRET_TOKEN_PATTERNS) {
    out = out.replace(pattern, "[REDACTED]");
  }
  return out.slice(0, 500);
}

/** Validates an AWS cross-account IAM Role ARN (`arn:aws:iam::<12-digits>:role/<path>`). */
export function validateByoRoleArn(roleArn: string): string {
  const trimmed = roleArn.trim();
  if (!IAM_ROLE_ARN_PATTERN.test(trimmed)) {
    throw new Error(
      "Invalid IAM Role ARN: expected arn:aws:iam::<12-digit-account>:role/<role-name>.",
    );
  }
  return trimmed;
}

/** Validates an AWS region identifier (e.g. `us-east-1`). */
export function validateByoRegion(region: string): string {
  const trimmed = region.trim();
  if (!AWS_REGION_PATTERN.test(trimmed)) {
    throw new Error(`Invalid AWS region: ${JSON.stringify(region)}`);
  }
  return trimmed;
}

/** Returns a safe masked fingerprint (e.g. `sk-ant-...wxyz`) — never exposes the middle secret. */
export function maskApiKey(plaintext: string): string {
  const trimmed = plaintext.trim();
  if (trimmed.length < 8) {
    throw new Error("API key is too short.");
  }
  const suffix = trimmed.slice(-4);
  if (trimmed.startsWith("sk-ant-")) return `sk-ant-...${suffix}`;
  if (trimmed.startsWith("sk-")) return `sk-...${suffix}`;
  return `***...${suffix}`;
}

/** Formats a safe non-secret fingerprint for an IAM role ARN (`role/...`). */
export function maskRoleArn(roleArn: string): string {
  const validated = validateByoRoleArn(roleArn);
  const idx = validated.indexOf(":role/");
  return idx === -1 ? "role/***" : validated.slice(idx + 1);
}

/** Enforces plan eligibility: Bedrock AssumeRole requires Business+, API keys require Pro+. */
export function isByoKindAllowedForPlan(plan: TenantPlan, kind: ByoProviderKind): boolean {
  if (kind === "bedrock_assume_role") {
    return plan === "business" || plan === "enterprise" || plan === "self_hosted";
  }
  return plan === "pro" || plan === "business" || plan === "enterprise" || plan === "self_hosted";
}

/** Builds canonical tenant-scoped Secrets Manager name (`lgtmoose/tenant/<id>/byo/<credId>`). */
export function buildByoSecretName(tenantId: string, credentialId: string): string {
  assertTenantId(tenantId);
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(credentialId)) {
    throw new Error("Invalid BYO credential ID.");
  }
  return `lgtmoose/tenant/${tenantId.toLowerCase()}/byo/${credentialId.toLowerCase()}`;
}

/** Generates a per-tenant random STS ExternalId prefix-bound to the tenant. */
export function generateByoExternalId(tenantId: string): string {
  assertTenantId(tenantId);
  return `lgtmoose-${tenantId.toLowerCase().slice(0, 8)}-${randomBytes(16).toString("hex")}`;
}

/** Redacted public view of a BYO credential — never includes plaintext key bytes. */
export function toPublicByoCredential(row: TenantByoCredentialRow): PublicByoCredentialView {
  return {
    id: row.id,
    tenantId: row.tenantId,
    kind: row.kind,
    secretName: row.secretName,
    fingerprint: row.fingerprint,
    roleArn: row.roleArn,
    externalId: row.externalId,
    region: row.region,
    fallbackToPool: row.fallbackToPool,
    status: row.status,
    lastError: row.lastError,
    lastVerifiedAt: row.lastVerifiedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export class ByoPlanError extends Error {
  constructor(plan: TenantPlan, kind: ByoProviderKind) {
    super(
      kind === "bedrock_assume_role"
        ? `Bedrock AssumeRole BYO requires a Business or Enterprise plan (current plan: ${plan}).`
        : `BYO API keys require a Pro, Business, or Enterprise plan (current plan: ${plan}).`,
    );
    this.name = "ByoPlanError";
  }
}

export async function upsertByoCredential<
  TQueryResult extends PgQueryResultHKT,
  TSchema extends Record<string, unknown>,
>(
  db: PgDatabase<TQueryResult, TSchema>,
  tenantId: string,
  input: {
    id?: string;
    kind: ByoProviderKind;
    fingerprint: string;
    roleArn?: string | null;
    externalId?: string | null;
    region?: string | null;
    fallbackToPool?: boolean;
    lastVerifiedAt?: Date | null;
    now?: Date;
  },
): Promise<TenantByoCredentialRow> {
  assertTenantId(tenantId);
  const plan = await readTenantPlan(db, tenantId);
  if (!isByoKindAllowedForPlan(plan, input.kind)) {
    throw new ByoPlanError(plan, input.kind);
  }
  const now = input.now ?? new Date();
  const normalizedRoleArn =
    input.kind === "bedrock_assume_role"
      ? validateByoRoleArn(input.roleArn ?? "")
      : (input.roleArn ?? null);
  const normalizedRegion =
    input.kind === "bedrock_assume_role"
      ? validateByoRegion(input.region ?? DEFAULT_BYO_AWS_REGION)
      : (input.region ?? null);

  return withTenant(db as unknown as Database, tenantId, async (tx) => {
    const [existing] = await tx
      .select()
      .from(tenantByoCredentials)
      .where(
        and(eq(tenantByoCredentials.tenantId, tenantId), eq(tenantByoCredentials.kind, input.kind)),
      )
      .limit(1);

    const id = existing?.id ?? input.id ?? randomUUID();
    const secretName = existing?.secretName ?? buildByoSecretName(tenantId, id);
    const externalId =
      input.kind === "bedrock_assume_role"
        ? (input.externalId ?? existing?.externalId ?? generateByoExternalId(tenantId))
        : null;

    if (existing !== undefined) {
      const [updated] = await tx
        .update(tenantByoCredentials)
        .set({
          secretName,
          fingerprint: input.fingerprint,
          roleArn: normalizedRoleArn,
          externalId,
          region: normalizedRegion,
          fallbackToPool: input.fallbackToPool ?? existing.fallbackToPool,
          status: "active",
          lastError: null,
          lastVerifiedAt: input.lastVerifiedAt ?? now,
          updatedAt: now,
        })
        .where(
          and(
            eq(tenantByoCredentials.tenantId, tenantId),
            eq(tenantByoCredentials.id, existing.id),
          ),
        )
        .returning();
      if (updated === undefined) throw new Error("Failed to update BYO credential.");
      return updated;
    }

    const [created] = await tx
      .insert(tenantByoCredentials)
      .values({
        id,
        tenantId,
        kind: input.kind,
        secretName,
        fingerprint: input.fingerprint,
        roleArn: normalizedRoleArn,
        externalId,
        region: normalizedRegion,
        fallbackToPool: input.fallbackToPool ?? false,
        status: "active",
        lastError: null,
        lastVerifiedAt: input.lastVerifiedAt ?? now,
        createdAt: now,
        updatedAt: now,
      })
      .returning();
    if (created === undefined) throw new Error("Failed to insert BYO credential.");
    return created;
  });
}

export async function getByoCredential<
  TQueryResult extends PgQueryResultHKT,
  TSchema extends Record<string, unknown>,
>(
  db: PgDatabase<TQueryResult, TSchema>,
  tenantId: string,
  credentialId: string,
): Promise<TenantByoCredentialRow | undefined> {
  assertTenantId(tenantId);
  return withTenant(db as unknown as Database, tenantId, async (tx) => {
    const [row] = await tx
      .select()
      .from(tenantByoCredentials)
      .where(
        and(eq(tenantByoCredentials.tenantId, tenantId), eq(tenantByoCredentials.id, credentialId)),
      )
      .limit(1);
    return row;
  });
}

export async function getByoCredentialByKind<
  TQueryResult extends PgQueryResultHKT,
  TSchema extends Record<string, unknown>,
>(
  db: PgDatabase<TQueryResult, TSchema>,
  tenantId: string,
  kind: ByoProviderKind,
): Promise<TenantByoCredentialRow | undefined> {
  assertTenantId(tenantId);
  return withTenant(db as unknown as Database, tenantId, async (tx) => {
    const [row] = await tx
      .select()
      .from(tenantByoCredentials)
      .where(and(eq(tenantByoCredentials.tenantId, tenantId), eq(tenantByoCredentials.kind, kind)))
      .limit(1);
    return row;
  });
}

export async function listByoCredentials<
  TQueryResult extends PgQueryResultHKT,
  TSchema extends Record<string, unknown>,
>(db: PgDatabase<TQueryResult, TSchema>, tenantId: string): Promise<TenantByoCredentialRow[]> {
  assertTenantId(tenantId);
  return withTenant(db as unknown as Database, tenantId, (tx) =>
    tx
      .select()
      .from(tenantByoCredentials)
      .where(eq(tenantByoCredentials.tenantId, tenantId))
      .orderBy(desc(tenantByoCredentials.createdAt)),
  );
}

export async function markByoCredentialError<
  TQueryResult extends PgQueryResultHKT,
  TSchema extends Record<string, unknown>,
>(
  db: PgDatabase<TQueryResult, TSchema>,
  tenantId: string,
  credentialId: string,
  error: string,
  now: Date = new Date(),
): Promise<TenantByoCredentialRow | undefined> {
  assertTenantId(tenantId);
  return withTenant(db as unknown as Database, tenantId, async (tx) => {
    const [updated] = await tx
      .update(tenantByoCredentials)
      .set({
        status: "error",
        lastError: redactByoError(error),
        updatedAt: now,
      })
      .where(
        and(eq(tenantByoCredentials.tenantId, tenantId), eq(tenantByoCredentials.id, credentialId)),
      )
      .returning();
    return updated;
  });
}

export async function markByoCredentialVerified<
  TQueryResult extends PgQueryResultHKT,
  TSchema extends Record<string, unknown>,
>(
  db: PgDatabase<TQueryResult, TSchema>,
  tenantId: string,
  credentialId: string,
  now: Date = new Date(),
): Promise<TenantByoCredentialRow | undefined> {
  assertTenantId(tenantId);
  return withTenant(db as unknown as Database, tenantId, async (tx) => {
    const [updated] = await tx
      .update(tenantByoCredentials)
      .set({
        status: "active",
        lastError: null,
        lastVerifiedAt: now,
        updatedAt: now,
      })
      .where(
        and(eq(tenantByoCredentials.tenantId, tenantId), eq(tenantByoCredentials.id, credentialId)),
      )
      .returning();
    return updated;
  });
}

export async function disableByoCredential<
  TQueryResult extends PgQueryResultHKT,
  TSchema extends Record<string, unknown>,
>(
  db: PgDatabase<TQueryResult, TSchema>,
  tenantId: string,
  credentialId: string,
  now: Date = new Date(),
): Promise<TenantByoCredentialRow | undefined> {
  assertTenantId(tenantId);
  return withTenant(db as unknown as Database, tenantId, async (tx) => {
    const [updated] = await tx
      .update(tenantByoCredentials)
      .set({ status: "disabled", updatedAt: now })
      .where(
        and(eq(tenantByoCredentials.tenantId, tenantId), eq(tenantByoCredentials.id, credentialId)),
      )
      .returning();
    return updated;
  });
}

export async function updateByoCredentialFallback<
  TQueryResult extends PgQueryResultHKT,
  TSchema extends Record<string, unknown>,
>(
  db: PgDatabase<TQueryResult, TSchema>,
  tenantId: string,
  credentialId: string,
  fallbackToPool: boolean,
  now: Date = new Date(),
): Promise<TenantByoCredentialRow | undefined> {
  assertTenantId(tenantId);
  return withTenant(db as unknown as Database, tenantId, async (tx) => {
    const [updated] = await tx
      .update(tenantByoCredentials)
      .set({ fallbackToPool, updatedAt: now })
      .where(
        and(eq(tenantByoCredentials.tenantId, tenantId), eq(tenantByoCredentials.id, credentialId)),
      )
      .returning();
    return updated;
  });
}

export async function deleteByoCredential<
  TQueryResult extends PgQueryResultHKT,
  TSchema extends Record<string, unknown>,
>(db: PgDatabase<TQueryResult, TSchema>, tenantId: string, credentialId: string): Promise<boolean> {
  assertTenantId(tenantId);
  return withTenant(db as unknown as Database, tenantId, async (tx) => {
    const deleted = await tx
      .delete(tenantByoCredentials)
      .where(
        and(eq(tenantByoCredentials.tenantId, tenantId), eq(tenantByoCredentials.id, credentialId)),
      )
      .returning({ id: tenantByoCredentials.id });
    return deleted.length > 0;
  });
}
