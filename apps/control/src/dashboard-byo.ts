import { createHmac } from "node:crypto";
import type { STSClient } from "@aws-sdk/client-sts";
import { CLOUD_BEDROCK_REGIONS } from "@lgtmoose/config";
import {
  ByoPlanError,
  DEFAULT_BYO_AWS_REGION,
  assertTenantId,
  generateByoExternalId,
  getByoCredential,
  getByoCredentialByKind,
  isByoKindAllowedForPlan,
  listByoCredentials,
  readTenantPlan,
  redactByoError,
  toPublicByoCredential,
  updateByoCredentialFallback,
  type ByoCredentialStatus,
  type ByoProviderKind,
  type PublicByoCredentialView,
  type TenantByoCredentialRow,
  type TenantPlan,
} from "@lgtmoose/db";
import { normalizeTenantId } from "@lgtmoose/pipeline";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import { z } from "zod";
import {
  registerByoCredential,
  removeByoCredential,
  verifyByoConnection,
  type ByoAssumedAwsCredentials,
  type ByoSecretStore,
} from "./byo-credentials.js";
import { json, type DashboardResponse } from "./dashboard-http.js";
import type { DashboardSession } from "./dashboard-store.js";

type AnyPgDb = PgDatabase<PgQueryResultHKT, Record<string, unknown>>;

export const BYO_CREDENTIALS_PATH = "/api/byo-credentials";
export const BYO_CREDENTIAL_ITEM_PATH =
  /^\/api\/byo-credentials\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:\/(verify|fallback))?$/i;

const MAX_BYO_BODY = 16 * 1024;
const SUPPORTED_BEDROCK_REGIONS: ReadonlySet<string> = new Set(CLOUD_BEDROCK_REGIONS);

/**
 * Derives a deterministic, tenant-bound STS ExternalId (`lgtmoose-<8hex>-<32hex>`) keyed by a
 * server secret so pre-registration GETs return the same ExternalId across reloads until saved.
 */
export function deriveByoExternalId(secretKey: Buffer, tenantId: string): string {
  const normalized = normalizeTenantId(tenantId);
  const mac = createHmac("sha256", secretKey)
    .update(`lgtmoose-byo-external-id:${normalized}`)
    .digest("hex")
    .slice(0, 32);
  return `lgtmoose-${normalized.slice(0, 8)}-${mac}`;
}

