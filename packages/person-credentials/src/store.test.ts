import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  LEGACY_PERSONAL_PROVIDER_ID,
  PERSON_REMOVED_DESCRIPTION,
  PERSON_TOKEN_TOMBSTONE,
} from "@lgtmoose/config";
import {
  COMPOSE_RUNNER_UID,
  PERSON_RECOVERY_DAYS,
  OldTokenMayBeLiveError,
  PersonLegacyNotRemovedError,
  PersonStoreNoTimeError,
  PersonTokenError,
  PersonTokenStateUnknownError,
  checkPersonToken,
  normalizePersonToken,
  personSecretFile,
  personalTokenWarning,
  secretsDirPersonStore,
  secretsManagerPersonStore,
  type PersonSecretsSender,
} from "./index.js";

import { versionLanded } from "./store.js";
const TOKEN = "sk-ant-oat01-PERSONAL-SECRET-abcdefghijklmnop";
const CLAUDE = { providerId: "claude", harness: "claude-code", auth: "oauth-token" } as const;

function named(name: string, message = name): Error {
  return Object.assign(new Error(message), { name });
}

/** A fake Secrets Manager that records each command's name and input. */
function sender(answers: Record<string, unknown> = {}) {
  const sent: { command: string; input: Record<string, unknown> }[] = [];
  const client: PersonSecretsSender = {
    async send(command) {
      const name = command.constructor.name;
      sent.push({ command: name, input: command.input as unknown as Record<string, unknown> });
      const answer = answers[name];
      if (answer instanceof Error) throw answer;
      return (answer ?? {}) as never;
    },
  };
  return { client, sent };
}

describe("checking a person's token", () => {
  it("takes only a Claude setup-token token, trimmed, and never quotes what it refuses", () => {
    expect(normalizePersonToken(`  ${TOKEN}\n`)).toBe(TOKEN);
    for (const bad of [
      "",
      "sk-ant-api03-SECRET-KEY-abcdef",
      "sk-ant-oat01-a b c d e f",
      "hunter2",
    ]) {
      const check = checkPersonToken(bad);
      expect(check).not.toBe(true);
      if (bad !== "") expect(String(check)).not.toContain(bad);
      expect(() => normalizePersonToken(bad)).toThrow();
    }
  });

  it("warns with the vendor terms and says it's for the person's own pull requests", () => {
    const warning = personalTokenWarning("lgtmoose");
    expect(warning).toContain("subscription plan");
    expect(warning).toContain("consumer terms");
    expect(warning).toContain("pull requests you open");
    expect(warning).toContain("your own Claude plan");
    expect(warning).toContain("docs/providers.md");
    // How to take it back, and nothing about a provider's config, which isn't theirs to change.
    expect(warning).toContain("lgtmoose auth remove --mine");
    // Removing stops its use; it doesn't erase or revoke it (NIC-1231).
    expect(warning).toContain("stops LGTMoose using it at once");
    expect(warning).toContain("doesn't\nrevoke it with Anthropic");
    expect(warning).not.toMatch(/recoverable|erase/);
    expect(warning).toContain(
      "its secret is deleted 7 days later, unless you\nstore a new one first (under docker compose, its file is deleted at once)",
    );
    expect(warning).not.toContain("lgtmoose.config.ts");
    expect(warning).not.toContain("auth api-key");
    expect(warning).not.toContain("lgtmoose deploy");
  });
});

