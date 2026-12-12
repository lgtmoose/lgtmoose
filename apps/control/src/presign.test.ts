import {
  MAX_ATTEMPT_POSITION,
  batchTranscriptKeys,
  batchUrlsSchema,
  handoffKey,
  personRefreshKey,
  runKeys,
} from "@lgtmoose/pipeline";
import { describe, expect, it } from "vitest";
import {
  HANDOFF_URL_TTL_SECONDS,
  checkOutcome,
  outcomeEventSchema,
  presignBatch,
  verifyRunUrls,
  waitedOnAuthor,
} from "./presign.js";
import { verifyRunKeys } from "./verify-run-task.js";

const RUN_ID = "0b6f6d8e-3c1a-4c3e-9a51-6f1f0e0c2a11";
const TENANT_A = "11111111-1111-4111-8111-111111111111";
const TENANT_B = "22222222-2222-4222-8222-222222222222";

function deps() {
  const signed: { method: string; key: string; expires: number }[] = [];
  const objects = new Map<string, string>();
  return {
    signed,
    objects,
    deps: {
      presign: async (method: "GET" | "PUT" | "DELETE", key: string, expires: number) => {
        signed.push({ method, key, expires });
        return `https://bucket.s3.eu-west-1.amazonaws.com/${key}?method=${method}`;
      },
      putText: async (key: string, body: string) => {
        objects.set(key, body);
      },
    },
  };
}

describe("presignBatch", () => {
  it("writes the batch's URLs to urls.json and returns a GET for it", async () => {
    const d = deps();
    const keys = runKeys(RUN_ID);
    const result = await presignBatch(d.deps, { runId: RUN_ID, index: 2 }, 900);

    expect(result.urls).toContain(keys.batchUrls(2));
    const urls = batchUrlsSchema.parse(JSON.parse(d.objects.get(keys.batchUrls(2)) ?? ""));
    expect(urls.checkout).toContain(`${keys.checkout}?method=GET`);
    expect(urls.input).toContain(`${keys.batchInput(2)}?method=GET`);
    expect(urls.output).toContain(`${keys.batchOutput(2)}?method=PUT`);
    expect(Object.keys(urls.transcripts)).toEqual(batchTranscriptKeys(RUN_ID, 2));
    for (const url of Object.values(urls.transcripts)) expect(url).toContain("method=PUT");
    // Only this run's and batch's objects, all with the given expiry.
    for (const { key, expires } of d.signed) {
      expect(key === keys.checkout || key.startsWith(`runs/${RUN_ID}/batches/2/`)).toBe(true);
      expect(expires).toBe(900);
    }
    expect(d.signed.filter((s) => s.method === "PUT").map((s) => s.key)).not.toContain(
      keys.checkout,
    );
  });

  it("adds a PUT for the refreshed credential only when asked", async () => {
    const d = deps();
    const keys = runKeys(RUN_ID);
    await presignBatch(d.deps, { runId: RUN_ID, index: 1 }, 900);
    expect(JSON.parse(d.objects.get(keys.batchUrls(1)) ?? "").credential).toBeUndefined();
    await presignBatch(d.deps, { runId: RUN_ID, index: 1, credentialRefresh: true }, 900);
    const urls = batchUrlsSchema.parse(JSON.parse(d.objects.get(keys.batchUrls(1)) ?? ""));
    expect(urls.credential).toContain(`${keys.batchCredential(1)}?method=PUT`);
  });

  it("keys a person's refresh by their provider, apart from a shared provider's", async () => {
    const d = deps();
    const keys = runKeys(RUN_ID);
    const event = { runId: RUN_ID, index: 1, credentialRefresh: true, handoff: true };
    await expect(presignBatch(d.deps, event, 900)).rejects.toThrow("provider ID");
    await presignBatch(d.deps, { ...event, providerId: "codex" }, 900);
    const urls = batchUrlsSchema.parse(JSON.parse(d.objects.get(keys.batchUrls(1)) ?? ""));
    expect(urls.credential).toContain(`${personRefreshKey(RUN_ID, 1, "codex")}?method=PUT`);
    expect(d.signed.map((s) => s.key)).not.toContain(keys.batchCredential(1));
  });

  it("refuses anything but a run ID and a batch index", async () => {
    const d = deps();
    for (const event of [
      { runId: "../other", index: 0 },
      { runId: RUN_ID, index: -1 },
      { runId: RUN_ID, index: 0, extra: 1 },
    ]) {
      await expect(presignBatch(d.deps, event as never, 900)).rejects.toThrow();
    }
    expect(d.signed).toEqual([]);
  });
});

