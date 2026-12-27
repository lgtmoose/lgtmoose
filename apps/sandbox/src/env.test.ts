import { describe, expect, it } from "vitest";
import { readSandboxEnv } from "./env.js";

describe("readSandboxEnv", () => {
  it("reads every setting", () => {
    expect(
      readSandboxEnv({
        LGTMOOSE_PROVIDER: "claude",
        HTTPS_PROXY: "http://egress-proxy.lgtmoose.internal:3128",
        LGTMOOSE_HARNESS: "claude-code",
        LGTMOOSE_AUTH: "oauth-token",
        LGTMOOSE_BATCH_URLS: "https://bucket.s3.amazonaws.com/urls.json?sig",
      }),
    ).toEqual({
      providerId: "claude",
      httpsProxy: "http://egress-proxy.lgtmoose.internal:3128",
      harness: "claude-code",
      auth: "oauth-token",
      batchUrls: "https://bucket.s3.amazonaws.com/urls.json?sig",
    });
  });

  it("reads the provider's model, with `default` for the harness's own", () => {
    const env = {
      LGTMOOSE_PROVIDER: "codex",
      HTTPS_PROXY: "http://proxy:3128",
      LGTMOOSE_HARNESS: "codex",
      LGTMOOSE_AUTH: "chatgpt-login",
      LGTMOOSE_BATCH_URLS: "https://bucket/urls.json",
    };
    expect(readSandboxEnv({ ...env, LGTMOOSE_MODEL: "gpt-5.1-codex" })).toMatchObject({
      model: "gpt-5.1-codex",
    });
    expect(readSandboxEnv({ ...env, LGTMOOSE_MODEL: "default" })).toMatchObject({ model: "" });
    expect(readSandboxEnv(env)).not.toHaveProperty("model");
    expect(readSandboxEnv(env)).not.toHaveProperty("thinkingTokens");
    expect(
      readSandboxEnv({
        ...env,
        LGTMOOSE_THINKING_TOKENS: "2000",
        LGTMOOSE_FAST_THINKING_TOKENS: "1024",
      }),
    ).toMatchObject({ thinkingTokens: 2000, fastThinkingTokens: 1024 });
    expect(readSandboxEnv({ ...env, LGTMOOSE_THINKING_TOKENS: "200" })).not.toHaveProperty(
      "thinkingTokens",
    );
  });

  it("reads each tier's tagged profile, and refuses one it can't read (NIC-1500)", () => {
    const env = {
      LGTMOOSE_PROVIDER: "bedrock",
      HTTPS_PROXY: "http://proxy:3128",
      LGTMOOSE_HARNESS: "claude-code",
      LGTMOOSE_AUTH: "bedrock",
      LGTMOOSE_BATCH_URLS: "https://bucket/urls.json",
    };
    const profiles = {
      standard: {
        model: "us.anthropic.claude-sonnet-4-6",
        arn: "arn:aws:bedrock:us-east-1:111122223333:application-inference-profile/abc",
      },
    };
    expect(
      readSandboxEnv({ ...env, LGTMOOSE_MODEL_PROFILES: JSON.stringify(profiles) }),
    ).toMatchObject({ profiles });
    expect(readSandboxEnv(env)).not.toHaveProperty("profiles");
    expect(() => readSandboxEnv({ ...env, LGTMOOSE_MODEL_PROFILES: "{" })).toThrow(/valid JSON/);
    expect(() =>
      readSandboxEnv({
        ...env,
        LGTMOOSE_MODEL_PROFILES: JSON.stringify({ standard: { model: "x", arn: "y" } }),
      }),
    ).toThrow(/profile per tier/);
  });

  it("reads each tier's effort, skipping a value that isn't a level", () => {
    const env = {
      LGTMOOSE_PROVIDER: "claude",
      HTTPS_PROXY: "http://proxy:3128",
      LGTMOOSE_HARNESS: "claude-code",
      LGTMOOSE_AUTH: "oauth-token",
      LGTMOOSE_BATCH_URLS: "https://bucket/urls.json",
    };
    expect(readSandboxEnv(env)).not.toHaveProperty("effort");
    expect(
      readSandboxEnv({
        ...env,
        LGTMOOSE_FAST_EFFORT: "medium",
        LGTMOOSE_EFFORT: "max",
        LGTMOOSE_DEEP_EFFORT: " xhigh ",
      }),
    ).toMatchObject({ effort: { fast: "medium", standard: "max", deep: "xhigh" } });
    expect(readSandboxEnv({ ...env, LGTMOOSE_EFFORT: "ultra" })).not.toHaveProperty("effort");
  });

  it("names the missing ones", () => {
    expect(readSandboxEnv({ LGTMOOSE_PROVIDER: "claude", LGTMOOSE_AUTH: " " })).toEqual({
      missing: ["HTTPS_PROXY", "LGTMOOSE_HARNESS", "LGTMOOSE_AUTH", "LGTMOOSE_BATCH_URLS"],
    });
  });

  it("reads LGTMOOSE_REQUEST_FIGURES=1 only when the control side sets it (NIC-2612)", () => {
    const base = {
      LGTMOOSE_PROVIDER: "claude",
      HTTPS_PROXY: "http://proxy:3128",
      LGTMOOSE_HARNESS: "claude-code",
      LGTMOOSE_AUTH: "api-key",
      LGTMOOSE_BATCH_URLS: "https://bucket/urls.json",
    };
    expect(readSandboxEnv(base)).not.toHaveProperty("requestFigures");
    expect(readSandboxEnv({ ...base, LGTMOOSE_REQUEST_FIGURES: "1" })).toMatchObject({
      requestFigures: true,
    });
  });

  it("reads LGTMOOSE_BYO_HANDOFF=1 only when enabled", () => {
    const base = {
      LGTMOOSE_PROVIDER: "claude",
      HTTPS_PROXY: "http://proxy:3128",
      LGTMOOSE_HARNESS: "claude-code",
      LGTMOOSE_AUTH: "api-key",
      LGTMOOSE_BATCH_URLS: "https://bucket/urls.json",
    };
    expect(readSandboxEnv(base)).not.toHaveProperty("byoHandoff");
    expect(readSandboxEnv({ ...base, LGTMOOSE_BYO_HANDOFF: "0" })).not.toHaveProperty("byoHandoff");
    expect(readSandboxEnv({ ...base, LGTMOOSE_BYO_HANDOFF: "1" })).toMatchObject({
      byoHandoff: true,
    });
  });
});
