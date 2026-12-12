import type { DecryptCommand } from "@aws-sdk/client-kms";
import type { Harness, HarnessRunOptions } from "@lgtmoose/harness";
import {
  byoHandoffContext,
  byoHandoffPayload,
  byoKmsHandoffBody,
  handoffContext,
  handoffPayload,
  kmsHandoffBody,
  newHandoffKey,
  sealHandoff,
  type ByoHandoffPayload,
  type HandoffPayload,
} from "@lgtmoose/pipeline";
import { describe, expect, it } from "vitest";
import { runSandboxBatch, type SandboxDeps } from "./batch.js";
import { byoHarnessEnv, credentialEnv, harnessEnv, personalHarnessEnv } from "./credential.js";
import { readSandboxEnv } from "./env.js";
import { keyHandoffOpener, kmsByoHandoffOpener, kmsHandoffOpener } from "./handoff.js";

const RUN_ID = "0b6f6d8e-3c1a-4c3e-9a51-6f1f0e0c2a11";
const BASE = "https://bucket.s3.eu-west-1.amazonaws.com";
const TOKEN = "sk-ant-oat01-PERSONAL-SECRET-abcdefghijklmnop";
const USER = 583231;
const PROVIDER = "claude-personal";
const PAYLOAD: HandoffPayload = { auth: "oauth-token", value: TOKEN };
const TENANT_ID = "11111111-1111-4111-8111-111111111111";

/**
 * KMS as the task role sees it: Decrypt gives the payload's key back only for the blob the broker
 * made, under the context it was sealed with.
 */
function fakeKms(options: { refuse?: boolean } = {}) {
  const context = handoffContext(RUN_ID, 1, USER, PROVIDER);
  const calls: Record<string, string>[] = [];
  const key = newHandoffKey();
  return {
    calls,
    body: kmsHandoffBody(
      Buffer.from("opaque-blob"),
      context,
      sealHandoff(handoffPayload(PAYLOAD), key, { runId: RUN_ID, index: 1, providerId: PROVIDER }),
    ),
    async send(command: DecryptCommand) {
      calls.push(command.input.EncryptionContext ?? {});
      if (
        options.refuse === true ||
        JSON.stringify(command.input.EncryptionContext) !== JSON.stringify(context) ||
        Buffer.from(command.input.CiphertextBlob ?? new Uint8Array()).toString() !== "opaque-blob"
      ) {
        throw Object.assign(new Error("denied"), { name: "AccessDeniedException" });
      }
      return { Plaintext: Buffer.from(key) };
    },
  };
}

/** A task for a PR author's own token: its batch has a sealed handoff (NIC-1230). */
function setup(
  options: { refuse?: boolean; handoff?: boolean; gone?: boolean; compose?: boolean } = {},
) {
  const kms = fakeKms(options.refuse === true ? { refuse: true } : {});
  const key = newHandoffKey();
  let sealed: string | undefined =
    options.compose === true
      ? sealHandoff(handoffPayload(PAYLOAD), key, { runId: RUN_ID, index: 1, providerId: PROVIDER })
      : kms.body;
  if (options.gone === true) sealed = undefined;
  const calls: string[] = [];
  const logs: string[] = [];
  const handed: (HandoffPayload | undefined)[] = [];
  const objects: Record<string, unknown> = {
    "/runs/urls.json": {
      checkout: `${BASE}/runs/checkout.tar.gz?X-Amz-Signature=s`,
      input: `${BASE}/runs/input.json?X-Amz-Signature=s`,
      output: `${BASE}/runs/output.json?X-Amz-Signature=s`,
      transcripts: {},
      ...(options.handoff === false
        ? {}
        : {
            handoff: {
              get: `${BASE}/credentials/handoffs/h.json?X-Amz-Signature=g`,
              delete: `${BASE}/credentials/handoffs/h.json?X-Amz-Signature=d`,
            },
          }),
    },
    "/runs/input.json": {
      version: 1,
      runId: RUN_ID,
      index: 1,
      prompt: "Review src/total.ts",
      model: "sonnet",
      timeoutMs: 60_000,
    },
  };
  const fakeFetch = (async (url: string | URL, init?: RequestInit) => {
    const path = new URL(String(url)).pathname;
    const method = init?.method ?? "GET";
    calls.push(`${method} ${path}`);
    if (path === "/credentials/handoffs/h.json") {
      if (method === "DELETE") {
        sealed = undefined;
        return new Response(null, { status: 204 });
      }
      return sealed === undefined
        ? new Response("NoSuchKey", { status: 404 })
        : new Response(sealed);
    }
    if (method === "PUT") return new Response(null, { status: 200 });
    if (path === "/runs/checkout.tar.gz") return new Response(new Uint8Array([1]));
    return Response.json(objects[path]);
  }) as typeof fetch;
  const harness = (_t: unknown, _r: unknown, handedOver?: HandoffPayload): Harness => {
    handed.push(handedOver);
    return {
      id: "fake",
      run: async <T>(run: HarnessRunOptions<T>) => ({
        output: run.schema.parse({ findings: [] }),
        transcriptKey: "t",
      }),
    };
  };
  const deps: SandboxDeps = {
    fetch: fakeFetch,
    writeFile: async () => undefined,
    extract: async () => undefined,
    dropSymlinks: async () => [],
    harness,
    workDir: "/work",
    log: (message, fields) => logs.push(`${message} ${JSON.stringify(fields ?? {})}`),
    handoff:
      options.compose === true ? keyHandoffOpener(key, PROVIDER) : kmsHandoffOpener(kms, PROVIDER),
  };
  return { deps, calls, logs, handed, isGone: () => sealed === undefined };
}

