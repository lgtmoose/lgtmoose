import { describe, expect, it } from "vitest";
import * as config from "./index.js";

describe("vendor terms for a provider's plan credential", () => {
  it("live with the config, where the provider auth code and the dashboard both read them", () => {
    expect(config.PLAN_CREDENTIAL_HEADER).toContain("subscription plan");
    const advice = config.claudeOauthTermsAdvice("lgtmoose");
    expect(advice).toContain("consumer terms");
    expect(advice).toContain("lgtmoose auth api-key --provider anthropic");
  });

  it("exposes structured zero-training commercial vendor attestations in precedence order (NIC-1071 / NIC-1563)", () => {
    expect(config.COMMERCIAL_POOL_VENDORS).toEqual(["anthropic", "bedrock", "openai"]);
    for (const vendor of config.COMMERCIAL_POOL_VENDORS) {
      const att = config.commercialVendorAttestation(vendor);
      expect(att.commercialTermsOnly).toBe(true);
      expect(att.trainsOnCustomerData).toBe(false);
      expect(att.zeroDataRetentionAvailable).toBe(true);
      expect(att.termsUrls.length).toBeGreaterThan(0);
    }
    expect(config.commercialVendorAttestation("bedrock").invocationLoggingOffByDefault).toBe(true);
  });
});
