import { personRefreshKey, runKeys } from "@lgtmoose/pipeline";
import { describe, expect, it } from "vitest";
import {
  CredentialBusyError,
  CredentialUnavailableError,
  MAX_REFRESH_TRIES,
  OAUTH_TOKEN_WARN_AFTER_MS,
  acquireLease,
  checkCredentials,
  leaseKey,
  releaseLease,
  type BrokerCredential,
  type BrokerDeps,
  type CredentialSecrets,
} from "./credentials.js";

const RUN = "0f0e8c2a-4b1d-4c3e-9a7f-1234567890ab";
const OTHER_RUN = "1f0e8c2a-4b1d-4c3e-9a7f-1234567890ab";
const EXEC = "arn:aws:states:us-east-1:1:execution:review:a";
const OTHER_EXEC = "arn:aws:states:us-east-1:1:execution:review:b";
const SECRET = "arn:aws:secretsmanager:us-east-1:1:secret:lgtmoose/provider/codex";

/** A sign-in's auth.json; `account` undefined leaves `account_id` out. */
function authJson(account: string | undefined, refresh: string): string {
  return JSON.stringify({
    OPENAI_API_KEY: null,
    tokens: {
      id_token: "id",
      access_token: `access-${refresh}`,
      refresh_token: refresh,
      ...(account === undefined ? {} : { account_id: account }),
    },
    last_refresh: "2026-11-14T00:00:00Z",
  });
}

