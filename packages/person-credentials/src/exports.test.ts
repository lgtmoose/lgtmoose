import { describe, expect, it } from "vitest";
import * as personCredentials from "./index.js";

describe("@lgtmoose/person-credentials", () => {
  it("has only a person's own warning, not a provider's plan-credential terms", () => {
    expect(Object.keys(personCredentials)).toEqual(
      expect.arrayContaining(["personalTokenWarning", "personalTokenAdvice"]),
    );
    expect(Object.keys(personCredentials)).not.toContain("claudeOauthTermsAdvice");
    expect(Object.keys(personCredentials)).not.toContain("PLAN_CREDENTIAL_HEADER");
  });
});