describe("secretsManagerPersonStore", () => {
  it("creates lgtmoose/person/<id>, tagged with who and what, and never anyone else's", async () => {
    const { client, sent } = sender();
    expect(await secretsManagerPersonStore(client).store(42, "dev", CLAUDE, `${TOKEN}\n`)).toEqual({
      outcome: "created",
    });
    expect(sent).toHaveLength(1);
    expect(sent[0]?.command).toBe("CreateSecretCommand");
    expect(sent[0]?.input).toMatchObject({
      Name: "lgtmoose/person/42/claude",
      SecretString: TOKEN,
      Tags: [
        { Key: "app", Value: "lgtmoose" },
        { Key: "lgtmoose:kind", Value: "person-credential" },
        { Key: "lgtmoose:person", Value: "42" },
        { Key: "lgtmoose:login", Value: "dev" },
        { Key: "lgtmoose:provider", Value: "claude" },
        { Key: "lgtmoose:harness", Value: "claude-code" },
        { Key: "lgtmoose:auth", Value: "oauth-token" },
        {
          Key: "lgtmoose:first-stored",
          Value: expect.stringMatching(/^[0-9a-f]{12}\/\d{4}-.+Z\/[0-9a-f-]{36}$/),
        },
      ],
    });
    // The version the tag names is the one the token was written as.
    const version = String(sent[0]?.input.ClientRequestToken);
    expect(JSON.stringify(sent[0]?.input.Tags)).toContain(`/${version}"`);
    expect(String(sent[0]?.input.Description)).not.toContain(TOKEN);
    // Only a short fingerprint of it in the tags, never the token.
    expect(JSON.stringify(sent[0]?.input.Tags)).not.toContain(TOKEN);
    expect(JSON.stringify(sent[0]?.input.Tags)).not.toContain(TOKEN.slice(13, 25));
  });

  it("replaces an existing token, retags it, and restores one scheduled for deletion first", async () => {
    const existing = sender({ CreateSecretCommand: named("ResourceExistsException") });
    expect(
      await secretsManagerPersonStore(existing.client).store(42, "renamed", CLAUDE, TOKEN),
    ).toEqual({
      outcome: "updated",
    });
    // Its tags read first; with no auth method on them, the method is tagged before the value,
    // and the rest after.
    expect(existing.sent.map((s) => s.command)).toEqual([
      "CreateSecretCommand",
      "DescribeSecretCommand",
      "TagResourceCommand",
      "UpdateSecretCommand",
      "TagResourceCommand",
    ]);
    const removed = sender({
      CreateSecretCommand: named("InvalidRequestException", "It's scheduled for deletion."),
    });
    expect(await secretsManagerPersonStore(removed.client).store(42, "dev", CLAUDE, TOKEN)).toEqual(
      {
        outcome: "restored",
      },
    );
    expect(removed.sent.map((s) => s.command)).toContain("RestoreSecretCommand");
  });

  it("never leaves an old, restored token live when the new one doesn't land", async () => {
    // The update is refused outright after the restore.
    const refused = sender({
      CreateSecretCommand: named("InvalidRequestException", "It's scheduled for deletion."),
      UpdateSecretCommand: named("ValidationException"),
    });
    const noSleep = { sleep: async () => undefined };
    await expect(
      secretsManagerPersonStore(refused.client, noSleep).store(42, "dev", CLAUDE, TOKEN),
    ).rejects.toThrow();
    expect(refused.sent.map((s) => s.command)).toEqual([
      "CreateSecretCommand",
      "DescribeSecretCommand",
      "RestoreSecretCommand",
      "TagResourceCommand",
      "UpdateSecretCommand",
      "DescribeSecretCommand",
      "DescribeSecretCommand",
      "DescribeSecretCommand",
      "DeleteSecretCommand",
    ]);
    expect(refused.sent.at(-1)?.input).toEqual({
      SecretId: "lgtmoose/person/42/claude",
      RecoveryWindowInDays: PERSON_RECOVERY_DAYS,
    });
    // A failure that landed anyway leaves the new token, restored.
    let token = "";
    const landed: PersonSecretsSender = {
      async send(command) {
        const name = command.constructor.name;
        if (name === "CreateSecretCommand") {
          throw named("InvalidRequestException", "marked for deletion");
        }
        if (name === "UpdateSecretCommand") {
          token = String((command.input as { ClientRequestToken?: string }).ClientRequestToken);
          throw named("TimeoutError");
        }
        if (name === "DescribeSecretCommand")
          return { VersionIdsToStages: { [token]: ["AWSCURRENT"] } };
        if (name === "DeleteSecretCommand") throw new Error("must not delete");
        return {};
      },
    };
    await expect(
      secretsManagerPersonStore(landed, noSleep).store(42, "dev", CLAUDE, TOKEN),
    ).resolves.toEqual({ outcome: "restored" });
    // An existing secret (not restored) is never deleted for a failed update.
    const existing = sender({
      CreateSecretCommand: named("ResourceExistsException"),
      UpdateSecretCommand: named("ValidationException"),
    });
    await expect(
      secretsManagerPersonStore(existing.client, noSleep).store(42, "dev", CLAUDE, TOKEN),
    ).rejects.toThrow();
    expect(existing.sent.map((s) => s.command)).not.toContain("DeleteSecretCommand");
  });

  it("stores under an Enterprise Managed User's login, which has an underscore", async () => {
    const { client, sent } = sender();
    await secretsManagerPersonStore(client).store(42, "jdoe_acme", CLAUDE, TOKEN);
    expect(sent[0]?.input).toMatchObject({
      Tags: expect.arrayContaining([{ Key: "lgtmoose:login", Value: "jdoe_acme" }]),
    });
  });

  it("refuses a login that isn't one with a message, not a bare error", async () => {
    const { client, sent } = sender();
    const store = secretsManagerPersonStore(client);
    for (const login of ["../dev", "_dev", "-dev", "dev.name", "a".repeat(40), ""]) {
      await expect(store.store(42, login, CLAUDE, TOKEN)).rejects.toThrow(PersonTokenError);
    }
    expect(sent).toEqual([]);
  });

  it("refuses a bad token, user ID or login before calling AWS", async () => {
    const { client, sent } = sender();
    const store = secretsManagerPersonStore(client);
    await expect(store.store(42, "dev", CLAUDE, "sk-ant-api03-nope-nope-nope")).rejects.toThrow();
    await expect(store.store(0, "dev", CLAUDE, TOKEN)).rejects.toThrow();
    await expect(store.store(42, "../dev", CLAUDE, TOKEN)).rejects.toThrow();
    expect(sent).toEqual([]);
  });

  it("removes the old Claude provider's two names apart, and tells the person when either fails", async () => {
    const OWN = `lgtmoose/person/42/${LEGACY_PERSONAL_PROVIDER_ID}`;
    const OLD = "lgtmoose/person/42";
    /** Every call on a name in `failing` is throttled; the rest answer. */
    const client = (failing: string[]) => {
      const sent: string[] = [];
      const c: PersonSecretsSender = {
        async send(command) {
          const id = String((command.input as { SecretId?: string }).SecretId);
          sent.push(`${command.constructor.name} ${id}`);
          if (failing.includes(id)) throw named("ThrottlingException");
          return {} as never;
        },
      };
      return { c, sent };
    };
    const warn = () => undefined;
    // The old name fails, the provider's own is removed: the person is told to remove it again,
    // since the old token would be read once the provider's own is deleted.
    const oldFails = client([OLD]);
    await expect(
      secretsManagerPersonStore(oldFails.c, { warn }).remove(42, LEGACY_PERSONAL_PROVIDER_ID),
    ).rejects.toBeInstanceOf(PersonLegacyNotRemovedError);
    expect(oldFails.sent.some((call) => call.endsWith(` ${OWN}`))).toBe(true);
    // The provider's own fails: the old name is still tried, and the own one's error thrown.
    const ownFails = client([OWN]);
    await expect(
      secretsManagerPersonStore(ownFails.c, { warn }).remove(42, LEGACY_PERSONAL_PROVIDER_ID),
    ).rejects.toThrow("ThrottlingException");
    expect(ownFails.sent.some((call) => call.endsWith(` ${OLD}`))).toBe(true);
    // Neither: thrown.
    await expect(
      secretsManagerPersonStore(client([OWN, OLD]).c, { warn }).remove(
        42,
        LEGACY_PERSONAL_PROVIDER_ID,
      ),
    ).rejects.toThrow("ThrottlingException");
    // Both: removed.
    expect(
      await secretsManagerPersonStore(client([]).c, { warn }).remove(
        42,
        LEGACY_PERSONAL_PROVIDER_ID,
      ),
    ).toMatchObject({ status: "removed" });
    // Time for one name's removal, not both: neither is started.
    const short = client([]);
    await expect(
      secretsManagerPersonStore(short.c, { callTimeoutMs: 1000, warn }).remove(
        42,
        LEGACY_PERSONAL_PROVIDER_ID,
        { deadline: Date.now() + 4000 },
      ),
    ).rejects.toBeInstanceOf(PersonStoreNoTimeError);
    expect(short.sent).toEqual([]);
  });

  it("reads the old Claude-only name only while the provider's own was never made", async () => {
    const OWN = `lgtmoose/person/42/${LEGACY_PERSONAL_PROVIDER_ID}`;
    const OLD = "lgtmoose/person/42";
    const live = {
      VersionIdsToStages: { v1: ["AWSCURRENT"] },
      Tags: [{ Key: "lgtmoose:login", Value: "dev" }],
    };
    const describing = (own: unknown) => {
      const asked: string[] = [];
      const c: PersonSecretsSender = {
        async send(command) {
          const id = String((command.input as { SecretId?: string }).SecretId);
          if (command.constructor.name === "ListSecretVersionIdsCommand") return {} as never;
          asked.push(id);
          if (id === OLD) return live as never;
          if (own === undefined) throw named("ResourceNotFoundException");
          return own as never;
        },
      };
      return { c, asked };
    };
    const describe = (own: unknown) =>
      secretsManagerPersonStore(describing(own).c).describe(42, LEGACY_PERSONAL_PROVIDER_ID);
    // Never made: the old one, as an OAuth token.
    expect(await describe(undefined)).toMatchObject({ legacy: true, auth: "oauth-token" });
    // Removed, scheduled or holding the tombstone: none, never the old token again.
    expect(await describe({ ...live, DeletedDate: new Date() })).toBeUndefined();
    expect(await describe({ ...live, Description: PERSON_REMOVED_DESCRIPTION })).toBeUndefined();
    const removed = describing({ ...live, DeletedDate: new Date() });
    await secretsManagerPersonStore(removed.c).describe(42, LEGACY_PERSONAL_PROVIDER_ID);
    expect(removed.asked).toEqual([OWN]);
  });

  it("removes with a recovery window, and tells missing and already removed apart", async () => {
    const date = new Date("2026-12-08T00:00:00Z");
    const removing = sender({ DeleteSecretCommand: { DeletionDate: date } });
    const quiet = { warn: () => undefined };
    expect(await secretsManagerPersonStore(removing.client, quiet).remove(42, "claude")).toEqual({
      status: "removed",
      deletionDate: date,
    });
    // The tombstone first, then (looking for the token's version's stage) the delete.
    expect(removing.sent.map((s) => s.command)).toEqual([
      "UpdateSecretCommand",
      "DescribeSecretCommand",
      "DeleteSecretCommand",
    ]);
    expect(removing.sent[0]?.input).toMatchObject({
      SecretId: "lgtmoose/person/42/claude",
      SecretString: PERSON_TOKEN_TOMBSTONE,
      Description: PERSON_REMOVED_DESCRIPTION,
    });
    expect(removing.sent[2]?.input).toEqual({
      SecretId: "lgtmoose/person/42/claude",
      RecoveryWindowInDays: PERSON_RECOVERY_DAYS,
    });
    const missing = sender({ UpdateSecretCommand: named("ResourceNotFoundException") });
    expect(await secretsManagerPersonStore(missing.client).remove(42, "claude")).toEqual({
      status: "missing",
    });
    const again = sender({
      UpdateSecretCommand: named("InvalidRequestException", "marked for deletion"),
    });
    expect(await secretsManagerPersonStore(again.client).remove(42, "claude")).toEqual({
      status: "already-removed",
    });
    expect(again.sent.map((s) => s.command)).toEqual(["UpdateSecretCommand"]);
  });

  it("deletes nothing when the tombstone can't be written, and says so", async () => {
    const failing = sender({ UpdateSecretCommand: named("ThrottlingException") });
    await expect(secretsManagerPersonStore(failing.client).remove(42, "claude")).rejects.toThrow(
      "ThrottlingException",
    );
    expect(failing.sent.map((s) => s.command)).toEqual(["UpdateSecretCommand"]);
  });

  it("says a tombstoned secret holds no token", async () => {
    const { client } = sender({
      DescribeSecretCommand: {
        Description: PERSON_REMOVED_DESCRIPTION,
        VersionIdsToStages: { v1: ["AWSCURRENT"] },
      },
    });
    expect(await secretsManagerPersonStore(client).describe(42, "claude")).toBeUndefined();
  });

  it("dates a ChatGPT sign-in by when the person stored it, not by its last refresh (NIC-2576)", async () => {
    const signedIn = new Date("2026-11-01T00:00:00.000Z");
    const refreshed = new Date("2026-11-05T00:00:00.000Z");
    const { client } = sender({
      DescribeSecretCommand: {
        VersionIdsToStages: { v2: ["AWSCURRENT"], v1: ["AWSPREVIOUS"] },
        Tags: [
          { Key: "lgtmoose:auth", Value: "chatgpt-login" },
          { Key: "lgtmoose:first-stored", Value: `0123456789ab/${signedIn.toISOString()}/v1` },
        ],
      },
      ListSecretVersionIdsCommand: { Versions: [{ VersionId: "v2", CreatedDate: refreshed }] },
    });
    expect(await secretsManagerPersonStore(client).describe(42, "codex")).toMatchObject({
      versionStoredAt: refreshed,
      lastStoredAt: signedIn,
    });
  });

  it("describes when and under which login a token was stored, never its value", async () => {
    const created = new Date("2026-11-01T00:00:00Z");
    const { client, sent } = sender({
      DescribeSecretCommand: {
        VersionIdsToStages: { v2: ["AWSCURRENT"], v1: ["AWSPREVIOUS"] },
        Tags: [{ Key: "lgtmoose:login", Value: "dev" }],
      },
      ListSecretVersionIdsCommand: {
        Versions: [
          { VersionId: "v1", CreatedDate: new Date(0) },
          { VersionId: "v2", CreatedDate: created },
        ],
      },
    });
    expect(await secretsManagerPersonStore(client).describe(42, "claude")).toEqual({
      storedAt: created,
      versionStoredAt: created,
      lastStoredAt: created,
      login: "dev",
    });
    expect(sent.map((s) => s.command)).not.toContain("GetSecretValueCommand");
    const none = sender({ DescribeSecretCommand: named("ResourceNotFoundException") });
    expect(await secretsManagerPersonStore(none.client).describe(42, "claude")).toBeUndefined();
    const deleting = sender({ DescribeSecretCommand: { DeletedDate: new Date() } });
    expect(await secretsManagerPersonStore(deleting.client).describe(42, "claude")).toBeUndefined();
  });
});