describe("checkOutcome", () => {
  const event = { action: "outcome" as const, runId: RUN_ID, index: 2, providerId: "claude" };
  const reading = (text: string | undefined) => {
    const read: string[] = [];
    const logs: Record<string, unknown>[] = [];
    return {
      read,
      logs,
      deps: {
        getText: async (key: string) => {
          read.push(key);
          return text;
        },
        log: (_message: string, fields: Record<string, unknown>) => logs.push(fields),
      },
    };
  };
  const output = (fields: Record<string, unknown>) =>
    JSON.stringify({ version: 1, index: 2, transcriptKeys: [], ...fields });

  it("reads only this batch's output, and falls back after a plan limit", async () => {
    const r = reading(output({ error: "plan_limit: usage limit reached" }));
    await expect(checkOutcome(r.deps, event)).resolves.toEqual({ fallback: true });
    expect(r.read).toEqual([runKeys(RUN_ID).batchOutput(2)]);
    expect(r.logs[0]).toMatchObject({ providerId: "claude", reason: "plan_limit" });
  });

  it("keeps a reviewed batch, and one that failed in a way another provider would too", async () => {
    await expect(checkOutcome(reading(output({ findings: [] })).deps, event)).resolves.toEqual({
      fallback: false,
    });
    await expect(
      checkOutcome(reading(output({ error: "timeout: slow" })).deps, event),
    ).resolves.toEqual({ fallback: false });
  });

  it("falls back when the batch left no output", async () => {
    await expect(checkOutcome(reading(undefined).deps, event)).resolves.toEqual({
      fallback: true,
    });
  });

  it("refuses an event for anything but a run's batch", async () => {
    await expect(
      checkOutcome(reading(undefined).deps, { ...event, runId: "../etc" }),
    ).rejects.toThrow();
  });

  it("records which provider the attempt ran on, and why it moved on or stopped (NIC-1230)", async () => {
    const written = new Map<string, string>();
    const record = async (text: string | undefined, extra: Record<string, unknown>) => {
      const r = reading(text);
      await checkOutcome(
        {
          ...r.deps,
          putText: async (key: string, body: string) => {
            written.set(key, body);
          },
          now: () => new Date("2026-12-01T10:00:00Z"),
        },
        { ...event, ...extra },
      );
    };
    await record(output({ error: "rate_limit: slow down" }), { position: 1 });
    expect(JSON.parse(written.get(runKeys(RUN_ID).batchAttempt(2, 1)) ?? "{}")).toEqual({
      position: 1,
      credential: { kind: "provider", providerId: "claude" },
      outcome: "fell_back",
      reason: "rate_limit",
      at: "2026-12-01T10:00:00.000Z",
    });
    // A shallow answer's usage is kept on its record, for when the next provider's output
    // replaces it (NIC-1467).
    const usage = { inputTokens: 900, outputTokens: 80, costUsd: 0.04 };
    await record(output({ error: "shallow: no read", usage }), { position: 1 });
    expect(JSON.parse(written.get(runKeys(RUN_ID).batchAttempt(2, 1)) ?? "{}")).toMatchObject({
      outcome: "fell_back",
      reason: "shallow",
      usage,
    });
    // The last provider's limit is final.
    await record(output({ error: "plan_limit: done" }), { position: 2, last: true });
    expect(JSON.parse(written.get(runKeys(RUN_ID).batchAttempt(2, 2)) ?? "{}")).toMatchObject({
      outcome: "failed",
      reason: "plan_limit",
    });
    // An attempt that failed outright isn't read: it left nothing.
    const r = reading(undefined);
    await checkOutcome(
      { ...r.deps, putText: async (key, body) => void written.set(key, body) },
      { ...event, position: 1, failed: true },
    );
    expect(r.read).toEqual([]);
    expect(JSON.parse(written.get(runKeys(RUN_ID).batchAttempt(2, 1)) ?? "{}")).toMatchObject({
      outcome: "fell_back",
      reason: "attempt failed",
    });
    // A record that can't be written is a logged warning: the batch's outcome stands.
    const failing = reading(output({ error: "plan_limit: done" }));
    await expect(
      checkOutcome(
        {
          ...failing.deps,
          putText: async () => {
            throw Object.assign(new Error("denied"), { name: "AccessDenied" });
          },
        },
        { ...event, position: 1 },
      ),
    ).resolves.toEqual({ fallback: true });
    expect(failing.logs.at(-1)).toMatchObject({ error: "AccessDenied" });
    // Without a position, nothing is recorded, as before.
    written.clear();
    await record(output({ findings: [] }), {});
    expect(written.size).toBe(0);
  });

  it("takes positions up to MAX_ATTEMPT_POSITION, as the attempt records do", () => {
    const at = (position: number) => outcomeEventSchema.safeParse({ ...event, position }).success;
    expect(at(MAX_ATTEMPT_POSITION)).toBe(true);
    expect(at(MAX_ATTEMPT_POSITION + 1)).toBe(false);
    expect(at(0)).toBe(false);
  });
});

