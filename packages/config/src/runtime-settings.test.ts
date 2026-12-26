import { describe, expect, it } from "vitest";
import { budgetsSchema } from "./budgets.js";
import { deployConfigSchema } from "./deploy.js";
import {
  RUNTIME_SETTING_KEYS,
  applyRuntimeSettings,
  applyRuntimeSettingsTo,
  isRuntimeSettingKey,
  runtimeFileOf,
  runtimeSettingInfo,
  runtimeSettingKeys,
  runtimeSettingRefusal,
  settingAt,
  type RuntimeSettingKey,
} from "./runtime-settings.js";

/** The file's budgets as the control tasks get them: parsed, then JSON (`LGTMOOSE_BUDGETS`). */
const file = (budgets: unknown) => ({
  budgets: JSON.parse(JSON.stringify(budgetsSchema.parse(budgets))) as unknown,
});

describe("applyRuntimeSettings", () => {
  it("is the file's values with no overrides", () => {
    const applied = applyRuntimeSettings(file({ monthlyUsd: 100 }), {});
    expect(applied.success && applied.config.budgets.monthlyUsd).toBe(100);
  });

  it("puts overrides over the file's values, and keeps the rest", () => {
    const applied = applyRuntimeSettings(
      file({ monthlyUsd: 100, perPullRequest: { runsPerDay: 5 } }),
      { "budgets.monthlyUsd": 250, "budgets.prices.deep.input": 4 },
    );
    if (!applied.success) throw new Error(applied.message);
    expect(applied.config.budgets.monthlyUsd).toBe(250);
    expect(applied.config.budgets.perPullRequest.runsPerDay).toBe(5);
    expect(applied.config.budgets.prices.deep?.input).toBe(4);
  });

  it("works with no file values at all, and applies the schema's defaults", () => {
    const applied = applyRuntimeSettings(undefined, { "budgets.perPullRequest.runsPerDay": 3 });
    if (!applied.success) throw new Error(applied.message);
    expect(applied.config.budgets.perPullRequest.runsPerDay).toBe(3);
    expect(applied.config.budgets.verifyPerRepoMonthlyUsd).toBe(20);
  });

  it("refuses an invalid value with zod's message, naming the field", () => {
    const applied = applyRuntimeSettings(file({}), { "budgets.monthlyUsd": -1 });
    expect(applied.success).toBe(false);
    if (!applied.success) expect(applied.message).toMatch(/monthlyUsd/);
    expect(
      applyRuntimeSettings(file({}), { "budgets.perPullRequest.runsPerDay": 1.5 }).success,
    ).toBe(false);
    expect(applyRuntimeSettings(file({}), { "budgets.monthlyUsd": "250" }).success).toBe(false);
  });

  it("ignores an override for a key that isn't a runtime setting", () => {
    const applied = applyRuntimeSettings(file({}), { "budgets.unknown": 1, region: "x" });
    expect(applied.success).toBe(true);
  });
});

describe("runtime setting keys", () => {
  it("each names a field of the schema, with a description", () => {
    for (const key of RUNTIME_SETTING_KEYS) {
      expect(isRuntimeSettingKey(key)).toBe(true);
      expect(runtimeSettingInfo(key).description, key).toBeTruthy();
    }
    expect(isRuntimeSettingKey("region")).toBe(false);
  });

  it("gives the schema's default", () => {
    expect(runtimeSettingInfo("budgets.verifyPerRepoMonthlyUsd").default).toBe(20);
    expect(runtimeSettingInfo("budgets.monthlyUsd").default).toBeUndefined();
  });

  it("reads a value at a dotted key", () => {
    expect(
      settingAt({ budgets: { prices: { deep: { input: 4 } } } }, "budgets.prices.deep.input"),
    ).toBe(4);
    expect(settingAt({}, "budgets.monthlyUsd")).toBeUndefined();
  });
});

