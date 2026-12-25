import { tierPrices, type Budgets } from "./budgets.js";
import { TIERS, modelFor, type Tier } from "./deploy.js";
import { MODEL_ALIAS_FAMILIES, MODEL_MODIFIER } from "./models.js";
import { payerOf } from "./payer.js";
import type { RuntimeProvider } from "./runtime-settings.js";

/**
 * The Claude model family each tier's default price (`DEFAULT_TIER_PRICES`) is the list price of.
 */
export const TIER_PRICE_FAMILIES: Readonly<Record<Tier, string>> = {
  fast: "haiku",
  standard: "sonnet",
  deep: "opus",
};

/** A billed provider's tier that runs a model its tier's default price isn't for (NIC-1501). */
export interface TierPriceWarning {
  providerId: string;
  tier: Tier;
  model: string;
  /** What to tell the owner: the tier, the model, the price used, and what to set. */
  message: string;
}

/**
 * Whether `model` is of `family`: a Claude Code alias that follows it (`best` follows opus), or
 * a model name or ID with the family's name in it, such as `us.anthropic.claude-opus-5-5-v1:0`.
 */
export function modelIsFamily(model: string, family: string): boolean {
  const name = model.replace(MODEL_MODIFIER, "").toLowerCase();
  if (Object.hasOwn(MODEL_ALIAS_FAMILIES, name)) {
    return MODEL_ALIAS_FAMILIES[name]?.includes(family) ?? false;
  }
  return name.includes(family);
}

/**
 * The model a tier runs, as the task definitions work it out: its own, else the harness
 * default, else for deep the standard tier's. Undefined: the CLI's own.
 */
function tierModel(provider: RuntimeProvider, tier: Tier): string | undefined {
  return modelFor(provider, tier) ?? (tier === "deep" ? modelFor(provider, "standard") : undefined);
}

/**
 * Each shared provider's tier that is billed per token (`payerOf`: not a person's plan), runs a
 * model of another family than its tier's default price is for (`TIER_PRICE_FAMILIES`), and has
 * no `budgets.prices.<tier>` set. The spend caps price that tier's batches at the wrong price.
 * Skipped: personal providers (each person's credential decides who pays), and a tier whose
 * model is the CLI's own or Claude Code's `default`, which the config doesn't name. In Cloud mode
 * an organization can't set prices, so the message doesn't ask it to.
 */
export function tierPriceWarnings(
  config: {
    budgets: Pick<Budgets, "prices">;
    providers: Readonly<Record<string, RuntimeProvider>>;
  },
  options: { cloud?: boolean } = {},
): TierPriceWarning[] {
  const prices = tierPrices(config.budgets);
  const priced = (tier: Tier) =>
    Object.values(config.budgets.prices[tier] ?? {}).some((value) => value !== undefined);
  return Object.entries(config.providers).flatMap(([providerId, provider]) => {
    if (provider.credentials === "personal" || payerOf(provider).key === "plan") return [];
    return TIERS.flatMap((tier): TierPriceWarning[] => {
      const model = tierModel(provider, tier);
      const family = TIER_PRICE_FAMILIES[tier];
      if (model === undefined || model === "default" || priced(tier)) return [];
      if (modelIsFamily(model, family)) return [];
      const price = prices[tier];
      const remedy =
        options.cloud === true
          ? "The spend caps count it at that price, which only the deployment can change."
          : `Set budgets.prices.${tier} to ${model}'s price, or the spend caps count it at the wrong price.`;
      return [
        {
          providerId,
          tier,
          model,
          message: `${providerId}'s ${tier} tier runs ${model}, but its spend is priced as ${family} ($${price.input} input, $${price.output} output per million tokens). ${remedy}`,
        },
      ];
    });
  });
}