export interface ByoCredentialPublicItem {
  id: string;
  kind: ByoProviderKind;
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

export interface ByoAlertItem {
  credentialId: string;
  kind: ByoProviderKind;
  reason: string;
  fallbackToPool: boolean;
  paused: boolean;
  updatedAt: string;
}

export interface ByoCredentialsListResult {
  plan: TenantPlan;
  eligibility: Record<ByoProviderKind, boolean>;
  bedrockExternalId: string;
  awsAccountId?: string | undefined;
  credentials: ByoCredentialPublicItem[];
  alerts: ByoAlertItem[];
}

export interface ByoVerificationResult {
  ok: boolean;
  credential: ByoCredentialPublicItem;
  message: string;
}

export interface ByoCredentialsService {
  list(): Promise<ByoCredentialsListResult>;
  listAlerts(): Promise<ByoAlertItem[]>;
  upsert(input: {
    kind: ByoProviderKind;
    apiKey?: string | undefined;
    roleArn?: string | undefined;
    externalId?: string | undefined;
    region?: string | undefined;
    fallbackToPool?: boolean | undefined;
  }): Promise<{ credential: ByoCredentialPublicItem; created: boolean }>;
  verify(credentialId: string): Promise<ByoVerificationResult | undefined>;
  setFallback(
    credentialId: string,
    fallbackToPool: boolean,
  ): Promise<ByoCredentialPublicItem | undefined>;
  remove(credentialId: string): Promise<boolean>;
}

/** Strips internal Secrets Manager names before returning BYO credential metadata to the browser. */
export function publicByoCredentialView(view: PublicByoCredentialView): ByoCredentialPublicItem {
  return {
    id: view.id,
    kind: view.kind,
    fingerprint: view.fingerprint,
    roleArn: view.roleArn,
    externalId: view.externalId,
    region: view.region,
    fallbackToPool: view.fallbackToPool,
    status: view.status,
    lastError: view.lastError === null ? null : redactByoError(view.lastError),
    lastVerifiedAt: view.lastVerifiedAt,
    createdAt: view.createdAt,
    updatedAt: view.updatedAt,
  };
}

function alertsFromRows(rows: readonly TenantByoCredentialRow[]): ByoAlertItem[] {
  return rows
    .filter((row) => row.status === "error")
    .map((row) => ({
      credentialId: row.id,
      kind: row.kind,
      reason: redactByoError(row.lastError ?? "Credential authentication failed."),
      fallbackToPool: row.fallbackToPool,
      paused: !row.fallbackToPool,
      updatedAt: row.updatedAt.toISOString(),
    }));
}

export function drizzleByoDashboardService(input: {
  db: AnyPgDb;
  tenantId: string;
  secretStore: ByoSecretStore;
  sts?: Pick<STSClient, "send"> | undefined;
  fetch?: typeof fetch | undefined;
  checkBedrock?: ((credentials: ByoAssumedAwsCredentials) => Promise<void>) | undefined;
  deriveExternalId?: (() => Promise<string> | string) | undefined;
  awsAccountId?: string | undefined;
  now?: (() => Date) | undefined;
  log?: ((message: string, fields?: Record<string, unknown>) => void) | undefined;
}): ByoCredentialsService {
  assertTenantId(input.tenantId);
  const now = input.now ?? (() => new Date());

  return {
    async list() {
      const [plan, rows] = await Promise.all([
        readTenantPlan(input.db, input.tenantId),
        listByoCredentials(input.db, input.tenantId),
      ]);
      const bedrockRow = rows.find((row) => row.kind === "bedrock_assume_role");
      let bedrockExternalId = bedrockRow?.externalId ?? null;
      if (bedrockExternalId === null) {
        bedrockExternalId =
          input.deriveExternalId === undefined
            ? generateByoExternalId(input.tenantId)
            : await input.deriveExternalId();
      }
      return {
        plan,
        eligibility: {
          anthropic_api_key: isByoKindAllowedForPlan(plan, "anthropic_api_key"),
          openai_api_key: isByoKindAllowedForPlan(plan, "openai_api_key"),
          bedrock_assume_role: isByoKindAllowedForPlan(plan, "bedrock_assume_role"),
        },
        bedrockExternalId,
        ...(input.awsAccountId === undefined ? {} : { awsAccountId: input.awsAccountId }),
        credentials: rows.map((row) => publicByoCredentialView(toPublicByoCredential(row))),
        alerts: alertsFromRows(rows),
      };
    },

    async listAlerts() {
      const rows = await listByoCredentials(input.db, input.tenantId);
      return alertsFromRows(rows);
    },

    async upsert(params) {
      if (params.kind === "bedrock_assume_role") {
        const region = (params.region ?? DEFAULT_BYO_AWS_REGION).trim();
        if (!SUPPORTED_BEDROCK_REGIONS.has(region)) {
          throw new Error(
            `Unsupported AWS Bedrock region "${region}". Choose a supported commercial AWS region.`,
          );
        }
      }
      const existing = await getByoCredentialByKind(input.db, input.tenantId, params.kind);
      const saved = await registerByoCredential({
        db: input.db,
        secretStore: input.secretStore,
        tenantId: input.tenantId,
        kind: params.kind,
        ...(params.apiKey === undefined ? {} : { apiKey: params.apiKey }),
        ...(params.roleArn === undefined ? {} : { roleArn: params.roleArn }),
        ...(params.externalId === undefined ? {} : { externalId: params.externalId }),
        ...(params.region === undefined ? {} : { region: params.region }),
        ...(params.fallbackToPool === undefined ? {} : { fallbackToPool: params.fallbackToPool }),
        now: now(),
      });
      return {
        credential: publicByoCredentialView(saved),
        created: existing === undefined,
      };
    },

    async verify(credentialId) {
      const row = await getByoCredential(input.db, input.tenantId, credentialId);
      if (row === undefined) return undefined;
      const result = await verifyByoConnection({
        db: input.db,
        verifier: {
          secretStore: input.secretStore,
          ...(input.sts === undefined ? {} : { sts: input.sts }),
          ...(input.fetch === undefined ? {} : { fetch: input.fetch }),
          ...(input.checkBedrock === undefined ? {} : { checkBedrock: input.checkBedrock }),
        },
        tenantId: input.tenantId,
        credential: row,
        now: now(),
      });
      return {
        ok: result.ok,
        credential: publicByoCredentialView(result.credential),
        message: result.message,
      };
    },

    async setFallback(credentialId, fallbackToPool) {
      const updated = await updateByoCredentialFallback(
        input.db,
        input.tenantId,
        credentialId,
        fallbackToPool,
        now(),
      );
      return updated === undefined
        ? undefined
        : publicByoCredentialView(toPublicByoCredential(updated));
    },

    async remove(credentialId) {
      const existing = await getByoCredential(input.db, input.tenantId, credentialId);
      if (existing === undefined) return false;
      return removeByoCredential({
        db: input.db,
        secretStore: input.secretStore,
        tenantId: input.tenantId,
        credentialId,
        secretName: existing.secretName,
      });
    },
  };
}

const upsertByoBodySchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.enum(["anthropic_api_key", "openai_api_key"]),
      apiKey: z.string().trim().min(8).max(512),
      fallbackToPool: z.boolean().optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("bedrock_assume_role"),
      roleArn: z.string().trim().min(20).max(512),
      region: z.string().trim().min(4).max(32).optional(),
      externalId: z.string().trim().min(10).max(128).optional(),
      fallbackToPool: z.boolean().optional(),
    })
    .strict(),
]);