const URLS = `${BASE}/runs/urls.json?X-Amz-Signature=s`;

describe("a PR author's own token in the sandbox (NIC-1230)", () => {
  it("takes the handoff before the checkout, deletes it at once and gives the token to the harness only", async () => {
    const s = setup();
    await runSandboxBatch(s.deps, URLS);
    expect(s.handed).toEqual([PAYLOAD]);
    expect(s.isGone()).toBe(true);
    const handoffCalls = s.calls.filter((call) => call.includes("handoffs"));
    expect(handoffCalls).toEqual([
      "GET /credentials/handoffs/h.json",
      "DELETE /credentials/handoffs/h.json",
    ]);
    expect(s.calls.indexOf("DELETE /credentials/handoffs/h.json")).toBeLessThan(
      s.calls.indexOf("GET /runs/checkout.tar.gz"),
    );
    // Never in a log line.
    expect(s.logs.join("\n")).not.toContain(TOKEN);
  });

  it("fails when the handoff was already taken: one read only", async () => {
    const s = setup({ gone: true });
    await expect(runSandboxBatch(s.deps, URLS)).rejects.toThrow("already taken");
    expect(s.handed).toEqual([]);
  });

  it("decrypts with KMS under the batch's own context, and fails when KMS refuses", async () => {
    const s = setup();
    await runSandboxBatch(s.deps, URLS);
    const refused = setup({ refuse: true });
    const error = await runSandboxBatch(refused.deps, URLS).catch((e: unknown) => e as Error);
    expect((error as Error).message).toContain("KMS wouldn't open");
    expect((error as Error).message).not.toContain(TOKEN);
    expect(refused.handed).toEqual([]);
  });

  it("refuses a handoff sealed for another batch before asking KMS", async () => {
    const kms = fakeKms();
    await expect(
      kmsHandoffOpener(kms, PROVIDER).open(kms.body, { runId: RUN_ID, index: 2 }),
    ).rejects.toThrow("another batch");
    expect(kms.calls).toEqual([]);
  });

  it("opens a compose handoff with the runner's key", async () => {
    const s = setup({ compose: true });
    await runSandboxBatch(s.deps, URLS);
    expect(s.handed).toEqual([PAYLOAD]);
  });

  it("refuses a batch whose task and handoff don't match", async () => {
    const missing = setup({ handoff: false });
    await expect(runSandboxBatch(missing.deps, URLS)).rejects.toThrow("no credential handoff");
    const provider = setup();
    delete provider.deps.handoff;
    await expect(runSandboxBatch(provider.deps, URLS)).rejects.toThrow("has a handoff");
  });

  it("gives the personal CLI no AWS credentials or settings, so it can't reach the task role", () => {
    const task = {
      PATH: "/bin",
      HOME: "/tmp",
      HTTPS_PROXY: "http://proxy:3128",
      AWS_REGION: "eu-west-1",
      AWS_DEFAULT_REGION: "eu-west-1",
      AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: "/v2/credentials/abc",
      AWS_CONTAINER_CREDENTIALS_FULL_URI: "http://169.254.170.2/v2/credentials",
      AWS_CONTAINER_AUTHORIZATION_TOKEN: "secret-auth",
      AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE: "/var/run/token",
    };
    const env = personalHarnessEnv(task, "claude-code", PAYLOAD);
    expect(Object.keys(env).filter((name) => name.startsWith("AWS_"))).toEqual([]);
    expect(env).toEqual({
      PATH: "/bin",
      HOME: "/tmp",
      HTTPS_PROXY: "http://proxy:3128",
      CLAUDE_CODE_OAUTH_TOKEN: TOKEN,
    });
    // A provider's CLI keeps what it had (Bedrock needs the task role).
    expect(harnessEnv(task, {})).toHaveProperty("AWS_CONTAINER_CREDENTIALS_RELATIVE_URI");
    expect(() => personalHarnessEnv(task, "claude-code", undefined)).toThrow();
    // Each auth method its own variable; never one that's the deployment's own account.
    expect(personalHarnessEnv(task, "codex", { auth: "api-key", value: "sk-x" })).toMatchObject({
      CODEX_API_KEY: "sk-x",
    });
    expect(
      personalHarnessEnv(task, "grok-build", { auth: "api-key", value: "key_x" }),
    ).toMatchObject({ CURSOR_API_KEY: "key_x" });
    expect(() =>
      personalHarnessEnv(task, "grok-build", { auth: "service-account", value: "x" }),
    ).toThrow("can't run");
    expect(() => personalHarnessEnv(task, "claude-code", { auth: "bedrock", value: "x" })).toThrow(
      "can't run",
    );
  });

  it("hands the CLI the token as CLAUDE_CODE_OAUTH_TOKEN, and nothing of the task's own", () => {
    const env = harnessEnv(
      { PATH: "/bin", LGTMOOSE_HANDOFF_KEY: "k", LGTMOOSE_BATCH_URLS: "u" },
      credentialEnv("claude-code", "oauth-token", TOKEN),
    );
    expect(env).toEqual({ PATH: "/bin", CLAUDE_CODE_OAUTH_TOKEN: TOKEN });
    expect(
      readSandboxEnv({
        LGTMOOSE_PROVIDER: "person",
        HTTPS_PROXY: "http://proxy",
        LGTMOOSE_HARNESS: "claude-code",
        LGTMOOSE_AUTH: "oauth-token",
        LGTMOOSE_BATCH_URLS: "u",
        LGTMOOSE_CREDENTIAL_SOURCE: "handoff",
      }),
    ).toMatchObject({ credentialSource: "handoff" });
  });
});