/**
 * One secret in a tiny model of Secrets Manager: its current value and description, and whether
 * it's scheduled for deletion. `stall` names a command that never answers.
 */
function modelSecretsManager() {
  const secret = {
    exists: false,
    value: "",
    description: "",
    scheduled: false,
    /** Every version's value and stages, as Secrets Manager keeps them until the deletion. */
    versions: new Map<string, { value: string; stages: string[]; created: Date }>(),
    tags: new Map<string, string>(),
  };
  // A new current version: AWSCURRENT moves to it, AWSPREVIOUS to the one it replaces.
  const addVersion = (id: string, value: string) => {
    for (const version of secret.versions.values()) {
      version.stages = version.stages.filter((stage) => stage !== "AWSPREVIOUS");
    }
    for (const version of secret.versions.values()) {
      if (version.stages.includes("AWSCURRENT")) {
        version.stages = [
          ...version.stages.filter((stage) => stage !== "AWSCURRENT"),
          "AWSPREVIOUS",
        ];
      }
    }
    secret.versions.set(id, { value, stages: ["AWSCURRENT"], created: new Date() });
  };
  const sent: string[] = [];
  const marked = () => named("InvalidRequestException", "marked for deletion");
  const client: PersonSecretsSender = {
    async send(command) {
      const name = command.constructor.name;
      sent.push(name);
      if (name === model.stall) return new Promise(() => undefined);
      const input = command.input as unknown as Record<string, unknown>;
      switch (name) {
        case "CreateSecretCommand":
          if (secret.exists) throw secret.scheduled ? marked() : named("ResourceExistsException");
          Object.assign(secret, {
            exists: true,
            value: input.SecretString,
            description: input.Description,
          });
          addVersion(
            (input.ClientRequestToken as string | undefined) ?? `created-${secret.versions.size}`,
            input.SecretString as string,
          );
          for (const tag of (input.Tags ?? []) as { Key: string; Value: string }[]) {
            secret.tags.set(tag.Key, tag.Value);
          }
          return {};
        case "TagResourceCommand":
          for (const tag of (input.Tags ?? []) as { Key: string; Value: string }[]) {
            secret.tags.set(tag.Key, tag.Value);
          }
          return {};
        case "UntagResourceCommand":
          for (const key of (input.TagKeys ?? []) as string[]) secret.tags.delete(key);
          return {};
        case "ListSecretVersionIdsCommand":
          return {
            Versions: [...secret.versions].map(([id, version]) => ({
              VersionId: id,
              CreatedDate: version.created,
            })),
          };
        case "UpdateSecretCommand":
          if (!secret.exists) throw named("ResourceNotFoundException");
          if (secret.scheduled) throw marked();
          secret.value = input.SecretString as string;
          if (input.Description !== undefined) secret.description = input.Description as string;
          addVersion(String(input.ClientRequestToken), secret.value);
          return {};
        case "UpdateSecretVersionStageCommand": {
          if (secret.scheduled) throw marked();
          const version = secret.versions.get(String(input.RemoveFromVersionId));
          if (version === undefined || !version.stages.includes(String(input.VersionStage))) {
            throw named("InvalidParameterException");
          }
          version.stages = version.stages.filter((stage) => stage !== input.VersionStage);
          return {};
        }
        case "DeleteSecretCommand":
          if (!secret.exists) throw named("ResourceNotFoundException");
          if (secret.scheduled) throw marked();
          secret.scheduled = true;
          return { DeletionDate: new Date() };
        case "RestoreSecretCommand":
          secret.scheduled = false;
          return {};
        case "DescribeSecretCommand":
          return {
            Description: secret.description,
            ...(secret.scheduled ? { DeletedDate: new Date() } : {}),
            Tags: [...secret.tags].map(([Key, Value]) => ({ Key, Value })),
            VersionIdsToStages: Object.fromEntries(
              [...secret.versions].map(([id, version]) => [id, version.stages]),
            ),
          };
        default:
          return {};
      }
    },
  };
  const model = { client, secret, sent, stall: undefined as string | undefined };
  return model;
}

