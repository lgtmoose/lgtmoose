import { mkdtemp, readFile, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  LEGACY_PERSONAL_PROVIDER_ID,
  PERSON_REMOVED_DESCRIPTION,
  PERSON_TOKEN_TOMBSTONE,
  SECRET_NAMES,
  isPersonTokenTombstone,
} from "@lgtmoose/config";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  COMPOSE_RUNNER_UID,
  PersonAccountError,
  PersonStoreNoTimeError,
  accountLabel,
  checkAccountName,
  findAccounts,
  nextAccountOrder,
  personSecretFile,
  secretsDirPersonStore,
  secretsManagerPersonStore,
  type PersonAccountStore,
  type PersonSecretsSender,
} from "./index.js";

/** Several accounts for one provider (NIC-2618): adding, ordering, naming and removing them. */

const token = (n: number | string) => `sk-ant-oat01-PERSONAL-SECRET-abcdefghij-${n}`;
const CLAUDE = { providerId: "claude", harness: "claude-code", auth: "oauth-token" } as const;
const KEY = { providerId: "claude", harness: "claude-code", auth: "api-key" } as const;
const ME = 42;

function named(name: string, message = name): Error {
  return Object.assign(new Error(message), { name });
}

interface Secret {
  description: string;
  scheduled: boolean;
  versions: Map<string, { value: string; stages: string[]; created: Date }>;
  tags: Map<string, string>;
  changed: Date;
}

/**
 * Secrets Manager with many secrets, as documented: nothing but a restore changes a secret that's
 * scheduled for deletion, and a version ID is written once. `before` runs ahead of each call, to
 * fail it or let another go first; `after` once it's applied, to lose its answer.
 */
function secretsManager() {
  const secrets = new Map<string, Secret>();
  const sent: { command: string; name: string; input: Record<string, unknown> }[] = [];
  const hooks: {
    before?: (command: string, name: string) => Promise<void> | void;
    after?: (command: string, name: string) => void;
  } = {};
  const put = (secret: Secret, id: string, value: string) => {
    if (secret.versions.has(id)) throw named("ResourceExistsException");
    for (const version of secret.versions.values()) {
      version.stages = version.stages.includes("AWSCURRENT") ? ["AWSPREVIOUS"] : [];
    }
    secret.versions.set(id, { value, stages: ["AWSCURRENT"], created: new Date() });
  };
  const apply = (command: string, name: string, input: Record<string, unknown>) => {
    const tags = (input.Tags ?? []) as { Key: string; Value: string }[];
    const secret = secrets.get(name);
    if (command === "CreateSecretCommand") {
      if (secret !== undefined) {
        throw secret.scheduled
          ? named("InvalidRequestException", "already scheduled for deletion")
          : named("ResourceExistsException");
      }
      const made: Secret = {
        description: input.Description as string,
        scheduled: false,
        versions: new Map(),
        changed: new Date(),
        tags: new Map(tags.map((tag) => [tag.Key, tag.Value])),
      };
      put(made, input.ClientRequestToken as string, input.SecretString as string);
      secrets.set(name, made);
      return {};
    }
    if (secret === undefined) throw named("ResourceNotFoundException");
    switch (command) {
      case "DescribeSecretCommand":
        return {
          Description: secret.description,
          LastChangedDate: secret.changed,
          ...(secret.scheduled ? { DeletedDate: new Date() } : {}),
          Tags: [...secret.tags].map(([Key, Value]) => ({ Key, Value })),
          VersionIdsToStages: Object.fromEntries(
            [...secret.versions].map(([id, version]) => [id, version.stages]),
          ),
        };
      case "ListSecretVersionIdsCommand":
        return {
          Versions: [...secret.versions].map(([VersionId, { created }]) => ({
            VersionId,
            CreatedDate: created,
          })),
        };
      case "RestoreSecretCommand":
        secret.scheduled = false;
        return {};
      default:
    }
    if (secret.scheduled) throw named("InvalidRequestException", "marked for deletion");
    secret.changed = new Date();
    switch (command) {
      case "UpdateSecretCommand":
        put(secret, input.ClientRequestToken as string, input.SecretString as string);
        secret.description = input.Description as string;
        return {};
      case "TagResourceCommand":
        for (const tag of tags) secret.tags.set(tag.Key, tag.Value);
        return {};
      case "UntagResourceCommand":
        for (const key of input.TagKeys as string[]) secret.tags.delete(key);
        return {};
      case "UpdateSecretVersionStageCommand":
        secret.versions.get(input.RemoveFromVersionId as string)!.stages = [];
        return {};
      case "DeleteSecretCommand":
        secret.scheduled = true;
        return { DeletionDate: new Date("2027-01-01T00:00:00Z") };
      default:
        throw new Error(`unexpected ${command}`);
    }
  };
  const client: PersonSecretsSender = {
    async send(sentCommand) {
      const command = sentCommand.constructor.name;
      const input = sentCommand.input as unknown as Record<string, unknown>;
      const name = (input.SecretId ?? input.Name) as string;
      await hooks.before?.(command, name);
      sent.push({ command, name, input });
      const answer = apply(command, name, input);
      hooks.after?.(command, name);
      return answer as never;
    },
  };
  /** The value an account's secret now gives a reader: undefined for none. */
  const value = (account: number) => {
    const secret = secrets.get(SECRET_NAMES.personProvider(ME, "claude", account));
    if (secret === undefined || secret.scheduled) return undefined;
    const current = [...secret.versions.values()].find((v) => v.stages.includes("AWSCURRENT"));
    return current === undefined || isPersonTokenTombstone(current.value)
      ? undefined
      : current.value;
  };
  const tag = (account: number, key: string) =>
    secrets.get(SECRET_NAMES.personProvider(ME, "claude", account))?.tags.get(key);
  return { client, secrets, sent, hooks, value, tag };
}

