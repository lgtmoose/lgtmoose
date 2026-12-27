import type { EncryptCommand } from "@aws-sdk/client-kms";
import {
  DEFAULT_COOLDOWN_MS,
  PERSON_TOKEN_TOMBSTONE,
  PLAN_RESET_MARGIN_MS,
} from "@lgtmoose/config";
import {
  HANDOFF_PREFIX,
  PERSON_WAITED_PREFIX,
  handoffKey,
  openHandoff,
  parseAttempt,
  parseHandoffPayload,
  parseKmsHandoff,
  runKeys,
} from "@lgtmoose/pipeline";
import { describe, expect, it } from "vitest";
import { kmsSeal } from "./credentials-aws.js";
import type { ControlDeps } from "./ports.js";
import { coolDownPeople } from "./post.js";
import {
  personCooldownObject,
  CredentialBusyError,
  OAUTH_TOKEN_WARN_AFTER_MS,
  PERSON_LEASE_PREFIX,
  PERSON_UNSETTLED_HOLD_MS,
  acquirePersonLease,
  limitedUntil,
  personLeaseKey,
  releasePersonLease,
  skipPerson,
  personWaitCheck,
  personWaitedOutKey,
  type BrokerDeps,
  type CredentialSecrets,
  type PersonLeaseResult,
} from "./credentials.js";

const RUN = "0f0e8c2a-4b1d-4c3e-9a7f-1234567890ab";
const OTHER_RUN = "1f0e8c2a-4b1d-4c3e-9a7f-1234567890ab";
const EXEC = "arn:aws:states:us-east-1:1:execution:review:a";
const OTHER_EXEC = "arn:aws:states:us-east-1:1:execution:review:b";
const USER = 583231;
const TOKEN = "sk-ant-oat01-PERSONAL-SECRET-abcdefghijklmnop";

/** An in-memory bucket with S3's conditional writes, and blind puts and deletes. */
function memoryStore() {
  const objects = new Map<string, { text: string; etag: string }>();
  let n = 0;
  const tag = () => `"${++n}"`;
  return {
    objects,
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
    async delete(key: string) {
      objects.delete(key);
    },
  };
}

function setup(
  options: {
    value?: string;
    exists?: boolean;
    deleting?: boolean;
    since?: Date;
    version?: string;
    /** When this same token was first stored (its `firstStored` tag). */
    firstStoredAt?: Date;
    limit?: number;
    /** The provider's harness and the stored credential's method: a Claude token by default. */
    kind?: { harness: "grok-build"; auth: "api-key" };
    sealFails?: boolean;
  } = {},
) {
  const store = memoryStore();
  const kms = fakeKms();
  const reads: string[] = [];
  const described: string[] = [];
  const secrets: CredentialSecrets = {
    async describe(secretId) {
      described.push(secretId);
      // The person's first account only.
      const exists = !/\/[2-5]$/.test(secretId) && (options.exists ?? true);
      return {
        exists,
        deleting: options.deleting ?? false,
        currentVersion: exists ? (options.version ?? "pv1") : undefined,
        currentSince: options.since ?? new Date(1_000_000),
        ...(options.firstStoredAt === undefined ? {} : { firstStoredAt: options.firstStoredAt }),
        auth: options.kind?.auth ?? "oauth-token",
      };
    },
    async read(secretId) {
      reads.push(secretId);
      return `${options.value ?? TOKEN}\n`;
    },
    async write() {
      throw new Error("A person's token is never written by the broker.");
    },
  };
  const audit: { event: string; fields: Record<string, unknown> }[] = [];
  const providerProblems: unknown[] = [];
  const personProblems: { userId: number; reason: string }[] = [];
  const clock = { now: 2_000_000 };
  let token = 0;
  const running = new Set([EXEC, OTHER_EXEC]);
  const deps: BrokerDeps = {
    store,
    secrets,
    executionRunning: async (arn) => running.has(arn),
    credentials: {},
    leaseTtlMs: 60_000,
    now: () => clock.now,
    newToken: () => `holder-${String(++token).padStart(16, "0")}`,
    random: () => 0,
    audit: (event, fields) => audit.push({ event, fields }),
    problem: (...args) => providerProblems.push(args),
    personal: {
      providers: {
        "claude-personal": {
          harness: options.kind?.harness ?? "claude-code",
          authMethods: [options.kind?.auth ?? "oauth-token"],
          concurrency: options.limit ?? 1,
        },
      },
      problem: (userId, _providerId, reason) => personProblems.push({ userId, reason }),
      seal: async (sealing, batch) => {
        if (options.sealFails === true)
          throw Object.assign(new Error("down"), { name: "KMSInternal" });
        return kmsSeal(kms, KMS_KEY)(sealing, batch);
      },
    },
  };
  return {
    deps,
    store,
    reads,
    described,
    audit,
    providerProblems,
    personProblems,
    clock,
    running,
    kms,
  };
}

const KMS_KEY = "arn:aws:kms:us-east-1:1:key/handoff";

/**
 * A stand-in for KMS: Encrypt keeps the plaintext and its context behind an opaque blob, and
 * Decrypt gives it back only for the same context, as KMS does.
 */
function fakeKms() {
  const sealed = new Map<string, { plaintext: string; context: Record<string, string> }>();
  const calls: { KeyId?: string | undefined; EncryptionContext?: Record<string, string> }[] = [];
  let n = 0;
  return {
    calls,
    async send(command: EncryptCommand) {
      calls.push({
        KeyId: command.input.KeyId,
        EncryptionContext: command.input.EncryptionContext ?? {},
      });
      const id = `blob-${++n}`;
      sealed.set(id, {
        plaintext: Buffer.from(command.input.Plaintext ?? new Uint8Array()).toString("utf8"),
        context: command.input.EncryptionContext ?? {},
      });
      return { CiphertextBlob: Buffer.from(id) };
    },
    /** The handed-over value: its key opened with KMS, then the payload with that key. */
    decrypt(body: string, batch: { runId: string; index: number }): string {
      const { ciphertext, context, sealed: payload } = parseKmsHandoff(body, batch);
      const entry = sealed.get(Buffer.from(ciphertext).toString("utf8"));
      if (entry === undefined || JSON.stringify(entry.context) !== JSON.stringify(context)) {
        throw new Error("InvalidCiphertextException");
      }
      return parseHandoffPayload(
        openHandoff(payload, entry.plaintext, { ...batch, providerId: context.provider }),
      ).value;
    },
  };
}