describe("when a token was first stored (NIC-1231)", () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: new Date("2026-01-01T00:00:00Z") });
  });
  afterEach(() => {
    vi.useRealTimers();
  });
  const DAY = 24 * 3600 * 1000;

  it("keeps the first date when the same token is stored again, and starts again for a new one", async () => {
    const sm = modelSecretsManager();
    const store = secretsManagerPersonStore(sm.client, { warn: () => undefined });
    const first = new Date();
    await store.store(42, "dev", CLAUDE, TOKEN);
    expect((await store.describe(42, "claude"))?.storedAt).toEqual(first);
    // The same token, stored again 100 days later: a new version, the same first date.
    vi.setSystemTime(first.getTime() + 100 * DAY);
    // Said in the result, for the confirmation.
    expect(await store.store(42, "dev", CLAUDE, `  ${TOKEN}\n`)).toEqual({
      outcome: "updated",
      firstStoredAt: first,
    });
    expect(await store.describe(42, "claude")).toEqual({
      storedAt: first,
      versionStoredAt: new Date(first.getTime() + 100 * DAY),
      lastStoredAt: new Date(first.getTime() + 100 * DAY),
      login: "dev",
      auth: "oauth-token",
    });
    // A new token resets it.
    vi.setSystemTime(first.getTime() + 200 * DAY);
    expect(await store.store(42, "dev", CLAUDE, `${TOKEN}-new`)).toEqual({ outcome: "updated" });
    expect((await store.describe(42, "claude"))?.storedAt).toEqual(
      new Date(first.getTime() + 200 * DAY),
    );
    // The same token again, after removing it: still its first date.
    await store.remove(42, "claude");
    vi.setSystemTime(first.getTime() + 201 * DAY);
    await store.store(42, "dev", CLAUDE, `${TOKEN}-new`);
    expect((await store.describe(42, "claude"))?.storedAt).toEqual(
      new Date(first.getTime() + 200 * DAY),
    );
  });

  it("refuses a store whose tags it can't read, changing nothing", async () => {
    const sm = modelSecretsManager();
    const store = secretsManagerPersonStore(sm.client, { warn: () => undefined });
    await store.store(42, "dev", CLAUDE, TOKEN);
    const before = sm.secret.tags.get("lgtmoose:first-stored");
    // The same token again, 100 days on; the look at its tags times out.
    vi.setSystemTime(Date.now() + 100 * DAY);
    const blind = secretsManagerPersonStore(
      {
        send: (command) =>
          command.constructor.name === "DescribeSecretCommand"
            ? Promise.reject(named("TimeoutError"))
            : sm.client.send(command),
      },
      { warn: () => undefined },
    );
    // Without the method stored now, a new one tagged first couldn't be put back if the value
    // didn't land: refused before anything changes.
    const versions = sm.secret.versions.size;
    await expect(blind.store(42, "renamed", CLAUDE, `${TOKEN}-new`)).rejects.toThrow(
      "TimeoutError",
    );
    expect(sm.secret.versions.size).toBe(versions);
    expect(sm.secret.value).toBe(TOKEN);
    expect(sm.secret.tags.get("lgtmoose:first-stored")).toBe(before);
    expect(sm.secret.tags.get("lgtmoose:login")).toBe("dev");
    // Storing it again, with its tags readable, keeps the first date.
    await store.store(42, "renamed", CLAUDE, TOKEN);
    expect(sm.secret.tags.get("lgtmoose:first-stored")?.split("/")[1]).toBe(before?.split("/")[1]);
  });

  it("keys the fingerprint per secret, and takes an unkeyed one as another token's", async () => {
    // The same token under two people's secrets: unrelated fingerprints.
    const fingerprint = (userId: number) => {
      const sm = modelSecretsManager();
      return secretsManagerPersonStore(sm.client, { warn: () => undefined })
        .store(userId, "dev", CLAUDE, TOKEN)
        .then(() => sm.secret.tags.get("lgtmoose:first-stored")?.split("/")[0]);
    };
    const [a, b] = await Promise.all([fingerprint(42), fingerprint(43)]);
    expect(a).toMatch(/^[0-9a-f]{12}$/);
    expect(a).not.toBe(b);
    // A tag with a plain SHA-256 fingerprint (never written by a release, but read all the
    // same): not this token's, so its date starts now.
    const sm = modelSecretsManager();
    const store = secretsManagerPersonStore(sm.client, { warn: () => undefined });
    await store.store(42, "dev", CLAUDE, TOKEN);
    const version = [...sm.secret.versions.keys()][0] ?? "";
    const plain = createHash("sha256").update(TOKEN).digest("hex").slice(0, 12);
    sm.secret.tags.set("lgtmoose:first-stored", `${plain}/2025-01-01T00:00:00.000Z/${version}`);
    vi.setSystemTime(Date.now() + DAY);
    await store.store(42, "dev", CLAUDE, TOKEN);
    expect((await store.describe(42, "claude"))?.storedAt).toEqual(new Date());
  });

  it("falls back to the version's date when the tag doesn't name the current version", async () => {
    const sm = modelSecretsManager();
    const store = secretsManagerPersonStore(sm.client, { warn: () => undefined });
    await store.store(42, "dev", CLAUDE, TOKEN);
    // A new token, whose retagging fails: the tag still names the old token's version.
    vi.setSystemTime(Date.now() + 300 * DAY);
    const untagged = secretsManagerPersonStore(
      {
        send: (command) =>
          command.constructor.name === "TagResourceCommand"
            ? Promise.reject(named("ThrottlingException"))
            : sm.client.send(command),
      },
      { warn: () => undefined },
    );
    expect(await untagged.store(42, "dev", CLAUDE, `${TOKEN}-new`)).toEqual({
      outcome: "updated",
      tagged: false,
    });
    expect((await store.describe(42, "claude"))?.storedAt).toEqual(new Date());
  });
});

