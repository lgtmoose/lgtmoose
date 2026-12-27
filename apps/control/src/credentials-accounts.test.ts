import { DEFAULT_COOLDOWN_MS, PERSON_TOKEN_TOMBSTONE, SECRET_NAMES } from "@lgtmoose/config";
import { handoffKey, personRefreshKey } from "@lgtmoose/pipeline";
import { beforeEach, describe, expect, it } from "vitest";
import {
  CredentialBusyError,
  acquirePersonLease,
  limitedUntil,
  personCooldownObject,
  personLeaseKey,
  personWaitCheck,
  releaseEventSchema,
  releasePersonLease,
  sealWithFreshKey,
  type BrokerDeps,
  type CredentialSecrets,
  type PersonLeaseResult,
  type ReleasePersonEvent,
} from "./credentials.js";
import type { ControlDeps } from "./ports.js";
import { coolDownPeople } from "./post.js";

/** One person's several accounts for one personal provider (NIC-2618). */

const RUN = "0f0e8c2a-4b1d-4c3e-9a7f-1234567890ab";
const OTHER_RUN = "1f0e8c2a-4b1d-4c3e-9a7f-1234567890ab";
const EXEC = "arn:aws:states:us-east-1:1:execution:review:a";
const OTHER_EXEC = "arn:aws:states:us-east-1:1:execution:review:b";
const USER = 583231;
const REVIEWED = JSON.stringify({ version: 1, index: 0, findings: [], transcriptKeys: [] });
const failedWith = (error: string) =>
  JSON.stringify({ version: 1, index: 0, error, transcriptKeys: [] });
const LIMITED = failedWith("plan_limit: usage limit reached");
const RATE_LIMITED = failedWith("rate_limit: slow down");
const REFUSED = failedWith("auth: invalid key");
const token = (n: number) => `sk-ant-oat01-ACCOUNT-${n}-abcdefghijklmnop`;
const signIn = (access: string, account = "acct-1") =>
  JSON.stringify({ tokens: { access_token: access, refresh_token: "r", account_id: account } });

type Stored = {
  value: string;
  auth: string;
  version?: string;
  order?: number;
  deleting?: true;
  /** Describing it fails. */
  down?: true;
};
const claude = (n: number) => SECRET_NAMES.personProvider(USER, "claude", n);
const codex = (n: number) => SECRET_NAMES.personProvider(USER, "codex", n);

function setup(secrets: Record<string, Stored>) {
  const objects = new Map<string, { text: string; etag: string }>();
  const writes: string[] = [];
  const audits: string[] = [];
  const described: string[] = [];
  const clock = { now: 2_000_000 };
  const running = new Set([EXEC, OTHER_EXEC]);
  let n = 0;
  const put = (op: string, key: string, body: string) => {
    const etag = `"${++n}"`;
    // A handoff's body is sealed under a fresh key: only that it was written.
    writes.push(`${op} ${key} ${key.includes("handoffs/") ? "sealed" : body}`);
    objects.set(key, { text: body, etag });
    return etag;
  };
  const remove = (key: string) => {
    if (objects.delete(key)) writes.push(`delete ${key}`);
  };
  const store = {
    createText: async (key: string, body: string) =>
      objects.has(key) ? undefined : put("create", key, body),
    replaceText: async (key: string, body: string, etag: string) =>
      objects.get(key)?.etag === etag ? put("replace", key, body) : undefined,
    getTagged: async (key: string) => objects.get(key),
    deleteIfMatch: async (key: string, etag: string) => {
      if (objects.get(key)?.etag === etag) remove(key);
    },
    putText: async (key: string, body: string) => void put("put", key, body),
    delete: async (key: string) => remove(key),
  };
  const credentialSecrets: CredentialSecrets = {
    async describe(secretId) {
      described.push(secretId);
      const secret = secrets[secretId];
      if (secret?.down === true) throw new Error("throttled");
      return {
        exists: secret !== undefined,
        deleting: secret?.deleting === true,
        currentVersion: secret === undefined ? undefined : (secret.version ?? "v1"),
        currentSince: secret === undefined ? undefined : new Date(1000),
        auth: secret?.auth,
        order: secret?.order,
        personStoredAt: new Date(1000),
      };
    },
    read: async (secretId) => secrets[secretId]!.value,
    async write(secretId, value) {
      writes.push(`secret ${secretId}`);
      secrets[secretId] = { ...secrets[secretId]!, value, version: `v${++n}` };
      return secrets[secretId].version!;
    },
  };
  let holders = 0;
  const deps: BrokerDeps = {
    store,
    secrets: credentialSecrets,
    executionRunning: async (arn) => running.has(arn),
    credentials: {},
    leaseTtlMs: 60_000,
    now: () => clock.now,
    newToken: () => `holder-${String(++holders).padStart(16, "0")}`,
    random: () => 0,
    audit: (event, fields) => audits.push(`${event} ${JSON.stringify(fields)}`),
    problem: () => undefined,
    personal: {
      providers: {
        claude: { harness: "claude-code", authMethods: ["oauth-token"], concurrency: 1 },
        codex: { harness: "codex", authMethods: ["chatgpt-login"] },
      },
      problem: (_user, provider, reason) => audits.push(`problem ${provider}: ${reason}`),
      seal: sealWithFreshKey,
    },
  };
  const at = { runId: RUN, index: 0, executionArn: EXEC };
  const acquire = (batch: Partial<typeof at> = {}, providerId = "claude") =>
    acquirePersonLease(deps, {
      action: "acquire-person",
      userId: USER,
      providerId,
      ...at,
      ...batch,
    });
  const release = (
    lease: PersonLeaseResult,
    output: string,
    event: Partial<ReleasePersonEvent> = {},
  ) => {
    if ("none" in lease) throw new Error(`no lease: ${lease.none}`);
    return releasePersonLease(
      deps,
      {
        action: "release-person",
        userId: USER,
        providerId: "claude",
        runId: RUN,
        index: 0,
        // What the state machine passes on.
        lease: { slot: lease.slot, holder: lease.holder, versionId: lease.versionId! },
        ...event,
      },
      output,
    );
  };
  return { deps, objects, writes, audits, described, clock, running, secrets, acquire, release };
}

