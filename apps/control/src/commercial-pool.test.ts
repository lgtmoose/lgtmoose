import type { STSClient } from "@aws-sdk/client-sts";
import { describe, expect, it, vi } from "vitest";
import type { ByoBrokerDeps } from "./byo-credentials.js";
import {
  COMMERCIAL_POOL_ENV,
  COMMERCIAL_POOL_EXHAUSTED_METRIC,
  COMMERCIAL_POOL_FAILOVER_METRIC,
  COMMERCIAL_POOL_KEY_EXHAUSTED_METRIC,
  COMMERCIAL_POOL_SPEND_WARNING_METRIC,
  CommercialPoolBusyError,
  CommercialPoolExhaustedError,
  awsCommercialPoolMaterializer,
  commercialPoolFromEnv,
  orderCommercialPoolKeys,
  type CommercialPoolKey,
  type CommercialPoolMetricName,
} from "./commercial-pool.js";
import { acquireLease, releaseLease, type BrokerDeps } from "./credentials.js";
import { reportCommercialPoolMetric } from "./credentials-aws.js";

function memoryStore() {
  const objects = new Map<string, { text: string; etag: string }>();
  let seq = 0;
  return {
    objects,
    async createText(key: string, text: string) {
      if (objects.has(key)) return undefined;
      seq += 1;
      const etag = `e-${seq}`;
      objects.set(key, { text, etag });
      return etag;
    },
    async replaceText(key: string, text: string, etag: string) {
      const current = objects.get(key);
      if (current === undefined || current.etag !== etag) return undefined;
      seq += 1;
      const nextEtag = `e-${seq}`;
      objects.set(key, { text, etag: nextEtag });
      return nextEtag;
    },
    async getTagged(key: string) {
      return objects.get(key);
    },
    async deleteIfMatch(key: string, etag: string) {
      const current = objects.get(key);
      if (current !== undefined && current.etag === etag) objects.delete(key);
    },
    async putText(key: string, text: string) {
      seq += 1;
      objects.set(key, { text, etag: `e-${seq}` });
    },
    async delete(key: string) {
      objects.delete(key);
    },
  };
}

const POOL_KEYS: CommercialPoolKey[] = [
  {
    id: "openai-1",
    vendor: "openai",
    secretId: "lgtmoose/provider/commercial-openai-1",
    concurrencyLimit: 1,
    spendCapUsd: 20,
    priority: 0,
  },
  {
    id: "bedrock-west",
    vendor: "bedrock",
    region: "us-west-2",
    roleArn: "arn:aws:iam::111122223333:role/BedrockPoolWest",
    externalId: "lgtmoose-pool-west",
    concurrencyLimit: 1,
    spendCapUsd: 50,
    priority: 1,
  },
  {
    id: "anth-2",
    vendor: "anthropic",
    secretId: "lgtmoose/provider/commercial-anth-2",
    concurrencyLimit: 1,
    spendCapUsd: 10,
    priority: 2,
  },
  {
    id: "anth-1",
    vendor: "anthropic",
    secretId: "lgtmoose/provider/commercial-anth-1",
    concurrencyLimit: 1,
    spendCapUsd: 10,
    priority: 1,
  },
  {
    id: "bedrock-east",
    vendor: "bedrock",
    region: "us-east-1",
    roleArn: "arn:aws:iam::111122223333:role/BedrockPoolEast",
    externalId: "lgtmoose-pool-east",
    concurrencyLimit: 1,
    spendCapUsd: 50,
    priority: 0,
  },
];

const TENANT_A = "11111111-1111-4111-8111-111111111111";
const TENANT_B = "22222222-2222-4222-8222-222222222222";
const RUN_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

