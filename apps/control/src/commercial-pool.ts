import { AssumeRoleCommand, type STSClient } from "@aws-sdk/client-sts";
import {
  CLOUD_BEDROCK_REGIONS,
  COMMERCIAL_POOL_VENDORS,
  DEFAULT_COOLDOWN_MS,
  DEFAULT_TIER_PRICES,
  commercialVendorAttestation,
  estimateCost,
  type CommercialPoolVendor,
  type Harness,
} from "@lgtmoose/config";
import { DEFAULT_BYO_AWS_REGION, redactByoError, validateByoRoleArn } from "@lgtmoose/db";
import { byoHandoffPayload, handoffKey, type ReportedUsage } from "@lgtmoose/pipeline";
import { z } from "zod";
import { ownOutput, type StoredOutput } from "./batch-output.js";
import type { ArtifactStore } from "./ports.js";
import { errorName } from "./sfn.js";

/** Env var holding JSON array of Cloud commercial pool entries. */
export const COMMERCIAL_POOL_ENV = "LGTMOOSE_COMMERCIAL_POOL";

/** Global (non-tenant-prefixed) S3 paths for shared Cloud commercial pool coordination. */
export const COMMERCIAL_POOL_PREFIX = "credentials/commercial-pool/";
export const COMMERCIAL_POOL_LEASE_PREFIX = `${COMMERCIAL_POOL_PREFIX}leases/`;
export const COMMERCIAL_POOL_COOLDOWN_PREFIX = `${COMMERCIAL_POOL_PREFIX}cooldowns/`;
export const COMMERCIAL_POOL_SPEND_PREFIX = `${COMMERCIAL_POOL_PREFIX}spend/`;

export const COMMERCIAL_POOL_METRIC_NAMESPACE = "LGTMoose";
export const COMMERCIAL_POOL_FAILOVER_METRIC = "CommercialPoolFailover";
export const COMMERCIAL_POOL_KEY_EXHAUSTED_METRIC = "CommercialPoolKeyExhausted";
export const COMMERCIAL_POOL_EXHAUSTED_METRIC = "CommercialPoolExhausted";
export const COMMERCIAL_POOL_SPEND_WARNING_METRIC = "CommercialPoolSpendWarning";

export type CommercialPoolMetricName =
  | typeof COMMERCIAL_POOL_FAILOVER_METRIC
  | typeof COMMERCIAL_POOL_KEY_EXHAUSTED_METRIC
  | typeof COMMERCIAL_POOL_EXHAUSTED_METRIC
  | typeof COMMERCIAL_POOL_SPEND_WARNING_METRIC;

const COMMERCIAL_POOL_STS_DURATION_SECONDS = 900;
const COMMERCIAL_POOL_EXTERNAL_ID_PATTERN = /^lgtmoose-[A-Za-z0-9._-]{2,}$/;
const SPEND_WARNING_RATIO = 0.8;
const TRANSIENT_PROVIDER_ERROR_COOLDOWN_MS = 30_000;
const WRITE_RETRIES = 5;
/** How long a release waits for a batch's price: the broker Lambda has 30 seconds in all. */
const PRICE_TIMEOUT_MS = 5_000;

const VENDOR_PRECEDENCE: Readonly<Record<CommercialPoolVendor, number>> = {
  anthropic: 0,
  bedrock: 1,
  openai: 2,
};

const COMMERCIAL_BEDROCK_REGIONS: ReadonlySet<string> = new Set(CLOUD_BEDROCK_REGIONS);

function isValidPoolExternalId(externalId: string | undefined): externalId is string {
  return externalId !== undefined && COMMERCIAL_POOL_EXTERNAL_ID_PATTERN.test(externalId);
}

export const commercialPoolEntrySchema = z
  .object({
    id: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,63}$/),
    vendor: z.enum(COMMERCIAL_POOL_VENDORS),
    providerIds: z
      .array(z.string().regex(/^[a-z][a-z0-9-]{0,31}$/))
      .min(1)
      .optional(),
    priority: z.number().int().min(0).max(1000).optional(),
    secretId: z.string().min(1).optional(),
    roleArn: z.string().min(20).optional(),
    externalId: z.string().regex(COMMERCIAL_POOL_EXTERNAL_ID_PATTERN).max(128).optional(),
    region: z
      .string()
      .refine((r) => COMMERCIAL_BEDROCK_REGIONS.has(r), "unsupported Bedrock region")
      .optional(),
    concurrencyLimit: z.number().int().min(1).max(64).default(8),
    spendCapUsd: z.number().positive().optional(),
    cooldownMs: z
      .number()
      .int()
      .min(1000)
      .max(7 * 24 * 60 * 60_000)
      .optional(),
  })
  .strict()
  .superRefine((entry, ctx) => {
    const attestation = commercialVendorAttestation(entry.vendor);
    if (!attestation.commercialTermsOnly || attestation.trainsOnCustomerData) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Vendor ${entry.vendor} is not eligible for the commercial Cloud pool.`,
      });
    }
    if (entry.vendor !== "bedrock" && entry.secretId === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `${entry.vendor} commercial pool entries require a secretId.`,
      });
    }
    if (entry.roleArn !== undefined) {
      try {
        validateByoRoleArn(entry.roleArn);
      } catch (error) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: error instanceof Error ? error.message : "Invalid Bedrock pool roleArn.",
        });
      }
      if (!isValidPoolExternalId(entry.externalId)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            'Bedrock commercial pool entries with roleArn require an externalId starting with "lgtmoose-".',
        });
      }
    }
  });

export type CommercialPoolKey = z.infer<typeof commercialPoolEntrySchema>;

export const commercialPoolSchema = z
  .array(commercialPoolEntrySchema)
  .min(1)
  .max(64)
  .superRefine((entries, ctx) => {
    const seen = new Set<string>();
    for (const entry of entries) {
      if (seen.has(entry.id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Duplicate commercial pool key id "${entry.id}".`,
        });
      }
      seen.add(entry.id);
    }
  });

