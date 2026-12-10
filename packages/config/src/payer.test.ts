import { describe, expect, it } from "vitest";
import { HARNESS_AUTH, type AuthMethod, type Harness } from "./deploy.js";
import { PAYERS, payerOf } from "./payer.js";

describe("payerOf", () => {
  it("says who pays for each harness and auth method", () => {
    const keys = Object.entries(HARNESS_AUTH).flatMap(([harness, methods]) =>
      methods.map(
        (auth) =>
          `${harness}/${auth}: ${payerOf({ harness: harness as Harness, auth: auth as AuthMethod }).key}`,
      ),
    );
    expect(keys).toEqual([
      "claude-code/oauth-token: plan",
      "claude-code/api-key: vendor",
      "claude-code/bedrock: aws",
      "claude-code/vertex: gcp",
      "codex/chatgpt-login: plan",
      "codex/access-token: plan",
      "codex/api-key: vendor",
      // A Grok Build user API key bills to that user's plan; a service account to the team.
      "grok-build/api-key: plan",
      "grok-build/service-account: vendor",
      "agent-sdk/api-key: vendor",
      "agent-sdk/bedrock: aws",
      "agent-sdk/vertex: gcp",
    ]);
  });

  it("gives each payer a short label", () => {
    expect(payerOf({ harness: "claude-code", auth: "oauth-token" })).toEqual({
      key: "plan",
      label: "person's plan",
    });
    expect(PAYERS.vendor.label).toBe("billed by the vendor");
    expect(PAYERS.aws.label).toBe("billed to AWS");
    expect(PAYERS.gcp.label).toBe("billed to Google Cloud");
  });
});