function aws(options: { callTimeoutMs?: number } = {}) {
  const manager = secretsManager();
  const warned: string[] = [];
  const store = secretsManagerPersonStore(manager.client, {
    ...options,
    sleep: async () => undefined,
    warn: (message, fields) => warned.push(message + JSON.stringify(fields)),
  });
  return { ...manager, store, warned };
}

const labels = async (store: PersonAccountStore) =>
  (await store.list(ME, "claude")).map((one) => `${one.account}:${accountLabel(one)}`);

describe("an account's name", () => {
  it("takes words, in any script, that fit a tag", () => {
    for (const name of [
      "work",
      "Work 2",
      "me@example.com",
      "a_b.c/d=e+f-g",
      "Büro",
      "仕事",
      "x".repeat(32),
    ]) {
      expect(checkAccountName(name)).toBe(true);
    }
    for (const name of ["", "  ", "x".repeat(33), "a:b", "a\nb", "a\u0000", "🎉", "-work", "a,b"]) {
      expect(checkAccountName(name)).not.toBe(true);
    }
    // What an unnamed account is called names that one alone.
    expect(checkAccountName("Account 3")).not.toBe(true);
    expect(checkAccountName("account 33")).not.toBe(true);
    expect(checkAccountName("Accounts")).toBe(true);
  });

  it("refuses what looks like a key, never quoting it", () => {
    for (const key of [
      token(1),
      "sk-proj-abc",
      "xai-abcdef",
      "eyJhbGciOi",
      "key_0123456789",
      "ghp_abc",
      "0a1b2c3d4e5f6a7b8c9d0e1f",
      "my aB3dE5fG7hJ9kL1mN3pQ",
    ]) {
      const refused = checkAccountName(key);
      expect(refused).toContain("looks like a key");
      expect(refused).not.toContain(key);
    }
  });

  it("finds an account by name in any case, or by number", () => {
    const accounts = [{ account: 1 }, { account: 2, name: "Work" }, { account: 3, name: "work" }];
    expect(findAccounts(accounts, " WORK ").map((one) => one.account)).toEqual([2, 3]);
    expect(findAccounts(accounts, "account 1")).toEqual([{ account: 1 }]);
    expect(findAccounts(accounts, "Account 2")).toEqual([{ account: 2, name: "Work" }]);
    expect(findAccounts(accounts, "Account 4")).toEqual([]);
  });
});