/** Parses and validates `LGTMOOSE_COMMERCIAL_POOL`; returns undefined when unset or blank. */
export function commercialPoolFromEnv(
  env: Readonly<Record<string, string | undefined>>,
): CommercialPoolKey[] | undefined {
  const raw = env[COMMERCIAL_POOL_ENV]?.trim() ?? "";
  if (raw === "") return undefined;
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(raw);
  } catch {
    throw new Error(`${COMMERCIAL_POOL_ENV} is not valid JSON.`);
  }
  return commercialPoolSchema.parse(parsedJson);
}

/**
 * Thrown when every configured commercial pool key/provider is exhausted, cooling down on
 * 429/errors, disabled, or over its spend cap (`NIC-1563`).
 */
export class CommercialPoolExhaustedError extends Error {
  constructor(providerId: string, reason: string) {
    super(`All commercial pool keys for ${providerId} are exhausted: ${redactByoError(reason)}`);
    this.name = "Lgtmoose.CommercialPoolExhausted";
  }
}

export class CommercialPoolBusyError extends Error {
  readonly limit: number;
  constructor(providerId: string, limit: number) {
    super(`All ${limit} commercial pool slots for ${providerId} are currently in use.`);
    this.name = "Lgtmoose.CredentialBusy";
    this.limit = limit;
  }
}

export type CommercialPoolStore = Pick<
  ArtifactStore,
  "createText" | "replaceText" | "getTagged" | "deleteIfMatch"
> & {
  putText?(key: string, body: string): Promise<void>;
  delete?(key: string): Promise<void>;
};

export interface CommercialPoolSpendStore {
  spentUsd(keyId: string, nowMs: number): Promise<number>;
  recordSpend(keyId: string, deltaUsd: number, nowMs: number): Promise<number>;
}

export type MaterializedPoolCredential =
  | { kind: "api_key"; apiKey: string; versionId?: string }
  | {
      kind: "bedrock_sts";
      credentials: {
        accessKeyId: string;
        secretAccessKey: string;
        sessionToken: string;
        region: string;
      };
      versionId?: string;
    }
  | { kind: "bedrock_role"; region: string; versionId?: string };

export interface CommercialPoolBrokerDeps {
  keys: readonly CommercialPoolKey[];
  spend?: CommercialPoolSpendStore | undefined;
  materialize?(entry: CommercialPoolKey): Promise<MaterializedPoolCredential>;
  /**
   * What a batch's tokens cost, in USD (`poolTokenPricer`), for one whose CLI reported no dollar
   * figure, as Codex's never does. Left out: the standard tier's default price.
   */
  priceTokens?(
    batch: Pick<CommercialPoolReleaseInput, "tenantId" | "runId" | "index" | "providerId">,
    usage: ReportedUsage,
  ): Promise<number>;
  seal?:
    | ((
        payload: string,
        batch: { runId: string; index: number; tenantId: string; providerId: string },
      ) => Promise<{ body: string; key?: string }>)
    | undefined;
  emitMetric?:
    ((metricName: CommercialPoolMetricName, fields: Record<string, unknown>) => void) | undefined;
}

export interface CommercialPoolAcquireInput {
  poolStore: CommercialPoolStore;
  handoffStore?:
    | { putText?(key: string, body: string): Promise<void>; delete?(key: string): Promise<void> }
    | undefined;
  pool: CommercialPoolBrokerDeps;
  executionRunning(executionArn: string): Promise<boolean>;
  leaseTtlMs: number;
  now(): number;
  newToken(): string;
  random(): number;
  audit(event: string, fields: Record<string, unknown>): void;
  tenantId?: string | undefined;
  providerId: string;
  /** Restricts leased pool keys to the vendor compatible with this provider's sandbox harness/auth. */
  expectedVendor?: CommercialPoolVendor | undefined;
  runId: string;
  index: number;
  executionArn: string;
}

export interface CommercialPoolHeldLease {
  slot: number;
  holder: string;
  versionId?: string;
  handoff: boolean;
  isByo: false;
  billingSource: "pool";
  poolKeyId: string;
  poolVendor: CommercialPoolVendor;
  poolRegion?: string;
}

export interface CommercialPoolReleaseInput {
  poolStore: CommercialPoolStore;
  handoffStore?: { delete?(key: string): Promise<void> } | undefined;
  pool: CommercialPoolBrokerDeps;
  now(): number;
  audit(event: string, fields: Record<string, unknown>): void;
  tenantId?: string | undefined;
  providerId: string;
  runId: string;
  index: number;
  lease: {
    slot: number;
    holder: string;
    poolKeyId: string;
    poolVendor?: CommercialPoolVendor | undefined;
  };
  /** The batch's output: a stored one counts only when this attempt wrote it (`ownOutput`). */
  output: string | StoredOutput | undefined;
}

