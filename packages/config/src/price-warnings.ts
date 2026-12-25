import { DEFAULT_TIER_PRICES, type Budgets, type TierPrice } from "./budgets.js";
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

/** The tiers, the most expensive default price first. */
const DEAREST_FIRST = ["deep", "standard", "fast"] as const satisfies readonly Tier[];

/** A billed provider's tier that runs a model LGTMoose has no price for (NIC-1501). */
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

/** Whether `budgets.prices.<tier>` sets any of the tier's prices. */
const priceSet = (budgets: Pick<Budgets, "prices">, tier: Tier): boolean =>
  Object.values(budgets.prices[tier] ?? {}).some((value) => value !== undefined);

/**
 * What a batch of each tier costs per million tokens: the one place spend is priced, before a
 * batch runs and after (NIC-2449). `providerId` is the provider that ran it. Left out, before it
 * runs or with no record of what ran it, any shared provider may be: the most expensive counts.
 *
 * A tier with a price set in `budgets.prices` costs that, and its unset fields its default. With
 * none set, it costs the default price of the family its model's name says (`modelIsFamily`), the
 * most expensive of them when it says more than one. A name that says none, a tier on the CLI's
 * own model and a provider the config doesn't have cost the tier's default.
 *
 * With several tenants (`multiTenant`), a tier with none set never costs less than its default:
 * its model is an organization's to change, also between a run and its settling, and every
 * organization's spend counts toward one cap.
 */
export function tierPrices(
  config: {
    budgets: Pick<Budgets, "prices">;
    providers?: Readonly<Record<string, RuntimeProvider>>;
    multiTenant?: boolean;
  },
  providerId?: string,
): Record<Tier, TierPrice> {
  const running = Object.entries(config.providers ?? {}).flatMap(([id, provider]) =>
    (providerId === undefined ? provider.credentials !== "personal" : id === providerId)
      ? [provider]
      : [],
  );
  const priceOf = (tier: Tier): TierPrice => {
    if (priceSet(config.budgets, tier)) {
      return { ...DEFAULT_TIER_PRICES[tier], ...config.budgets.prices[tier] } as TierPrice;
    }
    const families = running.map((provider) => {
      const model = tierModel(provider, tier) ?? "";
      return DEAREST_FIRST.find((of) => modelIsFamily(model, TIER_PRICE_FAMILIES[of])) ?? tier;
    });
    if (config.multiTenant === true) families.push(tier);
    return DEFAULT_TIER_PRICES[DEAREST_FIRST.find((of) => families.includes(of)) ?? tier];
  };
  return { fast: priceOf("fast"), standard: priceOf("standard"), deep: priceOf("deep") };
}

/**
 * Each shared provider's tier that is billed per token (`payerOf`: not a person's plan), runs a
 * model whose name says none of the families LGTMoose has a price for (`TIER_PRICE_FAMILIES`), and
 * has no `budgets.prices.<tier>` set. The spend caps count that tier at its default price, which
 * is another model's (`tierPrices`).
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
  return Object.entries(config.providers).flatMap(([providerId, provider]) => {
    if (provider.credentials === "personal" || payerOf(provider).key === "plan") return [];
    return TIERS.flatMap((tier): TierPriceWarning[] => {
      const model = tierModel(provider, tier);
      const family = TIER_PRICE_FAMILIES[tier];
      if (model === undefined || model === "default" || priceSet(config.budgets, tier)) return [];
      if (TIERS.some((of) => modelIsFamily(model, TIER_PRICE_FAMILIES[of]))) return [];
      const price = DEFAULT_TIER_PRICES[tier];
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
