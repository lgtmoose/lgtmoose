import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { putEnvironment, secretsDirVerifyEnvStore } from "./env-store.js";
import { secretsDirVerifySecretStore, settingsDirVerifySettingStore } from "./variable-store.js";
import {
  checkVerifyVariable,
  listVerifyEnvironments,
  putVerifyEnvironment,
  putVerifyVariable,
  type VerifyVariableStores,
} from "./verify-variables.js";

const SECRET = "hunter2-db-password";

describe("checkVerifyVariable", () => {
  it("refuses a bad name, a sign-in setting, an empty or long setting, and a long secret", () => {
    expect(checkVerifyVariable("setting", "API_URL", "https://qa.example.com")).toBeUndefined();
    expect(checkVerifyVariable("secret", "VERIFY_LOGIN_EMAIL", "a@b")).toBeUndefined();
    expect(checkVerifyVariable("secret", "A", "")).toBe("A secret can't be empty.");
    expect(checkVerifyVariable("setting", "A", "x {{ y")).toBeUndefined();
    expect(checkVerifyVariable("setting", "A", "x }} {{ y")).toBeUndefined();
    for (const nested of ["{{ssm:/other}}", "a {{\n b }} c"]) {
      const refusal = checkVerifyVariable("setting", "A", nested);
      expect(refusal).toBe("A setting can't hold `{{` followed by `}}`.");
      expect(refusal).not.toContain("ssm:/other");
    }
    expect(checkVerifyVariable("secret", "A", "{{x}}")).toBeUndefined();
    expect(checkVerifyVariable("secret", "1A", "x")).toMatch(/letters, digits/);
    expect(checkVerifyVariable("setting", "VERIFY_LOGIN_EMAIL", "a@b")).toMatch(
      /store it as a secret/,
    );
    expect(checkVerifyVariable("setting", "A", "")).toBe("A setting can't be empty.");
    expect(checkVerifyVariable("setting", "A", "x".repeat(4097))).toMatch(/at most 4 KB/);
    expect(checkVerifyVariable("secret", "A", "x".repeat(32 * 1024 + 1))).toMatch(/32 KB/);
    expect(checkVerifyVariable("setting", "A", SECRET.repeat(500))).not.toContain(SECRET);
  });
});

