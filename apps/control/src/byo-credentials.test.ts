import type { KMSClient } from "@aws-sdk/client-kms";
import {
  CreateSecretCommand,
  DeleteSecretCommand,
  GetSecretValueCommand,
  type SecretsManagerClient,
} from "@aws-sdk/client-secrets-manager";
import { AssumeRoleCommand, type STSClient } from "@aws-sdk/client-sts";
import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import { getByoCredentialByKind, tenants, type Database } from "@lgtmoose/db";
import { MIGRATIONS_FOLDER } from "@lgtmoose/db/migrate";
import {
  handoffKey,
  openHandoff,
  parseByoHandoffPayload,
  parseByoKmsHandoff,
} from "@lgtmoose/pipeline";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { describe, expect, it, vi } from "vitest";
import {
  assumeByoBedrockRole,
  awsByoSecretStore,
  drizzleByoBrokerDeps,
  registerByoCredential,
  removeByoCredential,
  resolveByoKindForProvider,
  type ByoAdminAlert,
} from "./byo-credentials.js";
import {
  ByoCredentialPausedError,
  CredentialBusyError,
  acquireLease,
  releaseLease,
  type BrokerDeps,
  type CredentialSecrets,
} from "./credentials.js";
import { kmsByoSeal, type KmsEncrypter } from "./credentials-aws.js";
import { checkOutcome } from "./presign.js";

const TENANT_BIZ = "11111111-1111-4111-8111-111111111111";
const TENANT_PRO = "22222222-2222-4222-8222-222222222222";
const RUN_ID = "0f0e8c2a-4b1d-4c3e-9a7f-1234567890ab";
const EXEC_ARN = "arn:aws:states:us-east-1:1:execution:review:a";

function fakeByoSealer() {
  const aesKeys = new Map<string, string>();
  const kms: KmsEncrypter = {
    async send(command) {
      const pt = Buffer.from(command.input.Plaintext ?? []).toString("utf8");
      const token = `kms-key-${aesKeys.size + 1}`;
      aesKeys.set(token, pt);
      return { CiphertextBlob: Buffer.from(token, "utf8") };
    },
  };
  return {
    seal: kmsByoSeal(kms, "arn:aws:kms:us-east-1:123:key/byo-handoff"),
    open(body: string, batch: { runId: string; index: number; providerId: string }) {
      const parsed = parseByoKmsHandoff(body, { runId: batch.runId, index: batch.index });
      expect(parsed.context.provider).toBe(batch.providerId);
      const token = Buffer.from(parsed.ciphertext).toString("utf8");
      const aesKey = aesKeys.get(token);
      if (!aesKey) throw new Error("Unknown test KMS key blob");
      return {
        context: parsed.context,
        payload: parseByoHandoffPayload(openHandoff(parsed.sealed, aesKey, batch)),
      };
    },
  };
}

function memoryStore() {
  const objects = new Map<string, { text: string; etag: string }>();
  let n = 0;
  const tag = () => `"${++n}"`;
  return {
    objects,
    async createText(key: string, body: string) {
      if (objects.has(key)) return undefined;
      const etag = tag();
      objects.set(key, { text: body, etag });
      return etag;
    },
    async replaceText(key: string, body: string, etag: string) {
      if (objects.get(key)?.etag !== etag) return undefined;
      const next = tag();
      objects.set(key, { text: body, etag: next });
      return next;
    },
    async getTagged(key: string) {
      return objects.get(key);
    },
    async deleteIfMatch(key: string, etag: string) {
      if (objects.get(key)?.etag === etag) objects.delete(key);
    },
    async putText(key: string, body: string) {
      objects.set(key, { text: body, etag: tag() });
    },
    async getText(key: string) {
      return objects.get(key)?.text;
    },
    async delete(key: string) {
      objects.delete(key);
    },
  };
}

