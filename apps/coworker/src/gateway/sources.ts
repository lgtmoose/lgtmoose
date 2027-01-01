import type { LabelledField, Principal, Source } from "../contracts/index.js";
import type { ToolSource } from "./gateway.js";
import type { GrantLookup, RefusableGrantLookup } from "../grants/index.js";
import {
  connectHttp,
  createMcpSource,
  isUnauthorized,
  type HttpConnectionOptions,
  type McpConnection,
} from "./mcp-source.js";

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
  /** The team's read-only token, sent as a bearer token. Undefined, the source isn't read. */
  readonly token?: string;
  /**
   * The team's token for writes (NIC-1898), sent as a bearer token only when an approved write
   * runs (`teamWriters`), never on a read. Undefined, the source's writes can't run.
   */
  readonly writeToken?: string;
}

/** Thrown when a source answers the team's token with 401: an admin must replace it (NIC-2686). */
export class TeamTokenRefusedError extends Error {
  /** As the 401 it stands for has it, for the log. */
  readonly code = 401;
  constructor(readonly source: string) {
    super(`${source} refused the team's token.`);
    this.name = "TeamTokenRefusedError";
  }
}

/** A connection with the team's token, whose 401s, at any request, throw `TeamTokenRefusedError`. */
async function connectAsTeam(
  { name, url }: TeamSourceConfig,
  token: string,
  connect: Connect,
): Promise<McpConnection> {
  const refused = (error: unknown): never => {
    throw isUnauthorized(error) ? new TeamTokenRefusedError(name) : error;
  };
  const headers = { authorization: `Bearer ${token}` };
  const connection = await connect({ url, headers, timeoutMs: SOURCE_TIMEOUT_MS }).catch(refused);
  return {
    listTools: (cursor) => connection.listTools(cursor).catch(refused),
    callTool: (tool, args, meta) => connection.callTool(tool, args, meta).catch(refused),
    close: () => connection.close(),
  };
}

type Connect = (options: HttpConnectionOptions) => Promise<McpConnection>;

/** How long one request to a source may take. */
export const SOURCE_TIMEOUT_MS = 30_000;

/**
 * MCP sources read with the team's token: every person's calls use the same credential, so their
 * results are labelled for the asker alone (`askerOnly`). Custom sources use each person's own
 * sign-in instead (`personalSources`).
 */
export function teamSources(
  configs: readonly TeamSourceConfig[],
  connect: Connect = connectHttp,
): ToolSource[] {
  const names = new Set<string>();
  return configs.flatMap((config) => {
    if (names.has(config.name)) throw new Error(`The source ${config.name} is configured twice.`);
    names.add(config.name);
    const { token } = config;
    if (token === undefined) return [];
    return createMcpSource({
      name: config.name,
      connect: () => connectAsTeam(config, token, connect),
      label: askerOnly(config.name),
    });
  });
}

/**
 * How to open a write connection to each team source that has a write token (NIC-1898), by the
 * source's name. Only an approved write uses one; a source without a write token isn't here.
 */
export function teamWriters(
  configs: readonly TeamSourceConfig[],
  connect: Connect = connectHttp,
): ReadonlyMap<string, () => Promise<McpConnection>> {
  const writers = new Map<string, () => Promise<McpConnection>>();
  for (const config of configs) {
    const { writeToken } = config;
    if (writeToken === undefined) continue;
    writers.set(config.name, () => connectAsTeam(config, writeToken, connect));
  }
  return writers;
}

/** A custom MCP source (NIC-1871): each person reads it with their own sign-in. */
export interface PersonalSourceConfig {
  /** The name the team gave it, the prefix of its tools' gateway names. */
  readonly name: string;
  /** The server's Streamable HTTP endpoint. */
  readonly url: URL;
}

/** Thrown when the asker hasn't connected the source: nothing is sent to the server. */
export class NotConnectedError extends Error {
  constructor(readonly source: string) {
    super(`The asker hasn't connected ${source}.`);
    this.name = "NotConnectedError";
  }
}

/**
 * Custom MCP sources, each read with the asker's own grant, looked up at every call (NIC-1871).
 * There is no shared credential: for a person who hasn't connected a source, listing its tools and
 * calling one throw `NotConnectedError` before anything reaches the server. A grant is never sent for
 * anyone but its own person, asking from the Slack account that connected it. Results are labelled for the asker alone (`askerOnly`).
 *
 * Refreshing is the lookup's job (`freshGrants`): a grant it can't refresh comes back missing, so
 * the person counts as not connected. So does one whose access token the source answered with 401
 * (NIC-1881), once the lookup has heard of it (`refusableGrants`): the call that got the 401 fails
 * as not connected, and later ones send nothing.
 */
export function personalSources(
  configs: readonly PersonalSourceConfig[],
  grants: GrantLookup & Partial<Pick<RefusableGrantLookup, "refused">>,
  connect: (options: HttpConnectionOptions) => Promise<McpConnection> = connectHttp,
): ToolSource[] {
  const names = new Set<string>();
  return configs.map((config) => {
    if (names.has(config.name)) throw new Error(`The source ${config.name} is configured twice.`);
    names.add(config.name);
    return createMcpSource({
      name: config.name,
      connect: async (principal) => {
        const stored = () => grants.get(principal.personId, config.name, principal.chat.userId);
        const grant = await stored();
        if (grant === undefined) throw new NotConnectedError(config.name);
        // A 401, when connecting or on any request after, means the source refused this sign-in.
        const refused = async (error: unknown): Promise<never> => {
          if (!isUnauthorized(error)) throw error;
          grants.refused?.(principal.personId, config.name, grant.accessToken);
          // Refreshed or connected again since: only this call's token is out of date. When that
          // can't be read, the 401 stands.
          const held = await stored().catch((): undefined => undefined);
          if (held !== undefined && held.accessToken !== grant.accessToken) throw error;
          console.warn(
            "coworker: a custom source refused a person's sign-in; they must connect again",
            {
              source: config.name,
            },
          );
          throw new NotConnectedError(config.name);
        };
        let connection: McpConnection;
        try {
          connection = await connect({
            url: config.url,
            headers: { authorization: `Bearer ${grant.accessToken}` },
            timeoutMs: SOURCE_TIMEOUT_MS,
          });
        } catch (error) {
          return refused(error);
        }
        return {
          listTools: (cursor) => connection.listTools(cursor).catch(refused),
          callTool: (name, args) => connection.callTool(name, args).catch(refused),
          close: () => connection.close(),
        };
      },
      label: askerOnly(config.name),
    });
  });
}
