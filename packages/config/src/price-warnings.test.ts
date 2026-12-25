import { describe, expect, it } from "vitest";
import { DEFAULT_TIER_PRICES, budgetsSchema } from "./budgets.js";
import { modelIsFamily, tierPriceWarnings, tierPrices } from "./price-warnings.js";
import type { RuntimeProvider } from "./runtime-settings.js";

const budgets = (input: unknown = {}) => budgetsSchema.parse(input);

const provider = (fields: Partial<RuntimeProvider>): RuntimeProvider => ({
  harness: "claude-code",
  auth: "api-key",
  credentials: "shared",
  ...fields,
});

/** Each warning as `<provider> <tier> <model>`. */
const warned = (providers: Record<string, RuntimeProvider>, input?: unknown) =>
  tierPriceWarnings({ budgets: budgets(input), providers }).map(
    (warning) => `${warning.providerId} ${warning.tier} ${warning.model}`,
  );

describe("modelIsFamily", () => {
  it("reads aliases by the family they follow", () => {
    expect(modelIsFamily("best", "opus")).toBe(true);
    expect(modelIsFamily("opus[1m]", "opus")).toBe(true);
    expect(modelIsFamily("opusplan", "sonnet")).toBe(true);
    expect(modelIsFamily("sonnet", "opus")).toBe(false);
  });

  it("finds the family's name in a model name or ID", () => {
    expect(modelIsFamily("claude-sonnet-5", "sonnet")).toBe(true);
    expect(modelIsFamily("us.anthropic.claude-opus-5-5-v1:0", "opus")).toBe(true);
    expect(modelIsFamily("Claude-Haiku-4-5", "haiku")).toBe(true);
    expect(modelIsFamily("us.anthropic.claude-opus-5-5-v1:0", "sonnet")).toBe(false);
    expect(modelIsFamily("gpt-5-codex", "sonnet")).toBe(false);
  });
});

describe("tierPrices", () => {
  const { fast: HAIKU, standard: SONNET, deep: OPUS } = DEFAULT_TIER_PRICES;
  /** The price of a tier on a provider with this model for it. */
  const priceOn = (tier: "fast" | "standard" | "deep", model: string, input?: unknown) =>
    tierPrices(
      { budgets: budgets(input), providers: { p: provider({ models: { [tier]: model } }) } },
      "p",
    )[tier];

  it("prices default models on their default tiers as before", () => {
    const providers = {
      claude: provider({}),
      sdk: provider({ harness: "agent-sdk" }),
      codex: provider({ harness: "codex" }),
      grok: provider({ harness: "grok-build" }),
      own: provider({ models: { fast: "default", standard: "default", deep: "default" } }),
    };
    for (const id of [undefined, ...Object.keys(providers), "gone", "constructor"]) {
      expect(tierPrices({ budgets: budgets(), providers }, id)).toEqual(DEFAULT_TIER_PRICES);
    }
    expect(tierPrices({ budgets: budgets() })).toEqual(DEFAULT_TIER_PRICES);
  });

  it("prices a tier by the family its model's name says", () => {
    expect(priceOn("standard", "claude-opus-5-5")).toEqual(OPUS);
    expect(priceOn("standard", "best")).toEqual(OPUS);
    expect(priceOn("standard", "claude-haiku-5-5")).toEqual(HAIKU);
    expect(priceOn("fast", "us.anthropic.claude-sonnet-4-6[1m]")).toEqual(SONNET);
    expect(priceOn("deep", "sonnet")).toEqual(SONNET);
  });

  it("prices deep by the standard tier's model where deep runs that", () => {
    const providers = {
      codex: provider({ harness: "codex", models: { standard: "gpt-5-codex" } }),
    };
    expect(tierPrices({ budgets: budgets(), providers }, "codex")).toEqual(DEFAULT_TIER_PRICES);
  });

  it("keeps the tier's price for a name that says no family", () => {
    for (const model of ["gpt-5-codex", "grok-4", "claude-fable-5-2"]) {
      expect(priceOn("fast", model)).toEqual(HAIKU);
      expect(priceOn("standard", model)).toEqual(SONNET);
      expect(priceOn("deep", model)).toEqual(OPUS);
    }
  });

  it("takes the most expensive family of a name that says several", () => {
    expect(priceOn("fast", "opusplan")).toEqual(OPUS);
    expect(priceOn("fast", "claude-haiku-sonnet")).toEqual(SONNET);
    expect(priceOn("fast", "haiku-of-opus")).toEqual(OPUS);
    // A modifier isn't the model's name.
    expect(priceOn("standard", "opus[haiku]")).toEqual(OPUS);
  });

  it("lets a set price win on every model, with the tier's defaults for its unset fields", () => {
    const set = { prices: { standard: { input: 2 } } };
    for (const model of ["opus", "haiku", "sonnet", "gpt-5-codex"]) {
      expect(priceOn("standard", model, set)).toEqual({ ...SONNET, input: 2 });
    }
    expect(priceOn("fast", "opus", set)).toEqual(OPUS);
    expect(priceOn("standard", "opus", { prices: { standard: { input: 0 } } }).input).toBe(0);
  });

  it("never prices below the tier's default with several tenants", () => {
    const providers = {
      cheap: provider({ models: { standard: "haiku", deep: "sonnet" } }),
      dear: provider({ models: { fast: "sonnet", standard: "opus" } }),
    };
    const config = { budgets: budgets(), providers, multiTenant: true };
    expect(tierPrices(config, "cheap")).toEqual(DEFAULT_TIER_PRICES);
    expect(tierPrices(config, "dear")).toEqual({ fast: SONNET, standard: OPUS, deep: OPUS });
    expect(tierPrices({ ...config, providers: { cheap: providers.cheap } })).toEqual(
      DEFAULT_TIER_PRICES,
    );
    // A price the deployment sets can be lower.
    const set = budgets({ prices: { standard: { input: 1 } } });
    expect(tierPrices({ ...config, budgets: set }, "dear").standard.input).toBe(1);
  });

  it("counts the most expensive shared provider when none is named", () => {
    const providers = {
      cheap: provider({ models: { standard: "haiku" } }),
      dear: provider({ models: { fast: "sonnet" } }),
      theirs: provider({ credentials: "personal", models: { standard: "opus" } }),
    };
    const config = { budgets: budgets(), providers };
    expect(tierPrices(config)).toEqual({ fast: SONNET, standard: SONNET, deep: OPUS });
    expect(tierPrices(config, "cheap").standard).toEqual(HAIKU);
    expect(tierPrices(config, "theirs").standard).toEqual(OPUS);
  });
});

