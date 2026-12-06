import { mkdir, mkdtemp, readFile, readdir, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  LEGACY_PERSONAL_PROVIDER_ID,
  PERSON_REMOVED_DESCRIPTION,
  PERSON_TOKEN_TOMBSTONE,
  personFirstStoredTag,
} from "@lgtmoose/config";
import {
  COMPOSE_RUNNER_UID,
  migratePersonSecretFiles,
  migratePersonSecrets,
  personTokenFingerprint,
  secretsDirPersonStore,
  secretsManagerPersonStore,
  type MigrateSender,
  type PersonSecretsSender,
} from "./index.js";

const TOKEN = "sk-ant-oat01-PERSONAL-SECRET-abcdefghijklmnop";
const NEW = `lgtmoose/person/42/${LEGACY_PERSONAL_PROVIDER_ID}`;

/** Secrets Manager with several secrets: value, description, tags, versions, deletion. */
function secretsManager() {
  type Secret = {
    value: string;
    description: string;
    tags: Map<string, string>;
    current: string;
    scheduled: boolean;
    /** When its current version was made. */
    created?: Date;
  };
  const secrets = new Map<string, Secret>();
  const sent: { command: string; secret: string }[] = [];
  const notFound = () => Object.assign(new Error("missing"), { name: "ResourceNotFoundException" });
  const client = {
    async send(command: { constructor: { name: string }; input: unknown }) {
      const name = command.constructor.name;
      const input = command.input as Record<string, string | undefined> & { Tags?: unknown };
      const id = String(input.SecretId ?? input.Name ?? "");
      sent.push({ command: name, secret: id });
      const secret = secrets.get(id);
      const tagsOf = (list: unknown) =>
        new Map(((list ?? []) as { Key: string; Value: string }[]).map((t) => [t.Key, t.Value]));
      switch (name) {
        case "ListSecretsCommand":
          return { SecretList: [...secrets.keys()].map((Name) => ({ Name })) };
        case "CreateSecretCommand":
          if (secret !== undefined) {
            throw Object.assign(new Error("exists"), { name: "ResourceExistsException" });
          }
          secrets.set(id, {
            value: String(input.SecretString),
            description: String(input.Description),
            tags: tagsOf(input.Tags),
            current: String(input.ClientRequestToken),
            scheduled: false,
          });
          return {};
        case "TagResourceCommand":
          if (secret === undefined) throw notFound();
          for (const [key, value] of tagsOf(input.Tags)) secret.tags.set(key, value);
          return {};
        case "UpdateSecretCommand":
          if (secret === undefined) throw notFound();
          secret.value = String(input.SecretString);
          if (input.Description !== undefined) secret.description = String(input.Description);
          secret.current = String(input.ClientRequestToken);
          return {};
        case "DeleteSecretCommand":
          if (secret === undefined) throw notFound();
          secret.scheduled = true;
          return { DeletionDate: new Date() };
        case "GetSecretValueCommand":
          if (secret === undefined) throw notFound();
          return { SecretString: secret.value };
        case "ListSecretVersionIdsCommand":
          return {
            Versions:
              secret?.created === undefined
                ? []
                : [{ VersionId: secret.current, CreatedDate: secret.created }],
          };
        case "DescribeSecretCommand":
          if (secret === undefined) throw notFound();
          return {
            Description: secret.description,
            ...(secret.scheduled ? { DeletedDate: new Date() } : {}),
            Tags: [...secret.tags].map(([Key, Value]) => ({ Key, Value })),
            VersionIdsToStages: { [secret.current]: ["AWSCURRENT"] },
          };
        default:
          return {};
      }
    },
  };
  return { client: client as unknown as PersonSecretsSender & MigrateSender, secrets, sent };
}