/** What both stores do alike. */
describe.each(["Secrets Manager", "compose"])("several accounts in %s", (kind) => {
  let dir: string;
  let store: PersonAccountStore;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "lgtmoose-accounts-"));
    store =
      kind === "compose" ? secretsDirPersonStore(dir, { uid: COMPOSE_RUNNER_UID }) : aws().store;
  });
  afterEach(() => rm(dir, { recursive: true, force: true }));

  it("adds after the one stored before accounts, and lists them in order", async () => {
    await store.store(ME, "dev", CLAUDE, token(1));
    expect(
      await store.add(ME, "dev", KEY, "sk-ant-api03-abcdefgh", { name: " Work " }),
    ).toMatchObject({ account: 2, outcome: "created" });
    await store.add(ME, "dev", CLAUDE, token(3));
    const accounts = await store.list(ME, "claude");
    expect(accounts).toMatchObject([
      { account: 1, auth: "oauth-token" },
      { account: 2, auth: "api-key", name: "Work", order: 2 },
      { account: 3, auth: "oauth-token", order: 3 },
    ]);
    expect(accounts.map(accountLabel)).toEqual(["Account 1", "Work", "Account 3"]);
    // Another provider's and another person's are apart.
    expect(await store.list(ME, "codex")).toEqual([]);
    expect(await store.list(43, "claude")).toEqual([]);
  });

  it("adds the very first one as account 1, which an older version uses", async () => {
    expect(await store.add(ME, "dev", CLAUDE, token(1), { name: "work" })).toMatchObject({
      account: 1,
    });
    expect(await store.describe(ME, "claude")).toMatchObject({ name: "work" });
    expect((await store.describe(ME, "claude"))?.order).toBeUndefined();
  });

  it("refuses a sixth, a name in use, and one that's a key, storing nothing", async () => {
    for (let n = 1; n <= 4; n++) await store.add(ME, "dev", CLAUDE, token(n), { name: `n${n}` });
    await expect(store.add(ME, "dev", CLAUDE, token(5), { name: "N2" })).rejects.toMatchObject({
      refusal: "name-taken",
    });
    await expect(store.add(ME, "dev", CLAUDE, token(5), { name: token(9) })).rejects.toMatchObject({
      refusal: "name",
    });
    expect(await store.list(ME, "claude")).toHaveLength(4);
    await store.add(ME, "dev", CLAUDE, token(5));
    const sixth = store.add(ME, "dev", CLAUDE, token(6), { name: "n6" });
    await expect(sixth).rejects.toBeInstanceOf(PersonAccountError);
    await expect(sixth).rejects.toMatchObject({ refusal: "full" });
    expect(await store.list(ME, "claude")).toHaveLength(5);
  });

  it("replaces one account's credential, keeping its name and place", async () => {
    await store.add(ME, "dev", CLAUDE, token(1));
    await store.add(ME, "dev", CLAUDE, token(2), { name: "work" });
    const options = { account: 2, name: "other", order: 9 };
    expect(await store.store(ME, "dev", CLAUDE, token("new"), options)).toMatchObject({
      outcome: "updated",
    });
    expect(await store.list(ME, "claude")).toMatchObject([
      { account: 1 },
      { account: 2, name: "work", order: 2 },
    ]);
  });

  it("reorders and renames without touching a credential, and refuses a partial order", async () => {
    for (const name of ["a", "b", "c"]) await store.add(ME, "dev", CLAUDE, token(name), { name });
    const before = (await store.list(ME, "claude")).map((one) => one.storedAt);
    const done = await store.reorder(ME, "claude", [3, 1, 2]);
    expect(done.failed).toBeUndefined();
    expect(done.accounts.map((one) => one.account)).toEqual([3, 1, 2]);
    await store.rename(ME, "claude", 1, "home");
    // Its own name again, in another case, isn't taken.
    await store.rename(ME, "claude", 1, "Home");
    expect(await labels(store)).toEqual(["3:c", "1:Home", "2:b"]);
    expect(
      (await store.list(ME, "claude"))
        .toSorted((a, b) => a.account - b.account)
        .map((one) => one.storedAt),
    ).toEqual(before);
    for (const order of [
      [1, 2],
      [1, 2, 2],
      [1, 2, 4],
      [1, 2, 3, 3],
    ]) {
      await expect(store.reorder(ME, "claude", order)).rejects.toMatchObject({ refusal: "order" });
    }
    await expect(store.rename(ME, "claude", 2, "C")).rejects.toMatchObject({
      refusal: "name-taken",
    });
    await expect(store.rename(ME, "claude", 4, "d")).rejects.toMatchObject({
      refusal: "not-stored",
    });
    expect(await labels(store)).toEqual(["3:c", "1:Home", "2:b"]);
  });

  it("removes account 1 alone: the others stay, and an older version finds none stored", async () => {
    for (const name of ["a", "b"]) await store.add(ME, "dev", CLAUDE, token(name), { name });
    expect(await store.remove(ME, "claude")).toMatchObject({ status: "removed" });
    expect(await labels(store)).toEqual(["2:b"]);
    // All an older version looks at.
    expect(await store.describe(ME, "claude")).toBeUndefined();
    // Stored again without a name, it doesn't take the removed one's name, nor its place.
    const order = nextAccountOrder(await store.list(ME, "claude"));
    await store.store(ME, "dev", CLAUDE, token("new"), { order });
    expect(await labels(store)).toEqual(["2:b", "1:Account 1"]);
  });

  it("removes a further account alone, and its number is the next add's, as a new account", async () => {
    for (const name of ["a", "b", "c"]) await store.add(ME, "dev", CLAUDE, token(name), { name });
    await store.reorder(ME, "claude", [2, 1, 3]);
    expect(await store.remove(ME, "claude", { account: 2 })).toMatchObject({ status: "removed" });
    expect(await labels(store)).toEqual(["1:a", "3:c"]);
    expect(await store.add(ME, "dev", KEY, "sk-ant-api03-abcdefgh")).toMatchObject({ account: 2 });
    expect(await labels(store)).toEqual(["1:a", "3:c", "2:Account 2"]);
    expect((await store.list(ME, "claude"))[2]).toMatchObject({ auth: "api-key", order: 4 });
  });

  it("gives adds at the same time a number each, and loses none", async () => {
    await store.store(ME, "dev", CLAUDE, token(1));
    const results = await Promise.all(
      [2, 3, 4].map((n) => store.add(ME, "dev", CLAUDE, token(n), { name: `n${n}` })),
    );
    expect(results.map((one) => one.account).toSorted((a, b) => a - b)).toEqual([2, 3, 4]);
    expect(await store.list(ME, "claude")).toHaveLength(4);
  });

  it("keeps the old Claude-only one as account 1, and won't label it until it's moved", async () => {
    if (kind !== "compose") return;
    await writeFile(personSecretFile(dir, ME), token(1));
    const claude = { ...CLAUDE, providerId: LEGACY_PERSONAL_PROVIDER_ID };
    expect(await store.add(ME, "dev", claude, token(2), { name: "b" })).toMatchObject({
      account: 2,
    });
    const id = LEGACY_PERSONAL_PROVIDER_ID;
    expect(await store.list(ME, id)).toMatchObject([
      { account: 1, legacy: true },
      { account: 2, name: "b" },
    ]);
    await expect(store.rename(ME, id, 1, "a")).rejects.toMatchObject({ refusal: "not-migrated" });
    await expect(store.reorder(ME, id, [2, 1])).rejects.toMatchObject({ refusal: "not-migrated" });
  });
});