const fallbackBodySchema = z
  .object({
    fallbackToPool: z.boolean(),
  })
  .strict();

function isByoPath(path: string): boolean {
  return path === BYO_CREDENTIALS_PATH || path.startsWith(`${BYO_CREDENTIALS_PATH}/`);
}

function parseJsonBody(body: string | undefined): { ok: true; data: unknown } | { ok: false } {
  if (body === undefined || body.length > MAX_BYO_BODY) return { ok: false };
  try {
    return { ok: true, data: JSON.parse(body) as unknown };
  } catch {
    return { ok: false };
  }
}

export async function handleByoCredentialsRoute(
  deps: {
    byoCredentials?: ByoCredentialsService | undefined;
    multiTenant?: boolean | undefined;
    tenantId?: string | undefined;
    log: (message: string, fields?: Record<string, unknown>) => void;
  },
  session: DashboardSession,
  activeRole: "owner" | "member" | undefined,
  method: string,
  path: string,
  body: string | undefined,
): Promise<DashboardResponse | undefined> {
  if (!isByoPath(path)) return undefined;

  const isOwner =
    session.ownerOrgs.length > 0 && (activeRole === undefined || activeRole === "owner");
  if (!isOwner) return json(403, { error: "forbidden" });

  if (deps.byoCredentials === undefined) {
    return deps.multiTenant === true
      ? json(503, { error: "BYO credential management is unavailable." })
      : json(404, { error: "not found" });
  }

  if (method === "GET" && path === BYO_CREDENTIALS_PATH) {
    return json(200, await deps.byoCredentials.list());
  }

  if (method === "POST" && path === BYO_CREDENTIALS_PATH) {
    const raw = parseJsonBody(body);
    if (!raw.ok) return json(400, { error: "bad body" });
    const parsed = upsertByoBodySchema.safeParse(raw.data);
    if (!parsed.success) {
      return json(400, { error: "Invalid BYO credential payload." });
    }
    try {
      const result = await deps.byoCredentials.upsert(parsed.data);
      deps.log("byo credential saved", {
        tenantId: deps.tenantId,
        credentialId: result.credential.id,
        kind: result.credential.kind,
        login: session.login,
      });
      return json(result.created ? 201 : 200, { credential: result.credential });
    } catch (error) {
      if (error instanceof ByoPlanError) {
        return json(403, { error: error.message });
      }
      const message = redactByoError(error instanceof Error ? error.message : String(error));
      return json(400, { error: message });
    }
  }

  const item = BYO_CREDENTIAL_ITEM_PATH.exec(path);
  const credentialId = item?.[1];
  const subAction = item?.[2]?.toLowerCase();
  if (credentialId === undefined) return json(404, { error: "not found" });

  if (method === "POST" && subAction === "verify") {
    const result = await deps.byoCredentials.verify(credentialId);
    if (result === undefined) return json(404, { error: "no such BYO credential" });
    deps.log("byo credential verified", {
      tenantId: deps.tenantId,
      credentialId,
      ok: result.ok,
      login: session.login,
    });
    return json(200, result);
  }

  if (method === "POST" && subAction === "fallback") {
    const raw = parseJsonBody(body);
    if (!raw.ok) return json(400, { error: "bad body" });
    const parsed = fallbackBodySchema.safeParse(raw.data);
    if (!parsed.success) return json(400, { error: "bad body" });
    const updated = await deps.byoCredentials.setFallback(credentialId, parsed.data.fallbackToPool);
    if (updated === undefined) return json(404, { error: "no such BYO credential" });
    deps.log("byo credential fallback updated", {
      tenantId: deps.tenantId,
      credentialId,
      fallbackToPool: updated.fallbackToPool,
      login: session.login,
    });
    return json(200, { credential: updated });
  }

  if (method === "DELETE" && subAction === undefined) {
    const deleted = await deps.byoCredentials.remove(credentialId);
    if (!deleted) return json(404, { error: "no such BYO credential" });
    deps.log("byo credential removed", {
      tenantId: deps.tenantId,
      credentialId,
      login: session.login,
    });
    return json(200, { deleted: true, id: credentialId });
  }

  return json(404, { error: "not found" });
}
