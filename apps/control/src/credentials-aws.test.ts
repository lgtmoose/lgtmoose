import { chainConfigEnv, parseDeployConfig } from "@lgtmoose/config";
import type { SecretsManagerClient } from "@aws-sdk/client-secrets-manager";
import type { SFNClient } from "@aws-sdk/client-sfn";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  credentialsFromEnv,
  executionRunning,
  kmsSeal,
  kmsTenantDecrypt,
  kmsTenantEncrypt,
  personalProvidersFromEnv,
  reportPersonProblem,
  reportProblem,
  secretsManagerCredentials,
  type KmsDecrypter,
  type KmsEncrypter,
} from "./credentials-aws.js";

function named(name: string): Error {
  const error = new Error(name);
  error.name = name;
  return error;
}

function client<T>(reply: (command: { constructor: { name: string }; input: unknown }) => unknown) {
  return { send: vi.fn(async (command) => reply(command)) } as unknown as T & {
    send: ReturnType<typeof vi.fn>;
  };
}

describe("secretsManagerCredentials", () => {
  it("describes the current version and when it was stored, without reading the value", async () => {
    const since = new Date("2026-01-01T00:00:00Z");
    const c = client<SecretsManagerClient>((command) => {
      if (command.constructor.name === "DescribeSecretCommand") {
        return { VersionIdsToStages: { old: ["AWSPREVIOUS"], cur: ["AWSCURRENT"] } };
      }
      if (command.constructor.name === "ListSecretVersionIdsCommand") {
        return { Versions: [{ VersionId: "old" }, { VersionId: "cur", CreatedDate: since }] };
      }
      throw new Error(`unexpected ${command.constructor.name}`);
    });
    expect(await secretsManagerCredentials(c).describe("s")).toEqual({
      exists: true,
      deleting: false,
      currentVersion: "cur",
      currentSince: since,
    });
  });

  it("reads an account's place, and lists no versions when no date is asked for (NIC-2618)", async () => {
    // ListSecretVersionIds takes 50 calls a second from the whole account and region.
    const c = client<SecretsManagerClient>((command) => {
      if (command.constructor.name !== "DescribeSecretCommand") throw new Error("not asked for");
      return {
        VersionIdsToStages: { cur: ["AWSCURRENT"] },
        Tags: [
          { Key: "lgtmoose:auth", Value: "oauth-token" },
          { Key: "lgtmoose:order", Value: "2" },
        ],
      };
    });
    expect(
      await secretsManagerCredentials(c).describe("lgtmoose/person/42/claude/3", { dates: false }),
    ).toEqual({
      exists: true,
      deleting: false,
      currentVersion: "cur",
      currentSince: undefined,
      auth: "oauth-token",
      order: 2,
    });
  });

  it("reads a person's token's first-stored date, only while its tag names the current version", async () => {
    const since = new Date("2026-11-01T00:00:00Z");
    const first = new Date("2026-01-01T00:00:00Z");
    const describe = (version: string) =>
      secretsManagerCredentials(
        client<SecretsManagerClient>((command) =>
          command.constructor.name === "DescribeSecretCommand"
            ? {
                VersionIdsToStages: { cur: ["AWSCURRENT"] },
                Tags: [
                  {
                    Key: "lgtmoose:first-stored",
                    Value: `0123456789ab/${first.toISOString()}/${version}`,
                  },
                ],
              }
            : { Versions: [{ VersionId: "cur", CreatedDate: since }] },
        ),
      ).describe("lgtmoose/person/42");
    expect(await describe("cur")).toMatchObject({ currentSince: since, firstStoredAt: first });
    // Left from an earlier token: not this version's.
    expect(await describe("old")).not.toHaveProperty("firstStoredAt");
    // It's still when the person last stored one: a sign-in's refresh leaves the tag (NIC-2564).
    expect(await describe("old")).toMatchObject({ personStoredAt: first });
  });

  it("says when anything about the secret last changed, its tags included", async () => {
    const changed = new Date("2026-02-03T00:00:00Z");
    const c = client<SecretsManagerClient>((command) =>
      command.constructor.name === "DescribeSecretCommand"
        ? { VersionIdsToStages: { cur: ["AWSCURRENT"] }, LastChangedDate: changed }
        : { Versions: [] },
    );
    expect(await secretsManagerCredentials(c).describe("s")).toMatchObject({ changedAt: changed });
  });

  it("tells a missing secret and one scheduled for deletion", async () => {
    const missing = client<SecretsManagerClient>(() => {
      throw named("ResourceNotFoundException");
    });
    expect(await secretsManagerCredentials(missing).describe("s")).toMatchObject({
      exists: false,
      currentVersion: undefined,
    });
    const deleting = client<SecretsManagerClient>((command) =>
      command.constructor.name === "DescribeSecretCommand"
        ? { DeletedDate: new Date(), VersionIdsToStages: { v: ["AWSCURRENT"] } }
        : { Versions: [] },
    );
    expect(await secretsManagerCredentials(deleting).describe("s")).toMatchObject({
      exists: true,
      deleting: true,
    });
  });

  it("reads only the current version (AWSCURRENT), never an earlier one by stage or ID", async () => {
    // A removed person's token: the tombstone is current; the token's version is still there.
    const c = client<SecretsManagerClient>(() => ({ SecretString: '{"removed":true}' }));
    expect(await secretsManagerCredentials(c).read("lgtmoose/person/42")).toBe('{"removed":true}');
    expect(c.send.mock.calls).toHaveLength(1);
    expect(c.send.mock.calls[0]?.[0].constructor.name).toBe("GetSecretValueCommand");
    // No VersionId and no VersionStage: Secrets Manager answers with AWSCURRENT.
    expect(c.send.mock.calls[0]?.[0].input).toEqual({ SecretId: "lgtmoose/person/42" });
  });

  it("writes with the request token, so a retried write is the same version", async () => {
    const c = client<SecretsManagerClient>(() => ({ VersionId: "v2" }));
    expect(await secretsManagerCredentials(c).write("s", "value", "token-1")).toBe("v2");
    expect(c.send.mock.calls[0]?.[0].input).toEqual({
      SecretId: "s",
      SecretString: "value",
      ClientRequestToken: "token-1",
    });
  });
});

