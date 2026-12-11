import type { LabelledField, Principal, Source } from "../contracts/index.js";
import type { ToolSource } from "./gateway.js";
import { connectHttp, createMcpSource } from "./mcp-source.js";

/**
 * The first labels (v0): a whole tool result is one field, readable by the asker alone and
 * untrusted. Under the policy, tool data then reaches the asker by DM and never a shared thread,
 * and its text never steers the model. Labels per field and per team replace this once the
 * audience check can resolve source access (NIC-1426).
 */
export function askerOnly(source: Source) {
  return (principal: Principal, _tool: string, result: unknown): readonly LabelledField[] => [
    {
      path: "",
      value: result,
      label: {
        source,
        readers: { kind: "people", personIds: [principal.personId] },
        trusted: false,
      },
    },
  ];
}

/**
 * Tools never offered or called, whatever a run lists, by gateway name (NIC-1425): Sentry's
 * replay, attachment and user-report tools, and its generic fetcher, which takes a replay's URL or
 * id. A tool that returns cardholder data is added here when a source has one.
 *
 * Not covered, because the tools that return them are Sentry's core issue and search tools: user
 * feedback that Sentry files as issues; replays linked from an issue (`get_issue_details`); and
 * replay ids in event search results.
 */
export const EXCLUDED_TOOLS: readonly string[] = [
  "sentry__get_replay_details",
  "sentry__search_replays",
  "sentry__get_event_attachment",
  "sentry__get_issue_user_reports",
  "sentry__get_sentry_resource",
];

/** A source the coworker reads with the team's own read-only token. */
export interface TeamSourceConfig {
  readonly name: Extract<Source, "github" | "linear" | "sentry">;
  /** The server's Streamable HTTP endpoint. */
  readonly url: URL;
  /** The team's read-only token, sent as a bearer token. */
  readonly token: string;
}

/** How long one request to a source may take. */
export const SOURCE_TIMEOUT_MS = 30_000;

/**
 * MCP sources read with the team's token: every person's calls use the same credential, so their
 * results are labelled for the asker alone (`askerOnly`). Partake uses each person's own grant
 * and is not one of these.
 */
export function teamSources(configs: readonly TeamSourceConfig[]): ToolSource[] {
  const names = new Set<string>();
  return configs.map((config) => {
    if (names.has(config.name)) throw new Error(`The source ${config.name} is configured twice.`);
    names.add(config.name);
    return createMcpSource({
      name: config.name,
      connect: () =>
        connectHttp({
          url: config.url,
          headers: { authorization: `Bearer ${config.token}` },
          timeoutMs: SOURCE_TIMEOUT_MS,
        }),
      label: askerOnly(config.name),
    });
  });
}