export function commercialPoolLeaseKey(keyId: string, slot: number): string {
  return `${COMMERCIAL_POOL_LEASE_PREFIX}${keyId}/${slot}.json`;
}

export function commercialPoolCooldownKey(keyId: string): string {
  return `${COMMERCIAL_POOL_COOLDOWN_PREFIX}${keyId}.json`;
}

export function commercialPoolSpendKey(keyId: string, nowMs: number): string {
  const month = new Date(nowMs).toISOString().slice(0, 7);
  return `${COMMERCIAL_POOL_SPEND_PREFIX}${month}/${keyId}.json`;
}

/** Emits a structured CloudWatch EMF JSON metric line (`Namespace: "LGTMoose"`, `Scope: "commercial_pool"`). */
export function emitCommercialPoolMetric(
  writeLine: (message: string, fields: Record<string, unknown>) => void,
  metricName: CommercialPoolMetricName,
  fields: Record<string, unknown> = {},
): void {
  writeLine(`commercial pool metric ${metricName}`, {
    audit: true,
    _aws: {
      Timestamp: Date.now(),
      CloudWatchMetrics: [
        {
          Namespace: COMMERCIAL_POOL_METRIC_NAMESPACE,
          Dimensions: [["Scope"]],
          Metrics: [{ Name: metricName, Unit: "Count" }],
        },
      ],
    },
    Scope: "commercial_pool",
    [metricName]: 1,
    ...fields,
  });
}

/**
 * Maps a provider's `{ harness, auth }` (and providerId fallback when `harness` is omitted)
 * to the single commercial pool vendor compatible with its sandbox task definition.
 */
export function compatiblePoolVendor(
  credential: { harness?: Harness | undefined; auth: string },
  providerId: string,
): CommercialPoolVendor | undefined {
  if (credential.auth === "bedrock") return "bedrock";
  if (credential.auth !== "api-key") return undefined;
  if (
    credential.harness === "codex" ||
    (credential.harness === undefined && providerId.startsWith("codex"))
  ) {
    return "openai";
  }
  if (
    credential.harness === "claude-code" ||
    credential.harness === "agent-sdk" ||
    (credential.harness === undefined && providerId.startsWith("claude"))
  ) {
    return "anthropic";
  }
  return undefined;
}

/**
 * Returns keys eligible for `providerId` (and optional `expectedVendor`), ordered strictly:
 * Anthropic API -> Bedrock -> OpenAI API.
 */
export function orderCommercialPoolKeys(
  keys: readonly CommercialPoolKey[],
  providerId: string,
  expectedVendor?: CommercialPoolVendor,
): CommercialPoolKey[] {
  return keys
    .map((entry, idx) => ({ entry, idx }))
    .filter(({ entry }) => {
      if (expectedVendor !== undefined && entry.vendor !== expectedVendor) return false;
      return entry.providerIds === undefined || entry.providerIds.includes(providerId);
    })
    .sort((a, b) => {
      const vendorDiff = VENDOR_PRECEDENCE[a.entry.vendor] - VENDOR_PRECEDENCE[b.entry.vendor];
      if (vendorDiff !== 0) return vendorDiff;
      const prioDiff = (a.entry.priority ?? 0) - (b.entry.priority ?? 0);
      if (prioDiff !== 0) return prioDiff;
      return a.idx - b.idx;
    })
    .map(({ entry }) => entry);
}

const poolLeaseSchema = z
  .object({
    holder: z.string().min(16),
    runId: z.string(),
    index: z.number().int().min(0),
    executionArn: z.string(),
    versionId: z.string(),
    takenAt: z.number(),
    expiresAt: z.number(),
    poolKeyId: z.string().min(1),
    /** Its release charged the key, or was about to: a retry doesn't charge it again (NIC-2470). */
    charged: z.boolean().optional(),
  })
  .strict();

type PoolLease = z.infer<typeof poolLeaseSchema>;

const poolCooldownSchema = z
  .object({
    until: z.number(),
    reason: z.string().max(64),
    failures: z.number().int().min(1),
    disabled: z.boolean().optional(),
    holder: z.string().optional(),
  })
  .strict();

const poolSpendSchema = z
  .object({
    spentUsd: z.number().min(0),
    updatedAt: z.number(),
  })
  .strict();