/** What follows an attempt, for an author who waits on their one provider. */
const follow = (
  tries: number | undefined,
  extraTries?: number,
  later: string[] = [],
): NonNullable<ReleasePersonEvent["follow"]> => ({
  shared: false,
  later,
  person: {
    providers: ["claude", ...later],
    waitWhenLimited: true,
    ...(extraTries === undefined ? {} : { extraTries }),
  },
  round: 0,
  rounds: 14,
  fellBack: false,
  ...(tries === undefined ? {} : { tries }),
});

const two = () =>
  setup({
    [claude(1)]: { value: token(1), auth: "oauth-token" },
    [claude(2)]: { value: token(2), auth: "oauth-token" },
  });

describe("choosing among a person's accounts", () => {
  it("uses them in order, each with its own lease and cooldown, and the next once one is limited", async () => {
    const t = two();
    const first = await t.acquire();
    expect(first).toMatchObject({ slot: 0 });
    expect(await t.release(first, LIMITED)).toMatchObject({ fallback: true, limited: true });
    expect(t.objects.has(personCooldownObject(USER, "claude"))).toBe(true);
    const second = await t.acquire();
    expect(second).toMatchObject({ slot: "2-0" });
    expect(t.objects.has(personLeaseKey(USER, "2-0", "claude"))).toBe(true);
    expect(t.objects.has(personLeaseKey(USER, 0, "claude"))).toBe(false);
    await t.release(second, RATE_LIMITED);
    expect(t.objects.has(personCooldownObject(USER, "claude", 2))).toBe(true);
    // Both rest: limited, so the batch waits or goes on.
    expect(await t.acquire()).toMatchObject({ limited: true, stored: true });
    // The second's minute is over first.
    t.clock.now += DEFAULT_COOLDOWN_MS.rate_limit + 1;
    expect(await t.acquire()).toMatchObject({ slot: "2-0" });
  });

  it("follows the person's order, ties by number", async () => {
    const t = two();
    t.secrets[claude(1)]!.order = 2;
    t.secrets[claude(2)]!.order = 1;
    expect(await t.acquire()).toMatchObject({ slot: "2-0" });
    const tied = two();
    tied.secrets[claude(2)]!.order = 1;
    expect(await tied.acquire()).toMatchObject({ slot: 0 });
  });

  it("takes the next account while one is busy, and is busy only when every one is", async () => {
    const t = two();
    await t.acquire({ index: 0 });
    expect(await t.acquire({ index: 1 })).toMatchObject({ slot: "2-0" });
    await expect(t.acquire({ index: 2 })).rejects.toBeInstanceOf(CredentialBusyError);
  });

  it("uses a further account when the first is gone, and passes over one it can't use", async () => {
    const t = setup({
      [claude(2)]: { value: "x", auth: "api-key" },
      [claude(4)]: { value: token(4), auth: "oauth-token" },
    });
    expect(await t.acquire()).toMatchObject({ slot: "4-0" });
  });

  it("is limited and stored when any account is, whatever the last one it looked at says", async () => {
    for (const last of [
      { value: "x", auth: "api-key" },
      { value: token(2), auth: "oauth-token", deleting: true as const },
    ]) {
      const t = two();
      const first = await t.acquire();
      t.secrets[claude(2)] = last;
      await t.release(first, LIMITED);
      expect(await t.acquire()).toMatchObject({ limited: true, stored: true });
      // The same the other way round.
      t.secrets[claude(2)] = { ...last, order: 0 };
      expect(await t.acquire()).toMatchObject({ limited: true, stored: true });
    }
    const none = setup({
      [claude(1)]: { value: token(1), auth: "oauth-token", deleting: true },
      [claude(2)]: { value: token(2), auth: "oauth-token", deleting: true },
    });
    expect(await none.acquire()).toMatchObject({ limited: false, stored: false });
  });

  it("uses the first when a further account can't be described, and says that one may be stored", async () => {
    const t = setup({
      [claude(1)]: { value: token(1), auth: "oauth-token" },
      [claude(3)]: { value: token(3), auth: "oauth-token", down: true },
    });
    const first = await t.acquire();
    expect(first).toMatchObject({ slot: 0 });
    await t.release(first, LIMITED);
    delete t.secrets[claude(1)];
    expect(await t.acquire()).toMatchObject({
      none: expect.stringContaining("couldn't be described"),
      stored: true,
    });
  });

  it("gives a lease on a further account a slot that a broker from before accounts refuses", async () => {
    const t = two();
    await t.acquire({ index: 0 });
    const second = await t.acquire({ index: 1 });
    if ("none" in second) throw new Error("no lease");
    // The slot field such a broker's release takes, for people's leases too.
    const { slot } = releaseEventSchema.shape.lease.shape;
    expect(slot.safeParse(0).success).toBe(true);
    expect(slot.safeParse(second.slot).success).toBe(false);
  });
});

