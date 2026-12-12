import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { describe, expect, it } from "vitest";
import {
  ByoPlanError,
  buildByoSecretName,
  deleteByoCredential,
  disableByoCredential,
  generateByoExternalId,
  getByoCredentialByKind,
  isByoKindAllowedForPlan,
  listByoCredentials,
  markByoCredentialError,
  markByoCredentialVerified,
  maskApiKey,
  maskRoleArn,
  redactByoError,
  toPublicByoCredential,
  updateByoCredentialFallback,
  upsertByoCredential,
  validateByoRegion,
  validateByoRoleArn,
} from "./byo-credentials.js";
import { pullRequests, reviewRuns, tenants } from "./schema.js";
import { withTenant } from "./tenant.js";
import {
  batchUsageRows,
  replaceBatchUsage,
  summarizePoolUsageRollup,
  summarizeProviderUsage,
  type Database,
} from "./usage.js";

const TENANT_PRO = "11111111-1111-4111-8111-111111111111";
const TENANT_BIZ = "22222222-2222-4222-8222-222222222222";
const TENANT_TRIAL = "33333333-3333-4333-8333-333333333333";

describe("tenant BYO credentials (NIC-1554)", () => {
  it("validates Role ARNs, regions, key masks, error redaction, and plan eligibility", () => {
    expect(maskApiKey("sk-ant-api03-supersecret1234")).toBe("sk-ant-...1234");
    expect(maskApiKey("sk-proj-supersecret9876")).toBe("sk-...9876");
    expect(validateByoRoleArn("arn:aws:iam::123456789012:role/lgtmoose/BedrockReviewRole")).toBe(
      "arn:aws:iam::123456789012:role/lgtmoose/BedrockReviewRole",
    );
    expect(() => validateByoRoleArn("arn:aws:iam::123456789012:role/*")).toThrow(
      /Invalid IAM Role ARN/,
    );
    expect(() => validateByoRoleArn("arn:aws:iam::123:user/alice")).toThrow(/Invalid IAM Role ARN/);
    expect(validateByoRegion("us-west-2")).toBe("us-west-2");
    expect(() => validateByoRegion("bad region!")).toThrow(/Invalid AWS region/);
    expect(maskRoleArn("arn:aws:iam::123456789012:role/team/BedrockRole")).toBe(
      "role/team/BedrockRole",
    );
    expect(redactByoError("auth failed for sk-ant-api03-verysecretvalue123")).toBe(
      "auth failed for [REDACTED]",
    );
    expect(buildByoSecretName(TENANT_BIZ, TENANT_PRO)).toBe(
      `lgtmoose/tenant/${TENANT_BIZ}/byo/${TENANT_PRO}`,
    );
    expect(generateByoExternalId(TENANT_BIZ)).toMatch(/^lgtmoose-22222222-[0-9a-f]{32}$/);

    expect(isByoKindAllowedForPlan("trial", "anthropic_api_key")).toBe(false);
    expect(isByoKindAllowedForPlan("open_source", "openai_api_key")).toBe(false);
    expect(isByoKindAllowedForPlan("pro", "anthropic_api_key")).toBe(true);
    expect(isByoKindAllowedForPlan("pro", "openai_api_key")).toBe(true);
    expect(isByoKindAllowedForPlan("pro", "bedrock_assume_role")).toBe(false);
    expect(isByoKindAllowedForPlan("business", "bedrock_assume_role")).toBe(true);
    expect(isByoKindAllowedForPlan("enterprise", "bedrock_assume_role")).toBe(true);
    expect(isByoKindAllowedForPlan("self_hosted", "bedrock_assume_role")).toBe(true);
  });

  it("enforces plan gates in DB, masks keys, isolates tenants, and exempts BYO attempts from pool rollups", async () => {
    const client = new PGlite({ extensions: { vector } });
    const db = drizzle(client);
    await migrate(db, { migrationsFolder: new URL("../migrations", import.meta.url).pathname });

    await db.insert(tenants).values([
      {
        id: TENANT_PRO,
        githubInstallationId: 1001,
        login: "acme-pro",
        accountType: "Organization",
        plan: "pro",
        status: "active",
      },
      {
        id: TENANT_BIZ,
        githubInstallationId: 1002,
        login: "acme-biz",
        accountType: "Organization",
        plan: "business",
        status: "active",
      },
      {
        id: TENANT_TRIAL,
        githubInstallationId: 1003,
        login: "acme-trial",
        accountType: "Organization",
        plan: "trial",
        status: "active",
      },
    ]);

    // Trial cannot store BYO API keys; Pro cannot store Bedrock AssumeRole.
    await expect(
      upsertByoCredential(db, TENANT_TRIAL, {
        kind: "anthropic_api_key",
        fingerprint: maskApiKey("sk-ant-api03-secretvalueabcd"),
      }),
    ).rejects.toThrow(ByoPlanError);
    await expect(
      upsertByoCredential(db, TENANT_PRO, {
        kind: "bedrock_assume_role",
        fingerprint: "role/Bedrock",
        roleArn: "arn:aws:iam::123456789012:role/Bedrock",
      }),
    ).rejects.toThrow(ByoPlanError);

    // Pro can store Anthropic API key; Business can store Bedrock AssumeRole.
    const proKey = await upsertByoCredential(db, TENANT_PRO, {
      kind: "anthropic_api_key",
      fingerprint: maskApiKey("sk-ant-api03-topsecret9999"),
      fallbackToPool: false,
    });
    expect(proKey.secretName).toBe(`lgtmoose/tenant/${TENANT_PRO}/byo/${proKey.id}`);
    expect(toPublicByoCredential(proKey).fingerprint).toBe("sk-ant-...9999");
    expect(JSON.stringify(toPublicByoCredential(proKey))).not.toContain("topsecret");

    const bizRole = await upsertByoCredential(db, TENANT_BIZ, {
      kind: "bedrock_assume_role",
      fingerprint: maskRoleArn("arn:aws:iam::123456789012:role/AcmeBedrock"),
      roleArn: "arn:aws:iam::123456789012:role/AcmeBedrock",
      region: "us-east-1",
    });
    expect(bizRole.externalId).toMatch(/^lgtmoose-22222222-/);
    expect(bizRole.fallbackToPool).toBe(false);

    // Error redaction + verified + disable + delete lifecycle.
    const errored = await markByoCredentialError(
      db,
      TENANT_PRO,
      proKey.id,
      "Invalid key sk-ant-api03-topsecret9999 rejected",
    );
    expect(errored?.status).toBe("error");
    expect(errored?.lastError).toBe("Invalid key [REDACTED] rejected");

    const verified = await markByoCredentialVerified(db, TENANT_PRO, proKey.id);
    expect(verified?.status).toBe("active");
    expect(verified?.lastError).toBeNull();

    const toggled = await updateByoCredentialFallback(db, TENANT_PRO, proKey.id, true);
    expect(toggled?.fallbackToPool).toBe(true);
    expect(await updateByoCredentialFallback(db, TENANT_BIZ, proKey.id, false)).toBeUndefined();

    expect((await disableByoCredential(db, TENANT_PRO, proKey.id))?.status).toBe("disabled");
    expect(await listByoCredentials(db, TENANT_BIZ)).toHaveLength(1);
    expect(await getByoCredentialByKind(db, TENANT_BIZ, "bedrock_assume_role")).toBeDefined();
    expect(await deleteByoCredential(db, TENANT_PRO, proKey.id)).toBe(true);
    expect(await listByoCredentials(db, TENANT_PRO)).toEqual([]);

    // Pool charge exemption: BYO attempts appear in summarizeProviderUsage but NOT summarizePoolUsageRollup.
    const now = new Date("2026-12-12T00:00:00Z");
    const runId = await withTenant(db as unknown as Database, TENANT_BIZ, async (tx) => {
      const [pr] = await tx
        .insert(pullRequests)
        .values({
          tenantId: TENANT_BIZ,
          installationId: 1002,
          repo: "acme-biz/app",
          number: 5,
          author: "alice",
          headSha: "a".repeat(40),
          baseSha: "0".repeat(40),
        })
        .returning({ id: pullRequests.id });
      const [run] = await tx
        .insert(reviewRuns)
        .values({
          tenantId: TENANT_BIZ,
          pullRequestId: pr!.id,
          headSha: "a".repeat(40),
          kind: "first",
          status: "succeeded",
        })
        .returning({ id: reviewRuns.id });
      return run!.id;
    });

    await replaceBatchUsage(
      db as unknown as Database,
      runId,
      batchUsageRows(
        runId,
        [
          {
            index: 0,
            role: "reviewer",
            attempts: [
              {
                position: 0,
                credential: {
                  kind: "provider",
                  providerId: "claude",
                  isByo: true,
                  billingSource: "byo",
                },
                outcome: "reviewed",
                reason: "reviewed",
                usage: { inputTokens: 2000, outputTokens: 500, costUsd: 1.5 },
                reviewUnits: 3,
                at: now.toISOString(),
              },
            ],
          },
          {
            index: 1,
            role: "reviewer",
            attempts: [
              {
                position: 0,
                credential: { kind: "provider", providerId: "claude", billingSource: "pool" },
                outcome: "reviewed",
                reason: "reviewed",
                usage: { inputTokens: 1000, outputTokens: 200, costUsd: 0.75 },
                reviewUnits: 1.5,
                at: now.toISOString(),
              },
            ],
          },
        ],
        TENANT_BIZ,
      ),
      TENANT_BIZ,
    );

    const since = new Date("2026-12-11T00:00:00Z");
    const total = await summarizeProviderUsage(db as unknown as Database, since, TENANT_BIZ);
    expect(total.batches).toBe(2);
    expect(total.costUsd).toBeCloseTo(2.25);
    expect(total.reviewUnits).toBeCloseTo(4.5);

    const poolOnly = await summarizePoolUsageRollup(db as unknown as Database, since, TENANT_BIZ);
    expect(poolOnly.batches).toBe(1);
    expect(poolOnly.costUsd).toBeCloseTo(0.75);
    expect(poolOnly.reviewUnits).toBeCloseTo(1.5);

    await client.close();
  }, 60_000);
});
