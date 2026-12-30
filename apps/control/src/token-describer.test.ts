import type {
  PersonAccount,
  PersonAccountStore,
  PersonCredentialStore,
  RemovedAccount,
} from "@lgtmoose/person-credentials";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { oneAccountStore } from "./testing/one-account-store.js";
import { LATE, permits, tokenDescriber, untilDeadline } from "./token-describer.js";

/** The provider every lookup here is for. */
const CRED = { providerId: "p", harness: "claude-code" as const, auth: "oauth-token" as const };

/** The Contributors page's token lookups (NIC-1231): permits, shared calls, cache, deadlines. */

const STORED = new Date("2026-11-01T00:00:00Z");
const TOKEN = `sk-ant-oat01-${"A".repeat(60)}`;

/** A store whose lookups take `ms` (on the fake clock), recording when each starts. */
function slowStore(ms: number, options: { fail?: boolean } = {}) {
  const starts: { userId: number; at: number }[] = [];
  let inFlight = 0;
  let most = 0;
  const store: PersonCredentialStore = {
    store: async () => ({ outcome: "created" as const }),
    remove: async () => ({ status: "removed" as const }),
    async describe(userId) {
      starts.push({ userId, at: Date.now() });
      inFlight += 1;
      most = Math.max(most, inFlight);
      await new Promise((resolve) => setTimeout(resolve, ms));
      inFlight -= 1;
      if (options.fail === true) throw new Error("ThrottlingException");
      return { storedAt: STORED, login: `user${userId}` };
    },
  };
  return { store, starts, most: () => most, inFlight: () => inFlight };
}

/** A timer that fires `slack` ms late, as a busy event loop can. */
const lateTimer =
  (slack: number) =>
  (run: () => void, ms: number): (() => void) => {
    const timer = setTimeout(run, ms + slack);
    return () => clearTimeout(timer);
  };

const range = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, i) => from + i);