describe("executionRunning", () => {
  it("is true only for a running execution", async () => {
    const c = client<SFNClient>((command) => {
      const arn = (command.input as { executionArn: string }).executionArn;
      if (arn === "gone") throw named("ExecutionDoesNotExist");
      return { status: arn === "busy" ? "RUNNING" : "ABORTED" };
    });
    const running = executionRunning(c);
    expect(await running("busy")).toBe(true);
    expect(await running("stopped")).toBe(false);
    expect(await running("gone")).toBe(false);
  });
});

describe("reportPersonProblem (NIC-1230)", () => {
  afterEach(() => vi.restoreAllMocks());

  it("flags one person's token on a metric of its own, never a provider's CredentialProblem", () => {
    const write = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    reportPersonProblem(583231, "codex", "a review run on their token was refused for auth");
    const line = JSON.parse(String(write.mock.calls[0]?.[0]));
    expect(line).toMatchObject({
      message: "personal credential problem",
      audit: true,
      userId: 583231,
      Person: "583231",
      Provider: "codex",
      PersonalCredentialProblem: 1,
      _aws: { CloudWatchMetrics: [{ Dimensions: [["Person", "Provider"]] }] },
    });
    expect(line).not.toHaveProperty("CredentialProblem");
  });

  it("reads the personal providers, off when unset", () => {
    expect(personalProvidersFromEnv({})).toBeUndefined();
    const config = parseDeployConfig({
      region: "eu-west-2",
      allowedOrgs: ["acme"],
      providers: [
        { id: "bedrock", harness: "claude-code", auth: "bedrock" },
        {
          id: "codex",
          harness: "codex",
          credentials: "personal",
          auth: ["chatgpt-login", "api-key"],
        },
      ],
    });
    expect(
      personalProvidersFromEnv({ LGTMOOSE_PERSONAL_PROVIDERS: chainConfigEnv(config) }),
    ).toEqual({
      codex: {
        harness: "codex",
        authMethods: ["chatgpt-login", "api-key"],
        concurrency: undefined,
      },
    });
    expect(() => personalProvidersFromEnv({ LGTMOOSE_PERSONAL_PROVIDERS: "{}" })).toThrow();
  });
});