const acquire = (deps: BrokerDeps, runId = RUN, index = 0, executionArn = EXEC) =>
  acquirePersonLease(deps, {
    action: "acquire-person",
    userId: USER,
    providerId: "claude-personal",
    runId,
    index,
    executionArn,
  });

function held(result: PersonLeaseResult) {
  if ("none" in result) throw new Error(`no lease: ${result.none}`);
  return result;
}

/** What the state machine passes to release: the slot and holder, never the handoff's key. */
const slotOf = (lease: { slot: number | string; holder: string }) => ({
  slot: lease.slot,
  holder: lease.holder,
});

const output = (error?: string) =>
  JSON.stringify({
    version: 1,
    index: 0,
    ...(error === undefined ? { findings: [] } : { error }),
    transcriptKeys: [],
  });

describe("a PR author's own token (NIC-1230)", () => {
  it("leases it, and hands it over only sealed with KMS for this run, batch and person", async () => {
    const { deps, store, reads, audit, kms } = setup();
    const lease = held(await acquire(deps, RUN, 2));
    // Only their own secret, by numeric user ID.
    expect(reads).toEqual([`lgtmoose/person/${USER}/claude-personal`]);
    expect(store.objects.has(personLeaseKey(USER, 0))).toBe(true);
    expect(personLeaseKey(USER, 0).startsWith(PERSON_LEASE_PREFIX)).toBe(true);
    const sealed = store.objects.get(handoffKey(RUN, 2, "claude-personal"))!.text;
    expect(sealed).not.toContain(TOKEN);
    expect(kms.calls).toEqual([
      {
        KeyId: KMS_KEY,
        EncryptionContext: {
          run: RUN,
          batch: "2",
          person: String(USER),
          provider: "claude-personal",
        },
      },
    ]);
    expect(kms.decrypt(sealed, { runId: RUN, index: 2 })).toBe(TOKEN);
    // Nothing that opens it goes back to the state machine: no key at all.
    expect(lease).not.toHaveProperty("handoffKey");
    // The secret's version id is no secret: it tells a refresh stored over from one lost.
    expect(Object.keys(lease).sort()).toEqual(["holder", "slot", "versionId"]);
    // A handoff moved to another batch doesn't open there.
    expect(() => kms.decrypt(sealed, { runId: RUN, index: 3 })).toThrow();
    // The broker log names the person and the version: never the token or the key.
    expect(audit).toEqual([
      {
        event: "personal credential lease taken",
        fields: expect.objectContaining({
          credential: "person",
          userId: USER,
          runId: RUN,
          index: 2,
          slot: 0,
          versionId: "pv1",
        }),
      },
    ]);
    expect(JSON.stringify(audit)).not.toContain(TOKEN);
  });

  it("gives the slot back when the handoff can't be sealed or written", async () => {
    const { deps, store, audit } = setup({ sealFails: true });
    expect(await acquire(deps)).toEqual({
      none: expect.stringContaining("handoff couldn't"),
      limited: false,
      stored: true,
    });
    expect(store.objects.has(personLeaseKey(USER, 0))).toBe(false);
    expect(store.objects.has(handoffKey(RUN, 0, "claude-personal"))).toBe(false);
    expect(audit.at(-1)?.event).toBe("personal credential not used");
    // And a handoff write that fails gives it back too.
    const writing = setup();
    writing.deps.store.putText = async () => {
      throw Object.assign(new Error("denied"), { name: "AccessDenied" });
    };
    expect(await acquire(writing.deps)).toEqual({
      none: expect.stringContaining("AccessDenied"),
      limited: false,
      stored: true,
    });
    expect(writing.store.objects.has(personLeaseKey(USER, 0))).toBe(false);
  });

  it("puts the token in a cooldown at once after a plan limit, so the run's next batches skip it", async () => {
    const { deps, store, kms, clock } = setup({ limit: 2 });
    // Batch 0 runs on the token and hits the plan's limit.
    const first = held(await acquire(deps, RUN, 0));
    const result = await releasePersonLease(
      deps,
      {
        action: "release-person",
        providerId: "claude-personal",
        userId: USER,
        runId: RUN,
        index: 0,
        lease: slotOf(first),
      },
      output("plan_limit: usage limit reached"),
    );
    expect(result).toEqual({ fallback: true, reason: "plan_limit", limited: true });
    expect(JSON.parse(store.objects.get(personCooldownObject(USER))!.text)).toEqual({
      until: clock.now + DEFAULT_COOLDOWN_MS.plan_limit,
      reason: "plan_limit",
      holder: expect.any(String),
      versionId: "pv1",
      takenAt: 2_000_000,
    });
    // Batches 1 to 3 of the same run don't try it: straight to the chain, no secret read.
    for (const index of [1, 2, 3]) {
      expect(await acquire(deps, RUN, index)).toEqual({
        none: "cooling down after plan_limit",
        limited: true,
        stored: true,
      });
    }
    expect(kms.calls).toHaveLength(1);
    // Once the cooldown is over, it's tried again.
    clock.now += DEFAULT_COOLDOWN_MS.plan_limit;
    held(await acquire(deps, RUN, 4));
  });

  it("ends a Claude plan limit's cooldown at the reset its message states (NIC-1471)", async () => {
    const { deps, store, clock } = setup({ limit: 2 });
    clock.now = Date.parse("2026-12-01T23:04:00.000Z");
    const first = held(await acquire(deps, RUN, 0));
    await releasePersonLease(
      deps,
      {
        action: "release-person",
        providerId: "claude-personal",
        userId: USER,
        runId: RUN,
        index: 0,
        lease: slotOf(first),
      },
      output(
        "plan_limit: Claude Code stopped: You've hit your 5-hour limit · resets 11:50pm (UTC)",
      ),
    );
    expect(JSON.parse(store.objects.get(personCooldownObject(USER))!.text)).toMatchObject({
      until: Date.parse("2026-12-01T23:50:00.000Z") + PLAN_RESET_MARGIN_MS,
      reason: "plan_limit",
    });
  });

  it("keeps a Grok Build credential out for the days its limit states (NIC-2616)", async () => {
    const { deps, store, reads, clock } = setup({
      limit: 2,
      kind: { harness: "grok-build", auth: "api-key" },
      value: "key_0123456789abcdef0123456789abcdef",
    });
    const DAY = 24 * 60 * 60_000;
    const start = clock.now;
    // Two batches of the run on it at once: both hit the limit, a minute apart.
    const leases = [held(await acquire(deps, RUN, 0)), held(await acquire(deps, RUN, 1))];
    for (const [index, lease] of leases.entries()) {
      const result = await releasePersonLease(
        deps,
        {
          action: "release-person",
          providerId: "claude-personal",
          userId: USER,
          runId: RUN,
          index,
          lease: slotOf(lease),
        },
        output(
          "plan_limit: agent stopped: ActionRequiredError: Weekly usage limit reached. It resets in 5 days. Buy credits to keep going now.",
        ),
      );
      expect(result).toEqual({ fallback: true, reason: "plan_limit", limited: true });
      clock.now += 60_000;
    }
    const until = start + 60_000 + 5 * DAY + PLAN_RESET_MARGIN_MS;
    const read = reads.length;
    // Four days on, the next review doesn't start on it, and says until when it waits.
    clock.now = start + 4 * DAY;
    expect(await acquire(deps, OTHER_RUN, 0, OTHER_EXEC)).toEqual({
      none: "cooling down after plan_limit",
      limited: true,
      stored: true,
    });
    expect(reads).toHaveLength(read);
    const text = { getText: async (key: string) => store.objects.get(key)?.text };
    const person = { userId: USER, providers: ["claude-personal"] };
    expect(await limitedUntil(text, person, clock.now, undefined)).toEqual(new Date(until));
    clock.now = until;
    held(await acquire(deps, OTHER_RUN, 0, OTHER_EXEC));
  });

  describe("storing the credential again ends its cooldown (NIC-2564)", () => {
    const NOW = Date.parse("2026-12-26T14:00:00.000Z");
    const DAY = 24 * 3_600_000;
    const LIMIT = "plan_limit: Weekly limit reached ∙ resets Dec 29, 9am (UTC)";
    const UNTIL = Date.parse("2026-12-29T09:00:00.000Z") + PLAN_RESET_MARGIN_MS;
    type Options = NonNullable<Parameters<typeof setup>[0]>;
    const at = (options: Options) => {
      const s = setup(options);
      s.clock.now = NOW;
      const release = (
        lease: { slot: number | string; holder: string },
        index: number,
        error = LIMIT,
      ) =>
        releasePersonLease(
          s.deps,
          {
            action: "release-person",
            providerId: "claude-personal",
            userId: USER,
            runId: RUN,
            index,
            lease: slotOf(lease),
          },
          output(error),
        );
      const cooldown = () => {
        const object = s.store.objects.get(personCooldownObject(USER));
        return object === undefined ? undefined : JSON.parse(object.text);
      };
      // The control task's view of the same secret, for the review's summary.
      const says = (state: { currentVersion?: string; currentSince?: Date } | "none" | Error) =>
        limitedUntil(
          { getText: async (key) => s.store.objects.get(key)?.text },
          { userId: USER, providers: ["claude-personal"] },
          s.clock.now,
          {
            // Their only account.
            current: async (_user, _id, account = 1) => {
              if (state instanceof Error) throw state;
              return account === 1 ? state : "none";
            },
          },
        );
      return { ...s, release, cooldown, says };
    };

    it("uses a new token at once, and names no wait for it", async () => {
      const options: Options = { version: "pv1" };
      const s = at(options);
      await s.release(held(await acquire(s.deps, RUN, 0)), 0);
      expect(s.cooldown()).toMatchObject({ until: UNTIL, versionId: "pv1", takenAt: NOW });
      expect(await acquire(s.deps, RUN, 1)).toMatchObject({ limited: true, stored: true });
      expect((await s.says({ currentVersion: "pv1" }))?.getTime()).toBe(UNTIL);
      options.version = "pv2";
      expect(await s.says({ currentVersion: "pv2" })).toBeUndefined();
      // The new one's own limit then counts, though it ends sooner than the old one's.
      const second = held(await acquire(s.deps, RUN, 1));
      await s.release(second, 1, "plan_limit: Weekly limit reached ∙ resets Dec 27, 9am (UTC)");
      expect(s.cooldown()).toMatchObject({
        until: UNTIL - 2 * DAY,
        versionId: "pv2",
      });
      expect(await acquire(s.deps, RUN, 2)).toMatchObject({ limited: true });
    });

    it("uses the same token stored again, whose version is the same under docker compose", async () => {
      const options: Options = { since: new Date(NOW - DAY) };
      const s = at(options);
      await s.release(held(await acquire(s.deps, RUN, 0)), 0);
      expect(await acquire(s.deps, RUN, 1)).toMatchObject({ limited: true });
      expect((await s.says({ currentSince: options.since! }))?.getTime()).toBe(UNTIL);
      options.since = new Date(NOW + 1000);
      expect(await s.says({ currentSince: options.since })).toBeUndefined();
      held(await acquire(s.deps, RUN, 1));
    });

    it("holds a token stored while its lease was taken for its own limit", async () => {
      const options: Options = { version: "pv1" };
      const s = at(options);
      // Stored after the secret was described, before it was read.
      s.deps.secrets.readCurrent = async () => {
        options.version = "pv2";
        options.since = new Date(NOW + 1000);
        s.clock.now = NOW + 2000;
        return { value: TOKEN, versionId: "pv2" };
      };
      await s.release(held(await acquire(s.deps, RUN, 0)), 0);
      expect(s.cooldown()).toMatchObject({ until: UNTIL, versionId: "pv2" });
      expect(await acquire(s.deps, RUN, 1)).toMatchObject({ limited: true });
    });

    it("doesn't put a new token on hold for a limit the old one reports afterwards", async () => {
      const options: Options = { version: "pv1", limit: 2 };
      const s = at(options);
      const old = held(await acquire(s.deps, RUN, 0));
      options.version = "pv2";
      await s.release(old, 0);
      expect(s.cooldown()).toBeUndefined();
      held(await acquire(s.deps, RUN, 1));
    });

    it("uses one added after it was removed, and names no wait for one that's gone", async () => {
      const options: Options = { version: "pv1", limit: 2 };
      const s = at(options);
      const first = held(await acquire(s.deps, RUN, 0));
      const late = held(await acquire(s.deps, RUN, 1));
      await s.release(first, 0);
      options.exists = false;
      expect(await acquire(s.deps, RUN, 2)).toMatchObject({ none: "none stored", stored: false });
      expect(await s.says("none")).toBeUndefined();
      // A limit reported while there's none doesn't hold the next one either.
      await s.release(late, 1);
      options.exists = true;
      options.version = "pv3";
      held(await acquire(s.deps, RUN, 2));
    });

    it("keeps the wait when the credential can't be described, and one from before versions were recorded", async () => {
      const options: Options = { version: "pv1" };
      const s = at(options);
      const body = JSON.stringify({ until: UNTIL, reason: "plan_limit", holder: "h" });
      await s.store.putText(personCooldownObject(USER), body);
      expect(await acquire(s.deps, RUN, 0)).toMatchObject({ limited: true });
      expect((await s.says({ currentVersion: "pv1" }))?.getTime()).toBe(UNTIL);
      expect((await s.says(new Error("throttled")))?.getTime()).toBe(UNTIL);
      s.deps.secrets.describe = async () => {
        throw new Error("throttled");
      };
      expect(await acquire(s.deps, RUN, 0)).toMatchObject({ limited: true, stored: true });
    });
  });

  describe("the post step's record of a personal Claude plan limit (NIC-1473)", () => {
    /** Releases a lease on a plan limit, then runs post's cooldown step on the same bucket. */
    async function limitThenPost(
      error: string,
      harness: "claude-code" | "codex" | "grok-build" = "claude-code",
    ): Promise<{ until: number; released: number }> {
      const { deps, store, clock } = setup();
      clock.now = Date.parse("2026-12-01T23:04:00.000Z");
      const lease = held(await acquire(deps));
      deps.personal!.providers["claude-personal"]!.harness = harness;
      await releasePersonLease(
        deps,
        {
          action: "release-person",
          providerId: "claude-personal",
          userId: USER,
          runId: RUN,
          index: 0,
          lease: slotOf(lease),
        },
        output(error),
      );
      const cooled: Date[] = [];
      const control = {
        store: { getText: async (key: string) => store.objects.get(key)?.text },
        runs: {
          personCooldowns: {
            cooledUntil: async () => new Map(),
            coolDown: async (_key: string, until: Date) => {
              cooled.push(until);
            },
          },
        },
        providers: { "claude-personal": { harness, auth: "oauth-token" } },
        log: () => undefined,
      } as unknown as ControlDeps;
      await coolDownPeople(control, RUN, [
        {
          position: 0,
          credential: { kind: "person", userId: USER },
          outcome: "fell_back",
          reason: "plan_limit",
          at: new Date(clock.now).toISOString(),
        },
      ]);
      expect(cooled).toHaveLength(1);
      return { until: cooled[0]!.getTime(), released: clock.now };
    }

    it("ends it at the reset the broker read from the limit message", async () => {
      const { until } = await limitThenPost(
        "plan_limit: Claude Code stopped: You've hit your 5-hour limit · resets 4am (UTC)",
      );
      expect(until).toBe(Date.parse("2026-12-02T04:00:00.000Z") + PLAN_RESET_MARGIN_MS);
    });

    it("keeps the default hour for a limit message with no reset it can read", async () => {
      const { until, released } = await limitThenPost(
        "plan_limit: Claude Code stopped: You've hit your limit · resets Nov 18, 10am",
      );
      expect(until).toBe(released + DEFAULT_COOLDOWN_MS.plan_limit);
    });

    it("ends a Grok Build one at the broker's end too (NIC-2616)", async () => {
      const { until, released } = await limitThenPost(
        "plan_limit: agent stopped: ActionRequiredError: Weekly usage limit reached. It resets in 5 days.",
        "grok-build",
      );
      expect(until).toBe(released + 5 * 24 * 60 * 60_000 + PLAN_RESET_MARGIN_MS);
    });

    it("leaves another harness's plan limit at the default hour", async () => {
      const { until, released } = await limitThenPost(
        "plan_limit: Claude Code stopped: You've hit your 5-hour limit · resets 4am (UTC)",
        "codex",
      );
      expect(until).toBe(released + DEFAULT_COOLDOWN_MS.plan_limit);
    });
  });

  it("uses the provider chain when the author stored no token, or it's being deleted", async () => {
    for (const options of [{ exists: false }, { deleting: true }]) {
      const { deps, store, reads, audit } = setup(options);
      expect(await acquire(deps)).toEqual({
        none: expect.any(String),
        limited: false,
        stored: false,
      });
      expect(reads).toEqual([]);
      expect([...store.objects.keys()].filter((key) => key.startsWith(HANDOFF_PREFIX))).toEqual([]);
      expect(audit[0]?.event).toBe("personal credential not used");
    }
  });

  it("flags a token that's stored but can't be read, rather than falling back silently", async () => {
    const { deps, reads, audit, personProblems, providerProblems } = setup();
    const message =
      "/secrets/person/lgtmoose__person__583231 is there but this process (uid 10001) can't read it (EACCES): chown 10001 it and its directory.";
    deps.secrets.describe = async () => {
      throw Object.assign(new Error(message), { name: "SecretUnreadable" });
    };
    expect(await acquire(deps)).toEqual({
      none: "its secret is stored but can't be read",
      limited: false,
      stored: true,
    });
    expect(reads).toEqual([]);
    expect(personProblems).toEqual([{ userId: USER, reason: message }]);
    expect(providerProblems).toEqual([]);
    expect(audit.at(-1)?.fields).toMatchObject({
      reason: "its secret is stored but can't be read",
    });
    // Any other failure is still the generic reason, and flags nobody. It may be stored, so
    // under "wait" the batch doesn't skip to the next personal provider.
    const other = setup();
    other.deps.secrets.describe = async () => {
      throw Object.assign(new Error("boom"), { name: "EIO" });
    };
    expect(await acquire(other.deps)).toEqual({
      none: "its secret couldn't be described (EIO)",
      limited: false,
      stored: true,
    });
    expect(other.personProblems).toEqual([]);
  });

  it("refuses a stored value that isn't a Claude token, and flags it for that person only", async () => {
    const { deps, store, personProblems, providerProblems } = setup({
      value: "sk-ant-api03-not-a-plan-token",
    });
    expect(await acquire(deps)).toEqual({
      none: "not a oauth-token credential",
      limited: false,
      stored: true,
    });
    expect(store.objects.has(personLeaseKey(USER, 0))).toBe(false);
    expect(store.objects.has(handoffKey(RUN, 0, "claude-personal"))).toBe(false);
    expect(personProblems).toEqual([{ userId: USER, reason: expect.stringContaining("isn't") }]);
    expect(providerProblems).toEqual([]);
  });

  it("takes a removal's tombstone as no token, flagging nothing (NIC-1231)", async () => {
    const { deps, store, personProblems, providerProblems } = setup({
      value: PERSON_TOKEN_TOMBSTONE,
    });
    expect(await acquire(deps)).toEqual({
      none: "none stored (removed)",
      limited: false,
      stored: false,
    });
    expect(store.objects.has(personLeaseKey(USER, 0))).toBe(false);
    expect(store.objects.has(handoffKey(RUN, 0, "claude-personal"))).toBe(false);
    expect(personProblems).toEqual([]);
    expect(providerProblems).toEqual([]);
  });

  it("never warns that a tombstone expires soon, however old the secret", async () => {
    // Removed, restored by a store that then failed: tombstoned and unscheduled, 340 days old.
    const { deps, clock, personProblems } = setup({
      value: PERSON_TOKEN_TOMBSTONE,
      since: new Date(0),
    });
    clock.now = 340 * 24 * 3600 * 1000;
    expect(await acquire(deps)).toEqual({
      none: "none stored (removed)",
      limited: false,
      stored: false,
    });
    expect(personProblems).toEqual([]);
  });

  it("flags a token stored 330 days ago or more for that person, and still uses it", async () => {
    const { deps, clock, personProblems, providerProblems } = setup({ since: new Date(0) });
    clock.now = OAUTH_TOKEN_WARN_AFTER_MS;
    held(await acquire(deps));
    expect(personProblems).toEqual([{ userId: USER, reason: expect.stringContaining("year") }]);
    expect(providerProblems).toEqual([]);
  });

  it("counts a token's age from when it was first stored, not from storing it again", async () => {
    // Stored again just now, but first stored 330 days ago: flagged.
    const again = setup({ since: new Date(OAUTH_TOKEN_WARN_AFTER_MS), firstStoredAt: new Date(0) });
    again.clock.now = OAUTH_TOKEN_WARN_AFTER_MS;
    held(await acquire(again.deps));
    expect(again.personProblems).toEqual([
      { userId: USER, reason: expect.stringContaining("year") },
    ]);
    // A new token, stored just now: not flagged, whatever the version's date.
    const fresh = setup({ since: new Date(0), firstStoredAt: new Date(OAUTH_TOKEN_WARN_AFTER_MS) });
    fresh.clock.now = OAUTH_TOKEN_WARN_AFTER_MS;
    held(await acquire(fresh.deps));
    expect(fresh.personProblems).toEqual([]);
  });

  it("is busy while the person's slot is held, and takes over a stale one, deleting its handoff", async () => {
    const { deps, store, running } = setup();
    held(await acquire(deps, OTHER_RUN, 1, OTHER_EXEC));
    expect(store.objects.has(handoffKey(OTHER_RUN, 1, "claude-personal"))).toBe(true);
    await expect(acquire(deps)).rejects.toBeInstanceOf(CredentialBusyError);
    // Its execution stopped: the slot is free, and its unread handoff goes.
    running.delete(OTHER_EXEC);
    held(await acquire(deps));
    expect(store.objects.has(handoffKey(OTHER_RUN, 1, "claude-personal"))).toBe(false);
    expect(store.objects.has(handoffKey(RUN, 0, "claude-personal"))).toBe(true);
  });

  it("refuses an acquire or a release that names no provider", async () => {
    // A state machine from before per-provider keys, in flight across the upgrade: refused, and
    // its batch falls back.
    const { deps, store } = setup();
    await expect(
      acquirePersonLease(deps, {
        action: "acquire-person",
        userId: USER,
        runId: RUN,
        index: 0,
        executionArn: EXEC,
      } as never),
    ).rejects.toThrow();
    await expect(
      releasePersonLease(
        deps,
        {
          action: "release-person",
          userId: USER,
          runId: RUN,
          index: 0,
          lease: { slot: 0, holder: "h".repeat(16) },
        } as never,
        output(),
      ),
    ).rejects.toThrow();
    expect(
      [...store.objects.keys()].filter((key) => key.startsWith("credentials/handoffs/")),
    ).toEqual([]);
  });

  it("takes over a stale slot without deleting another provider's handoff for that batch", async () => {
    const { deps, store, running } = setup();
    held(await acquire(deps, OTHER_RUN, 1, OTHER_EXEC));
    // The stale batch also holds a lease on another personal provider.
    store.objects.set(handoffKey(OTHER_RUN, 1, "codex"), { text: "codex's", etag: '"c"' });
    running.delete(OTHER_EXEC);
    held(await acquire(deps));
    expect(store.objects.has(handoffKey(OTHER_RUN, 1, "claude-personal"))).toBe(false);
    expect(store.objects.get(handoffKey(OTHER_RUN, 1, "codex"))?.text).toBe("codex's");
  });

  it("still takes over, and can give back, a stale slot whose old handoff can't be deleted", async () => {
    const { deps, store, running, audit } = setup();
    held(await acquire(deps, OTHER_RUN, 1, OTHER_EXEC));
    running.delete(OTHER_EXEC);
    const staleKey = handoffKey(OTHER_RUN, 1, "claude-personal");
    const remove = store.delete.bind(store);
    store.delete = async (key: string) => {
      if (key === staleKey) throw Object.assign(new Error("denied"), { name: "AccessDenied" });
      return remove(key);
    };
    const lease = held(await acquire(deps));
    expect(store.objects.has(handoffKey(RUN, 0, "claude-personal"))).toBe(true);
    expect(audit).toContainEqual({
      event: "stale credential handoff not deleted",
      fields: {
        credential: "person",
        userId: USER,
        providerId: "claude-personal",
        runId: OTHER_RUN,
        index: 1,
        error: "AccessDenied",
      },
    });
    expect(JSON.stringify(audit)).not.toContain(TOKEN);
    // The new lease isn't stuck: it gives back as usual, and the slot is free for the next run.
    await releasePersonLease(
      deps,
      {
        action: "release-person",
        providerId: "claude-personal",
        userId: USER,
        runId: RUN,
        index: 0,
        lease: slotOf(lease),
      },
      output(),
    );
    expect(store.objects.has(personLeaseKey(USER, 0))).toBe(false);
    held(await acquire(deps, OTHER_RUN, 2, OTHER_EXEC));
  });

  it("gives the lease back, deletes any handoff left and records the batch as reviewed", async () => {
    const { deps, store, audit } = setup();
    const lease = held(await acquire(deps));
    const result = await releasePersonLease(
      deps,
      {
        action: "release-person",
        providerId: "claude-personal",
        userId: USER,
        runId: RUN,
        index: 0,
        lease: slotOf(lease),
      },
      output(),
    );
    expect(result).toEqual({ fallback: false, reason: "reviewed", limited: false });
    expect(store.objects.has(handoffKey(RUN, 0, "claude-personal"))).toBe(false);
    expect(store.objects.has(personLeaseKey(USER, 0))).toBe(false);
    const record = parseAttempt(store.objects.get(runKeys(RUN).batchAttempt(0, 0))?.text);
    expect(record).toMatchObject({
      position: 0,
      credential: { kind: "person", userId: USER, versionId: "pv1" },
      outcome: "reviewed",
    });
    expect(audit.at(-1)).toMatchObject({
      event: "personal credential lease given back",
      fields: { userId: USER, held: true, versionId: "pv1", outcome: "reviewed" },
    });
  });

  it("keeps a shallow answer's usage on the attempt's record (NIC-1467)", async () => {
    const { deps, store } = setup();
    const lease = held(await acquire(deps));
    const usage = { inputTokens: 900, outputTokens: 80, costUsd: 0.04 };
    await releasePersonLease(
      deps,
      {
        action: "release-person",
        providerId: "claude-personal",
        userId: USER,
        runId: RUN,
        index: 0,
        lease: slotOf(lease),
      },
      JSON.stringify({ ...(JSON.parse(output("shallow: no read")) as object), usage }),
    );
    expect(parseAttempt(store.objects.get(runKeys(RUN).batchAttempt(0, 0))?.text)).toMatchObject({
      outcome: "fell_back",
      reason: "shallow",
      usage,
    });
  });

  it("falls back to the provider chain on a plan limit, a rate limit or an auth refusal, and says why", async () => {
    for (const kind of ["plan_limit", "rate_limit", "auth"]) {
      const { deps, store, personProblems, providerProblems } = setup();
      const lease = held(await acquire(deps));
      const result = await releasePersonLease(
        deps,
        {
          action: "release-person",
          providerId: "claude-personal",
          userId: USER,
          runId: RUN,
          index: 0,
          lease: slotOf(lease),
        },
        output(`${kind}: Claude said no`),
      );
      // A limit passes with time, so a batch told to wait does. A refused credential won't get
      // better by waiting: it moves on, as with none stored.
      expect(result).toEqual({ fallback: true, reason: kind, limited: kind !== "auth" });
      // Each cools down, so the run's next batches skip it; an auth one isn't limited either.
      const next = await acquire(deps, RUN, 1);
      expect(next).toEqual({
        none: `cooling down after ${kind}`,
        limited: kind !== "auth",
        stored: true,
      });
      expect(parseAttempt(store.objects.get(runKeys(RUN).batchAttempt(0, 0))?.text)).toMatchObject({
        outcome: "fell_back",
        reason: kind,
      });
      // A refused token is flagged for that person, never as the shared provider's problem.
      expect(personProblems.length).toBe(kind === "auth" ? 1 : 0);
      expect(providerProblems).toEqual([]);
    }
  });

  it("falls back after a failed task, and records a slot that never came free", async () => {
    const { deps, store } = setup();
    const lease = held(await acquire(deps));
    expect(
      await releasePersonLease(
        deps,
        {
          action: "release-person",
          providerId: "claude-personal",
          userId: USER,
          runId: RUN,
          index: 0,
          lease: slotOf(lease),
          failed: true,
        },
        undefined,
      ),
    ).toEqual({ fallback: true, reason: "attempt failed", limited: false });
    await skipPerson(deps, {
      action: "skip-person",
      providerId: "claude-personal",
      userId: USER,
      runId: RUN,
      index: 1,
      reason: "busy",
    });
    expect(parseAttempt(store.objects.get(runKeys(RUN).batchAttempt(1, 0))?.text)).toMatchObject({
      credential: { kind: "person", userId: USER },
      outcome: "fell_back",
      reason: "busy",
    });
  });

  describe("a failed task's output (NIC-2470)", () => {
    const failedRelease = async (
      stored: { text: string; modifiedAt?: number } | (() => Promise<never>),
      before?: (s: ReturnType<typeof setup>) => void,
    ) => {
      const s = setup();
      const lease = held(await acquire(s.deps));
      before?.(s);
      const release = () =>
        releasePersonLease(
          s.deps,
          {
            action: "release-person",
            providerId: "claude-personal",
            userId: USER,
            runId: RUN,
            index: 0,
            lease: slotOf(lease),
            failed: true,
          },
          typeof stored === "function" ? stored : async () => stored,
        );
      const cooldown = () => {
        const object = s.store.objects.get(personCooldownObject(USER));
        return object === undefined ? undefined : JSON.parse(object.text);
      };
      const lost = () => !s.store.objects.has(personLeaseKey(USER, 0));
      return { ...s, lease, release, cooldown, lost };
    };
    const FAILED = { fallback: true, reason: "attempt failed", limited: false };
    const LEASED_AT = 2_000_000;

    it.each(["rate_limit", "plan_limit", "auth"] as const)(
      "cools the credential down for its own %s, and stays a failed attempt",
      async (kind) => {
        const s = await failedRelease({
          text: output(`${kind}: x`),
          modifiedAt: LEASED_AT + 1_000,
        });
        expect(await s.release()).toEqual(FAILED);
        expect(s.cooldown()).toEqual({
          until: LEASED_AT + DEFAULT_COOLDOWN_MS[kind],
          reason: kind,
          holder: s.lease.holder,
          versionId: "pv1",
          takenAt: LEASED_AT,
        });
        expect(s.lost()).toBe(true);
        expect(s.personProblems).toEqual([]);
        const record = parseAttempt(s.store.objects.get(runKeys(RUN).batchAttempt(0, 0))?.text);
        expect(record).toMatchObject({ outcome: "fell_back", reason: "attempt failed" });
        expect(record).not.toHaveProperty("usage");
      },
    );

    it.each([
      ["an earlier attempt's", { text: output("rate_limit: x"), modifiedAt: LEASED_AT - 1_000 }],
      ["one with no write time", { text: output("rate_limit: x") }],
      ["its own review", { text: output(), modifiedAt: LEASED_AT + 1_000 }],
      ["one it can't read", () => Promise.reject(new Error("throttled"))],
    ])("gives the lease back with no cooldown for %s", async (_, stored) => {
      const s = await failedRelease(stored);
      expect(await s.release()).toEqual(FAILED);
      expect(s.cooldown()).toBeUndefined();
      expect(s.lost()).toBe(true);
    });

    it("doesn't cool it down when another batch has the slot by then", async () => {
      const s = await failedRelease(
        { text: output("rate_limit: x"), modifiedAt: LEASED_AT + 1_000 },
        ({ store }) => store.objects.delete(personLeaseKey(USER, 0)),
      );
      expect(await s.release()).toEqual(FAILED);
      expect(s.cooldown()).toBeUndefined();
    });

    it("keeps the lease for its retries until the cooldown is stored", async () => {
      const s = await failedRelease({
        text: output("rate_limit: x"),
        modifiedAt: LEASED_AT + 1_000,
      });
      const create = s.store.createText.bind(s.store);
      s.store.createText = async () => {
        throw new Error("throttled");
      };
      await expect(s.release()).rejects.toThrow();
      const kept = JSON.parse(s.store.objects.get(personLeaseKey(USER, 0))!.text);
      expect(kept.expiresAt).toBe(LEASED_AT + PERSON_UNSETTLED_HOLD_MS);
      expect(kept).not.toHaveProperty("handedOver");
      s.store.createText = create;
      expect(await s.release()).toEqual(FAILED);
      expect(s.cooldown()).toMatchObject({ reason: "rate_limit" });
      expect(s.lost()).toBe(true);
    });
  });

  it("never shortens a cooldown: a rate limit after a plan limit leaves the hour", async () => {
    const { deps, store, clock } = setup({ limit: 2 });
    const first = held(await acquire(deps, RUN, 0));
    const second = held(await acquire(deps, RUN, 1));
    const release = (lease: PersonLeaseResult, index: number, error: string) =>
      releasePersonLease(
        deps,
        {
          action: "release-person",
          providerId: "claude-personal",
          userId: USER,
          runId: RUN,
          index,
          lease: slotOf(held(lease)),
        },
        output(error),
      );
    await release(first, 0, "plan_limit: usage limit reached");
    const planUntil = clock.now + DEFAULT_COOLDOWN_MS.plan_limit;
    clock.now += 1_000;
    await release(second, 1, "rate_limit: slow down");
    expect(JSON.parse(store.objects.get(personCooldownObject(USER))!.text)).toEqual({
      until: planUntil,
      reason: "plan_limit",
      holder: expect.any(String),
      versionId: "pv1",
      takenAt: 2_000_000,
    });
  });

  it("writes the cooldown conditionally, never over a longer one another release wrote meanwhile", async () => {
    const { deps, store, clock } = setup();
    const lease = held(await acquire(deps));
    // Another release's longer cooldown (a plan limit's hour) lands between this one's read and
    // its write: this one's ten minutes must not replace it.
    const replace = store.replaceText.bind(store);
    let raced = false;
    store.replaceText = async (key, body, etag) => {
      if (key === personCooldownObject(USER) && !raced) {
        raced = true;
        store.objects.set(key, {
          text: JSON.stringify({
            until: clock.now + DEFAULT_COOLDOWN_MS.plan_limit,
            reason: "plan_limit",
          }),
          etag: '"other"',
        });
      }
      return replace(key, body, etag);
    };
    store.objects.set(personCooldownObject(USER), {
      text: JSON.stringify({ until: 0, reason: "" }),
      etag: '"empty"',
    });
    await releasePersonLease(
      deps,
      {
        action: "release-person",
        providerId: "claude-personal",
        userId: USER,
        runId: RUN,
        index: 0,
        lease: slotOf(lease),
      },
      output("auth: token revoked"),
    );
    expect(raced).toBe(true);
    expect(JSON.parse(store.objects.get(personCooldownObject(USER))!.text)).toEqual({
      until: clock.now + DEFAULT_COOLDOWN_MS.plan_limit,
      reason: "plan_limit",
    });
  });

  it("records the attempt last, so a release that fails after a review leaves no record", async () => {
    const { deps, store } = setup();
    const lease = held(await acquire(deps));
    store.deleteIfMatch = async () => {
      throw Object.assign(new Error("throttled"), { name: "SlowDown" });
    };
    await expect(
      releasePersonLease(
        deps,
        {
          action: "release-person",
          providerId: "claude-personal",
          userId: USER,
          runId: RUN,
          index: 0,
          lease: slotOf(lease),
        },
        output(),
      ),
    ).rejects.toThrow("throttled");
    // No "reviewed" record at position 0: when the chain then reviews the batch, its record is
    // the one read, and the provider's cost counts.
    expect(store.objects.has(runKeys(RUN).batchAttempt(0, 0))).toBe(false);
  });

  it("still cleans up and records when its lease is already gone and the batch left no output", async () => {
    const { deps, store } = setup();
    const lease = held(await acquire(deps));
    const event = {
      action: "release-person" as const,
      providerId: "claude-personal",
      userId: USER,
      runId: RUN,
      index: 0,
      lease: slotOf(lease),
    };
    // The first release gave the lease back, then the Lambda was retried; the task wrote nothing.
    await releasePersonLease(deps, event, output("plan_limit: usage limit reached"));
    store.objects.set(handoffKey(RUN, 0, "claude-personal"), { text: "left over", etag: '"x"' });
    store.objects.delete(personCooldownObject(USER));
    expect(store.objects.has(personLeaseKey(USER, 0))).toBe(false);
    expect(await releasePersonLease(deps, event, undefined)).toEqual({
      fallback: true,
      reason: "no output",
      limited: false,
    });
    // The handoff still goes, and the attempt is still recorded.
    expect(store.objects.has(handoffKey(RUN, 0, "claude-personal"))).toBe(false);
    expect(parseAttempt(store.objects.get(runKeys(RUN).batchAttempt(0, 0))?.text)).toMatchObject({
      outcome: "fell_back",
      reason: "no output",
    });
  });

  it("doesn't let a lease that was taken over give back the new holder's", async () => {
    const { deps, store, running } = setup();
    const stale = held(await acquire(deps, OTHER_RUN, 1, OTHER_EXEC));
    running.delete(OTHER_EXEC);
    held(await acquire(deps));
    await releasePersonLease(
      deps,
      {
        action: "release-person",
        providerId: "claude-personal",
        userId: USER,
        runId: OTHER_RUN,
        index: 1,
        lease: slotOf(stale),
      },
      output(),
    );
    expect(store.objects.has(personLeaseKey(USER, 0))).toBe(true);
  });

  it("refuses anything but a numeric user ID, and needs personal tokens on", async () => {
    const { deps } = setup();
    for (const userId of [0, -1, 1.5, "583231"]) {
      await expect(
        acquirePersonLease(deps, {
          action: "acquire-person",
          providerId: "claude-personal",
          userId: userId as number,
          runId: RUN,
          index: 0,
          executionArn: EXEC,
        }),
      ).rejects.toThrow();
    }
    const off: BrokerDeps = { ...deps };
    delete off.personal;
    await expect(acquire(off)).rejects.toThrow("Personal credentials aren't on");
  });
});