describe("encrypted BYO keys, Bedrock AssumeRole, and broker precedence (NIC-1554)", () => {
  it("encrypts BYO secrets with KMS tenant_id EncryptionContext + tags, masks keys, and assumes Bedrock role with ExternalId", async () => {
    const storedSecrets = new Map<
      string,
      {
        SecretString: string;
        KmsKeyId?: string | undefined;
        Tags?: { Key: string; Value: string }[];
      }
    >();
    const kmsCalls: { action: string; context?: Record<string, string> | undefined }[] = [];

    const mockKms = {
      send: async (cmd: {
        constructor: { name: string };
        input: {
          Plaintext?: Uint8Array;
          CiphertextBlob?: Uint8Array;
          EncryptionContext?: Record<string, string>;
        };
      }) => {
        kmsCalls.push({ action: cmd.constructor.name, context: cmd.input.EncryptionContext });
        if (cmd.constructor.name === "EncryptCommand") {
          const pt = Buffer.from(cmd.input.Plaintext ?? []).toString("utf8");
          const envelope = Buffer.from(
            JSON.stringify({ ctx: cmd.input.EncryptionContext, pt }),
            "utf8",
          );
          return { CiphertextBlob: envelope };
        }
        const parsed = JSON.parse(Buffer.from(cmd.input.CiphertextBlob ?? []).toString("utf8")) as {
          ctx: Record<string, string>;
          pt: string;
        };
        if (JSON.stringify(parsed.ctx) !== JSON.stringify(cmd.input.EncryptionContext)) {
          throw new Error("InvalidCiphertextException: EncryptionContext mismatch");
        }
        return { Plaintext: Buffer.from(parsed.pt, "utf8") };
      },
    } as unknown as Pick<KMSClient, "send">;

    const mockSecrets = {
      send: async (cmd: unknown) => {
        if (cmd instanceof CreateSecretCommand) {
          storedSecrets.set(cmd.input.Name!, {
            SecretString: cmd.input.SecretString!,
            KmsKeyId: cmd.input.KmsKeyId,
            Tags: cmd.input.Tags as { Key: string; Value: string }[],
          });
          return { VersionId: "v-1" };
        }
        if (cmd instanceof GetSecretValueCommand) {
          const hit = storedSecrets.get(cmd.input.SecretId!);
          if (!hit) {
            const err = new Error("Not found");
            err.name = "ResourceNotFoundException";
            throw err;
          }
          return { SecretString: hit.SecretString, VersionId: "v-1" };
        }
        if (cmd instanceof DeleteSecretCommand) {
          storedSecrets.delete(cmd.input.SecretId!);
          return {};
        }
        return {};
      },
    } as unknown as Pick<SecretsManagerClient, "send">;

    const mockSts = {
      send: vi.fn(async (cmd: unknown) => {
        expect(cmd).toBeInstanceOf(AssumeRoleCommand);
        const input = (cmd as AssumeRoleCommand).input;
        expect(input.RoleArn).toBe("arn:aws:iam::123456789012:role/AcmeBedrock");
        expect(input.ExternalId).toMatch(/^lgtmoose-/);
        expect(input.DurationSeconds).toBe(900);
        return {
          Credentials: {
            AccessKeyId: "ASIAEXAMPLE123",
            SecretAccessKey: "secret-temp-key",
            SessionToken: "session-tok",
            Expiration: new Date("2026-12-12T02:00:00Z"),
          },
        };
      }),
    } as unknown as Pick<STSClient, "send">;

    const client = new PGlite({ extensions: { vector } });
    const db = drizzle(client);
    await migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });
    await db.insert(tenants).values({
      id: TENANT_BIZ,
      githubInstallationId: 201,
      login: "acme-biz",
      accountType: "Organization",
      plan: "business",
      status: "active",
    });

    const secretStore = awsByoSecretStore({
      secrets: mockSecrets,
      kms: mockKms as never,
      kmsKeyId: "arn:aws:kms:us-east-1:123:key/tenant-kms",
    });

    const createdKey = await registerByoCredential({
      db: db as unknown as Parameters<typeof registerByoCredential>[0]["db"],
      secretStore,
      tenantId: TENANT_BIZ,
      kind: "anthropic_api_key",
      apiKey: "sk-ant-api03-supersecret9876",
    });
    expect(createdKey.fingerprint).toBe("sk-ant-...9876");
    expect(JSON.stringify(createdKey)).not.toContain("supersecret");

    const smRecord = storedSecrets.get(createdKey.secretName);
    expect(smRecord?.KmsKeyId).toBeUndefined();
    expect(smRecord?.Tags).toContainEqual({ Key: "tenant_id", Value: TENANT_BIZ });
    expect(smRecord?.SecretString).toContain("kms-tenant-v1");
    expect(smRecord?.SecretString).not.toContain("supersecret");
    expect(kmsCalls[0]).toEqual({
      action: "EncryptCommand",
      context: { tenant_id: TENANT_BIZ },
    });

    // Cross-tenant decryption is rejected by KMS EncryptionContext binding.
    await expect(
      secretStore.read({ tenantId: TENANT_PRO, secretName: createdKey.secretName }),
    ).rejects.toThrow(/tenant mismatch|InvalidCiphertextException/);

    const readBack = await secretStore.read({
      tenantId: TENANT_BIZ,
      secretName: createdKey.secretName,
    });
    expect(readBack.payload.apiKey).toBe("sk-ant-api03-supersecret9876");

    // Register Business Bedrock AssumeRole and test STS AssumeRole with ExternalId.
    const bedrockView = await registerByoCredential({
      db: db as unknown as Parameters<typeof registerByoCredential>[0]["db"],
      secretStore,
      tenantId: TENANT_BIZ,
      kind: "bedrock_assume_role",
      roleArn: "arn:aws:iam::123456789012:role/AcmeBedrock",
      region: "us-east-1",
    });
    expect(bedrockView.externalId).toMatch(/^lgtmoose-11111111-/);
    const assumed = await assumeByoBedrockRole({
      sts: mockSts,
      tenantId: TENANT_BIZ,
      roleArn: bedrockView.roleArn!,
      externalId: bedrockView.externalId!,
      region: bedrockView.region,
    });
    expect(assumed.accessKeyId).toBe("ASIAEXAMPLE123");
    expect(assumed.region).toBe("us-east-1");
    expect(resolveByoKindForProvider("claude", { harness: "claude-code", auth: "api-key" })).toBe(
      "anthropic_api_key",
    );
    expect(resolveByoKindForProvider("bedrock", { harness: "claude-code", auth: "bedrock" })).toBe(
      "bedrock_assume_role",
    );
    expect(
      resolveByoKindForProvider("grok-build", { harness: "grok-build", auth: "api-key" }),
    ).toBeUndefined();

    await client.close();
  }, 60_000);

  it("prefers BYO ahead of Cloud pool, exempts pool limits/charges, pauses + alerts on failure unless fallbackToPool=true", async () => {
    const client = new PGlite({ extensions: { vector } });
    const db = drizzle(client);
    await migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });
    await db.insert(tenants).values({
      id: TENANT_BIZ,
      githubInstallationId: 301,
      login: "acme-biz",
      accountType: "Organization",
      plan: "business",
      status: "active",
    });

    const store = memoryStore();
    const alerts: ByoAdminAlert[] = [];
    const audits: { event: string; fields: Record<string, unknown> }[] = [];
    const problems: { providerId: string; value: 0 | 1 }[] = [];
    let shouldFailMaterialize = false;
    const secretsMap = new Map<string, string>();
    const mockSecretStore = {
      async store({
        secretName,
        payload,
      }: {
        tenantId: string;
        secretName: string;
        payload: unknown;
      }) {
        secretsMap.set(secretName, JSON.stringify(payload));
        return { versionId: "v-byo-1" };
      },
      async read({ secretName }: { tenantId: string; secretName: string }) {
        if (shouldFailMaterialize) {
          throw new Error("401 invalid api key sk-ant-api03-leakedsecret1234");
        }
        const raw = secretsMap.get(secretName);
        if (!raw) throw new Error("Missing BYO secret");
        return { payload: JSON.parse(raw), versionId: "v-byo-1" };
      },
      async remove(secretName: string) {
        secretsMap.delete(secretName);
      },
    };

    const byoCred = await registerByoCredential({
      db: db as unknown as Parameters<typeof registerByoCredential>[0]["db"],
      secretStore: mockSecretStore,
      tenantId: TENANT_BIZ,
      kind: "anthropic_api_key",
      apiKey: "sk-ant-api03-leakedsecret1234",
      fallbackToPool: false,
    });

    // Pool credential is busy (limit: 1, already occupied by another tenant/run), proving BYO bypasses pool throughput limits!
    const poolSecret: CredentialSecrets = {
      async describe() {
        return {
          exists: true,
          deleting: false,
          currentVersion: "pool-v1",
          currentSince: new Date(0),
        };
      },
      async read() {
        return "pool-key";
      },
      async write() {
        return "pool-v2";
      },
    };
    const sealer = fakeByoSealer();
    const brokerDeps: BrokerDeps = {
      cloud: true,
      store,
      secrets: poolSecret,
      executionRunning: async () => true,
      credentials: {
        claude: {
          secretId: "arn:aws:secretsmanager:us-east-1:1:secret:lgtmoose/provider/claude",
          harness: "claude-code",
          auth: "api-key",
          limit: 1,
        },
      },
      byo: drizzleByoBrokerDeps({
        db: db as unknown as Parameters<typeof drizzleByoBrokerDeps>[0]["db"],
        secretStore: mockSecretStore,
        seal: sealer.seal,
        alertSink: {
          notifyAdmin: (alert) => {
            alerts.push(alert);
          },
        },
        log: (event, fields) => audits.push({ event, fields: fields ?? {} }),
      }),
      leaseTtlMs: 60_000,
      now: () => 1_000_000,
      newToken: () => "tok-1234567890abcdef",
      random: () => 0,
      audit: (event, fields) => audits.push({ event, fields }),
      problem: (providerId, value) => problems.push({ providerId, value }),
    };

    // Occupy the ONLY pool slot first.
    await acquireLease(brokerDeps, {
      action: "acquire",
      providerId: "claude",
      runId: RUN_ID,
      index: 99,
      executionArn: EXEC_ARN,
    });
    // Without tenantId (pool-only), slot is busy.
    await expect(
      acquireLease(brokerDeps, {
        action: "acquire",
        providerId: "claude",
        runId: RUN_ID,
        index: 98,
        executionArn: EXEC_ARN,
      }),
    ).rejects.toBeInstanceOf(CredentialBusyError);

    // Tenant BYO succeeds despite full pool, marked handoff=true, billingSource="byo", isByo=true!
    const byoLease = await acquireLease(brokerDeps, {
      action: "acquire",
      tenantId: TENANT_BIZ,
      providerId: "claude",
      runId: RUN_ID,
      index: 0,
      executionArn: EXEC_ARN,
    });
    expect(byoLease).toMatchObject({
      handoff: true,
      isByo: true,
      billingSource: "byo",
      byoCredentialId: byoCred.id,
      byoKind: "anthropic_api_key",
      versionId: "v-byo-1",
    });
    expect(JSON.stringify(byoLease)).not.toContain("leakedsecret1234");
    const byoHandoffObj = handoffKey(RUN_ID, 0, "claude", TENANT_BIZ);
    const sealedHandoff = store.objects.get(byoHandoffObj)?.text;
    expect(sealedHandoff).toBeDefined();
    expect(sealedHandoff).not.toContain("leakedsecret1234");
    expect(sealer.open(sealedHandoff!, { runId: RUN_ID, index: 0, providerId: "claude" })).toEqual({
      context: { run: RUN_ID, batch: "0", tenant: TENANT_BIZ, provider: "claude" },
      payload: { kind: "api-key", auth: "api-key", value: "sk-ant-api03-leakedsecret1234" },
    });

    // Presign checkOutcome preserves BYO attribution on recorded batch attempts.
    await checkOutcome(
      {
        getText: async () =>
          JSON.stringify({
            index: 0,
            findings: [],
            transcriptKeys: [],
            usage: { inputTokens: 500, outputTokens: 100, costUsd: 0.42 },
          }),
        putText: (k, b) => store.putText(k, b),
        log: () => undefined,
      },
      {
        action: "outcome",
        tenantId: TENANT_BIZ,
        runId: RUN_ID,
        index: 0,
        providerId: "claude",
        position: 1,
        isByo: byoLease.isByo,
        billingSource: byoLease.billingSource,
      },
    );
    const attemptJson = JSON.parse(
      store.objects.get(`tenants/${TENANT_BIZ}/runs/${RUN_ID}/batches/0/attempts/1.json`)!.text,
    ) as { credential: { isByo?: boolean; billingSource?: string } };
    expect(attemptJson.credential).toMatchObject({
      isByo: true,
      billingSource: "byo",
    });

    // Auth failure in releaseLease deletes BYO handoff object, marks status="error", emits redacted admin alert, and does NOT trip global pool alarm.
    await releaseLease(
      brokerDeps,
      {
        action: "release",
        tenantId: TENANT_BIZ,
        providerId: "claude",
        runId: RUN_ID,
        index: 0,
        lease: byoLease,
      },
      JSON.stringify({ error: "auth: invalid api key sk-ant-api03-leakedsecret1234" }),
    );
    expect(store.objects.has(byoHandoffObj)).toBe(false);
    expect(problems).toEqual([]);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({
      tenantId: TENANT_BIZ,
      credentialId: byoCred.id,
      paused: true,
      fallbackToPool: false,
    });
    expect(JSON.stringify(alerts[0])).not.toContain("leakedsecret");
    const dbCredAfterFail = await getByoCredentialByKind(
      db as unknown as Database,
      TENANT_BIZ,
      "anthropic_api_key",
    );
    expect(dbCredAfterFail?.status).toBe("error");

    // Subsequent acquire fails closed (paused) when fallbackToPool=false — never touches Cloud pool!
    await expect(
      acquireLease(brokerDeps, {
        action: "acquire",
        tenantId: TENANT_BIZ,
        providerId: "claude",
        runId: RUN_ID,
        index: 1,
        executionArn: EXEC_ARN,
      }),
    ).rejects.toBeInstanceOf(ByoCredentialPausedError);

    // Re-register with fallbackToPool=true and free pool slot: BYO failure emits alert and falls back to pool cleanly.
    await registerByoCredential({
      db: db as unknown as Parameters<typeof registerByoCredential>[0]["db"],
      secretStore: mockSecretStore,
      tenantId: TENANT_BIZ,
      kind: "anthropic_api_key",
      apiKey: "sk-ant-api03-leakedsecret1234",
      fallbackToPool: true,
    });
    shouldFailMaterialize = true;
    await releaseLease(
      brokerDeps,
      {
        action: "release",
        providerId: "claude",
        runId: RUN_ID,
        index: 99,
        lease: { slot: 0, holder: "tok-1234567890abcdef" },
      },
      undefined,
    );
    const fallbackLease = await acquireLease(brokerDeps, {
      action: "acquire",
      tenantId: TENANT_BIZ,
      providerId: "claude",
      runId: RUN_ID,
      index: 2,
      executionArn: EXEC_ARN,
    });
    expect(fallbackLease).toMatchObject({
      handoff: false,
      isByo: false,
      billingSource: "pool",
    });
    expect(alerts).toHaveLength(2);
    expect(alerts[1]).toMatchObject({ paused: false, fallbackToPool: true });

    await client.close();
  }, 60_000);

  it("compensates cleanly when secretStore.store fails so no active ghost row remains", async () => {
    const client = new PGlite({ extensions: { vector } });
    const db = drizzle(client);
    await migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });
    await db.insert(tenants).values({
      id: TENANT_PRO,
      githubInstallationId: 401,
      login: "acme-pro",
      accountType: "Organization",
      plan: "pro",
      status: "active",
    });

    let failStore = true;
    let storeErrorMessage = "SecretsManager PutSecret failed for sk-ant-api03-ghostleak9999";
    const secretsMap = new Map<string, string>();
    const flakySecretStore = {
      async store({
        secretName,
        payload,
      }: {
        tenantId: string;
        secretName: string;
        payload: unknown;
      }) {
        if (failStore) {
          throw new Error(storeErrorMessage);
        }
        secretsMap.set(secretName, JSON.stringify(payload));
        return { versionId: "v-1" };
      },
      async read({ secretName }: { tenantId: string; secretName: string }) {
        const raw = secretsMap.get(secretName);
        if (!raw) throw new Error("Missing secret");
        return { payload: JSON.parse(raw), versionId: "v-1" };
      },
      async remove(secretName: string) {
        secretsMap.delete(secretName);
      },
    };

    // Initial creation failure deletes the newly inserted row instead of leaving an active ghost record.
    await expect(
      registerByoCredential({
        db: db as unknown as Parameters<typeof registerByoCredential>[0]["db"],
        secretStore: flakySecretStore,
        tenantId: TENANT_PRO,
        kind: "anthropic_api_key",
        apiKey: "sk-ant-api03-ghostleak9999",
      }),
    ).rejects.toThrow(/SecretsManager PutSecret failed/);

    const afterInitialFail = await getByoCredentialByKind(
      db as unknown as Database,
      TENANT_PRO,
      "anthropic_api_key",
    );
    expect(afterInitialFail).toBeUndefined();

    // Subsequent successful registration works cleanly.
    failStore = false;
    const registered = await registerByoCredential({
      db: db as unknown as Parameters<typeof registerByoCredential>[0]["db"],
      secretStore: flakySecretStore,
      tenantId: TENANT_PRO,
      kind: "anthropic_api_key",
      apiKey: "sk-ant-api03-validkey1111",
    });
    expect(registered.status).toBe("active");

    // Rotation failure on an existing record marks it "error" with a redacted error instead of leaving it "active".
    failStore = true;
    storeErrorMessage = "KMS failure for sk-ant-api03-rotatedsecret2222";
    await expect(
      registerByoCredential({
        db: db as unknown as Parameters<typeof registerByoCredential>[0]["db"],
        secretStore: flakySecretStore,
        tenantId: TENANT_PRO,
        kind: "anthropic_api_key",
        apiKey: "sk-ant-api03-rotatedsecret2222",
      }),
    ).rejects.toThrow(/KMS failure/);

    const afterRotationFail = await getByoCredentialByKind(
      db as unknown as Database,
      TENANT_PRO,
      "anthropic_api_key",
    );
    expect(afterRotationFail?.status).toBe("error");
    expect(afterRotationFail?.lastError).toContain("[REDACTED]");
    expect(afterRotationFail?.lastError).not.toContain("rotatedsecret2222");

    await client.close();
  }, 60_000);

  it("does not mark a replacement BYO credential in error when an old deleted credential's lease fails auth", async () => {
    const client = new PGlite({ extensions: { vector } });
    const db = drizzle(client);
    await migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });
    await db.insert(tenants).values({
      id: TENANT_PRO,
      githubInstallationId: 402,
      login: "acme-pro-replace",
      accountType: "Organization",
      plan: "pro",
      status: "active",
    });

    const store = memoryStore();
    const alerts: ByoAdminAlert[] = [];
    const secretsMap = new Map<string, string>();
    const mockSecretStore = {
      async store({
        secretName,
        payload,
      }: {
        tenantId: string;
        secretName: string;
        payload: unknown;
      }) {
        secretsMap.set(secretName, JSON.stringify(payload));
        return { versionId: "v-1" };
      },
      async read({ secretName }: { tenantId: string; secretName: string }) {
        const raw = secretsMap.get(secretName);
        if (!raw) throw new Error("Missing secret");
        return { payload: JSON.parse(raw), versionId: "v-1" };
      },
      async remove(secretName: string) {
        secretsMap.delete(secretName);
      },
    };

    const oldCred = await registerByoCredential({
      db: db as unknown as Parameters<typeof registerByoCredential>[0]["db"],
      secretStore: mockSecretStore,
      tenantId: TENANT_PRO,
      kind: "anthropic_api_key",
      apiKey: "sk-ant-api03-oldkey1111",
    });

    const brokerDeps: BrokerDeps = {
      cloud: true,
      store,
      secrets: {
        async describe() {
          return {
            exists: true,
            deleting: false,
            currentVersion: "p-1",
            currentSince: new Date(0),
          };
        },
        async read() {
          return "pool-key";
        },
        async write() {
          return "p-2";
        },
      },
      executionRunning: async () => true,
      credentials: {
        claude: {
          secretId: "arn:aws:secretsmanager:us-east-1:1:secret:lgtmoose/provider/claude",
          harness: "claude-code",
          auth: "api-key",
          limit: 1,
        },
      },
      byo: drizzleByoBrokerDeps({
        db: db as unknown as Parameters<typeof drizzleByoBrokerDeps>[0]["db"],
        secretStore: mockSecretStore,
        seal: fakeByoSealer().seal,
        alertSink: {
          notifyAdmin: (alert) => {
            alerts.push(alert);
          },
        },
      }),
      leaseTtlMs: 60_000,
      now: () => 1_000_000,
      newToken: () => "tok-1234567890abcdef",
      random: () => 0,
      audit: () => undefined,
      problem: () => undefined,
    };

    const oldLease = await acquireLease(brokerDeps, {
      action: "acquire",
      tenantId: TENANT_PRO,
      providerId: "claude",
      runId: RUN_ID,
      index: 0,
      executionArn: EXEC_ARN,
    });
    expect(oldLease.byoCredentialId).toBe(oldCred.id);

    // Tenant deletes the broken credential and registers a brand-new replacement while the old batch is in flight.
    await removeByoCredential({
      db: db as unknown as Parameters<typeof removeByoCredential>[0]["db"],
      secretStore: mockSecretStore,
      tenantId: TENANT_PRO,
      credentialId: oldCred.id,
      secretName: oldCred.secretName,
    });
    const newCred = await registerByoCredential({
      db: db as unknown as Parameters<typeof registerByoCredential>[0]["db"],
      secretStore: mockSecretStore,
      tenantId: TENANT_PRO,
      kind: "anthropic_api_key",
      apiKey: "sk-ant-api03-newkey2222",
    });
    expect(newCred.id).not.toBe(oldCred.id);

    // In-flight batch on the old credential fails auth: must NOT pause/alert the new replacement credential!
    await releaseLease(
      brokerDeps,
      {
        action: "release",
        tenantId: TENANT_PRO,
        providerId: "claude",
        runId: RUN_ID,
        index: 0,
        lease: oldLease,
      },
      JSON.stringify({ error: "auth: invalid api key sk-ant-api03-oldkey1111" }),
    );

    expect(alerts).toEqual([]);
    const currentCred = await getByoCredentialByKind(
      db as unknown as Database,
      TENANT_PRO,
      "anthropic_api_key",
    );
    expect(currentCred?.id).toBe(newCred.id);
    expect(currentCred?.status).toBe("active");
    expect(currentCred?.lastError).toBeNull();

    await client.close();
  }, 60_000);

  it("seals Bedrock STS BYO handoffs, cleans up stale handoffs on takeover, and passes through Bedrock Cloud pool", async () => {
    const client = new PGlite({ extensions: { vector } });
    const db = drizzle(client);
    await migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });
    await db.insert(tenants).values([
      {
        id: TENANT_BIZ,
        githubInstallationId: 501,
        login: "acme-biz-bedrock",
        accountType: "Organization",
        plan: "business",
        status: "active",
      },
      {
        id: TENANT_PRO,
        githubInstallationId: 502,
        login: "acme-pro-pool",
        accountType: "Organization",
        plan: "pro",
        status: "active",
      },
    ]);

    const store = memoryStore();
    const secretsMap = new Map<string, string>();
    const mockSecretStore = {
      async store({
        secretName,
        payload,
      }: {
        tenantId: string;
        secretName: string;
        payload: unknown;
      }) {
        secretsMap.set(secretName, JSON.stringify(payload));
        return { versionId: "v-sts-1" };
      },
      async read({ secretName }: { tenantId: string; secretName: string }) {
        const raw = secretsMap.get(secretName);
        if (!raw) throw new Error("Missing secret");
        return { payload: JSON.parse(raw), versionId: "v-sts-1" };
      },
      async remove(secretName: string) {
        secretsMap.delete(secretName);
      },
    };

    const stsClient = {
      send: async () => ({
        Credentials: {
          AccessKeyId: "ASIABYOROLEKEY1234",
          SecretAccessKey: "byo-sts-secret-never-in-sfn",
          SessionToken: "byo-sts-token-never-in-sfn",
          Expiration: new Date("2026-12-12T15:00:00Z"),
        },
      }),
    } as unknown as Pick<STSClient, "send">;

    await registerByoCredential({
      db: db as unknown as Parameters<typeof registerByoCredential>[0]["db"],
      secretStore: mockSecretStore,
      tenantId: TENANT_BIZ,
      kind: "bedrock_assume_role",
      roleArn: "arn:aws:iam::999988887777:role/CustomerBedrock",
      region: "us-west-2",
    });

    const sealer = fakeByoSealer();
    let execAlive = true;
    const brokerDeps: BrokerDeps = {
      cloud: true,
      store,
      secrets: {
        async describe() {
          throw new Error("should not describe secrets for bedrock");
        },
        async read() {
          throw new Error("should not read secrets for bedrock");
        },
        async write() {
          throw new Error("should not write secrets for bedrock");
        },
      },
      executionRunning: async () => execAlive,
      credentials: {
        bedrock: {
          harness: "claude-code",
          auth: "bedrock",
          limit: 4,
        },
      },
      byo: drizzleByoBrokerDeps({
        db: db as unknown as Parameters<typeof drizzleByoBrokerDeps>[0]["db"],
        secretStore: mockSecretStore,
        sts: stsClient,
        seal: sealer.seal,
        defaultConcurrency: 1,
      }),
      leaseTtlMs: 60_000,
      now: () => 1_000_000,
      newToken: () => `tok-${Math.random().toString(36).slice(2)}-${"0".repeat(16)}`,
      random: () => 0,
      audit: () => undefined,
      problem: () => undefined,
    };

    // Acquire BYO Bedrock STS lease for batch 0.
    const lease0 = await acquireLease(brokerDeps, {
      action: "acquire",
      tenantId: TENANT_BIZ,
      providerId: "bedrock",
      runId: RUN_ID,
      index: 0,
      executionArn: EXEC_ARN,
    });
    expect(lease0).toMatchObject({
      handoff: true,
      isByo: true,
      billingSource: "byo",
      byoKind: "bedrock_assume_role",
    });
    expect(JSON.stringify(lease0)).not.toContain("byo-sts-secret-never-in-sfn");
    expect(JSON.stringify(lease0)).not.toContain("byo-sts-token-never-in-sfn");
    const h0 = handoffKey(RUN_ID, 0, "bedrock", TENANT_BIZ);
    expect(
      sealer.open(store.objects.get(h0)!.text, { runId: RUN_ID, index: 0, providerId: "bedrock" }),
    ).toEqual({
      context: { run: RUN_ID, batch: "0", tenant: TENANT_BIZ, provider: "bedrock" },
      payload: {
        kind: "bedrock-sts",
        auth: "bedrock",
        accessKeyId: "ASIABYOROLEKEY1234",
        secretAccessKey: "byo-sts-secret-never-in-sfn",
        sessionToken: "byo-sts-token-never-in-sfn",
        region: "us-west-2",
      },
    });

    // Previous execution dies; batch 1 takes over slot 0 and deletes stale handoff h0.
    execAlive = false;
    const lease1 = await acquireLease(brokerDeps, {
      action: "acquire",
      tenantId: TENANT_BIZ,
      providerId: "bedrock",
      runId: RUN_ID,
      index: 1,
      executionArn: "arn:aws:states:us-east-1:1:execution:review:b",
    });
    expect(store.objects.has(h0)).toBe(false);
    const h1 = handoffKey(RUN_ID, 1, "bedrock", TENANT_BIZ);
    expect(store.objects.has(h1)).toBe(true);
    await releaseLease(
      brokerDeps,
      {
        action: "release",
        tenantId: TENANT_BIZ,
        providerId: "bedrock",
        runId: RUN_ID,
        index: 1,
        lease: lease1,
      },
      undefined,
    );
    expect(store.objects.has(h1)).toBe(false);

    // Tenant without BYO Bedrock runs through Bedrock Cloud pool passthrough cleanly.
    const poolBedrock = await acquireLease(brokerDeps, {
      action: "acquire",
      tenantId: TENANT_PRO,
      providerId: "bedrock",
      runId: RUN_ID,
      index: 2,
      executionArn: EXEC_ARN,
    });
    expect(poolBedrock).toMatchObject({
      handoff: false,
      isByo: false,
      billingSource: "pool",
    });
    await releaseLease(
      brokerDeps,
      {
        action: "release",
        tenantId: TENANT_PRO,
        providerId: "bedrock",
        runId: RUN_ID,
        index: 2,
        lease: poolBedrock,
      },
      undefined,
    );

    await client.close();
  }, 60_000);
});