function makeBroker(overrides: Partial<BrokerDeps> = {}) {
  const tenantStore = memoryStore();
  const poolStore = memoryStore();
  let nowMs = Date.parse("2026-12-12T12:00:00Z");
  let tokenSeq = 0;
  const audits: { event: string; fields: Record<string, unknown> }[] = [];
  const metrics: { name: CommercialPoolMetricName; fields: Record<string, unknown> }[] = [];
  const sealedHandoffs: { payload: string; tenantId: string; providerId: string }[] = [];
  const secretValues = new Map<string, string>([
    ["lgtmoose/provider/commercial-anth-1", "sk-ant-pool-1-secret"],
    ["lgtmoose/provider/commercial-anth-2", "sk-ant-pool-2-secret"],
    ["lgtmoose/provider/commercial-openai-1", "sk-openai-pool-1-secret"],
  ]);

  const fakeSts = {
    send: vi.fn(async (cmd: { input: { RoleArn?: string } }) => ({
      Credentials: {
        AccessKeyId: `ASIA_${cmd.input.RoleArn?.split("/").pop()}`,
        SecretAccessKey: "sts-pool-secret-never-logged",
        SessionToken: "sts-pool-session-token",
      },
    })),
  } as unknown as Pick<STSClient, "send">;

  const deps: BrokerDeps = {
    cloud: true,
    store: tenantStore,
    poolStore,
    secrets: {
      describe: async () => ({
        exists: true,
        deleting: false,
        currentVersion: "v1",
        currentSince: new Date(nowMs),
      }),
      read: async (id) => secretValues.get(id) ?? "",
      readCurrent: async (id) => ({ value: secretValues.get(id) ?? "", versionId: "v1" }),
      write: async () => "v2",
    },
    executionRunning: async () => true,
    credentials: {
      claude: { harness: "claude-code", auth: "bedrock", limit: 8 },
    },
    leaseTtlMs: 600_000,
    now: () => nowMs,
    newToken: () => `tok-${String(++tokenSeq).padStart(16, "0")}`,
    random: () => 0,
    audit: (event, fields) => audits.push({ event, fields }),
    problem: () => undefined,
    commercialPool: {
      keys: POOL_KEYS,
      materialize: awsCommercialPoolMaterializer({
        readSecret: async (id) => {
          const val = secretValues.get(id);
          if (val === undefined) throw new Error(`Missing secret ${id}`);
          return { value: val, versionId: "v1" };
        },
        sts: fakeSts,
      }),
      seal: async (payload, batch) => {
        sealedHandoffs.push({ payload, tenantId: batch.tenantId, providerId: batch.providerId });
        return { body: `sealed:${batch.index}:${payload}` };
      },
      emitMetric: (name, fields) => metrics.push({ name, fields }),
    },
    ...overrides,
  };

  return {
    deps,
    tenantStore,
    poolStore,
    audits,
    metrics,
    sealedHandoffs,
    secretValues,
    advanceMs: (ms: number) => {
      nowMs += ms;
    },
  };
}

