import { z } from "zod";
import { budgetsSchema } from "./budgets.js";

/**
 * Runtime settings (NIC-1408): deploy config values an owner can change without a redeploy. The
 * deploy file stays the default; the database holds overrides, one per key, and the control tasks
 * and the dashboard API read them when their work starts. The effective config is the file's
 * values with the overrides on top, parsed by the same zod schema, so defaults and range checks
 * still apply. Infrastructure settings (anything CDK needs at synth time) are never here.
 */

/**
 * The keys an override may set: dotted paths into the deploy config. Explicit, so adding a
 * runtime setting is a deliberate one-line change here (and the schema below, for a new section).
 */
export const RUNTIME_SETTING_KEYS = [
  "budgets.perPullRequest.runsPerDay",
  "budgets.perPullRequest.costPerDayUsd",
  "budgets.perRepoMonthlyUsd",
  "budgets.monthlyUsd",
  "budgets.verifyPerRepoMonthlyUsd",
  "budgets.prices.fast.input",
  "budgets.prices.fast.output",
  "budgets.prices.fast.cacheRead",
  "budgets.prices.fast.cacheWrite",
  "budgets.prices.standard.input",
  "budgets.prices.standard.output",
  "budgets.prices.standard.cacheRead",
  "budgets.prices.standard.cacheWrite",
  "budgets.prices.deep.input",
  "budgets.prices.deep.output",
  "budgets.prices.deep.cacheRead",
  "budgets.prices.deep.cacheWrite",
] as const;

export type RuntimeSettingKey = (typeof RUNTIME_SETTING_KEYS)[number];

/** The deploy config's sections that hold runtime settings, with the deploy config's schemas. */
export const runtimeConfigSchema = z.object({ budgets: budgetsSchema });

export type RuntimeConfig = z.output<typeof runtimeConfigSchema>;

export function isRuntimeSettingKey(key: string): key is RuntimeSettingKey {
  return (RUNTIME_SETTING_KEYS as readonly string[]).includes(key);
}

type Json = Record<string, unknown>;

function asObject(value: unknown): Json | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Json)
    : undefined;
}

/** The value at a dotted key, or undefined. */
export function settingAt(config: unknown, key: string): unknown {
  let current: unknown = config;
  for (const part of key.split(".")) current = asObject(current)?.[part];
  return current;
}

/** A copy of `config` with `value` at the dotted key, making the objects on the way. */
function withSetting(config: Json, key: string, value: unknown): Json {
  const [head, ...rest] = key.split(".");
  if (head === undefined) return config;
  if (rest.length === 0) return { ...config, [head]: value };
  return { ...config, [head]: withSetting(asObject(config[head]) ?? {}, rest.join("."), value) };
}

/**
 * The effective runtime config: `file` (the deploy file's values, as the control tasks get them)
 * with each override on top, parsed by `runtimeConfigSchema`. An override for a key that isn't
 * in `RUNTIME_SETTING_KEYS` (one a later release dropped) is ignored. Invalid: zod's message.
 */
export function applyRuntimeSettings(
  file: unknown,
  overrides: Readonly<Record<string, unknown>>,
): { success: true; config: RuntimeConfig } | { success: false; message: string } {
  let merged = asObject(file) ?? {};
  for (const [key, value] of Object.entries(overrides)) {
    if (isRuntimeSettingKey(key)) merged = withSetting(merged, key, value);
  }
  const parsed = runtimeConfigSchema.safeParse(merged);
  if (!parsed.success) return { success: false, message: z.prettifyError(parsed.error) };
  return { success: true, config: parsed.data };
}

/** A runtime setting's description and default, from the schema's `.describe()` and default. */
export function runtimeSettingInfo(key: RuntimeSettingKey): {
  description?: string;
  default?: unknown;
} {
  let node: Json | undefined = asObject(
    z.toJSONSchema(runtimeConfigSchema, { io: "input", unrepresentable: "any" }),
  );
  for (const part of key.split(".")) node = asObject(asObject(node?.properties)?.[part]);
  return {
    ...(typeof node?.description === "string" ? { description: node.description } : {}),
    ...(node?.default === undefined ? {} : { default: node.default }),
  };
}