describe("token lookups under load", () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: new Date("2026-12-01T10:00:00Z") });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("never runs more than 8 calls at once across overlapping pages, and shares calls per person", async () => {
    const { store, starts, most } = slowStore(100);
    // Its timers fire late, so only the clock decides who starts.
    const describer = tokenDescriber(oneAccountStore(store), { timer: lateTimer(300) });
    const page = (users: number[]) => {
      const deadline = Date.now() + 1000;
      return Promise.all(
        users.map((id) => untilDeadline(describer.describe(id, "p", deadline), deadline)),
      );
    };
    // Three pages, a little apart: the same 8 people on each, and 8 more on the last.
    const a = page(range(1, 8));
    await vi.advanceTimersByTimeAsync(10);
    const b = page(range(1, 8));
    await vi.advanceTimersByTimeAsync(10);
    const c = page(range(1, 16));
    await vi.advanceTimersByTimeAsync(2000);
    const answers = [...(await a), ...(await b), ...(await c)];
    expect(answers).not.toContain(LATE);
    expect(most()).toBeLessThanOrEqual(8);
    // 24 lookups of the first 8 people made 8 calls; the other 8 people one each.
    expect(starts.filter((start) => start.userId <= 8)).toHaveLength(8);
    expect(starts).toHaveLength(16);
  });

  it("starts no queued lookup after its page's deadline, even when the deadline timer is late", async () => {
    const { store, starts, most } = slowStore(100);
    const describer = tokenDescriber(oneAccountStore(store), { timer: lateTimer(500) });
    const begin = Date.now();
    const deadline = begin + 150;
    const results = Promise.all(
      // The describer's own answers: LATE only for lookups that never started.
      range(1, 20).map((id) => describer.describe(id, "p", deadline)),
    );
    await vi.advanceTimersByTimeAsync(2000);
    const answers = await results;
    // 8 at 0 ms, 8 at 100 ms; the last 4 were still queued at 150 ms, and never started.
    expect(starts.every((start) => start.at < deadline)).toBe(true);
    expect(starts).toHaveLength(16);
    expect(answers.filter((answer) => answer === LATE)).toHaveLength(4);
    expect(most()).toBeLessThanOrEqual(8);
  });

  it("leaves no rejection unhandled, whether a page waited for it or not", async () => {
    const { store } = slowStore(100, { fail: true });
    const describer = tokenDescriber(oneAccountStore(store));
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      // A page that gives up at 50 ms, before any call fails, with more rows than permits.
      const deadline = Date.now() + 50;
      const answers = Promise.all(
        range(1, 12).map((id) =>
          untilDeadline(describer.describe(id, "p", deadline), deadline).catch(() => "failed"),
        ),
      );
      await vi.advanceTimersByTimeAsync(500);
      expect(await answers).toEqual(Array.from({ length: 12 }, () => LATE));
      // Let Node report anything left unhandled.
      vi.useRealTimers();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("makes one call for a person however many lookups for them queue for a permit", async () => {
    const { store, starts } = slowStore(100);
    // One permit: the second and third lookups queue behind the first.
    const describer = tokenDescriber(oneAccountStore(store), { permits: 1 });
    const deadline = Date.now() + 10_000;
    const answers = Promise.all([
      describer.describe(1, "p", deadline),
      describer.describe(1, "p", deadline),
      describer.describe(1, "p", deadline),
    ]);
    await vi.advanceTimersByTimeAsync(1000);
    expect(await answers).toEqual(
      Array.from({ length: 3 }, () => ({ storedAt: STORED, login: "user1" })),
    );
    expect(starts).toHaveLength(1);
  });

  it("gives the permit back even when handling an answer throws", async () => {
    let release: (value: undefined) => void = () => undefined;
    let starts = 0;
    const store: PersonCredentialStore = {
      store: async () => ({ outcome: "created" as const }),
      remove: async () => ({ status: "removed" as const }),
      describe() {
        starts += 1;
        return starts === 1
          ? new Promise((resolve) => (release = resolve))
          : Promise.resolve(undefined);
      },
    };
    // A clock that fails while the first answer is being handled.
    let broken = false;
    const now = () => {
      if (broken) throw new Error("clock");
      return Date.now();
    };
    const describer = tokenDescriber(oneAccountStore(store), { permits: 1, now });
    const deadline = Date.now() + 10_000;
    const first = describer.describe(1, "p", deadline).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(10);
    broken = true;
    release(undefined);
    expect(await first).toBeInstanceOf(Error);
    broken = false;
    // The permit came back: the next person's lookup runs.
    const second = describer.describe(2, "p", deadline);
    await vi.advanceTimersByTimeAsync(10);
    expect(await second).toBeUndefined();
    expect(starts).toBe(2);
  });

  it("frees the permit of a describe that never answers, after its bound", async () => {
    const starts: number[] = [];
    const store: PersonCredentialStore = {
      store: async () => ({ outcome: "created" as const }),
      remove: async () => ({ status: "removed" as const }),
      describe(userId) {
        starts.push(userId);
        // Person 1's lookup never answers; anyone else's does at once.
        return userId === 1
          ? new Promise(() => undefined)
          : Promise.resolve({ storedAt: STORED, login: `user${userId}` });
      },
    };
    // One permit, so person 2 waits for person 1's.
    const describer = tokenDescriber(oneAccountStore(store), { permits: 1, callTimeoutMs: 5000 });
    const deadline = Date.now() + 60_000;
    const first = describer.describe(1, "p", deadline).catch((error: unknown) => error);
    const second = describer.describe(2, "p", deadline);
    await vi.advanceTimersByTimeAsync(4999);
    expect(starts).toEqual([1]);
    await vi.advanceTimersByTimeAsync(1);
    expect(await first).toBeInstanceOf(Error);
    expect(await second).toEqual({ storedAt: STORED, login: "user2" });
    expect(starts).toEqual([1, 2]);
  });

  it("hands permits over in order, and gives one back only when asked", async () => {
    const gate = permits(2);
    const deadline = Date.now() + 1000;
    expect(await gate.acquire(deadline)).toBe(true);
    expect(await gate.acquire(deadline)).toBe(true);
    const third = gate.acquire(deadline);
    expect(gate.state()).toEqual({ free: 0, waiting: 1 });
    gate.release();
    expect(await third).toBe(true);
    expect(gate.state()).toEqual({ free: 0, waiting: 0 });
    // Past its deadline, no permit, whatever is free.
    gate.release();
    expect(await gate.acquire(Date.now())).toBe(false);
  });
});

/** Runs every promise callback that's ready. */
async function settle(): Promise<void> {
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
}

/**
 * A store whose store, remove and describe each wait until released, so a test can interleave
 * them. `describe` reads the state when it starts: a token or none.
 */
