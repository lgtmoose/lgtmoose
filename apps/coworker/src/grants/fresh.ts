import { setTimeout } from "node:timers/promises";

import type { Principal } from "../contracts/index.js";
import type { SourceClientStore } from "./clients.js";
import {
  hasLapsed,
  needsRefresh,
  RefreshUnansweredError,
  SourceAuthError,
  SourceClientError,
  type SourceClient,
} from "./oauth.js";
import { digest } from "./refused.js";
import type { Grant } from "./seal.js";
import { sameGrant, type GrantLookup, type GrantStore } from "./store.js";

export interface FreshGrantDeps {
  readonly grants: Pick<GrantStore, "get" | "replace" | "claimRefresh" | "releaseRefresh">;
  /** The source's OAuth client, as the connect pages registered it. */
  readonly clients: Pick<SourceClientStore, "get" | "put">;
  /** Each custom source's MCP server URL, by name: the key its client is stored under. */
  readonly servers: ReadonlyMap<string, URL>;
  /** Trades a grant's refresh token for a new grant (`refreshGrant`). */
  readonly refresh: (client: SourceClient, grant: Grant, now: Date) => Promise<Grant>;
  readonly now: () => Date;
  /** Waits this many milliseconds; a test passes its own. */
  readonly wait?: (ms: number) => Promise<unknown>;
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
 * How long one worker has a refresh to itself: longer than the refresh (`OAUTH_TIMEOUT_MS`) and
 * storing its grant, on a slow database, may take.
 */
export const REFRESH_CLAIM_SECONDS = 30;
/** How long a worker waits for another's refresh of the same grant, looking this often. */
export const REFRESH_WAIT_MS = 5_000;
export const REFRESH_POLL_MS = 250;
/**
 * The waits before storing a refreshed grant is tried again (NIC-2600): the refresh may have spent
 * the stored refresh token, so losing the new one would disconnect the person. No try starts later
 * than `STORE_TRY_MS` after the claim was asked for: one takes at most 17 seconds (the two
 * queries of `replace`, each with a connection, by the limits in `deployed.ts`), so the last ends
 * within the claim.
 */
const STORE_RETRY_MS = [500, 1000, 2000, 4000];
const STORE_TRY_MS = 12_000;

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
 * nothing, so a grant stored meanwhile is read again and used.
 *
 * A source that no longer knows the coworker's registration (`SourceClientError`) refuses every
 * refresh with it, so the registration is marked refused, and the next connect registers again
 * (NIC-2148).
 *
 * A refresh that failed for another reason, such as a sign-in server that doesn't answer, throws. When
 * that took `SLOW_REFRESH_MS` or more, the same grant throws again, with no new try, for
 * `REFRESH_RETRY_MS`.
 *
 * One worker refreshes a grant at a time (`claimRefresh`, NIC-2356): a server that rotates refresh
 * tokens may end the sign-in when one is sent twice. Another worker that needs the grant meanwhile
 * waits for the refreshed one, and tries itself when the first fails. After `REFRESH_WAIT_MS` it
 * throws, and that counts as a slow failure too.
 */
export function freshGrants(deps: FreshGrantDeps): GrantLookup {
  const running = new Map<string, Promise<Grant | undefined>>();
  const failed = new Map<
    string,
    { readonly token: string; readonly until: number; readonly error: unknown }
  >();
  return {
    async get(personId, source, slackUserId) {
      const grant = await deps.grants.get(personId, source, slackUserId);
      if (grant === undefined || hasLapsed(grant, deps.now())) return undefined;
      if (!needsRefresh(grant, deps.now())) return grant;
      // By account too: another one under the same person entry has its own grant (NIC-2534).
      const key = `${personId}\n${source}\n${slackUserId}`;
      const started = running.get(key);
      if (started !== undefined) return started;
      const failure = failed.get(key);
      const token = digest(grant.accessToken);
      if (failure?.token === token && deps.now().getTime() < failure.until) throw failure.error;
      const refreshing = refreshed(deps, personId, source, slackUserId, grant, (error) => {
        failed.set(key, { token, until: deps.now().getTime() + REFRESH_RETRY_MS, error });
      }).finally(() => {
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
  slackUserId: string,
  grant: Grant,
  onSlowFailure: (error: unknown) => void,
): Promise<Grant | undefined> {
  const server = deps.servers.get(source);
  const client = server === undefined ? undefined : await deps.clients.get(source, server.href);
  if (server === undefined || client === undefined) {
    console.warn("coworker: a grant needs refreshing and its source has no client", { source });
    return undefined;
  }
  const asked = deps.now().getTime();
  let claim: string | undefined;
  let claimedAt: number;
  for (;;) {
    claimedAt = deps.now().getTime();
    claim = await deps.grants.claimRefresh(personId, source, grant, REFRESH_CLAIM_SECONDS);
    if (claim !== undefined) break;
    const current = await deps.grants.get(personId, source, slackUserId);
    if (current === undefined || !sameGrant(current, grant)) {
      return usableReplacement(deps, personId, source, slackUserId, grant);
    }
    if (deps.now().getTime() - asked >= REFRESH_WAIT_MS) {
      const error = new Error("another worker is still refreshing this grant");
      onSlowFailure(error);
      throw error;
    }
    await (deps.wait ?? setTimeout)(REFRESH_POLL_MS);
  }
  const release = () => endClaim(deps, personId, source, claim);
  const tried = deps.now().getTime();
  const isSlow = () => deps.now().getTime() - tried >= SLOW_REFRESH_MS;
  let fresh: Grant;
  try {
    fresh = await deps.refresh(client, grant, deps.now());
  } catch (error) {
    if (isSlow() && !(error instanceof SourceAuthError)) onSlowFailure(error);
    await release();
    if (error instanceof SourceClientError) await markRefused(deps, source, server, client);
    // It may have been connected again meanwhile.
    const current = await usableReplacement(deps, personId, source, slackUserId, grant);
    if (current === undefined) {
      if (!(error instanceof SourceAuthError)) throw error;
      console.warn("coworker: a source refused to refresh a grant; its person must connect again", {
        source,
        // The coworker's own words, with at most a status and a code.
        reason: error.message,
      });
    }
    return current;
  }
  let stored: boolean | undefined;
  for (let tries = 0; stored === undefined; tries += 1) {
    try {
      stored = await deps.grants.replace(personId, source, grant, fresh);
    } catch (error) {
      const wait = STORE_RETRY_MS[tries];
      if (wait === undefined || deps.now().getTime() - claimedAt + wait > STORE_TRY_MS) {
        if (isSlow()) onSlowFailure(error);
        await release();
        throw error;
      }
      await (deps.wait ?? setTimeout)(wait);
    }
  }
  if (stored) return fresh;
  // A try whose answer was lost may have stored it, which the next one reads as not stored.
  const current = await deps.grants.get(personId, source, slackUserId);
  if (current !== undefined && sameGrant(current, fresh)) return fresh;
  // Deleted or replaced while this refresh ran: use only what is stored now.
  return usableReplacement(deps, personId, source, slackUserId, grant);
}

/** Ends this worker's claim. Never throws: one that can't be ended runs out by itself. */
async function endClaim(
  deps: FreshGrantDeps,
  personId: string,
  source: string,
  claim: string,
): Promise<void> {
  try {
    await deps.grants.releaseRefresh(personId, source, claim);
  } catch (error) {
    console.warn("coworker: couldn't end the claim of a failed refresh", {
      source,
      error: error instanceof Error ? error.name : typeof error,
    });
  }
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
  slackUserId: string,
  grant: Grant,
): Promise<Grant | undefined> {
  const current = await deps.grants.get(personId, source, slackUserId);
  return current !== undefined &&
    !sameGrant(current, grant) &&
    !needsRefresh(current, deps.now()) &&
    !hasLapsed(current, deps.now())
    ? current
    : undefined;
}

/**
 * The named sources the asker can't read now: no grant of their account's, one the source refused to refresh, or
 * one expired with no refresh token (`freshGrants`). Read one source at a time, in the given order.
 *
 * A source whose grant can't be read now (its token endpoint or the database fails) isn't named:
 * connecting again wouldn't help. The turn goes on, and the gateway offers none of its tools.
 */
export async function unconnectedSources(
  grants: GrantLookup,
  { personId, chat }: Principal,
  sources: readonly string[],
): Promise<string[]> {
  const missing: string[] = [];
  for (const source of sources) {
    let grant: Grant | undefined;
    try {
      grant = await grants.get(personId, source, chat.userId);
    } catch (error) {
      // The error's kind only: its message could quote the source's answer (NIC-1678).
      console.warn("coworker: couldn't read a grant to check it", {
        source,
        error: error instanceof Error ? error.name : typeof error,
        ...(error instanceof RefreshUnansweredError
          ? { status: error.status, code: error.code }
          : {}),
      });
      continue;
    }
    if (grant === undefined) missing.push(source);
  }
  return missing;
}
