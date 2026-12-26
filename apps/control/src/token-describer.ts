import type {
  PersonCredentialInfo,
  PersonCredentialStore,
  RemoveOutcome,
  StoreOutcome,
  ChangeOptions,
  PersonCredential,
} from "@lgtmoose/person-credentials";

/**
 * Describing people's credentials for the Contributors page (NIC-1231), one per person per
 * personal provider, bounded per process
 * (one per Lambda instance):
 *
 * - **At most `permits` calls at once** (`DESCRIBE_PERMITS`), whatever the pages do. A permit is
 *   taken before `describe` is called and given back only when that call settles: a page that
 *   stops waiting never frees one early.
 * - **One call per person and provider at a time.** A page that asks while a call for that person is running
 *   shares it, unless the token was stored or removed since that call started.
 * - **Answers kept for `ttlMs`** (`DESCRIBE_CACHE_MS`), per user ID: only when it was stored and
 *   the login, never a token, which `describe` doesn't have.
 * - **A deadline per page.** A lookup still waiting for a permit at its page's deadline never
 *   starts: `acquire` checks the time itself when it would hand one over, so a late timer can't
 *   let one start. The page gets `LATE` for it.
 * - **Stores and removes** go through here, and bump that person's generation before and after:
 *   an answer read across one is neither kept nor shared with anyone who asked after it began.
 */

/** At most this many `describe` calls run at once, per process. */
export const DESCRIBE_PERMITS = 8;
/** How long a token's description is reused. */
export const DESCRIBE_CACHE_MS = 90_000;
/**
 * The longest one describe may take, and hold its permit: the dashboard's client gives up on a
 * call after 2 s, and a describe is two calls. Past it the call counts as failed, whatever the
 * store does, so a permit always comes back.
 */
export const DESCRIBE_CALL_MS = 5000;
/**
 * Right after a store, Secrets Manager can still say there's no token for a moment (and after a
 * remove, that there is one). For this long after either, such an answer isn't kept.
 */
export const DESCRIBE_SETTLE_MS = 60_000;
/**
 * How much earlier than the store began a stored date may be and still be the new token's: the
 * clocks of this process and Secrets Manager can differ by this much.
 */
export const DESCRIBE_CLOCK_SKEW_MS = 5000;

/** A lookup that didn't start, or didn't answer, by its page's deadline. */
export const LATE: unique symbol = Symbol("late");
export type Late = typeof LATE;

type Timer = (run: () => void, ms: number) => () => void;

const realTimer: Timer = (run, ms) => {
  const timer = setTimeout(run, ms);
  return () => clearTimeout(timer);
};

/** Permits handed over in order, each to a waiter whose deadline hasn't passed. */
export function permits(count: number, options: { now?: () => number; timer?: Timer } = {}) {
  const now = options.now ?? Date.now;
  const timer = options.timer ?? realTimer;
  let free = count;
  const queue: { deadline: number; grant: (ok: boolean) => void; cancel: () => void }[] = [];
  const drain = () => {
    while (free > 0 && queue.length > 0) {
      const waiter = queue.shift();
      if (waiter === undefined) break;
      waiter.cancel();
      // Decided here, by the clock, not by whether its timer has fired yet.
      if (now() >= waiter.deadline) {
        waiter.grant(false);
        continue;
      }
      free -= 1;
      waiter.grant(true);
    }
  };
  return {
    /** True with a permit taken, or false when `deadline` passed before one was free. */
    acquire(deadline: number): Promise<boolean> {
      if (now() >= deadline) return Promise.resolve(false);
      if (free > 0 && queue.length === 0) {
        free -= 1;
        return Promise.resolve(true);
      }
      return new Promise<boolean>((grant) => {
        const waiter: (typeof queue)[number] = { deadline, grant, cancel: () => undefined };
        // At the deadline it leaves the queue: it never starts for this page.
        waiter.cancel = timer(
          () => {
            const at = queue.indexOf(waiter);
            if (at >= 0) queue.splice(at, 1);
            grant(false);
          },
          Math.max(0, deadline - now()),
        );
        queue.push(waiter);
      });
    },
    release(): void {
      free += 1;
      drain();
    },
    /** For tests: permits free now, and waiters queued. */
    state: () => ({ free, waiting: queue.length }),
  };
}