describe("a limit in the middle of a run", () => {
  it("says to try again when another account is ready, for a limit or a refusal", async () => {
    for (const output of [LIMITED, REFUSED]) {
      const t = two();
      const lease = await t.acquire();
      expect(await t.release(lease, output, { follow: follow(0, 1) })).toMatchObject({
        fallback: true,
        again: true,
      });
      expect(await t.acquire()).toMatchObject({ slot: "2-0" });
    }
  });

  it("doesn't without a try left, from a state machine that can't, with none ready, or on a review", async () => {
    const cases: [string, ReturnType<typeof follow>][] = [
      [LIMITED, follow(1, 1)],
      [LIMITED, follow(undefined, 1)],
      [LIMITED, follow(0)],
      [REVIEWED, follow(0, 1)],
      [failedWith("no output"), follow(0, 1)],
      // Falls back, but not for a limit or a refusal: another account would do no better.
      [failedWith("input_too_large: too long"), follow(0, 1, ["codex"])],
    ];
    for (const [output, event] of cases) {
      const t = two();
      expect(await t.release(await t.acquire(), output, { follow: event })).not.toHaveProperty(
        "again",
      );
    }
    const t = two();
    await t.release(await t.acquire(), LIMITED);
    // On the second, with the first resting.
    expect(
      await t.release(await t.acquire(), LIMITED, { follow: follow(0, 1) }),
    ).not.toHaveProperty("again");
  });

  it("doesn't for an account of the wrong kind, or being deleted, and does for one replaced since its limit", async () => {
    const released = async (t: ReturnType<typeof setup>) =>
      t.release(await t.acquire(), LIMITED, { follow: follow(0, 1) });
    const wrong = two();
    wrong.secrets[claude(2)]!.auth = "api-key";
    expect(await released(wrong)).not.toHaveProperty("again");
    const deleting = two();
    deleting.secrets[claude(2)]!.deleting = true;
    expect(await released(deleting)).not.toHaveProperty("again");
    const down = two();
    down.secrets[claude(2)]!.down = true;
    expect(await released(down)).not.toHaveProperty("again");
    const replaced = two();
    replaced.secrets[claude(2)]!.order = 0;
    // The second hits its limit first, and is then stored again.
    await replaced.release(await replaced.acquire(), LIMITED);
    replaced.secrets[claude(2)] = { value: token(9), auth: "oauth-token", version: "v9" };
    replaced.secrets[claude(1)]!.order = 0;
    expect(await released(replaced)).toMatchObject({ again: true });
  });

  it("goes back to the first account when that one is ready and the second hits a limit", async () => {
    const t = two();
    const busy = await t.acquire({ index: 1 });
    const second = await t.acquire();
    expect(second).toMatchObject({ slot: "2-0" });
    await t.release(busy, REVIEWED, { index: 1 });
    expect(await t.release(second, LIMITED, { follow: follow(0, 1) })).toMatchObject({
      again: true,
    });
    expect(await t.acquire()).toMatchObject({ slot: 0 });
  });

  it("releases by the account the lease was on, whatever its order is now", async () => {
    const t = two();
    await t.acquire({ index: 1 });
    const second = await t.acquire();
    t.secrets[claude(2)]!.order = 1;
    t.secrets[claude(1)]!.order = 2;
    await t.release(second, LIMITED);
    expect(t.objects.has(personCooldownObject(USER, "claude", 2))).toBe(true);
    expect(t.objects.has(personCooldownObject(USER, "claude"))).toBe(false);
  });
});

