import type { PersonAccountStore, PersonCredentialStore } from "@lgtmoose/person-credentials";

/**
 * For tests: a store that knows one account per provider, with what a page asks about several.
 * Its `overview` is `store.describe`, whose answers and failures the test decides; the rest
 * refuse. The same store always gives the same one, since a describer is kept per store.
 */
export function oneAccountStore(store: PersonCredentialStore): PersonAccountStore {
  const known = wrapped.get(store);
  if (known !== undefined) return known;
  const refuse = async () => {
    throw new Error("This store has one account per provider.");
  };
  const overview = async (userId: number, providerId: string) => {
    const info = await store.describe(userId, providerId);
    return { accounts: info === undefined ? [] : [{ ...info, account: 1 }], removed: [] };
  };
  const all: PersonAccountStore = {
    store: (...args) => store.store(...args),
    remove: (...args) => store.remove(...args),
    describe: (...args) => store.describe(...args),
    overview,
    list: async (userId, providerId) => (await overview(userId, providerId)).accounts,
    add: refuse,
    rename: refuse,
    reorder: refuse,
  };
  wrapped.set(store, all);
  return all;
}

const wrapped = new WeakMap<PersonCredentialStore, PersonAccountStore>();