describe("tierPriceWarnings", () => {
  it("doesn't ask an organization to set a price in Cloud mode (NIC-2435)", () => {
    const [warning] = tierPriceWarnings(
      {
        budgets: budgets(),
        providers: { claude: provider({ models: { standard: "claude-fable-5-2" } }) },
      },
      { cloud: true },
    );
    expect(warning?.message).toBe(
      "claude's standard tier runs claude-fable-5-2, but its spend is priced as sonnet ($3 input, $15 output per million tokens). The spend caps count it at that price, which only the deployment can change.",
    );
  });

  it("is quiet for the default models", () => {
    expect(warned({ claude: provider({}), bedrock: provider({ auth: "bedrock" }) })).toEqual([]);
  });

  it("warns for a billed tier whose model names no priced family, naming the tier, model and price", () => {
    const warnings = tierPriceWarnings({
      budgets: budgets(),
      providers: {
        bedrock: provider({
          auth: "bedrock",
          models: { standard: "us.anthropic.claude-fable-5-v1:0" },
        }),
      },
    });
    expect(warnings).toEqual([
      {
        providerId: "bedrock",
        tier: "standard",
        model: "us.anthropic.claude-fable-5-v1:0",
        message:
          "bedrock's standard tier runs us.anthropic.claude-fable-5-v1:0, but its spend is priced as sonnet ($3 input, $15 output per million tokens). Set budgets.prices.standard to us.anthropic.claude-fable-5-v1:0's price, or the spend caps count it at the wrong price.",
      },
    ]);
  });

  it("is quiet for a model priced as its own family, and warns for a profile ARN (NIC-2449)", () => {
    const arn = "arn:aws:bedrock:us-east-1:123456789012:application-inference-profile/a1b2c3d4e5f6";
    expect(
      warned({
        claude: provider({ models: { fast: "sonnet", standard: "opus", deep: "opusplan" } }),
        bedrock: provider({ auth: "bedrock", models: { standard: arn } }),
      }),
    ).toEqual([`bedrock standard ${arn}`]);
  });

  it("warns for each billed payer: the vendor, AWS and Google Cloud", () => {
    const models = { fast: "claude-fable-5-2" };
    expect(
      warned({
        key: provider({ models }),
        aws: provider({ auth: "bedrock", models }),
        gcp: provider({ auth: "vertex", models }),
        codex: provider({ harness: "codex", models: { standard: "gpt-5-codex" } }),
      }),
    ).toEqual([
      "key fast claude-fable-5-2",
      "aws fast claude-fable-5-2",
      "gcp fast claude-fable-5-2",
      "codex standard gpt-5-codex",
      // Deep without its own model runs the standard tier's.
      "codex deep gpt-5-codex",
    ]);
  });

  it("skips a person's plan and personal providers", () => {
    const models = { standard: "claude-fable-5-2" };
    expect(
      warned({
        plan: provider({ auth: "oauth-token", models }),
        grok: provider({ harness: "grok-build", auth: "api-key", models: { standard: "grok-4" } }),
        personal: provider({ credentials: "personal", models }),
      }),
    ).toEqual([]);
  });

  it("skips a tier whose model the config doesn't name", () => {
    expect(
      warned({
        codex: provider({ harness: "codex" }),
        auto: provider({ models: { standard: "default" } }),
      }),
    ).toEqual([]);
  });

  it("is quiet once the tier has its own price", () => {
    const providers = {
      claude: provider({ models: { standard: "claude-fable-5-2", fast: "claude-fable-5-2" } }),
    };
    expect(warned(providers)).toEqual([
      "claude fast claude-fable-5-2",
      "claude standard claude-fable-5-2",
    ]);
    expect(warned(providers, { prices: { standard: { input: 5 } } })).toEqual([
      "claude fast claude-fable-5-2",
    ]);
  });
});
