import { personalProviders, type DeployConfig, type ProviderConfig } from "./deploy.js";
import { vertexHost } from "./models.js";

/** Grok Build's API host and the agent hosts its server may assign, for either auth method. */
const GROK_BUILD_HOSTS = [
  "api2.cursor.sh",
  "api5.cursor.sh",
  "agent.api5.cursor.sh",
  "agentn.api5.cursor.sh",
  "agent.us.api5.cursor.sh",
  "agentn.us.api5.cursor.sh",
  "agent.global.api5.cursor.sh",
  "agentn.global.api5.cursor.sh",
] as const;

/**
 * The hosts a provider's CLI talks to, by harness and auth method. Sandbox tasks reach the
 * internet only through the egress proxy, which allows exactly these hosts (plus the config's
 * `extraEgressHosts`), on port 443. Exact names only: the proxy has no wildcards.
 *
 * `{region}` is the deploy region. `{vertex}` is the Vertex AI host for the provider's
 * `vertex.region` (`vertexHost`). Bedrock also needs its control-plane host: Claude Code lists the
 * account's inference profiles there to resolve model IDs
 * (https://code.claude.com/docs/en/amazon-bedrock#cross-region-inference-profile-prefixes).
 */
const PROVIDER_HOSTS: Record<
  ProviderConfig["harness"],
  Partial<Record<ProviderConfig["auth"], readonly string[]>>
> = {
  "claude-code": {
    "oauth-token": ["api.anthropic.com"],
    "api-key": ["api.anthropic.com"],
    bedrock: ["bedrock-runtime.{region}.amazonaws.com", "bedrock.{region}.amazonaws.com"],
    vertex: ["{vertex}", "oauth2.googleapis.com"],
  },
  "agent-sdk": {
    "api-key": ["api.anthropic.com"],
    bedrock: ["bedrock-runtime.{region}.amazonaws.com", "bedrock.{region}.amazonaws.com"],
    vertex: ["{vertex}", "oauth2.googleapis.com"],
  },
  // Codex signed in with ChatGPT uses the ChatGPT backend and refreshes its token with OpenAI's
  // auth service; with an API key it uses the platform API. Check these against the pinned Codex
  // CLI with its adapter (NIC-821).
  codex: {
    "chatgpt-login": ["chatgpt.com", "auth.openai.com"],
    "access-token": ["chatgpt.com", "auth.openai.com"],
    "api-key": ["api.openai.com"],
  },
  // The hosts the CLI used before it became Grok Build. Its default endpoint is still api2.cursor.sh
  // (`agent --help`, 2026.12.10-bbb5732).
  // Its network configuration docs
  // (https://docs.grok.com/build/agents-window/enterprise/network-configuration) name
  // api2.cursor.sh for most API traffic and api5.cursor.sh for agent requests. The CLI fetches its
  // server config from api2.cursor.sh, and Cursor's server assigns the agent host
  // (`agentUrlConfig`) from the list the docs give for firewalls without wildcards, so all of
  // them are allowed. Its Tab (api3, api4, gcpp) and codebase-search (repo42) hosts aren't used
  // by a headless review.
  "grok-build": {
    "api-key": GROK_BUILD_HOSTS,
    "service-account": GROK_BUILD_HOSTS,
  },
};

/**
 * Commercial AWS Bedrock regions supported by multi-tenant cross-region BYO Bedrock AssumeRole
 * (`profile === "cloud"`, NIC-1554). Self-hosted deployments allow only `config.region` unless
 * `extraEgressHosts` adds more.
 */
export const CLOUD_BEDROCK_REGIONS = [
  "af-south-1",
  "ap-east-1",
  "ap-east-2",
  "ap-northeast-1",
  "ap-northeast-2",
  "ap-northeast-3",
  "ap-south-1",
  "ap-south-2",
  "ap-southeast-1",
  "ap-southeast-2",
  "ap-southeast-3",
  "ap-southeast-4",
  "ap-southeast-5",
  "ap-southeast-7",
  "ca-central-1",
  "ca-west-1",
  "eu-central-1",
  "eu-central-2",
  "eu-north-1",
  "eu-south-1",
  "eu-south-2",
  "eu-west-1",
  "eu-west-2",
  "eu-west-3",
  "il-central-1",
  "me-central-1",
  "me-south-1",
  "mx-central-1",
  "sa-east-1",
  "us-east-1",
  "us-east-2",
  "us-west-1",
  "us-west-2",
] as const;

/**
 * The hosts one provider needs, with the region filled in. A personal provider needs those of
 * every auth method its people may store (`authMethods`).
 */
export function providerEgressHosts(provider: ProviderConfig, region: string): string[] {
  const auths = provider.credentials === "personal" ? provider.authMethods : [provider.auth];
  const hosts = auths.flatMap((auth) => PROVIDER_HOSTS[provider.harness][auth] ?? []);
  const vertex = vertexHost(provider.vertex?.region ?? "global");
  return hosts.map((host) => host.replace("{region}", region).replace("{vertex}", vertex));
}

/**
 * Every host sandbox tasks may reach through the egress proxy: the model APIs of the enabled
 * providers, those of the personal providers (`credentials: "personal"`, or the deprecated
 * `personalCredentials`) for every auth method they allow, and
 * the config's `extraEgressHosts`, deduplicated and sorted. GitHub and everything else is refused.
 * When `profile === "cloud"`, Bedrock providers allow commercial AWS Bedrock regions for
 * cross-region tenant BYO AssumeRole (`CLOUD_BEDROCK_REGIONS`).
 */
export function egressAllowlist(
  config: Pick<DeployConfig, "providers" | "region" | "extraEgressHosts"> &
    Partial<Pick<DeployConfig, "personalCredentials" | "profile">>,
): string[] {
  const hosts = new Set<string>();
  // The deployment's providers and its personal ones, the deprecated personal Claude one too.
  const providers =
    config.personalCredentials === undefined
      ? config.providers
      : [
          ...config.providers,
          ...personalProviders({ ...config, personalCredentials: config.personalCredentials }),
        ];
  const bedrockRegions =
    config.profile === "cloud" ? new Set([config.region, ...CLOUD_BEDROCK_REGIONS]) : undefined;
  for (const provider of providers) {
    if (bedrockRegions !== undefined && provider.auth === "bedrock") {
      for (const region of bedrockRegions) {
        for (const host of providerEgressHosts(provider, region)) hosts.add(host);
      }
    } else {
      for (const host of providerEgressHosts(provider, config.region)) hosts.add(host);
    }
  }
  for (const host of config.extraEgressHosts) hosts.add(host);
  return [...hosts].sort();
}
