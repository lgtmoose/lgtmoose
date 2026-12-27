import { MAX_PERSON_ACCOUNTS } from "@lgtmoose/config";
import type { PersonCredentialInfo } from "./store.js";
import { PersonTokenError } from "./token.js";

/**
 * A person's accounts for one personal provider (NIC-2618): up to `MAX_PERSON_ACCOUNTS`, each
 * with a fixed number, which names its secret, a place in their order, and a name only they see.
 * Names are the person's own words: never log one, store one in the database, or post one on
 * GitHub. Logs carry the number (it's in the secret's name).
 */

/** One stored account: what `describe` says of it, and its number. */
export interface PersonAccount extends PersonCredentialInfo {
  account: number;
}

/** A number that a removed account still holds. */
export interface RemovedAccount {
  account: number;
  /** When it's free again, at the earliest; undefined when its deletion isn't scheduled. */
  freeAt: Date | undefined;
}

export interface AccountsOverview {
  /** In the order reviews use them. */
  accounts: PersonAccount[];
  removed: RemovedAccount[];
}

/** The longest name an account may have, in characters. */
export const MAX_ACCOUNT_NAME = 32;

/** How values that are keys or tokens start: a name that does is most likely a pasted one. */
const KEY_START =
  /^(?:sk-|xai-|eyJ|key_|crsr_|sess-|gh[a-z]_|github_pat_|glpat-|lin_api_|AIza|AKIA|ASIA|ya29\.)/;
/** A long run of letters and digits mixed, as in the middle of a key. */
const KEY_RUN = /(?=[A-Za-z]*\d)(?=\d*[A-Za-z])[A-Za-z0-9]{20,}/;

/** What an account without a name is called; no other account may take one as its name. */
const DEFAULT_NAME = /^account \d+$/i;

/**
 * Why `name` can't be an account's name, or true when it can. It's a tag on AWS, so it takes the
 * characters every AWS service takes in one, and tags aren't secret, so nothing that looks like a
 * key. Never quotes the name.
 */
export function checkAccountName(name: string): true | string {
  const text = normalizeName(name);
  if (text === "") return "An account's name can't be empty.";
  // First, and without quoting it: a key pasted as a name must not be stored where it can be read.
  if (KEY_START.test(text) || KEY_RUN.test(text)) {
    return "That looks like a key or token, not a name. Names aren't secret: pick a word, such as work.";
  }
  if (Array.from(text).length > MAX_ACCOUNT_NAME) {
    return `An account's name is at most ${MAX_ACCOUNT_NAME} characters.`;
  }
  if (!/^[\p{L}\p{M}\p{N} _./=+@-]+$/u.test(text)) {
    return "An account's name takes letters, digits, spaces and _ . / = + - @ only.";
  }
  if (!/^[\p{L}\p{N}]/u.test(text)) return "An account's name starts with a letter or a digit.";
  if (DEFAULT_NAME.test(text)) {
    return "Account and a number is what an account without a name is called. Pick another name.";
  }
  return true;
}

function normalizeName(name: string): string {
  return name.trim().normalize("NFC");
}

/** An account's name from its tag or file: undefined without a valid one. */
export function storedAccountName(value: string | undefined): string | undefined {
  if (value === undefined || checkAccountName(value) !== true) return undefined;
  return normalizeName(value);
}

/** What an account is called to its owner: its name, or `Account <n>`. */
export function accountLabel(account: { account: number; name?: string | undefined }): string {
  return account.name ?? `Account ${account.account}`;
}

const sameName = (a: string, b: string) =>
  normalizeName(a).toLowerCase() === normalizeName(b).toLowerCase();

/**
 * The accounts `label` names: those with that name, whatever its case, or the one numbered `n`
 * for `Account n`, named or not. More than one only when two adds at once took the same name.
 */
export function findAccounts<T extends { account: number; name?: string | undefined }>(
  accounts: readonly T[],
  label: string,
): T[] {
  const number = accountNumber(label);
  return accounts.filter((one) =>
    number === undefined
      ? one.name !== undefined && sameName(one.name, label)
      : one.account === number,
  );
}

/** The number in `Account <n>`, when it's one an account may have. */
export function accountNumber(label: string): number | undefined {
  const text = normalizeName(label);
  if (!DEFAULT_NAME.test(text)) return undefined;
  const number = Number(text.slice("account ".length));
  return number >= 1 && number <= MAX_PERSON_ACCOUNTS ? number : undefined;
}

/** The order the broker uses them in: by place, else by number, ties by number. */
export function sortAccounts(accounts: readonly PersonAccount[]): PersonAccount[] {
  const place = (one: PersonAccount) => one.order ?? one.account;
  return accounts.toSorted((a, b) => place(a) - place(b) || a.account - b.account);
}

/**
 * The place that puts a new account last, or undefined with no other stored. 99 is the highest a
 * tag holds (`personAccountOrder`); past it, ties go by number until the person sets the order.
 */
export function nextAccountOrder(accounts: readonly PersonAccount[]): number | undefined {
  if (accounts.length === 0) return undefined;
  return Math.min(99, Math.max(...accounts.map((one) => one.order ?? one.account)) + 1);
}

/** Why a change to a person's accounts was refused, nothing changed. Never quotes a name. */
export type AccountRefusal =
  "name" | "name-taken" | "full" | "not-stored" | "not-migrated" | "order";

export class PersonAccountError extends PersonTokenError {
  constructor(
    readonly refusal: AccountRefusal,
    message: string,
  ) {
    super(message);
    this.name = "PersonAccountError";
  }
}

export function accountNotStored(): PersonAccountError {
  return new PersonAccountError(
    "not-stored",
    "That account isn't stored any more. Nothing changed.",
  );
}

