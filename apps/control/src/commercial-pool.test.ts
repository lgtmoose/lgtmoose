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
  commercialPoolCooldownKey,
  commercialPoolFromEnv,
  commercialPoolLeaseKey,
  commercialPoolSpendKey,
  compatiblePoolVendor,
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
    send: vi.fn(async (cmd: { input: { RoleArn?: string; ExternalId?: string } }) => ({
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
      claude: { harness: "claude-code", auth: "api-key", limit: 8 },
      bedrock: { harness: "claude-code", auth: "bedrock", limit: 8 },
      codex: { harness: "codex", auth: "api-key", limit: 8 },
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
    fakeSts,
    advanceMs: (ms: number) => {
      nowMs += ms;
    },
  };
}

describe("Cloud commercial model-key pool (NIC-1563)", () => {
  it("parses LGTMOOSE_COMMERCIAL_POOL, orders vendors Anthropic API -> Bedrock -> OpenAI API, and requires lgtmoose-* externalId with roleArn", async () => {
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
    expect(orderCommercialPoolKeys(parsed!, "claude", "anthropic").map((k) => k.id)).toEqual([
      "anth-1",
      "anth-2",
    ]);
    expect(orderCommercialPoolKeys(parsed!, "bedrock", "bedrock").map((k) => k.id)).toEqual([
      "bedrock-east",
      "bedrock-west",
    ]);
    expect(orderCommercialPoolKeys(parsed!, "codex", "openai").map((k) => k.id)).toEqual([
      "openai-1",
    ]);

    expect(compatiblePoolVendor({ harness: "claude-code", auth: "api-key" }, "claude")).toBe(
      "anthropic",
    );
    expect(compatiblePoolVendor({ harness: "claude-code", auth: "bedrock" }, "bedrock")).toBe(
      "bedrock",
    );
    expect(compatiblePoolVendor({ harness: "codex", auth: "api-key" }, "codex")).toBe("openai");
    expect(
      compatiblePoolVendor({ harness: "grok-build", auth: "service-account" }, "grok"),
    ).toBeUndefined();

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

    // Bedrock pool roleArn without a lgtmoose-* externalId is rejected at config validation AND materialization.
    expect(() =>
      commercialPoolFromEnv({
        [COMMERCIAL_POOL_ENV]: JSON.stringify([
          {
            id: "bedrock-no-ext",
            vendor: "bedrock",
            region: "us-east-1",
            roleArn: "arn:aws:iam::111122223333:role/BedrockPool",
          },
        ]),
      }),
    ).toThrow(/lgtmoose-/);

    expect(() =>
      commercialPoolFromEnv({
        [COMMERCIAL_POOL_ENV]: JSON.stringify([
          {
            id: "bedrock-bad-ext",
            vendor: "bedrock",
            region: "us-east-1",
            roleArn: "arn:aws:iam::111122223333:role/BedrockPool",
            externalId: "other-prefix-123",
          },
        ]),
      }),
    ).toThrow();

    const mat = awsCommercialPoolMaterializer({
      readSecret: async () => ({
        value: JSON.stringify({
          roleArn: "arn:aws:iam::111122223333:role/BedrockFromSecret",
          region: "us-east-1",
        }),
      }),
      sts: { send: vi.fn() } as unknown as Pick<STSClient, "send">,
    });
    await expect(
      mat({
        id: "bedrock-secret-missing-ext",
        vendor: "bedrock",
        secretId: "lgtmoose/provider/bedrock-pool",
        concurrencyLimit: 1,
      }),
    ).rejects.toThrow(/lgtmoose-/);
  });

  it("rotates across same-vendor keys and Bedrock regions on concurrency saturation without leaking cross-vendor keys", async () => {
    const env = makeBroker();
    // claude only rotates across Anthropic keys (anth-1 -> anth-2), never poisoning claude with OpenAI/Bedrock.
    const a1 = await acquireLease(env.deps, {
      action: "acquire",
      tenantId: TENANT_A,
      providerId: "claude",
      runId: RUN_ID,
      index: 0,
      executionArn: "arn:aws:states:us-east-1:111:execution:a:1",
    });
    const a2 = await acquireLease(env.deps, {
      action: "acquire",
      tenantId: TENANT_B,
      providerId: "claude",
      runId: RUN_ID,
      index: 1,
      executionArn: "arn:aws:states:us-east-1:111:execution:a:2",
    });
    expect([a1.poolKeyId, a2.poolKeyId]).toEqual(["anth-1", "anth-2"]);
    expect([a1.poolVendor, a2.poolVendor]).toEqual(["anthropic", "anthropic"]);

    const claudeBusy = await acquireLease(env.deps, {
      action: "acquire",
      tenantId: TENANT_A,
      providerId: "claude",
      runId: RUN_ID,
      index: 2,
      executionArn: "arn:aws:states:us-east-1:111:execution:a:3",
    }).catch((err: unknown) => err);
    expect(claudeBusy).toBeInstanceOf(CommercialPoolBusyError);
    expect((claudeBusy as Error).name).toBe("Lgtmoose.CredentialBusy");

    // bedrock independently rotates across us-east-1 -> us-west-2, passing ExternalId to STS AssumeRole.
    const b1 = await acquireLease(env.deps, {
      action: "acquire",
      tenantId: TENANT_A,
      providerId: "bedrock",
      runId: RUN_ID,
      index: 3,
      executionArn: "arn:aws:states:us-east-1:111:execution:b:1",
    });
    const b2 = await acquireLease(env.deps, {
      action: "acquire",
      tenantId: TENANT_B,
      providerId: "bedrock",
      runId: RUN_ID,
      index: 4,
      executionArn: "arn:aws:states:us-east-1:111:execution:b:2",
    });
    expect([b1.poolKeyId, b2.poolKeyId]).toEqual(["bedrock-east", "bedrock-west"]);
    expect([b1.poolRegion, b2.poolRegion]).toEqual(["us-east-1", "us-west-2"]);
    expect(env.fakeSts.send).toHaveBeenCalledWith(
      expect.objectContaining({
        input: expect.objectContaining({ ExternalId: "lgtmoose-pool-east" }),
      }),
    );

    // codex leases only OpenAI keys.
    const c1 = await acquireLease(env.deps, {
      action: "acquire",
      tenantId: TENANT_A,
      providerId: "codex",
      runId: RUN_ID,
      index: 5,
      executionArn: "arn:aws:states:us-east-1:111:execution:c:1",
    });
    expect(c1.poolKeyId).toBe("openai-1");
    expect(c1.poolVendor).toBe("openai");

    // Releasing anth-1 makes anth-1 immediately eligible again.
    await releaseLease(
      env.deps,
      {
        action: "release",
        tenantId: TENANT_A,
        providerId: "claude",
        runId: RUN_ID,
        index: 0,
        lease: a1,
      },
      JSON.stringify({ version: 1, index: 0, transcriptKeys: [] }),
    );
    const aReused = await acquireLease(env.deps, {
      action: "acquire",
      tenantId: TENANT_B,
      providerId: "claude",
      runId: RUN_ID,
      index: 6,
      executionArn: "arn:aws:states:us-east-1:111:execution:a:4",
    });
    expect(aReused.poolKeyId).toBe("anth-1");
  });

  it("enforces per-key spend caps via explicit costUsd and Codex token-only usage estimates", async () => {
    const env = makeBroker();
    // 1. Explicit costUsd on Anthropic ($8.50 -> 85% warning; +$2.00 -> >= $10 cap).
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
      JSON.stringify({ version: 1, index: 0, transcriptKeys: [], usage: { costUsd: 8.5 } }),
    );
    expect(
      env.metrics.some(
        (m) => m.name === COMMERCIAL_POOL_SPEND_WARNING_METRIC && m.fields.keyId === "anth-1",
      ),
    ).toBe(true);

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

    // Next acquire across any tenant skips over-budget anth-1 and leases anth-2.
    const l3 = await acquireLease(env.deps, {
      action: "acquire",
      tenantId: TENANT_B,
      providerId: "claude",
      runId: RUN_ID,
      index: 2,
      executionArn: "arn:aws:states:us-east-1:111:execution:b:1",
    });
    expect(l3.poolKeyId).toBe("anth-2");

    // 2. Codex reports only token counts (no costUsd): estimateCost computes $18 (90% of $20 cap -> warning)
    // and another $3.00 pushes openai-1 past $20 -> CommercialPoolKeyExhausted + CommercialPoolExhaustedError.
    const o1 = await acquireLease(env.deps, {
      action: "acquire",
      tenantId: TENANT_A,
      providerId: "codex",
      runId: RUN_ID,
      index: 3,
      executionArn: "arn:aws:states:us-east-1:111:execution:c:1",
    });
    await releaseLease(
      env.deps,
      {
        action: "release",
        tenantId: TENANT_A,
        providerId: "codex",
        runId: RUN_ID,
        index: 3,
        lease: o1,
      },
      JSON.stringify({
        version: 1,
        index: 3,
        transcriptKeys: [],
        // standard prices: input=$3/M, output=$15/M => 1M*3 + 1M*15 = $18.00 (90% of $20 cap)
        usage: { inputTokens: 1_000_000, outputTokens: 1_000_000 },
      }),
    );
    expect(
      env.metrics.some(
        (m) => m.name === COMMERCIAL_POOL_SPEND_WARNING_METRIC && m.fields.keyId === "openai-1",
      ),
    ).toBe(true);

    const o2 = await acquireLease(env.deps, {
      action: "acquire",
      tenantId: TENANT_B,
      providerId: "codex",
      runId: RUN_ID,
      index: 4,
      executionArn: "arn:aws:states:us-east-1:111:execution:c:2",
    });
    await releaseLease(
      env.deps,
      {
        action: "release",
        tenantId: TENANT_B,
        providerId: "codex",
        runId: RUN_ID,
        index: 4,
        lease: o2,
      },
      JSON.stringify({
        version: 1,
        index: 4,
        transcriptKeys: [],
        usage: { inputTokens: 1_000_000 }, // +$3.00 => $21.00 >= $20 cap
      }),
    );
    expect(
      env.metrics.some(
        (m) => m.name === COMMERCIAL_POOL_KEY_EXHAUSTED_METRIC && m.fields.keyId === "openai-1",
      ),
    ).toBe(true);
    await expect(
      acquireLease(env.deps, {
        action: "acquire",
        tenantId: TENANT_A,
        providerId: "codex",
        runId: RUN_ID,
        index: 5,
        executionArn: "arn:aws:states:us-east-1:111:execution:c:3",
      }),
    ).rejects.toBeInstanceOf(CommercialPoolExhaustedError);
  });

  it("instantly fails over on 429, missing secret, 5xx, and auth errors across provider chain claude -> bedrock -> codex", async () => {
    const env = makeBroker();

    // claude: anth-1 hits 429 -> rotates to anth-2; anth-2 secret missing -> exhausts claude without pausing or leaking openai/bedrock into claude.
    const a1 = await acquireLease(env.deps, {
      action: "acquire",
      tenantId: TENANT_A,
      providerId: "claude",
      runId: RUN_ID,
      index: 0,
      executionArn: "arn:aws:states:us-east-1:111:execution:a:1",
    });
    expect(a1.poolKeyId).toBe("anth-1");
    await releaseLease(
      env.deps,
      {
        action: "release",
        tenantId: TENANT_A,
        providerId: "claude",
        runId: RUN_ID,
        index: 0,
        lease: a1,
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

    // anth-2 succeeds until its secret vanishes -> fails over cleanly out of claude to bedrock.
    env.secretValues.delete("lgtmoose/provider/commercial-anth-2");
    await expect(
      acquireLease(env.deps, {
        action: "acquire",
        tenantId: TENANT_B,
        providerId: "claude",
        runId: RUN_ID,
        index: 1,
        executionArn: "arn:aws:states:us-east-1:111:execution:a:2",
      }),
    ).rejects.toBeInstanceOf(CommercialPoolExhaustedError);
    expect(
      env.metrics.some(
        (m) => m.name === COMMERCIAL_POOL_EXHAUSTED_METRIC && m.fields.providerId === "claude",
      ),
    ).toBe(true);

    // Workflow moves to bedrock: bedrock-east -> 503 -> rotates to bedrock-west -> quota -> exhausts bedrock cleanly.
    const b1 = await acquireLease(env.deps, {
      action: "acquire",
      tenantId: TENANT_B,
      providerId: "bedrock",
      runId: RUN_ID,
      index: 2,
      executionArn: "arn:aws:states:us-east-1:111:execution:b:1",
    });
    expect(b1.poolKeyId).toBe("bedrock-east");
    await releaseLease(
      env.deps,
      {
        action: "release",
        tenantId: TENANT_B,
        providerId: "bedrock",
        runId: RUN_ID,
        index: 2,
        lease: b1,
      },
      JSON.stringify({
        version: 1,
        index: 2,
        transcriptKeys: [],
        error: "503 Service Unavailable",
      }),
    );
    const b2 = await acquireLease(env.deps, {
      action: "acquire",
      tenantId: TENANT_A,
      providerId: "bedrock",
      runId: RUN_ID,
      index: 3,
      executionArn: "arn:aws:states:us-east-1:111:execution:b:2",
    });
    expect(b2.poolKeyId).toBe("bedrock-west");
    await releaseLease(
      env.deps,
      {
        action: "release",
        tenantId: TENANT_A,
        providerId: "bedrock",
        runId: RUN_ID,
        index: 3,
        lease: b2,
      },
      JSON.stringify({
        version: 1,
        index: 3,
        transcriptKeys: [],
        error: "plan_limit: insufficient_quota",
      }),
    );
    await expect(
      acquireLease(env.deps, {
        action: "acquire",
        tenantId: TENANT_A,
        providerId: "bedrock",
        runId: RUN_ID,
        index: 4,
        executionArn: "arn:aws:states:us-east-1:111:execution:b:3",
      }),
    ).rejects.toBeInstanceOf(CommercialPoolExhaustedError);

    // Workflow moves to codex: openai-1 -> 401 auth error -> disabled permanently until cleared.
    const c1 = await acquireLease(env.deps, {
      action: "acquire",
      tenantId: TENANT_A,
      providerId: "codex",
      runId: RUN_ID,
      index: 5,
      executionArn: "arn:aws:states:us-east-1:111:execution:c:1",
    });
    expect(c1.poolKeyId).toBe("openai-1");
    await releaseLease(
      env.deps,
      {
        action: "release",
        tenantId: TENANT_A,
        providerId: "codex",
        runId: RUN_ID,
        index: 5,
        lease: c1,
      },
      JSON.stringify({
        version: 1,
        index: 5,
        transcriptKeys: [],
        error: "auth: 401 invalid_api_key sk-openai-pool-1-secret",
      }),
    );
    await expect(
      acquireLease(env.deps, {
        action: "acquire",
        tenantId: TENANT_A,
        providerId: "codex",
        runId: RUN_ID,
        index: 6,
        executionArn: "arn:aws:states:us-east-1:111:execution:c:2",
      }),
    ).rejects.toBeInstanceOf(CommercialPoolExhaustedError);

    // After 429 cooldown expires (61s), anth-1 recovers automatically while auth-disabled openai-1 stays disabled.
    env.advanceMs(61_000);
    const recovered = await acquireLease(env.deps, {
      action: "acquire",
      tenantId: TENANT_A,
      providerId: "claude",
      runId: RUN_ID,
      index: 7,
      executionArn: "arn:aws:states:us-east-1:111:execution:a:3",
    });
    expect(recovered.poolKeyId).toBe("anth-1");
    await expect(
      acquireLease(env.deps, {
        action: "acquire",
        tenantId: TENANT_A,
        providerId: "codex",
        runId: RUN_ID,
        index: 8,
        executionArn: "arn:aws:states:us-east-1:111:execution:c:3",
      }),
    ).rejects.toBeInstanceOf(CommercialPoolExhaustedError);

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

  it("gives the lease back, with its spend and cooldown, when pricing its tokens hangs (NIC-2455)", async () => {
    const env = makeBroker();
    env.deps.commercialPool = {
      ...env.deps.commercialPool!,
      // A database that takes the query and never answers.
      priceTokens: () => new Promise(() => undefined),
    };
    const batch = { tenantId: TENANT_A, providerId: "codex", runId: RUN_ID, index: 0 };
    const executionArn = "arn:aws:states:us-east-1:111:execution:c:1";
    const lease = await acquireLease(env.deps, { action: "acquire", ...batch, executionArn });
    expect(env.poolStore.objects.has(commercialPoolLeaseKey("openai-1", 0))).toBe(true);

    vi.useFakeTimers();
    try {
      const output = JSON.stringify({
        error: "rate_limit: 429",
        usage: { inputTokens: 1_000_000 },
      });
      let released = false;
      void releaseLease(env.deps, { action: "release", ...batch, lease }, output).then(() => {
        released = true;
      });
      await vi.advanceTimersByTimeAsync(5_000);
      expect(released).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
    const stored = (key: string) => JSON.parse(env.poolStore.objects.get(key)?.text ?? "{}");
    expect(env.poolStore.objects.has(commercialPoolLeaseKey("openai-1", 0))).toBe(false);
    expect(stored(commercialPoolSpendKey("openai-1", env.deps.now()))).toMatchObject({
      spentUsd: 3,
    });
    expect(stored(commercialPoolCooldownKey("openai-1"))).toMatchObject({
      reason: "rate_limit_429",
    });
    expect(env.audits.map((audit) => audit.event)).toContain(
      "commercial pool batch priced at the standard tier's default",
    );
  });
});
