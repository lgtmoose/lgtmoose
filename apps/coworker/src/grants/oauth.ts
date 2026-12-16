import {
  discoverOAuthServerInfo,
  exchangeAuthorization,
  refreshAuthorization,
  registerClient,
  startAuthorization,
} from "@modelcontextprotocol/sdk/client/auth.js";
import type {
  AuthorizationServerMetadata,
  OAuthClientInformationFull,
  OAuthTokens,
} from "@modelcontextprotocol/sdk/shared/auth.js";
import {
  checkResourceAllowed,
  resourceUrlFromServerUrl,
} from "@modelcontextprotocol/sdk/shared/auth-utils.js";

import type { Grant } from "./seal.js";

/**
 * How the coworker signs people in to one custom MCP source (NIC-1871): the server's
 * authorization server, its metadata and the client the coworker registered there. Kept per
 * source and reused for every person's sign-in and refresh.
 */
export interface SourceClient {
  readonly authorizationServerUrl: string;
  readonly metadata: AuthorizationServerMetadata;
  readonly client: OAuthClientInformationFull;
  /** The RFC 8707 resource to ask for, when the server publishes protected resource metadata. */
  readonly resource?: string | undefined;
  /**
   * The scopes to ask for, space-separated: the resource's `scopes_supported`. Undefined when it
   * lists none; the authorization server's own list is never used.
   */
  readonly scope?: string | undefined;
}

/** Why the coworker can't sign people in to a source, or a sign-in failed. */
export class SourceAuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SourceAuthError";
  }
}

/** How long one request to an authorization server may take. */
export const OAUTH_TIMEOUT_MS = 10_000;

/** An access token this close to its expiry is refreshed before it is used. */
export const REFRESH_AHEAD_MS = 60_000;

type Fetch = typeof fetch;

/** A fetch that gives up after `OAUTH_TIMEOUT_MS`. */
function timed(doFetch: Fetch): Fetch {
  return (input, init) =>
    doFetch(input, { ...init, signal: init?.signal ?? AbortSignal.timeout(OAUTH_TIMEOUT_MS) });
}

function isHttps(value: string | undefined): boolean {
  if (value === undefined) return false;
  try {
    return new URL(value).protocol === "https:";
  } catch {
    return false;
  }
}

/**
 * Finds the source's authorization server and registers the coworker there as a client
 * (OAuth 2.0 Dynamic Client Registration), for this redirect URI. A source whose server publishes
 * no OAuth metadata, no registration endpoint, or an endpoint that isn't https can't be used: there
 * is no other way for a person to sign in.
 *
 * The coworker registers as a public client with PKCE when the server allows it, so it keeps no
 * client secret; otherwise it takes the credentials the server issues.
 */
export async function registerSource(
  serverUrl: URL,
  redirectUri: string,
  doFetch: Fetch = fetch,
): Promise<SourceClient> {
  const fetchFn = timed(doFetch);
  let info;
  try {
    info = await discoverOAuthServerInfo(serverUrl, { fetchFn });
  } catch {
    throw new SourceAuthError("Couldn't read the source's sign-in settings.");
  }
  const metadata = info.authorizationServerMetadata;
  if (metadata === undefined) {
    throw new SourceAuthError("The source doesn't support OAuth sign-in.");
  }
  for (const endpoint of [
    metadata.authorization_endpoint,
    metadata.token_endpoint,
    metadata.registration_endpoint,
  ]) {
    if (!isHttps(endpoint)) {
      throw new SourceAuthError("The source's sign-in endpoints must all be https.");
    }
  }

  let resource: string | undefined;
  if (info.resourceMetadata !== undefined) {
    const requested = resourceUrlFromServerUrl(serverUrl);
    if (
      !checkResourceAllowed({
        requestedResource: requested,
        configuredResource: info.resourceMetadata.resource,
      })
    ) {
      throw new SourceAuthError("The source's resource metadata names another server.");
    }
    resource = new URL(info.resourceMetadata.resource).href;
  }

  // Only the scopes the MCP server itself lists for its resource, as the SDK's `auth()` asks for
  // with no challenge to go on. Never the authorization server's whole list, which can hold write
  // and admin scopes for other APIs that a read-only coworker must not be given.
  const scopes = info.resourceMetadata?.scopes_supported ?? [];
  const scope = scopes.length === 0 ? undefined : scopes.join(" ");

  const methods = metadata.token_endpoint_auth_methods_supported;
  let client: OAuthClientInformationFull;
  try {
    client = await registerClient(info.authorizationServerUrl, {
      metadata,
      clientMetadata: {
        client_name: "LGTMoose coworker",
        redirect_uris: [redirectUri],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        ...(methods?.includes("none") ? { token_endpoint_auth_method: "none" } : {}),
      },
      ...(scope === undefined ? {} : { scope }),
      fetchFn,
    });
  } catch {
    throw new SourceAuthError("The source refused to register the coworker as a client.");
  }
  return {
    authorizationServerUrl: info.authorizationServerUrl,
    metadata,
    client,
    ...(resource === undefined ? {} : { resource }),
    ...(scope === undefined ? {} : { scope }),
  };
}

