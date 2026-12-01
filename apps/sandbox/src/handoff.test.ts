import type { Harness, HarnessRunOptions } from "@lgtmoose/harness";
import { newHandoffKey, sealHandoff } from "@lgtmoose/pipeline";
import { describe, expect, it } from "vitest";
import { runSandboxBatch, type SandboxDeps } from "./batch.js";
import { credentialEnv, harnessEnv } from "./credential.js";
import { readSandboxEnv } from "./env.js";

const RUN_ID = "0b6f6d8e-3c1a-4c3e-9a51-6f1f0e0c2a11";
const BASE = "https://bucket.s3.eu-west-1.amazonaws.com";
const TOKEN = "sk-ant-oat01-PERSONAL-SECRET-abcdefghijklmnop";

/** A task for a PR author's own token: its batch has a sealed handoff (NIC-1230). */
function setup(options: { key?: string; handoff?: boolean; gone?: boolean } = {}) {
  const key = newHandoffKey();
  let sealed: string | undefined = sealHandoff(TOKEN, key, { runId: RUN_ID, index: 1 });
  if (options.gone === true) sealed = undefined;
  const calls: string[] = [];
  const logs: string[] = [];
  const handed: (string | undefined)[] = [];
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
  const harness = (_t: unknown, _r: unknown, handedOver?: string): Harness => {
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
    ...(options.key === undefined ? { handoffKey: key } : { handoffKey: options.key }),
  };
  return { deps, calls, logs, handed, isGone: () => sealed === undefined };
}

const URLS = `${BASE}/runs/urls.json?X-Amz-Signature=s`;

describe("a PR author's own token in the sandbox (NIC-1230)", () => {
  it("takes the handoff before the checkout, deletes it at once and gives the token to the harness only", async () => {
    const s = setup();
    await runSandboxBatch(s.deps, URLS);
    expect(s.handed).toEqual([TOKEN]);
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

  it("refuses a handoff it can't open, and a batch whose task and handoff don't match", async () => {
    const wrong = setup({ key: newHandoffKey() });
    const error = await runSandboxBatch(wrong.deps, URLS).catch((e: unknown) => e as Error);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).not.toContain(TOKEN);
    const missing = setup({ handoff: false });
    await expect(runSandboxBatch(missing.deps, URLS)).rejects.toThrow("no credential handoff");
    const provider = setup();
    delete provider.deps.handoffKey;
    await expect(runSandboxBatch(provider.deps, URLS)).rejects.toThrow("has a handoff");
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