describe("an account removed during a run", () => {
  it("doesn't rest the account stored under its number since, when the run then hits its limit", async () => {
    const t = two();
    await t.acquire({ index: 1 });
    const second = await t.acquire();
    expect(second).toMatchObject({ slot: "2-0" });
    // Another under the same number, as an add may take once the removed one's secret is deleted.
    t.clock.now += 1000;
    t.secrets[claude(2)] = { value: token(9), auth: "oauth-token", version: "v9" };
    await t.release(second, LIMITED);
    expect(await t.acquire({ index: 2 })).toMatchObject({ slot: "2-0", versionId: "v9" });
  });

  it("isn't written back by the run's refreshed sign-in, and the next account is used", async () => {
    const t = setup({
      [codex(2)]: { value: signIn("two"), auth: "chatgpt-login" },
      [codex(3)]: { value: signIn("three", "acct-3"), auth: "chatgpt-login" },
    });
    const lease = await t.acquire({}, "codex");
    expect(lease).toMatchObject({ slot: "2-0" });
    await t.deps.store.putText!(personRefreshKey(RUN, 0, "codex"), signIn("two-refreshed"));
    t.secrets[codex(2)] = {
      value: PERSON_TOKEN_TOMBSTONE,
      auth: "chatgpt-login",
      version: "gone",
    };
    await t.release(lease, REVIEWED, { providerId: "codex" });
    expect(t.secrets[codex(2)]!.value).toBe(PERSON_TOKEN_TOMBSTONE);
    expect(await t.acquire({ index: 1 }, "codex")).toMatchObject({ slot: "3-0" });
  });
});