/** Whether an add has a number to take: not one stored, nor one removed and not yet free. */
export function canAddAccount({ accounts, removed }: AccountsOverview): boolean {
  return accounts.length === 0 || accounts.length + removed.length < MAX_PERSON_ACCOUNTS;
}

/** When the first number a removed account holds is free again, when any is scheduled to be. */
export function nextFreeAt({ removed }: AccountsOverview): Date | undefined {
  return removed
    .flatMap(({ freeAt }) => (freeAt === undefined ? [] : [freeAt]))
    .toSorted((a, b) => a.getTime() - b.getTime())[0];
}

/** Why there's no room for another account, and what works now. */
export function accountsFull(overview: AccountsOverview): PersonAccountError {
  const { accounts, removed } = overview;
  const most = `the most it takes is ${MAX_PERSON_ACCOUNTS}`;
  const instead = "You can replace an account you have at any time.";
  if (removed.length === 0) {
    return new PersonAccountError(
      "full",
      `You have ${accounts.length} accounts stored for this provider: ${most}. ${instead}`,
    );
  }
  const free = nextFreeAt(overview);
  const when =
    free === undefined
      ? ""
      : ` The first is free again on ${free.toISOString().slice(0, 16).replace("T", " ")} UTC, or soon after.`;
  return new PersonAccountError(
    "full",
    `You have ${accounts.length} account${accounts.length === 1 ? "" : "s"} stored for this provider, and ` +
      `${removed.length} you removed still count${removed.length === 1 ? "s" : ""} until deleted: ${most}.${when} ${instead}`,
  );
}

/** The name as it's stored, or a `PersonAccountError`: not a valid one, or another account's. */
export function newAccountName(
  accounts: readonly PersonAccount[],
  name: string,
  /** The account being renamed, which may keep its own. */
  own?: number,
): string {
  const check = checkAccountName(name);
  if (check !== true) throw new PersonAccountError("name", check);
  if (findAccounts(accounts, name).some((one) => one.account !== own)) {
    throw new PersonAccountError(
      "name-taken",
      "You already have an account with that name for this provider.",
    );
  }
  return normalizeName(name);
}

/** What `accountChanges` needs of a store: reading the accounts, and writing one label. */
interface AccountLabels {
  list: (userId: number, providerId: string) => Promise<PersonAccount[]>;
  /** Writes one account's name or place, leaving its value alone. */
  label: (
    userId: number,
    providerId: string,
    account: number,
    key: "name" | "order",
    value: string,
  ) => Promise<readonly string[]>;
  /** Throws when there isn't time for this many calls. */
  timeFor: (deadline: number | undefined, calls: number) => void;
}

export interface ReorderResult {
  /** The accounts in the order they're now used, which a failure may have left part changed. */
  accounts: PersonAccount[];
  /** Why it stopped before every place was written. The order is still a valid one. */
  failed?: unknown;
  runnerCannotRead?: readonly string[];
}

/** `rename` and `reorder`, the same for every store. */
export function accountChanges({ list, label, timeFor }: AccountLabels) {
  const stored = async (userId: number, providerId: string) => {
    const accounts = await list(userId, providerId);
    return {
      accounts,
      // The old Claude-only secret has no number, and moving it copies neither label.
      mustNotBeOld: (changed: readonly PersonAccount[]) => {
        if (!changed.some((one) => one.legacy === true)) return;
        throw new PersonAccountError(
          "not-migrated",
          "One of these is still under its old name. Run lgtmoose migrate person-secrets first, or store it again.",
        );
      },
    };
  };
  return {
    async rename(
      userId: number,
      providerId: string,
      account: number,
      name: string,
      { deadline }: { deadline?: number | undefined } = {},
    ): Promise<{ runnerCannotRead?: readonly string[] }> {
      const { accounts, mustNotBeOld } = await stored(userId, providerId);
      const one = accounts.find((other) => other.account === account);
      if (one === undefined) throw accountNotStored();
      const checked = newAccountName(accounts, name, account);
      mustNotBeOld([one]);
      timeFor(deadline, 1);
      return blockedPaths(await label(userId, providerId, account, "name", checked));
    },
    async reorder(
      userId: number,
      providerId: string,
      order: readonly number[],
      { deadline }: { deadline?: number | undefined } = {},
    ): Promise<ReorderResult> {
      const { accounts, mustNotBeOld } = await stored(userId, providerId);
      const placed = order.map((number) => accounts.find((one) => one.account === number));
      if (
        placed.length !== accounts.length ||
        new Set(order).size !== order.length ||
        placed.includes(undefined)
      ) {
        throw new PersonAccountError("order", "The order must name each stored account once.");
      }
      const wanted = (placed as PersonAccount[]).map((one, i) => ({ ...one, order: i + 1 }));
      const changes = wanted.filter(
        (one) => accounts.find((other) => other.account === one.account)?.order !== one.order,
      );
      mustNotBeOld(changes);
      // Every place, or none is started.
      timeFor(deadline, changes.length);
      const blocked: string[] = [];
      try {
        for (const { account, order: place } of changes) {
          blocked.push(...(await label(userId, providerId, account, "order", String(place))));
        }
      } catch (failed) {
        // Each place stands on its own, so what's written is a valid order, but not the one asked
        // for: read back what it is.
        return { accounts: await list(userId, providerId), failed, ...blockedPaths(blocked) };
      }
      return { accounts: wanted, ...blockedPaths(blocked) };
    },
  };
}

function blockedPaths(paths: readonly string[]): { runnerCannotRead?: readonly string[] } {
  return paths.length === 0 ? {} : { runnerCannotRead: [...new Set(paths)] };
}
