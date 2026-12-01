import { describe, expect, it } from "vitest";
import * as config from "./index.js";

describe("vendor terms for a provider's plan credential", () => {
  it("live with the config, where the provider auth code and the dashboard both read them", () => {
    expect(config.PLAN_CREDENTIAL_HEADER).toContain("subscription plan");
    const advice = config.claudeOauthTermsAdvice("lgtmoose");
    expect(advice).toContain("consumer terms");
    expect(advice).toContain("lgtmoose auth api-key --provider anthropic");
  });
});
