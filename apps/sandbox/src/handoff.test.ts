import type { DecryptCommand } from "@aws-sdk/client-kms";
import type { Harness, HarnessRunOptions } from "@lgtmoose/harness";
import {
  handoffContext,
  handoffPayload,
  kmsHandoffBody,
  newHandoffKey,
  parseHandoffPayload,
  sealHandoff,
  type HandoffPayload,
} from "@lgtmoose/pipeline";
import { describe, expect, it } from "vitest";
import { runSandboxBatch, type SandboxDeps } from "./batch.js";
import { credentialEnv, harnessEnv, personalHarnessEnv } from "./credential.js";
import { readSandboxEnv } from "./env.js";
import { keyHandoffOpener, kmsHandoffOpener } from "./handoff.js";

const RUN_ID = "0b6f6d8e-3c1a-4c3e-9a51-6f1f0e0c2a11";
const BASE = "https://bucket.s3.eu-west-1.amazonaws.com";
const TOKEN = "sk-ant-oat01-PERSONAL-SECRET-abcdefghijklmnop";
const USER = 583231;
const PROVIDER = "claude-personal";
const PAYLOAD: HandoffPayload = { auth: "oauth-token", value: TOKEN };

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

  it("opens a version 2 handoff, sealed before personal providers, in the personal Claude task only", async () => {
    // The token itself, encrypted with KMS under { run, batch, person }.
    const context = { run: RUN_ID, batch: "1", person: String(USER) };
    const body = JSON.stringify({
      version: 2,
      context,
      ciphertext: Buffer.from("old-blob").toString("base64"),
    });
    const asked: Record<string, string>[] = [];
    const kms = {
      async send(command: DecryptCommand) {
        asked.push(command.input.EncryptionContext ?? {});
        return { Plaintext: Buffer.from(TOKEN) };
      },
    };
    const batch = { runId: RUN_ID, index: 1 };
    const opened = await kmsHandoffOpener(kms, PROVIDER).open(body, batch);
    expect(parseHandoffPayload(opened)).toEqual({ auth: "oauth-token", value: TOKEN });
    expect(asked).toEqual([context]);
    // Another provider's task never reads one, nor one for another batch.
    await expect(kmsHandoffOpener(kms, "codex").open(body, batch)).rejects.toThrow(
      "isn't a KMS-sealed handoff",
    );
    await expect(
      kmsHandoffOpener(kms, PROVIDER).open(body, { runId: RUN_ID, index: 2 }),
    ).rejects.toThrow("another batch");
    expect(asked).toHaveLength(1);
  });

  it("won't take a handoff in a task that doesn't name its provider", () => {
    for (const provider of [undefined, "", "  "]) {
      expect(() => kmsHandoffOpener(fakeKms(), provider)).toThrow("LGTMOOSE_PROVIDER");
      expect(() => keyHandoffOpener(newHandoffKey(), provider)).toThrow("LGTMOOSE_PROVIDER");
    }
  });
});
