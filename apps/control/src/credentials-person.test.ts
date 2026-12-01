import { HANDOFF_PREFIX, handoffKey, openHandoff, parseAttempt, runKeys } from "@lgtmoose/pipeline";
import { describe, expect, it } from "vitest";
import {
  CredentialBusyError,
  OAUTH_TOKEN_WARN_AFTER_MS,
  PERSON_LEASE_PREFIX,
  acquirePersonLease,
  personLeaseKey,
  releasePersonLease,
  skipPerson,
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
  options: { value?: string; exists?: boolean; deleting?: boolean; since?: Date } = {},
) {
  const store = memoryStore();
  const reads: string[] = [];
  const described: string[] = [];
  const secrets: CredentialSecrets = {
    async describe(secretId) {
      described.push(secretId);
      const exists = options.exists ?? true;
      return {
        exists,
        deleting: options.deleting ?? false,
        currentVersion: exists ? "pv1" : undefined,
        currentSince: options.since ?? new Date(1_000_000),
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
    personal: { limit: 1, problem: (userId, reason) => personProblems.push({ userId, reason }) },
  };
  return { deps, store, reads, described, audit, providerProblems, personProblems, clock, running };
}

const acquire = (deps: BrokerDeps, runId = RUN, index = 0, executionArn = EXEC) =>
  acquirePersonLease(deps, { action: "acquire-person", userId: USER, runId, index, executionArn });

function held(result: PersonLeaseResult) {
  if ("none" in result) throw new Error(`no lease: ${result.none}`);
  return result;
}

/** What the state machine passes to release: the slot and holder, never the handoff's key. */
const slotOf = (lease: { slot: number; holder: string }) => ({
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
  it("leases it, and hands it over only sealed, by the batch's handoff and a key", async () => {
    const { deps, store, reads, audit } = setup();
    const lease = held(await acquire(deps, RUN, 2));
    // Only their own secret, by numeric user ID.
    expect(reads).toEqual([`lgtmoose/person/${USER}`]);
    expect(store.objects.has(personLeaseKey(USER, 0))).toBe(true);
    expect(personLeaseKey(USER, 0).startsWith(PERSON_LEASE_PREFIX)).toBe(true);
    const sealed = store.objects.get(handoffKey(RUN, 2))!.text;
    expect(sealed).not.toContain(TOKEN);
    expect(openHandoff(sealed, lease.handoffKey, { runId: RUN, index: 2 })).toBe(TOKEN);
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
    const logged = JSON.stringify(audit);
    expect(logged).not.toContain(TOKEN);
    expect(logged).not.toContain(lease.handoffKey);
    // What goes back to the state machine holds no token either.
    expect(JSON.stringify(lease)).not.toContain(TOKEN);
  });

  it("uses the provider chain when the author stored no token, or it's being deleted", async () => {
    for (const options of [{ exists: false }, { deleting: true }]) {
      const { deps, store, reads, audit } = setup(options);
      expect(await acquire(deps)).toEqual({ none: expect.any(String) });
      expect(reads).toEqual([]);
      expect([...store.objects.keys()].filter((key) => key.startsWith(HANDOFF_PREFIX))).toEqual([]);
      expect(audit[0]?.event).toBe("personal credential not used");
    }
  });

  it("refuses a stored value that isn't a Claude token, and flags it for that person only", async () => {
    const { deps, store, personProblems, providerProblems } = setup({
      value: "sk-ant-api03-not-a-plan-token",
    });
    expect(await acquire(deps)).toEqual({ none: "not a Claude token" });
    expect(store.objects.size).toBe(0);
    expect(personProblems).toEqual([{ userId: USER, reason: expect.stringContaining("isn't") }]);
    expect(providerProblems).toEqual([]);
  });

  it("flags a token stored 330 days ago or more for that person, and still uses it", async () => {
    const { deps, clock, personProblems, providerProblems } = setup({ since: new Date(0) });
    clock.now = OAUTH_TOKEN_WARN_AFTER_MS;
    held(await acquire(deps));
    expect(personProblems).toEqual([{ userId: USER, reason: expect.stringContaining("year") }]);
    expect(providerProblems).toEqual([]);
  });

  it("is busy while the person's slot is held, and takes over a stale one, deleting its handoff", async () => {
    const { deps, store, running } = setup();
    held(await acquire(deps, OTHER_RUN, 1, OTHER_EXEC));
    expect(store.objects.has(handoffKey(OTHER_RUN, 1))).toBe(true);
    await expect(acquire(deps)).rejects.toBeInstanceOf(CredentialBusyError);
    // Its execution stopped: the slot is free, and its unread handoff goes.
    running.delete(OTHER_EXEC);
    held(await acquire(deps));
    expect(store.objects.has(handoffKey(OTHER_RUN, 1))).toBe(false);
    expect(store.objects.has(handoffKey(RUN, 0))).toBe(true);
  });

  it("gives the lease back, deletes any handoff left and records the batch as reviewed", async () => {
    const { deps, store, audit } = setup();
    const lease = held(await acquire(deps));
    const result = await releasePersonLease(
      deps,
      { action: "release-person", userId: USER, runId: RUN, index: 0, lease: slotOf(lease) },
      output(),
    );
    expect(result).toEqual({ fallback: false, reason: "reviewed" });
    expect(store.objects.has(handoffKey(RUN, 0))).toBe(false);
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

  it("falls back to the provider chain on a plan limit, a rate limit or an auth refusal, and says why", async () => {
    for (const kind of ["plan_limit", "rate_limit", "auth"]) {
      const { deps, store, personProblems, providerProblems } = setup();
      const lease = held(await acquire(deps));
      const result = await releasePersonLease(
        deps,
        { action: "release-person", userId: USER, runId: RUN, index: 0, lease: slotOf(lease) },
        output(`${kind}: Claude said no`),
      );
      expect(result).toEqual({ fallback: true, reason: kind });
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
          userId: USER,
          runId: RUN,
          index: 0,
          lease: slotOf(lease),
          failed: true,
        },
        undefined,
      ),
    ).toEqual({ fallback: true, reason: "attempt failed" });
    await skipPerson(deps, {
      action: "skip-person",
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

  it("doesn't let a lease that was taken over give back the new holder's", async () => {
    const { deps, store, running } = setup();
    const stale = held(await acquire(deps, OTHER_RUN, 1, OTHER_EXEC));
    running.delete(OTHER_EXEC);
    held(await acquire(deps));
    await releasePersonLease(
      deps,
      { action: "release-person", userId: USER, runId: OTHER_RUN, index: 1, lease: slotOf(stale) },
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