describe("adding over a removed account on Secrets Manager", () => {
  it("restores its secret, brings neither its token nor its labels back, and tags before the value", async () => {
    const { store, value, tag, sent } = aws();
    await store.add(ME, "dev", CLAUDE, token(1));
    await store.add(ME, "dev", CLAUDE, token(2), { name: "old" });
    await store.remove(ME, "claude", { account: 2 });
    sent.length = 0;
    expect(await store.add(ME, "dev", KEY, "sk-ant-api03-abcdefgh")).toEqual({
      account: 2,
      outcome: "restored",
    });
    expect(value(2)).toBe("sk-ant-api03-abcdefgh");
    expect(tag(2, "lgtmoose:name")).toBe("");
    expect(tag(2, "lgtmoose:auth")).toBe("api-key");
    const writes = sent.filter(({ command }) => !/Describe|List|Create/.test(command));
    expect(writes.map(({ command }) => command)).toEqual([
      "RestoreSecretCommand",
      "UpdateSecretCommand",
      "TagResourceCommand",
      "UpdateSecretCommand",
    ]);
    // The claim: no token to any reader, this version or an older one.
    const claim = String(writes[1]?.input.SecretString);
    expect(isPersonTokenTombstone(claim)).toBe(true);
    expect(writes[1]?.input.Description).toBe(PERSON_REMOVED_DESCRIPTION);
    // The dashboard's role may tag only with the kind tag.
    expect(JSON.stringify(writes[2]?.input.Tags)).toContain('"lgtmoose:kind"');
  });

  it("reuses one whose deletion was never scheduled", async () => {
    const { store, value, hooks, warned, secrets } = aws();
    await store.add(ME, "dev", CLAUDE, token(1), { name: "mine" });
    hooks.before = (command) => {
      if (command === "DeleteSecretCommand") throw named("ThrottlingException");
    };
    expect(await store.remove(ME, "claude")).toMatchObject({ scheduled: false });
    expect(await store.list(ME, "claude")).toEqual([]);
    // Changed just now, it may be another add's claim, so an add passes over it.
    expect(await store.add(ME, "dev", CLAUDE, token("next"))).toMatchObject({ account: 2 });
    for (const secret of secrets.values()) secret.changed = new Date(Date.now() - 120_000);
    expect(await store.add(ME, "dev", CLAUDE, token("new"), { name: "again" })).toMatchObject({
      account: 1,
    });
    expect(value(1)).toBe(token("new"));
    expect(warned.join()).not.toMatch(/mine|again/);
  });

  // Every interleaving of adds over removed numbers is a store each, or a refusal: none is lost,
  // none is stored twice, and each keeps its own name and method.
  it("never lets one add overwrite another, however their calls fall", async () => {
    for (let seed = 1; seed <= 300; seed++) {
      const { store, hooks, value, tag } = aws();
      for (let n = 1; n <= 5; n++) await store.add(ME, "dev", CLAUDE, token(n));
      for (const account of [2, 3, 5]) await store.remove(ME, "claude", { account });
      let state = seed;
      hooks.before = async () => {
        state = (state * 48271) % 2147483647;
        for (let i = state % 9; i > 0; i--) await Promise.resolve();
      };
      const adds = [
        { credential: CLAUDE, value: token("a"), name: "a" },
        { credential: KEY, value: "sk-ant-api03-bbbbbbbb", name: "b" },
      ];
      const results = await Promise.all(
        adds.map((add) => store.add(ME, "dev", add.credential, add.value, { name: add.name })),
      );
      expect(results[0]?.account).not.toBe(results[1]?.account);
      for (const [i, { account }] of results.entries()) {
        expect(value(account)).toBe(adds[i]?.value);
        expect(tag(account, "lgtmoose:name")).toBe(adds[i]?.name);
        expect(tag(account, "lgtmoose:auth")).toBe(adds[i]?.credential.auth);
      }
      expect([value(1), value(4)]).toEqual([token(1), token(4)]);
    }
  });

  it("puts it back up for deletion when the value can't be written, holding no token", async () => {
    for (const failing of ["TagResourceCommand", "UpdateSecretCommand"]) {
      const { store, hooks, secrets, value } = aws();
      await store.add(ME, "dev", CLAUDE, token(1));
      await store.remove(ME, "claude");
      let seen = 0;
      hooks.before = (command) => {
        // The value's update is the second, after the claim's.
        if (command !== failing) return;
        seen += 1;
        if (failing === "TagResourceCommand" || seen === 2) throw named("ThrottlingException");
      };
      await expect(store.add(ME, "dev", CLAUDE, token(2))).rejects.toThrow("ThrottlingException");
      const [secret] = secrets.values();
      expect(secret?.scheduled).toBe(true);
      expect(secret?.description).toBe(PERSON_REMOVED_DESCRIPTION);
      hooks.before = () => undefined;
      expect(value(1)).toBeUndefined();
      expect(await store.add(ME, "dev", CLAUDE, token(3))).toMatchObject({ account: 1 });
    }
  });

  it("says it's stored when the value landed but its answer was lost", async () => {
    const { store, hooks, value } = aws();
    await store.add(ME, "dev", CLAUDE, token(1));
    await store.remove(ME, "claude");
    let updates = 0;
    hooks.after = (command) => {
      if (command === "UpdateSecretCommand" && ++updates === 2) throw named("TimeoutError");
    };
    expect(await store.add(ME, "dev", CLAUDE, token(2))).toEqual({
      account: 1,
      outcome: "restored",
    });
    expect(value(1)).toBe(token(2));
  });

  it("changes nothing without time for every call it may make", async () => {
    const { store, sent } = aws({ callTimeoutMs: 1000 });
    await store.add(ME, "dev", CLAUDE, token(1));
    sent.length = 0;
    await expect(
      store.add(ME, "dev", CLAUDE, token(2), { deadline: Date.now() + 5000 }),
    ).rejects.toBeInstanceOf(PersonStoreNoTimeError);
    await expect(
      store.rename(ME, "claude", 1, "x", { deadline: Date.now() + 500 }),
    ).rejects.toBeInstanceOf(PersonStoreNoTimeError);
    expect(sent.filter(({ command }) => !/Describe|List/.test(command))).toEqual([]);
  });

  it("logs the account's number, never its name", async () => {
    const { store, hooks, warned } = aws();
    await store.add(ME, "dev", CLAUDE, token(1));
    await store.add(ME, "dev", CLAUDE, token(2), { name: "Zebra" });
    hooks.before = (command) => {
      if (command === "UpdateSecretVersionStageCommand") throw named("AccessDeniedException");
    };
    await store.remove(ME, "claude", { account: 2 });
    expect(warned.join()).toContain("lgtmoose/person/42/claude/2");
    expect(warned.join()).not.toContain("Zebra");
  });
});