describe("a batch that went on to another account of the provider", () => {
  const twoSignIns = (account = "acct-2") =>
    setup({
      [codex(1)]: { value: signIn("one"), auth: "chatgpt-login" },
      [codex(2)]: { value: signIn("two", account), auth: "chatgpt-login" },
    });
  const refresh = personRefreshKey(RUN, 0, "codex");
  const onCodex = { providerId: "codex" };

  /** The first account's release that can't store its refresh, on every try: handed over. */
  async function leftBehind(t: ReturnType<typeof setup>) {
    const first = await t.acquire({}, "codex");
    await t.deps.store.putText!(refresh, signIn("one-refreshed"));
    const working = t.deps.secrets;
    t.deps.secrets = {
      ...working,
      write: async () => {
        throw new Error("Secrets Manager is down");
      },
    };
    await expect(t.release(first, LIMITED, onCodex)).rejects.toThrow();
    t.clock.now += 1000;
    return () => {
      t.deps.secrets = working;
    };
  }

  it("stores the first account's refresh before it takes the second", async () => {
    const t = twoSignIns();
    const back = await leftBehind(t);
    // Not while it can't be stored: the second task's refresh would overwrite it.
    await expect(t.acquire({}, "codex")).rejects.toBeInstanceOf(CredentialBusyError);
    expect(t.objects.has(refresh)).toBe(true);
    back();
    expect(await t.acquire({}, "codex")).toMatchObject({ slot: "2-0" });
    expect(t.secrets[codex(1)]!.value).toBe(signIn("one-refreshed"));
    expect(t.secrets[codex(2)]!.value).toBe(signIn("two", "acct-2"));
    expect(t.objects.has(refresh)).toBe(false);
  });

  it("waits while a refresh it stored is still there: the next task's would be taken for it", async () => {
    const t = twoSignIns();
    const back = await leftBehind(t);
    back();
    const { deleteIfMatch } = t.deps.store;
    t.deps.store.deleteIfMatch = async (key, etag) => {
      if (key === refresh) throw new Error("S3 is down");
      await deleteIfMatch(key, etag);
    };
    await expect(t.acquire({}, "codex")).rejects.toBeInstanceOf(CredentialBusyError);
    expect(t.secrets[codex(1)]!.value).toBe(signIn("one-refreshed"));
    // Its lease stays: it says whose refresh that is.
    expect(t.objects.has(personLeaseKey(USER, 0, "codex"))).toBe(true);
  });

  /** A lease of this batch's on a sign-in, taken at `takenAt`, that couldn't be given back. */
  const leaseOn = (takenAt: number, more: object = {}) =>
    JSON.stringify({
      holder: `h${takenAt}`.padEnd(16, "0"),
      runId: RUN,
      index: 0,
      executionArn: EXEC,
      versionId: "v1",
      takenAt,
      expiresAt: takenAt,
      auth: "chatgpt-login",
      handedOver: true,
      ...more,
    });

  it("stores a refresh in the account the batch was on last, of several it left", async () => {
    // By time, not by number: the latest is the second of three here, then the first.
    for (const [last, earlier] of [
      [2, 1],
      [1, 2],
    ] as const) {
      const t = setup({
        [codex(1)]: { value: signIn("one"), auth: "chatgpt-login", order: 2 },
        [codex(2)]: { value: signIn("two"), auth: "chatgpt-login", order: 3 },
        [codex(3)]: { value: signIn("three"), auth: "chatgpt-login", order: 1 },
      });
      const slot = (n: number) => personLeaseKey(USER, n === 1 ? 0 : `${n}-0`, "codex");
      await t.deps.store.putText!(slot(earlier), leaseOn(1000));
      await t.deps.store.putText!(slot(last), leaseOn(2000));
      await t.deps.store.putText!(refresh, signIn("refreshed"));
      expect(await t.acquire({}, "codex")).toMatchObject({ slot: "3-0" });
      expect(t.secrets[codex(last)]!.value).toBe(signIn("refreshed"));
      expect(t.secrets[codex(earlier)]!.value).toBe(signIn(earlier === 1 ? "one" : "two"));
    }
  });

  it("stores a stopped batch's refresh on take-over when it came to that account last", async () => {
    const t = twoSignIns("acct-1");
    await t.deps.store.putText!(personLeaseKey(USER, "2-0", "codex"), leaseOn(1000));
    await t.deps.store.putText!(personLeaseKey(USER, 0, "codex"), leaseOn(2000));
    await t.deps.store.putText!(refresh, signIn("one-refreshed"));
    const other = { runId: OTHER_RUN, executionArn: OTHER_EXEC };
    expect(await t.acquire(other, "codex")).toMatchObject({ slot: 0 });
    expect(t.secrets[codex(1)]!.value).toBe(signIn("one-refreshed"));
  });

  it("never drops the refresh of the account a batch went on to, when it gives up on an earlier one", async () => {
    const t = twoSignIns("acct-1");
    const second = personLeaseKey(USER, "2-0", "codex");
    // The last try at the first account's own: finding out whose the refresh is fails once.
    await t.deps.store.putText!(
      personLeaseKey(USER, 0, "codex"),
      leaseOn(1000, { refreshTries: 2 }),
    );
    await t.deps.store.putText!(second, leaseOn(2000));
    await t.deps.store.putText!(refresh, signIn("two-refreshed"));
    const { getTagged } = t.deps.store;
    // Read first for the new batch's own leases, then for the stopped one's.
    let reads = 0;
    t.deps.store.getTagged = async (key) => {
      if (key === second && ++reads === 2) throw new Error("S3 is down");
      return getTagged(key);
    };
    const other = { runId: OTHER_RUN, executionArn: OTHER_EXEC };
    expect(await t.acquire(other, "codex")).toMatchObject({ slot: 0 });
    expect(reads).toBe(3);
    expect(t.objects.has(refresh)).toBe(true);
    expect(t.secrets[codex(1)]!.value).toBe(signIn("one"));
  });

  it("waits while another batch that took the first account over is storing it", async () => {
    const t = twoSignIns();
    const back = await leftBehind(t);
    back();
    // The other batch's lease is on the slot; it hasn't stored the refresh yet.
    const key = personLeaseKey(USER, 0, "codex");
    const lease = JSON.parse(t.objects.get(key)!.text) as object;
    await t.deps.store.putText!(key, JSON.stringify({ ...lease, runId: OTHER_RUN }));
    await expect(t.acquire({}, "codex")).rejects.toBeInstanceOf(CredentialBusyError);
    await t.deps.store.delete!(refresh);
    expect(await t.acquire({}, "codex")).toMatchObject({ slot: "2-0" });
  });

  it("never stores the second account's refresh in the first, even for the same ChatGPT account", async () => {
    const t = twoSignIns("acct-1");
    const first = await t.acquire({}, "codex");
    await t.release(first, LIMITED, onCodex);
    // The first account's lease, still on its slot: a release that couldn't give it back.
    const key = personLeaseKey(USER, 0, "codex");
    const stale = JSON.stringify({
      holder: "h".repeat(16),
      runId: RUN,
      index: 0,
      executionArn: EXEC,
      versionId: "v1",
      takenAt: t.clock.now,
      expiresAt: t.clock.now,
      auth: "chatgpt-login",
      handedOver: true,
    });
    await t.deps.store.putText!(key, stale);
    t.clock.now += 1000;
    const second = await t.acquire({}, "codex");
    expect(second).toMatchObject({ slot: "2-0" });
    // It gives that lease back before it takes another account...
    expect(t.objects.has(key)).toBe(false);
    // ...and were it there all the same, its refresh is known not to be the first account's.
    await t.deps.store.putText!(key, stale);
    await t.deps.store.putText!(refresh, signIn("two-refreshed"));
    // The first account's rest is over, and another review takes its stale lease over.
    t.clock.now += DEFAULT_COOLDOWN_MS.plan_limit;
    const other = await t.acquire({ runId: OTHER_RUN, executionArn: OTHER_EXEC }, "codex");
    expect(other).toMatchObject({ slot: 0 });
    expect(t.secrets[codex(1)]!.value).toBe(signIn("one"));
    expect(t.objects.has(refresh)).toBe(true);
    // Its own release stores it, in its own secret.
    await t.release(second, REVIEWED, onCodex);
    expect(t.secrets[codex(2)]!.value).toBe(signIn("two-refreshed"));
    expect(t.secrets[codex(1)]!.value).toBe(signIn("one"));
  });

  it("keeps its handoff when another batch takes its earlier account's stale lease over", async () => {
    const t = two();
    const first = await t.acquire();
    if ("none" in first) throw new Error("no lease");
    const text = t.objects.get(personLeaseKey(USER, 0, "claude"))!.text;
    await t.release(first, RATE_LIMITED);
    // As if that release hadn't been able to give the lease back.
    const stale = { ...(JSON.parse(text) as object), expiresAt: t.clock.now, handedOver: true };
    await t.deps.store.putText!(personLeaseKey(USER, 0, "claude"), JSON.stringify(stale));
    expect(await t.acquire()).toMatchObject({ slot: "2-0" });
    expect(t.objects.has(handoffKey(RUN, 0, "claude"))).toBe(true);
    t.clock.now += DEFAULT_COOLDOWN_MS.rate_limit + 1;
    const other = { runId: OTHER_RUN, executionArn: OTHER_EXEC };
    expect(await t.acquire(other)).toMatchObject({ slot: 0 });
    // Its task hasn't read it yet.
    expect(t.objects.has(handoffKey(RUN, 0, "claude"))).toBe(true);
  });

  it("deletes a stale lease's handoff once its execution is over", async () => {
    const t = two();
    await t.acquire();
    t.running.delete(EXEC);
    const other = { runId: OTHER_RUN, executionArn: OTHER_EXEC };
    // The first account's slot frees up only as every slot is looked at.
    expect(await t.acquire(other)).toMatchObject({ slot: 0 });
    expect(t.objects.has(handoffKey(RUN, 0, "claude"))).toBe(false);
  });
});

