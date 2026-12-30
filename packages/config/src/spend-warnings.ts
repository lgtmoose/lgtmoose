import type { AccessPolicy } from "./deploy.js";
import { payerOf } from "./payer.js";
import type { RuntimeProvider, RuntimeSettingKey } from "./runtime-settings.js";

/** A setting that can let the deployment's own spend grow unseen (NIC-2606). */
export interface SpendWarning {
  /** The setting it's about. */
  key: RuntimeSettingKey;
  /** What to tell the owner. */
  message: string;
}

/** Each access value that sends a personal deployment's reviews to the shared providers. */
const TO_SHARED = [
  ["whenMissing", "notify", "for an author with no credential of their own"],
  ["whenLimited", "shared", "whose author's own credential hit a limit or was refused"],
  ["bots", "shared", "of pull requests from bots and forks"],
] as const;

/**
 * What to tell an owner about spend, when a shared provider is billed for use (`payerOf`: not a
 * person's plan): that no monthly cap is set, and each `access` setting that sends reviews from
 * people's own credentials to it. `deployFile`: the settings are the deploy config's alone, so a
 * cap may still be set with `lgtmoose settings`. `cloud`: with several tenants, that one caps only
 * the organization that set it. `runtimeCapOnly`: a monthly cap in `config` is a runtime setting's,
 * and the deploy config has none, so no alarm watches the cap (NIC-2609).
 */
export function spendWarnings(
  config: {
    budgets: { monthlyUsd?: number | undefined };
    access?: AccessPolicy | undefined;
    providers: Readonly<Record<string, RuntimeProvider>>;
  },
  options: { deployFile?: boolean; cloud?: boolean; runtimeCapOnly?: boolean } = {},
): SpendWarning[] {
  const providers = Object.entries(config.providers);
  const billed = providers.flatMap(([id, provider]) => {
    const payer = payerOf(provider);
    return provider.credentials === "personal" || payer.key === "plan"
      ? []
      : [`${id} (${payer.label})`];
  });
  if (billed.length === 0) return [];
  const personal = providers.some(([, provider]) => provider.credentials === "personal");
  const runtimeCap =
    options.cloud === true
      ? "creates no alarm, and with several tenants caps only that organization's spend"
      : "caps spend, but creates no alarm";
  const none =
    options.deployFile === true
      ? `There's none in the deploy config, so nothing stops reviews as the whole deployment's spend grows, and the only alarm is for a sudden rise in a day's spend. Set budgets.monthlyUsd there and deploy again. One set only with \`lgtmoose settings\` ${runtimeCap}.`
      : "None is set, so nothing stops reviews as the whole deployment's spend grows, and the only alarm, on AWS, is for a sudden rise in a day's spend. Set budgets.monthlyUsd in the deploy config and deploy: on AWS, that creates its alarms too. As a runtime setting, it caps spend but creates no alarm.";
  let cap: string | undefined;
  if (config.budgets.monthlyUsd === undefined) cap = none;
  else if (options.runtimeCapOnly === true) {
    cap =
      "It's set only as a runtime setting, which caps spend but creates no alarm. On AWS, set budgets.monthlyUsd in the deploy config too and deploy, to be warned before reviews stop.";
  }
  return [
    ...(cap === undefined
      ? []
      : [{ key: "budgets.monthlyUsd" as const, message: `Monthly spend cap: ${cap}` }]),
    ...TO_SHARED.flatMap(([setting, value, which]) =>
      personal && config.access?.[setting] === value
        ? [
            {
              key: `access.${setting}` as const,
              message: `access.${setting} is "${value}": reviews ${which} can run on ${billed.join(", ")}.`,
            },
          ]
        : [],
    ),
  ];
}