describe("reportProblem", () => {
  afterEach(() => vi.restoreAllMocks());

  it("writes an embedded metric per provider", () => {
    const write = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    reportProblem("codex", 1, "a review run was refused for auth");
    const line = JSON.parse(String(write.mock.calls[0]?.[0]));
    expect(line).toMatchObject({
      Provider: "codex",
      CredentialProblem: 1,
      reason: "a review run was refused for auth",
      _aws: {
        CloudWatchMetrics: [
          {
            Namespace: "LGTMoose",
            Dimensions: [["Provider"]],
            Metrics: [{ Name: "CredentialProblem", Unit: "Count" }],
          },
        ],
      },
    });
  });
});

describe("credentialsFromEnv", () => {
  it("reads the stack's credentials and refuses a bad one", () => {
    const value = JSON.stringify({ codex: { secretId: "arn", auth: "chatgpt-login", limit: 1 } });
    expect(credentialsFromEnv({ LGTMOOSE_CREDENTIALS: value }).codex?.limit).toBe(1);
    const bedrock = JSON.stringify({
      bedrock: { harness: "claude-code", auth: "bedrock", limit: 4 },
    });
    expect(
      credentialsFromEnv({ LGTMOOSE_CREDENTIALS: bedrock, MULTI_TENANT: "true" }).bedrock,
    ).toEqual({
      harness: "claude-code",
      auth: "bedrock",
      limit: 4,
    });
    expect(() => credentialsFromEnv({})).toThrow("LGTMOOSE_CREDENTIALS");
    expect(() =>
      credentialsFromEnv({ LGTMOOSE_CREDENTIALS: JSON.stringify({ codex: { limit: 0 } }) }),
    ).toThrow();
    expect(() =>
      credentialsFromEnv({
        LGTMOOSE_CREDENTIALS: JSON.stringify({ claude: { auth: "api-key", limit: 2 } }),
      }),
    ).toThrow(/secretId/);
  });
});