describe("removing leaves a tombstone, so a restore never brings a token back", () => {
  it("overwrites the token before scheduling the deletion", async () => {
    const sm = modelSecretsManager();
    const store = secretsManagerPersonStore(sm.client);
    await store.store(42, "dev", CLAUDE, TOKEN);
    expect(sm.secret.value).toBe(TOKEN);
    await store.remove(42, "claude");
    expect(sm.secret).toMatchObject({ value: PERSON_TOKEN_TOMBSTONE, scheduled: true });
  });

  it("takes AWSPREVIOUS off the token's version, so only a version ID still reaches it", async () => {
    const sm = modelSecretsManager();
    const warnings: string[] = [];
    const store = secretsManagerPersonStore(sm.client, { warn: (m) => warnings.push(m) });
    await store.store(42, "dev", CLAUDE, TOKEN);
    await store.store(42, "dev", CLAUDE, `${TOKEN}-new`);
    await store.remove(42, "claude");
    const versions = [...sm.secret.versions.values()];
    // By stage, only the tombstone: AWSCURRENT. No version is AWSPREVIOUS any more.
    expect(versions.filter((v) => v.stages.includes("AWSCURRENT")).map((v) => v.value)).toEqual([
      PERSON_TOKEN_TOMBSTONE,
    ]);
    expect(versions.some((v) => v.stages.includes("AWSPREVIOUS"))).toBe(false);
    // The tokens' versions are still there, unstaged, until the secret is deleted.
    expect(versions.filter((v) => v.stages.length === 0).map((v) => v.value)).toEqual([
      TOKEN,
      `${TOKEN}-new`,
    ]);
    expect(sm.secret.scheduled).toBe(true);
    expect(warnings).toEqual([]);
  });

  it("still removes when taking the stage off fails, and logs it", async () => {
    const warnings: { message: string; fields: Record<string, unknown> }[] = [];
    const sm = modelSecretsManager();
    const store = secretsManagerPersonStore(sm.client, {
      warn: (message, fields) => warnings.push({ message, fields }),
    });
    await store.store(42, "dev", CLAUDE, TOKEN);
    await store.store(42, "dev", CLAUDE, `${TOKEN}-new`);
    const failing: PersonSecretsSender = {
      send(command) {
        if (command.constructor.name === "UpdateSecretVersionStageCommand") {
          return Promise.reject(named("AccessDeniedException"));
        }
        return sm.client.send(command);
      },
    };
    const removing = secretsManagerPersonStore(failing, {
      warn: (message, fields) => warnings.push({ message, fields }),
    });
    expect(await removing.remove(42, "claude")).toMatchObject({ status: "removed" });
    expect(sm.secret).toMatchObject({ value: PERSON_TOKEN_TOMBSTONE, scheduled: true });
    expect(warnings).toEqual([
      {
        message: "person token's earlier version keeps AWSPREVIOUS",
        fields: { secret: "lgtmoose/person/42/claude", error: "AccessDeniedException" },
      },
    ]);
    expect(JSON.stringify(warnings)).not.toContain(TOKEN);
  });

  it("goes on with a removal whose tombstone timed out but landed", async () => {
    const sm = modelSecretsManager();
    const store = secretsManagerPersonStore(sm.client, { warn: () => undefined });
    await store.store(42, "dev", CLAUDE, TOKEN);
    // The tombstone's write times out, but lands; the first check sees it.
    const late: PersonSecretsSender = {
      async send(command) {
        if (command.constructor.name === "UpdateSecretCommand") {
          await sm.client.send(command);
          throw named("TimeoutError");
        }
        return sm.client.send(command);
      },
    };
    const removing = secretsManagerPersonStore(late, {
      sleep: async () => undefined,
      warn: () => undefined,
    });
    expect(await removing.remove(42, "claude")).toMatchObject({ status: "removed" });
    expect(await removing.remove(42, "claude")).toEqual({ status: "already-removed" });
    expect(sm.secret).toMatchObject({ value: PERSON_TOKEN_TOMBSTONE, scheduled: true });
  });

  it("says removed but unscheduled, or that it can't tell, when a timed-out tombstone isn't confirmed", async () => {
    // The checks never see the tombstone's version as current.
    const date = new Date("2026-12-09T00:00:00Z");
    const timedOut = (description: string, deleted: unknown = { DeletionDate: date }) =>
      sender({
        UpdateSecretCommand: named("TimeoutError"),
        DescribeSecretCommand: { Description: description, VersionIdsToStages: {} },
        DeleteSecretCommand: deleted,
      });
    const options = { sleep: async () => undefined, warn: () => undefined };
    // Its description says the tombstone is there: the token is no longer used, and the
    // deletion is scheduled too.
    const tombstoned = timedOut(PERSON_REMOVED_DESCRIPTION);
    expect(
      await secretsManagerPersonStore(tombstoned.client, options).remove(42, "claude"),
    ).toEqual({
      status: "removed",
      deletionDate: date,
    });
    expect(tombstoned.sent.at(-1)?.command).toBe("DeleteSecretCommand");
    // That delete failing: removed, not scheduled.
    const undeleted = timedOut(PERSON_REMOVED_DESCRIPTION, named("ThrottlingException"));
    expect(await secretsManagerPersonStore(undeleted.client, options).remove(42, "claude")).toEqual(
      {
        status: "removed",
        scheduled: false,
      },
    );
    // Otherwise it may still be in use, and the person is told so.
    const other = timedOut("Claude token of GitHub user 42");
    await expect(
      secretsManagerPersonStore(other.client, options).remove(42, "claude"),
    ).rejects.toBeInstanceOf(PersonTokenStateUnknownError);
    // A refusal changed nothing: reported as it was, without checks.
    const refused = sender({ UpdateSecretCommand: named("AccessDeniedException") });
    await expect(
      secretsManagerPersonStore(refused.client, options).remove(42, "claude"),
    ).rejects.toThrow("AccessDeniedException");
    expect(refused.sent.map((s) => s.command)).toEqual(["UpdateSecretCommand"]);
  });

  it("logs that it skipped taking the stage off when there was no time for it", async () => {
    const warnings: { message: string; fields: Record<string, unknown> }[] = [];
    const { client, sent } = sender({ DeleteSecretCommand: { DeletionDate: new Date() } });
    // The tombstone's write takes 1.5 s (on the test's clock).
    let clock = Date.now();
    const slow: PersonSecretsSender = {
      async send(command) {
        if (command.constructor.name === "UpdateSecretCommand") clock += 1500;
        return client.send(command);
      },
    };
    const now = vi.spyOn(Date, "now").mockImplementation(() => clock);
    const store = secretsManagerPersonStore(slow, {
      callTimeoutMs: 2000,
      warn: (message, fields) => warnings.push({ message, fields }),
    });
    // 6.5 s: time for a removal's three calls (6 s) at the start; after the tombstone, 5 s, not
    // enough for the stage's two calls and the delete.
    expect(await store.remove(42, "claude", { deadline: clock + 6500 })).toMatchObject({
      status: "removed",
    });
    now.mockRestore();
    expect(sent.map((s) => s.command)).toEqual(["UpdateSecretCommand", "DeleteSecretCommand"]);
    expect(warnings).toEqual([
      {
        message: "person token's earlier version keeps AWSPREVIOUS",
        fields: { secret: "lgtmoose/person/42/claude", reason: "no-time" },
      },
    ]);
  });

  it("says a remove whose delete failed after the tombstone landed removed it, unscheduled", async () => {
    const warnings: { message: string; fields: Record<string, unknown> }[] = [];
    const { client } = sender({ DeleteSecretCommand: named("ThrottlingException") });
    const store = secretsManagerPersonStore(client, {
      warn: (message, fields) => warnings.push({ message, fields }),
    });
    expect(await store.remove(42, "claude")).toEqual({ status: "removed", scheduled: false });
    expect(warnings).toContainEqual({
      message: "person token tombstoned but not scheduled for deletion",
      fields: { secret: "lgtmoose/person/42/claude", error: "ThrottlingException" },
    });
    // Removing again schedules it: the tombstone again, then the delete.
    const sm = modelSecretsManager();
    const model = secretsManagerPersonStore(sm.client, { warn: () => undefined });
    await model.store(42, "dev", CLAUDE, TOKEN);
    const once = secretsManagerPersonStore(
      {
        send: (command) =>
          command.constructor.name === "DeleteSecretCommand"
            ? Promise.reject(named("ThrottlingException"))
            : sm.client.send(command),
      },
      { warn: () => undefined },
    );
    expect(await once.remove(42, "claude")).toEqual({ status: "removed", scheduled: false });
    expect(sm.secret).toMatchObject({ value: PERSON_TOKEN_TOMBSTONE, scheduled: false });
    expect(await model.remove(42, "claude")).toMatchObject({ status: "removed" });
    expect(sm.secret.scheduled).toBe(true);
  });

  it("isn't alarmed when an update and then a delete both landed late", async () => {
    // Restored; the update times out but lands after the checks; the delete times out but lands
    // too. The secret then holds the new token's description, and is scheduled for deletion.
    const sm = modelSecretsManager();
    const store = secretsManagerPersonStore(sm.client, { warn: () => undefined });
    await store.store(42, "dev", CLAUDE, TOKEN);
    await store.remove(42, "claude");
    let checks = 0;
    let updated = false;
    const late: PersonSecretsSender = {
      async send(command) {
        const name = command.constructor.name;
        if (name === "UpdateSecretCommand") {
          updated = true;
          await sm.client.send(command).catch(() => undefined);
          throw named("TimeoutError");
        }
        if (name === "DescribeSecretCommand" && updated && checks < 3) {
          // The landed checks don't see it yet.
          checks += 1;
          return { VersionIdsToStages: {} };
        }
        if (name === "DeleteSecretCommand") {
          await sm.client.send(command);
          throw named("TimeoutError");
        }
        return sm.client.send(command);
      },
    };
    const error = await secretsManagerPersonStore(late, { sleep: async () => undefined })
      .store(42, "dev", CLAUDE, `${TOKEN}-new`)
      .catch((e: unknown) => e);
    expect(error).not.toBeInstanceOf(OldTokenMayBeLiveError);
    expect((error as Error).name).toBe("TimeoutError");
    expect(sm.secret.description).not.toBe(PERSON_REMOVED_DESCRIPTION);
    expect(sm.secret.scheduled).toBe(true);
  });

  it("leaves the tombstone current when a store is killed right after restoring", async () => {
    // The update after the restore never answers: as if the Lambda were killed there.
    const sm = modelSecretsManager();
    const model = sm;
    const store = secretsManagerPersonStore(sm.client);
    sm.secret.exists = true;
    sm.secret.value = TOKEN;
    await store.remove(42, "claude");
    model.stall = "UpdateSecretCommand";
    void store.store(42, "dev", CLAUDE, `${TOKEN}-new`);
    for (let i = 0; i < 20; i += 1) await Promise.resolve();
    expect(sm.sent).toContain("RestoreSecretCommand");
    // Restored, live, and holding no token: never the old one.
    expect(sm.secret).toMatchObject({ scheduled: false, value: PERSON_TOKEN_TOMBSTONE });
    expect(sm.secret.value).not.toBe(TOKEN);
  });

  it("says when a secret removed before tombstones may hold the old token live again", async () => {
    // Restored, the update fails and didn't land, and putting it back up for deletion fails.
    const { client } = sender({
      CreateSecretCommand: named("InvalidRequestException", "marked for deletion"),
      UpdateSecretCommand: named("ThrottlingException"),
      DeleteSecretCommand: named("ThrottlingException"),
      DescribeSecretCommand: {
        Description: "Claude token of GitHub user 42",
        VersionIdsToStages: {},
      },
    });
    const store = secretsManagerPersonStore(client, { sleep: async () => undefined });
    await expect(store.store(42, "dev", CLAUDE, TOKEN)).rejects.toBeInstanceOf(
      OldTokenMayBeLiveError,
    );
  });

  it("isn't alarmed when the restored secret is a tombstone", async () => {
    const { client } = sender({
      CreateSecretCommand: named("InvalidRequestException", "marked for deletion"),
      UpdateSecretCommand: named("ThrottlingException"),
      DeleteSecretCommand: named("ThrottlingException"),
      DescribeSecretCommand: { Description: PERSON_REMOVED_DESCRIPTION, VersionIdsToStages: {} },
    });
    const store = secretsManagerPersonStore(client, { sleep: async () => undefined });
    await expect(store.store(42, "dev", CLAUDE, TOKEN)).rejects.toThrow("ThrottlingException");
  });

  it("refuses before restoring when there isn't time for the calls a restore needs", async () => {
    const { client, sent } = sender({
      CreateSecretCommand: named("InvalidRequestException", "marked for deletion"),
    });
    const store = secretsManagerPersonStore(client, { callTimeoutMs: 2000 });
    // Time for the first three calls, not for the seven a restore may need.
    await expect(
      store.store(42, "dev", CLAUDE, TOKEN, { deadline: Date.now() + 7000 }),
    ).rejects.toBeInstanceOf(PersonStoreNoTimeError);
    expect(sent.map((s) => s.command)).toEqual(["CreateSecretCommand"]);
    // And a remove without time for the tombstone and the delete changes nothing.
    await expect(
      store.remove(42, "claude", { deadline: Date.now() + 3000 }),
    ).rejects.toBeInstanceOf(PersonStoreNoTimeError);
    expect(sent).toHaveLength(1);
  });

  it("stores the token even when re-tagging it fails afterwards", async () => {
    // The same auth method as stored: the tags after the value are the login and date alone.
    const { client } = sender({
      CreateSecretCommand: named("ResourceExistsException"),
      DescribeSecretCommand: { Tags: [{ Key: "lgtmoose:auth", Value: "oauth-token" }] },
      TagResourceCommand: named("ThrottlingException"),
    });
    expect(await secretsManagerPersonStore(client).store(42, "dev", CLAUDE, TOKEN)).toEqual({
      outcome: "updated",
      tagged: false,
    });
  });

  it("tags a changed auth method before the value, and changes nothing when it can't", async () => {
    const API_KEY = { providerId: "claude", harness: "claude-code", auth: "api-key" } as const;
    const KEY = "sk-ant-api03-PERSONAL-KEY-abcdefghijklmnopqrstuvwxyz";
    const sm = modelSecretsManager();
    const store = secretsManagerPersonStore(sm.client, { warn: () => undefined });
    await store.store(42, "dev", CLAUDE, TOKEN);
    // The tag can't be written: the store fails, and the old token keeps its method.
    const untaggable = secretsManagerPersonStore(
      {
        send: (command) =>
          command.constructor.name === "TagResourceCommand"
            ? Promise.reject(named("ThrottlingException"))
            : sm.client.send(command),
      },
      { warn: () => undefined },
    );
    await expect(untaggable.store(42, "dev", API_KEY, KEY)).rejects.toThrow("ThrottlingException");
    expect(sm.secret.value).toBe(TOKEN);
    expect(sm.secret.tags.get("lgtmoose:auth")).toBe("oauth-token");
    // The rest of the tags fail after the value: still stored under its method.
    let tagged = 0;
    const once = secretsManagerPersonStore(
      {
        send: (command) => {
          if (command.constructor.name === "TagResourceCommand" && ++tagged > 1) {
            return Promise.reject(named("ThrottlingException"));
          }
          return sm.client.send(command);
        },
      },
      { warn: () => undefined },
    );
    expect(await once.store(42, "dev", API_KEY, KEY)).toEqual({
      outcome: "updated",
      tagged: false,
    });
    expect(sm.secret.value).toBe(KEY);
    expect(sm.secret.tags.get("lgtmoose:auth")).toBe("api-key");
    // The update is refused after the new method was tagged: the old method goes back on.
    const refused = secretsManagerPersonStore(
      {
        send: (command) =>
          command.constructor.name === "UpdateSecretCommand"
            ? Promise.reject(named("ValidationException"))
            : sm.client.send(command),
      },
      { warn: () => undefined, sleep: async () => undefined },
    );
    await expect(refused.store(42, "dev", CLAUDE, TOKEN)).rejects.toThrow("ValidationException");
    expect(sm.secret.value).toBe(KEY);
    expect(sm.secret.tags.get("lgtmoose:auth")).toBe("api-key");
    // The same method again tags nothing before the value.
    sm.sent.length = 0;
    await store.store(42, "dev", API_KEY, KEY);
    expect(sm.sent).toEqual([
      "CreateSecretCommand",
      "DescribeSecretCommand",
      "UpdateSecretCommand",
      "TagResourceCommand",
    ]);
  });
});