describe("putVerifyVariable and listVerifyEnvironments", () => {
  let dir: string;
  let stores: VerifyVariableStores;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "verify-variables-"));
    const secrets = join(dir, "secrets", "verify");
    stores = {
      environments: secretsDirVerifyEnvStore(secrets),
      settings: settingsDirVerifySettingStore(join(dir, "settings", "verify")),
      secrets: secretsDirVerifySecretStore(secrets),
    };
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("stores one variable at a time, replacing it in its own place", async () => {
    expect(await putVerifyVariable(stores, "setting", "acme/web", "qa", "API_URL", "u1")).toEqual({
      outcome: "created",
    });
    expect(await putVerifyVariable(stores, "setting", "acme/web", "qa", "API_URL", "u2")).toEqual({
      outcome: "updated",
    });
    expect(await putVerifyVariable(stores, "secret", "acme/web", "qa", "TOKEN", SECRET)).toEqual({
      outcome: "created",
    });
    expect(await stores.settings.list("acme/web", "qa")).toEqual([
      expect.objectContaining({ name: "API_URL", value: "u2" }),
    ]);
  });

  it("refuses a name already stored in another place, never naming it or its value", async () => {
    await stores.environments[putEnvironment]("acme/web", "qa", { LEGACY: SECRET });
    await putVerifyVariable(stores, "setting", "acme/web", "qa", "API_URL", "u");
    await putVerifyVariable(stores, "secret", "acme/web", "qa", "TOKEN", SECRET);
    const refusals = [
      await putVerifyVariable(stores, "setting", "acme/web", "qa", "LEGACY", "x"),
      await putVerifyVariable(stores, "secret", "acme/web", "qa", "LEGACY", "x"),
      await putVerifyVariable(stores, "secret", "acme/web", "qa", "API_URL", "x"),
      await putVerifyVariable(stores, "setting", "acme/web", "qa", "TOKEN", "x"),
    ];
    expect(refusals).toEqual([
      { refused: expect.stringMatching(/already in the environment's own secret/) },
      { refused: expect.stringMatching(/already in the environment's own secret/) },
      { refused: expect.stringMatching(/already a setting/) },
      { refused: expect.stringMatching(/already a secret/) },
    ]);
    for (const refusal of refusals) {
      expect(JSON.stringify(refusal)).not.toMatch(/LEGACY|API_URL|TOKEN|hunter2/);
    }
    // Another environment's names don't count.
    expect(await putVerifyVariable(stores, "secret", "acme/web", "prod", "API_URL", "x")).toEqual({
      outcome: "created",
    });
  });

  it("refuses a sign-in name as a setting before reading anything", async () => {
    expect(
      await putVerifyVariable(stores, "setting", "acme/web", "qa", "VERIFY_LOGIN_EMAIL", "a@b"),
    ).toEqual({ refused: expect.stringMatching(/store it as a secret/) });
    expect(await stores.settings.list("acme/web")).toEqual([]);
  });

  it("keeps an environment within the variables limit, counting every place", async () => {
    const legacy = Object.fromEntries(Array.from({ length: 98 }, (_, i) => [`L${i}`, "x"]));
    await stores.environments[putEnvironment]("acme/web", "qa", legacy);
    await putVerifyVariable(stores, "setting", "acme/web", "qa", "S", "x");
    expect(await putVerifyVariable(stores, "secret", "acme/web", "qa", "T", "x")).toEqual({
      outcome: "created",
    });
    expect(await putVerifyVariable(stores, "secret", "acme/web", "qa", "U", "x")).toEqual({
      refused:
        "An environment holds at most 100 variables, counting its own secret's, its settings and its secret variables.",
    });
    // Replacing one is still allowed at the limit.
    expect(await putVerifyVariable(stores, "setting", "acme/web", "qa", "S", "y")).toEqual({
      outcome: "updated",
    });
  });

  it("saves a whole environment only when no name is a setting or secret variable", async () => {
    await putVerifyVariable(stores, "setting", "acme/web", "qa", "API_URL", "u");
    await putVerifyVariable(stores, "setting", "acme/web", "qa", "ABC", "u");
    await putVerifyVariable(stores, "secret", "acme/web", "qa", "TOKEN", SECRET);
    const refusals = [
      await putVerifyEnvironment(stores, "acme/web", "qa", { A: "1", API_URL: SECRET }),
      await putVerifyEnvironment(stores, "acme/web", "qa", { TOKEN: SECRET }),
      await putVerifyEnvironment(stores, "acme/web", "qa", { API_URL: "1", ABC: "2", TOKEN: "3" }),
    ];
    expect(refusals).toEqual([
      { refused: "API_URL is already a setting in this environment: remove it there first." },
      { refused: "TOKEN is already a secret in this environment: remove it there first." },
      // The settings' names first, sorted.
      {
        refused:
          "ABC and API_URL are already settings in this environment: remove them there first.",
      },
    ]);
    for (const refusal of refusals) expect(JSON.stringify(refusal)).not.toMatch(/hunter2/);
    expect(await stores.environments.list("acme/web")).toEqual([]);
    // checkVerifyVariables first, before reading anything.
    expect(await putVerifyEnvironment(stores, "acme/web", "qa", {})).toEqual({
      refused: "No variables given.",
    });
    // Another environment's names don't count.
    expect(await putVerifyEnvironment(stores, "acme/web", "prod", { TOKEN: SECRET })).toEqual({
      outcome: "created",
    });
    expect(await putVerifyEnvironment(stores, "acme/web", "qa", { A: "1" })).toEqual({
      outcome: "created",
    });
    expect(await putVerifyEnvironment(stores, "acme/web", "qa", { B: "2" })).toEqual({
      outcome: "updated",
    });
  });

  it("names at most five clashing names in a whole environment's refusal", async () => {
    for (const name of ["F", "E", "D", "C", "B", "A", "G"])
      await putVerifyVariable(stores, "secret", "acme/web", "qa", name, SECRET);
    const variables = Object.fromEntries(["A", "B", "C", "D", "E", "F", "G"].map((n) => [n, "x"]));
    expect(await putVerifyEnvironment(stores, "acme/web", "qa", variables)).toEqual({
      refused:
        "A, B, C, D, E and 2 more are already secrets in this environment: remove them there first.",
    });
  });

  it("keeps a whole environment within the variables limit with its settings and secrets", async () => {
    await putVerifyVariable(stores, "setting", "acme/web", "qa", "S", "x");
    await putVerifyVariable(stores, "secret", "acme/web", "qa", "T", "x");
    const names = (n: number) =>
      Object.fromEntries(Array.from({ length: n }, (_, i) => [`V${i}`, "x"]));
    expect(await putVerifyEnvironment(stores, "acme/web", "qa", names(99))).toEqual({
      refused:
        "An environment holds at most 100 variables, counting its own secret's, its settings and its secret variables.",
    });
    expect(await putVerifyEnvironment(stores, "acme/web", "qa", names(98))).toEqual({
      outcome: "created",
    });
    // Its own secret's old names are replaced, so they don't count.
    expect(await putVerifyEnvironment(stores, "acme/web", "qa", names(98))).toEqual({
      outcome: "updated",
    });
  });

  it("stores nothing when settings or secret variables can't be listed", async () => {
    const failing: VerifyVariableStores = {
      ...stores,
      secrets: {
        ...stores.secrets,
        list: async () => {
          throw new Error("not allowed");
        },
      },
    };
    await expect(putVerifyEnvironment(failing, "acme/web", "qa", { A: "1" })).rejects.toThrow(
      "not allowed",
    );
    expect(await stores.environments.list("acme/web")).toEqual([]);
  });

  it("lists environments with their own secret and those that exist only as settings or secrets", async () => {
    await stores.environments[putEnvironment]("acme/web", "qa", { A: "1" });
    await putVerifyVariable(stores, "setting", "acme/web", "qa", "B", "2");
    await putVerifyVariable(stores, "setting", "acme/web", "dev", "URL", "u");
    await putVerifyVariable(stores, "secret", "acme/web", "staging", "TOKEN", SECRET);
    const listed = await listVerifyEnvironments(stores, "acme/web");
    expect(
      listed.map(({ environment, legacy, settings, secrets }) => ({
        environment,
        legacy: legacy?.keys,
        settings,
        secrets,
      })),
    ).toEqual([
      { environment: "dev", legacy: undefined, settings: ["URL"], secrets: [] },
      { environment: "qa", legacy: ["A"], settings: ["B"], secrets: [] },
      { environment: "staging", legacy: undefined, settings: [], secrets: ["TOKEN"] },
    ]);
    expect(JSON.stringify(listed)).not.toContain(SECRET);
  });
});