describe("tenant KMS encryption context (NIC-1549)", () => {
  const TENANT_A = "11111111-1111-4111-8111-111111111111";
  const RUN_ID = "0f0e8c2a-4b1d-4c3e-9a7f-1234567890ab";

  it("binds tenant_id in kmsSeal for non-default tenants and omits it for default", async () => {
    const send = vi.fn(
      async (_command: { input: { EncryptionContext: Record<string, string> } }) => ({
        CiphertextBlob: new Uint8Array([1, 2, 3]),
      }),
    );
    const kms = { send } as unknown as KmsEncrypter;

    await kmsSeal(kms, "kms-key")('{"auth":"api-key","value":"tok"}', {
      runId: RUN_ID,
      index: 0,
      userId: 7,
      providerId: "codex",
    });
    expect(send.mock.calls[0]?.[0].input.EncryptionContext).toEqual({
      run: RUN_ID,
      batch: "0",
      person: "7",
      provider: "codex",
    });

    await kmsSeal(
      kms,
      "kms-key",
      TENANT_A.toUpperCase(),
    )('{"auth":"api-key","value":"tok"}', {
      runId: RUN_ID,
      index: 0,
      userId: 7,
      providerId: "codex",
    });
    expect(send.mock.calls[1]?.[0].input.EncryptionContext).toEqual({
      run: RUN_ID,
      batch: "0",
      person: "7",
      provider: "codex",
      tenant_id: TENANT_A,
    });
  });

  it("binds { tenant_id } on kmsTenantEncrypt and kmsTenantDecrypt", async () => {
    const encryptSend = vi.fn(
      async (_command: { input: { EncryptionContext: Record<string, string> } }) => ({
        CiphertextBlob: new Uint8Array([9, 8, 7]),
      }),
    );
    const decryptSend = vi.fn(
      async (_command: { input: { EncryptionContext: Record<string, string> } }) => ({
        Plaintext: Buffer.from("secret-val", "utf8"),
      }),
    );
    const ciphertext = await kmsTenantEncrypt(
      { send: encryptSend } as unknown as KmsEncrypter,
      "kms-key",
      TENANT_A.toUpperCase(),
      "secret-val",
    );
    expect(ciphertext).toEqual(new Uint8Array([9, 8, 7]));
    expect(encryptSend.mock.calls[0]?.[0].input.EncryptionContext).toEqual({
      tenant_id: TENANT_A,
    });

    const plaintext = await kmsTenantDecrypt(
      { send: decryptSend } as unknown as KmsDecrypter,
      TENANT_A,
      ciphertext,
    );
    expect(Buffer.from(plaintext).toString("utf8")).toBe("secret-val");
    expect(decryptSend.mock.calls[0]?.[0].input.EncryptionContext).toEqual({
      tenant_id: TENANT_A,
    });
  });

  it("seals BYO handoff payload with { run, batch, tenant, provider } context and reads env key", async () => {
    const { byoHandoffKeyFromEnv, kmsByoSeal } = await import("./credentials-aws.js");
    const { openHandoff, parseByoHandoffPayload, parseByoKmsHandoff } =
      await import("@lgtmoose/pipeline");
    expect(() => byoHandoffKeyFromEnv({})).toThrow("LGTMOOSE_BYO_HANDOFF_KMS_KEY");
    expect(byoHandoffKeyFromEnv({ LGTMOOSE_BYO_HANDOFF_KMS_KEY: " arn:aws:kms:key " })).toBe(
      "arn:aws:kms:key",
    );

    const captured: {
      keyId?: string | undefined;
      context?: Record<string, string> | undefined;
      aesKey?: string | undefined;
    } = {};
    const kms = {
      send: vi.fn(
        async (command: {
          input: { KeyId?: string; Plaintext?: Buffer; EncryptionContext?: Record<string, string> };
        }) => {
          captured.keyId = command.input.KeyId;
          captured.context = command.input.EncryptionContext;
          captured.aesKey = command.input.Plaintext?.toString("utf8");
          return { CiphertextBlob: new Uint8Array([4, 5, 6]) };
        },
      ),
    } as unknown as KmsEncrypter;

    const payload = JSON.stringify({ kind: "api-key", auth: "api-key", value: "sk-ant-byo-999" });
    const { body } = await kmsByoSeal(kms, "arn:aws:kms:us-east-1:123:key/byo")(payload, {
      runId: RUN_ID,
      index: 2,
      tenantId: TENANT_A.toUpperCase(),
      providerId: "claude",
    });
    expect(captured.keyId).toBe("arn:aws:kms:us-east-1:123:key/byo");
    expect(captured.context).toEqual({
      run: RUN_ID,
      batch: "2",
      tenant: TENANT_A,
      provider: "claude",
    });
    expect(body).not.toContain("sk-ant-byo-999");

    const parsed = parseByoKmsHandoff(body, { runId: RUN_ID, index: 2 });
    expect(parsed.context).toEqual(captured.context);
    const opened = parseByoHandoffPayload(
      openHandoff(parsed.sealed, captured.aesKey!, {
        runId: RUN_ID,
        index: 2,
        providerId: "claude",
      }),
    );
    expect(opened).toEqual({ kind: "api-key", auth: "api-key", value: "sk-ant-byo-999" });
  });
});

