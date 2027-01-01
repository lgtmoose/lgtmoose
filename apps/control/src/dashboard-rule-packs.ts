import { MANDATORY_RULE_PACKS, normalizeSelectedRulePacks } from "@lgtmoose/roles";
import { z } from "zod";
import { json, type DashboardResponse } from "./dashboard-http.js";
import { INTERNAL_SETTING_PREFIX, type SettingsStore } from "./dashboard-settings.js";

/** An organization's default rule packs, which both Settings and the Welcome page save. */

export const SETTING_RULEPACKS = `${INTERNAL_SETTING_PREFIX}rulepacks`;

export const rulePacksSchema = z
  .object({
    rulepacks: z.array(z.string().trim().min(1).max(64)).min(1).max(20),
    /** The list the page loaded: nothing is saved when another one is stored by now. */
    was: z.array(z.string().trim().min(1).max(64)).max(20).optional(),
  })
  .strict();

/** The stored rule packs; only the mandatory ones, not `configured`, when nothing valid is. */
export function readStoredRulePacks(rows: readonly { key: string; value: unknown }[]): {
  configured: boolean;
  rulepacks: string[];
} {
  return rulePacksOf(rows.find((item) => item.key === SETTING_RULEPACKS)?.value);
}

function rulePacksOf(value: unknown): { configured: boolean; rulepacks: string[] } {
  const none = { configured: false, rulepacks: [...MANDATORY_RULE_PACKS] };
  if (!Array.isArray(value)) return none;
  const ids = value.filter((entry): entry is string => typeof entry === "string");
  const normalized = normalizeSelectedRulePacks(ids);
  return normalized.ok ? { configured: true, rulepacks: normalized.rulepacks } : none;
}

function sameIds(a: readonly string[], b: readonly string[]): boolean {
  const [one, other] = [new Set(a), new Set(b)];
  return one.size === other.size && [...one].every((id) => other.has(id));
}

/** Saves the packs, and returns them as stored, or the answer that says why it didn't. */
export async function changeRulePacks(
  settings: SettingsStore,
  login: string,
  { rulepacks, was }: z.infer<typeof rulePacksSchema>,
): Promise<{ saved: string[] } | { refused: DashboardResponse }> {
  const normalized = normalizeSelectedRulePacks(rulepacks);
  if (!normalized.ok) {
    const error = `Unknown rule pack(s): ${normalized.unknown.join(", ")}`;
    return { refused: json(400, { error }) };
  }
  const conflict: { rulepacks?: string[] } = {};
  const changed = await settings.change(
    SETTING_RULEPACKS,
    normalized.rulepacks,
    { login, source: "session" },
    (_overrides, _stored, before) => {
      const stored = rulePacksOf(before).rulepacks;
      if (was === undefined || sameIds(was, stored)) return undefined;
      conflict.rulepacks = stored;
      return "The rule packs were changed since this page loaded.";
    },
  );
  if (!("refused" in changed)) return { saved: normalized.rulepacks };
  const error = changed.refused;
  return {
    refused:
      conflict.rulepacks === undefined ? json(400, { error }) : json(409, { error, ...conflict }),
  };
}
