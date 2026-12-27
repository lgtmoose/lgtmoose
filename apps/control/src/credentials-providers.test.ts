import { DEFAULT_COOLDOWN_MS, PERSON_TOKEN_TOMBSTONE, SECRET_NAMES } from "@lgtmoose/config";
import {
  handoffKey,
  personRefreshKey,
  openHandoff,
  parseAttempt,
  parseHandoffPayload,
  runKeys,
} from "@lgtmoose/pipeline";
import { describe, expect, it, vi } from "vitest";
import {
  CredentialBusyError,
  MAX_REFRESH_TRIES,
  METHOD_CHANGE_GRACE_MS,
  acquirePersonLease,
  followsAttempt,
  personCooldownObject,
  PERSON_UNSETTLED_HOLD_MS,
  personLeaseKey,
  personWaitedOutKey,
  PERSON_RELEASE_LIMITED,
  releasePersonLease,
  sealWithFreshKey,
  skipPerson,
  takeSlot,
  type BrokerDeps,
  type CredentialSecrets,
} from "./credentials.js";

/** A person's credentials for several personal providers (NIC-1230). */

const RUN = "0f0e8c2a-4b1d-4c3e-9a7f-1234567890ab";
const EXEC = "arn:aws:states:us-east-1:1:execution:review:a";
const USER = 583231;
const REVIEWED = JSON.stringify({ version: 1, index: 0, findings: [], transcriptKeys: [] });
const LIMITED = JSON.stringify({
  version: 1,
  index: 0,
  error: "plan_limit: usage limit reached",
  transcriptKeys: [],
});
const AUTH_JSON = (access: string, account = "acct-1") =>
  JSON.stringify({ tokens: { access_token: access, refresh_token: "r", account_id: account } });

function setup(
  secrets: Record<
    string,
    {
      value: string;
      auth?: string;
      version?: string;
      deleting?: boolean;
      changedAt?: Date;
      personStoredAt?: Date;
    }
  >,
) {
  const objects = new Map<string, { text: string; etag: string }>();
  let n = 0;
  const tag = () => `"${++n}"`;
  const written: { secretId: string; value: string }[] = [];
  const problems: { userId: number; providerId: string; reason: string }[] = [];
  const store = {
    createText: async (key: string, body: string) => {
      if (objects.has(key)) return undefined;
      const etag = tag();
      objects.set(key, { text: body, etag });
      return etag;
    },
    replaceText: async (key: string, body: string, etag: string) => {
      if (objects.get(key)?.etag !== etag) return undefined;
      const next = tag();
      objects.set(key, { text: body, etag: next });
      return next;
    },
    getTagged: async (key: string) => objects.get(key),
    deleteIfMatch: async (key: string, etag: string) => {
      if (objects.get(key)?.etag === etag) objects.delete(key);
    },
    putText: async (key: string, body: string) => {
      objects.set(key, { text: body, etag: tag() });
    },
    delete: async (key: string) => {
      objects.delete(key);
    },
  };
  const credentialSecrets: CredentialSecrets = {
    async describe(secretId) {
      const secret = secrets[secretId];
      return secret === undefined
        ? { exists: false, deleting: false, currentVersion: undefined, currentSince: undefined }
        : {
            exists: true,
            deleting: secret.deleting === true,
            currentVersion: secret.version ?? "v1",
            currentSince: new Date(1000),
            ...(secret.auth === undefined ? {} : { auth: secret.auth }),
            ...(secret.changedAt === undefined ? {} : { changedAt: secret.changedAt }),
            personStoredAt: secret.personStoredAt,
          };
    },
    async read(secretId) {
      return secrets[secretId]!.value;
    },
    async write(secretId, value) {
      written.push({ secretId, value });
      secrets[secretId] = { ...secrets[secretId]!, value, version: "v2" };
      return "v2";
    },
  };
  const keys: { key: string; providerId: string }[] = [];
  const deps: BrokerDeps = {
    store,
    secrets: credentialSecrets,
    executionRunning: async () => true,
    credentials: {},
    leaseTtlMs: 60_000,
    now: () => 2_000_000,
    newToken: () => `holder-${String(++n).padStart(16, "0")}`,
    random: () => 0,
    audit: () => undefined,
    problem: () => undefined,
    personal: {
      providers: {
        "claude-personal": { harness: "claude-code", authMethods: ["oauth-token"] },
        codex: { harness: "codex", authMethods: ["chatgpt-login", "api-key"], concurrency: 3 },
        grok: { harness: "grok-build", authMethods: ["api-key"] },
      },
      problem: (userId, providerId, reason) => problems.push({ userId, providerId, reason }),
      seal: async (payload, batch) => {
        const sealed = await sealWithFreshKey(payload, batch);
        keys.push({ key: sealed.key, providerId: batch.providerId });
        return sealed;
      },
    },
  };
  const opened = (index: number) =>
    parseHandoffPayload(
      openHandoff(
        objects.get(handoffKey(RUN, index, keys.at(-1)!.providerId))!.text,
        keys.at(-1)!.key,
        {
          runId: RUN,
          index,
          providerId: keys.at(-1)!.providerId,
        },
      ),
    );
  return { deps, objects, written, problems, opened };
}

const acquire = (deps: BrokerDeps, providerId: string, index = 0, position = 0) =>
  acquirePersonLease(deps, {
    action: "acquire-person",
    userId: USER,
    providerId,
    position,
    runId: RUN,
    index,
    executionArn: EXEC,
  });

