import type { SourceClientStore } from "./clients.js";
import { needsRefresh, SourceAuthError, type SourceClient } from "./oauth.js";
import type { Grant } from "./seal.js";
import type { GrantLookup, GrantStore } from "./store.js";

export interface FreshGrantDeps {
  readonly grants: Pick<GrantStore, "get" | "put">;
  /** The source's OAuth client, as the connect pages registered it. */
  readonly clients: Pick<SourceClientStore, "get">;
  /** Each custom source's MCP server URL, by name: the key its client is stored under. */
  readonly servers: ReadonlyMap<string, URL>;
  /** Trades a grant's refresh token for a new grant (`refreshGrant`). */
  readonly refresh: (client: SourceClient, grant: Grant, now: Date) => Promise<Grant>;
  readonly now: () => Date;
}

/**
 * The grant store as the tool gateway reads it (NIC-1871): a grant whose access token is about to
 * expire (`needsRefresh`) is refreshed with the source's own OAuth client and stored before it is
 * used. Calls that need the same grant at once share one refresh.
 *
 * When the source refuses the refresh, or there is no client to refresh with, the person counts as
 * not connected: the gateway offers them none of the source's tools until they connect again,
 * which replaces the grant. Nothing falls back to anyone else's grant. A refused refresh deletes
 * nothing, so a grant another worker refreshed meanwhile is read again and used.
 *
 * Not covered: two workers that refresh the same grant at the same moment each send its refresh
 * token. A server that rotates refresh tokens refuses the second one; a server that also revokes
 * the grant on reuse then signs the person out, and they connect again.
 */
export function freshGrants(deps: FreshGrantDeps): GrantLookup {
  const running = new Map<string, Promise<Grant | undefined>>();
  return {
    async get(personId, source) {
      const grant = await deps.grants.get(personId, source);
      if (grant === undefined || !needsRefresh(grant, deps.now())) return grant;
      const key = `${personId}\n${source}`;
      const started = running.get(key);
      if (started !== undefined) return started;
      const refreshing = refreshed(deps, personId, source, grant).finally(() => {
        running.delete(key);
      });
      running.set(key, refreshing);
      return refreshing;
    },
  };
}

async function refreshed(
  deps: FreshGrantDeps,
  personId: string,
  source: string,
  grant: Grant,
): Promise<Grant | undefined> {
  const server = deps.servers.get(source);
  const client = server === undefined ? undefined : await deps.clients.get(source, server.href);
  if (client === undefined) {
    console.warn("coworker: a grant needs refreshing and its source has no client", { source });
    return undefined;
  }
  let fresh: Grant;
  try {
    fresh = await deps.refresh(client, grant, deps.now());
  } catch (error) {
    if (!(error instanceof SourceAuthError)) throw error;
    // Another worker may have refreshed it first, which spends the refresh token this one sent.
    const current = await deps.grants.get(personId, source);
    if (
      current !== undefined &&
      current.accessToken !== grant.accessToken &&
      !needsRefresh(current, deps.now())
    ) {
      return current;
    }
    console.warn("coworker: a source refused to refresh a grant; its person must connect again", {
      source,
    });
    return undefined;
  }
  await deps.grants.put(personId, source, fresh);
  return fresh;
}