describe("the run-wide wait on a person's credentials", () => {
  const check = (round: number, index = 0) => ({
    action: "wait-check" as const,
    userId: USER,
    providers: ["claude-personal", "codex"],
    runId: RUN,
    index,
    round,
    rounds: 14,
  });

  it("lets a batch wait until its last round, then records the wait spent for the run", async () => {
    const { deps, store, audit } = setup();
    expect(await personWaitCheck(deps, check(0))).toEqual({ wait: true });
    expect(await personWaitCheck(deps, check(12))).toEqual({ wait: true });
    expect(await personWaitCheck(deps, check(13))).toEqual({ wait: false });
    for (const providerId of ["claude-personal", "codex"]) {
      expect(store.objects.has(personWaitedOutKey(USER, providerId, RUN))).toBe(true);
    }
    expect(audit.map((entry) => entry.event)).toContain(
      "personal credentials waited out for this run",
    );
    // Later batches of the run don't wait, even in their first round.
    expect(await personWaitCheck(deps, check(0, 5))).toEqual({ wait: false });
    // Another run's batches still do.
    expect(await personWaitCheck(deps, { ...check(0), runId: OTHER_RUN })).toEqual({ wait: true });
  });

  it("keeps the marker under its own prefix, which only the broker reaches and the bucket expires", () => {
    expect(personWaitedOutKey(USER, "codex", RUN)).toBe(
      `${PERSON_LEASE_PREFIX}waited/${USER}/codex/${RUN}.json`,
    );
    expect(personWaitedOutKey(USER, "codex", RUN).startsWith(PERSON_WAITED_PREFIX)).toBe(true);
    // Never beside a lease or a cooldown, which the expiry must not touch.
    for (const key of [personLeaseKey(USER, 0, "codex"), personCooldownObject(USER, "codex")]) {
      expect(key.startsWith(PERSON_WAITED_PREFIX)).toBe(false);
    }
    expect(personLeaseKey(USER, 0).startsWith(PERSON_WAITED_PREFIX)).toBe(false);
    expect(() => personWaitedOutKey(USER, "codex", "../x")).toThrow();
    expect(() => personWaitedOutKey(USER, "../x", RUN)).toThrow();
  });
});