describe("settings that aren't budgets", () => {
  it("checks the deploy schema's cross-field rule: the lookback covers the interval", () => {
    const file = { reconcileIntervalMinutes: 120 };
    const short = applyRuntimeSettings(file, { reconcileLookbackHours: 1 });
    expect(short.success).toBe(false);
    if (!short.success) expect(short.message).toMatch(/reconcileIntervalMinutes/);
    expect(applyRuntimeSettings(file, { reconcileLookbackHours: 2 }).success).toBe(true);
    // The interval is infrastructure: never overridden.
    expect(isRuntimeSettingKey("reconcileIntervalMinutes")).toBe(false);
  });

  it("refuses a ticket setting with ticket coverage off, and applies it with coverage on", () => {
    expect(applyRuntimeSettings({}, { "tickets.maxPerPullRequest": 5 }).success).toBe(false);
    const on = applyRuntimeSettings(
      { tickets: { provider: "linear", teamKeys: ["ENG"] } },
      { "tickets.maxPerPullRequest": 5, "tickets.detailsOnPublicRepos": true },
    );
    if (!on.success) throw new Error(on.message);
    expect(on.config.tickets).toEqual({
      provider: "linear",
      maxPerPullRequest: 5,
      teamKeys: ["ENG"],
      detailsOnPublicRepos: true,
    });
  });

  it("checks booleans and ranges as the deploy file's are", () => {
    expect(applyRuntimeSettings({}, { shadow: "false" }).success).toBe(false);
    expect(applyRuntimeSettings({}, { reviewDebounceSeconds: 1801 }).success).toBe(false);
    expect(applyRuntimeSettings({}, { "feedback.acceptanceThreshold": 1.5 }).success).toBe(false);
    expect(applyRuntimeSettings({}, { "learnings.repeatThreshold": 1 }).success).toBe(false);
    const applied = applyRuntimeSettings({}, { shadow: false, "learnings.repeatThreshold": 3 });
    if (!applied.success) throw new Error(applied.message);
    expect(applied.config.shadow).toBe(false);
    expect(applied.config.learnings).toMatchObject({ repeatThreshold: 3, maxPendingPerAuthor: 5 });
  });

  it("gives a section's settings the file's other values in it", () => {
    const applied = applyRuntimeSettings(
      { feedback: { acceptanceThreshold: 0.3, minSamples: 5, maxCommentsPerRun: 10 } },
      { "feedback.minSamples": 8 },
    );
    if (!applied.success) throw new Error(applied.message);
    expect(applied.config.feedback).toEqual({
      acceptanceThreshold: 0.3,
      minSamples: 8,
      maxCommentsPerRun: 10,
    });
  });
});

describe("applyRuntimeSettingsTo", () => {
  it("applies only the overrides in the file's sections", () => {
    const applied = applyRuntimeSettingsTo(
      { shadow: true },
      { shadow: false, "tickets.maxPerPullRequest": 5, maxExplanations: -1 },
    );
    if (!applied.success) throw new Error(applied.message);
    expect(applied.config.shadow).toBe(false);
    expect(applied.config.maxExplanations).toBe(5);
  });
});

describe("runtimeFileOf", () => {
  it("is the deploy config's runtime sections but budgets, interval included", () => {
    const config = deployConfigSchema.parse({
      allowedOrgs: ["acme"],
      providers: [{ id: "claude", harness: "claude-code", auth: "api-key" }],
      shadow: false,
      reconcileIntervalMinutes: 60,
      budgets: { monthlyUsd: 100 },
    });
    const file = runtimeFileOf(config);
    expect(file).toMatchObject({ shadow: false, reconcileIntervalMinutes: 60, maxExplanations: 5 });
    expect(file).not.toHaveProperty("budgets");
    // The providers by id, with no credential: only their tuning is a setting, and their scope
    // is there for the access rule.
    expect(file.providers).toEqual({
      claude: { harness: "claude-code", auth: "api-key", credentials: "shared" },
    });
    expect(file).toMatchObject({ commandAliases: [], batchStaggerSeconds: 30 });
    expect(file).not.toHaveProperty("access");
    expect(file).not.toHaveProperty("tickets");
  });
});

/** A deploy file's providers as the runtime settings see them (`runtimeProvidersOf`). */
const withProviders = (providers: unknown[], rest: Record<string, unknown> = {}) =>
  runtimeFileOf(deployConfigSchema.parse({ allowedOrgs: ["acme"], providers, ...rest }));

