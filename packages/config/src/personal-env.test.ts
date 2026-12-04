import { describe, expect, it } from "vitest";
import { LEGACY_PERSONAL_PROVIDER_ID, parseDeployConfig } from "./deploy.js";
import {
  chainConfigEnv,
  dashboardTokenProvider,
  personalChainOf,
  personalConcurrency,
  readChainConfig,
} from "./personal-env.js";

const base = {
  region: "eu-west-2",
  allowedOrgs: ["acme"],
  providers: [{ id: "bedrock", harness: "claude-code", auth: "bedrock" }],
};

describe("the personal providers' environment variable", () => {
  it("carries what chainFor needs, and nothing else", () => {
    const config = parseDeployConfig({
      ...base,
      providers: [
        ...base.providers,
        {
          id: "codex",
          harness: "codex",
          credentials: "personal",
          auth: ["chatgpt-login", "api-key"],
        },
        { id: "claude", harness: "claude-code", credentials: "personal", auth: "oauth-token" },
      ],
      roles: { reviewer: "claude" },
    });
    const read = readChainConfig(chainConfigEnv(config));
    expect(read?.providers.map((p) => p.id)).toEqual(["bedrock", "codex", "claude"]);
    expect(read?.providers[1]?.authMethods).toEqual(["chatgpt-login", "api-key"]);
    // The reviewer's assigned provider comes first; the default policy waits when all are limited.
    expect(personalChainOf(read!)).toEqual({
      providers: ["claude", "codex"],
      waitWhenLimited: true,
    });
    expect(readChainConfig(undefined)).toBeUndefined();
    expect(() => readChainConfig('{"providers": 1}')).toThrow("LGTMOOSE_PERSONAL_PROVIDERS");
  });

  it("keeps the deprecated personal Claude token's chain: its provider, then the shared ones", () => {
    const legacy = parseDeployConfig({ ...base, personalCredentials: { claude: true } });
    expect(personalChainOf(readChainConfig(chainConfigEnv(legacy))!)).toEqual({
      providers: [LEGACY_PERSONAL_PROVIDER_ID],
      waitWhenLimited: false,
    });
    expect(personalChainOf(parseDeployConfig(base))).toBeUndefined();
  });

  it("runs a ChatGPT sign-in one task at a time, and others at 2 unless set", () => {
    expect(personalConcurrency({}, "chatgpt-login")).toBe(1);
    expect(personalConcurrency({ concurrency: 3 }, "chatgpt-login")).toBe(1);
    expect(personalConcurrency({}, "api-key")).toBe(2);
    expect(personalConcurrency({ concurrency: 4 }, "oauth-token")).toBe(4);
  });

  it("gives the dashboard the first personal Claude provider that takes an OAuth token", () => {
    expect(dashboardTokenProvider(parseDeployConfig(base))).toBeUndefined();
    const legacy = parseDeployConfig({ ...base, personalCredentials: { claude: true } });
    expect(dashboardTokenProvider(legacy)).toBe(LEGACY_PERSONAL_PROVIDER_ID);
    const listed = parseDeployConfig({
      ...base,
      providers: [
        ...base.providers,
        { id: "codex", harness: "codex", credentials: "personal", auth: "chatgpt-login" },
        { id: "key", harness: "claude-code", credentials: "personal", auth: "api-key" },
        {
          id: "mine",
          harness: "claude-code",
          credentials: "personal",
          auth: ["api-key", "oauth-token"],
        },
      ],
    });
    expect(dashboardTokenProvider(listed)).toBe("mine");
  });
});