describe("a handoff for one personal provider", () => {
  it("opens only in a task for that provider, on AWS and under docker compose", async () => {
    const kms = fakeKms();
    const batch = { runId: RUN_ID, index: 1 };
    expect(await kmsHandoffOpener(kms, PROVIDER).open(kms.body, batch)).toBe(
      handoffPayload(PAYLOAD),
    );
    await expect(kmsHandoffOpener(kms, "codex").open(kms.body, batch)).rejects.toThrow(
      "another provider",
    );
    const key = newHandoffKey();
    const sealed = sealHandoff(handoffPayload(PAYLOAD), key, { ...batch, providerId: PROVIDER });
    expect(await keyHandoffOpener(key, PROVIDER).open(sealed, batch)).toBe(handoffPayload(PAYLOAD));
    await expect(keyHandoffOpener(key, "codex").open(sealed, batch)).rejects.toThrow(
      "doesn't open",
    );
  });

  it("refuses a version 2 handoff, sealed before personal providers, without asking KMS", async () => {
    const body = JSON.stringify({
      version: 2,
      context: { run: RUN_ID, batch: "1", person: String(USER) },
      ciphertext: Buffer.from("old-blob").toString("base64"),
    });
    const asked: unknown[] = [];
    const kms = {
      async send(command: DecryptCommand) {
        asked.push(command.input);
        return { Plaintext: Buffer.from(TOKEN) };
      },
    };
    await expect(
      kmsHandoffOpener(kms, PROVIDER).open(body, { runId: RUN_ID, index: 1 }),
    ).rejects.toThrow("isn't a KMS-sealed handoff");
    expect(asked).toEqual([]);
  });

  it("won't take a handoff in a task that doesn't name its provider", () => {
    for (const provider of [undefined, "", "  "]) {
      expect(() => kmsHandoffOpener(fakeKms(), provider)).toThrow("LGTMOOSE_PROVIDER");
      expect(() => keyHandoffOpener(newHandoffKey(), provider)).toThrow("LGTMOOSE_PROVIDER");
    }
  });
});

