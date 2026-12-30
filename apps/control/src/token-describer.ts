import {
  sortAccounts,
  type AccountsOverview,
  type ChangeOptions,
  type PersonAccount,
  type PersonAccountStore,
  type PersonCredential,
  type PersonCredentialInfo,
  type RemoveOutcome,
  type ReorderResult,
  type StoreOptions,
  type StoreResult,
} from "@lgtmoose/person-credentials";

/**
 * Describing people's credentials for the Contributors page (NIC-1231), one lookup per person per
 * personal provider, which covers all their accounts for it (NIC-2618), bounded per process (one
 * per Lambda instance):
 *
 * - **At most `permits` lookups at once** (`DESCRIBE_PERMITS`), whatever the pages do. A permit is
 *   taken before `overview` is called and given back only when that call settles: a page that
 *   stops waiting never frees one early.
 * - **One call per person and provider at a time.** A page that asks while a call for that person is running
 *   shares it, unless the token was stored or removed since that call started.
 * - **Answers kept for `ttlMs`** (`DESCRIBE_CACHE_MS`), per user ID: only when each was stored,
 *   the login, its name and its place, never a token, which the store doesn't give. A person's
 *   own page asks for a `fresh` one, since another instance may have made their last change.
 * - **Few `ListSecretVersionIds` calls.** AWS allows an account about 50 a second, and the
 *   credential broker makes them too. An answer that isn't `fresh` goes without the date of the
 *   current version where a tag gives the stored date (`OverviewOptions.versionDates`), so it may
 *   have no `lastStoredAt`.
 * - **A deadline per page.** A lookup still waiting for a permit at its page's deadline never
 *   starts: `acquire` checks the time itself when it would hand one over, so a late timer can't
 *   let one start. The page gets `LATE` for it.
 * - **Changes** go through here, and bump that person's generation before and after:
 *   an answer read across one is neither kept nor shared with anyone who asked after it began.
 */

/** At most this many lookups run at once, per process. */
export const DESCRIBE_PERMITS = 8;
/** How long a token's description is reused. */
export const DESCRIBE_CACHE_MS = 90_000;
/**
 * The longest one lookup may take, and hold its permit: the dashboard's client gives up on a
 * call after 2 s, and a lookup makes at most two in a row for each account, all accounts at once
 * (four for the first of the deprecated `claude-personal`, which has two names to look at, if a
 * credential is stored under the old one). Past it the lookup counts as failed, whatever the
 * store does, so a permit always comes back.
 */
export const DESCRIBE_CALL_MS = 5000;
/**
 * Right after a store, Secrets Manager can still say there's no token for a moment (and after a
 * remove, that there is one). For this long after either, such an answer isn't kept.
 */
export const DESCRIBE_SETTLE_MS = 60_000;
/**
 * How much earlier than the store began a stored date may be and still be the new token's, and how
 * much later than a remove one must be to be another's: the clocks of this process and Secrets
 * Manager can differ by this much.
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
   * The person's accounts for `providerId`, or `LATE` past `deadline`. `fresh`: read now, never
   * an answer from before this was asked. Only that is sure to have each account's
   * `lastStoredAt`, which says whether a cooldown still counts.
   */
  overview(
    userId: number,
    providerId: string,
    deadline: number,
    options?: { fresh?: boolean },
  ): Promise<AccountsOverview | Late>;
  /** One of them, the first by default: `undefined` when it isn't stored. */
  describe(
    userId: number,
    providerId: string,
    deadline: number,
    account?: number,
  ): Promise<PersonCredentialInfo | undefined | Late>;
  store(
    userId: number,
    login: string,
    credential: PersonCredential,
    token: string,
    options?: StoreOptions,
  ): Promise<StoreResult>;
  add(
    userId: number,
    login: string,
    credential: PersonCredential,
    token: string,
    options?: ChangeOptions & { name?: string | undefined },
  ): Promise<StoreResult & { account: number }>;
  remove(
    userId: number,
    providerId: string,
    options?: ChangeOptions & { account?: number | undefined },
  ): Promise<RemoveOutcome>;
  rename(
    userId: number,
    providerId: string,
    account: number,
    name: string,
    options?: ChangeOptions,
  ): Promise<void>;
  reorder(
    userId: number,
    providerId: string,
    order: readonly number[],
    options?: ChangeOptions,
  ): Promise<ReorderResult>;
}

