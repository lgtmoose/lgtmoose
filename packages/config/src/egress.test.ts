import { describe, expect, it } from "vitest";
import { isGitHubHost, parseDeployConfig } from "./deploy.js";
import { egressAllowlist } from "./egress.js";

const base = { allowedOrgs: ["acme"], region: "eu-west-2" };

describe("egressAllowlist", () => {
  it("lists the model APIs of the enabled providers, sorted and deduplicated", () => {
    const config = parseDeployConfig({
      ...base,
      providers: [
        { id: "claude", harness: "claude-code", auth: "oauth-token" },
        { id: "sdk", harness: "agent-sdk", auth: "api-key" },
        { id: "codex", harness: "codex", auth: "chatgpt-login" },
      ],
    });
    expect(egressAllowlist(config)).toEqual([
      "api.anthropic.com",
      "auth.openai.com",
      "chatgpt.com",
    ]);
  });

  it("fills in the region for Bedrock", () => {
    const config = parseDeployConfig({
      ...base,
      providers: [{ id: "bedrock", harness: "claude-code", auth: "bedrock" }],
    });
    expect(egressAllowlist(config)).toEqual([
      "bedrock-runtime.eu-west-2.amazonaws.com",
      "bedrock.eu-west-2.amazonaws.com",
    ]);
  });

  it("uses the Vertex host for the provider's region", () => {
    const hosts = (region?: string) =>
      egressAllowlist(
        parseDeployConfig({
          ...base,
          providers: [
            {
              id: "vertex",
              harness: "agent-sdk",
              auth: "vertex",
              ...(region === undefined ? {} : { vertex: { region } }),
            },
          ],
        }),
      );
    expect(hosts()).toEqual(["aiplatform.googleapis.com", "oauth2.googleapis.com"]);
    expect(hosts("eu")).toEqual(["aiplatform.eu.rep.googleapis.com", "oauth2.googleapis.com"]);
    expect(hosts("us-east5")).toEqual([
      "oauth2.googleapis.com",
      "us-east5-aiplatform.googleapis.com",
    ]);
  });

  it("adds extraEgressHosts", () => {
    const config = parseDeployConfig({
      ...base,
      providers: [{ id: "vertex", harness: "claude-code", auth: "vertex" }],
      extraEgressHosts: ["us-east5-aiplatform.googleapis.com", "aiplatform.googleapis.com"],
    });
    expect(egressAllowlist(config)).toEqual([
      "aiplatform.googleapis.com",
      "oauth2.googleapis.com",
      "us-east5-aiplatform.googleapis.com",
    ]);
  });

  it.each(["service-account", "api-key"])(
    "allows Grok Build's API host and every documented agent host for a grok-build provider (%s)",
    (auth) => {
      const config = parseDeployConfig({
        ...base,
        providers: [{ id: "c", harness: "grok-build", auth }],
      });
      expect(egressAllowlist(config)).toEqual([
        "agent.api5.cursor.sh",
        "agent.global.api5.cursor.sh",
        "agent.us.api5.cursor.sh",
        "agentn.api5.cursor.sh",
        "agentn.global.api5.cursor.sh",
        "agentn.us.api5.cursor.sh",
        "api2.cursor.sh",
        "api5.cursor.sh",
      ]);
    },
  );

  it("never includes GitHub", () => {
    const config = parseDeployConfig({
      ...base,
      providers: [
        { id: "a", harness: "claude-code", auth: "api-key" },
        { id: "b", harness: "codex", auth: "api-key" },
        { id: "c", harness: "grok-build", auth: "api-key" },
      ],
    });
    expect(egressAllowlist(config).some((host) => host.includes("github"))).toBe(false);
  });

  it.each([
    "github.com",
    "api.github.com",
    "raw.githubusercontent.com",
    "uploads.github.com",
    "acme.ghe.com",
  ])(
    "refuses %s in extraEgressHosts, so the sandbox can never be let through to GitHub",
    (host) => {
      expect(() => parseDeployConfig({ ...base, extraEgressHosts: [host] })).toThrow(/GitHub/);
    },
  );

  it("tells GitHub's hosts from lookalikes", () => {
    expect(isGitHubHost("API.GitHub.com.")).toBe(true);
    expect(isGitHubHost("notgithub.com")).toBe(false);
    expect(isGitHubHost("github.example.com")).toBe(false);
  });

  it("allows commercial Bedrock regions in cloud profile only when a bedrock provider is enabled", () => {
    const cloudBedrock = parseDeployConfig({
      profile: "cloud",
      region: "us-east-1",
      providers: [
        { id: "claude", harness: "claude-code", auth: "api-key" },
        { id: "bedrock", harness: "claude-code", auth: "bedrock" },
      ],
    });
    const allow = egressAllowlist(cloudBedrock);
    expect(allow).toContain("api.anthropic.com");
    expect(allow).toContain("bedrock-runtime.us-east-1.amazonaws.com");
    expect(allow).toContain("bedrock-runtime.us-west-2.amazonaws.com");
    expect(allow).toContain("bedrock.eu-west-1.amazonaws.com");
    expect(allow.some((h) => h.includes("github"))).toBe(false);

    // Cloud profile without Bedrock adds no Bedrock hosts.
    const cloudNoBedrock = parseDeployConfig({
      profile: "cloud",
      region: "us-east-1",
      providers: [{ id: "claude", harness: "claude-code", auth: "api-key" }],
    });
    expect(egressAllowlist(cloudNoBedrock)).toEqual(["api.anthropic.com"]);

    // Self-hosted stays strictly scoped to config.region.
    const selfHosted = parseDeployConfig({
      ...base,
      providers: [{ id: "bedrock", harness: "claude-code", auth: "bedrock" }],
    });
    expect(egressAllowlist(selfHosted)).toEqual([
      "bedrock-runtime.eu-west-2.amazonaws.com",
      "bedrock.eu-west-2.amazonaws.com",
    ]);
  });
});