function parseJson<T>(text: string | undefined, schema: z.ZodType<T>): T | undefined {
  if (text === undefined) return undefined;
  try {
    const parsed = schema.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

/** Optimistic S3-backed monthly spend counter per pool key. */
export function s3CommercialPoolSpendStore(
  store: Pick<ArtifactStore, "createText" | "replaceText" | "getTagged">,
): CommercialPoolSpendStore {
  return {
    async spentUsd(keyId, nowMs) {
      const obj = await store.getTagged(commercialPoolSpendKey(keyId, nowMs));
      const parsed = parseJson(obj?.text, poolSpendSchema);
      return parsed?.spentUsd ?? 0;
    },
    async recordSpend(keyId, deltaUsd, nowMs) {
      const notCharged = (why: string, cause?: unknown) =>
        Object.assign(
          new Error(`The commercial pool spend counter for ${keyId} ${why}.`, { cause }),
          { name: SPEND_NOT_CHARGED },
        );
      if (!(deltaUsd > 0)) {
        return this.spentUsd(keyId, nowMs);
      }
      const key = commercialPoolSpendKey(keyId, nowMs);
      for (let attempt = 0; attempt < WRITE_RETRIES; attempt += 1) {
        const current = await store.getTagged(key).catch((error: unknown) => {
          // Read before any write of this try, and every earlier one lost: nothing was charged.
          throw notCharged(`couldn't be read (${errorName(error) ?? "error"})`, error);
        });
        if (current === undefined) {
          const next = { spentUsd: deltaUsd, updatedAt: nowMs };
          if ((await store.createText(key, JSON.stringify(next))) !== undefined) {
            return next.spentUsd;
          }
          continue;
        }
        const existing = parseJson(current.text, poolSpendSchema);
        const nextTotal = (existing?.spentUsd ?? 0) + deltaUsd;
        const next = { spentUsd: nextTotal, updatedAt: nowMs };
        if ((await store.replaceText(key, JSON.stringify(next), current.etag)) !== undefined) {
          return nextTotal;
        }
      }
      throw notCharged("kept changing");
    },
  };
}

/** The spend counter couldn't be read, or every try to update it lost to another release's. */
const SPEND_NOT_CHARGED = "PoolSpendNotCharged";

/**
 * Whether a write of a charge, or of its mark, that threw certainly wasn't made: it never got as
 * far as a write (`SPEND_NOT_CHARGED`), or S3 refused it. A 500, or no answer, doesn't say.
 */
function chargeRefused(error: unknown): boolean {
  if (errorName(error) === SPEND_NOT_CHARGED) return true;
  const status = (error as { $metadata?: { httpStatusCode?: number } } | undefined)?.$metadata
    ?.httpStatusCode;
  return status !== undefined && (status === 503 || (status >= 400 && status < 500));
}

export interface CommercialPoolFailure {
  kind: "rate_limit" | "quota_exhausted" | "provider_error" | "auth";
  reason: string;
  cooldownMs: number;
  disable: boolean;
}

const batchResultEnvelopeSchema = z.object({
  error: z.string().optional(),
  usage: z
    .object({
      costUsd: z.number().min(0).optional(),
      inputTokens: z.number().int().min(0).optional(),
      outputTokens: z.number().int().min(0).optional(),
      cacheReadTokens: z.number().int().min(0).optional(),
      cacheWriteTokens: z.number().int().min(0).optional(),
    })
    .optional(),
});

/** Detects 429 rate limits, quota exhaustion, 5xx/overloaded errors, and auth rejections in batch output. */
export function classifyCommercialPoolFailure(
  outputText: string | undefined,
  entry?: Pick<CommercialPoolKey, "cooldownMs">,
): CommercialPoolFailure | undefined {
  if (outputText === undefined) return undefined;
  let errorText: string | undefined;
  try {
    const parsed = batchResultEnvelopeSchema.safeParse(JSON.parse(outputText));
    errorText = parsed.success ? parsed.data.error : undefined;
  } catch {
    errorText = outputText;
  }
  if (errorText === undefined || errorText.trim() === "") return undefined;
  const msg = errorText.toLowerCase();

  if (
    msg.startsWith("auth:") ||
    /\b(401|403|invalid_api_key|unauthorized|authentication failed|expired token|accessdenied)\b/.test(
      msg,
    )
  ) {
    return {
      kind: "auth",
      reason: "auth_rejected",
      cooldownMs: entry?.cooldownMs ?? DEFAULT_COOLDOWN_MS.auth,
      disable: true,
    };
  }
  if (
    msg.startsWith("plan_limit:") ||
    /\b(quota|insufficient_quota|credit balance|spend limit|billing_error)\b/.test(msg)
  ) {
    return {
      kind: "quota_exhausted",
      reason: "quota_exhausted",
      cooldownMs: entry?.cooldownMs ?? DEFAULT_COOLDOWN_MS.plan_limit,
      disable: false,
    };
  }
  if (
    msg.startsWith("rate_limit:") ||
    /\b(429|rate[_ -]?limit|too many requests|throttl)\b/.test(msg)
  ) {
    return {
      kind: "rate_limit",
      reason: "rate_limit_429",
      cooldownMs: entry?.cooldownMs ?? DEFAULT_COOLDOWN_MS.rate_limit,
      disable: false,
    };
  }
  if (/\b(500|502|503|504|529|overloaded|service unavailable|internal server error)\b/.test(msg)) {
    return {
      kind: "provider_error",
      reason: "provider_5xx",
      cooldownMs: entry?.cooldownMs ?? TRANSIENT_PROVIDER_ERROR_COOLDOWN_MS,
      disable: false,
    };
  }
  return undefined;
}

function reportedUsage(outputText: string | undefined): ReportedUsage | undefined {
  if (outputText === undefined) return undefined;
  try {
    const parsed = batchResultEnvelopeSchema.safeParse(JSON.parse(outputText));
    return parsed.success ? parsed.data.usage : undefined;
  } catch {
    return undefined;
  }
}

/** What the batch cost its key: the dollar figure its CLI reported, else its tokens' price. */
async function reportedCostUsd(
  input: CommercialPoolReleaseInput,
  output: string | undefined,
): Promise<number> {
  const usage = reportedUsage(output);
  if (usage === undefined) return 0;
  if (usage.costUsd !== undefined && Number.isFinite(usage.costUsd) && usage.costUsd > 0) {
    return usage.costUsd;
  }
  const tokens =
    (usage.inputTokens ?? 0) +
    (usage.outputTokens ?? 0) +
    (usage.cacheReadTokens ?? 0) +
    (usage.cacheWriteTokens ?? 0);
  if (tokens === 0) return 0;
  let timer: NodeJS.Timeout | undefined;
  try {
    // A database that never answers mustn't keep the lease. The race also handles a late rejection.
    const timedOut = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new DOMException("Pricing took too long.", "TimeoutError")),
        PRICE_TIMEOUT_MS,
      );
    });
    const priced = await Promise.race([input.pool.priceTokens?.(input, usage), timedOut]);
    if (priced !== undefined) return priced;
  } catch (error) {
    // The lease is still given back, and the key's spend still counted.
    input.audit("commercial pool batch priced at the standard tier's default", {
      providerId: input.providerId,
      keyId: input.lease.poolKeyId,
      runId: input.runId,
      index: input.index,
      error: errorName(error),
    });
  } finally {
    clearTimeout(timer);
  }
  return estimateCost(usage, DEFAULT_TIER_PRICES.standard);
}

