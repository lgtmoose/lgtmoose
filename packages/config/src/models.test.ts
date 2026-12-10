import { describe, expect, it } from "vitest";
import { parseDeployConfig } from "./deploy.js";
import {
  isModelAlias,
  profileModelFor,
  profiledModel,
  providerModelEnv,
  vertexHost,
} from "./models.js";

const provider = (fields: Record<string, unknown>) =>
  parseDeployConfig({ allowedOrgs: ["acme"], providers: [{ id: "p", ...fields }] }).providers[0]!;

describe("isModelAlias", () => {
  it("knows Claude Code's aliases and their modifiers", () => {
    for (const alias of ["sonnet", "opus", "haiku", "opusplan", "default", "sonnet[1m]"]) {
      expect(isModelAlias(alias)).toBe(true);
    }
    for (const id of ["us.anthropic.claude-sonnet-4-6", "claude-opus-4-8", "global.anthropic.x"]) {
      expect(isModelAlias(id)).toBe(false);
    }
  });
});

describe("providerModelEnv", () => {
  it("steers the alias variables with pinned Bedrock models only", () => {
    const env = providerModelEnv(
      provider({
        harness: "claude-code",
        auth: "bedrock",
        models: {
          fast: "us.anthropic.claude-haiku-4-5-20251001-v1:0",
          standard: "sonnet",
          deep: "us.anthropic.claude-opus-4-8",
        },
      }),
    );
    expect(env).toEqual({
      ANTHROPIC_DEFAULT_HAIKU_MODEL: "us.anthropic.claude-haiku-4-5-20251001-v1:0",
      ANTHROPIC_DEFAULT_OPUS_MODEL: "us.anthropic.claude-opus-4-8",
    });
  });

  it("sets Vertex's region and project", () => {
    expect(providerModelEnv(provider({ harness: "agent-sdk", auth: "vertex" }))).toEqual({
      CLOUD_ML_REGION: "global",
    });
    expect(
      providerModelEnv(
        provider({
          harness: "claude-code",
          auth: "vertex",
          vertex: { region: "us-east5", projectId: "acme-reviews" },
        }),
      ),
    ).toEqual({ CLOUD_ML_REGION: "us-east5", ANTHROPIC_VERTEX_PROJECT_ID: "acme-reviews" });
  });

  it("is empty for providers that take models another way", () => {
    expect(
      providerModelEnv(
        provider({ harness: "claude-code", auth: "api-key", models: { fast: "x-y" } }),
      ),
    ).toEqual({});
    expect(providerModelEnv(provider({ harness: "codex", auth: "api-key" }))).toEqual({});
  });

  it("refuses vertex settings on another auth method", () => {
    expect(() =>
      provider({ harness: "claude-code", auth: "bedrock", vertex: { region: "global" } }),
    ).toThrow(/vertex settings apply only/);
  });
});

describe("vertexHost", () => {
  it("picks the global, multi-region or regional endpoint", () => {
    expect(vertexHost("global")).toBe("aiplatform.googleapis.com");
    expect(vertexHost("us")).toBe("aiplatform.us.rep.googleapis.com");
    expect(vertexHost("europe-west1")).toBe("europe-west1-aiplatform.googleapis.com");
  });
});

describe("tagged Bedrock profiles (NIC-1500)", () => {
  const ARN = "arn:aws:bedrock:us-east-1:111122223333:application-inference-profile/abc";
  const profiles = { standard: { model: "us.anthropic.claude-sonnet-4-6", arn: ARN } };

  it("gives a profile to each Bedrock tier pinned to a model ID or system profile", () => {
    const bedrock = provider({
      harness: "claude-code",
      auth: "bedrock",
      models: {
        fast: "anthropic.claude-haiku-4-5-20251001-v1:0",
        standard: "us.anthropic.claude-sonnet-4-6[1m]",
        deep: "opus",
      },
    });
    expect(profileModelFor(bedrock, "fast")).toBe("anthropic.claude-haiku-4-5-20251001-v1:0");
    // A modifier: no profile, as Claude Code taking `<ARN>[1m]` isn't confirmed.
    expect(profileModelFor(bedrock, "standard")).toBeUndefined();
    // An alias is resolved by Claude Code at runtime: no profile.
    expect(profileModelFor(bedrock, "deep")).toBeUndefined();
    const arn = provider({ harness: "claude-code", auth: "bedrock", models: { standard: ARN } });
    expect(profileModelFor(arn, "standard")).toBeUndefined();
    const api = provider({
      harness: "claude-code",
      auth: "api-key",
      models: { standard: "claude-sonnet-4-6" },
    });
    expect(profileModelFor(api, "standard")).toBeUndefined();
  });

  it("calls the profile on the tier's deploy-config model, and an override as given", () => {
    expect(profiledModel("us.anthropic.claude-sonnet-4-6", "standard", profiles)).toBe(ARN);
    // A modifier isn't sent with an ARN: the model is called as given.
    expect(profiledModel("us.anthropic.claude-sonnet-4-6[1m]", "standard", profiles)).toBe(
      "us.anthropic.claude-sonnet-4-6[1m]",
    );
    // A runtime override wins, untagged.
    expect(profiledModel("us.anthropic.claude-opus-4-8", "standard", profiles)).toBe(
      "us.anthropic.claude-opus-4-8",
    );
    expect(profiledModel("", "standard", profiles)).toBe("");
    // The same model on a tier without a profile isn't moved onto another tier's.
    expect(profiledModel("us.anthropic.claude-sonnet-4-6", "deep", profiles)).toBe(
      "us.anthropic.claude-sonnet-4-6",
    );
    expect(profiledModel("us.anthropic.claude-sonnet-4-6", "standard", undefined)).toBe(
      "us.anthropic.claude-sonnet-4-6",
    );
  });

  it("steers the alias variables to the profiles", () => {
    const env = providerModelEnv(
      provider({
        harness: "claude-code",
        auth: "bedrock",
        models: {
          fast: "us.anthropic.claude-haiku-4-5-20251001-v1:0",
          standard: profiles.standard.model,
        },
      }),
      profiles,
    );
    expect(env).toEqual({
      ANTHROPIC_DEFAULT_HAIKU_MODEL: "us.anthropic.claude-haiku-4-5-20251001-v1:0",
      ANTHROPIC_DEFAULT_SONNET_MODEL: ARN,
    });
  });

  it("keeps the model IDs in the alias variables when a tier is an alias with a modifier", () => {
    const env = providerModelEnv(
      provider({
        harness: "claude-code",
        auth: "bedrock",
        models: { standard: profiles.standard.model, deep: "sonnet[1m]" },
      }),
      profiles,
    );
    expect(env).toEqual({ ANTHROPIC_DEFAULT_SONNET_MODEL: profiles.standard.model });
  });
});