describe("Cloud mode consumer/personal auth blocklist in broker (NIC-1551)", () => {
  it("refuses consumer/plan auth in credentialsFromEnv and personalProvidersFromEnv under Cloud mode", () => {
    const allowed = JSON.stringify({
      claude: { secretId: "arn:s", harness: "claude-code", auth: "api-key", limit: 16 },
      codex: { secretId: "arn:c", harness: "codex", auth: "api-key", limit: 16 },
      grok: { secretId: "arn:g", harness: "grok-build", auth: "service-account", limit: 16 },
    });
    expect(
      credentialsFromEnv({ LGTMOOSE_CREDENTIALS: allowed, MULTI_TENANT: "true" }),
    ).toMatchObject({ claude: { auth: "api-key" } });

    for (const [envVar, badCred] of [
      ["MULTI_TENANT", { secretId: "arn", harness: "claude-code", auth: "oauth-token", limit: 2 }],
      [
        "CLOUD_INSTALLATIONS",
        { secretId: "arn", harness: "codex", auth: "chatgpt-login", limit: 1 },
      ],
      ["LGTMOOSE_PROFILE", { secretId: "arn", harness: "codex", auth: "access-token", limit: 2 }],
      ["MULTI_TENANT", { secretId: "arn", harness: "grok-build", auth: "api-key", limit: 2 }],
    ] as const) {
      const flag = envVar === "LGTMOOSE_PROFILE" ? "cloud" : "true";
      expect(() =>
        credentialsFromEnv({
          LGTMOOSE_CREDENTIALS: JSON.stringify({ bad: badCred }),
          [envVar]: flag,
        }),
      ).toThrow(/Cloud mode disallows/);
    }

    const personalCfg = parseDeployConfig({
      allowedOrgs: ["acme"],
      providers: [
        { id: "bedrock", harness: "claude-code", auth: "bedrock" },
        { id: "mine", harness: "codex", credentials: "personal", auth: "chatgpt-login" },
      ],
    });
    expect(() =>
      personalProvidersFromEnv({
        LGTMOOSE_PERSONAL_PROVIDERS: chainConfigEnv(personalCfg),
        MULTI_TENANT: "true",
      }),
    ).toThrow(/Cloud mode/);
  });

  it("refuses consumer/personal credentials across broker operations when cloud is active", async () => {
    const {
      CloudBrokerAuthError,
      acquireLease,
      acquirePersonLease,
      checkCredentials,
      personWaitCheck,
      skipPerson,
    } = await import("./credentials.js");

    const baseDeps = {
      cloud: true,
      store: {
        createText: async () => undefined,
        replaceText: async () => "etag",
        getTagged: async () => undefined,
        deleteIfMatch: async () => undefined,
        putText: async () => undefined,
        delete: async () => undefined,
      },
      secrets: {
        describe: async () => ({
          exists: true,
          deleting: false,
          currentVersion: "v1",
          currentSince: new Date(),
        }),
        read: async () => "secret",
        write: async () => "v2",
      },
      executionRunning: async () => true,
      credentials: {
        bad: { secretId: "arn:secret", harness: "grok-build" as const, auth: "api-key", limit: 2 },
      },
      leaseTtlMs: 60_000,
      now: Date.now,
      newToken: () => "tok-1234567890123456",
      random: () => 0,
      audit: () => undefined,
      problem: () => undefined,
    };

    const runId = "0f0e8c2a-4b1d-4c3e-9a7f-1234567890ab";
    await expect(
      acquireLease(baseDeps, {
        action: "acquire",
        providerId: "bad",
        runId,
        index: 0,
        executionArn: "arn:exec",
      }),
    ).rejects.toThrow(CloudBrokerAuthError);
    await expect(checkCredentials(baseDeps)).rejects.toThrow(CloudBrokerAuthError);

    const safeDeps = {
      ...baseDeps,
      credentials: {
        ok: { secretId: "arn:secret", harness: "claude-code" as const, auth: "api-key", limit: 2 },
      },
    };
    await expect(
      acquirePersonLease(safeDeps, {
        action: "acquire-person",
        userId: 7,
        providerId: "mine",
        runId,
        index: 0,
        executionArn: "arn:exec",
      }),
    ).rejects.toThrow(CloudBrokerAuthError);
    await expect(
      personWaitCheck(safeDeps, {
        action: "wait-check",
        userId: 7,
        providers: ["mine"],
        runId,
        index: 0,
        round: 0,
        rounds: 3,
      }),
    ).rejects.toThrow(CloudBrokerAuthError);
    await expect(
      skipPerson(safeDeps, {
        action: "skip-person",
        userId: 7,
        providerId: "mine",
        runId,
        index: 0,
        reason: "busy",
      }),
    ).rejects.toThrow(CloudBrokerAuthError);
  });
});