describe("when a person's accounts are used again", () => {
  const cooldown = (until: number, reason = "plan_limit") =>
    JSON.stringify({ until, reason, versionId: "v1", takenAt: 1500 });
  const person = { userId: USER, providers: ["claude"] };

  it("names the earliest reset of them all", async () => {
    const texts: Record<string, string> = {
      [personCooldownObject(USER, "claude")]: cooldown(9_000_000),
      [personCooldownObject(USER, "claude", 3)]: cooldown(7_000_000),
    };
    const store = { getText: async (key: string) => texts[key] };
    expect(await limitedUntil(store, person, 2_000_000, undefined)).toEqual(new Date(7_000_000));
    // One removed since doesn't count.
    const current = async (_user: number, _id: string, account = 1) =>
      account === 1 ? { currentVersion: "v1" } : ("none" as const);
    expect(await limitedUntil(store, person, 2_000_000, { current })).toEqual(new Date(9_000_000));
  });

  it("names no wait when another account isn't resting: the next review starts on it", async () => {
    const texts: Record<string, string> = {
      [personCooldownObject(USER, "claude")]: cooldown(9_000_000),
    };
    const store = { getText: async (key: string) => texts[key] };
    let second: "none" | "stored" | "down" = "stored";
    const current = async (_user: number, _id: string, account = 1) => {
      if (account === 1) return { currentVersion: "v1" };
      if (account !== 2 || second === "none") return "none" as const;
      if (second === "down") throw new Error("throttled");
      return { currentVersion: "v1" };
    };
    const says = () => limitedUntil(store, person, 2_000_000, { current });
    expect(await says()).toBeUndefined();
    // Its own rest is over.
    texts[personCooldownObject(USER, "claude", 2)] = cooldown(1_900_000);
    expect(await says()).toBeUndefined();
    // Resting too: after a limit it counts, after a refusal there's no telling when.
    texts[personCooldownObject(USER, "claude", 2)] = cooldown(8_000_000);
    expect(await says()).toEqual(new Date(8_000_000));
    texts[personCooldownObject(USER, "claude", 2)] = cooldown(8_000_000, "auth");
    expect(await says()).toEqual(new Date(9_000_000));
    delete texts[personCooldownObject(USER, "claude", 2)];
    for (second of ["none", "down"] as const) expect(await says()).toEqual(new Date(9_000_000));
  });

  describe("post's record of them", () => {
    const HOUR = 3_600_000;
    type State = { currentVersion: string } | "none";
    /** What post stores after a run whose last attempt at the position says `reason`. */
    async function stored(
      resting: Record<number, string>,
      accounts: Record<number, State | "down">,
      reason = "reviewed",
    ): Promise<unknown[]> {
      const cooled: unknown[] = [];
      const deps = {
        store: {
          getText: async (key: string) =>
            Object.entries(resting).find(
              ([n]) => key === personCooldownObject(USER, "claude", Number(n)),
            )?.[1],
        },
        runs: {
          personCooldowns: {
            coolDown: async (key: string, at: Date, why: string, takenAt?: Date) => {
              cooled.push([key, at.getTime(), why]);
              leased.push(takenAt?.getTime());
            },
          },
        },
        authorCredentials: {
          current: async (_user: number, _id: string, account = 1) => {
            const state = accounts[account] ?? "none";
            if (state === "down") throw new Error("throttled");
            return state;
          },
        },
        providers: { claude: { harness: "claude-code", auth: "oauth-token" } },
        log: () => undefined,
      } as unknown as ControlDeps;
      await coolDownPeople(deps, RUN, [
        {
          version: 1,
          index: 0,
          position: 0,
          at: new Date().toISOString(),
          credential: { kind: "person", userId: USER, providerId: "claude" },
          outcome: reason === "reviewed" ? "reviewed" : "fell_back",
          reason,
        },
      ] as unknown as Parameters<typeof coolDownPeople>[2]);
      return cooled;
    }
    const v1 = { currentVersion: "v1" };
    // When the credential each was for was leased, as told to the database.
    const leased: (number | undefined)[] = [];
    beforeEach(() => void leased.splice(0));

    it("says when the credential was leased, so an earlier one's longer rest isn't kept", async () => {
      const minute = cooldown(Date.now() + 60_000, "rate_limit");
      expect(await stored({ 2: minute }, { 1: v1, 2: v1 })).toHaveLength(1);
      expect(leased).toEqual([1500]);
      // With one account, whose attempt says the reason.
      expect(await stored({ 1: minute }, { 1: v1 }, "rate_limit")).toHaveLength(1);
      expect(leased).toEqual([1500, 1500]);
      // The broker's is for something else: not known.
      await stored({ 1: cooldown(Date.now() + HOUR) }, { 1: v1 }, "rate_limit");
      expect(leased).toEqual([1500, 1500, undefined]);
    });

    it("has the first account's rest when the second then reviewed", async () => {
      const until = Date.now() + 5 * HOUR;
      expect(await stored({ 1: cooldown(until) }, { 1: v1, 2: v1 })).toEqual([
        [`person:${USER}:claude`, until, "plan_limit"],
      ]);
    });

    it("never has the second's limit as the first's", async () => {
      const past = cooldown(Date.now() - 1000);
      // Its stated reset passed before post ran; it was replaced; it was removed.
      expect(await stored({ 2: past }, { 1: v1, 2: v1 }, "plan_limit")).toEqual([]);
      expect(
        await stored(
          { 2: cooldown(Date.now() + HOUR) },
          { 1: v1, 2: { currentVersion: "v2" } },
          "plan_limit",
        ),
      ).toEqual([]);
      expect(await stored({ 2: past }, { 1: v1 }, "plan_limit")).toEqual([]);
    });

    it("has each account's under its own key, as recorded when it can't be described", async () => {
      const until = Date.now() + HOUR;
      const all = { 1: cooldown(until), 2: cooldown(until + 1), 3: cooldown(until + 2) };
      expect(
        await stored(all, { 1: "down", 2: v1, 3: { currentVersion: "v2" } }, "plan_limit"),
      ).toEqual([
        [`person:${USER}:claude`, until, "plan_limit"],
        [`person:${USER}:claude:2`, until + 1, "plan_limit"],
      ]);
    });
  });
});

