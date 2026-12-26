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
    audit: () => undefined,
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
    release: (
      lease: Awaited<ReturnType<typeof acquire>>,
      output: Parameters<typeof releaseLease>[2],
    ) => releaseLease(deps, { action: "release", ...ref, lease }, output),
    held: () => objects.has(leaseObject),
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

  it("ignores one with no write time", async () => {
    const s = setup("pool");
    await s.release(await s.acquire(), { text: AUTH });
    expect(s.counted()).toEqual(NOTHING);
    expect(s.held()).toBe(false);
  });
});