describe("a secret stored before auth tags", () => {
  it("takes the new method's tag off again when its value doesn't land", async () => {
    const sm = modelSecretsManager();
    await secretsManagerPersonStore(sm.client, { warn: () => undefined }).store(
      42,
      "dev",
      CLAUDE,
      TOKEN,
    );
    // Stored before the method was tagged.
    sm.secret.tags.delete("lgtmoose:auth");
    const API_KEY = { providerId: "claude", harness: "claude-code", auth: "api-key" } as const;
    const refused = secretsManagerPersonStore(
      {
        send: (command) =>
          command.constructor.name === "UpdateSecretCommand"
            ? Promise.reject(named("ValidationException"))
            : sm.client.send(command),
      },
      { warn: () => undefined, sleep: async () => undefined },
    );
    sm.sent.length = 0;
    await expect(
      refused.store(42, "dev", API_KEY, "sk-ant-api03-PERSONAL-KEY-abcdefghijklmnopqrstuvwxyz"),
    ).rejects.toThrow("ValidationException");
    expect(sm.secret.value).toBe(TOKEN);
    expect(sm.secret.tags.has("lgtmoose:auth")).toBe(false);
    expect(sm.sent).toContain("UntagResourceCommand");
  });

  it("keeps time back to take the tag off after checking whether the value landed", async () => {
    vi.useFakeTimers();
    try {
      const sm = modelSecretsManager();
      await secretsManagerPersonStore(sm.client, { warn: () => undefined }).store(
        42,
        "dev",
        CLAUDE,
        TOKEN,
      );
      sm.secret.tags.delete("lgtmoose:auth");
      const API_KEY = { providerId: "claude", harness: "claude-code", auth: "api-key" } as const;
      // Each call takes 900ms; the update is refused.
      const slow = secretsManagerPersonStore(
        {
          send: async (command) => {
            await new Promise((resolve) => setTimeout(resolve, 900));
            if (command.constructor.name === "UpdateSecretCommand")
              throw named("ValidationException");
            return sm.client.send(command);
          },
        },
        { warn: () => undefined, callTimeoutMs: 1000 },
      );
      sm.sent.length = 0;
      const result = slow
        .store(42, "dev", API_KEY, "sk-ant-api03-PERSONAL-KEY-abcdefghijklmnopqrstuvwxyz", {
          deadline: Date.now() + 6100,
        })
        .catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(await result).toMatchObject({ name: "ValidationException" });
      expect(sm.secret.tags.has("lgtmoose:auth")).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("tags the dashboard's role may write", () => {
  it("sends the kind tag with every tag a changed-method store writes, putting one back too", async () => {
    // The dashboard's role tags a person's secret only with this tag in the request
    // (dashboard-stack.ts: `aws:RequestTag/lgtmoose:kind` = "person-credential").
    const KIND = { Key: "lgtmoose:kind", Value: "person-credential" };
    const API_KEY = { providerId: "claude", harness: "claude-code", auth: "api-key" } as const;
    const KEY = "sk-ant-api03-PERSONAL-KEY-abcdefghijklmnopqrstuvwxyz";
    const sm = modelSecretsManager();
    await secretsManagerPersonStore(sm.client, { warn: () => undefined }).store(
      42,
      "dev",
      CLAUDE,
      TOKEN,
    );
    const tags: { Key: string; Value: string }[][] = [];
    let refuseUpdate = false;
    const recording = secretsManagerPersonStore(
      {
        send: (command) => {
          const name = command.constructor.name;
          if (name === "TagResourceCommand") {
            tags.push((command.input as { Tags: { Key: string; Value: string }[] }).Tags);
          }
          if (name === "UpdateSecretCommand" && refuseUpdate) {
            return Promise.reject(named("ValidationException"));
          }
          return sm.client.send(command);
        },
      },
      { warn: () => undefined, sleep: async () => undefined },
    );
    // The method changes: tagged before the value, then the rest.
    await recording.store(42, "dev", API_KEY, KEY);
    expect(tags[0]).toEqual([KIND, { Key: "lgtmoose:auth", Value: "api-key" }]);
    // It changes back, and the value is refused: the old method is put back.
    refuseUpdate = true;
    await expect(recording.store(42, "dev", CLAUDE, TOKEN)).rejects.toThrow();
    expect(tags.at(-1)).toEqual([KIND, { Key: "lgtmoose:auth", Value: "api-key" }]);
    expect(tags.length).toBeGreaterThanOrEqual(4);
    for (const call of tags) expect(call).toContainEqual(KIND);
  });
});

describe("a restore that times out everywhere, against its deadline", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  /** The secret is scheduled for deletion; restoring works; every other call never answers. */
  function stalled() {
    const sent: { command: string; at: number }[] = [];
    const client: PersonSecretsSender = {
      send(command) {
        const name = command.constructor.name;
        sent.push({ command: name, at: Date.now() });
        if (name === "CreateSecretCommand") {
          return Promise.reject(named("InvalidRequestException", "marked for deletion"));
        }
        // Restoring, tagging and the first look at the tags work: what follows is under test.
        if (name === "RestoreSecretCommand" || name === "TagResourceCommand") {
          return Promise.resolve({});
        }
        if (
          name === "DescribeSecretCommand" &&
          !sent.slice(0, -1).some((s) => s.command === name)
        ) {
          return Promise.resolve({ Tags: [] });
        }
        return new Promise(() => undefined);
      },
    };
    return { client, sent };
  }

  async function settle(deadlineIn: number) {
    const { client, sent } = stalled();
    const store = secretsManagerPersonStore(client, { callTimeoutMs: 2000 });
    const started = Date.now();
    const deadline = started + deadlineIn;
    let settledAt = Infinity;
    const result = store.store(42, "dev", CLAUDE, TOKEN, { deadline }).then(
      () => "stored",
      (error: unknown) => {
        settledAt = Date.now();
        return error instanceof Error ? error.name : "error";
      },
    );
    await vi.advanceTimersByTimeAsync(30_000);
    return { error: await result, settledAt, deadline, sent };
  }

  it("ends, undo and all, before the deadline, and says the state is unknown", async () => {
    // Just above the seven calls the restore path may need, its look at the tags first.
    const { error, settledAt, deadline, sent } = await settle(14_500);
    expect(sent.map((s) => s.command)).toContain("RestoreSecretCommand");
    expect(sent.map((s) => s.command)).toContain("DeleteSecretCommand");
    expect(settledAt).toBeLessThanOrEqual(deadline);
    // Nothing answered what the secret holds: not "the old token is live".
    expect(error).toBe("PersonTokenStateUnknownError");
  });

  it("stops checking whether the update landed while there's still time to undo", async () => {
    // Enough for a few landed checks, but only if each keeps back the undo's two calls too.
    const { error, settledAt, deadline } = await settle(16_000);
    expect(error).toBe("PersonTokenStateUnknownError");
    expect(settledAt).toBeLessThanOrEqual(deadline);
  });

  it("keeps back undo time only after a restore: a plain update that lands late is stored", async () => {
    // An existing secret (no restore). About 7 s left; the update takes 2 s and fails, but it
    // landed: the first check shows it.
    let token = "";
    const client: PersonSecretsSender = {
      send(command) {
        const name = command.constructor.name;
        if (name === "CreateSecretCommand") return Promise.reject(named("ResourceExistsException"));
        if (name === "UpdateSecretCommand") {
          token = String((command.input as { ClientRequestToken?: string }).ClientRequestToken);
          return new Promise((_resolve, reject) =>
            setTimeout(() => reject(named("TimeoutError")), 2000),
          );
        }
        if (name === "DescribeSecretCommand") {
          return Promise.resolve({ VersionIdsToStages: { [token]: ["AWSCURRENT"] } });
        }
        return Promise.resolve({});
      },
    };
    const store = secretsManagerPersonStore(client, { callTimeoutMs: 2000 });
    const result = store.store(42, "dev", CLAUDE, TOKEN, { deadline: Date.now() + 7000 });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await result).toEqual({ outcome: "updated" });
  });

  it("doesn't restore at all without time for every one of those calls", async () => {
    // Time for six calls, one short of the seven.
    const { error, settledAt, deadline, sent } = await settle(12_400);
    expect(error).toBe("PersonStoreNoTimeError");
    expect(sent.map((s) => s.command)).toEqual(["CreateSecretCommand"]);
    expect(settledAt).toBeLessThanOrEqual(deadline);
  });
});

describe("a store bounded in time (the dashboard's)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  /** Restoring works; `stall` never answers (and ignores the abort); the rest answer at once. */
  function stalling(stall: string) {
    const sent: { command: string; at: number; aborted?: boolean }[] = [];
    const client: PersonSecretsSender = {
      send(command, options) {
        const name = command.constructor.name;
        const entry: { command: string; at: number; aborted?: boolean } = {
          command: name,
          at: Date.now(),
        };
        sent.push(entry);
        options?.abortSignal?.addEventListener("abort", () => {
          entry.aborted = true;
        });
        if (name === stall) return new Promise(() => undefined);
        if (name === "CreateSecretCommand") {
          return Promise.reject(named("InvalidRequestException", "marked for deletion"));
        }
        // The update never shows as current.
        if (name === "DescribeSecretCommand") return Promise.resolve({ VersionIdsToStages: {} });
        return Promise.resolve({});
      },
    };
    return { client, sent };
  }

  it("puts a restored secret back up for deletion when the update never answers, within the bound", async () => {
    const { client, sent } = stalling("UpdateSecretCommand");
    const store = secretsManagerPersonStore(client, { callTimeoutMs: 2000 });
    const started = Date.now();
    const result = store.store(42, "dev", CLAUDE, TOKEN).then(
      () => "stored",
      (error: unknown) => (error instanceof Error ? error.name : "error"),
    );
    await vi.advanceTimersByTimeAsync(20_000);
    expect(await result).toBe("PersonSecretsTimeoutError");
    const names = sent.map((entry) => entry.command);
    // Restored and its method tagged, then the update timed out (and was aborted), so: deleted
    // again, last.
    expect(names.slice(0, 5)).toEqual([
      "CreateSecretCommand",
      "DescribeSecretCommand",
      "RestoreSecretCommand",
      "TagResourceCommand",
      "UpdateSecretCommand",
    ]);
    expect(sent.find((entry) => entry.command === "UpdateSecretCommand")?.aborted).toBe(true);
    expect(names.at(-1)).toBe("DeleteSecretCommand");
    expect(names.filter((name) => name === "TagResourceCommand")).toHaveLength(1);
    // Well inside the dashboard Lambda's 20 seconds.
    const deleted = sent.at(-1)?.at ?? Infinity;
    expect(deleted - started).toBeLessThan(15_000);
  });

  it("always makes the first check whether a timed-out write landed, when one call fits", async () => {
    const { client, sent } = sender({
      DescribeSecretCommand: { VersionIdsToStages: { v: ["AWSCURRENT"] } },
    });
    // 2.5 s left, 2 s a call, one call kept back: room for the first check alone.
    const landed = versionLanded(
      client,
      "s",
      "v",
      async () => undefined,
      Date.now() + 2500,
      2000,
      1,
    );
    expect(await landed).toBe(true);
    expect(sent.map((s) => s.command)).toEqual(["DescribeSecretCommand"]);
    // Less than one call: no check at all.
    const none = sender();
    expect(
      await versionLanded(none.client, "s", "v", async () => undefined, Date.now() + 1500, 2000, 1),
    ).toBeUndefined();
    expect(none.sent).toEqual([]);
  });

  it("ends a removal whose every call times out by its deadline, or refuses it at the start", async () => {
    // Every call but the tombstone's look at the secret hangs to the 2 s bound: the worst case.
    const sent: { command: string; at: number }[] = [];
    const client: PersonSecretsSender = {
      send(command) {
        const name = command.constructor.name;
        sent.push({ command: name, at: Date.now() });
        if (name === "DescribeSecretCommand") {
          // The landed checks never answer; what it holds (asked last) is the tombstone.
          const checks = sent.filter((s) => s.command === "DescribeSecretCommand").length;
          if (checks > 1) return Promise.resolve({ Description: PERSON_REMOVED_DESCRIPTION });
        }
        return new Promise(() => undefined);
      },
    };
    const store = secretsManagerPersonStore(client, { callTimeoutMs: 2000, warn: () => undefined });
    // Without time for the tombstone, a check and a look at the secret (6 s): nothing changes.
    await expect(
      store.remove(42, "claude", { deadline: Date.now() + 5000 }),
    ).rejects.toBeInstanceOf(PersonStoreNoTimeError);
    expect(sent).toEqual([]);
    // With it: an answer by the deadline.
    const deadline = Date.now() + 6500;
    let settledAt = Infinity;
    const result = store.remove(42, "claude", { deadline }).then((outcome) => {
      settledAt = Date.now();
      return outcome;
    });
    await vi.advanceTimersByTimeAsync(20_000);
    expect(await result).toEqual({ status: "removed", scheduled: false });
    expect(settledAt).toBeLessThanOrEqual(deadline);
  });

  it("puts it back up for deletion when the restore itself never answers", async () => {
    const { client, sent } = stalling("RestoreSecretCommand");
    const store = secretsManagerPersonStore(client, { callTimeoutMs: 2000 });
    const result = store.store(42, "dev", CLAUDE, TOKEN).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(await result).toBeInstanceOf(Error);
    expect(sent.map((entry) => entry.command)).toEqual([
      "CreateSecretCommand",
      "DescribeSecretCommand",
      "RestoreSecretCommand",
      "DeleteSecretCommand",
    ]);
  });
});

describe("secretsDirPersonStore", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "lgtmoose-person-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("writes the auth method before the value, and puts it back when the value can't be written", async () => {
    const API_KEY = { providerId: "claude", harness: "claude-code", auth: "api-key" } as const;
    const KEY = "sk-ant-api03-PERSONAL-KEY-abcdefghijklmnopqrstuvwxyz";
    const store = secretsDirPersonStore(dir, { uid: COMPOSE_RUNNER_UID });
    await store.store(42, "dev", CLAUDE, TOKEN);
    const file = personSecretFile(dir, 42, "claude");
    // The method can't be written: the value isn't either, so it's never read as another's.
    await rm(`${file}.auth`);
    await mkdir(join(`${file}.auth`, "blocked"), { recursive: true });
    await expect(store.store(42, "dev", API_KEY, KEY)).rejects.toThrow();
    expect(await readFile(file, "utf8")).toBe(TOKEN);
    await rm(`${file}.auth`, { recursive: true });
    await store.store(42, "dev", CLAUDE, TOKEN);
    // The value's path can't take a file now: a directory with something in it.
    await rm(file);
    await mkdir(join(file, "blocked"), { recursive: true });
    await expect(store.store(42, "dev", API_KEY, KEY)).rejects.toThrow();
    expect(await readFile(`${file}.auth`, "utf8")).toBe("oauth-token");
    // With no method before, none is left behind.
    const fresh = personSecretFile(dir, 43, "claude");
    await mkdir(join(fresh, "blocked"), { recursive: true });
    await expect(store.store(43, "dev", API_KEY, KEY)).rejects.toThrow();
    await expect(stat(`${fresh}.auth`)).rejects.toThrow();
  });

  it("keeps the token in lgtmoose__person__<id>, private, and describes it without reading it out", async () => {
    const store = secretsDirPersonStore(dir, { uid: COMPOSE_RUNNER_UID });
    expect(await store.store(42, "dev", CLAUDE, `${TOKEN}\n`)).toEqual({ outcome: "created" });
    const file = personSecretFile(dir, 42, "claude");
    expect(file).toBe(join(dir, "lgtmoose__person__42__claude"));
    expect(await readFile(file, "utf8")).toBe(TOKEN);
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect(await store.store(42, "dev2", CLAUDE, TOKEN)).toEqual({ outcome: "updated" });
    const info = await store.describe(42, "claude");
    expect(info?.login).toBe("dev2");
    expect(JSON.stringify(info)).not.toContain(TOKEN);
    expect(await store.describe(43, "claude")).toBeUndefined();
    expect(await store.remove(42, "claude")).toEqual({ status: "removed" });
    expect(await store.remove(42, "claude")).toEqual({ status: "missing" });
    expect(await store.describe(42, "claude")).toBeUndefined();
  });

  it("stores under an Enterprise Managed User's login, and refuses one that isn't a login", async () => {
    const store = secretsDirPersonStore(dir, { uid: COMPOSE_RUNNER_UID });
    expect(await store.store(42, "jdoe_acme", CLAUDE, TOKEN)).toEqual({ outcome: "created" });
    expect((await store.describe(42, "claude"))?.login).toBe("jdoe_acme");
    await expect(store.store(43, "../dev", CLAUDE, TOKEN)).rejects.toThrow(PersonTokenError);
  });

  it("creates a missing person directory, private, instead of failing", async () => {
    const personDir = join(dir, "person");
    const store = secretsDirPersonStore(personDir, { uid: COMPOSE_RUNNER_UID });
    expect(await store.store(42, "dev", CLAUDE, TOKEN)).toEqual({ outcome: "created" });
    expect((await stat(personDir)).mode & 0o777).toBe(0o700);
    expect(await readFile(personSecretFile(personDir, 42, "claude"), "utf8")).toBe(TOKEN);
  });

  it("gives the files to the runner's uid when run as root", async () => {
    const given: [string, number, number][] = [];
    const store = secretsDirPersonStore(dir, {
      uid: 0,
      chown: async (path, uid, gid) => {
        given.push([path, uid, gid]);
      },
    });
    expect(await store.store(42, "dev", CLAUDE, TOKEN)).toEqual({ outcome: "created" });
    const file = personSecretFile(dir, 42, "claude");
    expect(given).toEqual([
      [dir, COMPOSE_RUNNER_UID, COMPOSE_RUNNER_UID],
      [file, COMPOSE_RUNNER_UID, COMPOSE_RUNNER_UID],
      [`${file}.login`, COMPOSE_RUNNER_UID, COMPOSE_RUNNER_UID],
      [`${file}.auth`, COMPOSE_RUNNER_UID, COMPOSE_RUNNER_UID],
    ]);
  });

  it("says which paths the runner can't read when run as anyone else", async () => {
    const store = secretsDirPersonStore(dir, {
      uid: 1000,
      chown: async () => {
        throw new Error("only root can chown");
      },
    });
    const file = personSecretFile(dir, 42, "claude");
    // Written 0600 (and the directory 0700) by someone other than uid 10001.
    expect(await store.store(42, "dev", CLAUDE, TOKEN)).toEqual({
      outcome: "created",
      runnerCannotRead: [dir, file, `${file}.login`, `${file}.auth`],
    });
  });
});
