import { describe, expect, it } from "vitest";
import { ACCESS_ENV, accessEnvironment, readAccessEnvironment } from "./access-env.js";
import { chainFor, parseDeployConfig } from "./deploy.js";

describe("access environment", () => {
  const config = parseDeployConfig({
    allowedOrgs: ["lgtmoose"],
    providers: [
      {
        id: "claude",
        harness: "claude-code",
        credentials: "personal",
        auth: ["oauth-token", "api-key"],
      },
      { id: "bedrock", harness: "claude-code", auth: "bedrock" },
    ],
    access: { whenMissing: "notify" },
  });

  it("round-trips what chainFor needs", () => {
    const env = accessEnvironment(config);
    const read = readAccessEnvironment(env[ACCESS_ENV]);
    expect(read?.providers.map((p) => [p.id, p.credentials, p.authMethods])).toEqual([
      ["claude", "personal", ["oauth-token", "api-key"]],
      ["bedrock", "shared", ["bedrock"]],
    ]);
    const author = { kind: "person", userId: 7, stored: [] } as const;
    expect(chainFor(read!, author)).toEqual(chainFor(config, author));
  });

  it("is unset without a personal provider, and refuses a broken value", () => {
    const plain = parseDeployConfig({
      allowedOrgs: ["lgtmoose"],
      providers: [{ id: "bedrock", harness: "claude-code", auth: "bedrock" }],
    });
    expect(accessEnvironment(plain)).toEqual({});
    expect(readAccessEnvironment(undefined)).toBeUndefined();
    expect(readAccessEnvironment(" ")).toBeUndefined();
    expect(() => readAccessEnvironment('{"providers":[{"id":"x"}]}')).toThrow(ACCESS_ENV);
  });
});
