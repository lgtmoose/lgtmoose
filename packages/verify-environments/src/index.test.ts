import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as verifyEnvironments from "./index.js";
import {
  putVerifyVariable,
  secretsDirVerifyEnvStore,
  secretsDirVerifySecretStore,
  settingsDirVerifySettingStore,
  verifySecretStoreOf,
  verifySettingStoreOf,
  type VerifyVariableStores,
} from "./index.js";

/** NIC-1913: outside the package, a variable is written only through `putVerifyVariable`. */
describe("the package's exports", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "verify-exports-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("give no store's put", () => {
    expect(Object.keys(verifyEnvironments)).not.toContain("putVariable");
    const settings = settingsDirVerifySettingStore(join(dir, "settings"));
    const secrets = secretsDirVerifySecretStore(join(dir, "secrets"));
    expect("put" in settings).toBe(false);
    expect("put" in secrets).toBe(false);
    // @ts-expect-error A store's put isn't part of its public type.
    expect(() => settings.put("acme/web", "qa", "VERIFY_LOGIN_PASSWORD", "x")).toThrow(TypeError);
    // @ts-expect-error A store's put isn't part of its public type.
    expect(() => secrets.put("acme/web", "qa", "A", "")).toThrow(TypeError);
  });

  it("reach a fake's put only after putVerifyVariable's refusals", async () => {
    const puts: string[] = [];
    const stores: VerifyVariableStores = {
      environments: secretsDirVerifyEnvStore(join(dir, "secrets")),
      settings: verifySettingStoreOf({
        where: () => "",
        list: async () => [],
        async put(_repo, _environment, name) {
          puts.push(`setting ${name}`);
          return { outcome: "created" };
        },
        remove: async () => ({ status: "missing" }),
      }),
      secrets: verifySecretStoreOf({
        where: () => "",
        list: async () => [],
        async put(_repo, _environment, name) {
          puts.push(`secret ${name}`);
          return { outcome: "created" };
        },
        remove: async () => ({ status: "missing" }),
      }),
    };
    expect("put" in stores.settings).toBe(false);
    const put = (kind: "setting" | "secret", name: string, value: string) =>
      putVerifyVariable(stores, kind, "acme/web", "qa", name, value);
    expect(await put("setting", "VERIFY_LOGIN_PASSWORD", "x")).toEqual({
      refused: expect.stringMatching(/store it as a secret/),
    });
    expect(await put("secret", "A", "")).toEqual({ refused: "A secret can't be empty." });
    expect(await put("setting", "A", "x".repeat(4097))).toEqual({
      refused: expect.stringMatching(/at most 4 KB/),
    });
    expect(puts).toEqual([]);
    expect(await put("setting", "API_URL", "https://qa.example.com")).toEqual({
      outcome: "created",
    });
    expect(await put("secret", "VERIFY_LOGIN_PASSWORD", "x")).toEqual({ outcome: "created" });
    expect(puts).toEqual(["setting API_URL", "secret VERIFY_LOGIN_PASSWORD"]);
  });
});
