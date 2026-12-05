import { describe, expect, it } from "vitest";
import { LEGACY_PERSONAL_PROVIDER_ID, parseDeployConfig } from "./deploy.js";
import {
  chainConfigEnv,
  mineAuthMethod,
  mineCommand,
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
      stayWhenLimited: false,
      moveOnWhenLimited: false,
    });
    expect(readChainConfig(undefined)).toBeUndefined();
    expect(() => readChainConfig('{"providers": 1}')).toThrow("LGTMOOSE_PERSONAL_PROVIDERS");
    // Text that isn't JSON gets the same error, naming the variable, not a bare SyntaxError.
    expect(() => readChainConfig("{providers")).toThrow(
      "LGTMOOSE_PERSONAL_PROVIDERS isn't valid: it isn't JSON",
    );
  });

  it("keeps the deprecated personal Claude token's chain: its provider, then the shared ones", () => {
    const legacy = parseDeployConfig({ ...base, personalCredentials: { claude: true } });
    expect(personalChainOf(readChainConfig(chainConfigEnv(legacy))!)).toEqual({
      providers: [LEGACY_PERSONAL_PROVIDER_ID],
      waitWhenLimited: false,
      stayWhenLimited: false,
      moveOnWhenLimited: true,
    });
    expect(personalChainOf(parseDeployConfig(base))).toBeUndefined();
  });

  it("lists every personal provider with whenLimited wait, and waits on the one that's limited", () => {
    const config = parseDeployConfig({
      ...base,
      providers: [
        ...base.providers,
        { id: "codex", harness: "codex", credentials: "personal", auth: "api-key" },
        { id: "claude", harness: "claude-code", credentials: "personal", auth: "oauth-token" },
      ],
      access: { whenLimited: "wait" },
    });
    // Not just the first: an author who stored only claude's must still get a task for it.
    expect(personalChainOf(readChainConfig(chainConfigEnv(config))!)).toEqual({
      providers: ["codex", "claude"],
      waitWhenLimited: true,
      stayWhenLimited: true,
      moveOnWhenLimited: false,
    });
  });

  it("moves a limit straight to the shared providers with whenLimited shared", () => {
    const config = parseDeployConfig({
      ...base,
      providers: [
        ...base.providers,
        { id: "codex", harness: "codex", credentials: "personal", auth: "api-key" },
        { id: "claude", harness: "claude-code", credentials: "personal", auth: "oauth-token" },
      ],
      access: { whenLimited: "shared" },
    });
    expect(personalChainOf(readChainConfig(chainConfigEnv(config))!)).toMatchObject({
      providers: ["codex", "claude"],
      waitWhenLimited: false,
      stayWhenLimited: false,
      moveOnWhenLimited: true,
    });
  });

  it("runs a ChatGPT sign-in one task at a time, and others at 2 unless set", () => {
    expect(personalConcurrency({}, "chatgpt-login")).toBe(1);
    expect(personalConcurrency({ concurrency: 3 }, "chatgpt-login")).toBe(1);
    expect(personalConcurrency({}, "api-key")).toBe(2);
    expect(personalConcurrency({ concurrency: 4 }, "oauth-token")).toBe(4);
  });
});

describe("mineCommand", () => {
  it("names the CLI's subcommand for each harness and auth method, never the harness", () => {
    const cases = [
      [{ id: "c", harness: "claude-code" }, "oauth-token", "auth claude --mine --id c"],
      [
        { id: "s", harness: "agent-sdk" },
        "api-key",
        "auth api-key --provider anthropic --mine --id s",
      ],
      [{ id: "x", harness: "codex" }, "chatgpt-login", "auth codex --mine --id x"],
      [{ id: "x", harness: "codex" }, "access-token", "auth codex --access-token --mine --id x"],
      [{ id: "o", harness: "codex" }, "api-key", "auth api-key --provider openai --mine --id o"],
      [{ id: "g", harness: "grok-build" }, "api-key", "auth grok-build --mine --id g"],
    ] as const;
    for (const [provider, auth, command] of cases) {
      expect(mineCommand(provider, auth)).toBe(`pnpm lgtmoose ${command}`);
    }
  });

  it("names a plan's sign-in before a key when a provider takes both", () => {
    expect(mineAuthMethod({ authMethods: ["api-key", "oauth-token"] })).toBe("oauth-token");
    expect(mineAuthMethod({ authMethods: ["api-key", "chatgpt-login"] })).toBe("chatgpt-login");
    expect(mineAuthMethod({ authMethods: ["api-key"] })).toBe("api-key");
  });
});