/** What a change made here did to one account, for answers that may not show it yet. */
type Change = { at: number } & (
  | { stored: true; began: number; restored: boolean; name: string | undefined }
  | { stored: false; freeAt: Date | undefined }
);

/** One person's credentials for one provider: what the cache and the generations are kept by. */
const keyOf = (userId: number, providerId: string) => `${userId}/${providerId}`;

export function tokenDescriber(
  store: PersonAccountStore,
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
  // What was last done to each account here, by person and provider: what the next answers should
  // agree with. `labels`: when one was last renamed or moved.
  const lastChanges = new Map<string, { accounts: Map<number, Change>; labels: number }>();
  const changesOf = (key: string) => {
    const changes = lastChanges.get(key) ?? { accounts: new Map<number, Change>(), labels: 0 };
    lastChanges.set(key, changes);
    return changes;
  };
  // What to make of `info`, an account as described after `change`. An answer that contradicts a
  // change just made may only be Secrets Manager not having caught up yet: it's neither kept nor
  // shown, and the page gets what the change did instead. That includes, after a store, a current
  // version written before the store began: the replaced token's, whose date may say it expired.
  // One that can only be newer than the change, made elsewhere since, is believed.
  // (`written` is when the current version was written. The date shown can be older: the same
  // token, stored again, keeps the date it was first stored.)
  const contradicted = (
    change: Change,
    info: PersonAccount | undefined,
    removed: boolean,
  ): boolean => {
    const written = (info?.versionStoredAt ?? info?.storedAt)?.getTime();
    if (!change.stored) {
      const since = written !== undefined && written > change.at + DESCRIBE_CLOCK_SKEW_MS;
      return info !== undefined && !since;
    }
    // A restored secret reads as removed until the restore shows; any other was removed since.
    if (info === undefined) return !removed || change.restored;
    return written !== undefined && written < change.began - DESCRIBE_CLOCK_SKEW_MS;
  };
  // `contradicted` goes by when the current version was written, so while a change may still be
  // settling, lookups ask for that.
  const settling = (key: string) =>
    [...(lastChanges.get(key)?.accounts.values() ?? [])].some(({ at }) => now() - at < settleMs);
  const settled = (
    key: string,
    overview: AccountsOverview,
  ): { keep: boolean; answer: AccountsOverview } => {
    const changes = lastChanges.get(key);
    if (changes === undefined) return { keep: true, answer: overview };
    let { accounts, removed } = overview;
    let keep = now() - changes.labels >= settleMs;
    for (const [account, change] of changes.accounts) {
      if (now() - change.at >= settleMs) continue;
      const info = accounts.find((one) => one.account === account);
      if (
        !contradicted(
          change,
          info,
          removed.some((one) => one.account === account),
        )
      )
        continue;
      keep = false;
      accounts = accounts.filter((one) => one.account !== account);
      removed = removed.filter((one) => one.account !== account);
      if (change.stored) {
        const lastStoredAt = new Date(change.began);
        const name = info === undefined ? change.name : info.name;
        const order = info?.order;
        accounts.push({
          account,
          storedAt: undefined,
          lastStoredAt,
          login: info?.login,
          ...(name === undefined ? {} : { name }),
          ...(order === undefined ? {} : { order }),
        });
      } else {
        removed.push({ account, freeAt: change.freeAt });
      }
    }
    return { keep, answer: { accounts: sortAccounts(accounts), removed } };
  };
  const kept = new Map<string, { at: number; overview: AccountsOverview }>();
  const running = new Map<string, { generation: number; call: Promise<AccountsOverview> }>();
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

  const overview: TokenDescriber["overview"] = async (
    userId,
    providerId,
    deadline,
    { fresh: anew = false } = {},
  ) => {
    const key = keyOf(userId, providerId);
    if (!anew) {
      const cached = fresh(key);
      if (cached !== undefined) return cached.overview;
      const shared = current(key);
      if (shared !== undefined) return shared;
    }
    if (!(await gate.acquire(deadline))) return LATE;
    // Someone may have started or finished one while this waited for its permit.
    const meanwhile = anew ? undefined : (fresh(key) ?? current(key));
    if (meanwhile !== undefined) {
      gate.release();
      return "overview" in meanwhile ? meanwhile.overview : meanwhile;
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
    const call: Promise<AccountsOverview> = bounded(
      store.overview(userId, providerId, { versionDates: anew || settling(key) }),
      callTimeoutMs,
      timer,
    ).then(
      (described) => {
        // `finish` runs whatever happens here: a permit is never lost.
        try {
          // Not kept if an account changed while it ran, nor if it says the opposite of a change
          // just made: then the page gets what that change did, not what Secrets Manager still
          // shows (stored, with no date known yet; or none).
          const { keep, answer } = settled(key, described);
          const shown = { accounts: answer.accounts.map(pageFields), removed: answer.removed };
          if (keep && generation(key) === started) kept.set(key, { at: now(), overview: shown });
          return shown;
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
  };
  /** Makes a change, after which no earlier answer is kept or shared, and notes what it did. */
  const change = async <T>(
    userId: number,
    providerId: string,
    make: () => Promise<T>,
    note: (result: T, began: number, changes: ReturnType<typeof changesOf>) => void,
  ): Promise<T> => {
    const key = keyOf(userId, providerId);
    const began = now();
    changed(key);
    try {
      const result = await make();
      note(result, began, changesOf(key));
      return result;
    } finally {
      changed(key);
    }
  };
  const noteStored = (
    { outcome }: StoreResult,
    account: number,
    name: string | undefined,
    began: number,
  ): [number, Change] => [
    account,
    { at: now(), began, stored: true, restored: outcome === "restored", name },
  ];

  return {
    overview,
    async describe(userId, providerId, deadline, account = 1) {
      const found = await overview(userId, providerId, deadline);
      if (found === LATE) return LATE;
      const one = found.accounts.find((other) => other.account === account);
      return one === undefined ? undefined : infoOf(one);
    },
    store: (userId, login, credential, token, options) =>
      change(
        userId,
        credential.providerId,
        () => store.store(userId, login, credential, token, options),
        (result, began, { accounts }) =>
          accounts.set(...noteStored(result, options?.account ?? 1, options?.name, began)),
      ),
    add: (userId, login, credential, token, options) =>
      change(
        userId,
        credential.providerId,
        () => store.add(userId, login, credential, token, options),
        (result, began, { accounts }) =>
          accounts.set(...noteStored(result, result.account, options?.name, began)),
      ),
    remove: (userId, providerId, options) =>
      change(
        userId,
        providerId,
        () => store.remove(userId, providerId, options),
        (result, _began, { accounts }) =>
          accounts.set(options?.account ?? 1, {
            at: now(),
            stored: false,
            freeAt: result.status === "removed" ? result.deletionDate : undefined,
          }),
      ),
    async rename(userId, providerId, account, name, options) {
      await change(
        userId,
        providerId,
        () => store.rename(userId, providerId, account, name, options),
        (_result, _began, changes) => (changes.labels = now()),
      );
    },
    reorder: (userId, providerId, order, options) =>
      change(
        userId,
        providerId,
        () => store.reorder(userId, providerId, order, options),
        (_result, _began, changes) => (changes.labels = now()),
      ),
  };
}

/** Only the fields the page reads: never anything else a store might return. */
function pageFields(one: PersonAccount): PersonAccount {
  return { account: one.account, ...infoOf(one) };
}

function infoOf(one: PersonAccount): PersonCredentialInfo {
  return {
    storedAt: one.storedAt,
    lastStoredAt: one.lastStoredAt,
    login: one.login,
    ...(one.auth === undefined ? {} : { auth: one.auth }),
    ...(one.legacy === true ? { legacy: true as const } : {}),
    ...(one.name === undefined ? {} : { name: one.name }),
    ...(one.order === undefined ? {} : { order: one.order }),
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
const describers = new WeakMap<PersonAccountStore, TokenDescriber>();

export function describerFor(store: PersonAccountStore): TokenDescriber {
  let describer = describers.get(store);
  if (describer === undefined) {
    describer = tokenDescriber(store);
    describers.set(store, describer);
  }
  return describer;
}
