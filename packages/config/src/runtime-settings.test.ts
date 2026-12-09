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
  settingAt,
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
    expect(file).not.toHaveProperty("providers");
    expect(file).not.toHaveProperty("tickets");
  });
});
