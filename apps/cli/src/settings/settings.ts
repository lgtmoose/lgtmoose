import { parseArgs } from "node:util";
import { STACK_NAMES } from "@lgtmoose/config";
import { plainLine } from "@lgtmoose/core";
import { z } from "zod";
import { errorMessage } from "../errors.js";
import {
  UsageError,
  call,
  dashboardUrl,
  terminalSafeJson,
  type CommandResult,
  type FindingsDeps,
} from "../findings/findings.js";
import { CLI } from "../paths.js";

export const SETTINGS_HELP = `Usage:
  ${CLI} settings list [--format text|json]
  ${CLI} settings get <key>
  ${CLI} settings set <key> <value>
  ${CLI} settings unset <key>

Runtime settings (budgets, shadow mode, the reply and explain limits, the push wait, the
reconciler's lookback, the feedback, learnings and ticket limits, each provider's model, effort
and thinking cap per tier, the access policy, the command aliases and the batch stagger), changed
without a redeploy, through the deployment's dashboard API. The deploy config stays the default; a
value set here overrides it until it's unset. Work that starts after the change uses it (the next
review step, comment, push or reconcile run; for a provider setting, the next batch; for the
stagger, the next review); work already running doesn't.

  list          Every runtime setting: its value, and whether it comes from the deploy config
                (file) or was set here (database). For an owner, then each override that's
                ignored, with why (its provider left the deploy config, say): unset removes it.
  get <key>     One setting, with its default and what it does.
  set <k> <v>   Override a setting. <value> is JSON: 250, 0.5, false, a quoted string such
                as '"opus"', or a list such as '["lgtmoose"]'. It's checked against the deploy
                config's schema and rules, and refused if invalid.
  unset <key>   Remove the override: the deploy config's value applies again.

set and unset warn when the change causes a billed provider's tier to run a model whose name
doesn't say it's a Haiku, Sonnet or Opus one (the families with a default price), with no
budgets.prices.<tier> of its own: set that tier's price, or the spend caps count it wrongly. On
LGTMoose Cloud only the deployment sets prices, so budgets.prices.* is refused there. A warning
the change didn't cause isn't repeated here; the dashboard shows it.

On LGTMoose Cloud only the deployment sets the push wait too, so reviewDebounceSeconds is refused.

A provider's settings are providers.<id>.<models|effort|thinkingTokens>.<fast|standard|deep>,
with <id> as in the deploy config's providers. Adding a provider, or changing its harness, auth
or credentials, takes a redeploy; so do a Bedrock or Vertex provider's models. For example:

  ${CLI} settings set providers.claude.models.standard '"claude-sonnet-5"'
  ${CLI} settings set providers.claude.effort.deep '"max"'
  ${CLI} settings set providers.claude.thinkingTokens.fast 4096
  ${CLI} settings unset providers.claude.models.standard

The access policy (with providers marked personal) is access.<whenMissing|whenLimited|bots>, and
a value that sends PRs to the shared providers is refused when there are none. Which provider
each role starts on (roles) takes a redeploy. For example:

  ${CLI} settings set access.whenMissing '"notify"'
  ${CLI} settings set commandAliases '["lgtmoose"]'
  ${CLI} settings set batchStaggerSeconds 0

Reading needs membership of an allowed org; changing needs an owner of one. Every change is
logged with who made it and the old and new value.

Your GitHub token comes from GITHUB_TOKEN, GH_TOKEN or \`gh auth token\`, and must be able to read
your org membership: \`gh auth token\` can, or a classic token with read:org. set and unset also
need a classic or OAuth token with the admin:org or write:org scope (\`gh auth refresh --scopes
write:org\` adds it); a fine-grained token can't change settings.

If a later release refuses a stored override, list fails and names it: unset it, which always
works.

Options:
  --format <f>   list: text (default) or json
  --org <login>  The GitHub organization whose settings to read or change. Needed on LGTMoose
                 Cloud, where each has its own; refused on a deployment with one set of settings.
  --url <url>    The dashboard's URL. Default: LGTMOOSE_DASHBOARD_URL, or the deployed
                 ${STACK_NAMES.dashboard} stack's output (docker compose: http://localhost:<port>)
  -h, --help
`;

const settingSchema = z.object({
  key: z.string(),
  value: z.unknown(),
  source: z.enum(["file", "database"]),
  default: z.unknown().optional(),
  description: z.string().optional(),
  updatedBy: z.string().optional(),
  updatedAt: z.string().optional(),
});
/** A stored override that applies to nothing (NIC-1474), and why. */
const ignoredSchema = z.object({
  key: z.string(),
  value: z.unknown(),
  reason: z.string(),
  updatedBy: z.string().optional(),
  updatedAt: z.string().optional(),
});

/** `ignored` only for an owner; an older dashboard sends none. */
const listReply = z.object({
  settings: z.array(settingSchema),
  ignored: z.array(ignoredSchema).optional(),
});

const createdWarnings = z
  .array(z.object({ message: z.string(), created: z.boolean().optional() }))
  .optional();

/**
 * A change's answer: the setting, and the billed tiers priced for another model (NIC-1501),
 * with what to know about spend (NIC-2606), `created` for the ones this change caused. An older dashboard sends none.
 */