describe("migratePersonSecrets", () => {
  it("copies an old token with its login and first date, then tombstones the old one", async () => {
    const sm = secretsManager();
    const first = new Date("2026-01-02T00:00:00.000Z");
    sm.secrets.set("lgtmoose/person/42", {
      value: TOKEN,
      description: "Claude token",
      tags: new Map([
        ["lgtmoose:login", "dev"],
        [
          "lgtmoose:first-stored",
          personFirstStoredTag(personTokenFingerprint(TOKEN, "lgtmoose/person/42"), first, "v1"),
        ],
      ]),
      current: "v1",
      scheduled: false,
    });
    const store = secretsManagerPersonStore(sm.client, { warn: () => undefined });
    expect(await migratePersonSecrets(sm.client, store)).toEqual({
      migrated: [42],
      superseded: [],
      skipped: [],
      warnings: [],
    });
    const copied = sm.secrets.get(NEW);
    expect(copied?.value).toBe(TOKEN);
    expect(copied?.tags.get("lgtmoose:login")).toBe("dev");
    expect(copied?.tags.get("lgtmoose:provider")).toBe(LEGACY_PERSONAL_PROVIDER_ID);
    expect(copied?.tags.get("lgtmoose:first-stored")).toContain(first.toISOString());
    const old = sm.secrets.get("lgtmoose/person/42");
    expect(old?.value).toBe(PERSON_TOKEN_TOMBSTONE);
    expect(old?.scheduled).toBe(true);
    // Running it again finds nothing to do.
    expect(await migratePersonSecrets(sm.client, store)).toEqual({
      migrated: [],
      superseded: [],
      skipped: [],
      warnings: [],
    });
  });

  it("never copies an old token over a new one the person removed", async () => {
    const sm = secretsManager();
    sm.secrets.set("lgtmoose/person/42", {
      value: TOKEN,
      description: "Claude token",
      tags: new Map([["lgtmoose:login", "dev"]]),
      current: "v1",
      scheduled: false,
    });
    // They stored a new one, then removed it: scheduled for deletion, holding the tombstone.
    sm.secrets.set(NEW, {
      value: PERSON_TOKEN_TOMBSTONE,
      description: PERSON_REMOVED_DESCRIPTION,
      tags: new Map(),
      current: "t1",
      scheduled: true,
    });
    const store = secretsManagerPersonStore(sm.client, { warn: () => undefined });
    expect(await migratePersonSecrets(sm.client, store)).toMatchObject({
      migrated: [],
      superseded: [42],
    });
    expect(sm.secrets.get(NEW)?.value).toBe(PERSON_TOKEN_TOMBSTONE);
    expect(sm.secrets.get("lgtmoose/person/42")?.value).toBe(PERSON_TOKEN_TOMBSTONE);
  });

  it("warns on a migrated person whose old secret's deletion couldn't be scheduled", async () => {
    const sm = secretsManager();
    sm.secrets.set("lgtmoose/person/42", {
      value: TOKEN,
      description: "Claude token",
      tags: new Map([["lgtmoose:login", "dev"]]),
      current: "v1",
      scheduled: false,
    });
    const client = {
      send: (command: { constructor: { name: string }; input: unknown }) =>
        command.constructor.name === "DeleteSecretCommand"
          ? Promise.reject(Object.assign(new Error("slow"), { name: "ThrottlingException" }))
          : sm.client.send(command as never),
    } as unknown as PersonSecretsSender & MigrateSender;
    const store = secretsManagerPersonStore(client, { warn: () => undefined });
    expect(await migratePersonSecrets(client, store)).toEqual({
      migrated: [42],
      superseded: [],
      skipped: [],
      warnings: [
        {
          userId: 42,
          reason:
            "copied, and the old secret holds the tombstone, but its deletion isn't scheduled",
        },
      ],
    });
  });

  it("reports one person's failure and goes on with the others", async () => {
    const sm = secretsManager();
    for (const id of [42, 43]) {
      sm.secrets.set(`lgtmoose/person/${id}`, {
        value: TOKEN,
        description: "Claude token",
        tags: new Map([["lgtmoose:login", `dev${id}`]]),
        current: "v1",
        scheduled: false,
      });
    }
    const client = {
      send: (command: { constructor: { name: string }; input: { SecretId?: string } }) =>
        command.constructor.name === "GetSecretValueCommand" &&
        command.input.SecretId === "lgtmoose/person/42"
          ? Promise.reject(Object.assign(new Error("slow"), { name: "ThrottlingException" }))
          : sm.client.send(command as never),
    } as unknown as PersonSecretsSender & MigrateSender;
    const store = secretsManagerPersonStore(client, { warn: () => undefined });
    expect(await migratePersonSecrets(client, store)).toEqual({
      migrated: [43],
      superseded: [],
      skipped: [{ userId: 42, reason: "failed (ThrottlingException)" }],
      warnings: [],
    });
  });

  it("counts a copy as moved when its old secret can't be removed", async () => {
    const sm = secretsManager();
    sm.secrets.set("lgtmoose/person/42", {
      value: TOKEN,
      description: "Claude token",
      tags: new Map([["lgtmoose:login", "dev"]]),
      current: "v1",
      scheduled: false,
    });
    let copied = false;
    const client = {
      send: (command: { constructor: { name: string }; input: { SecretId?: string } }) => {
        if (command.constructor.name === "CreateSecretCommand") copied = true;
        // Once the copy exists, the old one's removal fails.
        return copied &&
          command.constructor.name === "UpdateSecretCommand" &&
          command.input.SecretId === "lgtmoose/person/42"
          ? Promise.reject(Object.assign(new Error("down"), { name: "InternalServiceError" }))
          : sm.client.send(command as never);
      },
    } as unknown as PersonSecretsSender & MigrateSender;
    const store = secretsManagerPersonStore(client, { warn: () => undefined });
    const report = await migratePersonSecrets(client, store);
    expect(report.migrated).toEqual([42]);
    expect(report.skipped).toEqual([]);
    expect(report.warnings).toEqual([
      { userId: 42, reason: expect.stringContaining("the old secret couldn't be removed") },
    ]);
  });

  it("carries an untagged token's age from its version's date", async () => {
    const sm = secretsManager();
    const created = new Date("2025-06-07T00:00:00.000Z");
    sm.secrets.set("lgtmoose/person/42", {
      value: TOKEN,
      description: "Claude token",
      tags: new Map([["lgtmoose:login", "dev"]]),
      current: "v1",
      scheduled: false,
      created,
    });
    const store = secretsManagerPersonStore(sm.client, { warn: () => undefined });
    expect((await migratePersonSecrets(sm.client, store)).migrated).toEqual([42]);
    expect(sm.secrets.get(NEW)?.tags.get("lgtmoose:first-stored")).toContain(created.toISOString());
  });

  it("goes on, and says so, when a copy's first date can't be tagged", async () => {
    const sm = secretsManager();
    const first = new Date("2026-01-02T00:00:00.000Z");
    for (const id of [42, 43]) {
      const name = `lgtmoose/person/${id}`;
      sm.secrets.set(name, {
        value: TOKEN,
        description: "Claude token",
        tags: new Map([
          ["lgtmoose:login", "dev"],
          [
            "lgtmoose:first-stored",
            personFirstStoredTag(personTokenFingerprint(TOKEN, name), first, "v1"),
          ],
        ]),
        current: "v1",
        scheduled: false,
      });
    }
    // Tagging 42's copy fails.
    const client = {
      send: (command: { constructor: { name: string }; input: unknown }) =>
        command.constructor.name === "TagResourceCommand" &&
        (command.input as { SecretId?: string }).SecretId === NEW
          ? Promise.reject(Object.assign(new Error("slow"), { name: "ThrottlingException" }))
          : sm.client.send(command as never),
    } as unknown as PersonSecretsSender & MigrateSender;
    const store = secretsManagerPersonStore(client, { warn: () => undefined });
    const report = await migratePersonSecrets(client, store);
    expect(report.migrated.toSorted((a, b) => a - b)).toEqual([42, 43]);
    // Migrated with a warning, not also skipped.
    expect(report.skipped).toEqual([]);
    expect(report.warnings).toEqual([
      {
        userId: 42,
        reason:
          "copied, but the date it was first stored couldn't be carried over (ThrottlingException)",
      },
    ]);
    // Both copied, and both old tokens tombstoned; only 43's copy keeps its first date.
    expect(sm.secrets.get(NEW)?.value).toBe(TOKEN);
    expect(sm.secrets.get(NEW)?.tags.get("lgtmoose:first-stored")).not.toContain(
      first.toISOString(),
    );
    expect(
      sm.secrets
        .get(`lgtmoose/person/43/${LEGACY_PERSONAL_PROVIDER_ID}`)
        ?.tags.get("lgtmoose:first-stored"),
    ).toContain(first.toISOString());
    expect(sm.secrets.get("lgtmoose/person/42")?.value).toBe(PERSON_TOKEN_TOMBSTONE);
  });

  it("keeps a new credential stored since, and only removes the old token", async () => {
    const sm = secretsManager();
    sm.secrets.set("lgtmoose/person/42", {
      value: TOKEN,
      description: "Claude token",
      tags: new Map([["lgtmoose:login", "dev"]]),
      current: "v1",
      scheduled: false,
    });
    sm.secrets.set(NEW, {
      value: `${TOKEN}-new`,
      description: "new",
      tags: new Map([["lgtmoose:auth", "oauth-token"]]),
      current: "v2",
      scheduled: false,
    });
    const store = secretsManagerPersonStore(sm.client, { warn: () => undefined });
    expect(await migratePersonSecrets(sm.client, store)).toMatchObject({ superseded: [42] });
    expect(sm.secrets.get(NEW)?.value).toBe(`${TOKEN}-new`);
    expect(sm.secrets.get("lgtmoose/person/42")?.scheduled).toBe(true);
  });

  it("leaves names that aren't the old shape, and removed ones, alone", async () => {
    const sm = secretsManager();
    sm.secrets.set("lgtmoose/person/7/codex", {
      value: "sk-x",
      description: "codex",
      tags: new Map(),
      current: "v1",
      scheduled: false,
    });
    sm.secrets.set("lgtmoose/person/8", {
      value: PERSON_TOKEN_TOMBSTONE,
      description: "x",
      tags: new Map(),
      current: "v1",
      scheduled: true,
    });
    const store = secretsManagerPersonStore(sm.client, { warn: () => undefined });
    expect(await migratePersonSecrets(sm.client, store)).toEqual({
      migrated: [],
      superseded: [],
      skipped: [],
      warnings: [],
    });
    expect(sm.sent.filter((call) => call.command === "GetSecretValueCommand")).toEqual([]);
  });
});