describe("a person's credential per personal provider", () => {
  it("ends a ChatGPT sign-in's cooldown when the person signs in again, not at its own refresh (NIC-2564)", async () => {
    const name = SECRET_NAMES.personProvider(USER, "codex");
    const secrets: Parameters<typeof setup>[0] = {
      [name]: {
        value: AUTH_JSON("SECRET-A"),
        auth: "chatgpt-login",
        personStoredAt: new Date(1000),
      },
    };
    const s = setup(secrets);
    const first = await acquire(s.deps, "codex");
    if ("none" in first) throw new Error(first.none);
    await releasePersonLease(
      s.deps,
      {
        action: "release-person",
        userId: USER,
        providerId: "codex",
        runId: RUN,
        index: 0,
        lease: { slot: first.slot, holder: first.holder },
      },
      LIMITED,
    );
    // A refresh the broker stored: a new version of the same account.
    secrets[name] = { ...secrets[name]!, value: AUTH_JSON("SECRET-B"), version: "v2" };
    expect(await acquire(s.deps, "codex", 1)).toMatchObject({ limited: true });
    secrets[name] = { ...secrets[name], personStoredAt: new Date(2_000_001) };
    expect(await acquire(s.deps, "codex", 1)).toMatchObject({ slot: expect.any(Number) });
  });

  it("hands over each provider's own secret, with its auth method", async () => {
    const s = setup({
      [SECRET_NAMES.personProvider(USER, "grok")]: { value: "key_SECRET", auth: "api-key" },
    });
    expect(await acquire(s.deps, "grok")).toMatchObject({ slot: expect.any(Number) });
    expect(s.opened(0)).toEqual({ auth: "api-key", value: "key_SECRET" });
    expect(s.objects.has(personLeaseKey(USER, 0, "grok"))).toBe(true);
    // Nothing stored for codex: none, and not limited.
    expect(await acquire(s.deps, "codex", 1)).toEqual({
      none: "none stored",
      limited: false,
      stored: false,
    });
  });

  it("reads the personal Claude provider's old secret until it's migrated", async () => {
    const s = setup({ [SECRET_NAMES.person(USER)]: { value: "sk-ant-oat01-SECRET-abcdefgh" } });
    expect(await acquire(s.deps, "claude-personal")).toMatchObject({ slot: 0 });
    expect(s.opened(0)).toEqual({ auth: "oauth-token", value: "sk-ant-oat01-SECRET-abcdefgh" });
    // Another provider never reads it.
    expect(await acquire(s.deps, "grok", 1)).toEqual({
      none: "none stored",
      limited: false,
      stored: false,
    });
  });

  it("never goes back to the old Claude token once the provider's own secret was removed", async () => {
    const s = setup({
      [SECRET_NAMES.person(USER)]: { value: "sk-ant-oat01-OLD-abcdefgh" },
      [SECRET_NAMES.personProvider(USER, "claude-personal")]: { value: "x", deleting: true },
    });
    expect(await acquire(s.deps, "claude-personal")).toMatchObject({ stored: false });
    expect(s.written).toEqual([]);
    expect([...s.objects.keys()].some((key) => key.startsWith("credentials/handoffs/"))).toBe(
      false,
    );
  });

  it("skips a value that doesn't match its method without flagging it, while a change is recent", async () => {
    const name = SECRET_NAMES.personProvider(USER, "codex");
    // Stored as an API key, but the value is still the sign-in: the method's tag is written
    // first, then the value.
    const changing = setup({
      [name]: {
        value: AUTH_JSON("SECRET-A"),
        auth: "api-key",
        changedAt: new Date(2_000_000 - 60_000),
      },
    });
    expect(await acquire(changing.deps, "codex")).toMatchObject({ stored: true });
    expect(changing.problems).toEqual([]);
    expect(
      [...changing.objects.keys()].some((key) => key.startsWith("credentials/handoffs/")),
    ).toBe(false);
    // Long after a change, it's flagged.
    const settled = setup({
      [name]: {
        value: AUTH_JSON("SECRET-A"),
        auth: "api-key",
        changedAt: new Date(2_000_000 - METHOD_CHANGE_GRACE_MS),
      },
    });
    await acquire(settled.deps, "codex");
    expect(settled.problems).toMatchObject([{ userId: USER, providerId: "codex" }]);
  });

  it("judges the grace again from a fresh description before flagging a mismatch", async () => {
    const name = SECRET_NAMES.personProvider(USER, "codex");
    // A ChatGPT sign-in stored long ago; a store of an API key starts after it's described, so
    // the value read is the new key under the old method's tag.
    const secrets = {
      [name]: {
        value: "sk-new-key",
        auth: "chatgpt-login",
        changedAt: new Date(2_000_000 - 10 * METHOD_CHANGE_GRACE_MS),
      },
    };
    const s = setup(secrets);
    const describe = s.deps.secrets.describe.bind(s.deps.secrets);
    let described = 0;
    s.deps.secrets = {
      ...s.deps.secrets,
      describe: async (secretId) => {
        const state = await describe(secretId);
        if (secretId === name && ++described === 1)
          secrets[name] = { ...secrets[name]!, changedAt: new Date(2_000_000 - 1_000) };
        return state;
      },
    };
    expect(await acquire(s.deps, "codex")).toMatchObject({
      none: "not a chatgpt-login credential, but changed just now",
      stored: true,
    });
    expect(described).toBe(2);
    expect(s.problems).toEqual([]);
  });

  it("refuses an auth method the provider doesn't take, and flags it for that provider", async () => {
    const s = setup({
      [SECRET_NAMES.personProvider(USER, "grok")]: { value: "x", auth: "service-account" },
    });
    expect(await acquire(s.deps, "grok")).toEqual({
      none: "its auth method isn't one the provider takes",
      limited: false,
      stored: true,
    });
    expect(s.problems).toMatchObject([{ userId: USER, providerId: "grok" }]);
  });

  it("runs a ChatGPT sign-in one task at a time, and stores its refresh in the person's own secret", async () => {
    const name = SECRET_NAMES.personProvider(USER, "codex");
    const s = setup({ [name]: { value: AUTH_JSON("SECRET-A"), auth: "chatgpt-login" } });
    const lease = await acquire(s.deps, "codex", 0, 1);
    if ("none" in lease) throw new Error("no lease");
    await expect(acquire(s.deps, "codex", 1, 1)).rejects.toBeInstanceOf(CredentialBusyError);
    // The task refreshed its sign-in.
    s.objects.set(personRefreshKey(RUN, 0, "codex"), {
      text: AUTH_JSON("SECRET-B"),
      etag: '"r"',
    });
    const released = await releasePersonLease(
      s.deps,
      {
        action: "release-person",
        userId: USER,
        providerId: "codex",
        position: 1,
        runId: RUN,
        index: 0,
        lease: { slot: lease.slot, holder: lease.holder },
      },
      REVIEWED,
    );
    expect(released.fallback).toBe(false);
    expect(s.written).toEqual([{ secretId: name, value: AUTH_JSON("SECRET-B") }]);
    // Recorded at its own position, with its provider.
    const attempt = parseAttempt(s.objects.get(runKeys(RUN).batchAttempt(0, 1))?.text);
    expect(attempt).toMatchObject({
      position: 1,
      credential: { kind: "person", userId: USER, providerId: "codex" },
      outcome: "reviewed",
    });
  });

  it("counts every lease held up to the reach against the limit, in any slot", async () => {
    const s = setup({});
    const keyOf = (slot: number) => `slots/${slot}`;
    const held = (holder: string) =>
      JSON.stringify({
        holder,
        runId: RUN,
        index: 9,
        executionArn: EXEC,
        versionId: "v1",
        takenAt: 0,
        expiresAt: 3_000_000,
      });
    const lease = {
      holder: "holder-new-00000000",
      runId: RUN,
      index: 0,
      executionArn: EXEC,
      versionId: "v1",
      takenAt: 2_000_000,
      expiresAt: 2_060_000,
    };
    // Two of three slots held, one of them within the limit of two: no third.
    s.objects.set(keyOf(0), { text: held("holder-a-0000000000"), etag: '"a"' });
    s.objects.set(keyOf(2), { text: held("holder-b-0000000000"), etag: '"b"' });
    expect(await takeSlot(s.deps, keyOf, 2, lease, undefined, 3)).toBeUndefined();
    expect(s.objects.has(keyOf(1))).toBe(false);
    // One held: a slot within the limit.
    s.objects.delete(keyOf(0));
    expect(await takeSlot(s.deps, keyOf, 2, lease, undefined, 3)).toMatchObject({ slot: 0 });
  });

  it("counts leases taken under an API key against a ChatGPT sign-in's one slot", async () => {
    const name = SECRET_NAMES.personProvider(USER, "codex");
    const secrets = { [name]: { value: "sk-key", auth: "api-key" } };
    const s = setup(secrets);
    for (const index of [0, 1, 2]) await acquire(s.deps, "codex", index);
    expect(s.objects.has(personLeaseKey(USER, 2, "codex"))).toBe(true);
    // The first is done; the person signs in with ChatGPT while the others still run.
    s.objects.delete(personLeaseKey(USER, 0, "codex"));
    secrets[name] = { value: AUTH_JSON("SECRET-A"), auth: "chatgpt-login" };
    await expect(acquire(s.deps, "codex", 3)).rejects.toBeInstanceOf(CredentialBusyError);
    s.objects.delete(personLeaseKey(USER, 1, "codex"));
    await expect(acquire(s.deps, "codex", 3)).rejects.toBeInstanceOf(CredentialBusyError);
    // Free once the last API-key batch is done.
    s.objects.delete(personLeaseKey(USER, 2, "codex"));
    expect(await acquire(s.deps, "codex", 3)).toMatchObject({ slot: 0 });
  });

  it("records the version it read and handed over, not the one described before the slot", async () => {
    const name = SECRET_NAMES.personProvider(USER, "codex");
    const s = setup({ [name]: { value: AUTH_JSON("SECRET-A"), auth: "chatgpt-login" } });
    // Stored again between the description (v1) and the read.
    s.deps.secrets = {
      ...s.deps.secrets,
      readCurrent: async () => ({ value: AUTH_JSON("SECRET-NEW"), versionId: "v2" }),
    };
    const lease = await acquire(s.deps, "codex");
    expect(lease).toMatchObject({ versionId: "v2" });
    if ("none" in lease) throw new Error("no lease");
    expect(
      JSON.parse(s.objects.get(personLeaseKey(USER, lease.slot, "codex"))!.text),
    ).toMatchObject({ holder: lease.holder, versionId: "v2" });
    expect(s.opened(0)).toMatchObject({ value: AUTH_JSON("SECRET-NEW") });
    // A lease that can't record it is given back.
    const t = setup({ [name]: { value: AUTH_JSON("SECRET-A"), auth: "chatgpt-login" } });
    t.deps.secrets = {
      ...t.deps.secrets,
      readCurrent: async () => ({ value: AUTH_JSON("SECRET-NEW"), versionId: "v2" }),
    };
    const replace = t.deps.store.replaceText.bind(t.deps.store);
    t.deps.store.replaceText = async (key, body, etag) => {
      if (body.includes('"versionId":"v2"'))
        throw Object.assign(new Error("x"), { name: "SlowDown" });
      return replace(key, body, etag);
    };
    expect(await acquire(t.deps, "codex")).toMatchObject({
      none: "its lease couldn't record the version read",
    });
    expect([...t.objects.keys()].some((key) => key.includes("person-leases/"))).toBe(false);
  });

  it("gives a slot back by what it reads when recording the version read throws", async () => {
    const name = SECRET_NAMES.personProvider(USER, "codex");
    const versioned = (t: ReturnType<typeof setup>) => {
      t.deps.secrets = {
        ...t.deps.secrets,
        readCurrent: async () => ({ value: AUTH_JSON("SECRET-NEW"), versionId: "v2" }),
      };
      const replace = t.deps.store.replaceText.bind(t.deps.store);
      // The rewrite lands, but its answer is lost.
      t.deps.store.replaceText = async (key, body, etag) => {
        const done = await replace(key, body, etag);
        if (body.includes('"versionId":"v2"'))
          throw Object.assign(new Error("x"), { name: "TimeoutError" });
        return done;
      };
    };
    const leases = (t: ReturnType<typeof setup>) =>
      [...t.objects.entries()].filter(([key]) => key.startsWith("credentials/person-leases/"));
    // Read back as ours: deleted with what was read.
    const landed = setup({ [name]: { value: AUTH_JSON("SECRET-A"), auth: "chatgpt-login" } });
    versioned(landed);
    expect(await acquire(landed.deps, "codex")).toMatchObject({
      none: "its lease couldn't record the version read",
    });
    expect(leases(landed)).toEqual([]);
    // Not read back: left alone (another acquire of this batch may hold it), held until it runs
    // out.
    const unread = setup({ [name]: { value: AUTH_JSON("SECRET-A"), auth: "chatgpt-login" } });
    versioned(unread);
    const read = unread.deps.store.getTagged.bind(unread.deps.store);
    let failReads = false;
    unread.deps.store.getTagged = async (key) => {
      if (failReads && key.startsWith("credentials/person-leases/"))
        throw Object.assign(new Error("x"), { name: "TimeoutError" });
      return read(key);
    };
    const replace = unread.deps.store.replaceText;
    unread.deps.store.replaceText = async (key, body, etag) => {
      if (body.includes('"versionId":"v2"')) failReads = true;
      return replace(key, body, etag);
    };
    expect(await acquire(unread.deps, "codex")).toMatchObject({
      none: "its lease couldn't record the version read",
    });
    failReads = false;
    expect(leases(unread).map(([, object]) => JSON.parse(object.text).expiresAt)).toEqual([
      2_060_000,
    ]);
    // Read back on a second try: deleted with what was read.
    const second = setup({ [name]: { value: AUTH_JSON("SECRET-A"), auth: "chatgpt-login" } });
    versioned(second);
    const readSecond = second.deps.store.getTagged.bind(second.deps.store);
    let failOnce = false;
    second.deps.store.getTagged = async (key) => {
      if (failOnce && key.startsWith("credentials/person-leases/")) {
        failOnce = false;
        throw Object.assign(new Error("x"), { name: "TimeoutError" });
      }
      return readSecond(key);
    };
    const replaceSecond = second.deps.store.replaceText;
    second.deps.store.replaceText = async (key, body, etag) => {
      if (body.includes('"versionId":"v2"')) failOnce = true;
      return replaceSecond(key, body, etag);
    };
    // A short jittered wait before reading again, well inside the broker's 30s.
    second.deps.random = () => 0.5;
    const timer = vi.spyOn(globalThis, "setTimeout");
    let waits: unknown[] = [];
    try {
      expect(await acquire(second.deps, "codex")).toMatchObject({
        none: "its lease couldn't record the version read",
      });
      waits = timer.mock.calls.map((call) => call[1]);
    } finally {
      timer.mockRestore();
    }
    expect(waits).toContain(200);
    expect(leases(second)).toEqual([]);
  });

  it("reports a tombstone read after the slot as before, without recording its version", async () => {
    const name = SECRET_NAMES.personProvider(USER, "codex");
    const s = setup({ [name]: { value: AUTH_JSON("SECRET-A"), auth: "chatgpt-login" } });
    s.deps.secrets = {
      ...s.deps.secrets,
      readCurrent: async () => ({ value: PERSON_TOKEN_TOMBSTONE, versionId: "v2" }),
    };
    const writes: string[] = [];
    const replace = s.deps.store.replaceText.bind(s.deps.store);
    s.deps.store.replaceText = async (key, body, etag) => {
      writes.push(body);
      return replace(key, body, etag);
    };
    expect(await acquire(s.deps, "codex")).toMatchObject({ none: "none stored (removed)" });
    expect(writes).toEqual([]);
  });

  it("keeps a stopped holder's ChatGPT refresh and gives the slot back when storing it throws", async () => {
    const name = SECRET_NAMES.personProvider(USER, "codex");
    const s = setup({ [name]: { value: AUTH_JSON("SECRET-A"), auth: "chatgpt-login" } });
    const first = await acquire(s.deps, "codex");
    if ("none" in first) throw new Error("no lease");
    const slot = personLeaseKey(USER, first.slot, "codex");
    const stale = s.objects.get(slot)?.text;
    // That attempt refreshed its sign-in and stopped; the batch's next attempt takes over.
    const left = personRefreshKey(RUN, 0, "codex");
    s.objects.set(left, { text: AUTH_JSON("SECRET-B"), etag: '"r"' });
    const real = s.deps.secrets;
    s.deps.secrets = {
      ...real,
      write: async () => {
        throw Object.assign(new Error("no answer"), { name: "TimeoutError" });
      },
    };
    await expect(acquire(s.deps, "codex")).rejects.toBeInstanceOf(CredentialBusyError);
    // The stopped holder's lease, with the try counted.
    expect(JSON.parse(s.objects.get(slot)!.text)).toEqual({
      ...JSON.parse(stale!),
      refreshTries: 1,
    });
    expect(s.objects.has(left)).toBe(true);
    // The tries run out: the refresh is dropped and the slot taken, for this person too.
    for (let tries = 2; tries < MAX_REFRESH_TRIES; tries += 1) {
      await expect(acquire(s.deps, "codex")).rejects.toBeInstanceOf(CredentialBusyError);
    }
    const dropped = await acquire(s.deps, "codex");
    if ("none" in dropped) throw new Error("no lease");
    expect(s.objects.has(left)).toBe(false);
    expect(s.written).toEqual([]);
    // Lost for good: flagged for this person, so they know to sign in again.
    expect(s.problems).toEqual([
      { userId: USER, providerId: "codex", reason: expect.stringContaining("sign in again") },
    ]);
    s.problems.length = 0;
    // Set up again for a refresh that stores.
    s.objects.set(slot, { text: stale!, etag: '"s"' });
    s.objects.set(left, { text: AUTH_JSON("SECRET-B"), etag: '"r"' });
    s.deps.secrets = real;
    const next = await acquire(s.deps, "codex");
    if ("none" in next) throw new Error("no lease");
    expect(s.written).toEqual([{ secretId: name, value: AUTH_JSON("SECRET-B") }]);
    expect(s.objects.has(left)).toBe(false);
    expect(JSON.parse(s.objects.get(slot)!.text)).toMatchObject({
      holder: next.holder,
      versionId: "v2",
    });
  });

  it("gives a slot back on a second try, and drops and flags the refresh when that fails too", async () => {
    const name = SECRET_NAMES.personProvider(USER, "codex");
    const s = setup({ [name]: { value: AUTH_JSON("SECRET-A"), auth: "chatgpt-login" } });
    const first = await acquire(s.deps, "codex");
    if ("none" in first) throw new Error("no lease");
    const slot = personLeaseKey(USER, first.slot, "codex");
    const stale = s.objects.get(slot)!.text;
    const left = personRefreshKey(RUN, 0, "codex");
    s.objects.set(left, { text: AUTH_JSON("SECRET-B"), etag: '"r"' });
    s.deps.secrets = {
      ...s.deps.secrets,
      write: async () => {
        throw Object.assign(new Error("no answer"), { name: "TimeoutError" });
      },
    };
    const replace = s.deps.store.replaceText.bind(s.deps.store);
    let failures = 1;
    s.deps.store.replaceText = async (key, body, etag) => {
      // Only the give-back, which carries the tries.
      if (key === slot && body.includes("refreshTries") && failures > 0) {
        failures -= 1;
        throw Object.assign(new Error("throttled"), { name: "SlowDown" });
      }
      return replace(key, body, etag);
    };
    // One failed rewrite: tried again, and the slot goes back with the refresh's run and batch.
    await expect(acquire(s.deps, "codex")).rejects.toBeInstanceOf(CredentialBusyError);
    expect(JSON.parse(s.objects.get(slot)!.text)).toEqual({
      ...JSON.parse(stale),
      refreshTries: 1,
    });
    expect(s.objects.has(left)).toBe(true);
    expect(s.problems).toEqual([]);
    // Both fail: the refresh is dropped and flagged, and the slot taken, never just deleted.
    failures = 2;
    const taken = await acquire(s.deps, "codex");
    if ("none" in taken) throw new Error("no lease");
    expect(s.objects.has(left)).toBe(false);
    expect(s.problems).toEqual([
      { userId: USER, providerId: "codex", reason: expect.stringContaining("sign in again") },
    ]);
  });

  it("doesn't take a slot whose give-back timed out but landed, and keeps the refresh", async () => {
    const name = SECRET_NAMES.personProvider(USER, "codex");
    const s = setup({ [name]: { value: AUTH_JSON("SECRET-A"), auth: "chatgpt-login" } });
    const first = await acquire(s.deps, "codex");
    if ("none" in first) throw new Error("no lease");
    const slot = personLeaseKey(USER, first.slot, "codex");
    const stale = s.objects.get(slot)!.text;
    const left = personRefreshKey(RUN, 0, "codex");
    s.objects.set(left, { text: AUTH_JSON("SECRET-B"), etag: '"r"' });
    s.deps.executionRunning = async () => false;
    s.deps.secrets = {
      ...s.deps.secrets,
      write: async () => {
        throw Object.assign(new Error("no answer"), { name: "TimeoutError" });
      },
    };
    const replace = s.deps.store.replaceText.bind(s.deps.store);
    s.deps.store.replaceText = async (key, body, etag) => {
      // Each give-back is written, but its answer is lost.
      if (key === slot && body.includes("refreshTries")) {
        await replace(key, body, etag);
        throw Object.assign(new Error("no answer"), { name: "TimeoutError" });
      }
      return replace(key, body, etag);
    };
    await expect(acquire(s.deps, "codex", 1)).rejects.toBeInstanceOf(CredentialBusyError);
    expect(JSON.parse(s.objects.get(slot)!.text)).toEqual({
      ...JSON.parse(stale),
      refreshTries: 1,
    });
    expect(s.objects.has(left)).toBe(true);
    expect(s.problems).toEqual([]);
  });

  it("never takes a slot it can't read back after a failed give-back, but flags the refresh", async () => {
    const name = SECRET_NAMES.personProvider(USER, "codex");
    const s = setup({ [name]: { value: AUTH_JSON("SECRET-A"), auth: "chatgpt-login" } });
    const first = await acquire(s.deps, "codex");
    if ("none" in first) throw new Error("no lease");
    const slot = personLeaseKey(USER, first.slot, "codex");
    const left = personRefreshKey(RUN, 0, "codex");
    s.objects.set(left, { text: AUTH_JSON("SECRET-B"), etag: '"r"' });
    s.deps.executionRunning = async () => false;
    s.deps.secrets = {
      ...s.deps.secrets,
      write: async () => {
        throw Object.assign(new Error("no answer"), { name: "TimeoutError" });
      },
    };
    const replace = s.deps.store.replaceText.bind(s.deps.store);
    let tookOver = false;
    s.deps.store.replaceText = async (key, body, etag) => {
      if (key === slot && body.includes("refreshTries")) {
        tookOver = true;
        throw Object.assign(new Error("no answer"), { name: "TimeoutError" });
      }
      return replace(key, body, etag);
    };
    const read = s.deps.store.getTagged.bind(s.deps.store);
    s.deps.store.getTagged = async (key) => {
      if (key === slot && tookOver)
        throw Object.assign(new Error("no answer"), { name: "TimeoutError" });
      return read(key);
    };
    // The slot may hold the stopped holder's lease again: not taken, so no two tasks share the
    // sign-in. The refresh is kept, and flagged, since nobody may be left to store it.
    await expect(acquire(s.deps, "codex", 1)).rejects.toBeInstanceOf(CredentialBusyError);
    expect(s.objects.has(left)).toBe(true);
    expect(s.problems).toEqual([
      { userId: USER, providerId: "codex", reason: expect.stringContaining("sign in again") },
    ]);
  });

  it("returns the stored version when the refresh object can't be deleted afterwards", async () => {
    const name = SECRET_NAMES.personProvider(USER, "codex");
    const s = setup({ [name]: { value: AUTH_JSON("SECRET-A"), auth: "chatgpt-login" } });
    const audits: string[] = [];
    s.deps.audit = (event) => audits.push(event);
    const lease = await acquire(s.deps, "codex");
    if ("none" in lease) throw new Error("no lease");
    const left = personRefreshKey(RUN, 0, "codex");
    s.objects.set(left, { text: AUTH_JSON("SECRET-B"), etag: '"r"' });
    const remove = s.deps.store.deleteIfMatch.bind(s.deps.store);
    s.deps.store.deleteIfMatch = async (key, etag) => {
      if (key === left) throw Object.assign(new Error("throttled"), { name: "SlowDown" });
      return remove(key, etag);
    };
    const released = await releasePersonLease(
      s.deps,
      {
        action: "release-person",
        userId: USER,
        providerId: "codex",
        runId: RUN,
        index: 0,
        lease: { slot: lease.slot, holder: lease.holder },
      },
      REVIEWED,
    );
    expect(released.fallback).toBe(false);
    expect(s.written).toEqual([{ secretId: name, value: AUTH_JSON("SECRET-B") }]);
    expect(audits).toContain("stored refresh object not deleted");
    expect(audits).toContain("refreshed credential stored");
    expect(s.problems).toEqual([]);
  });

  it("fails a release that falls back when its refresh can't be stored, keeping both, so a retry stores it", async () => {
    const name = SECRET_NAMES.personProvider(USER, "codex");
    const s = setup({ [name]: { value: AUTH_JSON("SECRET-A"), auth: "chatgpt-login" } });
    const lease = await acquire(s.deps, "codex");
    if ("none" in lease) throw new Error("no lease");
    const left = personRefreshKey(RUN, 0, "codex");
    s.objects.set(left, { text: AUTH_JSON("SECRET-B"), etag: '"r"' });
    const event = {
      action: "release-person" as const,
      userId: USER,
      providerId: "codex",
      runId: RUN,
      index: 0,
      lease: { slot: lease.slot, holder: lease.holder },
    };
    const real = s.deps.secrets;
    s.deps.secrets = {
      ...real,
      write: async () => {
        throw Object.assign(new Error("no answer"), { name: "TimeoutError" });
      },
    };
    await expect(releasePersonLease(s.deps, event, LIMITED)).rejects.toThrow("no answer");
    // Flagged for this person at once, in case it's lost.
    expect(s.problems).toEqual([
      { userId: USER, providerId: "codex", reason: expect.stringContaining("sign in again") },
    ]);
    expect(s.objects.has(left)).toBe(true);
    expect(s.objects.has(personLeaseKey(USER, lease.slot, "codex"))).toBe(true);
    s.deps.secrets = real;
    expect((await releasePersonLease(s.deps, event, LIMITED)).fallback).toBe(true);
    expect(s.written).toEqual([{ secretId: name, value: AUTH_JSON("SECRET-B") }]);
    expect(s.objects.has(left)).toBe(false);
    expect(s.objects.has(personLeaseKey(USER, lease.slot, "codex"))).toBe(false);
  });

  it("marks a falling-back batch's lease expired when its refresh can't be stored, so it's taken over if every retry fails", async () => {
    const name = SECRET_NAMES.personProvider(USER, "codex");
    const s = setup({ [name]: { value: AUTH_JSON("SECRET-A"), auth: "chatgpt-login" } });
    const lease = await acquire(s.deps, "codex");
    if ("none" in lease) throw new Error("no lease");
    const left = personRefreshKey(RUN, 0, "codex");
    s.objects.set(left, { text: AUTH_JSON("SECRET-B"), etag: '"r"' });
    const real = s.deps.secrets;
    s.deps.secrets = {
      ...real,
      write: async () => {
        throw Object.assign(new Error("no answer"), { name: "TimeoutError" });
      },
    };
    const event = {
      action: "release-person" as const,
      userId: USER,
      providerId: "codex",
      runId: RUN,
      index: 0,
      lease: { slot: lease.slot, holder: lease.holder },
    };
    // Every release retry fails.
    for (let i = 0; i < 3; i += 1)
      await expect(releasePersonLease(s.deps, event, LIMITED)).rejects.toThrow("no answer");
    s.deps.secrets = real;
    const kept = s.objects.get(personLeaseKey(USER, lease.slot, "codex"));
    expect(JSON.parse(kept!.text)).toMatchObject({ holder: lease.holder, expiresAt: 2_000_000 });
    // Once the limit's cooldown is over, the next batch doesn't wait out the lease: it takes it
    // over at once and stores the refresh.
    s.objects.delete(personCooldownObject(USER, "codex"));
    expect(await acquire(s.deps, "codex", 1)).toMatchObject({ slot: lease.slot });
    expect(s.written).toEqual([{ secretId: name, value: AUTH_JSON("SECRET-B") }]);
    expect(s.objects.has(left)).toBe(false);
  });

  it("leaves a handed-over refresh to the take-over when the release's retry runs during it", async () => {
    const name = SECRET_NAMES.personProvider(USER, "codex");
    const s = setup({ [name]: { value: AUTH_JSON("SECRET-A"), auth: "chatgpt-login" } });
    const lease = await acquire(s.deps, "codex");
    if ("none" in lease) throw new Error("no lease");
    const left = personRefreshKey(RUN, 0, "codex");
    s.objects.set(left, { text: AUTH_JSON("SECRET-B"), etag: '"r"' });
    const real = s.deps.secrets;
    s.deps.secrets = {
      ...real,
      write: async () => {
        throw Object.assign(new Error("no answer"), { name: "TimeoutError" });
      },
    };
    const event = {
      action: "release-person" as const,
      userId: USER,
      providerId: "codex",
      runId: RUN,
      index: 0,
      lease: { slot: lease.slot, holder: lease.holder },
    };
    await expect(releasePersonLease(s.deps, event, LIMITED)).rejects.toThrow("no answer");
    s.objects.delete(personCooldownObject(USER, "codex"));
    // The next batch takes it over; while it stores the refresh, the release is retried.
    let retried: Promise<unknown> | undefined;
    s.deps.secrets = {
      ...real,
      write: async (secretId, value, token) => {
        retried = releasePersonLease(s.deps, event, LIMITED);
        await retried;
        return real.write(secretId, value, token);
      },
    };
    expect(await acquire(s.deps, "codex", 1)).toMatchObject({ slot: lease.slot });
    await retried;
    expect(s.written).toEqual([{ secretId: name, value: AUTH_JSON("SECRET-B") }]);
    expect(s.objects.has(left)).toBe(false);
    // Only the first failure's flag: nothing dropped.
    expect(s.problems).toHaveLength(1);
  });

  it("reclaims a handed-over lease before storing on a retry, so a racing take-over can't keep an old version", async () => {
    const name = SECRET_NAMES.personProvider(USER, "codex");
    const s = setup({ [name]: { value: AUTH_JSON("SECRET-A"), auth: "chatgpt-login" } });
    const lease = await acquire(s.deps, "codex");
    if ("none" in lease) throw new Error("no lease");
    const left = personRefreshKey(RUN, 0, "codex");
    const leaseKey = personLeaseKey(USER, lease.slot, "codex");
    s.objects.set(left, { text: AUTH_JSON("SECRET-B"), etag: '"r"' });
    const real = s.deps.secrets;
    s.deps.secrets = {
      ...real,
      write: async () => {
        throw Object.assign(new Error("no answer"), { name: "TimeoutError" });
      },
    };
    const event = {
      action: "release-person" as const,
      userId: USER,
      providerId: "codex",
      runId: RUN,
      index: 0,
      lease: { slot: lease.slot, holder: lease.holder, versionId: lease.versionId },
    };
    await expect(releasePersonLease(s.deps, event, LIMITED)).rejects.toThrow("no answer");
    s.deps.secrets = real;
    s.objects.delete(personCooldownObject(USER, "codex"));
    // The retry reads its handed-over lease; then a take-over's write lands, and it pauses
    // before reading the refresh; then the retry goes on.
    const read = s.deps.store.getTagged.bind(s.deps.store);
    let phase: "retry" | "taking" | "paused" | "done" = "retry";
    let reachedPause!: () => void;
    const reached = new Promise<void>((resolve) => (reachedPause = resolve));
    let resume!: () => void;
    const gate = new Promise<void>((resolve) => (resume = resolve));
    let takeOver: Promise<unknown> | undefined;
    s.deps.store.getTagged = async (key) => {
      if (phase === "retry" && key === leaseKey) {
        const stale = await read(key);
        phase = "taking";
        takeOver = acquire(s.deps, "codex", 1);
        await reached;
        return stale;
      }
      if (phase === "taking" && key === left) {
        phase = "paused";
        reachedPause();
        await gate;
      }
      return read(key);
    };
    await releasePersonLease(s.deps, event, LIMITED);
    phase = "done";
    resume();
    // The take-over stores the refresh, once, and starts its task with the version it stored.
    expect(await takeOver).toMatchObject({ slot: lease.slot, versionId: "v2" });
    expect(s.written).toEqual([{ secretId: name, value: AUTH_JSON("SECRET-B") }]);
    expect(s.objects.has(left)).toBe(false);
    expect(s.problems).toHaveLength(1);
  });

  it("doesn't flag a lost lease's refresh when the secret was stored again since the lease began", async () => {
    const name = SECRET_NAMES.personProvider(USER, "codex");
    const secrets: Record<string, { value: string; auth: string; version?: string }> = {
      [name]: { value: AUTH_JSON("SECRET-A"), auth: "chatgpt-login" },
    };
    const s = setup(secrets);
    const lease = await acquire(s.deps, "codex");
    if ("none" in lease) throw new Error("no lease");
    s.objects.delete(personLeaseKey(USER, lease.slot, "codex"));
    const left = personRefreshKey(RUN, 0, "codex");
    s.objects.set(left, { text: AUTH_JSON("SECRET-B"), etag: '"r"' });
    // A later batch stored its own refresh, newer than this one.
    secrets[name] = { ...secrets[name]!, value: AUTH_JSON("SECRET-C"), version: "v3" };
    const event = {
      action: "release-person" as const,
      userId: USER,
      providerId: "codex",
      runId: RUN,
      index: 0,
      lease: { slot: lease.slot, holder: lease.holder, versionId: lease.versionId },
    };
    await releasePersonLease(s.deps, event, REVIEWED);
    expect(s.objects.has(left)).toBe(false);
    expect(s.problems).toEqual([]);
    // Still the version it began with: flagged.
    secrets[name] = { ...secrets[name]!, version: "v1" };
    s.objects.set(left, { text: AUTH_JSON("SECRET-B"), etag: '"r2"' });
    await releasePersonLease(s.deps, event, REVIEWED);
    expect(s.problems).toHaveLength(1);
  });

  it("hands a reclaimed lease over again when the retry fails before storing, and reclaims it briefly", async () => {
    const name = SECRET_NAMES.personProvider(USER, "codex");
    const s = setup({ [name]: { value: AUTH_JSON("SECRET-A"), auth: "chatgpt-login" } });
    s.deps.leaseTtlMs = 600_000;
    const lease = await acquire(s.deps, "codex");
    if ("none" in lease) throw new Error("no lease");
    const left = personRefreshKey(RUN, 0, "codex");
    const leaseKey = personLeaseKey(USER, lease.slot, "codex");
    s.objects.set(left, { text: AUTH_JSON("SECRET-B"), etag: '"r"' });
    const real = s.deps.secrets;
    s.deps.secrets = {
      ...real,
      write: async () => {
        throw Object.assign(new Error("no answer"), { name: "TimeoutError" });
      },
    };
    const event = {
      action: "release-person" as const,
      userId: USER,
      providerId: "codex",
      runId: RUN,
      index: 0,
      lease: { slot: lease.slot, holder: lease.holder, versionId: lease.versionId },
    };
    await expect(releasePersonLease(s.deps, event, LIMITED)).rejects.toThrow("no answer");
    s.deps.secrets = real;
    s.objects.delete(personCooldownObject(USER, "codex"));
    // The retry reclaims it, for a minute rather than a whole lease, then fails.
    const reclaims: string[] = [];
    const replace = s.deps.store.replaceText.bind(s.deps.store);
    s.deps.store.replaceText = async (key, body, etag) => {
      if (key === leaseKey) reclaims.push(body);
      return replace(key, body, etag);
    };
    const remove = s.deps.store.delete!.bind(s.deps.store);
    s.deps.store.delete = async (key) => {
      if (key.startsWith("credentials/handoffs/"))
        throw Object.assign(new Error("throttled"), { name: "SlowDown" });
      return remove(key);
    };
    await expect(releasePersonLease(s.deps, event, LIMITED)).rejects.toThrow("throttled");
    expect(JSON.parse(reclaims[0]!)).toMatchObject({ expiresAt: 2_000_000 + 60_000 });
    expect(JSON.parse(reclaims[0]!)).not.toHaveProperty("handedOver");
    expect(JSON.parse(s.objects.get(leaseKey)!.text)).toMatchObject({
      holder: lease.holder,
      expiresAt: 2_000_000,
      handedOver: true,
    });
    // Once the limit's cooldown (recorded again by the retry) is over: taken over at once, and
    // the refresh stored.
    s.deps.store.delete = remove;
    s.objects.delete(personCooldownObject(USER, "codex"));
    expect(await acquire(s.deps, "codex", 1)).toMatchObject({ slot: lease.slot });
    expect(s.written).toEqual([{ secretId: name, value: AUTH_JSON("SECRET-B") }]);
  });

  it("hands a lease over when a release fails while it's still ours, reclaimed or not", async () => {
    const name = SECRET_NAMES.personProvider(USER, "codex");
    const s = setup({ [name]: { value: AUTH_JSON("SECRET-A"), auth: "chatgpt-login" } });
    const lease = await acquire(s.deps, "codex");
    if ("none" in lease) throw new Error("no lease");
    const leaseKey = personLeaseKey(USER, lease.slot, "codex");
    const event = {
      action: "release-person" as const,
      userId: USER,
      providerId: "codex",
      runId: RUN,
      index: 0,
      lease: { slot: lease.slot, holder: lease.holder, versionId: lease.versionId },
    };
    const remove = s.deps.store.delete!.bind(s.deps.store);
    s.deps.store.delete = async (key) => {
      if (key.startsWith("credentials/handoffs/"))
        throw Object.assign(new Error("throttled"), { name: "SlowDown" });
      return remove(key);
    };
    // Never handed over: handed over now.
    await expect(releasePersonLease(s.deps, event, REVIEWED)).rejects.toThrow("throttled");
    expect(JSON.parse(s.objects.get(leaseKey)!.text)).toMatchObject({
      expiresAt: 2_000_000,
      handedOver: true,
    });
    // A reclaim that landed but whose answer was lost: handed over again.
    const replace = s.deps.store.replaceText.bind(s.deps.store);
    s.deps.store.replaceText = async (key, body, etag) => {
      const done = await replace(key, body, etag);
      if (key === leaseKey && !body.includes("handedOver"))
        throw Object.assign(new Error("no answer"), { name: "TimeoutError" });
      return done;
    };
    await expect(releasePersonLease(s.deps, event, REVIEWED)).rejects.toThrow();
    expect(JSON.parse(s.objects.get(leaseKey)!.text)).toMatchObject({
      expiresAt: 2_000_000,
      handedOver: true,
    });
  });

  it("hands a reclaimed lease over even when reading it back after the reclaim throws", async () => {
    const name = SECRET_NAMES.personProvider(USER, "codex");
    const s = setup({ [name]: { value: AUTH_JSON("SECRET-A"), auth: "chatgpt-login" } });
    const lease = await acquire(s.deps, "codex");
    if ("none" in lease) throw new Error("no lease");
    const leaseKey = personLeaseKey(USER, lease.slot, "codex");
    s.objects.set(personRefreshKey(RUN, 0, "codex"), { text: AUTH_JSON("SECRET-B"), etag: '"r"' });
    const real = s.deps.secrets;
    s.deps.secrets = {
      ...real,
      write: async () => {
        throw Object.assign(new Error("no answer"), { name: "TimeoutError" });
      },
    };
    const event = {
      action: "release-person" as const,
      userId: USER,
      providerId: "codex",
      runId: RUN,
      index: 0,
      lease: { slot: lease.slot, holder: lease.holder, versionId: lease.versionId },
    };
    await expect(releasePersonLease(s.deps, event, LIMITED)).rejects.toThrow("no answer");
    s.deps.secrets = real;
    // The reclaim lands but loses its answer, and the read after it fails too.
    const replace = s.deps.store.replaceText.bind(s.deps.store);
    let failNextRead = false;
    s.deps.store.replaceText = async (key, body, etag) => {
      const done = await replace(key, body, etag);
      if (key === leaseKey && !body.includes("handedOver")) {
        failNextRead = true;
        throw Object.assign(new Error("no answer"), { name: "TimeoutError" });
      }
      return done;
    };
    const read = s.deps.store.getTagged.bind(s.deps.store);
    s.deps.store.getTagged = async (key) => {
      if (key === leaseKey && failNextRead) {
        failNextRead = false;
        throw Object.assign(new Error("read failed"), { name: "TimeoutError" });
      }
      return read(key);
    };
    await expect(releasePersonLease(s.deps, event, LIMITED)).rejects.toThrow("read failed");
    expect(JSON.parse(s.objects.get(leaseKey)!.text)).toMatchObject({
      holder: lease.holder,
      expiresAt: 2_000_000,
      handedOver: true,
    });
  });

  it("records a limit's cooldown before a release can fail and hand its lease over", async () => {
    const name = SECRET_NAMES.personProvider(USER, "grok");
    const s = setup({ [name]: { value: "xai-key", auth: "api-key" } });
    const lease = await acquire(s.deps, "grok");
    if ("none" in lease) throw new Error("no lease");
    const remove = s.deps.store.delete!.bind(s.deps.store);
    s.deps.store.delete = async (key) => {
      if (key.startsWith("credentials/handoffs/"))
        throw Object.assign(new Error("throttled"), { name: "SlowDown" });
      return remove(key);
    };
    await expect(
      releasePersonLease(
        s.deps,
        {
          action: "release-person",
          userId: USER,
          providerId: "grok",
          runId: RUN,
          index: 0,
          lease: { slot: lease.slot, holder: lease.holder, versionId: lease.versionId },
        },
        LIMITED,
      ),
    ).rejects.toThrow("throttled");
    expect(JSON.parse(s.objects.get(personLeaseKey(USER, lease.slot, "grok"))!.text)).toMatchObject(
      { handedOver: true },
    );
    // The handed-over slot isn't taken by a batch that would hit the same limit.
    expect(s.objects.has(personCooldownObject(USER, "grok"))).toBe(true);
    expect(await acquire(s.deps, "grok", 1)).toMatchObject({ limited: true });
  });

  it("doesn't lengthen the cooldown its failed try set when the release is retried", async () => {
    const name = SECRET_NAMES.personProvider(USER, "grok");
    const s = setup({ [name]: { value: "xai-key", auth: "api-key" } });
    const lease = await acquire(s.deps, "grok");
    if ("none" in lease) throw new Error("no lease");
    const remove = s.deps.store.delete!.bind(s.deps.store);
    let failDelete = true;
    s.deps.store.delete = async (key) => {
      if (failDelete && key.startsWith("credentials/handoffs/"))
        throw Object.assign(new Error("throttled"), { name: "SlowDown" });
      return remove(key);
    };
    const event = {
      action: "release-person" as const,
      userId: USER,
      providerId: "grok",
      runId: RUN,
      index: 0,
      lease: { slot: lease.slot, holder: lease.holder, versionId: lease.versionId },
    };
    const until = () =>
      JSON.parse(s.objects.get(personCooldownObject(USER, "grok"))!.text) as { until: number };
    await expect(releasePersonLease(s.deps, event, LIMITED)).rejects.toThrow("throttled");
    const first = until().until;
    expect(first).toBe(2_000_000 + DEFAULT_COOLDOWN_MS.plan_limit);
    // Retried later: kept as the failed try set it.
    s.deps.now = () => 2_030_000;
    failDelete = false;
    await releasePersonLease(s.deps, event, LIMITED);
    expect(until().until).toBe(first);
  });

  it("never hands a lease over without the cooldown it was due, and retries the read-back", async () => {
    const name = SECRET_NAMES.personProvider(USER, "grok");
    const s = setup({ [name]: { value: "xai-key", auth: "api-key" } });
    const lease = await acquire(s.deps, "grok");
    if ("none" in lease) throw new Error("no lease");
    const leaseKey = personLeaseKey(USER, lease.slot, "grok");
    const event = {
      action: "release-person" as const,
      userId: USER,
      providerId: "grok",
      runId: RUN,
      index: 0,
      lease: { slot: lease.slot, holder: lease.holder, versionId: lease.versionId },
    };
    const create = s.deps.store.createText.bind(s.deps.store);
    s.deps.store.createText = async (key, body) => {
      if (key === personCooldownObject(USER, "grok"))
        throw Object.assign(new Error("throttled"), { name: "SlowDown" });
      return create(key, body);
    };
    // The cooldown can't be stored: thrown at once, and the lease kept, so no take-over uses a
    // just-limited key before the retry records it.
    await expect(releasePersonLease(s.deps, event, LIMITED)).rejects.toThrow("throttled");
    expect(JSON.parse(s.objects.get(leaseKey)!.text)).not.toHaveProperty("handedOver");
    s.deps.store.createText = create;
    // Stored on the retry, which then fails, and reads its lease back on a second try: handed
    // over, and said to be a limit.
    const remove = s.deps.store.delete!.bind(s.deps.store);
    s.deps.store.delete = async (key) => {
      if (key.startsWith("credentials/handoffs/"))
        throw Object.assign(new Error("throttled"), { name: "SlowDown" });
      return remove(key);
    };
    const read = s.deps.store.getTagged.bind(s.deps.store);
    let reads = 0;
    s.deps.store.getTagged = async (key) => {
      if (key === leaseKey && ++reads === 2)
        throw Object.assign(new Error("x"), { name: "TimeoutError" });
      return read(key);
    };
    await expect(releasePersonLease(s.deps, event, LIMITED)).rejects.toMatchObject({
      name: PERSON_RELEASE_LIMITED,
      message: "throttled",
    });
    expect(s.objects.has(personCooldownObject(USER, "grok"))).toBe(true);
    expect(JSON.parse(s.objects.get(leaseKey)!.text)).toMatchObject({
      handedOver: true,
      limited: true,
    });
    // Not a limit: the error as it was.
    const other = setup({ [name]: { value: "xai-key", auth: "api-key" } });
    const otherLease = await acquire(other.deps, "grok");
    if ("none" in otherLease) throw new Error("no lease");
    other.deps.store.delete = async () => {
      throw Object.assign(new Error("throttled"), { name: "SlowDown" });
    };
    await expect(
      releasePersonLease(
        other.deps,
        {
          ...event,
          lease: { slot: otherLease.slot, holder: otherLease.holder, versionId: "v1" },
        },
        REVIEWED,
      ),
    ).rejects.toMatchObject({ name: "SlowDown" });
  });

  it("still says a limit when a later try fails before it judges", async () => {
    const name = SECRET_NAMES.personProvider(USER, "grok");
    const s = setup({ [name]: { value: "xai-key", auth: "api-key" } });
    const lease = await acquire(s.deps, "grok");
    if ("none" in lease) throw new Error("no lease");
    const leaseKey = personLeaseKey(USER, lease.slot, "grok");
    const event = {
      action: "release-person" as const,
      userId: USER,
      providerId: "grok",
      runId: RUN,
      index: 0,
      lease: { slot: lease.slot, holder: lease.holder, versionId: lease.versionId },
    };
    const remove = s.deps.store.delete!.bind(s.deps.store);
    s.deps.store.delete = async (key) => {
      if (key.startsWith("credentials/handoffs/"))
        throw Object.assign(new Error("throttled"), { name: "SlowDown" });
      return remove(key);
    };
    await expect(releasePersonLease(s.deps, event, LIMITED)).rejects.toMatchObject({
      name: PERSON_RELEASE_LIMITED,
    });
    expect(JSON.parse(s.objects.get(leaseKey)!.text)).toMatchObject({ limited: true });
    // The output can't be read on the retry: no verdict, but the lease says it was a limit.
    const unread = async (): Promise<string | undefined> => {
      throw Object.assign(new Error("x"), { name: "TimeoutError" });
    };
    await expect(releasePersonLease(s.deps, event, unread)).rejects.toMatchObject({
      name: PERSON_RELEASE_LIMITED,
      message: "x",
    });
    // Taken over since, so the lease no longer says so: the cooldown this holder set does.
    const handed = JSON.parse(s.objects.get(leaseKey)!.text) as Record<string, unknown>;
    s.objects.set(leaseKey, {
      text: JSON.stringify({
        holder: "another-holder-0123456789",
        runId: RUN,
        index: 1,
        executionArn: EXEC,
        versionId: handed.versionId,
        takenAt: 2_000_000,
        expiresAt: 3_000_000,
        auth: "api-key",
        from: lease.holder,
        fromAuth: "api-key",
      }),
      etag: "taken",
    });
    await expect(releasePersonLease(s.deps, event, unread)).rejects.toMatchObject({
      name: PERSON_RELEASE_LIMITED,
    });
    // Nor when the lease read itself fails.
    const read = s.deps.store.getTagged.bind(s.deps.store);
    s.deps.store.getTagged = async (key) => {
      if (key === leaseKey) throw Object.assign(new Error("y"), { name: "TimeoutError" });
      return read(key);
    };
    await expect(releasePersonLease(s.deps, event, LIMITED)).rejects.toMatchObject({
      name: PERSON_RELEASE_LIMITED,
      message: "y",
    });
  });

  it("holds its lease briefly, not handed over, when a try fails before its cooldown step", async () => {
    const name = SECRET_NAMES.personProvider(USER, "grok");
    const s = setup({ [name]: { value: "xai-key", auth: "api-key" } });
    const lease = await acquire(s.deps, "grok");
    if ("none" in lease) throw new Error("no lease");
    const leaseKey = personLeaseKey(USER, lease.slot, "grok");
    const before = JSON.parse(s.objects.get(leaseKey)!.text) as Record<string, unknown>;
    const event = {
      action: "release-person" as const,
      userId: USER,
      providerId: "grok",
      runId: RUN,
      index: 0,
      lease: { slot: lease.slot, holder: lease.holder, versionId: lease.versionId },
    };
    // The output can't be read: nothing judged. Still ours, for the retry to judge, and free in
    // minutes if every retry fails.
    await expect(
      releasePersonLease(s.deps, event, async () => {
        throw Object.assign(new Error("x"), { name: "TimeoutError" });
      }),
    ).rejects.toMatchObject({ name: "TimeoutError" });
    expect(JSON.parse(s.objects.get(leaseKey)!.text)).toEqual({
      ...before,
      expiresAt: 2_000_000 + PERSON_UNSETTLED_HOLD_MS,
    });
    // No cooldown due (reviewed): settled once judged, so a later failure hands it over.
    s.deps.store.delete = async () => {
      throw Object.assign(new Error("throttled"), { name: "SlowDown" });
    };
    await expect(releasePersonLease(s.deps, event, REVIEWED)).rejects.toMatchObject({
      name: "SlowDown",
    });
    expect(JSON.parse(s.objects.get(leaseKey)!.text)).toMatchObject({ handedOver: true });
    expect(JSON.parse(s.objects.get(leaseKey)!.text)).not.toHaveProperty("limited");
    // Nor is a failed attempt's when its lease can't be read: its output may leave a cooldown due.
    const t = setup({ [name]: { value: "xai-key", auth: "api-key" } });
    const tLease = await acquire(t.deps, "grok");
    if ("none" in tLease) throw new Error("no lease");
    const tKey = personLeaseKey(USER, tLease.slot, "grok");
    const read = t.deps.store.getTagged.bind(t.deps.store);
    let reads = 0;
    t.deps.store.getTagged = async (key) => {
      if (key === tKey && ++reads === 1)
        throw Object.assign(new Error("y"), { name: "TimeoutError" });
      return read(key);
    };
    await expect(
      releasePersonLease(
        t.deps,
        {
          ...event,
          failed: true,
          lease: { slot: tLease.slot, holder: tLease.holder, versionId: "v1" },
        },
        undefined,
      ),
    ).rejects.toMatchObject({ name: "TimeoutError" });
    const kept = JSON.parse(t.objects.get(tKey)!.text);
    expect(kept.expiresAt).toBe(2_000_000 + PERSON_UNSETTLED_HOLD_MS);
    expect(kept).not.toHaveProperty("handedOver");
  });

  it("flags an auth refusal on every try that sees it, before its cooldown", async () => {
    const name = SECRET_NAMES.personProvider(USER, "grok");
    const s = setup({ [name]: { value: "xai-key", auth: "api-key" } });
    const lease = await acquire(s.deps, "grok");
    if ("none" in lease) throw new Error("no lease");
    const cooldownKey = personCooldownObject(USER, "grok");
    const event = {
      action: "release-person" as const,
      userId: USER,
      providerId: "grok",
      runId: RUN,
      index: 0,
      lease: { slot: lease.slot, holder: lease.holder, versionId: lease.versionId },
    };
    const refused = JSON.stringify({
      version: 1,
      index: 0,
      error: "auth: invalid key",
      transcriptKeys: [],
    });
    // The cooldown write fails: flagged first.
    const create = s.deps.store.createText.bind(s.deps.store);
    s.deps.store.createText = async (key, body) => {
      if (key === cooldownKey) throw Object.assign(new Error("throttled"), { name: "SlowDown" });
      return create(key, body);
    };
    await expect(releasePersonLease(s.deps, event, refused)).rejects.toThrow("throttled");
    expect(s.problems).toHaveLength(1);
    s.deps.store.createText = create;
    // Retried: flagged again (the metric is a gauge, so a repeat changes nothing).
    await releasePersonLease(s.deps, event, refused);
    expect(s.problems).toHaveLength(2);
    // Not a valid batch output, but refused for auth all the same, as on the shared path.
    const other = setup({ [name]: { value: "xai-key", auth: "api-key" } });
    const otherLease = await acquire(other.deps, "grok");
    if ("none" in otherLease) throw new Error("no lease");
    await releasePersonLease(
      other.deps,
      { ...event, lease: { slot: otherLease.slot, holder: otherLease.holder, versionId: "v1" } },
      JSON.stringify({ error: "auth: invalid key" }),
    );
    expect(other.problems).toHaveLength(1);
  });

  it("doesn't set its own cooldown again on a retry, even once it's over", async () => {
    const name = SECRET_NAMES.personProvider(USER, "grok");
    const s = setup({ [name]: { value: "xai-key", auth: "api-key" } });
    const lease = await acquire(s.deps, "grok");
    if ("none" in lease) throw new Error("no lease");
    const cooldownKey = personCooldownObject(USER, "grok");
    const event = {
      action: "release-person" as const,
      userId: USER,
      providerId: "grok",
      runId: RUN,
      index: 0,
      lease: { slot: lease.slot, holder: lease.holder, versionId: lease.versionId },
    };
    const refused = JSON.stringify({
      version: 1,
      index: 0,
      error: "auth: invalid key",
      transcriptKeys: [],
    });
    const remove = s.deps.store.delete!.bind(s.deps.store);
    let failDelete = true;
    s.deps.store.delete = async (key) => {
      if (failDelete && key.startsWith("credentials/handoffs/"))
        throw Object.assign(new Error("throttled"), { name: "SlowDown" });
      return remove(key);
    };
    await expect(releasePersonLease(s.deps, event, refused)).rejects.toThrow("throttled");
    const set = JSON.parse(s.objects.get(cooldownKey)!.text) as { until: number; holder: string };
    expect(set.holder).toBe(lease.holder);
    // Retried after it ended: not set again, and not audited as cooling down.
    s.deps.now = () => set.until + 1;
    failDelete = false;
    const audits: string[] = [];
    s.deps.audit = (event) => audits.push(event);
    await releasePersonLease(s.deps, event, refused);
    expect(JSON.parse(s.objects.get(cooldownKey)!.text)).toEqual(set);
    expect(audits).not.toContain("personal credential cooling down");
  });

  it("hands over any method's lease when a release fails, and records a lost lease's version", async () => {
    const name = SECRET_NAMES.personProvider(USER, "grok");
    const s = setup({ [name]: { value: "xai-key", auth: "api-key" } });
    const audits: string[] = [];
    s.deps.audit = (event) => audits.push(event);
    const lease = await acquire(s.deps, "grok");
    if ("none" in lease) throw new Error("no lease");
    const leaseKey = personLeaseKey(USER, lease.slot, "grok");
    const event = {
      action: "release-person" as const,
      userId: USER,
      providerId: "grok",
      runId: RUN,
      index: 0,
      lease: { slot: lease.slot, holder: lease.holder, versionId: lease.versionId },
    };
    const remove = s.deps.store.delete!.bind(s.deps.store);
    s.deps.store.delete = async (key) => {
      if (key.startsWith("credentials/handoffs/"))
        throw Object.assign(new Error("throttled"), { name: "SlowDown" });
      return remove(key);
    };
    await expect(releasePersonLease(s.deps, event, REVIEWED)).rejects.toThrow("throttled");
    // An API key's slot isn't held until the lease runs out either.
    expect(JSON.parse(s.objects.get(leaseKey)!.text)).toMatchObject({
      expiresAt: 2_000_000,
      handedOver: true,
    });
    s.deps.store.delete = remove;
    // Taken over (the slot it took is the only one that could be), then the release retried.
    s.objects.set(personLeaseKey(USER, 1, "grok"), {
      text: JSON.stringify({
        holder: "holder-other-0000000",
        runId: RUN,
        index: 7,
        executionArn: EXEC,
        versionId: "v1",
        takenAt: 0,
        expiresAt: 3_000_000,
      }),
      etag: '"o"',
    });
    expect(await acquire(s.deps, "grok", 1)).toMatchObject({ slot: lease.slot });
    // The taker records the handed-over lease's method, whatever its own.
    const taker = JSON.parse(s.objects.get(leaseKey)!.text) as Record<string, unknown>;
    expect(taker).toMatchObject({ from: lease.holder, fromAuth: "api-key" });
    s.objects.set(leaseKey, {
      text: JSON.stringify({ ...taker, auth: "chatgpt-login" }),
      etag: '"t"',
    });
    await releasePersonLease(s.deps, event, REVIEWED);
    // No refresh to speak of: said neutrally.
    expect(audits).toContain("personal credential lease taken over after it was handed over");
    expect(audits).not.toContain("refreshed credential left for the take-over");
    // The attempt still records the version it was handed.
    expect(parseAttempt(s.objects.get(runKeys(RUN).batchAttempt(0, 0))?.text)).toMatchObject({
      credential: { kind: "person", userId: USER, providerId: "grok", versionId: "v1" },
    });
  });

  it("finishes a reviewed batch whose refresh can't be stored, and leaves the refresh to the next taker", async () => {
    const name = SECRET_NAMES.personProvider(USER, "codex");
    const s = setup({ [name]: { value: AUTH_JSON("SECRET-A"), auth: "chatgpt-login" } });
    const lease = await acquire(s.deps, "codex");
    if ("none" in lease) throw new Error("no lease");
    const left = personRefreshKey(RUN, 0, "codex");
    s.objects.set(left, { text: AUTH_JSON("SECRET-B"), etag: '"r"' });
    const real = s.deps.secrets;
    s.deps.secrets = {
      ...real,
      write: async () => {
        throw Object.assign(new Error("no answer"), { name: "TimeoutError" });
      },
    };
    // Not thrown: a throw reads as an unknown outcome, and the batch would be reviewed again.
    expect(
      await releasePersonLease(
        s.deps,
        {
          action: "release-person",
          userId: USER,
          providerId: "codex",
          runId: RUN,
          index: 0,
          lease: { slot: lease.slot, holder: lease.holder },
        },
        REVIEWED,
      ),
    ).toMatchObject({ fallback: false, reason: "reviewed" });
    expect(parseAttempt(s.objects.get(runKeys(RUN).batchAttempt(0, 0))?.text)).toMatchObject({
      outcome: "reviewed",
    });
    expect(s.problems).toEqual([
      { userId: USER, providerId: "codex", reason: expect.stringContaining("sign in again") },
    ]);
    // Kept, the lease marked expired: the run's next batch takes it over at once and stores it.
    expect(s.objects.has(left)).toBe(true);
    s.deps.secrets = real;
    const next = await acquire(s.deps, "codex", 1);
    expect(next).toMatchObject({ slot: lease.slot });
    expect(s.written).toEqual([{ secretId: name, value: AUTH_JSON("SECRET-B") }]);
    expect(s.objects.has(left)).toBe(false);
  });

  it("cools a limited credential down before a refresh store throws, and audits the outcome", async () => {
    const name = SECRET_NAMES.personProvider(USER, "codex");
    const s = setup({ [name]: { value: AUTH_JSON("SECRET-A"), auth: "chatgpt-login" } });
    const audits: { event: string; fields: Record<string, unknown> }[] = [];
    s.deps.audit = (event, fields) => audits.push({ event, fields: fields ?? {} });
    const lease = await acquire(s.deps, "codex");
    if ("none" in lease) throw new Error("no lease");
    s.objects.set(personRefreshKey(RUN, 0, "codex"), { text: AUTH_JSON("SECRET-B"), etag: '"r"' });
    s.deps.secrets = {
      ...s.deps.secrets,
      write: async () => {
        throw Object.assign(new Error("no answer"), { name: "TimeoutError" });
      },
    };
    const limited = JSON.stringify({
      version: 1,
      index: 0,
      error: "plan_limit: usage limit reached",
      transcriptKeys: [],
    });
    await expect(
      releasePersonLease(
        s.deps,
        {
          action: "release-person",
          userId: USER,
          providerId: "codex",
          runId: RUN,
          index: 0,
          lease: { slot: lease.slot, holder: lease.holder },
        },
        limited,
      ),
    ).rejects.toThrow("no answer");
    // The run's later batches skip it while the release step retries.
    expect(JSON.parse(s.objects.get(personCooldownObject(USER, "codex"))!.text)).toEqual({
      until: 2_000_000 + DEFAULT_COOLDOWN_MS.plan_limit,
      reason: "plan_limit",
      holder: expect.any(String),
      versionId: "v1",
      takenAt: 2_000_000,
    });
    expect(audits).toContainEqual({
      event: "refreshed credential not stored",
      fields: expect.objectContaining({ outcome: "fell_back", reason: "plan_limit" }),
    });
  });

  it("tells a person whose sign-in has no account ID to sign in again with their own command", async () => {
    const name = SECRET_NAMES.personProvider(USER, "codex");
    const secrets = { [name]: { value: AUTH_JSON("SECRET-A"), auth: "chatgpt-login" } };
    const s = setup(secrets);
    const lease = await acquire(s.deps, "codex");
    if ("none" in lease) throw new Error("no lease");
    // The stored sign-in, as read at release, has no account ID.
    secrets[name]!.value = JSON.stringify({ tokens: { access_token: "a", refresh_token: "r" } });
    s.objects.set(personRefreshKey(RUN, 0, "codex"), { text: AUTH_JSON("SECRET-B"), etag: '"r"' });
    await releasePersonLease(
      s.deps,
      {
        action: "release-person",
        userId: USER,
        providerId: "codex",
        runId: RUN,
        index: 0,
        lease: { slot: lease.slot, holder: lease.holder },
      },
      REVIEWED,
    );
    expect(s.written).toEqual([]);
    expect(s.problems).toEqual([
      {
        userId: USER,
        providerId: "codex",
        reason: expect.stringContaining("run lgtmoose auth codex --mine --id codex again"),
      },
    ]);
  });

  it("judges a fallback by what follows the attempt", () => {
    const person = { providers: ["a", "b"], waitWhenLimited: true };
    const follow = { shared: false, later: ["b"], person, round: 0, rounds: 3 };
    // Left out, or a shared chain for a batch that doesn't wait on its author: something follows.
    expect(followsAttempt(undefined, "no output")).toBe(true);
    const loose = { providers: ["a", "b"] };
    expect(followsAttempt({ ...follow, later: [], shared: true, person: loose }, "no output")).toBe(
      true,
    );
    // A batch that waits on its author never goes to the shared chain: it doesn't follow.
    expect(followsAttempt({ ...follow, later: [], shared: true }, "no output")).toBe(false);
    // A later personal provider the batch lists, unless it stays on its first.
    expect(followsAttempt(follow, "no output")).toBe(true);
    expect(followsAttempt({ ...follow, later: ["c"] }, "no output")).toBe(false);
    const staying = { ...person, stayWhenLimited: true };
    expect(followsAttempt({ ...follow, person: staying }, "no output")).toBe(false);
    // Nor when a limit moves on to the shared providers, which follow only when there are any.
    const movingOn = { providers: ["a", "b"], moveOnWhenLimited: true };
    expect(followsAttempt({ ...follow, person: movingOn }, "plan_limit")).toBe(false);
    expect(followsAttempt({ ...follow, shared: true, person: movingOn }, "plan_limit")).toBe(true);
    // A limit the batch waits on, with a round left.
    const last = { ...follow, later: [] };
    expect(followsAttempt(last, "plan_limit")).toBe(true);
    // Past the last round, the batch ends waiting on its author: a limit, not a failure.
    expect(followsAttempt({ ...last, round: 2 }, "plan_limit")).toBe(true);
    expect(followsAttempt({ ...last, round: 2, shared: true }, "rate_limit")).toBe(true);
    expect(followsAttempt({ ...last, person: { providers: ["a"] } }, "rate_limit")).toBe(false);
    expect(followsAttempt(last, "auth")).toBe(false);
    // Nothing follows when one used earlier in the round fell back for something else: the
    // batch ends failed, so this attempt failed too, as its record says.
    expect(followsAttempt({ ...last, fellBack: true }, "plan_limit")).toBe(false);
    expect(followsAttempt({ ...last, round: 2, fellBack: true }, "plan_limit")).toBe(false);
    expect(followsAttempt({ ...last, fellBack: false }, "plan_limit")).toBe(true);
    // A later personal provider still follows it.
    expect(followsAttempt({ ...follow, fellBack: true }, "plan_limit")).toBe(true);
  });

  it("records a limit as a fallback once the run waited the credentials out, and as failed after another fell back", async () => {
    const name = SECRET_NAMES.personProvider(USER, "grok");
    const s = setup({ [name]: { value: "xai-key", auth: "api-key" } });
    const release = async (index: number, fellBack: boolean) => {
      const lease = await acquire(s.deps, "grok", index, 2);
      if ("none" in lease) throw new Error("no lease");
      return releasePersonLease(
        s.deps,
        {
          action: "release-person",
          userId: USER,
          providerId: "grok",
          position: 2,
          runId: RUN,
          index,
          lease: { slot: lease.slot, holder: lease.holder },
          follow: {
            shared: false,
            later: [],
            person: { providers: ["grok"], waitWhenLimited: true },
            round: 0,
            rounds: 14,
            fellBack,
          },
        },
        JSON.stringify({ version: 1, index, error: "rate_limit: slow down", transcriptKeys: [] }),
      );
    };
    expect(await release(0, false)).toMatchObject({ fallback: true, reason: "rate_limit" });
    s.objects.delete(personCooldownObject(USER, "grok"));
    // The run spent its wait: the batch ends waiting on its author, a limit, not a failure.
    s.objects.set(personWaitedOutKey(USER, "grok", RUN), { text: "{}", etag: '"w"' });
    expect(await release(1, false)).toMatchObject({ fallback: true, reason: "rate_limit" });
    s.objects.delete(personCooldownObject(USER, "grok"));
    // Another of theirs fell back for something else earlier in the round: it ends failed.
    expect(await release(2, true)).toMatchObject({ fallback: false, reason: "rate_limit" });
    expect(parseAttempt(s.objects.get(runKeys(RUN).batchAttempt(2, 2))?.text)).toMatchObject({
      outcome: "failed",
    });
  });

  it("records an attempt with nothing after it as failed, and still cools its credential", async () => {
    const name = SECRET_NAMES.personProvider(USER, "grok");
    const s = setup({ [name]: { value: "xai-key", auth: "api-key" } });
    const lease = await acquire(s.deps, "grok", 0, 2);
    if ("none" in lease) throw new Error("no lease");
    const limited = JSON.stringify({
      version: 1,
      index: 0,
      error: "plan_limit: usage limit reached",
      transcriptKeys: [],
    });
    const released = await releasePersonLease(
      s.deps,
      {
        action: "release-person",
        userId: USER,
        providerId: "grok",
        position: 2,
        runId: RUN,
        index: 0,
        lease: { slot: lease.slot, holder: lease.holder },
        follow: { shared: false, later: [], person: { providers: ["grok"] }, round: 0, rounds: 14 },
      },
      limited,
    );
    expect(released).toMatchObject({ fallback: false, reason: "plan_limit" });
    expect(parseAttempt(s.objects.get(runKeys(RUN).batchAttempt(0, 2))?.text)).toMatchObject({
      outcome: "failed",
      reason: "plan_limit",
    });
    expect(released.failed).toBe(true);
    // Cooling down: the next batch finds it limited.
    expect(await acquire(s.deps, "grok", 1, 2)).toMatchObject({ limited: true });
  });

  it("marks only an attempt that wanted a fallback as failed, never one that has none", async () => {
    const name = SECRET_NAMES.personProvider(USER, "grok");
    const s = setup({ [name]: { value: "xai-key", auth: "api-key" } });
    const release = async (index: number, output: string, shared: boolean) => {
      const lease = await acquire(s.deps, "grok", index, 2);
      if ("none" in lease) throw new Error("no lease");
      return releasePersonLease(
        s.deps,
        {
          action: "release-person",
          userId: USER,
          providerId: "grok",
          position: 2,
          runId: RUN,
          index,
          lease: { slot: lease.slot, holder: lease.holder },
          follow: { shared, later: [], person: { providers: ["grok"] }, round: 0, rounds: 14 },
        },
        output,
      );
    };
    const noFallback = JSON.stringify({
      version: 1,
      index: 0,
      error: "model refused the prompt",
      transcriptKeys: [],
    });
    // A failure with no fallback is done, whatever could follow: the batch ends there, as on AWS.
    for (const [index, shared] of [
      [0, true],
      [1, false],
    ] as const) {
      const released = await release(index, noFallback, shared);
      expect(released).toEqual({
        fallback: false,
        reason: "failed (no fallback for this failure)",
        limited: false,
      });
      expect(parseAttempt(s.objects.get(runKeys(RUN).batchAttempt(index, 2))?.text)).toMatchObject({
        outcome: "failed",
      });
    }
    // One that wanted a fallback with nothing after it failed there.
    expect(await release(2, "not json", false)).toEqual({
      fallback: false,
      reason: "output isn't JSON",
      limited: false,
      failed: true,
    });
  });

  it("flags a refresh dropped because the batch lost its lease, and only when there was one", async () => {
    const name = SECRET_NAMES.personProvider(USER, "codex");
    const s = setup({ [name]: { value: AUTH_JSON("SECRET-A"), auth: "chatgpt-login" } });
    const lease = await acquire(s.deps, "codex");
    if ("none" in lease) throw new Error("no lease");
    // It ran past its lease, and another batch took the slot over.
    s.objects.delete(personLeaseKey(USER, lease.slot, "codex"));
    const event = {
      action: "release-person" as const,
      userId: USER,
      providerId: "codex",
      runId: RUN,
      index: 0,
      lease: { slot: lease.slot, holder: lease.holder },
    };
    await releasePersonLease(s.deps, event, REVIEWED);
    expect(s.problems).toEqual([]);
    const left = personRefreshKey(RUN, 0, "codex");
    s.objects.set(left, { text: AUTH_JSON("SECRET-B"), etag: '"r"' });
    await releasePersonLease(s.deps, event, REVIEWED);
    expect(s.written).toEqual([]);
    expect(s.objects.has(left)).toBe(false);
    expect(s.problems).toEqual([
      { userId: USER, providerId: "codex", reason: expect.stringContaining("sign in again") },
    ]);
  });

  it("doesn't flag a lost lease's refresh object that was already stored", async () => {
    const name = SECRET_NAMES.personProvider(USER, "codex");
    const s = setup({ [name]: { value: AUTH_JSON("SECRET-B"), auth: "chatgpt-login" } });
    const lease = await acquire(s.deps, "codex");
    if ("none" in lease) throw new Error("no lease");
    s.objects.delete(personLeaseKey(USER, lease.slot, "codex"));
    // Stored, but its object couldn't be deleted afterwards.
    const left = personRefreshKey(RUN, 0, "codex");
    s.objects.set(left, { text: AUTH_JSON("SECRET-B"), etag: '"r"' });
    await releasePersonLease(
      s.deps,
      {
        action: "release-person",
        userId: USER,
        providerId: "codex",
        runId: RUN,
        index: 0,
        lease: { slot: lease.slot, holder: lease.holder },
      },
      REVIEWED,
    );
    expect(s.objects.has(left)).toBe(false);
    expect(s.problems).toEqual([]);
  });

  it("never stores a refresh for another ChatGPT account", async () => {
    const name = SECRET_NAMES.personProvider(USER, "codex");
    const s = setup({ [name]: { value: AUTH_JSON("SECRET-A"), auth: "chatgpt-login" } });
    const lease = await acquire(s.deps, "codex");
    if ("none" in lease) throw new Error("no lease");
    s.objects.set(personRefreshKey(RUN, 0, "codex"), {
      text: AUTH_JSON("SECRET-B", "acct-2"),
      etag: '"r"',
    });
    await releasePersonLease(
      s.deps,
      {
        action: "release-person",
        userId: USER,
        providerId: "codex",
        runId: RUN,
        index: 0,
        lease: { slot: lease.slot, holder: lease.holder },
      },
      REVIEWED,
    );
    expect(s.written).toEqual([]);
    expect(s.problems).toMatchObject([{ providerId: "codex" }]);
  });

  it("records a busy provider at its position", async () => {
    const s = setup({});
    await skipPerson(s.deps, {
      action: "skip-person",
      userId: USER,
      providerId: "grok",
      position: 2,
      runId: RUN,
      index: 0,
      reason: "busy",
    });
    expect(parseAttempt(s.objects.get(runKeys(RUN).batchAttempt(0, 2))?.text)).toMatchObject({
      credential: { providerId: "grok" },
      outcome: "fell_back",
    });
  });
});