/**
 * Everything the broker writes, logs and answers for an author with one account, or none, over a
 * run with a review, limits, a refusal, busy slots, a stale lease and a ChatGPT refresh. The
 * snapshot was written by the broker from before accounts (NIC-2618), so it holds that nothing
 * changed for them; only its reads did.
 */
async function oneAccount(): Promise<string[]> {
  const lines: string[] = [];
  const said = async (what: string, result: Promise<unknown>) => {
    const text = await result.then(
      (value) => JSON.stringify(value).replace(/"handoffKey":"[^"]+"/, '"handoffKey":"…"'),
      (error: unknown) => `throws ${String(error)}`,
    );
    lines.push(`${what}: ${text}`);
  };
  const t = setup({
    [claude(1)]: { value: token(1), auth: "oauth-token" },
    [codex(1)]: { value: signIn("one"), auth: "chatgpt-login" },
  });
  const event = { follow: follow(0, undefined, ["codex"]) };
  for (const output of [REVIEWED, RATE_LIMITED, REFUSED, LIMITED]) {
    const lease = await t.acquire();
    await said("lease", Promise.resolve(lease));
    await said("busy", t.acquire({ index: 1 }));
    await said("release", t.release(lease, output, event));
    await said("resting", t.acquire({ index: 1 }));
    t.clock.now += DEFAULT_COOLDOWN_MS.plan_limit + 1;
  }
  await said("held", t.acquire());
  t.clock.now += 60_001;
  await said("stale", t.acquire({ runId: OTHER_RUN, executionArn: OTHER_EXEC }));
  const onCodex = { providerId: "codex", follow: follow(0) };
  const lease = await t.acquire({}, "codex");
  await t.deps.store.putText!(personRefreshKey(RUN, 0, "codex"), signIn("refreshed"));
  await said("refreshed", t.release(lease, LIMITED, onCodex));
  await said("codex", t.acquire({}, "codex"));
  const check = { action: "wait-check" as const, userId: USER, providers: ["codex"], runId: RUN };
  for (const round of [0, 13]) {
    await said("wait", personWaitCheck(t.deps, { ...check, index: 0, round, rounds: 14 }));
  }
  delete t.secrets[codex(1)];
  await said("none", t.acquire({ index: 3 }, "codex"));
  return [...lines, "---", ...t.writes, "---", ...t.audits];
}

describe("an author with one account", () => {
  it("gets what they got before accounts: leases, cooldowns, records, logs and answers", async () => {
    await expect((await oneAccount()).join("\n") + "\n").toMatchFileSnapshot(
      "./__snapshots__/one-account-broker.txt",
    );
  });

  it("takes four more describes a lease, and none more to release", async () => {
    const t = setup({ [claude(1)]: { value: token(1), auth: "oauth-token" } });
    const lease = await t.acquire();
    expect(t.described).toEqual([2, 3, 4, 5, 1].map(claude));
    t.described.length = 0;
    await t.release(lease, LIMITED, { follow: follow(0) });
    expect(t.described).toEqual([claude(1)]);
  });
});