describe("migratePersonSecretFiles", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "lgtmoose-migrate-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("moves each old file to the provider's, with its login, and deletes the old one", async () => {
    await writeFile(join(dir, "lgtmoose__person__42"), TOKEN);
    await writeFile(join(dir, "lgtmoose__person__42.login"), "dev");
    // Stored long ago: its age goes with it.
    const stored = new Date("2026-01-02T03:04:05.000Z");
    await utimes(join(dir, "lgtmoose__person__42"), stored, stored);
    const report = await migratePersonSecretFiles(dir, { uid: COMPOSE_RUNNER_UID });
    expect(report).toMatchObject({ migrated: [42], skipped: [], warnings: [] });
    const file = join(dir, `lgtmoose__person__42__${LEGACY_PERSONAL_PROVIDER_ID}`);
    expect(await readFile(file, "utf8")).toBe(TOKEN);
    expect(await readFile(`${file}.auth`, "utf8")).toBe("oauth-token");
    for (const path of [file, `${file}.auth`, `${file}.login`]) {
      expect((await stat(path)).mtime).toEqual(stored);
    }
    const store = secretsDirPersonStore(dir, { uid: COMPOSE_RUNNER_UID });
    expect((await store.describe(42, LEGACY_PERSONAL_PROVIDER_ID))?.storedAt).toEqual(stored);
    expect((await readdir(dir)).sort()).toEqual(
      [
        `lgtmoose__person__42__${LEGACY_PERSONAL_PROVIDER_ID}`,
        `lgtmoose__person__42__${LEGACY_PERSONAL_PROVIDER_ID}.auth`,
        `lgtmoose__person__42__${LEGACY_PERSONAL_PROVIDER_ID}.login`,
      ].sort(),
    );
  });

  it("reports one person's failure and goes on with the others", async () => {
    // 42's old "file" can't be read: a directory.
    await mkdir(join(dir, "lgtmoose__person__42"));
    await writeFile(join(dir, "lgtmoose__person__42.login"), "dev");
    await writeFile(join(dir, "lgtmoose__person__43"), TOKEN);
    await writeFile(join(dir, "lgtmoose__person__43.login"), "dev43");
    const report = await migratePersonSecretFiles(dir, { uid: COMPOSE_RUNNER_UID });
    expect(report).toMatchObject({
      migrated: [43],
      skipped: [{ userId: 42, reason: "failed (EISDIR)" }],
    });
  });
});