describe("multi-tenant BYO credential handoff & harness isolation (NIC-1554 Part B)", () => {
  function fakeByoKms(payload: ByoHandoffPayload, providerId: string, refuse = false) {
    const context = byoHandoffContext(RUN_ID, 1, TENANT_ID, providerId);
    const key = newHandoffKey();
    const calls: Record<string, string>[] = [];
    return {
      calls,
      context,
      body: byoKmsHandoffBody(
        Buffer.from("byo-kms-blob"),
        context,
        sealHandoff(byoHandoffPayload(payload), key, { runId: RUN_ID, index: 1, providerId }),
      ),
      async send(command: DecryptCommand) {
        calls.push(command.input.EncryptionContext ?? {});
        if (
          refuse ||
          JSON.stringify(command.input.EncryptionContext) !== JSON.stringify(context) ||
          Buffer.from(command.input.CiphertextBlob ?? new Uint8Array()).toString() !==
            "byo-kms-blob"
        ) {
          throw Object.assign(new Error("denied"), { name: "AccessDeniedException" });
        }
        return { Plaintext: Buffer.from(key) };
      },
    };
  }

  it("opens BYO handoff when urls.handoff is present, deletes it immediately, and runs Cloud pool unchanged when absent", async () => {
    const stsPayload: ByoHandoffPayload = {
      kind: "bedrock-sts",
      auth: "bedrock",
      accessKeyId: "ASIATESTBYO1234",
      secretAccessKey: "byo-secret-key-xyz",
      sessionToken: "byo-session-token-xyz",
      region: "us-west-2",
    };
    const kms = fakeByoKms(stsPayload, "bedrock");
    let sealed: string | undefined = kms.body;
    const calls: string[] = [];
    const byoHanded: (ByoHandoffPayload | undefined)[] = [];
    const seenModels: string[] = [];
    const logs: string[] = [];

    const runWithHandoff = async (hasHandoff: boolean) => {
      const fakeFetch = (async (url: string | URL, init?: RequestInit) => {
        const path = new URL(String(url)).pathname;
        const method = init?.method ?? "GET";
        calls.push(`${method} ${path}`);
        if (path === "/credentials/handoffs/h.json") {
          if (method === "DELETE") {
            sealed = undefined;
            return new Response(null, { status: 204 });
          }
          return sealed === undefined
            ? new Response("NoSuchKey", { status: 404 })
            : new Response(sealed);
        }
        if (method === "PUT") return new Response(null, { status: 200 });
        if (path === "/runs/checkout.tar.gz") return new Response(new Uint8Array([1]));
        if (path === "/runs/urls.json") {
          return Response.json({
            checkout: `${BASE}/runs/checkout.tar.gz?X-Amz-Signature=s`,
            input: `${BASE}/runs/input.json?X-Amz-Signature=s`,
            output: `${BASE}/runs/output.json?X-Amz-Signature=s`,
            transcripts: {},
            ...(hasHandoff
              ? {
                  handoff: {
                    get: `${BASE}/credentials/handoffs/h.json?X-Amz-Signature=g`,
                    delete: `${BASE}/credentials/handoffs/h.json?X-Amz-Signature=d`,
                  },
                }
              : {}),
          });
        }
        return Response.json({
          version: 1,
          runId: RUN_ID,
          index: 1,
          prompt: "Review src/total.ts",
          model: "us.anthropic.claude-sonnet-4-6",
          timeoutMs: 60_000,
        });
      }) as typeof fetch;

      await runSandboxBatch(
        {
          fetch: fakeFetch,
          writeFile: async () => undefined,
          extract: async () => undefined,
          dropSymlinks: async () => [],
          byoHandoff: kmsByoHandoffOpener(kms, "bedrock"),
          profiles: {
            standard: {
              model: "us.anthropic.claude-sonnet-4-6",
              arn: "arn:aws:bedrock:us-east-1:111122223333:application-inference-profile/lgtmoose",
            },
          },
          harness: (_t, _r, _personal, _tuning, byoHandedOver): Harness => {
            byoHanded.push(byoHandedOver);
            return {
              id: "fake",
              run: async <T>(run: HarnessRunOptions<T>) => {
                seenModels.push(run.model);
                return { output: run.schema.parse({ findings: [] }), transcriptKey: "t" };
              },
            };
          },
          workDir: "/work",
          log: (message, fields) => logs.push(`${message} ${JSON.stringify(fields ?? {})}`),
        },
        URLS,
      );
    };

    // With BYO handoff: reads/deletes handoff before checkout, skips LGTMoose profile ARN, never logs secrets.
    await runWithHandoff(true);
    expect(sealed).toBeUndefined();
    expect(byoHanded).toEqual([stsPayload]);
    expect(seenModels).toEqual(["us.anthropic.claude-sonnet-4-6"]);
    expect(calls.indexOf("DELETE /credentials/handoffs/h.json")).toBeLessThan(
      calls.indexOf("GET /runs/checkout.tar.gz"),
    );
    expect(logs.join("\n")).not.toContain("byo-secret-key-xyz");
    expect(logs.join("\n")).not.toContain("byo-session-token-xyz");

    // Without urls.handoff: Cloud pool runs unchanged (with LGTMoose inference profile ARN).
    await runWithHandoff(false);
    expect(byoHanded).toEqual([stsPayload, undefined]);
    expect(seenModels).toEqual([
      "us.anthropic.claude-sonnet-4-6",
      "arn:aws:bedrock:us-east-1:111122223333:application-inference-profile/lgtmoose",
    ]);
  });

  it("refuses personal handoffs or another provider's BYO handoff in kmsByoHandoffOpener", async () => {
    const personal = fakeKms();
    await expect(
      kmsByoHandoffOpener(personal, PROVIDER).open(personal.body, { runId: RUN_ID, index: 1 }),
    ).rejects.toThrow("isn't a KMS-sealed handoff");

    const byoKms = fakeByoKms(
      { kind: "api-key", auth: "api-key", value: "sk-ant-byo-abc" },
      "claude",
    );
    await expect(
      kmsByoHandoffOpener(byoKms, "codex").open(byoKms.body, { runId: RUN_ID, index: 1 }),
    ).rejects.toThrow("another provider");

    const refused = fakeByoKms(
      { kind: "api-key", auth: "api-key", value: "sk-ant-byo-abc" },
      "claude",
      true,
    );
    const err = await kmsByoHandoffOpener(refused, "claude")
      .open(refused.body, { runId: RUN_ID, index: 1 })
      .then(
        () => "",
        (e: unknown) => (e instanceof Error ? e.message : String(e)),
      );
    expect(err).toContain("KMS wouldn't open");
    expect(err).not.toContain("sk-ant-byo-abc");
  });

  it("isolates AWS env vars in byoHarnessEnv for api-key and bedrock-sts", () => {
    const task = {
      PATH: "/bin",
      HOME: "/tmp",
      HTTPS_PROXY: "http://proxy:3128",
      NO_PROXY: "169.254.170.2,kms.us-east-1.amazonaws.com",
      AWS_REGION: "us-east-1",
      AWS_DEFAULT_REGION: "us-east-1",
      AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: "/v2/credentials/abc",
      AWS_CONTAINER_CREDENTIALS_FULL_URI: "http://169.254.170.2/v2/credentials",
      AWS_CONTAINER_AUTHORIZATION_TOKEN: "task-role-token",
      AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE: "/var/run/token",
      LGTMOOSE_PROVIDER_CREDENTIAL: "shared-pool-secret",
    };

    // API key: strips ALL AWS_* variables and never leaks shared pool credential.
    const apiEnv = byoHarnessEnv(task, "claude-code", {
      kind: "api-key",
      auth: "api-key",
      value: "sk-ant-byo-1",
    });
    expect(Object.keys(apiEnv).filter((k) => k.startsWith("AWS_"))).toEqual([]);
    expect(apiEnv).toEqual({
      PATH: "/bin",
      HOME: "/tmp",
      HTTPS_PROXY: "http://proxy:3128",
      NO_PROXY: "169.254.170.2,kms.us-east-1.amazonaws.com",
      ANTHROPIC_API_KEY: "sk-ant-byo-1",
    });
    expect(
      byoHarnessEnv(task, "codex", { kind: "api-key", auth: "api-key", value: "sk-oai" }),
    ).toMatchObject({
      CODEX_API_KEY: "sk-oai",
    });

    // Bedrock STS: strips ECS container credential vars so harness never uses task role, injects STS creds + region,
    // and un-maps LGTMoose's own application inference profile ARNs back to base model IDs.
    const profiles = {
      fast: {
        model: "us.anthropic.claude-haiku-4-5-20251001-v1:0",
        arn: "arn:aws:bedrock:us-east-1:111122223333:application-inference-profile/haiku-prof",
      },
      standard: {
        model: "us.anthropic.claude-sonnet-4-6",
        arn: "arn:aws:bedrock:us-east-1:111122223333:application-inference-profile/sonnet-prof",
      },
    };
    const stsEnv = byoHarnessEnv(
      {
        ...task,
        ANTHROPIC_DEFAULT_HAIKU_MODEL: profiles.fast.arn,
        ANTHROPIC_DEFAULT_SONNET_MODEL: profiles.standard.arn,
        ANTHROPIC_DEFAULT_OPUS_MODEL:
          "arn:aws:bedrock:us-east-1:111122223333:application-inference-profile/unmapped-opus",
      },
      "claude-code",
      {
        kind: "bedrock-sts",
        auth: "bedrock",
        accessKeyId: "ASIABYO1",
        secretAccessKey: "byo-sec",
        sessionToken: "byo-tok",
        region: "eu-west-1",
      },
      profiles,
    );
    expect(stsEnv).not.toHaveProperty("AWS_CONTAINER_CREDENTIALS_RELATIVE_URI");
    expect(stsEnv).not.toHaveProperty("AWS_CONTAINER_CREDENTIALS_FULL_URI");
    expect(stsEnv).not.toHaveProperty("AWS_CONTAINER_AUTHORIZATION_TOKEN");
    expect(stsEnv).not.toHaveProperty("AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE");
    expect(stsEnv).not.toHaveProperty("LGTMOOSE_PROVIDER_CREDENTIAL");
    expect(stsEnv).not.toHaveProperty("ANTHROPIC_DEFAULT_OPUS_MODEL");
    expect(stsEnv).toMatchObject({
      CLAUDE_CODE_USE_BEDROCK: "1",
      AWS_ACCESS_KEY_ID: "ASIABYO1",
      AWS_SECRET_ACCESS_KEY: "byo-sec",
      AWS_SESSION_TOKEN: "byo-tok",
      AWS_REGION: "eu-west-1",
      AWS_DEFAULT_REGION: "eu-west-1",
      ANTHROPIC_DEFAULT_HAIKU_MODEL: "us.anthropic.claude-haiku-4-5-20251001-v1:0",
      ANTHROPIC_DEFAULT_SONNET_MODEL: "us.anthropic.claude-sonnet-4-6",
    });
    expect(() =>
      byoHarnessEnv(task, "codex", {
        kind: "bedrock-sts",
        auth: "bedrock",
        accessKeyId: "A",
        secretAccessKey: "S",
        sessionToken: "T",
        region: "us-east-1",
      }),
    ).toThrow("can't run codex");
  });
});
