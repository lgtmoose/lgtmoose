import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LEGACY_PERSONAL_PROVIDER_ID, SECRET_NAMES } from "@lgtmoose/config";
import { secretsDirPersonStore } from "@lgtmoose/person-credentials";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { composeAuthorCredentials } from "../author-credentials.js";
import { storedSince } from "../credentials.js";
import { fileCredentialSecrets } from "./secrets.js";

const TOKEN = `sk-ant-oat01-${"a".repeat(80)}`;
let root = "";

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "lgtmoose-secrets-"));
  await mkdir(join(root, "person"));
  await writeFile(join(root, "lgtmoose__provider__claude"), "provider-value\n");
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("the compose secrets directory with a person subdirectory (NIC-1230)", () => {
  it("reads people's tokens from the subdirectory `auth claude --mine --secrets-dir` writes, everything else from the root", async () => {
    // What `lgtmoose auth claude --mine --secrets-dir deploy/compose/secrets/person` writes.
    await secretsDirPersonStore(join(root, "person")).store(
      42,
      "octocat",
      { providerId: LEGACY_PERSONAL_PROVIDER_ID, harness: "claude-code", auth: "oauth-token" },
      TOKEN,
    );
    const secrets = fileCredentialSecrets(root, { personDir: join(root, "person") });
    const name = SECRET_NAMES.personProvider(42, LEGACY_PERSONAL_PROVIDER_ID);
    expect(await secrets.read(name)).toBe(TOKEN);
    expect((await secrets.describe(name)).exists).toBe(true);
    expect(await secrets.read(SECRET_NAMES.provider("claude"))).toBe("provider-value");
  });

  it("looks in the root for everything without one, as before", async () => {
    const secrets = fileCredentialSecrets(root);
    expect((await secrets.describe(SECRET_NAMES.person(42))).exists).toBe(false);
    expect(await secrets.read(SECRET_NAMES.provider("claude"))).toBe("provider-value");
  });
});

describe("a personal provider's auth method under docker compose (NIC-1230)", () => {
  it("reads the auth method the CLI stores beside the credential, so the broker can use it", async () => {
    const person = join(root, "person");
    await secretsDirPersonStore(person).store(
      43,
      "hubot",
      { providerId: "codex", harness: "codex", auth: "api-key" },
      "sk-proj-abcdefghijklmnopqrstuvwxyz0123456789",
    );
    const secrets = fileCredentialSecrets(root, { personDir: person });
    expect(await secrets.describe(SECRET_NAMES.personProvider(43, "codex"))).toMatchObject({
      exists: true,
      auth: "api-key",
    });
    // The method's file is written first: whichever changed last is the change's time.
    const file = join(person, "lgtmoose__person__43__codex");
    const later = new Date(Date.now() + 60_000);
    await utimes(`${file}.auth`, later, later);
    expect(
      (await secrets.describe(SECRET_NAMES.personProvider(43, "codex"))).changedAt?.getTime(),
    ).toBe(later.getTime());
    // Another account of theirs, and its place, each in its own file (NIC-2618).
    const second = join(person, "lgtmoose__person__43__codex__2");
    await writeFile(second, "sk-proj-second");
    await writeFile(`${second}.auth`, "api-key");
    await writeFile(`${second}.order`, "1\n");
    expect(await secrets.describe(SECRET_NAMES.personProvider(43, "codex", 2))).toMatchObject({
      auth: "api-key",
      order: 1,
    });
    expect(await secrets.describe(SECRET_NAMES.personProvider(43, "codex"))).not.toHaveProperty(
      "order",
    );
    expect(await composeAuthorCredentials(person).accounts(43, "codex")).toBe(2);
    // A provider's own secret has no auth file to read.
    expect(await secrets.describe(SECRET_NAMES.provider("claude"))).not.toHaveProperty("auth");
  });
});

describe("a credential stored again under docker compose (NIC-2564)", () => {
  it("is newer than an earlier lease, for the broker and the control task alike; a refresh isn't a store", async () => {
    const person = join(root, "person");
    const store = secretsDirPersonStore(person);
    const broker = fileCredentialSecrets(root, { personDir: person });
    const control = composeAuthorCredentials(person);
    const provider = { providerId: "own", harness: "claude-code", auth: "oauth-token" } as const;
    const name = SECRET_NAMES.personProvider(44, "own");
    const file = join(person, "lgtmoose__person__44__own");
    const since = async (cooldown: { versionId?: string; takenAt: number }) => {
      const state = await control.current(44, "own");
      if (state === "none") throw new Error("none stored");
      return [storedSince(cooldown, await broker.describe(name)), storedSince(cooldown, state)];
    };
    const age = async () => {
      const before = new Date(Date.now() - 60_000);
      await utimes(file, before, before);
      await utimes(`${file}.auth`, before, before);
    };
    await store.store(44, "octocat", provider, TOKEN);
    await age();
    const versionId = (await broker.describe(name)).currentVersion!;
    const lease = { versionId, takenAt: Date.now() - 30_000 };
    expect(await since(lease)).toEqual([false, false]);
    // The same token: the same version, written later.
    await store.store(44, "octocat", provider, TOKEN);
    expect((await broker.describe(name)).currentVersion).toBe(versionId);
    expect(await since(lease)).toEqual([true, true]);

    await writeFile(`${file}.auth`, "chatgpt-login");
    await age();
    await broker.write(name, "refreshed", "write-token");
    expect(await since(lease)).toEqual([false, false]);
    // A sign-in stored by the person writes the method's file again.
    await writeFile(`${file}.auth`, "chatgpt-login");
    expect(await since(lease)).toEqual([true, true]);
  });
});