export interface TokenDescriber {
  /**
   * The person's credential for `providerId`: its description, `undefined` without one, or
   * `LATE` past `deadline`.
   */
  describe(
    userId: number,
    providerId: string,
    deadline: number,
  ): Promise<PersonCredentialInfo | undefined | Late>;
  store(
    userId: number,
    login: string,
    credential: PersonCredential,
    token: string,
    options?: ChangeOptions,
  ): Promise<{
    outcome: StoreOutcome;
    tagged?: false;
    dateTagged?: false;
    firstStoredAt?: Date;
  }>;
  remove(userId: number, providerId: string, options?: ChangeOptions): Promise<RemoveOutcome>;
}

/** One person's credential for one provider: what the cache and the generations are kept by. */
const keyOf = (userId: number, providerId: string) => `${userId}/${providerId}`;

export function tokenDescriber(
  store: PersonCredentialStore,
  options: {
    permits?: number;
    ttlMs?: number;
    now?: () => number;
    timer?: Timer;
    /** The longest one describe may hold its permit (`DESCRIBE_CALL_MS`). */
    callTimeoutMs?: number;
    /** How long after a store or remove an answer that disagrees with it isn't kept. */
    settleMs?: number;
  } = {},
): TokenDescriber {
  const now = options.now ?? Date.now;
  const ttlMs = options.ttlMs ?? DESCRIBE_CACHE_MS;
  const timer = options.timer ?? realTimer;
  const callTimeoutMs = options.callTimeoutMs ?? DESCRIBE_CALL_MS;
  const settleMs = options.settleMs ?? DESCRIBE_SETTLE_MS;
  const gate = permits(options.permits ?? DESCRIBE_PERMITS, { now, timer });
  // When each person's token was last stored, or removed (and when that began): what the next
  // answers should agree with.
  const lastChange = new Map<string, { at: number; began: number; stored: boolean }>();
  // What to make of `info` for this person. An answer that contradicts a change just made may
  // only be Secrets Manager not having caught up yet: it's neither kept nor shown, and the page
  // gets what the change did instead. That includes, after a store, a current version written
  // before the store began: the replaced token's, whose date may say it expired. (`written` is
  // when the current version was written. The date shown can be older: the same token, stored
  // again, keeps the date it was first stored.)
  const settled = (
    key: string,
    info: PersonCredentialInfo | undefined,
    written: Date | undefined,
  ): { keep: boolean; answer: PersonCredentialInfo | undefined } => {
    const change = lastChange.get(key);
    if (change === undefined || now() - change.at >= settleMs) return { keep: true, answer: info };
    if (!change.stored) {
      return info === undefined ? { keep: true, answer: info } : { keep: false, answer: undefined };
    }
    const lastStoredAt = new Date(change.began);
    if (info === undefined) {
      return { keep: false, answer: { storedAt: undefined, lastStoredAt, login: undefined } };
    }
    if (written !== undefined && written.getTime() < change.began - DESCRIBE_CLOCK_SKEW_MS) {
      return { keep: false, answer: { storedAt: undefined, lastStoredAt, login: info.login } };
    }
    return { keep: true, answer: info };
  };
  const kept = new Map<string, { at: number; info: PersonCredentialInfo | undefined }>();
  const running = new Map<
    string,
    { generation: number; call: Promise<PersonCredentialInfo | undefined> }
  >();
  const generations = new Map<string, number>();
  const generation = (key: string) => generations.get(key) ?? 0;
  const changed = (key: string) => {
    generations.set(key, generation(key) + 1);
    kept.delete(key);
  };
  // A call already running for this person, read since their token last changed.
  const current = (key: string) => {
    const entry = running.get(key);
    return entry !== undefined && entry.generation === generation(key) ? entry.call : undefined;
  };
  const fresh = (key: string) => {
    const entry = kept.get(key);
    return entry !== undefined && now() - entry.at < ttlMs ? entry : undefined;
  };

  return {
    async describe(userId, providerId, deadline) {
      const key = keyOf(userId, providerId);
      const cached = fresh(key);
      if (cached !== undefined) return cached.info;
      const shared = current(key);
      if (shared !== undefined) return shared;
      if (!(await gate.acquire(deadline))) return LATE;
      // Someone may have started or finished one while this waited for its permit.
      const meanwhile = fresh(key) ?? current(key);
      if (meanwhile !== undefined) {
        gate.release();
        return "info" in meanwhile ? meanwhile.info : meanwhile;
      }
      const started = generation(key);
      // All in one continuation, in this order: keep the answer, stop sharing the call, and only
      // then give the permit back. A lookup for the same person that was waiting for a permit
      // then finds the answer kept, rather than slipping in between and making a second call.
      const finish = () => {
        if (running.get(key)?.call === call) running.delete(key);
        // The permit comes back when the call settles, never sooner.
        gate.release();
      };
      const call: Promise<PersonCredentialInfo | undefined> = bounded(
        store.describe(userId, providerId),
        callTimeoutMs,
        timer,
      ).then(
        (described) => {
          // `finish` runs whatever happens here: a permit is never lost.
          try {
            // Only the fields the page reads: never anything else a store might return.
            const info =
              described === undefined
                ? undefined
                : {
                    storedAt: described.storedAt,
                    lastStoredAt: described.lastStoredAt,
                    login: described.login,
                    ...(described.auth === undefined ? {} : { auth: described.auth }),
                    ...(described.legacy === true ? { legacy: true as const } : {}),
                  };
            // Not kept if the token was stored or removed while it ran, nor if it says the
            // opposite of a change just made: then the page gets what that change did, not
            // what Secrets Manager still shows (stored, with no date known yet; or none).
            const written = described?.versionStoredAt ?? described?.storedAt;
            const { keep, answer } = settled(key, info, written);
            if (keep && generation(key) === started) kept.set(key, { at: now(), info });
            return answer;
          } finally {
            finish();
          }
        },
        (error: unknown) => {
          finish();
          throw error;
        },
      );
      call.catch(() => undefined);
      running.set(key, { generation: started, call });
      return call;
    },
    async store(userId, login, credential, token, options) {
      const key = keyOf(userId, credential.providerId);
      const began = now();
      changed(key);
      try {
        const result = await store.store(userId, login, credential, token, options);
        lastChange.set(key, { at: now(), began, stored: true });
        return result;
      } finally {
        changed(key);
      }
    },
    async remove(userId, providerId, options) {
      const key = keyOf(userId, providerId);
      const began = now();
      changed(key);
      try {
        const result = await store.remove(userId, providerId, options);
        lastChange.set(key, { at: now(), began, stored: false });
        return result;
      } finally {
        changed(key);
      }
    },
  };
}