describe("Cloud commercial model-key pool (NIC-1563)", () => {
  it("parses LGTMOOSE_COMMERCIAL_POOL and orders vendors Anthropic API -> Bedrock -> OpenAI API", () => {
    expect(commercialPoolFromEnv({})).toBeUndefined();
    const parsed = commercialPoolFromEnv({
      [COMMERCIAL_POOL_ENV]: JSON.stringify(POOL_KEYS),
    });
    expect(parsed).toHaveLength(5);
    expect(orderCommercialPoolKeys(parsed!, "claude").map((k) => k.id)).toEqual([
      "anth-1",
      "anth-2",
      "bedrock-east",
      "bedrock-west",
      "openai-1",
    ]);

    expect(() =>
      commercialPoolFromEnv({
        [COMMERCIAL_POOL_ENV]: JSON.stringify([
          { id: "dup", vendor: "anthropic", secretId: "s1" },
          { id: "dup", vendor: "openai", secretId: "s2" },
        ]),
      }),
    ).toThrow(/Duplicate/);

    expect(() =>
      commercialPoolFromEnv({
        [COMMERCIAL_POOL_ENV]: JSON.stringify([{ id: "bad", vendor: "anthropic" }]),
      }),
    ).toThrow(/secretId/);

    expect(() =>
      commercialPoolFromEnv({
        [COMMERCIAL_POOL_ENV]: JSON.stringify([
          { id: "bad-region", vendor: "bedrock", region: "cn-north-1" },
        ]),
      }),
    ).toThrow(/unsupported Bedrock region/);
  });

  it("rotates across keys, Bedrock regions, and fallback vendors on concurrency saturation without pausing", async () => {
    const env = makeBroker();
    const l1 = await acquireLease(env.deps, {
      action: "acquire",
      tenantId: TENANT_A,
      providerId: "claude",
      runId: RUN_ID,
      index: 0,
      executionArn: "arn:aws:states:us-east-1:111:execution:a:1",
    });
    const l2 = await acquireLease(env.deps, {
      action: "acquire",
      tenantId: TENANT_B,
      providerId: "claude",
      runId: RUN_ID,
      index: 1,
      executionArn: "arn:aws:states:us-east-1:111:execution:a:2",
    });
    const l3 = await acquireLease(env.deps, {
      action: "acquire",
      tenantId: TENANT_A,
      providerId: "claude",
      runId: RUN_ID,
      index: 2,
      executionArn: "arn:aws:states:us-east-1:111:execution:a:3",
    });
    const l4 = await acquireLease(env.deps, {
      action: "acquire",
      tenantId: TENANT_B,
      providerId: "claude",
      runId: RUN_ID,
      index: 3,
      executionArn: "arn:aws:states:us-east-1:111:execution:a:4",
    });
    const l5 = await acquireLease(env.deps, {
      action: "acquire",
      tenantId: TENANT_A,
      providerId: "claude",
      runId: RUN_ID,
      index: 4,
      executionArn: "arn:aws:states:us-east-1:111:execution:a:5",
    });

    expect([l1.poolKeyId, l2.poolKeyId, l3.poolKeyId, l4.poolKeyId, l5.poolKeyId]).toEqual([
      "anth-1",
      "anth-2",
      "bedrock-east",
      "bedrock-west",
      "openai-1",
    ]);
    expect([l1.poolVendor, l3.poolVendor, l5.poolVendor]).toEqual([
      "anthropic",
      "bedrock",
      "openai",
    ]);
    expect(l3.poolRegion).toBe("us-east-1");
    expect(l4.poolRegion).toBe("us-west-2");

    // All 5 keys' concurrency slots are simultaneously busy -> throws CommercialPoolBusyError (Lgtmoose.CredentialBusy) cleanly.
    const busyErr = await acquireLease(env.deps, {
      action: "acquire",
      tenantId: TENANT_A,
      providerId: "claude",
      runId: RUN_ID,
      index: 5,
      executionArn: "arn:aws:states:us-east-1:111:execution:a:6",
    }).catch((err: unknown) => err);
    expect(busyErr).toBeInstanceOf(CommercialPoolBusyError);
    expect((busyErr as Error).name).toBe("Lgtmoose.CredentialBusy");

    // Releasing anth-1 makes anth-1 immediately eligible again.
    await releaseLease(
      env.deps,
      {
        action: "release",
        tenantId: TENANT_A,
        providerId: "claude",
        runId: RUN_ID,
        index: 0,
        lease: l1,
      },
      JSON.stringify({ version: 1, index: 0, transcriptKeys: [] }),
    );
    const l6 = await acquireLease(env.deps, {
      action: "acquire",
      tenantId: TENANT_B,
      providerId: "claude",
      runId: RUN_ID,
      index: 6,
      executionArn: "arn:aws:states:us-east-1:111:execution:a:7",
    });
    expect(l6.poolKeyId).toBe("anth-1");
  });

  it("enforces per-key spend caps, warns at 80%, and rotates past over-budget keys without pausing", async () => {
    const env = makeBroker();
    const l1 = await acquireLease(env.deps, {
      action: "acquire",
      tenantId: TENANT_A,
      providerId: "claude",
      runId: RUN_ID,
      index: 0,
      executionArn: "arn:aws:states:us-east-1:111:execution:a:1",
    });
    // Report $8.50 on $10 cap -> 85% triggers CommercialPoolSpendWarning.
    await releaseLease(
      env.deps,
      {
        action: "release",
        tenantId: TENANT_A,
        providerId: "claude",
        runId: RUN_ID,
        index: 0,
        lease: l1,
      },
      JSON.stringify({ version: 1, index: 0, transcriptKeys: [], usage: { costUsd: 8.5 } }),
    );
    expect(env.metrics.some((m) => m.name === COMMERCIAL_POOL_SPEND_WARNING_METRIC)).toBe(true);

    // Another $2.00 pushes anth-1 to $10.50 (>= $10 cap) -> emits CommercialPoolKeyExhausted.
    const l2 = await acquireLease(env.deps, {
      action: "acquire",
      tenantId: TENANT_A,
      providerId: "claude",
      runId: RUN_ID,
      index: 1,
      executionArn: "arn:aws:states:us-east-1:111:execution:a:2",
    });
    await releaseLease(
      env.deps,
      {
        action: "release",
        tenantId: TENANT_A,
        providerId: "claude",
        runId: RUN_ID,
        index: 1,
        lease: l2,
      },
      JSON.stringify({ version: 1, index: 1, transcriptKeys: [], usage: { costUsd: 2 } }),
    );
    expect(
      env.metrics.some(
        (m) => m.name === COMMERCIAL_POOL_KEY_EXHAUSTED_METRIC && m.fields.keyId === "anth-1",
      ),
    ).toBe(true);

    // Next acquire across ANY tenant skips over-budget anth-1 immediately and leases anth-2.
    const l3 = await acquireLease(env.deps, {
      action: "acquire",
      tenantId: TENANT_B,
      providerId: "claude",
      runId: RUN_ID,
      index: 2,
      executionArn: "arn:aws:states:us-east-1:111:execution:b:1",
    });
    expect(l3.poolKeyId).toBe("anth-2");
  });

  it("instantly fails over across 429, secret errors, 5xx, and auth errors, and emits CommercialPoolExhausted when none remain", async () => {
    const env = makeBroker();
    // 1. anth-1 returns HTTP 429 rate limit -> cooldown recorded globally, Tenant B immediately rotates to anth-2.
    const l1 = await acquireLease(env.deps, {
      action: "acquire",
      tenantId: TENANT_A,
      providerId: "claude",
      runId: RUN_ID,
      index: 0,
      executionArn: "arn:aws:states:us-east-1:111:execution:a:1",
    });
    await releaseLease(
      env.deps,
      {
        action: "release",
        tenantId: TENANT_A,
        providerId: "claude",
        runId: RUN_ID,
        index: 0,
        lease: l1,
      },
      JSON.stringify({
        version: 1,
        index: 0,
        transcriptKeys: [],
        error: "rate_limit: 429 Too Many Requests",
      }),
    );
    expect(
      env.metrics.some(
        (m) => m.name === COMMERCIAL_POOL_FAILOVER_METRIC && m.fields.keyId === "anth-1",
      ),
    ).toBe(true);

    // 2. Delete anth-2 secret so materialization fails -> rotates seamlessly to bedrock-east without failing acquire!
    env.secretValues.delete("lgtmoose/provider/commercial-anth-2");
    const l2 = await acquireLease(env.deps, {
      action: "acquire",
      tenantId: TENANT_B,
      providerId: "claude",
      runId: RUN_ID,
      index: 1,
      executionArn: "arn:aws:states:us-east-1:111:execution:b:1",
    });
    expect(l2.poolKeyId).toBe("bedrock-east");
    expect(l2.poolVendor).toBe("bedrock");

    // 3. bedrock-east hits 503 -> rotates to bedrock-west; bedrock-west hits quota -> rotates to openai-1!
    await releaseLease(
      env.deps,
      {
        action: "release",
        tenantId: TENANT_B,
        providerId: "claude",
        runId: RUN_ID,
        index: 1,
        lease: l2,
      },
      JSON.stringify({
        version: 1,
        index: 1,
        transcriptKeys: [],
        error: "503 Service Unavailable",
      }),
    );
    const l3 = await acquireLease(env.deps, {
      action: "acquire",
      tenantId: TENANT_A,
      providerId: "claude",
      runId: RUN_ID,
      index: 2,
      executionArn: "arn:aws:states:us-east-1:111:execution:a:2",
    });
    expect(l3.poolKeyId).toBe("bedrock-west");

    await releaseLease(
      env.deps,
      {
        action: "release",
        tenantId: TENANT_A,
        providerId: "claude",
        runId: RUN_ID,
        index: 2,
        lease: l3,
      },
      JSON.stringify({
        version: 1,
        index: 2,
        transcriptKeys: [],
        error: "plan_limit: insufficient_quota",
      }),
    );
    const l4 = await acquireLease(env.deps, {
      action: "acquire",
      tenantId: TENANT_A,
      providerId: "claude",
      runId: RUN_ID,
      index: 3,
      executionArn: "arn:aws:states:us-east-1:111:execution:a:3",
    });
    expect(l4.poolKeyId).toBe("openai-1");
    expect(l4.poolVendor).toBe("openai");

    // 4. openai-1 returns 401 auth error -> disabled; all keys now exhausted -> throws CommercialPoolExhaustedError!
    await releaseLease(
      env.deps,
      {
        action: "release",
        tenantId: TENANT_A,
        providerId: "claude",
        runId: RUN_ID,
        index: 3,
        lease: l4,
      },
      JSON.stringify({
        version: 1,
        index: 3,
        transcriptKeys: [],
        error: "auth: 401 invalid_api_key sk-openai-pool-1-secret",
      }),
    );
    await expect(
      acquireLease(env.deps, {
        action: "acquire",
        tenantId: TENANT_A,
        providerId: "claude",
        runId: RUN_ID,
        index: 4,
        executionArn: "arn:aws:states:us-east-1:111:execution:a:4",
      }),
    ).rejects.toBeInstanceOf(CommercialPoolExhaustedError);
    expect(env.metrics.some((m) => m.name === COMMERCIAL_POOL_EXHAUSTED_METRIC)).toBe(true);

    // 5. After 429 cooldown expires (61s), anth-1 recovers automatically while auth-disabled openai-1 stays disabled.
    env.advanceMs(61_000);
    const recovered = await acquireLease(env.deps, {
      action: "acquire",
      tenantId: TENANT_A,
      providerId: "claude",
      runId: RUN_ID,
      index: 5,
      executionArn: "arn:aws:states:us-east-1:111:execution:a:5",
    });
    expect(recovered.poolKeyId).toBe("anth-1");

    // No plaintext credentials ever appear in audits, metrics, or S3 pool state.
    const dump = JSON.stringify({
      audits: env.audits,
      metrics: env.metrics,
      poolObjects: [...env.poolStore.objects.entries()],
    });
    expect(dump).not.toContain("sk-ant-pool-1-secret");
    expect(dump).not.toContain("sk-openai-pool-1-secret");
    expect(dump).not.toContain("sts-pool-secret-never-logged");
  });

  it("keeps tenant BYO precedence ahead of commercial pool (NIC-1554), bypassing pool exhaustion and spend caps", async () => {
    const byo: ByoBrokerDeps = {
      resolveForProvider: async () => ({
        id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
        tenantId: TENANT_A,
        kind: "anthropic_api_key",
        secretName: "lgtmoose/tenant/111/byo",
        fingerprint: "sk-ant-...byo1",
        roleArn: null,
        externalId: null,
        region: null,
        fallbackToPool: false,
        status: "active",
        lastError: null,
        lastVerifiedAt: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      }),
      materialize: async () => ({
        kind: "api_key",
        providerKind: "anthropic_api_key",
        apiKey: "sk-ant-tenant-byo-priority-key",
        versionId: "byo-v9",
      }),
      seal: async (payload) => ({ body: `byo-sealed:${payload}` }),
      recordVerified: async () => undefined,
      recordFailure: async () => undefined,
    };

    // Pass an exhausted/empty-allowance pool key to confirm BYO never touches pool spend/concurrency.
    const env = makeBroker({
      byo,
      commercialPool: {
        keys: [
          {
            id: "capped-key",
            vendor: "anthropic",
            secretId: "lgtmoose/provider/commercial-anth-1",
            concurrencyLimit: 1,
            spendCapUsd: 0.01,
          },
        ],
        spend: {
          spentUsd: async () => 999,
          recordSpend: async () => 999,
        },
      },
    });

    const lease = await acquireLease(env.deps, {
      action: "acquire",
      tenantId: TENANT_A,
      providerId: "claude",
      runId: RUN_ID,
      index: 0,
      executionArn: "arn:aws:states:us-east-1:111:execution:a:1",
    });
    expect(lease.isByo).toBe(true);
    expect(lease.billingSource).toBe("byo");
    expect(lease.poolKeyId).toBeUndefined();
  });

  it("emits valid CloudWatch EMF JSON with Scope=commercial_pool from reportCommercialPoolMetric", () => {
    const lines: string[] = [];
    const spy = vi
      .spyOn(process.stdout, "write")
      .mockImplementation((chunk: string | Uint8Array) => {
        lines.push(String(chunk));
        return true;
      });
    try {
      reportCommercialPoolMetric(COMMERCIAL_POOL_FAILOVER_METRIC, {
        vendor: "anthropic",
        keyId: "anth-1",
        reason: "rate_limit_429",
      });
      const parsed = JSON.parse(lines.join("")) as Record<string, unknown>;
      expect(parsed).toMatchObject({
        Scope: "commercial_pool",
        [COMMERCIAL_POOL_FAILOVER_METRIC]: 1,
        vendor: "anthropic",
        keyId: "anth-1",
        reason: "rate_limit_429",
      });
      expect(parsed._aws).toMatchObject({
        CloudWatchMetrics: [
          {
            Namespace: "LGTMoose",
            Dimensions: [["Scope"]],
            Metrics: [{ Name: COMMERCIAL_POOL_FAILOVER_METRIC, Unit: "Count" }],
          },
        ],
      });
    } finally {
      spy.mockRestore();
    }
  });
});