async function recordPoolCooldown(
  store: CommercialPoolStore,
  keyId: string,
  until: number,
  reason: string,
  disable: boolean,
  holder?: string,
): Promise<void> {
  const key = commercialPoolCooldownKey(keyId);
  for (let attempt = 0; attempt < WRITE_RETRIES; attempt += 1) {
    const current = await store.getTagged(key);
    if (current === undefined) {
      const body = JSON.stringify({
        until,
        reason,
        failures: 1,
        ...(disable ? { disabled: true } : {}),
        ...(holder === undefined ? {} : { holder }),
      });
      if ((await store.createText(key, body)) !== undefined) return;
      continue;
    }
    const existing = parseJson(current.text, poolCooldownSchema);
    if (existing !== undefined && holder !== undefined && existing.holder === holder) return;
    const next = {
      until: existing === undefined ? until : Math.max(existing.until, until),
      reason,
      failures: (existing?.failures ?? 0) + 1,
      ...(disable || existing?.disabled === true ? { disabled: true } : {}),
      ...(holder === undefined ? {} : { holder }),
    };
    if ((await store.replaceText(key, JSON.stringify(next), current.etag)) !== undefined) return;
  }
}

async function takePoolSlot(
  input: CommercialPoolAcquireInput,
  entry: CommercialPoolKey,
  lease: PoolLease,
): Promise<{ slot: number; etag: string; previous?: PoolLease } | undefined> {
  const limit = entry.concurrencyLimit;
  const body = () => JSON.stringify(lease);
  const done = async (held: PoolLease | undefined): Promise<boolean> =>
    held === undefined ||
    held.expiresAt <= input.now() ||
    (held.runId === lease.runId && held.index === lease.index) ||
    !(await input.executionRunning(held.executionArn));

  const first = Math.floor(input.random() * limit) % limit;
  const slots = Array.from({ length: limit }, (_, i) => (first + i) % limit);
  const busy: number[] = [];
  for (const slot of slots) {
    const etag = await input.poolStore.createText(commercialPoolLeaseKey(entry.id, slot), body());
    if (etag !== undefined) return { slot, etag };
    busy.push(slot);
  }
  for (const slot of busy) {
    const key = commercialPoolLeaseKey(entry.id, slot);
    const current = await input.poolStore.getTagged(key);
    if (current === undefined) {
      const etag = await input.poolStore.createText(key, body());
      if (etag !== undefined) return { slot, etag };
      continue;
    }
    const held = parseJson(current.text, poolLeaseSchema);
    if (!(await done(held))) continue;
    const etag = await input.poolStore.replaceText(key, body(), current.etag);
    if (etag === undefined) continue;
    return { slot, etag, ...(held === undefined ? {} : { previous: held }) };
  }
  return undefined;
}

/**
 * Default AWS materializer for Cloud commercial pool entries:
 * - `anthropic` / `openai` -> Secrets Manager `GetSecretValue` (API key)
 * - `bedrock` -> cross-account STS `AssumeRole` when `roleArn` (or `secretId` JSON) is present,
 *   else regional IAM task role (`bedrock_role`).
 */
