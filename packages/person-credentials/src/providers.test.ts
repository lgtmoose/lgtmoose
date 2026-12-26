import { mkdtemp, rm, writeFile, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { LEGACY_PERSONAL_PROVIDER_ID } from "@lgtmoose/config";
import {
  COMPOSE_RUNNER_UID,
  checkPersonCredential,
  normalizePersonCredential,
  personalTokenWarning,
  secretsDirPersonStore,
  secretsManagerPersonStore,
  type PersonSecretsSender,
} from "./index.js";

const AUTH_JSON = JSON.stringify({
  OPENAI_API_KEY: null,
  tokens: {
    id_token: "id",
    access_token: "SECRET-ACCESS",
    refresh_token: "SECRET-REFRESH",
    account_id: "acct-1",
  },
});

describe("checking a person's credential per auth method", () => {
  it("takes each method's own shape and never quotes what it refuses", () => {
    const ok: [
      Parameters<typeof checkPersonCredential>[0],
      Parameters<typeof checkPersonCredential>[1],
      string,
    ][] = [
      ["claude-code", "oauth-token", "sk-ant-oat01-SECRET-abcdef"],
      ["claude-code", "api-key", "sk-ant-api03-SECRET-abcdef"],
      ["agent-sdk", "api-key", "sk-ant-api03-SECRET-abcdef"],
      ["codex", "api-key", "sk-proj-SECRET"],
      ["codex", "access-token", "SECRET-TOKEN"],
      ["codex", "chatgpt-login", `  ${AUTH_JSON}\n`],
      ["grok-build", "api-key", "key_SECRET"],
    ];
    for (const [harness, auth, value] of ok) {
      expect(checkPersonCredential(harness, auth, value)).toBe(true);
    }
    expect(normalizePersonCredential("codex", "chatgpt-login", `  ${AUTH_JSON}\n`)).toBe(AUTH_JSON);
    const bad: [
      Parameters<typeof checkPersonCredential>[0],
      Parameters<typeof checkPersonCredential>[1],
      string,
    ][] = [
      ["claude-code", "api-key", "sk-ant-oat01-SECRET-abcdef"],
      ["claude-code", "oauth-token", "sk-ant-api03-SECRET-abcdef"],
      ["codex", "api-key", "sk-ant-api03-SECRET"],
      ["codex", "access-token", "sk-proj-SECRET"],
      ["codex", "chatgpt-login", "SECRET-not-json"],
      [
        "codex",
        "chatgpt-login",
        JSON.stringify({ tokens: { access_token: "SECRET-A", refresh_token: "SECRET-R" } }),
      ],
      ["grok-build", "api-key", "SECRET with spaces"],
      ["grok-build", "service-account", "SECRET"],
      ["claude-code", "bedrock", "SECRET"],
    ];
    for (const [harness, auth, value] of bad) {
      const check = checkPersonCredential(harness, auth, value);
      expect(check, `${harness}/${auth}`).not.toBe(true);
      expect(String(check)).not.toContain("SECRET");
    }
  });

  it("warns per credential: plan credentials get the plan header, API keys don't", () => {
    const codex = personalTokenWarning("lgtmoose", {
      harness: "codex",
      auth: "chatgpt-login",
      providerId: "codex",
    });
    expect(codex).toContain("subscription plan");
    expect(codex).toContain("your own ChatGPT plan");
    expect(codex).toContain("lgtmoose auth remove --mine --id codex");
    const key = personalTokenWarning("lgtmoose", { harness: "codex", auth: "api-key" });
    expect(key).not.toContain("subscription plan");
    expect(key).toContain("your own OpenAI API key");
    const grok = personalTokenWarning("lgtmoose", { harness: "grok-build", auth: "api-key" });
    expect(grok).toContain("forbid sharing a login");
    expect(grok).not.toContain("need checking again");
    expect(grok).toContain("bot or script");
  });

  it("names the secrets directory in the removal hint under docker compose", () => {
    for (const [harness, auth] of [
      ["claude-code", "oauth-token"],
      ["codex", "api-key"],
      ["grok-build", "api-key"],
    ] as const) {
      const warning = personalTokenWarning("lgtmoose", {
        harness,
        auth,
        providerId: "mine",
        secretsDir: "deploy/compose/secrets/person",
      });
      expect(warning, `${harness}/${auth}`).toContain(
        "lgtmoose auth remove --mine --id mine --secrets-dir deploy/compose/secrets/person\n",
      );
    }
    expect(personalTokenWarning("lgtmoose")).not.toContain("--secrets-dir");
  });
});

/** A fake Secrets Manager with one answer per secret name, recording each call. */
function byName(secrets: Record<string, Record<string, unknown> | undefined>) {
  const sent: { command: string; secret: string }[] = [];
  const client: PersonSecretsSender = {
    async send(command) {
      const input = command.input as { SecretId?: string; Name?: string };
      const secret = input.SecretId ?? input.Name ?? "";
      sent.push({ command: command.constructor.name, secret });
      const state = secrets[secret];
      if (state === undefined) {
        throw Object.assign(new Error("missing"), { name: "ResourceNotFoundException" });
      }
      if (command.constructor.name === "DeleteSecretCommand") return { DeletionDate: new Date() };
      return state as never;
    },
  };
  return { client, sent };
}

describe("the deprecated personal Claude provider", () => {
  const legacy = LEGACY_PERSONAL_PROVIDER_ID;
  const old = {
    Description: "Claude token",
    VersionIdsToStages: { v1: ["AWSCURRENT"] },
    Tags: [{ Key: "lgtmoose:login", Value: "dev" }],
  };

  it("reads the old lgtmoose/person/<id> until it's migrated, as an oauth-token", async () => {
    const { client } = byName({ "lgtmoose/person/42": old });
    const info = await secretsManagerPersonStore(client).describe(42, legacy);
    expect(info).toMatchObject({ login: "dev", auth: "oauth-token", legacy: true });
    // Another provider never reads it.
    expect(await secretsManagerPersonStore(client).describe(42, "claude")).toBeUndefined();
  });

  it("prefers its own secret, and removing it removes the old one too", async () => {
    const own = { ...old, Tags: [{ Key: "lgtmoose:auth", Value: "oauth-token" }] };
    const both = byName({ [`lgtmoose/person/42/${legacy}`]: own, "lgtmoose/person/42": old });
    expect(await secretsManagerPersonStore(both.client).describe(42, legacy)).toMatchObject({
      auth: "oauth-token",
    });
    expect(
      (await secretsManagerPersonStore(both.client).describe(42, legacy))?.legacy,
    ).toBeUndefined();
    const removed = await secretsManagerPersonStore(both.client, {
      warn: () => undefined,
    }).remove(42, legacy);
    expect(removed).toMatchObject({ status: "removed" });
    const deleted = both.sent.filter((call) => call.command === "DeleteSecretCommand");
    expect(deleted.map((call) => call.secret)).toEqual([
      `lgtmoose/person/42/${legacy}`,
      "lgtmoose/person/42",
    ]);
  });

  describe("under docker compose", () => {
    let dir: string;
    beforeEach(async () => {
      dir = await mkdtemp(join(tmpdir(), "lgtmoose-person-legacy-"));
    });
    afterEach(async () => {
      await rm(dir, { recursive: true, force: true });
    });

    it("reads the old file, and stores each provider's credential in its own", async () => {
      await writeFile(join(dir, "lgtmoose__person__42"), "sk-ant-oat01-x");
      const store = secretsDirPersonStore(dir, { uid: COMPOSE_RUNNER_UID });
      expect(await store.describe(42, legacy)).toMatchObject({
        auth: "oauth-token",
        legacy: true,
      });
      await store.store(
        42,
        "dev",
        { providerId: "codex", harness: "codex", auth: "api-key" },
        "sk-x",
      );
      expect(await store.describe(42, "codex")).toMatchObject({ auth: "api-key", login: "dev" });
      expect(await store.remove(42, legacy)).toEqual({ status: "removed" });
      expect(await store.describe(42, legacy)).toBeUndefined();
      expect(await store.describe(42, "codex")).toBeDefined();
    });

    it("says when the person last stored one: a sign-in by its method's file, which a refresh leaves (NIC-2576)", async () => {
      const store = secretsDirPersonStore(dir, { uid: COMPOSE_RUNNER_UID });
      const [stored, refreshed] = [new Date(1_000_000), new Date(2_000_000)];
      for (const [id, auth, last] of [
        ["codex", "chatgpt-login", stored],
        ["grok", "api-key", refreshed],
      ] as const) {
        const file = join(dir, `lgtmoose__person__42__${id}`);
        await writeFile(file, "x");
        await writeFile(`${file}.auth`, auth);
        await utimes(file, refreshed, refreshed);
        await utimes(`${file}.auth`, stored, stored);
        expect(await store.describe(42, id)).toMatchObject({ lastStoredAt: last });
      }
      await writeFile(join(dir, "lgtmoose__person__42"), "x");
      await utimes(join(dir, "lgtmoose__person__42"), stored, stored);
      expect(await store.describe(42, legacy)).toMatchObject({ lastStoredAt: stored });
    });

    it("refuses storing or validating personal credentials in Cloud mode (NIC-1551)", async () => {
      const {
        CLOUD_PERSON_AUTH_REFUSAL,
        CloudAuthDisallowedError,
        assertPersonCredentialsAllowed,
        checkPersonToken,
        normalizePersonToken,
      } = await import("./index.js");

      expect(checkPersonToken("sk-ant-oat01-secret", { cloud: true })).toBe(
        CLOUD_PERSON_AUTH_REFUSAL,
      );
      expect(() => normalizePersonToken("sk-ant-oat01-secret", { cloud: true })).toThrow(
        CloudAuthDisallowedError,
      );
      for (const [harness, auth, val] of [
        ["claude-code", "oauth-token", "sk-ant-oat01-secret"],
        ["codex", "chatgpt-login", AUTH_JSON],
        ["codex", "access-token", "tok-secret"],
        ["grok-build", "api-key", "xai-secret"],
      ] as const) {
        expect(checkPersonCredential(harness, auth, val, { env: { MULTI_TENANT: "true" } })).toBe(
          CLOUD_PERSON_AUTH_REFUSAL,
        );
        expect(() =>
          normalizePersonCredential(harness, auth, val, { env: { LGTMOOSE_PROFILE: "cloud" } }),
        ).toThrow(CloudAuthDisallowedError);
      }
      expect(() =>
        assertPersonCredentialsAllowed({ env: { CLOUD_INSTALLATIONS: "true" } }),
      ).toThrow(CloudAuthDisallowedError);

      const client: PersonSecretsSender = {
        send: async () => {
          throw new Error("should not reach AWS");
        },
      };
      await expect(
        secretsManagerPersonStore(client, { cloud: true }).store(
          42,
          "dev",
          { providerId: "codex", harness: "codex", auth: "api-key" },
          "sk-secret-value",
        ),
      ).rejects.toThrow(CloudAuthDisallowedError);
      await expect(
        secretsDirPersonStore(dir, { env: { MULTI_TENANT: "true" } }).store(
          42,
          "dev",
          { providerId: "claude", harness: "claude-code", auth: "oauth-token" },
          "sk-ant-oat01-secret",
        ),
      ).rejects.toThrow(CloudAuthDisallowedError);
    });
  });
});
