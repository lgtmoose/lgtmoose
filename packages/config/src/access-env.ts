import { z } from "zod";
import { deployConfigSchema, personalProviders, type DeployConfig } from "./deploy.js";

/**
 * The environment variable that tells the control task and the reconciler about a deployment's
 * providers and its access block, for the access gate (`chainFor`). Set only when a provider is
 * `credentials: "personal"`: the deprecated `personalCredentials.claude` keeps its own
 * `LGTMOOSE_PERSONAL_CLAUDE`, and a deployment with neither has no gate.
 */
export const ACCESS_ENV = "LGTMOOSE_ACCESS";

/** What `chainFor` reads of the deploy config. */
export type AccessConfig = Pick<DeployConfig, "providers" | "personalCredentials" | "access">;

/**
 * `ACCESS_ENV` for a deploy config: each provider's id, harness, credentials and auth methods (no
 * models, nothing secret), and the access block. Empty with no provider marked personal.
 */
export function accessEnvironment(
  config: Pick<DeployConfig, "providers" | "access">,
): Record<string, string> {
  if (!config.providers.some((provider) => provider.credentials === "personal")) return {};
  return {
    [ACCESS_ENV]: JSON.stringify({
      providers: config.providers.map((provider) => ({
        id: provider.id,
        harness: provider.harness,
        credentials: provider.credentials,
        auth: provider.authMethods,
      })),
      ...(config.access === undefined ? {} : { access: config.access }),
    }),
  };
}

const accessEnvSchema = z.object({
  providers: deployConfigSchema.shape.providers,
  access: deployConfigSchema.shape.access,
});

/**
 * Reads `ACCESS_ENV` back, checked as the deploy config checks it. Undefined when it's unset or
 * empty, or names no personal provider. A value that doesn't parse throws, so a task with a
 * broken setting fails at start rather than reviewing without its gate.
 */
export function readAccessEnvironment(value: string | undefined): AccessConfig | undefined {
  const text = value?.trim() ?? "";
  if (text === "") return undefined;
  const parsed = accessEnvSchema.safeParse(JSON.parse(text));
  if (!parsed.success) throw new Error(`${ACCESS_ENV} isn't a valid access setting.`);
  const config: AccessConfig = {
    providers: parsed.data.providers,
    personalCredentials: { claude: false, concurrency: 2 },
    ...(parsed.data.access === undefined ? {} : { access: parsed.data.access }),
  };
  return personalProviders(config).length === 0 ? undefined : config;
}