export function awsCommercialPoolMaterializer(deps: {
  readSecret(secretId: string): Promise<{ value: string; versionId?: string }>;
  sts?: Pick<STSClient, "send"> | undefined;
}): (entry: CommercialPoolKey) => Promise<MaterializedPoolCredential> {
  return async (entry) => {
    if (entry.vendor === "bedrock") {
      let roleArn = entry.roleArn;
      let externalId = entry.externalId;
      let region = entry.region ?? DEFAULT_BYO_AWS_REGION;
      let versionId: string | undefined;
      if (roleArn === undefined && entry.secretId !== undefined) {
        const secret = await deps.readSecret(entry.secretId);
        versionId = secret.versionId;
        const parsed = z
          .object({
            roleArn: z.string().min(20),
            externalId: z.string().regex(COMMERCIAL_POOL_EXTERNAL_ID_PATTERN).max(128).optional(),
            region: z.string().min(4).optional(),
          })
          .parse(JSON.parse(secret.value));
        roleArn = validateByoRoleArn(parsed.roleArn);
        externalId = parsed.externalId ?? externalId;
        if (parsed.region !== undefined && COMMERCIAL_BEDROCK_REGIONS.has(parsed.region)) {
          region = parsed.region;
        }
      }
      if (roleArn !== undefined) {
        if (deps.sts === undefined) {
          throw new Error("STS client is not configured for commercial Bedrock role.");
        }
        if (!isValidPoolExternalId(externalId)) {
          throw new Error(
            `Commercial Bedrock pool key ${entry.id} with roleArn requires an externalId starting with "lgtmoose-".`,
          );
        }
        const reply = await deps.sts.send(
          new AssumeRoleCommand({
            RoleArn: validateByoRoleArn(roleArn),
            RoleSessionName: `lgtmoose-pool-${entry.id}`.slice(0, 64),
            DurationSeconds: COMMERCIAL_POOL_STS_DURATION_SECONDS,
            ExternalId: externalId,
          }),
        );
        const creds = reply.Credentials;
        if (!creds?.AccessKeyId || !creds.SecretAccessKey || !creds.SessionToken) {
          throw new Error(`AssumeRole returned incomplete credentials for pool key ${entry.id}.`);
        }
        return {
          kind: "bedrock_sts",
          credentials: {
            accessKeyId: creds.AccessKeyId,
            secretAccessKey: creds.SecretAccessKey,
            sessionToken: creds.SessionToken,
            region,
          },
          ...(versionId === undefined ? {} : { versionId }),
        };
      }
      return { kind: "bedrock_role", region };
    }

    if (entry.secretId === undefined) {
      throw new Error(`Commercial pool key ${entry.id} (${entry.vendor}) has no secretId.`);
    }
    const { value, versionId } = await deps.readSecret(entry.secretId);
    const trimmed = value.trim();
    if (trimmed === "") {
      throw new Error(`Commercial pool secret for ${entry.id} is empty.`);
    }
    return {
      kind: "api_key",
      apiKey: trimmed,
      ...(versionId === undefined ? {} : { versionId }),
    };
  };
}

function emit(
  input: {
    pool: CommercialPoolBrokerDeps;
    audit: (event: string, fields: Record<string, unknown>) => void;
  },
  metricName: CommercialPoolMetricName,
  fields: Record<string, unknown>,
): void {
  if (input.pool.emitMetric !== undefined) {
    input.pool.emitMetric(metricName, fields);
    return;
  }
  emitCommercialPoolMetric((msg, extra) => input.audit(msg, extra), metricName, fields);
}

/**
 * Acquires a commercial pool key lease in strict vendor precedence (`anthropic -> bedrock -> openai`),
 * skipping any key that is cooling down, disabled, over its spend cap, or busy — rotating
 * immediately without pausing reviews while any healthy key remains.
 */