describe("presignBatch for a PR author's own token (NIC-1230)", () => {
  it("adds a short-lived GET and DELETE for the batch's sealed handoff, and nothing else", async () => {
    const d = deps();
    const keys = runKeys(RUN_ID);
    await presignBatch(
      d.deps,
      { runId: RUN_ID, index: 3, handoff: true, providerId: "claude-personal" },
      2700,
    );
    const urls = batchUrlsSchema.parse(JSON.parse(d.objects.get(keys.batchUrls(3)) ?? ""));
    expect(urls.handoff?.get).toContain(`${handoffKey(RUN_ID, 3, "claude-personal")}?method=GET`);
    expect(urls.handoff?.delete).toContain(
      `${handoffKey(RUN_ID, 3, "claude-personal")}?method=DELETE`,
    );
    const handoffs = d.signed.filter((s) => s.key === handoffKey(RUN_ID, 3, "claude-personal"));
    expect(handoffs.map((s) => s.method).sort()).toEqual(["DELETE", "GET"]);
    for (const signed of handoffs) expect(signed.expires).toBe(HANDOFF_URL_TTL_SECONDS);
    // No PUT: only the broker writes a handoff.
    expect(
      d.signed.some(
        (s) => s.method === "PUT" && s.key === handoffKey(RUN_ID, 3, "claude-personal"),
      ),
    ).toBe(false);
    // A handoff that names no provider (an execution from before per-provider keys) is refused.
    await expect(
      presignBatch(d.deps, { runId: RUN_ID, index: 5, handoff: true }, 2700),
    ).rejects.toThrow("a handoff needs its provider ID");
    expect(d.objects.has(keys.batchUrls(5))).toBe(false);
    // A provider's batch gets none.
    await presignBatch(d.deps, { runId: RUN_ID, index: 4 }, 2700);
    expect(JSON.parse(d.objects.get(keys.batchUrls(4)) ?? "").handoff).toBeUndefined();
  });
});

describe("waitedOnAuthor", () => {
  it("records only this run's batch as waiting on its author, and takes nothing else", async () => {
    const objects = new Map<string, string>();
    const deps = {
      putText: async (key: string, body: string) => void objects.set(key, body),
      log: () => undefined,
      now: () => new Date("2026-12-01T00:00:00Z"),
    };
    await expect(
      waitedOnAuthor(deps, { action: "waited-on-author", runId: RUN_ID, index: 4 }),
    ).resolves.toEqual({ recorded: true });
    expect([...objects.keys()]).toEqual([runKeys(RUN_ID).batchWaitedOnAuthor(4)]);
    expect(JSON.parse(objects.get(runKeys(RUN_ID).batchWaitedOnAuthor(4)) ?? "")).toEqual({
      waitedOnAuthor: true,
      at: "2026-12-01T00:00:00.000Z",
    });
    await expect(
      waitedOnAuthor(deps, {
        action: "waited-on-author",
        runId: "../other",
        index: 4,
      }),
    ).rejects.toThrow();
  });
});

