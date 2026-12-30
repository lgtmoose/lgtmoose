import { UpdateSecretCommand } from "@aws-sdk/client-secrets-manager";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  LEGACY_PERSONAL_PROVIDER_ID,
  SECRET_NAMES,
  isPersonTokenTombstone,
} from "@lgtmoose/config";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  COMPOSE_RUNNER_UID,
  PersonAccountError,
  PersonAddUnconfirmedError,
  PersonStoreNoTimeError,
  accountLabel,
  canAddAccount,
  checkAccountName,
  findAccounts,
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
  deleted: Date;
}

/**
 * Secrets Manager with many secrets, as documented: nothing but a restore changes a secret that's
 * scheduled for deletion, and a version ID is written once. Tags are refused without the kind
 * tag, as the dashboard's role has it (`aws:RequestTag/lgtmoose:kind`). `before` runs ahead of each call, to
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
    if (
      ["CreateSecretCommand", "TagResourceCommand"].includes(command) &&
      !tags.some((tag) => tag.Key === "lgtmoose:kind" && tag.Value === "person-credential")
    ) {
      throw named("AccessDeniedException");
    }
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
        deleted: new Date(),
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
          ...(secret.scheduled ? { DeletedDate: secret.deleted } : {}),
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
        secret.deleted = new Date();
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

  it("gives two first accounts at once a number each, and loses neither", async () => {
    const both = ["a", "b"];
    const results = await Promise.all(
      both.map((name) => store.add(ME, "dev", CLAUDE, token(name), { name })),
    );
    expect(new Set(results.map((one) => one.account))).toEqual(new Set([1, 2]));
    expect(new Set(await labels(store))).toEqual(
      new Set(results.map(({ account }, i) => `${account}:${both[i]}`)),
    );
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
  });

  it("stores its first account again when the last is removed, without the old one's name", async () => {
    for (const name of ["a", "b"]) await store.add(ME, "dev", CLAUDE, token(name), { name });
    await store.remove(ME, "claude", { account: 2 });
    await store.remove(ME, "claude");
    // Its number is in the recovery window on AWS, and it's taken back all the same.
    expect(await store.add(ME, "dev", KEY, "sk-ant-api03-abcdefgh")).toMatchObject({ account: 1 });
    expect(await store.list(ME, "claude")).toMatchObject([{ account: 1, auth: "api-key" }]);
    expect(await labels(store)).toEqual(["1:Account 1"]);
  });

  it("only replaces an account that's still stored, with `replace`", async () => {
    await store.add(ME, "dev", CLAUDE, token(1));
    await store.add(ME, "dev", CLAUDE, token(2), { name: "b" });
    await store.remove(ME, "claude", { account: 2 });
    const replace = { account: 2, replace: true };
    await expect(store.store(ME, "dev", CLAUDE, token(3), replace)).rejects.toMatchObject({
      refusal: "not-stored",
    });
    expect(await labels(store)).toEqual(["1:Account 1"]);
    expect(
      await store.store(ME, "dev", CLAUDE, token(3), { account: 1, replace: true }),
    ).toMatchObject({ outcome: "updated" });
  });

  it("removes a further account alone, and never adds over one", async () => {
    for (const name of ["a", "b", "c"]) await store.add(ME, "dev", CLAUDE, token(name), { name });
    await store.reorder(ME, "claude", [2, 1, 3]);
    expect(await store.remove(ME, "claude", { account: 2 })).toMatchObject({ status: "removed" });
    expect(await labels(store)).toEqual(["1:a", "3:c"]);
    const { account } = await store.add(ME, "dev", KEY, "sk-ant-api03-abcdefgh");
    // Compose deletes a removed account's files at once, so its number is free at once.
    expect(account).toBe(kind === "compose" ? 2 : 4);
    expect(await labels(store)).toEqual(["1:a", "3:c", `${account}:Account ${account}`]);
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

describe("adding on Secrets Manager", () => {
  it("creates in one call, name and place included, and changes no other secret", async () => {
    const { store, sent, tag } = aws();
    await store.add(ME, "dev", CLAUDE, token(1));
    sent.length = 0;
    await store.add(ME, "dev", CLAUDE, token(2), { name: "work" });
    expect(sent.filter(({ command }) => !/Describe|List/.test(command))).toMatchObject([
      { command: "CreateSecretCommand", name: "lgtmoose/person/42/claude/2" },
    ]);
    expect([tag(2, "lgtmoose:name"), tag(2, "lgtmoose:order")]).toEqual(["work", "2"]);
  });

  it("counts removed accounts until they're deleted, and says when there's room", async () => {
    const { store, secrets, value } = aws();
    for (let n = 1; n <= 5; n++) await store.add(ME, "dev", CLAUDE, token(n));
    await store.remove(ME, "claude", { account: 2 });
    await store.remove(ME, "claude", { account: 4 });
    // AWS's docs give the date either as the request's or as the deletion's: read either way.
    const day = 24 * 60 * 60 * 1000;
    const later = new Date(Date.now() + 3 * day);
    secrets.get("lgtmoose/person/42/claude/2")!.deleted = new Date(Date.now() - 2 * day);
    secrets.get("lgtmoose/person/42/claude/4")!.deleted = later;
    const { removed } = await store.overview(ME, "claude");
    expect(removed.map((one) => one.account)).toEqual([2, 4]);
    expect(Math.round((removed[0]!.freeAt!.getTime() - Date.now()) / day)).toBe(5);
    const refused = store.add(ME, "dev", CLAUDE, token(6));
    await expect(refused).rejects.toMatchObject({
      refusal: "full",
      message: `You have 3 accounts stored for this provider, and 2 you removed still count until deleted: the most it takes is 5. The first is free again on ${later.toISOString().slice(0, 16).replace("T", " ")} UTC, or soon after. You can replace an account you have at any time.`,
    });
    // Replacing still works, and once one is deleted, so does adding.
    await store.store(ME, "dev", CLAUDE, token("new"), { account: 3, replace: true });
    expect(value(3)).toBe(token("new"));
    secrets.delete("lgtmoose/person/42/claude/4");
    expect(await store.add(ME, "dev", CLAUDE, token(6))).toMatchObject({ account: 4 });
  });

  it("passes over a removed one whose deletion was never scheduled", async () => {
    const { store, hooks, warned } = aws();
    await store.add(ME, "dev", CLAUDE, token(1));
    await store.add(ME, "dev", CLAUDE, token(2), { name: "mine" });
    hooks.before = (command) => {
      if (command === "DeleteSecretCommand") throw named("ThrottlingException");
    };
    expect(await store.remove(ME, "claude", { account: 2 })).toMatchObject({ scheduled: false });
    expect((await store.overview(ME, "claude")).removed).toEqual([
      { account: 2, freeAt: undefined },
    ]);
    expect(await store.add(ME, "dev", CLAUDE, token(3))).toMatchObject({ account: 3 });
    expect(warned.join()).not.toContain("mine");
  });

  it("never lets one add overwrite another, however their calls fall", async () => {
    for (let seed = 1; seed <= 200; seed++) {
      const { store, hooks, value, tag } = aws();
      for (let n = 1; n <= 3; n++) await store.add(ME, "dev", CLAUDE, token(n));
      await store.remove(ME, "claude", { account: 2 });
      let state = seed;
      hooks.before = async () => {
        state = (state * 48271) % 2147483647;
        for (let i = state % 9; i > 0; i--) await Promise.resolve();
      };
      const adds = [
        { credential: CLAUDE, value: token("a"), name: "a" },
        { credential: KEY, value: "sk-ant-api03-bbbbbbbb", name: "b" },
        { credential: CLAUDE, value: token("c"), name: "c" },
      ];
      const results = await Promise.allSettled(
        adds.map((add) => store.add(ME, "dev", add.credential, add.value, { name: add.name })),
      );
      // Two numbers are left: one add is refused, and the others are each stored whole.
      const refused = results.filter((one) => one.status === "rejected");
      expect(refused).toMatchObject([{ reason: { refusal: "full" } }]);
      for (const [i, one] of results.entries()) {
        if (one.status === "rejected") continue;
        const { account } = one.value;
        expect(value(account)).toBe(adds[i]?.value);
        expect(tag(account, "lgtmoose:name")).toBe(adds[i]?.name);
        expect(tag(account, "lgtmoose:auth")).toBe(adds[i]?.credential.auth);
      }
      expect([value(1), value(2), value(3)]).toEqual([token(1), undefined, token(3)]);
    }
  });

  it("never overwrites another first account, however the calls fall", async () => {
    for (let seed = 1; seed <= 200; seed++) {
      const { store, hooks, value, tag } = aws();
      let state = seed;
      hooks.before = async () => {
        state = (state * 48271) % 2147483647;
        for (let i = state % 9; i > 0; i--) await Promise.resolve();
      };
      const names = ["a", "b"];
      const results = await Promise.all(
        names.map((name) => store.add(ME, "dev", CLAUDE, token(name), { name })),
      );
      for (const [i, { account }] of results.entries()) {
        expect(value(account)).toBe(token(names[i]!));
        expect(tag(account, "lgtmoose:name")).toBe(names[i]);
      }
    }
  });

  it("keeps a first account that DescribeSecret doesn't show yet", async () => {
    const { store, secrets, hooks, value } = aws();
    await store.add(ME, "dev", CLAUDE, token(1));
    // As if it weren't there, for the look before the add only.
    const name = "lgtmoose/person/42/claude";
    const stored = secrets.get(name)!;
    secrets.delete(name);
    hooks.before = (command) => {
      if (command === "CreateSecretCommand") secrets.set(name, stored);
    };
    expect(await store.add(ME, "dev", CLAUDE, token(2))).toMatchObject({ account: 2 });
    expect([value(1), value(2)]).toEqual([token(1), token(2)]);
  });

  it("takes account 1 back when its removal never scheduled the deletion", async () => {
    const { store, hooks, value } = aws();
    await store.add(ME, "dev", CLAUDE, token(1), { name: "old" });
    hooks.before = (command) => {
      if (command === "DeleteSecretCommand") throw named("ThrottlingException");
    };
    await store.remove(ME, "claude");
    expect(await store.add(ME, "dev", CLAUDE, token(2))).toMatchObject({ account: 1 });
    expect(value(1)).toBe(token(2));
    expect(await labels(store)).toEqual(["1:Account 1"]);
  });

  it("takes account 1 back with every other number still held", async () => {
    const { store } = aws();
    for (let n = 1; n <= 5; n++) await store.add(ME, "dev", CLAUDE, token(n));
    for (let n = 1; n <= 5; n++) await store.remove(ME, "claude", { account: n });
    const overview = await store.overview(ME, "claude");
    expect(overview.removed).toHaveLength(5);
    expect(canAddAccount(overview)).toBe(true);
    expect(await store.add(ME, "dev", CLAUDE, token(6))).toMatchObject({ account: 1 });
  });

  it("finds a first create that landed unanswered, and says when it can't tell", async () => {
    const lost = aws();
    lost.hooks.after = (command) => {
      if (command === "CreateSecretCommand") throw named("TimeoutError");
    };
    expect(await lost.store.add(ME, "dev", CLAUDE, token(1))).toEqual({
      account: 1,
      outcome: "created",
    });
    const never = aws();
    never.hooks.before = (command) => {
      if (command === "CreateSecretCommand") throw named("TimeoutError");
    };
    await expect(never.store.add(ME, "dev", CLAUDE, token(1))).rejects.toBeInstanceOf(
      PersonAddUnconfirmedError,
    );
  });

  it("passes on a create that AWS refused, which can't have landed", async () => {
    const { store, hooks, sent } = aws();
    await store.add(ME, "dev", CLAUDE, token(1));
    hooks.before = (command) => {
      if (command === "CreateSecretCommand") throw named("ThrottlingException");
    };
    sent.length = 0;
    await expect(store.add(ME, "dev", CLAUDE, token(2))).rejects.toMatchObject({
      name: "ThrottlingException",
    });
    // Only the look before it: none for whether it landed.
    expect(sent.filter(({ command }) => command === "DescribeSecretCommand")).toHaveLength(5);
  });

  it("finds a create that landed unanswered, and says when it can't tell", async () => {
    const { store, hooks, value } = aws();
    await store.add(ME, "dev", CLAUDE, token(1));
    hooks.after = (command) => {
      if (command === "CreateSecretCommand") throw named("TimeoutError");
    };
    expect(await store.add(ME, "dev", CLAUDE, token(2))).toEqual({
      account: 2,
      outcome: "created",
    });
    hooks.after = () => undefined;
    hooks.before = (command) => {
      if (command === "CreateSecretCommand") throw named("TimeoutError");
    };
    const lost = store.add(ME, "dev", CLAUDE, token(3));
    await expect(lost).rejects.toBeInstanceOf(PersonAddUnconfirmedError);
    await expect(lost).rejects.toThrow("safe to add it again");
    expect([value(1), value(2)]).toEqual([token(1), token(2)]);
  });

  it("changes nothing without time for the calls it may make", async () => {
    const { store, sent } = aws({ callTimeoutMs: 1000 });
    await store.add(ME, "dev", CLAUDE, token(1));
    sent.length = 0;
    for (const change of [
      store.add(ME, "dev", CLAUDE, token(2), { deadline: Date.now() + 1500 }),
      store.rename(ME, "claude", 1, "x", { deadline: Date.now() + 500 }),
    ]) {
      await expect(change).rejects.toBeInstanceOf(PersonStoreNoTimeError);
    }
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

describe("a replacement while the account is removed", () => {
  // It looks (two calls), looks again, tags the new method, writes the value, tags the rest.
  it.each([1, 2, 3, 4, 5, 6])(
    "brings nothing back when the removal comes before call %i",
    async (when) => {
      const { store, hooks, value } = aws();
      await store.add(ME, "dev", CLAUDE, token(1));
      await store.add(ME, "dev", CLAUDE, token(2), { name: "b" });
      let calls = 0;
      let removing = false;
      hooks.before = async () => {
        if (removing || ++calls !== when) return;
        removing = true;
        await store.remove(ME, "claude", { account: 2 });
      };
      const replace = store.store(ME, "dev", KEY, "sk-ant-api03-abcdefgh", {
        account: 2,
        replace: true,
      });
      // Once the value is written, the removal takes that one away.
      if (when === 6) await expect(replace).resolves.toMatchObject({ outcome: "updated" });
      else await expect(replace).rejects.toMatchObject({ refusal: "not-stored" });
      expect(removing).toBe(true);
      expect(value(2)).toBeUndefined();
      expect(await labels(store)).toEqual(["1:Account 1"]);
      expect((await store.overview(ME, "claude")).removed).toMatchObject([{ account: 2 }]);
    },
  );
});

describe("an overview without version dates (NIC-2619)", () => {
  const FIRST = SECRET_NAMES.personProvider(ME, "claude");
  const DAY = 86_400_000;
  /** The first account, and how many ListSecretVersionIds calls it took. */
  const seen = async ({ store, sent }: ReturnType<typeof aws>) => {
    sent.length = 0;
    const [one] = (await store.overview(ME, "claude", { versionDates: false })).accounts;
    const asked = sent.filter(({ command }) => command === "ListSecretVersionIdsCommand").length;
    // Always the date shown with the version dates.
    const [full] = (await store.overview(ME, "claude")).accounts;
    expect(one?.storedAt).toEqual(full?.storedAt);
    return { one, asked, versionAt: full?.versionStoredAt };
  };
  const stored = async () => {
    const manager = aws();
    await manager.store.store(ME, "dev", CLAUDE, token(1));
    return manager;
  };
  /** Moves every date so far a day back, tag and version, as if stored then. */
  const aDayOn = ({ secrets }: ReturnType<typeof aws>) => {
    const secret = secrets.get(FIRST)!;
    for (const version of secret.versions.values()) {
      version.created = new Date(version.created.getTime() - DAY);
    }
    const [fingerprint, at, version] = secret.tags.get("lgtmoose:first-stored")!.split("/");
    const earlier = new Date(Date.parse(at!) - DAY).toISOString();
    secret.tags.set("lgtmoose:first-stored", `${fingerprint}/${earlier}/${version}`);
    return new Date(earlier);
  };

  it("takes the date from the tag, for every method and account, and after a replacement", async () => {
    const manager = await stored();
    await manager.store.add(ME, "dev", KEY, "sk-ant-api03-abcdefgh");
    await manager.store.store(ME, "dev", CLAUDE, token(2));
    manager.sent.length = 0;
    const { accounts } = await manager.store.overview(ME, "claude", { versionDates: false });
    expect(accounts).toHaveLength(2);
    for (const one of accounts) {
      expect(one.storedAt).toBeInstanceOf(Date);
      expect(one).toMatchObject({ versionStoredAt: undefined, lastStoredAt: undefined });
    }
    expect(manager.sent.map(({ command }) => command)).not.toContain("ListSecretVersionIdsCommand");
  });

  it("keeps the first date of the same token stored again", async () => {
    const manager = await stored();
    const first = aDayOn(manager);
    await manager.store.store(ME, "dev", CLAUDE, token(1));
    expect(await seen(manager)).toMatchObject({ asked: 0, one: { storedAt: first } });
  });

  it("asks for a credential with no tag, or one that isn't a date", async () => {
    for (const tag of [undefined, "yesterday"]) {
      const manager = await stored();
      const { tags } = manager.secrets.get(FIRST)!;
      if (tag === undefined) tags.delete("lgtmoose:first-stored");
      else tags.set("lgtmoose:first-stored", tag);
      const { one, asked, versionAt } = await seen(manager);
      expect(asked).toBe(1);
      expect(one?.storedAt).toEqual(versionAt);
      expect(one?.lastStoredAt).toEqual(versionAt);
    }
  });

  it("asks when the value was replaced and the tag wasn't", async () => {
    // The tags' write failed after the value's.
    const failed = await stored();
    const old = aDayOn(failed);
    failed.hooks.before = (command) => {
      if (command === "TagResourceCommand") throw named("ThrottlingException");
    };
    expect(await failed.store.store(ME, "dev", CLAUDE, token(2))).toMatchObject({ tagged: false });
    // Something that knows no such tag wrote the value.
    const other = await stored();
    aDayOn(other);
    await other.client.send(
      new UpdateSecretCommand({
        SecretId: FIRST,
        SecretString: token(2),
        ClientRequestToken: "other",
      }),
    );
    for (const manager of [failed, other]) {
      const { one, asked, versionAt } = await seen(manager);
      expect(asked).toBe(1);
      expect(one?.storedAt).toEqual(versionAt);
      expect(one?.storedAt?.getTime()).toBeGreaterThan(old.getTime());
    }
  });

  it("keeps the date when a replacement's value doesn't land", async () => {
    const manager = await stored();
    const first = aDayOn(manager);
    manager.hooks.before = (command) => {
      if (command === "UpdateSecretCommand") throw named("ValidationException");
    };
    await expect(manager.store.store(ME, "dev", KEY, "sk-ant-api03-abcdefgh")).rejects.toThrow();
    expect(await seen(manager)).toMatchObject({ asked: 0, one: { storedAt: first } });
  });

  it("shows none once removed, scheduled for deletion or not, and a new date once stored again", async () => {
    for (const scheduled of [true, false]) {
      const manager = await stored();
      const old = aDayOn(manager);
      manager.hooks.before = (command) => {
        if (command === "DeleteSecretCommand" && !scheduled) throw named("ThrottlingException");
      };
      await manager.store.remove(ME, "claude");
      expect(await seen(manager)).toMatchObject({ asked: 0, one: undefined });
      await manager.store.store(ME, "dev", CLAUDE, token(2));
      const { one, asked } = await seen(manager);
      expect(asked).toBe(0);
      expect(one?.storedAt?.getTime()).toBeGreaterThan(old.getTime());
    }
  });
});

