import { describe, expect, it } from "vitest";
import { budgetsSchema } from "./budgets.js";
import {
  RUNTIME_SETTING_KEYS,
  applyRuntimeSettings,
  isRuntimeSettingKey,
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