export async function acquireCommercialPoolLease(
  input: CommercialPoolAcquireInput,
): Promise<CommercialPoolHeldLease> {
  const candidates = orderCommercialPoolKeys(
    input.pool.keys,
    input.providerId,
    input.expectedVendor,
  );
  if (candidates.length === 0) {
    throw new CommercialPoolExhaustedError(input.providerId, "no commercial pool keys configured");
  }

  const spendStore = input.pool.spend ?? s3CommercialPoolSpendStore(input.poolStore);
  const now = input.now();
  let busyLimit: number | undefined;
  let lastReason = "all commercial pool keys unavailable";

  for (const entry of candidates) {
    const cooldownObj = await input.poolStore.getTagged(commercialPoolCooldownKey(entry.id));
    const cooldown = parseJson(cooldownObj?.text, poolCooldownSchema);
    if (cooldown !== undefined && (cooldown.disabled === true || cooldown.until > now)) {
      lastReason = `${entry.id} cooling down (${cooldown.reason})`;
      input.audit("commercial pool key skipped: cooling down", {
        providerId: input.providerId,
        keyId: entry.id,
        vendor: entry.vendor,
        reason: cooldown.reason,
        runId: input.runId,
        index: input.index,
      });
      continue;
    }

    if (entry.spendCapUsd !== undefined) {
      const spentUsd = await spendStore.spentUsd(entry.id, now);
      if (spentUsd >= entry.spendCapUsd) {
        lastReason = `${entry.id} spend cap reached ($${entry.spendCapUsd})`;
        emit(input, COMMERCIAL_POOL_KEY_EXHAUSTED_METRIC, {
          vendor: entry.vendor,
          keyId: entry.id,
          reason: "spend_cap_reached",
          spentUsd,
          spendCapUsd: entry.spendCapUsd,
        });
        emit(input, COMMERCIAL_POOL_FAILOVER_METRIC, {
          vendor: entry.vendor,
          keyId: entry.id,
          reason: "spend_cap_reached",
        });
        input.audit("commercial pool key skipped: spend cap reached", {
          providerId: input.providerId,
          keyId: entry.id,
          vendor: entry.vendor,
          spentUsd,
          spendCapUsd: entry.spendCapUsd,
          runId: input.runId,
          index: input.index,
        });
        continue;
      }
      if (spentUsd >= entry.spendCapUsd * SPEND_WARNING_RATIO) {
        emit(input, COMMERCIAL_POOL_SPEND_WARNING_METRIC, {
          vendor: entry.vendor,
          keyId: entry.id,
          spentUsd,
          spendCapUsd: entry.spendCapUsd,
        });
      }
    }

    const lease: PoolLease = {
      holder: input.newToken(),
      runId: input.runId,
      index: input.index,
      executionArn: input.executionArn,
      versionId: "pool-pending",
      takenAt: now,
      expiresAt: now + input.leaseTtlMs,
      poolKeyId: entry.id,
    };
    const got = await takePoolSlot(input, entry, lease);
    if (got === undefined) {
      busyLimit = busyLimit ?? entry.concurrencyLimit;
      lastReason = `${entry.id} all ${entry.concurrencyLimit} slots busy`;
      input.audit("commercial pool key busy; trying next key", {
        providerId: input.providerId,
        keyId: entry.id,
        vendor: entry.vendor,
        concurrencyLimit: entry.concurrencyLimit,
        runId: input.runId,
        index: input.index,
      });
      continue;
    }

    const slotKey = commercialPoolLeaseKey(entry.id, got.slot);
    if (
      got.previous !== undefined &&
      (got.previous.runId !== input.runId || got.previous.index !== input.index)
    ) {
      await input.handoffStore
        ?.delete?.(
          handoffKey(got.previous.runId, got.previous.index, input.providerId, input.tenantId),
        )
        .catch(() => undefined);
    }

    let materialized: MaterializedPoolCredential | undefined;
    let handoffWritten = false;
    let poolRegion = entry.region;
    let versionId = "pool-v1";
    try {
      if (input.pool.materialize !== undefined) {
        materialized = await input.pool.materialize(entry);
        versionId = materialized.versionId ?? versionId;
        if (materialized.kind === "bedrock_sts") {
          poolRegion = materialized.credentials.region;
        } else if (materialized.kind === "bedrock_role") {
          poolRegion = materialized.region;
        }
        if (
          materialized.kind !== "bedrock_role" &&
          input.pool.seal !== undefined &&
          input.handoffStore?.putText !== undefined &&
          input.tenantId !== undefined
        ) {
          const payload =
            materialized.kind === "api_key"
              ? byoHandoffPayload({
                  kind: "api-key",
                  auth: "api-key",
                  value: materialized.apiKey,
                })
              : byoHandoffPayload({
                  kind: "bedrock-sts",
                  auth: "bedrock",
                  accessKeyId: materialized.credentials.accessKeyId,
                  secretAccessKey: materialized.credentials.secretAccessKey,
                  sessionToken: materialized.credentials.sessionToken,
                  region: materialized.credentials.region,
                });
          const sealed = await input.pool.seal(payload, {
            runId: input.runId,
            index: input.index,
            tenantId: input.tenantId,
            providerId: input.providerId,
          });
          await input.handoffStore.putText(
            handoffKey(input.runId, input.index, input.providerId, input.tenantId),
            sealed.body,
          );
          handoffWritten = true;
        }
      }
    } catch (error) {
      await input.poolStore.deleteIfMatch(slotKey, got.etag).catch(() => undefined);
      await input.handoffStore
        ?.delete?.(handoffKey(input.runId, input.index, input.providerId, input.tenantId))
        .catch(() => undefined);
      const errMsg = redactByoError(
        error instanceof Error ? `${errorName(error)}: ${error.message}` : String(error),
      );
      lastReason = `${entry.id} materialization failed (${errMsg})`;
      await recordPoolCooldown(
        input.poolStore,
        entry.id,
        now + (entry.cooldownMs ?? DEFAULT_COOLDOWN_MS.auth),
        "materialize_failed",
        false,
        lease.holder,
      ).catch(() => undefined);
      emit(input, COMMERCIAL_POOL_KEY_EXHAUSTED_METRIC, {
        vendor: entry.vendor,
        keyId: entry.id,
        reason: "materialize_failed",
      });
      emit(input, COMMERCIAL_POOL_FAILOVER_METRIC, {
        vendor: entry.vendor,
        keyId: entry.id,
        reason: "materialize_failed",
      });
      input.audit("commercial pool key failed; rotating to next key", {
        providerId: input.providerId,
        keyId: entry.id,
        vendor: entry.vendor,
        reason: errMsg,
        runId: input.runId,
        index: input.index,
      });
      continue;
    }

    await input.poolStore
      .replaceText(slotKey, JSON.stringify({ ...lease, versionId }), got.etag)
      .catch(() => undefined);
    input.audit("commercial pool lease taken", {
      ...(input.tenantId === undefined ? {} : { tenantId: input.tenantId }),
      providerId: input.providerId,
      keyId: entry.id,
      vendor: entry.vendor,
      ...(poolRegion === undefined ? {} : { region: poolRegion }),
      slot: got.slot,
      versionId,
      handoff: handoffWritten,
      billingSource: "pool",
      isByo: false,
      runId: input.runId,
      index: input.index,
    });
    return {
      slot: got.slot,
      holder: lease.holder,
      versionId,
      handoff: handoffWritten,
      isByo: false,
      billingSource: "pool",
      poolKeyId: entry.id,
      poolVendor: entry.vendor,
      ...(poolRegion === undefined ? {} : { poolRegion }),
    };
  }

  if (busyLimit !== undefined) {
    throw new CommercialPoolBusyError(input.providerId, busyLimit);
  }
  emit(input, COMMERCIAL_POOL_EXHAUSTED_METRIC, {
    providerId: input.providerId,
    reason: redactByoError(lastReason),
  });
  input.audit("all commercial pool keys exhausted", {
    providerId: input.providerId,
    reason: redactByoError(lastReason),
    runId: input.runId,
    index: input.index,
  });
  throw new CommercialPoolExhaustedError(input.providerId, lastReason);
}

