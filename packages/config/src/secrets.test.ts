import { describe, expect, it } from "vitest";
import {
  PERSON_CREDENTIAL_TAGS,
  PERSON_SECRET_PREFIX,
  PROVIDER_SECRET_PREFIX,
  SECRET_NAMES,
  isClaudeOauthToken,
  parsePersonFirstStored,
  personCooldownKey,
  personAccountOrder,
  personProviderCooldownKey,
  personFirstStoredTag,
  personTokenFirstStored,
  providerNeedsSecret,
  verifySettingParameter,
  verifySettingPath,
  verifySettingRepoPath,
  verifyVariablePrefix,
} from "./secrets.js";
import { LEGACY_PERSONAL_PROVIDER_ID } from "./deploy.js";
import { personChainCooldownKey } from "./personal-env.js";

describe("secrets", () => {
  it("names provider secrets by provider id", () => {
    expect(SECRET_NAMES.provider("claude")).toBe("lgtmoose/provider/claude");
    expect(SECRET_NAMES.provider("claude").startsWith(PROVIDER_SECRET_PREFIX)).toBe(true);
  });

  it("keeps the webhook secret apart from the App's private key", () => {
    expect(SECRET_NAMES.githubWebhook).not.toBe(SECRET_NAMES.githubApp);
  });

  it("needs no stored secret for Bedrock only", () => {
    expect(providerNeedsSecret({ auth: "bedrock" })).toBe(false);
    expect(providerNeedsSecret({ auth: "oauth-token" })).toBe(true);
    expect(providerNeedsSecret({ auth: "api-key" })).toBe(true);
  });

  it("keys a person's own token by numeric GitHub user ID, never anything else (NIC-1230)", () => {
    expect(SECRET_NAMES.person(583231)).toBe("lgtmoose/person/583231");
    expect(SECRET_NAMES.person(583231).startsWith(PERSON_SECRET_PREFIX)).toBe(true);
    // Apart from every provider's, whatever a provider is called.
    expect(PERSON_SECRET_PREFIX.startsWith(PROVIDER_SECRET_PREFIX)).toBe(false);
    for (const bad of [0, -1, 1.5, Number.NaN, 2 ** 60]) {
      expect(() => SECRET_NAMES.person(bad)).toThrow();
    }
    expect(personCooldownKey(7)).toBe("person:7");
    expect(Object.values(PERSON_CREDENTIAL_TAGS)).toEqual([
      "app",
      "lgtmoose:kind",
      "lgtmoose:person",
      "lgtmoose:login",
      "lgtmoose:harness",
      "lgtmoose:auth",
      "lgtmoose:provider",
      "lgtmoose:first-stored",
      "lgtmoose:order",
      "lgtmoose:name",
    ]);
  });

  it("reads a first-stored tag only in its own shape, and only for the version it names (NIC-1231)", () => {
    const at = new Date("2026-01-01T00:00:00.000Z");
    const value = personFirstStoredTag("0123456789ab", at, "v-1");
    expect(value).toBe("0123456789ab/2026-01-01T00:00:00.000Z/v-1");
    expect(parsePersonFirstStored(value)).toEqual({
      fingerprint: "0123456789ab",
      at,
      versionId: "v-1",
    });
    for (const bad of [undefined, "", "0123456789ab/2026-01-01T00:00:00.000Z", "xyz/2026/v"]) {
      expect(parsePersonFirstStored(bad)).toBeUndefined();
    }
    const since = new Date("2026-06-01T00:00:00Z");
    const tags = [{ Key: PERSON_CREDENTIAL_TAGS.firstStored, Value: value }];
    expect(personTokenFirstStored(tags, "v-1", since)).toEqual(at);
    expect(personTokenFirstStored(tags, "v-2", since)).toEqual(since);
    expect(personTokenFirstStored(undefined, "v-1", since)).toEqual(since);
  });

  it("knows a Claude setup-token token from anything else", () => {
    expect(isClaudeOauthToken(" sk-ant-oat01-abcdefghijklmnop ")).toBe(true);
    for (const bad of ["sk-ant-api03-abcdefghijklmnop", "sk-ant-oat01-abc def ghi jkl", "", "x"]) {
      expect(isClaudeOauthToken(bad)).toBe(false);
    }
  });
});

describe("personal provider secrets", () => {
  it("names a person's credential per provider, and its cooldown", () => {
    expect(SECRET_NAMES.personProvider(7, "codex")).toBe("lgtmoose/person/7/codex");
    expect(personProviderCooldownKey(7, "codex")).toBe("person:7:codex");
    expect(() => SECRET_NAMES.personProvider(7, "../x")).toThrow();
  });

  it("keeps the first account's names, and numbers a person's others (NIC-2618)", () => {
    const { personProvider } = SECRET_NAMES;
    expect(personProvider(7, "codex", 1)).toBe("lgtmoose/person/7/codex");
    expect(personProvider(7, "codex", 5)).toBe("lgtmoose/person/7/codex/5");
    expect(personChainCooldownKey(7, "codex", 1)).toBe("person:7:codex");
    expect(personChainCooldownKey(7, "codex", 2)).toBe("person:7:codex:2");
    expect(personChainCooldownKey(7, LEGACY_PERSONAL_PROVIDER_ID)).toBe("person:7");
    expect(personChainCooldownKey(7, LEGACY_PERSONAL_PROVIDER_ID, 2)).toBe("person:7:2");
    for (const bad of [0, 6, 1.5, Number.NaN]) {
      expect(() => personProvider(7, "codex", bad)).toThrow();
      expect(() => personChainCooldownKey(7, "codex", bad)).toThrow();
    }
  });

  it("reads an account's place from its tag, and nothing else as one", () => {
    expect(personAccountOrder("3")).toBe(3);
    for (const bad of [undefined, "", "0", "-1", "1.5", "100", "two"]) {
      expect(personAccountOrder(bad)).toBeUndefined();
    }
  });

  it("names a verify environment's settings and secret variables under it, never as another environment (NIC-1910)", () => {
    expect(SECRET_NAMES.verifyVariable("Acme/Web", "qa", "DB_PASSWORD")).toBe(
      "lgtmoose/verify/acme/web/qa/DB_PASSWORD",
    );
    expect(verifyVariablePrefix("acme/web", "qa")).toBe("lgtmoose/verify/acme/web/qa/");
    expect(verifySettingParameter("Acme/Web", "qa", "API_URL")).toBe(
      "/lgtmoose/verify/acme/web/qa/API_URL",
    );
    expect(verifySettingPath("acme/web", "qa")).toBe("/lgtmoose/verify/acme/web/qa");
    expect(verifySettingRepoPath("acme/web")).toBe("/lgtmoose/verify/acme/web");
    // An environment's name has no `/`, so a variable's secret is never an environment's.
    expect(() => SECRET_NAMES.verifyEnvironment("acme/web", "qa/DB_PASSWORD")).toThrow();
    for (const name of ["../x", "a/b", "1A", ""]) {
      expect(() => SECRET_NAMES.verifyVariable("acme/web", "qa", name)).toThrow();
      expect(() => verifySettingParameter("acme/web", "qa", name)).toThrow();
    }
    expect(() => verifySettingPath("acme/web", "QA")).toThrow();
    expect(() => verifySettingRepoPath("acme/..")).toThrow();
  });
});