function steppedStore() {
  let hasToken = false;
  const pending: Record<string, (() => void)[]> = { store: [], remove: [], describe: [] };
  const wait = (kind: string) => new Promise<void>((resolve) => pending[kind]?.push(resolve));
  let calls = 0;
  // When the token was stored: by Secrets Manager's clock, at the store.
  let storedAt = STORED;
  const store: PersonCredentialStore = {
    async store() {
      await wait("store");
      hasToken = true;
      storedAt = new Date();
      return { outcome: "created" as const };
    },
    async remove() {
      await wait("remove");
      hasToken = false;
      return { status: "removed" as const };
    },
    async describe(userId) {
      calls += 1;
      const read = hasToken;
      const at = storedAt;
      await wait("describe");
      return read ? { storedAt: at, login: `user${userId}` } : undefined;
    },
  };
  // Let every await that can run, run: before releasing (so what's waiting is queued), and after.
  const release = async (kind: string) => {
    await settle();
    pending[kind]?.shift()?.();
    await settle();
  };
  return {
    store,
    release,
    calls: () => calls,
    storedAt: () => storedAt,
    setToken: (value: boolean) => {
      hasToken = value;
    },
  };
}

describe("token lookups across a store or remove", () => {
  const later = Date.now() + 3_600_000;

  for (const change of ["store", "remove"] as const) {
    const run = (describer: ReturnType<typeof tokenDescriber>) =>
      change === "store" ? describer.store(1, "user1", CRED, TOKEN) : describer.remove(1, "p");

    it(`doesn't keep a lookup that starts during a ${change} and answers after it`, async () => {
      const s = steppedStore();
      s.setToken(change === "remove");
      const describer = tokenDescriber(oneAccountStore(s.store));
      const changing = run(describer);
      // Starts while the change is running: reads the old state.
      const old = describer.describe(1, "p", later);
      await s.release(change);
      await changing;
      await s.release("describe");
      // It read the old state, but answers after the change: so it says what the change did
      // (stored, no date yet; or none), never the old state.
      const said =
        change === "store"
          ? { storedAt: undefined, lastStoredAt: expect.any(Date), login: undefined }
          : undefined;
      expect(await old).toEqual(said);
      // Not kept: the next lookup asks again, and sees the new state.
      const next = describer.describe(1, "p", later);
      await s.release("describe");
      const after = change === "store" ? { storedAt: s.storedAt(), login: "user1" } : undefined;
      expect(await next).toEqual(after);
      expect(s.calls()).toBe(2);
    });

    it(`doesn't share a lookup that started before a ${change} with one asked during it`, async () => {
      const s = steppedStore();
      s.setToken(change === "remove");
      const describer = tokenDescriber(oneAccountStore(s.store));
      const first = describer.describe(1, "p", later);
      // Running before the change starts.
      await settle();
      expect(s.calls()).toBe(1);
      const changing = run(describer);
      // Asked while the change runs: a lookup of its own, not the one from before.
      const second = describer.describe(1, "p", later);
      await settle();
      expect(s.calls()).toBe(2);
      await s.release("describe");
      await s.release("describe");
      await s.release(change);
      await changing;
      await first;
      await second;
      // And neither is kept: both started before the change finished.
      const third = describer.describe(1, "p", later);
      await s.release("describe");
      await third;
      expect(s.calls()).toBe(3);
    });
  }

  it("doesn't keep a stale 'none' just after a store, nor a stale token just after a remove", async () => {
    let lagging = 0;
    let hasToken = false;
    let calls = 0;
    let storedAt = STORED;
    const store: PersonCredentialStore = {
      async store() {
        hasToken = true;
        storedAt = new Date();
        // Secrets Manager hasn't caught up: the next lookup still says there's none.
        lagging = 1;
        return { outcome: "created" as const };
      },
      async remove() {
        hasToken = false;
        lagging = 1;
        return { status: "removed" as const };
      },
      async describe(userId) {
        calls += 1;
        const seen = lagging > 0 ? !hasToken : hasToken;
        lagging = Math.max(0, lagging - 1);
        return seen ? { storedAt, login: `user${userId}` } : undefined;
      },
    };
    const describer = tokenDescriber(oneAccountStore(store));
    await describer.store(1, "user1", CRED, TOKEN);
    // The answer right after the store lags, and isn't kept...
    // (It says what the store did, stored with no date yet, rather than the lagging "none".)
    expect(await describer.describe(1, "p", later)).toEqual({
      storedAt: undefined,
      lastStoredAt: expect.any(Date),
      login: undefined,
    });
    // ...so the next page load asks again, and shows the token.
    expect(await describer.describe(1, "p", later)).toEqual({ storedAt, login: "user1" });
    expect(calls).toBe(2);
    // An answer that agrees is kept as usual.
    await describer.describe(1, "p", later);
    expect(calls).toBe(2);
    await describer.remove(1, "p");
    // Lagging after the remove: it still shows the token, but the answer is the remove's: none.
    expect(await describer.describe(1, "p", later)).toBeUndefined();
    expect(await describer.describe(1, "p", later)).toBeUndefined();
    expect(calls).toBe(4);
  });

  it("shows no date, and keeps nothing, while a replaced token's old date still shows", async () => {
    // Replaced, but DescribeSecret still gives the old version's date for a while.
    const old = new Date(Date.now() - 400 * 24 * 3600 * 1000);
    let storedAt = old;
    let lagging = false;
    let calls = 0;
    const store: PersonCredentialStore = {
      async store() {
        lagging = true;
        return { outcome: "updated" as const };
      },
      remove: async () => ({ status: "removed" as const }),
      async describe() {
        calls += 1;
        return { storedAt: lagging ? old : storedAt, login: "user1" };
      },
    };
    const describer = tokenDescriber(oneAccountStore(store));
    await describer.store(1, "user1", CRED, TOKEN);
    expect(await describer.describe(1, "p", later)).toEqual({
      storedAt: undefined,
      lastStoredAt: expect.any(Date),
      login: "user1",
    });
    expect(await describer.describe(1, "p", later)).toEqual({
      storedAt: undefined,
      lastStoredAt: expect.any(Date),
      login: "user1",
    });
    expect(calls).toBe(2);
    // Caught up: the new date (within the clock skew of the store's start), and kept.
    lagging = false;
    storedAt = new Date(Date.now() - 3000);
    expect(await describer.describe(1, "p", later)).toEqual({ storedAt, login: "user1" });
    await describer.describe(1, "p", later);
    expect(calls).toBe(3);
  });

  it("shows the first date of the same token stored again, by its new version's date", async () => {
    const first = new Date(Date.now() - 200 * 24 * 3600 * 1000);
    let calls = 0;
    let written = first;
    const store: PersonCredentialStore = {
      async store() {
        written = new Date();
        return { outcome: "updated" as const };
      },
      remove: async () => ({ status: "removed" as const }),
      async describe() {
        calls += 1;
        // The same token: its first date stays; the new version is dated now.
        return { storedAt: first, versionStoredAt: written, lastStoredAt: written, login: "user1" };
      },
    };
    const describer = tokenDescriber(oneAccountStore(store));
    await describer.store(1, "user1", CRED, TOKEN);
    // Only what the page reads: the first date, when it was stored last, and kept.
    expect(await describer.describe(1, "p", later)).toEqual({
      storedAt: first,
      lastStoredAt: written,
      login: "user1",
    });
    await describer.describe(1, "p", later);
    expect(calls).toBe(1);
  });

  it("asks for version dates only for a fresh answer, or just after a change (NIC-2619)", async () => {
    const first = new Date(Date.now() - 200 * 24 * 3600 * 1000);
    let written = first;
    let clock = Date.now();
    const asked: (boolean | undefined)[] = [];
    const one = oneAccountStore({
      async store() {
        written = new Date(clock);
        return { outcome: "updated" as const };
      },
      remove: async () => ({ status: "removed" as const }),
      describe: async () => undefined,
    });
    const store: PersonAccountStore = {
      ...one,
      async overview(_userId, _providerId, { versionDates } = {}) {
        asked.push(versionDates);
        const dates = versionDates ? { versionStoredAt: written, lastStoredAt: written } : {};
        return {
          accounts: [{ account: 1, storedAt: first, login: "user1", ...dates }],
          removed: [],
        };
      },
    };
    const describer = tokenDescriber(store, { ttlMs: 0, settleMs: 1000, now: () => clock });
    const until = clock + 3_600_000;
    await describer.overview(1, "p", until);
    await describer.overview(1, "p", until, { fresh: true });
    expect(asked).toEqual([false, true]);
    // The same token stored again: its first date is right, which only the version's date shows.
    await describer.store(1, "user1", CRED, TOKEN);
    expect(await describer.describe(1, "p", until)).toMatchObject({ storedAt: first });
    await describer.overview(2, "p", until);
    clock += 1000;
    await describer.overview(1, "p", until);
    expect(asked).toEqual([false, true, true, false, false]);
  });

  it("keeps an answer a while per person, only what the page reads, and never a failure", async () => {
    let calls = 0;
    let fail = false;
    let clock = 0;
    const store: PersonCredentialStore = {
      store: async () => ({ outcome: "created" as const }),
      remove: async () => ({ status: "removed" as const }),
      async describe(userId) {
        calls += 1;
        if (fail) throw new Error("ThrottlingException");
        // With a value too, as a careless store might: it mustn't be kept or passed on.
        return { storedAt: STORED, login: `user${userId}`, value: TOKEN } as {
          storedAt: Date;
          login: string;
        };
      },
    };
    const describer = tokenDescriber(oneAccountStore(store), { ttlMs: 1000, now: () => clock });
    const first = await describer.describe(1, "p", later);
    expect(first).toEqual({ storedAt: STORED, login: "user1" });
    expect(JSON.stringify(first)).not.toContain(TOKEN);
    clock = 999;
    await describer.describe(1, "p", later);
    expect(calls).toBe(1);
    clock = 1000;
    await describer.describe(1, "p", later);
    expect(calls).toBe(2);
    fail = true;
    clock = 5000;
    await expect(describer.describe(2, "p", later)).rejects.toThrow("ThrottlingException");
    fail = false;
    await describer.describe(2, "p", later);
    expect(calls).toBe(4);
  });
});