describe("a reorder that fails halfway", () => {
  it("leaves a valid order with every account in it, and says which", async () => {
    const { store, hooks, value } = aws();
    for (const name of ["a", "b", "c", "d"]) {
      await store.add(ME, "dev", CLAUDE, token(name), { name });
    }
    for (let good = 0; good < 4; good++) {
      await store.reorder(ME, "claude", [1, 2, 3, 4]);
      let tags = 0;
      hooks.before = (command) => {
        if (command === "TagResourceCommand" && ++tags > good) throw named("ThrottlingException");
      };
      const result = await store.reorder(ME, "claude", [4, 3, 2, 1]);
      hooks.before = () => undefined;
      expect(result.failed).toMatchObject({ name: "ThrottlingException" });
      // What it reports is what's stored.
      expect(result.accounts).toEqual(await store.list(ME, "claude"));
      expect(result.accounts.map((one) => one.account).toSorted((a, b) => a - b)).toEqual([
        1, 2, 3, 4,
      ]);
    }
    expect([1, 2, 3, 4].map(value)).toEqual(["a", "b", "c", "d"].map(token));
    // Asking again finishes it.
    expect((await store.reorder(ME, "claude", [4, 3, 2, 1])).failed).toBeUndefined();
    expect(await labels(store)).toEqual(["4:d", "3:c", "2:b", "1:a"]);
  });
});