describe("provider settings (NIC-1469)", () => {
  const file = withProviders([
    {
      id: "claude-api",
      harness: "claude-code",
      auth: "api-key",
      models: { deep: "claude-opus-5-5" },
      effort: { fast: "medium" },
    },
    { id: "codex", harness: "codex", auth: "api-key" },
    { id: "bedrock", harness: "claude-code", auth: "bedrock" },
  ]);

  it("are each provider's models, effort and thinking caps per tier, keyed by id", () => {
    const keys = runtimeSettingKeys(file);
    expect(keys).toContain("providers.claude-api.models.standard");
    expect(keys).toContain("providers.claude-api.effort.deep");
    expect(keys).toContain("providers.codex.thinkingTokens.fast");
    // A Bedrock provider's models are made into its IAM policy and model pins at deploy.
    expect(keys).not.toContain("providers.bedrock.models.standard");
    expect(keys).toContain("providers.bedrock.effort.standard");
    expect(keys.filter((key) => key.startsWith("providers."))).toHaveLength(9 + 9 + 6);
    expect(isRuntimeSettingKey("providers.claude-api.models.standard")).toBe(true);
    expect(isRuntimeSettingKey("providers.claude-api.harness")).toBe(false);
    expect(isRuntimeSettingKey("providers.claude-api.auth.standard")).toBe(false);
    expect(isRuntimeSettingKey("providers.claude-api.models.huge")).toBe(false);
  });

  it("put an override over the file's tuning, keeping the rest", () => {
    const applied = applyRuntimeSettings(file, {
      "providers.claude-api.models.standard": "claude-sonnet-5",
      "providers.claude-api.effort.deep": "max",
      "providers.codex.thinkingTokens.fast": 2048,
    });
    if (!applied.success) throw new Error(applied.message);
    expect(applied.config.providers["claude-api"]).toEqual({
      harness: "claude-code",
      auth: "api-key",
      credentials: "shared",
      models: { deep: "claude-opus-5-5", standard: "claude-sonnet-5" },
      effort: { fast: "medium", deep: "max" },
    });
    expect(applied.config.providers.codex?.thinkingTokens).toEqual({ fast: 2048 });
  });

  it("are checked as the deploy file's are", () => {
    for (const [key, value] of [
      ["providers.claude-api.effort.deep", "extreme"],
      ["providers.claude-api.thinkingTokens.standard", 512],
      ["providers.claude-api.models.fast", "two words"],
      ["providers.claude-api.models.fast", 4],
    ] as const) {
      expect(applyRuntimeSettings(file, { [key]: value }).success, key).toBe(false);
    }
  });

  it("are refused for a provider the deploy file doesn't have, and models on Bedrock", () => {
    expect(runtimeSettingRefusal(file, "providers.claude-api.models.deep")).toBeUndefined();
    expect(runtimeSettingRefusal(file, "budgets.monthlyUsd")).toBeUndefined();
    expect(runtimeSettingRefusal(file, "providers.gone.models.deep")).toMatch(
      /no provider "gone".*claude-api, codex, bedrock/,
    );
    expect(runtimeSettingRefusal(file, "providers.bedrock.models.deep")).toMatch(/at deploy/);
    expect(runtimeSettingRefusal(file, "region")).toMatch(/no runtime setting/);
  });

  it("ignore a stored override for a provider the deploy file no longer has", () => {
    const applied = applyRuntimeSettings(file, {
      "providers.gone.models.deep": "opus",
      "providers.bedrock.models.deep": "opus",
    });
    if (!applied.success) throw new Error(applied.message);
    expect(applied.config.providers).not.toHaveProperty("gone");
    expect(applied.config.providers.bedrock?.models).toBeUndefined();
  });

  it("give the harness's default and a description", () => {
    expect(runtimeSettingInfo("providers.claude-api.models.fast", file)).toMatchObject({
      default: "haiku",
      description: expect.stringMatching(/fast tier/),
    });
    expect(runtimeSettingInfo("providers.codex.models.fast", file).default).toBeUndefined();
    expect(runtimeSettingInfo("providers.codex.models.deep", file).description).toMatch(
      /standard tier's model if set/,
    );
    expect(runtimeSettingInfo("providers.claude-api.effort.deep", file).default).toBe("xhigh");
    expect(runtimeSettingInfo("providers.codex.effort.deep", file).default).toBeUndefined();
    expect(
      runtimeSettingInfo("providers.claude-api.thinkingTokens.deep", file).description,
    ).toMatch(/thinking tokens/);
  });

  it("cover the deprecated personalCredentials token as claude-personal", () => {
    const legacy = withProviders([{ id: "claude", harness: "claude-code", auth: "api-key" }], {
      personalCredentials: { claude: true, models: { standard: "opus" } },
    });
    expect(legacy.providers).toMatchObject({
      "claude-personal": {
        harness: "claude-code",
        auth: "oauth-token",
        models: { standard: "opus" },
      },
    });
    expect(runtimeSettingKeys(legacy)).toContain("providers.claude-personal.models.standard");
  });

  it("apply only to a task that reads providers", () => {
    const applied = applyRuntimeSettingsTo(
      { shadow: true },
      { "providers.claude-api.models.standard": "opus" },
    );
    if (!applied.success) throw new Error(applied.message);
    expect(applied.config.providers).toEqual({});
  });
});