/** `answer`, or a rejection at `ms` if it hasn't settled: a permit never waits longer. */
function bounded<T>(answer: Promise<T>, ms: number, timer: Timer): Promise<T> {
  answer.catch(() => undefined);
  return new Promise<T>((resolve, reject) => {
    const cancel = timer(() => reject(new Error(`describe took over ${ms} ms`)), ms);
    answer.then(
      (value) => {
        cancel();
        resolve(value);
      },
      (error: unknown) => {
        cancel();
        reject(error);
      },
    );
  });
}

/** Waits for `answer` until `deadline`; `LATE` after it. Its failure is never left unhandled. */
export function untilDeadline<T>(
  answer: Promise<T>,
  deadline: number,
  timer: Timer = realTimer,
  now: () => number = Date.now,
): Promise<T | Late> {
  answer.catch(() => undefined);
  return new Promise<T | Late>((resolve, reject) => {
    const cancel = timer(() => resolve(LATE), Math.max(0, deadline - now()));
    answer.then(
      (value) => {
        cancel();
        resolve(value);
      },
      (error: unknown) => {
        cancel();
        reject(error);
      },
    );
  });
}

/** One describer per credential store object: per Lambda instance, shared by its page loads. */
const describers = new WeakMap<PersonCredentialStore, TokenDescriber>();

export function describerFor(store: PersonCredentialStore): TokenDescriber {
  let describer = describers.get(store);
  if (describer === undefined) {
    describer = tokenDescriber(store);
    describers.set(store, describer);
  }
  return describer;
}