/** Releases a commercial pool slot, settles spend against the key's cap, and triggers 429/error failover cooldown. */
export async function releaseCommercialPoolLease(
  input: CommercialPoolReleaseInput,
): Promise<{ failover: boolean; failureReason?: string }> {
  const key = commercialPoolLeaseKey(input.lease.poolKeyId, input.lease.slot);
  const current = await input.poolStore.getTagged(key);
  const held = parseJson(current?.text, poolLeaseSchema);
  const ours =
    held !== undefined &&
    held.holder === input.lease.holder &&
    held.runId === input.runId &&
    held.index === input.index;
  const sameBatchRetried =
    !ours && held !== undefined && held.runId === input.runId && held.index === input.index;
  if (!sameBatchRetried) {
    await input.handoffStore
      ?.delete?.(handoffKey(input.runId, input.index, input.providerId, input.tenantId))
      .catch(() => undefined);
  }

  const entry = input.pool.keys.find((item) => item.id === input.lease.poolKeyId);
  const now = input.now();
  const output = ownOutput(input.output, ours ? held : undefined);
  // Before the charge, so a retry that finds the lease charged has nothing else to count.
  const failure = classifyCommercialPoolFailure(output, entry);
  if (failure !== undefined) {
    await recordPoolCooldown(
      input.poolStore,
      input.lease.poolKeyId,
      now + failure.cooldownMs,
      failure.reason,
      failure.disable,
      input.lease.holder,
    );
    const vendor = entry?.vendor ?? input.lease.poolVendor ?? "unknown";
    emit(input, COMMERCIAL_POOL_FAILOVER_METRIC, {
      vendor,
      keyId: input.lease.poolKeyId,
      reason: failure.reason,
    });
    if (failure.disable || failure.kind === "quota_exhausted") {
      emit(input, COMMERCIAL_POOL_KEY_EXHAUSTED_METRIC, {
        vendor,
        keyId: input.lease.poolKeyId,
        reason: failure.reason,
      });
    }
  }

  const costUsd = held?.charged === true ? 0 : await reportedCostUsd(input, output);
  // Said on the try that fails: a retry that finds the mark can't tell whether the charge was made.
  const mayBeMissing = (error: unknown) =>
    input.audit("commercial pool charge may be missing", {
      ...(input.tenantId === undefined ? {} : { tenantId: input.tenantId }),
      providerId: input.providerId,
      keyId: input.lease.poolKeyId,
      runId: input.runId,
      index: input.index,
      costUsd,
      error: errorName(error),
    });
  let etag = current?.etag;
  let charge = costUsd > 0;
  if (charge && ours && etag !== undefined) {
    // Marked first, so a retry of a release that fails after the charge doesn't charge again. The
    // task is done, so the lease is marked expired too: its slot is free even if every retry fails.
    const marked = { ...held, charged: true, expiresAt: now };
    try {
      etag = await input.poolStore.replaceText(key, JSON.stringify(marked), etag);
    } catch (error) {
      // The mark may be there, and a retry that finds it doesn't charge.
      if (!chargeRefused(error)) mayBeMissing(error);
      throw error;
    }
    // Taken over since it was read: not this attempt's any more.
    charge = etag !== undefined;
  }
  if (charge) {
    const spendStore = input.pool.spend ?? s3CommercialPoolSpendStore(input.poolStore);
    let totalSpent: number;
    try {
      totalSpent = await spendStore.recordSpend(input.lease.poolKeyId, costUsd, now);
    } catch (error) {
      // Not charged: the mark comes off, so the retry charges. That's best effort: when another
      // task has taken the slot since, or this write fails too, the charge is lost.
      const unmarked =
        etag !== undefined && chargeRefused(error)
          ? await input.poolStore
              .replaceText(key, JSON.stringify(held), etag)
              .catch(() => undefined)
          : undefined;
      if (unmarked === undefined) mayBeMissing(error);
      throw error;
    }
    if (entry?.spendCapUsd !== undefined) {
      if (totalSpent >= entry.spendCapUsd) {
        emit(input, COMMERCIAL_POOL_KEY_EXHAUSTED_METRIC, {
          vendor: entry.vendor,
          keyId: entry.id,
          reason: "spend_cap_reached",
          spentUsd: totalSpent,
          spendCapUsd: entry.spendCapUsd,
        });
      } else if (totalSpent >= entry.spendCapUsd * SPEND_WARNING_RATIO) {
        emit(input, COMMERCIAL_POOL_SPEND_WARNING_METRIC, {
          vendor: entry.vendor,
          keyId: entry.id,
          spentUsd: totalSpent,
          spendCapUsd: entry.spendCapUsd,
        });
      }
    }
  }

  if (ours && etag !== undefined) {
    await input.poolStore.deleteIfMatch(key, etag);
  }
  input.audit("commercial pool lease given back", {
    ...(input.tenantId === undefined ? {} : { tenantId: input.tenantId }),
    providerId: input.providerId,
    keyId: input.lease.poolKeyId,
    ...(entry === undefined ? {} : { vendor: entry.vendor }),
    runId: input.runId,
    index: input.index,
    slot: input.lease.slot,
    held: ours,
    billingSource: "pool",
    isByo: false,
    ...(failure === undefined ? {} : { failover: true, failureReason: failure.reason }),
  });

  return failure === undefined
    ? { failover: false }
    : { failover: true, failureReason: failure.reason };
}