describe("tenant-scoped presign and outcomes (NIC-1549)", () => {
  it("namespaces batch, handoff, refresh, attempt, waitedOnAuthor, and verifyRun URLs per tenant", async () => {
    const a = deps();
    const b = deps();
    const resA = await presignBatch(
      a.deps,
      {
        tenantId: TENANT_A,
        runId: RUN_ID,
        index: 1,
        credentialRefresh: true,
        handoff: true,
        providerId: "codex",
      },
      900,
    );
    const resB = await presignBatch(
      b.deps,
      {
        tenantId: TENANT_B,
        runId: RUN_ID,
        index: 1,
        credentialRefresh: true,
        handoff: true,
        providerId: "codex",
      },
      900,
    );

    const prefixA = `tenants/${TENANT_A}/`;
    const prefixB = `tenants/${TENANT_B}/`;
    expect(resA.urls).toContain(runKeys(RUN_ID, TENANT_A).batchUrls(1));
    expect(resB.urls).toContain(runKeys(RUN_ID, TENANT_B).batchUrls(1));
    expect(a.signed.every((s) => s.key.startsWith(prefixA))).toBe(true);
    expect(b.signed.every((s) => s.key.startsWith(prefixB))).toBe(true);
    expect(a.signed.some((s) => s.key.startsWith(prefixB))).toBe(false);
    expect([...a.objects.keys()]).toEqual([runKeys(RUN_ID, TENANT_A).batchUrls(1)]);

    const reads: string[] = [];
    const writes: string[] = [];
    await checkOutcome(
      {
        getText: async (key) => {
          reads.push(key);
          return JSON.stringify({
            version: 1,
            index: 1,
            transcriptKeys: [],
            error: "rate_limit: busy",
          });
        },
        putText: async (key) => {
          writes.push(key);
        },
        log: () => undefined,
      },
      {
        action: "outcome",
        tenantId: TENANT_A,
        runId: RUN_ID,
        index: 1,
        providerId: "claude",
        position: 1,
      },
    );
    expect(reads).toEqual([runKeys(RUN_ID, TENANT_A).batchOutput(1)]);
    expect(writes).toEqual([runKeys(RUN_ID, TENANT_A).batchAttempt(1, 1)]);

    const waitedWrites: string[] = [];
    await waitedOnAuthor(
      { putText: async (key) => void waitedWrites.push(key), log: () => undefined },
      { action: "waited-on-author", tenantId: TENANT_A, runId: RUN_ID, index: 1 },
    );
    expect(waitedWrites).toEqual([runKeys(RUN_ID, TENANT_A).batchWaitedOnAuthor(1)]);

    const v = deps();
    const verifyUrls = await verifyRunUrls(
      v.deps,
      { action: "verify-run", tenantId: TENANT_A, verifyRunId: RUN_ID },
      600,
    );
    expect(JSON.parse(verifyUrls.fetch).checkout).toContain(
      verifyRunKeys(RUN_ID, TENANT_A).checkout,
    );
    expect(JSON.parse(verifyUrls.fetch).input).toContain(verifyRunKeys(RUN_ID, TENANT_A).input);
    expect(JSON.parse(verifyUrls.executor).result).toContain(
      verifyRunKeys(RUN_ID, TENANT_A).result,
    );

    await expect(
      presignBatch(a.deps, { tenantId: "not-a-uuid", runId: RUN_ID, index: 0 }, 900),
    ).rejects.toThrow(/not a tenant ID/);
  });

  it("presigns tenant-scoped BYO handoff GET/DELETE when handoff=true and omits handoff when handoff=false (NIC-1554)", async () => {
    const withHandoff = deps();
    await presignBatch(
      withHandoff.deps,
      {
        tenantId: TENANT_A,
        runId: RUN_ID,
        index: 2,
        handoff: true,
        providerId: "bedrock",
      },
      900,
    );
    const urlsWith = JSON.parse(
      withHandoff.objects.get(runKeys(RUN_ID, TENANT_A).batchUrls(2)) ?? "",
    ) as { handoff?: { get: string; delete: string } };
    const expectedKey = handoffKey(RUN_ID, 2, "bedrock", TENANT_A);
    expect(urlsWith.handoff?.get).toContain(`${expectedKey}?method=GET`);
    expect(urlsWith.handoff?.delete).toContain(`${expectedKey}?method=DELETE`);

    const withoutHandoff = deps();
    await presignBatch(
      withoutHandoff.deps,
      {
        tenantId: TENANT_A,
        runId: RUN_ID,
        index: 2,
        handoff: false,
        providerId: "bedrock",
      },
      900,
    );
    const urlsWithout = JSON.parse(
      withoutHandoff.objects.get(runKeys(RUN_ID, TENANT_A).batchUrls(2)) ?? "",
    ) as { handoff?: unknown };
    expect(urlsWithout.handoff).toBeUndefined();
  });

  it("persists isByo and billingSource onto attempts/*.json from checkOutcome (NIC-1554)", async () => {
    const writes = new Map<string, string>();
    await checkOutcome(
      {
        getText: async () =>
          JSON.stringify({ version: 1, index: 0, transcriptKeys: [], findings: [] }),
        putText: async (key, body) => {
          writes.set(key, body);
        },
        log: () => undefined,
      },
      {
        action: "outcome",
        tenantId: TENANT_A,
        runId: RUN_ID,
        index: 0,
        providerId: "claude",
        position: 1,
        isByo: false,
        billingSource: "pool",
      },
    );
    const attempt = JSON.parse(writes.get(runKeys(RUN_ID, TENANT_A).batchAttempt(0, 1)) ?? "") as {
      credential: { providerId: string; isByo?: boolean; billingSource?: string };
    };
    expect(attempt.credential).toEqual({
      kind: "provider",
      providerId: "claude",
      billingSource: "pool",
    });
  });
});