describe("access, command aliases and the batch stagger (NIC-1470)", () => {
  const providers = (...scopes: ("shared" | "personal")[]) =>
    Object.fromEntries(
      scopes.map((credentials, i) => [
        `p${i}`,
        {
          harness: "claude-code",
          auth: credentials === "personal" ? "oauth-token" : "api-key",
          credentials,
        },
      ]),
    );

  it("are runtime settings with the deploy schema's descriptions and defaults", () => {
    for (const key of [
      "access.whenMissing",
      "access.whenLimited",
      "access.bots",
      "commandAliases",
      "batchStaggerSeconds",
    ]) {
      expect(isRuntimeSettingKey(key), key).toBe(true);
      expect(runtimeSettingKeys({}), key).toContain(key);
      expect(runtimeSettingRefusal({}, key), key).toBeUndefined();
      expect(runtimeSettingInfo(key as RuntimeSettingKey).description, key).toBeTruthy();
    }
    expect(runtimeSettingInfo("access.whenMissing").default).toBe("block");
    expect(runtimeSettingInfo("access.whenLimited").default).toBe("next-personal");
    expect(runtimeSettingInfo("access.bots").default).toBe("skip");
    expect(runtimeSettingInfo("commandAliases").default).toEqual([]);
    expect(runtimeSettingInfo("batchStaggerSeconds").default).toBe(30);
    // The whole block, and roles, aren't settings: only each choice is.
    expect(isRuntimeSettingKey("access")).toBe(false);
    expect(isRuntimeSettingKey("roles.reviewer")).toBe(false);
  });

  it("fill the rest of access from the file, or the schema's defaults", () => {
    const fromFile = applyRuntimeSettings(
      { access: { whenMissing: "notify", whenLimited: "wait", bots: "shared" } },
      { "access.bots": "skip" },
    );
    if (!fromFile.success) throw new Error(fromFile.message);
    expect(fromFile.config.access).toEqual({
      whenMissing: "notify",
      whenLimited: "wait",
      bots: "skip",
    });
    const noBlock = applyRuntimeSettings({}, { "access.whenMissing": "notify" });
    if (!noBlock.success) throw new Error(noBlock.message);
    expect(noBlock.config.access).toEqual({
      whenMissing: "notify",
      whenLimited: "next-personal",
      bots: "skip",
    });
  });

  it("refuse a value the deploy schema refuses, applying none of it", () => {
    for (const overrides of [
      { "access.whenMissing": "allow" },
      { "access.whenLimited": "" },
      { "access.bots": true },
      { "access.whenMissing": "notify", "access.bots": "everyone" },
      { commandAliases: "lgtmoose" },
      { commandAliases: ["@lgtmoose"] },
      { commandAliases: ["a", "b", "c", "d", "e", "f"] },
      { batchStaggerSeconds: -1 },
      { batchStaggerSeconds: 121 },
      { batchStaggerSeconds: 1.5 },
    ]) {
      expect(applyRuntimeSettings({}, overrides).success, JSON.stringify(overrides)).toBe(false);
    }
  });

  it("refuse an access value that reviews on the shared providers when there are none", () => {
    const personalOnly = { providers: providers("personal") };
    for (const [key, value] of [
      ["access.whenMissing", "notify"],
      ["access.whenLimited", "shared"],
      ["access.bots", "shared"],
    ] as const) {
      const applied = applyRuntimeSettings(personalOnly, { [key]: value });
      expect(applied.success, key).toBe(false);
      if (!applied.success) expect(applied.message).toMatch(/credentials: "shared"/);
      // With a shared provider, it's allowed.
      expect(
        applyRuntimeSettings({ providers: providers("personal", "shared") }, { [key]: value })
          .success,
        key,
      ).toBe(true);
    }
    expect(applyRuntimeSettings(personalOnly, { "access.whenLimited": "wait" }).success).toBe(true);
  });

  it("check the access rule as the deploy file does, legacy personal token included", () => {
    const legacy = deployConfigSchema.parse({
      allowedOrgs: ["acme"],
      providers: [{ id: "claude", harness: "claude-code", auth: "api-key" }],
      personalCredentials: { claude: true },
    });
    expect(applyRuntimeSettings(runtimeFileOf(legacy), { "access.bots": "shared" }).success).toBe(
      true,
    );
  });

  it("refuses access overrides, provider auth mutations, and plan/personal providers in Cloud mode (NIC-1551)", async () => {
    const { chainConfigEnv, readChainConfig } = await import("./personal-env.js");
    const { cloudRuntimeRefusal } = await import("./runtime-settings.js");
    const safeFile = {
      shadow: true,
      providers: {
        claude: { harness: "claude-code", auth: "api-key", credentials: "shared" },
      },
    };
    expect(
      (() => {
        const res = applyRuntimeSettings({ providers: safeFile.providers }, {}, { cloud: true });
        return res.success && res.config.shadow;
      })(),
    ).toBe(false);
    expect(
      (() => {
        const res = applyRuntimeSettings({}, {}, { cloud: false });
        return res.success && res.config.shadow;
      })(),
    ).toBe(true);
    expect(runtimeSettingInfo("shadow", safeFile, { cloud: true }).default).toBe(false);
    expect(runtimeSettingInfo("shadow", safeFile, { cloud: false }).default).toBe(true);
    expect(
      applyRuntimeSettingsTo(safeFile, { "access.whenMissing": "notify" }, { cloud: true }),
    ).toEqual({
      success: false,
      message: expect.stringContaining("access.whenMissing"),
    });
    expect(
      applyRuntimeSettings(safeFile, { "providers.claude.auth": "oauth-token" }, { cloud: true }),
    ).toEqual({
      success: false,
      message: expect.stringContaining("providers.claude.auth"),
    });
    expect(
      applyRuntimeSettings(
        { providers: { claude: { harness: "claude-code", auth: "oauth-token" } } },
        {},
        { cloud: true },
      ).success,
    ).toBe(false);
    expect(
      cloudRuntimeRefusal({
        providers: { grok: { harness: "grok-build", auth: "api-key", credentials: "shared" } },
      }),
    ).toContain("disallowed in Cloud mode");
    expect(runtimeSettingKeys(safeFile, { cloud: true })).not.toContain("access.whenMissing");
    expect(runtimeSettingRefusal(safeFile, "access.bots", { cloud: true })).toContain("Cloud mode");

    // The dispatcher has one push wait for every organization (NIC-2493).
    const key = "reviewDebounceSeconds";
    expect(runtimeSettingKeys(safeFile, { cloud: true })).not.toContain(key);
    expect(runtimeSettingRefusal(safeFile, key, { cloud: true })).toContain("push wait");
    expect(
      applyRuntimeSettings({ ...safeFile, [key]: 90 }, { [key]: "bad" }, { cloud: true }),
    ).toMatchObject({ success: true, config: { [key]: 90 } });
    expect(runtimeSettingKeys(safeFile)).toContain(key);
    expect(runtimeSettingRefusal(safeFile, key)).toBeUndefined();

    const withPersonal = deployConfigSchema.parse({
      allowedOrgs: ["acme"],
      providers: [
        { id: "claude", harness: "claude-code", auth: "api-key" },
        { id: "mine", harness: "codex", credentials: "personal", auth: "chatgpt-login" },
      ],
    });
    const encoded = chainConfigEnv(withPersonal);
    expect(readChainConfig(encoded, { cloud: false })).toBeDefined();
    expect(() => readChainConfig(encoded, { cloud: true })).toThrow(/Cloud mode/);
  });
});