describe("a person's several accounts (NIC-2618)", () => {
  /** A store that still answers what it did until told otherwise, as Secrets Manager may. */
  function laggingStore(accounts: PersonAccount[]) {
    const seen = { accounts, removed: [] as RemovedAccount[], calls: 0 };
    const store: PersonAccountStore = {
      store: async () => ({ outcome: "updated" }),
      add: async () => ({ outcome: "created", account: 3 }),
      remove: async () => ({ status: "removed", deletionDate: new Date(8 * DAY) }),
      rename: async () => ({}),
      reorder: async () => ({ accounts: seen.accounts }),
      describe: async () => undefined,
      list: async () => seen.accounts,
      overview: async () => {
        seen.calls += 1;
        return { accounts: seen.accounts, removed: seen.removed };
      },
    };
    return { store, seen };
  }
  const DAY = 86_400_000;
  const NOW = 10 * DAY;
  const at = (account: number, time: number): PersonAccount => ({
    account,
    storedAt: new Date(time),
    lastStoredAt: new Date(time),
    versionStoredAt: new Date(time),
    login: "bob",
  });
  const later = Date.now() + 60_000;
  const numbers = async (describer: ReturnType<typeof tokenDescriber>) => {
    const found = await describer.overview(1, "p", later, { fresh: true });
    if (found === LATE) throw new Error("late");
    return {
      stored: found.accounts.map(({ account }) => account),
      removed: found.removed.map(({ account }) => account),
    };
  };

  it("shows one just added or removed before the store does, leaving the others", async () => {
    const { store } = laggingStore([at(1, DAY), at(2, DAY)]);
    const describer = tokenDescriber(store, { now: () => NOW });
    await describer.add(1, "bob", CRED, "token");
    expect(await numbers(describer)).toEqual({ stored: [1, 2, 3], removed: [] });
    await describer.remove(1, "p", { account: 2 });
    expect(await numbers(describer)).toEqual({ stored: [1, 3], removed: [2] });
  });

  it("believes a change made elsewhere since: one removed, or stored after a removal", async () => {
    const { store, seen } = laggingStore([at(1, DAY), at(2, DAY)]);
    const describer = tokenDescriber(store, { now: () => NOW });
    await describer.add(1, "bob", CRED, "token");
    await describer.remove(1, "p", { account: 2 });
    seen.accounts = [at(1, DAY), at(2, NOW + 600_000)];
    seen.removed = [{ account: 3, freeAt: undefined }];
    expect(await numbers(describer)).toEqual({ stored: [1, 2], removed: [3] });
  });

  it("shows one taken back from a removal before the store does, but not one replaced", async () => {
    const { store, seen } = laggingStore([at(2, DAY)]);
    seen.removed = [{ account: 1, freeAt: undefined }];
    const describer = tokenDescriber(store, { now: () => NOW });
    await describer.store(1, "bob", CRED, "token");
    // Replaced, and removed since.
    expect(await numbers(describer)).toEqual({ stored: [2], removed: [1] });
    store.store = async () => ({ outcome: "restored" });
    await describer.store(1, "bob", CRED, "token");
    expect(await numbers(describer)).toEqual({ stored: [1, 2], removed: [] });
  });

  it("asks again for a fresh one, and doesn't keep an order it may be behind on", async () => {
    const { store, seen } = laggingStore([at(1, DAY), at(2, DAY)]);
    const describer = tokenDescriber(store, { now: () => NOW });
    await describer.overview(1, "p", later);
    await describer.overview(1, "p", later);
    expect(seen.calls).toBe(1);
    await numbers(describer);
    expect(seen.calls).toBe(2);
    await describer.reorder(1, "p", [2, 1]);
    await describer.overview(1, "p", later);
    await describer.overview(1, "p", later);
    expect(seen.calls).toBe(4);
  });
});