/** An in-memory bucket with ETags, conditional writes and deletes like S3's. */
function memoryStore() {
  const objects = new Map<string, { text: string; etag: string }>();
  let n = 0;
  const tag = () => `"${++n}"`;
  return {
    objects,
    put(key: string, text: string) {
      objects.set(key, { text, etag: tag() });
    },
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

function memorySecrets(value: string) {
  const state = {
    value,
    version: "v1",
    exists: true,
    deleting: false,
    since: new Date(0),
    writes: [] as { value: string; token: string }[],
  };
  const secrets: CredentialSecrets = {
    async describe() {
      return {
        exists: state.exists,
        deleting: state.deleting,
        currentVersion: state.exists ? state.version : undefined,
        currentSince: state.since,
      };
    },
    async read() {
      return state.value;
    },
    async write(_id, next, token) {
      state.writes.push({ value: next, token });
      state.value = next;
      state.version = `v${state.writes.length + 1}`;
      return state.version;
    },
  };
  return { state, secrets };
}

function setup(
  credential: Partial<BrokerCredential> = {},
  options: { running?: Set<string>; now?: number } = {},
) {
  const store = memoryStore();
  const { state, secrets } = memorySecrets(authJson("acct-1", "r1"));
  const audit: { event: string; fields: Record<string, unknown> }[] = [];
  const problems: { providerId: string; value: 0 | 1; reason?: string }[] = [];
  const clock = { now: options.now ?? 1_000_000 };
  let token = 0;
  const running = options.running ?? new Set([EXEC, OTHER_EXEC]);
  const deps: BrokerDeps = {
    store,
    secrets,
    executionRunning: async (arn) => running.has(arn),
    credentials: {
      codex: { secretId: SECRET, auth: "chatgpt-login", limit: 1, ...credential },
    },
    leaseTtlMs: 60_000,
    now: () => clock.now,
    newToken: () => `token-${String(++token).padStart(16, "0")}`,
    random: () => 0,
    audit: (event, fields) => audit.push({ event, fields }),
    problem: (providerId, value, reason) =>
      problems.push({ providerId, value, ...(reason === undefined ? {} : { reason }) }),
  };
  return { deps, store, state, audit, problems, clock, running };
}

const acquire = (deps: BrokerDeps, runId = RUN, index = 0, executionArn = EXEC) =>
  acquireLease(deps, { action: "acquire", providerId: "codex", runId, index, executionArn });

const release = (
  deps: BrokerDeps,
  lease: { slot: number; holder: string },
  runId = RUN,
  index = 0,
  output?: string,
) => releaseLease(deps, { action: "release", providerId: "codex", runId, index, lease }, output);

describe("acquireLease", () => {
  it("takes a free slot, recording the run, batch and secret version but no value", async () => {
    const { deps, store, audit } = setup({ limit: 2 });
    const lease = await acquire(deps);
    expect(lease.slot).toBe(0);
    const stored = JSON.parse(store.objects.get(leaseKey("codex", 0))!.text);
    expect(stored).toMatchObject({ runId: RUN, index: 0, executionArn: EXEC, versionId: "v1" });
    expect(audit).toEqual([
      {
        event: "credential lease taken",
        fields: expect.objectContaining({
          providerId: "codex",
          runId: RUN,
          slot: 0,
          versionId: "v1",
        }),
      },
    ]);
    expect(JSON.stringify(audit)).not.toContain("r1");
  });

  it("takes the next slot while the first is held, and is busy when all are", async () => {
    const { deps } = setup({ limit: 2 });
    expect((await acquire(deps, RUN, 0)).slot).toBe(0);
    expect((await acquire(deps, RUN, 1)).slot).toBe(1);
    await expect(acquire(deps, RUN, 2)).rejects.toBeInstanceOf(CredentialBusyError);
    await expect(acquire(deps, RUN, 2)).rejects.toMatchObject({ name: "Lgtmoose.CredentialBusy" });
  });

  it("takes over a lease that expired, or whose execution stopped", async () => {
    const { deps, clock, running, audit } = setup();
    await acquire(deps, OTHER_RUN, 0, OTHER_EXEC);
    await expect(acquire(deps)).rejects.toBeInstanceOf(CredentialBusyError);
    running.delete(OTHER_EXEC);
    expect((await acquire(deps)).slot).toBe(0);
    expect(audit.at(-1)).toMatchObject({
      event: "credential lease taken over",
      fields: { previousRunId: OTHER_RUN, previousIndex: 0 },
    });

    clock.now += 61_000;
    expect((await acquire(deps, OTHER_RUN, 3, OTHER_EXEC)).slot).toBe(0);
  });

  it("takes over its own batch's earlier attempt at once", async () => {
    const { deps } = setup();
    await acquire(deps, RUN, 4);
    expect((await acquire(deps, RUN, 4)).slot).toBe(0);
  });

  it("refuses a credential whose secret is missing or being deleted, and reports it", async () => {
    const { deps, state, problems } = setup();
    state.deleting = true;
    await expect(acquire(deps)).rejects.toBeInstanceOf(CredentialUnavailableError);
    state.exists = false;
    await expect(acquire(deps)).rejects.toMatchObject({ name: "Lgtmoose.CredentialUnavailable" });
    expect(problems.map((p) => p.value)).toEqual([1, 1]);
  });

  it("stores a stopped holder's refreshed auth.json when it takes the slot over", async () => {
    const { deps, store, state, running } = setup();
    await acquire(deps, OTHER_RUN, 2, OTHER_EXEC);
    const left = runKeys(OTHER_RUN).batchCredential(2);
    store.put(left, authJson("acct-1", "r2"));
    running.delete(OTHER_EXEC);
    await acquire(deps);
    expect(state.writes.map((w) => w.value)).toEqual([authJson("acct-1", "r2")]);
    expect(store.objects.has(left)).toBe(false);
  });

  it("records the version it stored on takeover, so its own task's refresh is stored too", async () => {
    const { deps, store, state, running } = setup();
    await acquire(deps, OTHER_RUN, 2, OTHER_EXEC);
    store.put(runKeys(OTHER_RUN).batchCredential(2), authJson("acct-1", "r2"));
    running.delete(OTHER_EXEC);
    const lease = await acquire(deps);
    // The new task started with r2 (version v2), refreshed it to r3, and hands that back.
    expect(JSON.parse(store.objects.get(leaseKey("codex", 0))!.text).versionId).toBe("v2");
    store.put(runKeys(RUN).batchCredential(0), authJson("acct-1", "r3"));
    await release(deps, lease);
    expect(state.writes.map((w) => w.value)).toEqual([
      authJson("acct-1", "r2"),
      authJson("acct-1", "r3"),
    ]);
    expect(store.objects.has(leaseKey("codex", 0))).toBe(false);
  });

  it("keeps a stopped holder's refresh and gives its slot back when storing it throws", async () => {
    const { deps, store, state, running, audit } = setup();
    await acquire(deps, OTHER_RUN, 2, OTHER_EXEC);
    const left = runKeys(OTHER_RUN).batchCredential(2);
    store.put(left, authJson("acct-1", "r2"));
    running.delete(OTHER_EXEC);
    const stale = store.objects.get(leaseKey("codex", 0))!.text;
    const real = deps.secrets;
    const timeout = () => Object.assign(new Error("no answer"), { name: "TimeoutError" });
    for (const failing of ["describe", "read", "write"]) {
      // The acquire's own look at the secret answers; the refresh's call doesn't.
      let described = 0;
      deps.secrets = {
        describe: async (id) => {
          if (failing === "describe" && ++described > 1) throw timeout();
          return real.describe(id);
        },
        read: async (id) => {
          if (failing === "read") throw timeout();
          return real.read(id);
        },
        write: async (id, value, token) => {
          if (failing === "write") throw timeout();
          return real.write(id, value, token);
        },
      };
      // Busy, not failed: the one slot went back to the stopped holder's lease, a try counted.
      await expect(acquire(deps)).rejects.toBeInstanceOf(CredentialBusyError);
      const given = store.objects.get(leaseKey("codex", 0))!.text;
      expect(JSON.parse(given)).toEqual({ ...JSON.parse(stale), refreshTries: 1 });
      expect(store.objects.has(left)).toBe(true);
      expect(audit.at(-1)).toMatchObject({
        event: "refreshed credential not stored: the slot taken over is given back",
        fields: {
          providerId: "codex",
          runId: OTHER_RUN,
          index: 2,
          tries: 1,
          error: "TimeoutError",
        },
      });
      // Each way of failing from a first try.
      store.put(leaseKey("codex", 0), stale);
    }
    deps.secrets = real;
    expect(state.writes).toEqual([]);
    // The next acquire stores it, then deletes it.
    expect((await acquire(deps)).slot).toBe(0);
    expect(state.writes.map((w) => w.value)).toEqual([authJson("acct-1", "r2")]);
    expect(store.objects.has(left)).toBe(false);
  });

  it("drops a stopped holder's refresh that keeps failing, flags it, and takes the slot", async () => {
    const { deps, store, state, running, audit, problems } = setup();
    await acquire(deps, OTHER_RUN, 2, OTHER_EXEC);
    const left = runKeys(OTHER_RUN).batchCredential(2);
    store.put(left, authJson("acct-1", "r2"));
    running.delete(OTHER_EXEC);
    const real = deps.secrets;
    deps.secrets = {
      ...real,
      write: async () => {
        throw Object.assign(new Error("no answer"), { name: "TimeoutError" });
      },
    };
    for (let tries = 1; tries < MAX_REFRESH_TRIES; tries += 1) {
      await expect(acquire(deps)).rejects.toBeInstanceOf(CredentialBusyError);
      expect(JSON.parse(store.objects.get(leaseKey("codex", 0))!.text).refreshTries).toBe(tries);
    }
    // The last try drops it, and the slot is this batch's.
    const lease = await acquire(deps);
    expect(lease.slot).toBe(0);
    expect(store.objects.has(left)).toBe(false);
    expect(state.writes).toEqual([]);
    // Lost for good: the provider's CredentialProblem, so someone signs in again.
    expect(problems).toEqual([
      { providerId: "codex", value: 1, reason: expect.stringContaining("sign in again") },
    ]);
    expect(audit).toContainEqual({
      event: expect.stringMatching(/^refreshed credential not stored: storing it failed 3 times/),
      fields: { providerId: "codex", runId: OTHER_RUN, index: 2 },
    });
    expect(JSON.parse(store.objects.get(leaseKey("codex", 0))!.text)).toMatchObject({
      runId: RUN,
      index: 0,
    });
    expect(JSON.parse(store.objects.get(leaseKey("codex", 0))!.text)).not.toHaveProperty(
      "refreshTries",
    );
  });

  it("audits a stored refresh apart from a lease that can't be rewritten after it", async () => {
    const { deps, store, running, audit } = setup({ limit: 2 });
    await acquire(deps, OTHER_RUN, 0, OTHER_EXEC);
    await acquire(deps, OTHER_RUN, 1, OTHER_EXEC);
    store.put(runKeys(OTHER_RUN).batchCredential(0), authJson("acct-1", "r2"));
    running.delete(OTHER_EXEC);
    const replace = store.replaceText.bind(store);
    let onSlot0 = 0;
    store.replaceText = async (key, body, etag) => {
      if (key === leaseKey("codex", 0) && ++onSlot0 === 2) throw new Error("S3 down");
      return replace(key, body, etag);
    };
    const lease = await acquire(deps);
    expect(lease.slot).toBe(1);
    const events = audit.map((entry) => entry.event);
    expect(events).toContain("refreshed credential stored on take-over");
    expect(events).toContain(
      "lease not rewritten after its refresh was stored: trying the next slot",
    );
    expect(events).not.toContain(
      "refreshed credential not stored: the slot taken over is given back",
    );
    expect(JSON.parse(store.objects.get(leaseKey("codex", 1))!.text).versionId).toBe("v2");
  });

  it("records the stored version on the slot it ends up with, when the first one is lost after the refresh", async () => {
    const { deps, store, state, running } = setup({ limit: 2 });
    // Both slots are held by a stopped execution's batches; batch 0 left a refreshed auth.json.
    await acquire(deps, OTHER_RUN, 0, OTHER_EXEC);
    await acquire(deps, OTHER_RUN, 1, OTHER_EXEC);
    store.put(runKeys(OTHER_RUN).batchCredential(0), authJson("acct-1", "r2"));
    running.delete(OTHER_EXEC);
    // Slot 0 is taken over and the refresh stored (v2), but rewriting slot 0 with v2 then fails:
    // someone else changed it meanwhile. Slot 1 is taken over instead.
    const replace = store.replaceText.bind(store);
    let onSlot0 = 0;
    store.replaceText = async (key, body, etag) => {
      if (key === leaseKey("codex", 0) && ++onSlot0 === 2) return undefined;
      return replace(key, body, etag);
    };
    const lease = await acquire(deps);
    expect(lease.slot).toBe(1);
    expect(state.version).toBe("v2");
    // Slot 1's lease records v2, the version its task starts with, not v1.
    expect(JSON.parse(store.objects.get(leaseKey("codex", 1))!.text).versionId).toBe("v2");
    // So that task's own refresh is stored at release, not refused as stale.
    store.put(runKeys(RUN).batchCredential(0), authJson("acct-1", "r3"));
    await release(deps, lease);
    expect(state.writes.map((w) => w.value)).toEqual([
      authJson("acct-1", "r2"),
      authJson("acct-1", "r3"),
    ]);
  });
});

describe("releaseLease", () => {
  it("stores the refreshed auth.json while the batch holds its lease, then frees the slot", async () => {
    const { deps, store, state, audit } = setup();
    const lease = await acquire(deps);
    const key = runKeys(RUN).batchCredential(0);
    store.put(key, authJson("acct-1", "r2"));
    await release(deps, lease);
    expect(state.writes).toEqual([{ value: authJson("acct-1", "r2"), token: lease.holder }]);
    expect(store.objects.has(key)).toBe(false);
    expect(store.objects.has(leaseKey("codex", 0))).toBe(false);
    expect(audit.map((a) => a.event)).toContain("refreshed credential stored");
    expect(audit.at(-1)).toMatchObject({
      event: "credential lease given back",
      fields: { held: true, versionId: "v1", storedVersionId: "v2" },
    });
    expect(JSON.stringify(audit)).not.toContain("r2");
  });

  it("flags a refresh dropped because the batch lost its lease, unless it was stored", async () => {
    const { deps, store, problems } = setup();
    const lease = await acquire(deps);
    store.objects.delete(leaseKey("codex", 0));
    const key = runKeys(RUN).batchCredential(0);
    // Already what the secret holds: only tidied up.
    store.put(key, authJson("acct-1", "r1"));
    await release(deps, lease);
    expect(store.objects.has(key)).toBe(false);
    expect(problems.filter((p) => p.value === 1)).toEqual([]);
    store.put(key, authJson("acct-1", "r2"));
    await release(deps, lease);
    expect(store.objects.has(key)).toBe(false);
    expect(problems).toContainEqual({
      providerId: "codex",
      value: 1,
      reason: expect.stringContaining("sign in again"),
    });
  });

  it("keeps the refreshed auth.json, and the slot, when storing it throws, so a retry stores it", async () => {
    const { deps, store, state } = setup();
    const lease = await acquire(deps);
    const key = runKeys(RUN).batchCredential(0);
    store.put(key, authJson("acct-1", "r2"));
    const real = deps.secrets;
    deps.secrets = {
      ...real,
      write: async () => {
        throw Object.assign(new Error("no answer"), { name: "TimeoutError" });
      },
    };
    await expect(release(deps, lease)).rejects.toThrow("no answer");
    expect(store.objects.has(key)).toBe(true);
    expect(store.objects.has(leaseKey("codex", 0))).toBe(true);
    deps.secrets = real;
    await release(deps, lease);
    expect(state.writes.map((w) => w.value)).toEqual([authJson("acct-1", "r2")]);
    expect(store.objects.has(key)).toBe(false);
    expect(store.objects.has(leaseKey("codex", 0))).toBe(false);
  });

  it("never reads a person's refresh on the same batch, which has its own key", async () => {
    const { deps, store, state, problems } = setup();
    const lease = await acquire(deps);
    // A personal attempt whose refresh wasn't stored yet left its auth.json behind.
    const personal = personRefreshKey(RUN, 0, "codex");
    store.put(personal, authJson("acct-9", "theirs"));
    await release(deps, lease);
    expect(state.writes).toEqual([]);
    expect(problems).toEqual([]);
    expect(store.objects.has(personal)).toBe(true);
  });

  it("stores nothing and leaves the slot when the lease was taken over meanwhile", async () => {
    const { deps, store, state, clock } = setup();
    const lease = await acquire(deps);
    clock.now += 61_000;
    const next = await acquire(deps, OTHER_RUN, 0, OTHER_EXEC);
    const key = runKeys(RUN).batchCredential(0);
    store.put(key, authJson("acct-1", "r2"));
    await release(deps, lease);
    expect(state.writes).toEqual([]);
    expect(store.objects.has(key)).toBe(false);
    expect(JSON.parse(store.objects.get(leaseKey("codex", 0))!.text).holder).toBe(next.holder);
  });

  it("doesn't overwrite a secret that changed since the task started", async () => {
    const { deps, store, state, audit } = setup();
    const lease = await acquire(deps);
    state.version = "v9"; // lgtmoose auth codex, meanwhile
    store.put(runKeys(RUN).batchCredential(0), authJson("acct-1", "r2"));
    await release(deps, lease);
    expect(state.writes).toEqual([]);
    expect(audit.map((a) => a.event)).toContain(
      "refreshed credential not stored: the secret changed since the task started",
    );
  });

  it.each([
    ["another account's auth.json", authJson("acct-2", "r2")],
    ["an auth.json without an account ID", authJson(undefined, "r2")],
    ["an auth.json with an empty account ID", authJson("", "r2")],
    ["something that isn't an auth.json", '{"tokens":{}}'],
    ["text that isn't JSON", "sk-not-json"],
  ])("refuses %s and reports a problem", async (_name, text) => {
    const { deps, store, state, problems } = setup();
    const lease = await acquire(deps);
    store.put(runKeys(RUN).batchCredential(0), text);
    await release(deps, lease);
    expect(state.writes).toEqual([]);
    expect(problems).toEqual([expect.objectContaining({ providerId: "codex", value: 1 })]);
    expect(store.objects.has(runKeys(RUN).batchCredential(0))).toBe(false);
  });

  it("stores no refresh while the stored sign-in has no account ID, even one without either", async () => {
    for (const handedBack of [authJson(undefined, "r2"), authJson("acct-1", "r2")]) {
      const { deps, store, state, problems } = setup();
      state.value = authJson(undefined, "r1");
      const lease = await acquire(deps);
      store.put(runKeys(RUN).batchCredential(0), handedBack);
      await release(deps, lease);
      expect(state.writes).toEqual([]);
      expect(problems).toEqual([
        expect.objectContaining({ value: 1, reason: expect.stringContaining("no account ID") }),
      ]);
    }
  });

  it("reports a run refused for auth", async () => {
    const { deps, problems } = setup({ auth: "api-key", limit: 4 });
    const lease = await acquire(deps);
    await release(deps, lease, RUN, 0, JSON.stringify({ error: "auth: the key was refused" }));
    expect(problems).toEqual([
      { providerId: "codex", value: 1, reason: "a review run was refused for auth" },
    ]);
    const other = await acquire(deps);
    await release(deps, other, RUN, 0, JSON.stringify({ error: "rate_limit: slow down" }));
    expect(problems).toHaveLength(1);
  });

  it("never reads or writes the secret for credentials that don't refresh", async () => {
    const { deps, store, state } = setup({ auth: "api-key", limit: 4 });
    const lease = await acquire(deps);
    store.put(runKeys(RUN).batchCredential(0), authJson("acct-1", "r2"));
    deps.secrets.read = () => Promise.reject(new Error("read"));
    await release(deps, lease);
    expect(state.writes).toEqual([]);
  });
});

describe("checkCredentials", () => {
  it("reports each credential, flagging missing, deleting and year-old Claude tokens", async () => {
    const now = Date.UTC(2026, 10, 14);
    const problems: { providerId: string; value: 0 | 1; reason?: string | undefined }[] = [];
    const states: Record<string, Awaited<ReturnType<CredentialSecrets["describe"]>>> = {
      ok: { exists: true, deleting: false, currentVersion: "v", currentSince: new Date(now) },
      gone: { exists: false, deleting: false, currentVersion: undefined, currentSince: undefined },
      deleting: { exists: true, deleting: true, currentVersion: "v", currentSince: new Date(now) },
      old: {
        exists: true,
        deleting: false,
        currentVersion: "v",
        currentSince: new Date(now - OAUTH_TOKEN_WARN_AFTER_MS),
      },
    };
    const result = await checkCredentials({
      secrets: {
        describe: async (id) => states[id]!,
        read: () => Promise.reject(new Error("never read")),
        write: () => Promise.reject(new Error("never written")),
      },
      credentials: {
        a: { secretId: "ok", auth: "oauth-token", limit: 2 },
        b: { secretId: "gone", auth: "api-key", limit: 16 },
        c: { secretId: "deleting", auth: "api-key", limit: 16 },
        d: { secretId: "old", auth: "oauth-token", limit: 2 },
      },
      now: () => now,
      problem: (providerId, value, reason) => problems.push({ providerId, value, reason }),
    });
    expect(result.a).toBeUndefined();
    expect(result.b).toContain("doesn't exist");
    expect(result.c).toContain("scheduled for deletion");
    expect(result.d).toContain("expires soon");
    expect(problems.map((p) => [p.providerId, p.value])).toEqual([
      ["a", 0],
      ["b", 1],
      ["c", 1],
      ["d", 1],
    ]);
  });
});