const changeReply = settingSchema.extend({
  priceWarnings: createdWarnings,
  spendWarnings: createdWarnings,
});

/** A change's answer as the CLI prints it: the setting, then a warning per tier it mispriced and per spend risk. */
function changed(reply: z.infer<typeof changeReply>): CommandResult {
  const warnings = [...(reply.priceWarnings ?? []), ...(reply.spendWarnings ?? [])]
    .filter((warning) => warning.created === true)
    .map((warning) => `Warning: ${plainLine(warning.message)}\n`);
  return { exitCode: 0, stdout: `${line(reply)}\n`, stderr: warnings.join("") };
}

type Setting = z.infer<typeof settingSchema>;

/** A value as one terminal-safe line: JSON, `unset` for none. */
const shown = (value: unknown) =>
  value === null || value === undefined ? "unset" : plainLine(JSON.stringify(value));

function line(setting: Setting): string {
  const by = setting.updatedBy === undefined ? "" : ` by ${plainLine(setting.updatedBy)}`;
  return `${plainLine(setting.key)} = ${shown(setting.value)} (${setting.source}${by})`;
}

function ignoredLine(override: z.infer<typeof ignoredSchema>): string {
  const by = override.updatedBy === undefined ? "" : `; set by ${plainLine(override.updatedBy)}`;
  return `${plainLine(override.key)} = ${shown(override.value)} (ignored: ${plainLine(override.reason)}${by})`;
}

async function listAll(
  deps: FindingsDeps,
  base: string,
  query: string,
): Promise<z.infer<typeof listReply>> {
  const path = `/api/settings${query}`;
  const reply = listReply.safeParse(await call(deps, base, path, { method: "GET" }));
  if (!reply.success) throw new Error("The dashboard's settings reply wasn't understood.");
  return reply.data;
}

function keyPath(key: string, query: string): string {
  if (!/^[A-Za-z0-9.-]{1,200}$/.test(key)) throw new UsageError(`Not a setting key: ${key}`);
  return `/api/settings/${key}${query}`;
}

async function settings(
  deps: FindingsDeps,
  action: string,
  args: readonly string[],
  values: { format?: string; org?: string; url?: string },
): Promise<CommandResult> {
  const base = await dashboardUrl(deps, values.url);
  // As given: the dashboard refuses one that isn't a login.
  const query = values.org === undefined ? "" : `?org=${encodeURIComponent(values.org)}`;
  const [key, value] = args;
  const want = (count: number) => {
    if (args.length !== count) throw new UsageError(`Wrong arguments: see ${CLI} settings --help.`);
  };
  switch (action) {
    case "list": {
      want(0);
      const format = values.format ?? "text";
      if (format !== "text" && format !== "json") throw new UsageError("--format is text or json.");
      const all = await listAll(deps, base, query);
      if (format === "json") {
        return {
          exitCode: 0,
          stdout: `${terminalSafeJson(JSON.stringify(all, null, 2))}\n`,
          stderr: "",
        };
      }
      const lines = [...all.settings.map(line), ...(all.ignored ?? []).map(ignoredLine)];
      return { exitCode: 0, stdout: `${lines.join("\n")}\n`, stderr: "" };
    }
    case "get": {
      want(1);
      const found = (await listAll(deps, base, query)).settings.find(
        (setting) => setting.key === key,
      );
      if (found === undefined) throw new UsageError(`No runtime setting ${key}.`);
      const lines = [
        line(found),
        `default: ${shown(found.default)}`,
        ...(found.description === undefined ? [] : [plainLine(found.description)]),
      ];
      return { exitCode: 0, stdout: `${lines.join("\n")}\n`, stderr: "" };
    }
    case "set": {
      want(2);
      let parsed: unknown;
      try {
        parsed = JSON.parse(value ?? "");
      } catch {
        throw new UsageError(`The value must be JSON, such as 250: ${value}`);
      }
      const path = keyPath(key ?? "", query);
      return changed(
        changeReply.parse(await call(deps, base, path, { method: "PUT", body: { value: parsed } })),
      );
    }
    case "unset": {
      want(1);
      return changed(
        changeReply.parse(await call(deps, base, keyPath(key ?? "", query), { method: "DELETE" })),
      );
    }
    default:
      throw new UsageError(`Unknown: settings ${action}. See ${CLI} settings --help.`);
  }
}

export async function runSettings(
  argv: readonly string[],
  getDeps: () => Promise<FindingsDeps>,
): Promise<CommandResult> {
  let parsed;
  try {
    parsed = parseArgs({
      args: [...argv],
      strict: true,
      allowPositionals: true,
      options: {
        format: { type: "string" },
        org: { type: "string" },
        url: { type: "string" },
        help: { type: "boolean", short: "h" },
      },
    });
  } catch (error) {
    return { exitCode: 1, stdout: "", stderr: `${errorMessage(error)}\n\n${SETTINGS_HELP}` };
  }
  const { values, positionals } = parsed;
  const [action, ...args] = positionals;
  if (values.help === true || action === undefined) {
    return { exitCode: 0, stdout: SETTINGS_HELP, stderr: "" };
  }
  try {
    return await settings(await getDeps(), action, args, values);
  } catch (error) {
    return { exitCode: 1, stdout: "", stderr: `${errorMessage(error)}\n` };
  }
}
