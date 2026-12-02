import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PERSON_REMOVED_DESCRIPTION, PERSON_TOKEN_TOMBSTONE } from "@lgtmoose/config";
import {
  COMPOSE_RUNNER_UID,
  PERSON_RECOVERY_DAYS,
  OldTokenMayBeLiveError,
  PersonStoreNoTimeError,
  PersonTokenError,
  checkPersonToken,
  normalizePersonToken,
  personSecretFile,
  personalTokenWarning,
  secretsDirPersonStore,
  secretsManagerPersonStore,
  type PersonSecretsSender,
} from "./index.js";

const TOKEN = "sk-ant-oat01-PERSONAL-SECRET-abcdefghijklmnop";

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
    expect(warning).not.toContain("lgtmoose.config.ts");
    expect(warning).not.toContain("auth api-key");
    expect(warning).not.toContain("lgtmoose deploy");
  });
});

describe("secretsManagerPersonStore", () => {
  it("creates lgtmoose/person/<id>, tagged with who and what, and never anyone else's", async () => {
    const { client, sent } = sender();
    expect(await secretsManagerPersonStore(client).store(42, "dev", `${TOKEN}\n`)).toEqual({
      outcome: "created",
    });
    expect(sent).toHaveLength(1);
    expect(sent[0]?.command).toBe("CreateSecretCommand");
    expect(sent[0]?.input).toMatchObject({
      Name: "lgtmoose/person/42",
      SecretString: TOKEN,
      Tags: [
        { Key: "app", Value: "lgtmoose" },
        { Key: "lgtmoose:kind", Value: "person-credential" },
        { Key: "lgtmoose:person", Value: "42" },
        { Key: "lgtmoose:login", Value: "dev" },
        { Key: "lgtmoose:harness", Value: "claude-code" },
        { Key: "lgtmoose:auth", Value: "oauth-token" },
      ],
    });
    expect(String(sent[0]?.input.Description)).not.toContain(TOKEN);
  });

  it("replaces an existing token, retags it, and restores one scheduled for deletion first", async () => {
    const existing = sender({ CreateSecretCommand: named("ResourceExistsException") });
    expect(await secretsManagerPersonStore(existing.client).store(42, "renamed", TOKEN)).toEqual({
      outcome: "updated",
    });
    expect(existing.sent.map((s) => s.command)).toEqual([
      "CreateSecretCommand",
      "UpdateSecretCommand",
      "TagResourceCommand",
    ]);
    const removed = sender({
      CreateSecretCommand: named("InvalidRequestException", "It's scheduled for deletion."),
    });
    expect(await secretsManagerPersonStore(removed.client).store(42, "dev", TOKEN)).toEqual({
      outcome: "restored",
    });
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
      secretsManagerPersonStore(refused.client, noSleep).store(42, "dev", TOKEN),
    ).rejects.toThrow();
    expect(refused.sent.map((s) => s.command)).toEqual([
      "CreateSecretCommand",
      "RestoreSecretCommand",
      "UpdateSecretCommand",
      "DescribeSecretCommand",
      "DescribeSecretCommand",
      "DescribeSecretCommand",
      "DeleteSecretCommand",
    ]);
    expect(refused.sent.at(-1)?.input).toEqual({
      SecretId: "lgtmoose/person/42",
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
      secretsManagerPersonStore(landed, noSleep).store(42, "dev", TOKEN),
    ).resolves.toEqual({ outcome: "restored" });
    // An existing secret (not restored) is never deleted for a failed update.
    const existing = sender({
      CreateSecretCommand: named("ResourceExistsException"),
      UpdateSecretCommand: named("ValidationException"),
    });
    await expect(
      secretsManagerPersonStore(existing.client, noSleep).store(42, "dev", TOKEN),
    ).rejects.toThrow();
    expect(existing.sent.map((s) => s.command)).not.toContain("DeleteSecretCommand");
  });

  it("stores under an Enterprise Managed User's login, which has an underscore", async () => {
    const { client, sent } = sender();
    await secretsManagerPersonStore(client).store(42, "jdoe_acme", TOKEN);
    expect(sent[0]?.input).toMatchObject({
      Tags: expect.arrayContaining([{ Key: "lgtmoose:login", Value: "jdoe_acme" }]),
    });
  });

  it("refuses a login that isn't one with a message, not a bare error", async () => {
    const { client, sent } = sender();
    const store = secretsManagerPersonStore(client);
    for (const login of ["../dev", "_dev", "-dev", "dev.name", "a".repeat(40), ""]) {
      await expect(store.store(42, login, TOKEN)).rejects.toThrow(PersonTokenError);
    }
    expect(sent).toEqual([]);
  });

  it("refuses a bad token, user ID or login before calling AWS", async () => {
    const { client, sent } = sender();
    const store = secretsManagerPersonStore(client);
    await expect(store.store(42, "dev", "sk-ant-api03-nope-nope-nope")).rejects.toThrow();
    await expect(store.store(0, "dev", TOKEN)).rejects.toThrow();
    await expect(store.store(42, "../dev", TOKEN)).rejects.toThrow();
    expect(sent).toEqual([]);
  });

  it("removes with a recovery window, and tells missing and already removed apart", async () => {
    const date = new Date("2026-12-08T00:00:00Z");
    const removing = sender({ DeleteSecretCommand: { DeletionDate: date } });
    expect(await secretsManagerPersonStore(removing.client).remove(42)).toEqual({
      status: "removed",
      deletionDate: date,
    });
    // The tombstone first, then the delete.
    expect(removing.sent.map((s) => s.command)).toEqual([
      "UpdateSecretCommand",
      "DeleteSecretCommand",
    ]);
    expect(removing.sent[0]?.input).toMatchObject({
      SecretId: "lgtmoose/person/42",
      SecretString: PERSON_TOKEN_TOMBSTONE,
      Description: PERSON_REMOVED_DESCRIPTION,
    });
    expect(removing.sent[1]?.input).toEqual({
      SecretId: "lgtmoose/person/42",
      RecoveryWindowInDays: PERSON_RECOVERY_DAYS,
    });
    const missing = sender({ UpdateSecretCommand: named("ResourceNotFoundException") });
    expect(await secretsManagerPersonStore(missing.client).remove(42)).toEqual({
      status: "missing",
    });
    const again = sender({
      UpdateSecretCommand: named("InvalidRequestException", "marked for deletion"),
    });
    expect(await secretsManagerPersonStore(again.client).remove(42)).toEqual({
      status: "already-removed",
    });
    expect(again.sent.map((s) => s.command)).toEqual(["UpdateSecretCommand"]);
  });

  it("deletes nothing when the tombstone can't be written, and says so", async () => {
    const failing = sender({ UpdateSecretCommand: named("ThrottlingException") });
    await expect(secretsManagerPersonStore(failing.client).remove(42)).rejects.toThrow(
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
    expect(await secretsManagerPersonStore(client).describe(42)).toBeUndefined();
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
    expect(await secretsManagerPersonStore(client).describe(42)).toEqual({
      storedAt: created,
      login: "dev",
    });
    expect(sent.map((s) => s.command)).not.toContain("GetSecretValueCommand");
    const none = sender({ DescribeSecretCommand: named("ResourceNotFoundException") });
    expect(await secretsManagerPersonStore(none.client).describe(42)).toBeUndefined();
    const deleting = sender({ DescribeSecretCommand: { DeletedDate: new Date() } });
    expect(await secretsManagerPersonStore(deleting.client).describe(42)).toBeUndefined();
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
          return {};
        case "UpdateSecretCommand":
          if (!secret.exists) throw named("ResourceNotFoundException");
          if (secret.scheduled) throw marked();
          secret.value = input.SecretString as string;
          if (input.Description !== undefined) secret.description = input.Description as string;
          return {};
        case "DeleteSecretCommand":
          if (!secret.exists) throw named("ResourceNotFoundException");
          if (secret.scheduled) throw marked();
          secret.scheduled = true;
          return { DeletionDate: new Date() };
        case "RestoreSecretCommand":
          secret.scheduled = false;
          return {};
        case "DescribeSecretCommand":
          return { Description: secret.description, VersionIdsToStages: {} };
        default:
          return {};
      }
    },
  };
  const model = { client, secret, sent, stall: undefined as string | undefined };
  return model;
}

describe("removing leaves a tombstone, so a restore never brings a token back", () => {
  it("overwrites the token before scheduling the deletion", async () => {
    const sm = modelSecretsManager();
    const store = secretsManagerPersonStore(sm.client);
    await store.store(42, "dev", TOKEN);
    expect(sm.secret.value).toBe(TOKEN);
    await store.remove(42);
    expect(sm.secret).toMatchObject({ value: PERSON_TOKEN_TOMBSTONE, scheduled: true });
  });

  it("leaves the tombstone current when a store is killed right after restoring", async () => {
    // The update after the restore never answers: as if the Lambda were killed there.
    const sm = modelSecretsManager();
    const model = sm;
    const store = secretsManagerPersonStore(sm.client);
    sm.secret.exists = true;
    sm.secret.value = TOKEN;
    await store.remove(42);
    model.stall = "UpdateSecretCommand";
    void store.store(42, "dev", `${TOKEN}-new`);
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
    await expect(store.store(42, "dev", TOKEN)).rejects.toBeInstanceOf(OldTokenMayBeLiveError);
  });

  it("isn't alarmed when the restored secret is a tombstone", async () => {
    const { client } = sender({
      CreateSecretCommand: named("InvalidRequestException", "marked for deletion"),
      UpdateSecretCommand: named("ThrottlingException"),
      DeleteSecretCommand: named("ThrottlingException"),
      DescribeSecretCommand: { Description: PERSON_REMOVED_DESCRIPTION, VersionIdsToStages: {} },
    });
    const store = secretsManagerPersonStore(client, { sleep: async () => undefined });
    await expect(store.store(42, "dev", TOKEN)).rejects.toThrow("ThrottlingException");
  });

  it("refuses before restoring when there isn't time for the calls a restore needs", async () => {
    const { client, sent } = sender({
      CreateSecretCommand: named("InvalidRequestException", "marked for deletion"),
    });
    const store = secretsManagerPersonStore(client, { callTimeoutMs: 2000 });
    // Time for the first three calls, not for the five a restore may need.
    await expect(
      store.store(42, "dev", TOKEN, { deadline: Date.now() + 7000 }),
    ).rejects.toBeInstanceOf(PersonStoreNoTimeError);
    expect(sent.map((s) => s.command)).toEqual(["CreateSecretCommand"]);
    // And a remove without time for the tombstone and the delete changes nothing.
    await expect(store.remove(42, { deadline: Date.now() + 3000 })).rejects.toBeInstanceOf(
      PersonStoreNoTimeError,
    );
    expect(sent).toHaveLength(1);
  });

  it("stores the token even when re-tagging it fails afterwards", async () => {
    const { client } = sender({
      CreateSecretCommand: named("ResourceExistsException"),
      TagResourceCommand: named("ThrottlingException"),
    });
    expect(await secretsManagerPersonStore(client).store(42, "dev", TOKEN)).toEqual({
      outcome: "updated",
      tagged: false,
    });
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
        if (name === "RestoreSecretCommand") return Promise.resolve({});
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
    const result = store.store(42, "dev", TOKEN, { deadline }).then(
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
    // Just above the five calls the restore path may need.
    const { error, settledAt, deadline, sent } = await settle(10_500);
    expect(sent.map((s) => s.command)).toContain("RestoreSecretCommand");
    expect(sent.map((s) => s.command)).toContain("DeleteSecretCommand");
    expect(settledAt).toBeLessThanOrEqual(deadline);
    // Nothing answered what the secret holds: not "the old token is live".
    expect(error).toBe("PersonTokenStateUnknownError");
  });

  it("stops checking whether the update landed while there's still time to undo", async () => {
    // Enough for a few landed checks, but only if each keeps back the undo's two calls too.
    const { error, settledAt, deadline } = await settle(12_000);
    expect(error).toBe("PersonTokenStateUnknownError");
    expect(settledAt).toBeLessThanOrEqual(deadline);
  });

  it("doesn't restore at all with time for only four of those calls", async () => {
    // Enough under the old count (4 calls), whose checks then ran past the deadline.
    const { error, settledAt, deadline, sent } = await settle(8400);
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
    const result = store.store(42, "dev", TOKEN).then(
      () => "stored",
      (error: unknown) => (error instanceof Error ? error.name : "error"),
    );
    await vi.advanceTimersByTimeAsync(20_000);
    expect(await result).toBe("PersonSecretsTimeoutError");
    const names = sent.map((entry) => entry.command);
    // Restored, then the update timed out (and was aborted), so: deleted again, last.
    expect(names.slice(0, 3)).toEqual([
      "CreateSecretCommand",
      "RestoreSecretCommand",
      "UpdateSecretCommand",
    ]);
    expect(sent.find((entry) => entry.command === "UpdateSecretCommand")?.aborted).toBe(true);
    expect(names.at(-1)).toBe("DeleteSecretCommand");
    expect(names).not.toContain("TagResourceCommand");
    // Well inside the dashboard Lambda's 20 seconds.
    const deleted = sent.at(-1)?.at ?? Infinity;
    expect(deleted - started).toBeLessThan(15_000);
  });

  it("puts it back up for deletion when the restore itself never answers", async () => {
    const { client, sent } = stalling("RestoreSecretCommand");
    const store = secretsManagerPersonStore(client, { callTimeoutMs: 2000 });
    const result = store.store(42, "dev", TOKEN).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(await result).toBeInstanceOf(Error);
    expect(sent.map((entry) => entry.command)).toEqual([
      "CreateSecretCommand",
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

  it("keeps the token in lgtmoose__person__<id>, private, and describes it without reading it out", async () => {
    const store = secretsDirPersonStore(dir, { uid: COMPOSE_RUNNER_UID });
    expect(await store.store(42, "dev", `${TOKEN}\n`)).toEqual({ outcome: "created" });
    const file = personSecretFile(dir, 42);
    expect(file).toBe(join(dir, "lgtmoose__person__42"));
    expect(await readFile(file, "utf8")).toBe(TOKEN);
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect(await store.store(42, "dev2", TOKEN)).toEqual({ outcome: "updated" });
    const info = await store.describe(42);
    expect(info?.login).toBe("dev2");
    expect(JSON.stringify(info)).not.toContain(TOKEN);
    expect(await store.describe(43)).toBeUndefined();
    expect(await store.remove(42)).toEqual({ status: "removed" });
    expect(await store.remove(42)).toEqual({ status: "missing" });
    expect(await store.describe(42)).toBeUndefined();
  });

  it("stores under an Enterprise Managed User's login, and refuses one that isn't a login", async () => {
    const store = secretsDirPersonStore(dir, { uid: COMPOSE_RUNNER_UID });
    expect(await store.store(42, "jdoe_acme", TOKEN)).toEqual({ outcome: "created" });
    expect((await store.describe(42))?.login).toBe("jdoe_acme");
    await expect(store.store(43, "../dev", TOKEN)).rejects.toThrow(PersonTokenError);
  });

  it("creates a missing person directory, private, instead of failing", async () => {
    const personDir = join(dir, "person");
    const store = secretsDirPersonStore(personDir, { uid: COMPOSE_RUNNER_UID });
    expect(await store.store(42, "dev", TOKEN)).toEqual({ outcome: "created" });
    expect((await stat(personDir)).mode & 0o777).toBe(0o700);
    expect(await readFile(personSecretFile(personDir, 42), "utf8")).toBe(TOKEN);
  });

  it("gives the files to the runner's uid when run as root", async () => {
    const given: [string, number, number][] = [];
    const store = secretsDirPersonStore(dir, {
      uid: 0,
      chown: async (path, uid, gid) => {
        given.push([path, uid, gid]);
      },
    });
    expect(await store.store(42, "dev", TOKEN)).toEqual({ outcome: "created" });
    const file = personSecretFile(dir, 42);
    expect(given).toEqual([
      [dir, COMPOSE_RUNNER_UID, COMPOSE_RUNNER_UID],
      [file, COMPOSE_RUNNER_UID, COMPOSE_RUNNER_UID],
      [`${file}.login`, COMPOSE_RUNNER_UID, COMPOSE_RUNNER_UID],
    ]);
  });

  it("says which paths the runner can't read when run as anyone else", async () => {
    const store = secretsDirPersonStore(dir, {
      uid: 1000,
      chown: async () => {
        throw new Error("only root can chown");
      },
    });
    const file = personSecretFile(dir, 42);
    // Written 0600 (and the directory 0700) by someone other than uid 10001.
    expect(await store.store(42, "dev", TOKEN)).toEqual({
      outcome: "created",
      runnerCannotRead: [dir, file, `${file}.login`],
    });
  });
});
