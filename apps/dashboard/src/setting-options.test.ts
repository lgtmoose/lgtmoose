import {
  EFFORT_LEVELS,
  MODEL_ALIAS_FAMILIES,
  PROVIDER_SETTING_FIELDS,
  RUNTIME_SETTING_KEYS,
  TIERS,
} from "@lgtmoose/config";
import { describe, expect, it } from "vitest";
import {
  MODEL_ALIASES,
  controlOf,
  numberProblem,
  priceOf,
  rangeText,
  schemaOf,
  sectionOf,
  settingLabel,
} from "./setting-options.js";
import type { Setting } from "./types.js";

const setting = (key: string, overrides: Partial<Setting> = {}): Setting => ({
  key,
  value: null,
  source: "file",
  default: null,
  description: "",
  ...overrides,
});

const PROVIDER_KEYS = PROVIDER_SETTING_FIELDS.flatMap((field) =>
  TIERS.map((tier) => `providers.claude.${field}.${tier}`),
);

describe("the settings' options", () => {
  it("knows every runtime setting from the deploy config's schema", () => {
    for (const key of [...RUNTIME_SETTING_KEYS, ...PROVIDER_KEYS]) {
      expect(schemaOf(key), key).toBeDefined();
      expect(sectionOf(key), key).not.toBe("other");
      // A price is a cell of the price table, named by its row and column.
      if (priceOf(key) === undefined) expect(settingLabel(key), key).not.toBe(key);
    }
  });

  it("lists Claude Code's model aliases as @lgtmoose/config has them", () => {
    expect([...MODEL_ALIASES].sort()).toEqual(
      [...Object.keys(MODEL_ALIAS_FAMILIES), "default"].sort(),
    );
  });

  it("gives each type its control", () => {
    expect(controlOf(setting("shadow"))).toEqual({ kind: "switch" });
    expect(controlOf(setting("access.whenLimited"))).toEqual({
      kind: "select",
      options: ["next-personal", "wait", "shared"],
    });
    expect(controlOf(setting("providers.claude.effort.fast"))).toEqual({
      kind: "select",
      options: [...EFFORT_LEVELS],
    });
    expect(controlOf(setting("commandAliases"))).toEqual({ kind: "tags", max: 5 });
    expect(controlOf(setting("batchStaggerSeconds"))).toEqual({
      kind: "number",
      integer: true,
      min: 0,
      max: 120,
      unit: { suffix: "seconds" },
    });
    expect(controlOf(setting("budgets.prices.deep.cacheRead"))).toEqual({
      kind: "number",
      integer: false,
      min: 0,
      max: 10_000,
      unit: { prefix: "$", suffix: "/ M tokens" },
    });
    // A Claude harness's model defaults to an alias; Codex and Grok Build have none.
    const claude = setting("providers.claude.models.fast", { default: "haiku" });
    expect(controlOf(claude)).toEqual({ kind: "model", aliases: MODEL_ALIASES });
    expect(controlOf(setting("providers.codex.models.fast"))).toEqual({
      kind: "model",
      aliases: [],
    });
  });

  it("falls back to the value's type for a key the schema doesn't have", () => {
    expect(controlOf(setting("future.flag", { value: true })).kind).toBe("switch");
    expect(controlOf(setting("future.list", { value: [] })).kind).toBe("tags");
    expect(controlOf(setting("future.name", { value: "x" })).kind).toBe("text");
    expect(controlOf(setting("future.count", { value: 3 }))).toEqual({
      kind: "number",
      integer: false,
    });
    expect(sectionOf("future.flag")).toBe("other");
    expect(settingLabel("future.flag")).toBe("future.flag");
  });

  it("checks a number against its range, and says the range", () => {
    const stagger = controlOf(setting("batchStaggerSeconds"));
    if (stagger.kind !== "number") throw new Error("not a number");
    expect(rangeText(stagger)).toBe("0 to 120 seconds");
    expect(numberProblem("30", stagger)).toBeUndefined();
    expect(numberProblem("", stagger)).toBe("Enter a number.");
    expect(numberProblem("abc", stagger)).toBe("Enter a number.");
    expect(numberProblem("2.5", stagger)).toBe("Enter a whole number.");
    expect(numberProblem("121", stagger)).toBe("Enter a number from 0 to 120.");
    expect(numberProblem("-1", stagger)).toBe("Enter a number from 0 to 120.");
  });
});
