import type { SourceClientStore } from "./clients.js";
import {
  hasLapsed,
  needsRefresh,
  SourceAuthError,
  SourceClientError,
  type SourceClient,
} from "./oauth.js";
import { digest } from "./refused.js";
import type { Grant } from "./seal.js";
import type { GrantLookup, GrantStore } from "./store.js";

export interface FreshGrantDeps {
  readonly grants: Pick<GrantStore, "get" | "replace">;
  /** The source's OAuth client, as the connect pages registered it. */
  readonly clients: Pick<SourceClientStore, "get" | "put">;
  /** Each custom source's MCP server URL, by name: the key its client is stored under. */
  readonly servers: ReadonlyMap<string, URL>;
  /** Trades a grant's refresh token for a new grant (`refreshGrant`). */
  readonly refresh: (client: SourceClient, grant: Grant, now: Date) => Promise<Grant>;
  readonly now: () => Date;
}

/**
 * How long a refresh that failed is not tried again. A turn asks for each grant twice, to list its
 * tools and to name the sources that aren't connected, and a sign-in server that hangs would make
 * it wait twice (NIC-2288). Another source's tools may take `SOURCE_TIMEOUT_MS` to list in between.
 */
export const REFRESH_RETRY_MS = 30_000;
/** Only a failure that took at least this long is remembered: trying again after others is cheap. */
export const SLOW_REFRESH_MS = 1_000;

/**
 * The grant store as the tool gateway reads it (NIC-1871): a grant whose access token is about to
 * expire (`needsRefresh`) is refreshed with the source's own OAuth client and stored before it is
 * used. Calls that need the same grant at once share one refresh. The refreshed grant is stored
 * only in place of the one refreshed (`replace`): a grant deleted meanwhile, by a disconnect or a
 * forget, stays deleted, and one replaced by connecting again is kept.
 *
 * When the source refuses the refresh, or there is no client to refresh with, the person counts as
 * not connected. So do they when the grant's access token has expired and it has no refresh token
 * (`hasLapsed`, NIC-1879): the gateway offers them none of the source's tools until they connect again,
 * which replaces the grant. Nothing falls back to anyone else's grant. A refused refresh deletes
 * nothing, so a grant another worker refreshed meanwhile is read again and used.
 *
 * A source that no longer knows the coworker's registration (`SourceClientError`) refuses every
 * refresh with it, so the registration is marked refused, and the next connect registers again
 * (NIC-2148).
 *
 * A refresh that failed for another reason, such as a sign-in server that doesn't answer, throws. When
 * that took `SLOW_REFRESH_MS` or more, the same grant throws again, with no new try, for
 * `REFRESH_RETRY_MS`.
 *
 * Not covered: two workers that refresh the same grant at the same moment each send its refresh
 * token. A server that rotates refresh tokens refuses the second one; a server that also revokes
 * the grant on reuse then signs the person out, and they connect again.
 */
export function freshGrants(deps: FreshGrantDeps): GrantLookup {
  const running = new Map<string, Promise<Grant | undefined>>();
  const failed = new Map<
    string,
    { readonly token: string; readonly until: number; readonly error: unknown }
  >();
  return {
    async get(personId, source) {
      const grant = await deps.grants.get(personId, source);
      if (grant === undefined || hasLapsed(grant, deps.now())) return undefined;
      if (!needsRefresh(grant, deps.now())) return grant;
      const key = `${personId}\n${source}`;
      const started = running.get(key);
      if (started !== undefined) return started;
      const failure = failed.get(key);
      const token = digest(grant.accessToken);
      const from = deps.now().getTime();
      if (failure?.token === token && from < failure.until) throw failure.error;
      const refreshing = refreshed(deps, personId, source, grant)
        .catch((error: unknown) => {
          const at = deps.now().getTime();
          if (at - from >= SLOW_REFRESH_MS) {
            failed.set(key, { token, until: at + REFRESH_RETRY_MS, error });
          }
          throw error;
        })
        .finally(() => {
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
  if (server === undefined || client === undefined) {
    console.warn("coworker: a grant needs refreshing and its source has no client", { source });
    return undefined;
  }
  let fresh: Grant;
  try {
    fresh = await deps.refresh(client, grant, deps.now());
  } catch (error) {
    if (error instanceof SourceClientError) await markRefused(deps, source, server, client);
    // Another worker may have refreshed it first, which spends the refresh token this one sent.
    const current = await usableReplacement(deps, personId, source, grant);
    if (current === undefined) {
      if (!(error instanceof SourceAuthError)) throw error;
      console.warn("coworker: a source refused to refresh a grant; its person must connect again", {
        source,
      });
    }
    return current;
  }
  if (await deps.grants.replace(personId, source, grant, fresh)) return fresh;
  // Deleted or replaced while this refresh ran: use only what is stored now.
  return usableReplacement(deps, personId, source, grant);
}

/**
 * Marks the registration refused, unless a connect has replaced it meanwhile. Never throws: a
 * failure is logged, and the next refused refresh tries again.
 */
async function markRefused(
  deps: FreshGrantDeps,
  source: string,
  server: URL,
  used: SourceClient,
): Promise<void> {
  try {
    const stored = await deps.clients.get(source, server.href);
    if (stored?.client.client_id !== used.client.client_id || stored.refused === true) return;
    await deps.clients.put(source, server.href, { ...stored, refused: true });
  } catch (error) {
    console.warn("coworker: couldn't mark a source's registration as refused", {
      source,
      error: error instanceof Error ? error.name : typeof error,
    });
  }
}

/**
 * The grant stored now, if it took the refreshed one's place and isn't itself about to expire or
 * expired with no refresh token.
 */
async function usableReplacement(
  deps: FreshGrantDeps,
  personId: string,
  source: string,
  grant: Grant,
): Promise<Grant | undefined> {
  const current = await deps.grants.get(personId, source);
  return current !== undefined &&
    current.accessToken !== grant.accessToken &&
    !needsRefresh(current, deps.now()) &&
    !hasLapsed(current, deps.now())
    ? current
    : undefined;
}

/**
 * The named sources this person can't read now: no grant, one the source refused to refresh, or
 * one expired with no refresh token (`freshGrants`). Read one source at a time, in the given order.
 *
 * A source whose grant can't be read now (its token endpoint or the database fails) isn't named:
 * connecting again wouldn't help. The turn goes on, and the gateway offers none of its tools.
 */
export async function unconnectedSources(
  grants: GrantLookup,
  personId: string,
  sources: readonly string[],
): Promise<string[]> {
  const missing: string[] = [];
  for (const source of sources) {
    let grant: Grant | undefined;
    try {
      grant = await grants.get(personId, source);
    } catch (error) {
      // The error's kind only: its message could quote the source's answer (NIC-1678).
      console.warn("coworker: couldn't read a grant to check it", {
        source,
        error: error instanceof Error ? error.name : typeof error,
      });
      continue;
    }
    if (grant === undefined) missing.push(source);
  }
  return missing;
}
