import { describe, expect, it, vi } from "vitest";
import type { ByoBrokerDeps } from "./byo-credentials.js";
import {
  commercialPoolCooldownKey,
  commercialPoolLeaseKey,
  commercialPoolSpendKey,
} from "./commercial-pool.js";
import {
  acquireLease,
  byoLeaseKey,
  leaseKey,
  releaseLease,
  type BrokerDeps,
} from "./credentials.js";
import type { ArtifactStore } from "./ports.js";

/**
 * Whose output a release counts (NIC-2468): a batch's attempts all write one object, so a task
 * that failed without writing leaves an earlier attempt's there, from another key.
 */

const TENANT = "11111111-1111-4111-8111-111111111111";
const BYO_ID = "33333333-3333-4333-8333-333333333333";
const LEASED_AT = Date.parse("2026-12-26T10:00:00.400Z");
const batch = { runId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", index: 0 };
const usage = { costUsd: 2 };

function setup(kind: "pool" | "own key" | "shared key") {
  const objects = new Map<string, { text: string; etag: string }>();
  let tag = 0;
  const put = (key: string, text: string) => {
    objects.set(key, { text, etag: `e${++tag}` });
    return `e${tag}`;
  };
  const store = {
    createText: async (key: string, text: string) =>
      objects.has(key) ? undefined : put(key, text),
    replaceText: async (key: string, text: string, etag: string) =>
      objects.get(key)?.etag === etag ? put(key, text) : undefined,
    getTagged: async (key: string) => objects.get(key),
    deleteIfMatch: async (key: string, etag: string) => {
      if (objects.get(key)?.etag === etag) objects.delete(key);
    },
    putText: async (key: string, text: string) => void put(key, text),
    delete: async (key: string) => void objects.delete(key),
  } satisfies Partial<ArtifactStore>;
  const problem = vi.fn();
  const audit = vi.fn();
  const recordFailure = vi.fn(async () => undefined);
  const row = { id: BYO_ID, kind: "openai_api_key", fallbackToPool: false, status: "active" };
  const secret = { value: "sk-test", versionId: "v1" };
  const seal = async () => ({ body: "sealed" });
  const deps: BrokerDeps = {
    cloud: kind !== "shared key",
    store,
    secrets: {
      describe: async () => ({
        exists: true,
        deleting: false,
        currentVersion: "v1",
        currentSince: new Date(LEASED_AT),
      }),
      read: async () => secret.value,
      readCurrent: async () => secret,
      write: async () => "v2",
    },
    executionRunning: async () => true,
    credentials: {
      codex: {
        harness: "codex",
        auth: "api-key",
        limit: 1,
        ...(kind === "shared key" ? { secretId: "provider/codex" } : {}),
      },
    },
    leaseTtlMs: 600_000,
    now: () => LEASED_AT,
    newToken: () => "holder-0123456789abcdef",
    random: () => 0,
    audit,
    problem,
    ...(kind === "own key"
      ? {
          byo: {
            resolveForProvider: async () => row,
            materialize: async () => ({ kind: "api_key", apiKey: "sk-test" }),
            seal,
            recordFailure,
            recordVerified: async () => undefined,
          } as unknown as ByoBrokerDeps,
        }
      : {}),
    ...(kind === "pool"
      ? {
          commercialPool: {
            keys: [
              {
                id: "openai-1",
                vendor: "openai",
                secretId: "s",
                concurrencyLimit: 1,
                priority: 0,
              },
            ],
            materialize: async () => ({ kind: "api_key", apiKey: "sk-test" }),
            seal,
          },
        }
      : {}),
  };
  const ref = {
    ...batch,
    providerId: "codex",
    ...(kind === "shared key" ? {} : { tenantId: TENANT }),
  };
  const leaseObject = {
    pool: commercialPoolLeaseKey("openai-1", 0),
    "own key": byoLeaseKey(TENANT, BYO_ID, 0),
    "shared key": leaseKey("codex", 0),
  }[kind];
  const acquire = () => acquireLease(deps, { action: "acquire", ...ref, executionArn: "arn" });
  return {
    acquire,
    store,
    release: (
      lease: Awaited<ReturnType<typeof acquire>>,
      output: Parameters<typeof releaseLease>[2],
    ) => releaseLease(deps, { action: "release", ...ref, lease }, output),
    held: () => objects.has(leaseObject),
    /** The warnings that a charge may be missing from the key's spend. */
    warned: () =>
      audit.mock.calls.flatMap(([event, fields]) =>
        event === "commercial pool charge may be missing" ? [fields] : [],
      ),
    leaseObject: () => JSON.parse(objects.get(leaseObject)?.text ?? "{}"),
    /** What the release held against the key. */
    counted: () => {
      const read = (key: string) => JSON.parse(objects.get(key)?.text ?? "{}");
      return {
        spentUsd: read(commercialPoolSpendKey("openai-1", LEASED_AT)).spentUsd ?? 0,
        cooldown: read(commercialPoolCooldownKey("openai-1")).reason,
        disabled: read(commercialPoolCooldownKey("openai-1")).disabled === true,
        paused: recordFailure.mock.calls.length,
        flagged: problem.mock.calls.length,
      };
    },
  };
}

const NOTHING = { spentUsd: 0, cooldown: undefined, disabled: false, paused: 0, flagged: 0 };
const AUTH = JSON.stringify({ error: "auth: 401", usage });
const LIMITED = JSON.stringify({ error: "rate_limit: 429", usage });
// S3 gives a write time to the second, so one just before the lease reads as up to a second older.
const BEFORE = LEASED_AT - 400;
const AFTER = LEASED_AT + 60_000;

describe("whose output a release counts (NIC-2468)", () => {
  it.each(["pool", "own key", "shared key"] as const)(
    "ignores an earlier attempt's on a %s, and gives the lease back",
    async (kind) => {
      for (const text of [AUTH, LIMITED]) {
        const s = setup(kind);
        const lease = await s.acquire();
        expect(s.held()).toBe(true);
        await s.release(lease, { text, modifiedAt: BEFORE });
        expect(s.counted()).toEqual(NOTHING);
        expect(s.held()).toBe(false);
      }
    },
  );

  it.each([
    ["pool", AUTH, { spentUsd: 2, cooldown: "auth_rejected", disabled: true }],
    ["pool", LIMITED, { spentUsd: 2, cooldown: "rate_limit_429" }],
    ["own key", AUTH, { paused: 1 }],
    ["shared key", AUTH, { flagged: 1 }],
  ] as const)("counts the attempt's own on a %s: %s", async (kind, text, expected) => {
    const s = setup(kind);
    const lease = await s.acquire();
    await s.release(lease, { text, modifiedAt: AFTER });
    expect(s.counted()).toEqual({ ...NOTHING, ...expected });
    expect(s.held()).toBe(false);
    // The release step's retry, when the first one's answer was lost: counted once.
    await s.release(lease, { text, modifiedAt: AFTER });
    expect(s.counted()).toEqual({ ...NOTHING, ...expected });
  });

  it("charges a key once when its release fails after the charge, and frees its slot at once", async () => {
    const s = setup("pool");
    const lease = await s.acquire();
    const remove = s.store.deleteIfMatch;
    s.store.deleteIfMatch = async () => {
      throw Object.assign(new Error("throttled"), { name: "SlowDown" });
    };
    const own = { text: LIMITED, modifiedAt: AFTER };
    await expect(s.release(lease, own)).rejects.toThrow("throttled");
    expect(s.counted().spentUsd).toBe(2);
    // Free for another batch even if every retry fails.
    expect(s.leaseObject().expiresAt).toBe(LEASED_AT);
    await expect(s.release(lease, own)).rejects.toThrow("throttled");
    s.store.deleteIfMatch = remove;
    await s.release(lease, own);
    expect(s.counted()).toEqual({ ...NOTHING, spentUsd: 2, cooldown: "rate_limit_429" });
    expect(s.held()).toBe(false);
  });

  it.each([
    // The write that fails, how, whether S3 applied it, and what the key's spend ends at.
    ["createText", "refused", { $metadata: { httpStatusCode: 503 } }, false, 2],
    ["createText", "answered 500, but made", { $metadata: { httpStatusCode: 500 } }, true, 2],
    ["createText", "answered 500, not made", { $metadata: { httpStatusCode: 500 } }, false, 0],
    ["createText", "not answered, but made", { name: "TimeoutError" }, true, 2],
    ["createText", "not answered, not made", { name: "TimeoutError" }, false, 0],
    // The read before it wrote nothing.
    ["getTagged", "answered 500", { $metadata: { httpStatusCode: 500 } }, false, 2],
    ["getTagged", "not answered", { name: "TimeoutError" }, false, 2],
  ] as const)("a charge whose %s was %s never counts twice", async (step, _, fields, made, usd) => {
    const s = setup("pool");
    const lease = await s.acquire();
    const real = { ...s.store };
    const fail = async (key: string, apply: () => Promise<unknown>) => {
      if (key !== commercialPoolSpendKey("openai-1", LEASED_AT)) return;
      if (made) await apply();
      throw Object.assign(new Error("no charge"), fields);
    };
    if (step === "getTagged") {
      s.store.getTagged = async (key) => {
        await fail(key, async () => undefined);
        return real.getTagged(key);
      };
    } else {
      s.store.createText = async (key, text) => {
        await fail(key, () => real.createText(key, text));
        return real.createText(key, text);
      };
    }
    const own = { text: LIMITED, modifiedAt: AFTER };
    await expect(s.release(lease, own)).rejects.toThrow();
    // The cooldown doesn't wait for the charge.
    expect(s.counted().cooldown).toBe("rate_limit_429");
    Object.assign(s.store, real);
    await s.release(lease, own);
    expect(s.counted().spentUsd).toBe(usd);
    expect(s.held()).toBe(false);
    // Unclear whether it was made: said once, on the try that failed.
    const unclear =
      step === "createText" && !("$metadata" in fields && fields.$metadata.httpStatusCode === 503);
    expect(s.warned()).toEqual(
      unclear ? [expect.objectContaining({ ...batch, keyId: "openai-1", costUsd: 2 })] : [],
    );
  });

  it.each([
    ["the mark's answer is lost", 1],
    ["the mark can't be taken off again", 2],
  ])("warns once that a charge may be missing when %s", async (_, failing) => {
    const s = setup("pool");
    const lease = await s.acquire();
    const real = { ...s.store };
    let writes = 0;
    s.store.replaceText = async (key, text, etag) => {
      writes += 1;
      if (writes < failing) return real.replaceText(key, text, etag);
      if (failing === 1) await real.replaceText(key, text, etag);
      throw Object.assign(new Error("no answer"), { name: "TimeoutError" });
    };
    s.store.createText = async (key, text) => {
      if (key !== commercialPoolSpendKey("openai-1", LEASED_AT)) return real.createText(key, text);
      throw Object.assign(new Error("refused"), { $metadata: { httpStatusCode: 503 } });
    };
    const own = { text: LIMITED, modifiedAt: AFTER };
    await expect(s.release(lease, own)).rejects.toThrow();
    Object.assign(s.store, real);
    await s.release(lease, own);
    expect(s.counted().spentUsd).toBe(0);
    expect(s.warned()).toHaveLength(1);
    expect(s.held()).toBe(false);
  });

  it("charges on the retry when other releases kept getting in first", async () => {
    const s = setup("pool");
    const lease = await s.acquire();
    const create = s.store.createText;
    s.store.createText = async (key, text) =>
      key === commercialPoolSpendKey("openai-1", LEASED_AT) ? undefined : create(key, text);
    const own = { text: LIMITED, modifiedAt: AFTER };
    await expect(s.release(lease, own)).rejects.toThrow("kept changing");
    s.store.createText = create;
    await s.release(lease, own);
    expect(s.counted().spentUsd).toBe(2);
  });

  it("ignores one with no write time", async () => {
    const s = setup("pool");
    await s.release(await s.acquire(), { text: AUTH });
    expect(s.counted()).toEqual(NOTHING);
    expect(s.held()).toBe(false);
  });
});