/**
 * Where to send a person's browser to sign in to the source, with PKCE, this `state` and the
 * source's scopes, and the code verifier to keep until they come back.
 */
export async function beginSignIn(
  source: SourceClient,
  redirectUri: string,
  state: string,
): Promise<{ readonly url: string; readonly codeVerifier: string }> {
  try {
    const started = await startAuthorization(source.authorizationServerUrl, {
      metadata: source.metadata,
      clientInformation: source.client,
      redirectUrl: redirectUri,
      state,
      ...(source.scope === undefined ? {} : { scope: source.scope }),
      ...(source.resource === undefined ? {} : { resource: new URL(source.resource) }),
    });
    return { url: started.authorizationUrl.href, codeVerifier: started.codeVerifier };
  } catch {
    throw new SourceAuthError("The source's sign-in can't be started.");
  }
}

/** Trades the code the source sent back for the person's grant. */
export async function finishSignIn(
  source: SourceClient,
  code: string,
  codeVerifier: string,
  redirectUri: string,
  now: Date,
  doFetch: Fetch = fetch,
): Promise<Grant> {
  let tokens: OAuthTokens;
  try {
    tokens = await exchangeAuthorization(source.authorizationServerUrl, {
      metadata: source.metadata,
      clientInformation: source.client,
      authorizationCode: code,
      codeVerifier,
      redirectUri,
      ...(source.resource === undefined ? {} : { resource: new URL(source.resource) }),
      fetchFn: timed(doFetch),
    });
  } catch {
    throw new SourceAuthError("The source refused the sign-in.");
  }
  return grantFrom(tokens, now);
}

/** True when the grant's access token expires within `REFRESH_AHEAD_MS` and it can be refreshed. */
export function needsRefresh(grant: Grant, now: Date): boolean {
  if (grant.refreshToken === undefined || grant.expiresAt === undefined) return false;
  const expires = Date.parse(grant.expiresAt);
  return Number.isNaN(expires) || expires - now.getTime() <= REFRESH_AHEAD_MS;
}

/**
 * Trades the grant's refresh token for a new access token. Keeps the old refresh token when the
 * server sends no new one. Throws `SourceAuthError` when the server refuses: the person must sign
 * in again.
 */
export async function refreshGrant(
  source: SourceClient,
  grant: Grant,
  now: Date,
  doFetch: Fetch = fetch,
): Promise<Grant> {
  if (grant.refreshToken === undefined) {
    throw new SourceAuthError("The grant can't be refreshed.");
  }
  let tokens: OAuthTokens;
  try {
    tokens = await refreshAuthorization(source.authorizationServerUrl, {
      metadata: source.metadata,
      clientInformation: source.client,
      refreshToken: grant.refreshToken,
      ...(source.resource === undefined ? {} : { resource: new URL(source.resource) }),
      fetchFn: timed(doFetch),
    });
  } catch {
    throw new SourceAuthError("The source refused to refresh the sign-in.");
  }
  return grantFrom({ ...tokens, refresh_token: tokens.refresh_token ?? grant.refreshToken }, now);
}

function grantFrom(tokens: OAuthTokens, now: Date): Grant {
  if (tokens.access_token === "") throw new SourceAuthError("The source sent no access token.");
  const expiresIn = tokens.expires_in;
  return {
    accessToken: tokens.access_token,
    ...(tokens.refresh_token === undefined || tokens.refresh_token === ""
      ? {}
      : { refreshToken: tokens.refresh_token }),
    ...(expiresIn === undefined || !Number.isFinite(expiresIn) || expiresIn <= 0
      ? {}
      : { expiresAt: new Date(now.getTime() + expiresIn * 1000).toISOString() }),
  };
}
