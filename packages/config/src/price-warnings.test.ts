import { describe, expect, it } from "vitest";
import { budgetsSchema } from "./budgets.js";
import { modelIsFamily, tierPriceWarnings } from "./price-warnings.js";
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

describe("tierPriceWarnings", () => {
  it("doesn't ask an organization to set a price in Cloud mode (NIC-2435)", () => {
    const [warning] = tierPriceWarnings(
      { budgets: budgets(), providers: { claude: provider({ models: { standard: "opus" } }) } },
      { cloud: true },
    );
    expect(warning?.message).toBe(
      "claude's standard tier runs opus, but its spend is priced as sonnet ($3 input, $15 output per million tokens). The spend caps count it at that price, which only the deployment can change.",
    );
  });

  it("is quiet for the default models", () => {
    expect(warned({ claude: provider({}), bedrock: provider({ auth: "bedrock" }) })).toEqual([]);
  });

  it("warns for a billed tier on another family, naming the tier, model and price", () => {
    const warnings = tierPriceWarnings({
      budgets: budgets(),
      providers: {
        bedrock: provider({
          auth: "bedrock",
          models: { standard: "us.anthropic.claude-opus-5-5-v1:0" },
        }),
      },
    });
    expect(warnings).toEqual([
      {
        providerId: "bedrock",
        tier: "standard",
        model: "us.anthropic.claude-opus-5-5-v1:0",
        message:
          "bedrock's standard tier runs us.anthropic.claude-opus-5-5-v1:0, but its spend is priced as sonnet ($3 input, $15 output per million tokens). Set budgets.prices.standard to us.anthropic.claude-opus-5-5-v1:0's price, or the spend caps count it at the wrong price.",
      },
    ]);
  });

  it("warns for each billed payer: the vendor, AWS and Google Cloud", () => {
    const models = { fast: "sonnet" };
    expect(
      warned({
        key: provider({ models }),
        aws: provider({ auth: "bedrock", models }),
        gcp: provider({ auth: "vertex", models }),
        codex: provider({ harness: "codex", models: { standard: "gpt-5-codex" } }),
      }),
    ).toEqual([
      "key fast sonnet",
      "aws fast sonnet",
      "gcp fast sonnet",
      "codex standard gpt-5-codex",
      // Deep without its own model runs the standard tier's.
      "codex deep gpt-5-codex",
    ]);
  });

  it("skips a person's plan and personal providers", () => {
    const models = { standard: "opus" };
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
    const providers = { claude: provider({ models: { standard: "opus", fast: "sonnet" } }) };
    expect(warned(providers)).toEqual(["claude fast sonnet", "claude standard opus"]);
    expect(warned(providers, { prices: { standard: { input: 5 } } })).toEqual([
      "claude fast sonnet",
    ]);
  });
});
