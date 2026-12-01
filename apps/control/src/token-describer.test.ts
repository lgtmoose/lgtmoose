import type { PersonCredentialStore } from "@lgtmoose/person-credentials";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LATE, permits, tokenDescriber, untilDeadline } from "./token-describer.js";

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
    const describer = tokenDescriber(store, { timer: lateTimer(300) });
    const page = (users: number[]) => {
      const deadline = Date.now() + 1000;
      return Promise.all(
        users.map((id) => untilDeadline(describer.describe(id, deadline), deadline)),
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
    const describer = tokenDescriber(store, { timer: lateTimer(500) });
    const begin = Date.now();
    const deadline = begin + 150;
    const results = Promise.all(
      // The describer's own answers: LATE only for lookups that never started.
      range(1, 20).map((id) => describer.describe(id, deadline)),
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
    const describer = tokenDescriber(store);
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      // A page that gives up at 50 ms, before any call fails, with more rows than permits.
      const deadline = Date.now() + 50;
      const answers = Promise.all(
        range(1, 12).map((id) =>
          untilDeadline(describer.describe(id, deadline), deadline).catch(() => "failed"),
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
  const store: PersonCredentialStore = {
    async store() {
      await wait("store");
      hasToken = true;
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
      await wait("describe");
      return read ? { storedAt: STORED, login: `user${userId}` } : undefined;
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
    setToken: (value: boolean) => {
      hasToken = value;
    },
  };
}

describe("token lookups across a store or remove", () => {
  const later = Date.now() + 3_600_000;

  for (const change of ["store", "remove"] as const) {
    const run = (describer: ReturnType<typeof tokenDescriber>) =>
      change === "store" ? describer.store(1, "user1", TOKEN) : describer.remove(1);

    it(`doesn't keep a lookup that starts during a ${change} and answers after it`, async () => {
      const s = steppedStore();
      s.setToken(change === "remove");
      const describer = tokenDescriber(s.store);
      const changing = run(describer);
      // Starts while the change is running: reads the old state.
      const old = describer.describe(1, later);
      await s.release(change);
      await changing;
      await s.release("describe");
      const before = change === "remove" ? { storedAt: STORED, login: "user1" } : undefined;
      expect(await old).toEqual(before);
      // Not kept: the next lookup asks again, and sees the new state.
      const next = describer.describe(1, later);
      await s.release("describe");
      const after = change === "store" ? { storedAt: STORED, login: "user1" } : undefined;
      expect(await next).toEqual(after);
      expect(s.calls()).toBe(2);
    });

    it(`doesn't share a lookup that started before a ${change} with one asked during it`, async () => {
      const s = steppedStore();
      s.setToken(change === "remove");
      const describer = tokenDescriber(s.store);
      const first = describer.describe(1, later);
      // Running before the change starts.
      await settle();
      expect(s.calls()).toBe(1);
      const changing = run(describer);
      // Asked while the change runs: a lookup of its own, not the one from before.
      const second = describer.describe(1, later);
      await settle();
      expect(s.calls()).toBe(2);
      await s.release("describe");
      await s.release("describe");
      await s.release(change);
      await changing;
      await first;
      await second;
      // And neither is kept: both started before the change finished.
      const third = describer.describe(1, later);
      await s.release("describe");
      await third;
      expect(s.calls()).toBe(3);
    });
  }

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
    const describer = tokenDescriber(store, { ttlMs: 1000, now: () => clock });
    const first = await describer.describe(1, later);
    expect(first).toEqual({ storedAt: STORED, login: "user1" });
    expect(JSON.stringify(first)).not.toContain(TOKEN);
    clock = 999;
    await describer.describe(1, later);
    expect(calls).toBe(1);
    clock = 1000;
    await describer.describe(1, later);
    expect(calls).toBe(2);
    fail = true;
    clock = 5000;
    await expect(describer.describe(2, later)).rejects.toThrow("ThrottlingException");
    fail = false;
    await describer.describe(2, later);
    expect(calls).toBe(4);
  });
});