describe("without the permission for the dates (ListSecretVersionIds)", () => {
  it("adds, lists, replaces, orders and removes, with the dates it can't read left out", async () => {
    const { store, hooks } = aws();
    hooks.before = (command) => {
      if (command === "ListSecretVersionIdsCommand") throw named("AccessDeniedException");
    };
    await store.store(ME, "dev", CLAUDE, token(1));
    await store.add(ME, "dev", KEY, "sk-ant-api03-abcdefgh", { name: "b" });
    const [one] = await store.list(ME, "claude");
    expect(one).toMatchObject({ account: 1, auth: "oauth-token", login: "dev" });
    expect(one).toMatchObject({ versionStoredAt: undefined, lastStoredAt: undefined });
    expect(
      await store.store(ME, "dev", CLAUDE, token(3), { account: 1, replace: true }),
    ).toMatchObject({ outcome: "updated" });
    await store.reorder(ME, "claude", [2, 1]);
    expect(await labels(store)).toEqual(["2:b", "1:Account 1"]);
    expect(await store.remove(ME, "claude", { account: 2 })).toMatchObject({ status: "removed" });
  });

  it("hides no other failure", async () => {
    for (const [command, error] of [
      ["ListSecretVersionIdsCommand", "ThrottlingException"],
      ["DescribeSecretCommand", "AccessDeniedException"],
    ]) {
      const { store, hooks } = aws();
      await store.store(ME, "dev", CLAUDE, token(1));
      hooks.before = (sent) => {
        if (sent === command) throw named(error!);
      };
      await expect(store.list(ME, "claude")).rejects.toMatchObject({ name: error });
    }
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

  it("leaves nothing behind when an add is refused, and passes over another under way", async () => {
    const store = secretsDirPersonStore(dir, { uid: COMPOSE_RUNNER_UID });
    await store.add(ME, "dev", CLAUDE, token(1));
    const before = await readdir(dir);
    await expect(store.add(ME, "dev", CLAUDE, "not a token", { name: "b" })).rejects.toThrow();
    expect(await readdir(dir)).toEqual(before);
    // One whose method's file is there is another add's, under way.
    await writeFile(`${personSecretFile(dir, ME, "claude", 2)}.auth`, "oauth-token");
    expect(await store.add(ME, "dev", CLAUDE, token(3))).toMatchObject({ account: 3 });
    // The first's too.
    await writeFile(`${personSecretFile(dir, 43, "claude")}.auth`, "oauth-token");
    expect(await store.add(43, "dev", CLAUDE, token(1))).toMatchObject({ account: 2 });
  });

  it("says which files the runner can't read after a reorder", async () => {
    const store = secretsDirPersonStore(dir, { uid: 12345 });
    await store.add(ME, "dev", CLAUDE, token(1));
    const result = await store.reorder(ME, "claude", [1]);
    expect(result.runnerCannotRead).toContain(`${personSecretFile(dir, ME, "claude")}.order`);
  });
});