describe("the compose files of several accounts", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "lgtmoose-accounts-"));
  });
  afterEach(() => rm(dir, { recursive: true, force: true }));

  it("keeps each account's name and place beside it, given to the runner, and removes them all", async () => {
    const given: string[] = [];
    const store = secretsDirPersonStore(dir, {
      uid: 0,
      chown: async (path) => void given.push(path),
    });
    await store.add(ME, "dev", CLAUDE, token(1));
    await store.add(ME, "dev", CLAUDE, token(2), { name: "work" });
    const file = personSecretFile(dir, ME, "claude", 2);
    expect(file).toBe(join(dir, "lgtmoose__person__42__claude__2"));
    expect(await readFile(`${file}.name`, "utf8")).toBe("work");
    expect(await readFile(`${file}.order`, "utf8")).toBe("2");
    expect(given).toEqual(expect.arrayContaining([file, `${file}.name`, `${file}.order`]));
    given.length = 0;
    await store.reorder(ME, "claude", [2, 1]);
    expect(given).toContain(`${file}.order`);
    await store.remove(ME, "claude", { account: 2 });
    await store.remove(ME, "claude");
    expect(await readdir(dir)).toEqual([]);
  });

  it("passes over a number another add has claimed, and takes one a killed add left", async () => {
    const store = secretsDirPersonStore(dir, { uid: COMPOSE_RUNNER_UID });
    const claim = `${personSecretFile(dir, ME, "claude")}.adding`;
    await writeFile(claim, "");
    expect(await store.add(ME, "dev", CLAUDE, token(1))).toMatchObject({ account: 2 });
    const old = new Date(Date.now() - 120_000);
    await utimes(claim, old, old);
    expect(await store.add(ME, "dev", CLAUDE, token(2))).toMatchObject({ account: 1 });
    expect(await readdir(dir)).not.toContain(claim);
  });

  it("says which files the runner can't read after a reorder", async () => {
    const store = secretsDirPersonStore(dir, { uid: 12345 });
    await store.add(ME, "dev", CLAUDE, token(1));
    const result = await store.reorder(ME, "claude", [1]);
    expect(result.runnerCannotRead).toContain(`${personSecretFile(dir, ME, "claude")}.order`);
  });
});

it("the tombstone a claim writes is the one older versions know", () => {
  expect(isPersonTokenTombstone(`${PERSON_TOKEN_TOMBSTONE} \t \t`)).toBe(true);
});
