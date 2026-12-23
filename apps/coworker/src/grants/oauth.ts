import {
  discoverOAuthServerInfo,
  exchangeAuthorization,
  refreshAuthorization,
  registerClient,
  selectClientAuthMethod,
  startAuthorization,
} from "@modelcontextprotocol/sdk/client/auth.js";
import {
  InvalidClientError,
  InvalidGrantError,
  TemporarilyUnavailableError,
  TooManyRequestsError,
} from "@modelcontextprotocol/sdk/server/auth/errors.js";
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
export interface SourceClient extends SignInSettings {
  readonly client: OAuthClientInformationFull;
  /** Set once the source no longer knew this registration (NIC-2068): the next connect replaces it. */
  readonly refused?: true | undefined;
}

/** What a source publishes about signing in to it. */
export interface SignInSettings {
  readonly authorizationServerUrl: string;
  readonly metadata: AuthorizationServerMetadata;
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

/** The source no longer knows the coworker's registration (`invalid_client`): register again. */
export class SourceClientError extends SourceAuthError {
  constructor() {
    super("The source doesn't know the coworker's registration any more.");
    this.name = "SourceClientError";
  }
}

/** The source couldn't answer as a sign-in finished (NIC-2244): nothing was refused. */
export class SourceUnansweredError extends SourceAuthError {
  constructor() {
    super("The source's sign-in server couldn't finish the sign-in now.");
    this.name = "SourceUnansweredError";
  }
}

/** Whether the client secret the coworker authenticates with has expired. A 0 means it never does. */
export function clientSecretExpired({ client, metadata }: SourceClient, now: Date): boolean {
  const expires = client.client_secret_expires_at ?? 0;
  if (expires === 0 || expires * 1000 > now.getTime()) return false;
  const methods = metadata.token_endpoint_auth_methods_supported ?? [];
  return selectClientAuthMethod(client, methods) !== "none";
}

/** How long one request to an authorization server may take. */
export const OAUTH_TIMEOUT_MS = 10_000;

/**
 * How long revoking a sign-in may take in all, so `/coworker disconnect` still answers within
 * Slack's three seconds.
 */
export const REVOKE_TIMEOUT_MS = 1500;

/** An access token this close to its expiry is refreshed before it is used. */
export const REFRESH_AHEAD_MS = 60_000;

type Fetch = typeof fetch;

/** A fetch that gives up after `OAUTH_TIMEOUT_MS`. */
function timed(doFetch: Fetch): Fetch {
  return (input, init) =>
    doFetch(input, { ...init, signal: init?.signal ?? AbortSignal.timeout(OAUTH_TIMEOUT_MS) });
}

/** `timed`, which also keeps the status of the last whole answer: undefined when there was none. */
function watched(doFetch: Fetch): {
  readonly fetchFn: Fetch;
  readonly status: () => number | undefined;
} {
  const send = timed(doFetch);
  let status: number | undefined;
  return {
    status: () => status,
    fetchFn: async (url, init) => {
      status = undefined;
      const response = await send(url, init);
      // An answer cut off part-way is no answer.
      await response.clone().arrayBuffer();
      status = response.status;
      return response;
    },
  };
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
 * Finds the source's authorization server, and the resource and scopes to ask it for. A source
 * whose server publishes no OAuth metadata, no registration endpoint, or an endpoint that isn't
 * https can't be used: there is no other way for a person to sign in.
 */
async function readSettings(serverUrl: URL, fetchFn: Fetch): Promise<SignInSettings> {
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
  return {
    authorizationServerUrl: info.authorizationServerUrl,
    metadata,
    ...(resource === undefined ? {} : { resource }),
    ...(scope === undefined ? {} : { scope }),
  };
}

/** How long reading a source's settings again may take in all, while a person waits for a page. */
export const SETTINGS_TIMEOUT_MS = 5_000;

/**
 * The sign-in settings the source publishes now, when they differ from those its registration was
 * made with (NIC-2241): another authorization server, sign-in or token endpoint, resource or
 * scopes. Undefined when they are the same or can't be read. So it is when a source that published
 * resource metadata now seems not to: the SDK reports metadata that failed to load the same way.
 */
export async function changedSettings(
  serverUrl: URL,
  source: SourceClient,
  doFetch: Fetch = fetch,
): Promise<SignInSettings | undefined> {
  const signal = AbortSignal.timeout(SETTINGS_TIMEOUT_MS);
  let now: SignInSettings;
  try {
    now = await readSettings(serverUrl, (input, init) => doFetch(input, { ...init, signal }));
  } catch {
    return undefined;
  }
  if (source.resource !== undefined && now.resource === undefined) return undefined;
  const parts = (settings: SignInSettings) =>
    JSON.stringify([
      settings.authorizationServerUrl,
      settings.metadata.authorization_endpoint,
      settings.metadata.token_endpoint,
      settings.resource,
      // A source may list the same scopes in another order.
      (settings.scope ?? "").split(" ").toSorted((a, b) => a.localeCompare(b)),
    ]);
  return parts(source) === parts(now) ? undefined : now;
}

/**
 * Registers the coworker at the source's authorization server as a client (OAuth 2.0 Dynamic
 * Client Registration), for this redirect URI, with `known` settings or those it publishes now.
 *
 * The coworker registers as a public client with PKCE when the server allows it, so it keeps no
 * client secret; otherwise it takes the credentials the server issues.
 */
export async function registerSource(
  serverUrl: URL,
  redirectUri: string,
  doFetch: Fetch = fetch,
  known?: SignInSettings,
): Promise<SourceClient> {
  const fetchFn = timed(doFetch);
  const settings = known ?? (await readSettings(serverUrl, fetchFn));
  const { metadata, scope } = settings;
  const methods = metadata.token_endpoint_auth_methods_supported;
  let client: OAuthClientInformationFull;
  try {
    client = await registerClient(settings.authorizationServerUrl, {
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
    throw new SourceAuthError("The source didn't register the coworker as a client.");
  }
  return { ...settings, client };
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

/**
 * Trades the code the source sent back for the person's grant. Throws `SourceUnansweredError` when
 * the server couldn't answer now, as `refreshGrant` tells it (NIC-2244).
 */
export async function finishSignIn(
  source: SourceClient,
  code: string,
  codeVerifier: string,
  redirectUri: string,
  now: Date,
  doFetch: Fetch = fetch,
): Promise<Grant> {
  const { fetchFn, status } = watched(doFetch);
  let tokens: OAuthTokens;
  try {
    tokens = await exchangeAuthorization(source.authorizationServerUrl, {
      metadata: source.metadata,
      clientInformation: source.client,
      authorizationCode: code,
      codeVerifier,
      redirectUri,
      ...(source.resource === undefined ? {} : { resource: new URL(source.resource) }),
      fetchFn,
    });
  } catch (error) {
    // First, whatever the status: only a new registration gets past it.
    if (error instanceof InvalidClientError) throw new SourceClientError();
    if (couldNotAnswer(status(), error)) throw new SourceUnansweredError();
    throw new SourceAuthError("The source refused the sign-in.");
  }
  return grantFrom(source, tokens, now);
}

/** Whether a failed token request says nothing about the grant. `status` is undefined for no answer. */
function couldNotAnswer(status: number | undefined, error: unknown): boolean {
  if (error instanceof InvalidGrantError) return false;
  return (
    status === undefined ||
    status === 408 ||
    status === 429 ||
    status >= 500 ||
    error instanceof TemporarilyUnavailableError ||
    error instanceof TooManyRequestsError
  );
}

/**
 * Throws when the grant was made with another registration (NIC-2088): the coworker has replaced it,
 * maybe at another authorization server, which must not be sent this one's tokens.
 */
function assertMadeWith(source: SourceClient, { client }: Grant): void {
  if (client === undefined) return;
  if (client.id !== source.client.client_id || client.server !== source.authorizationServerUrl) {
    throw new SourceAuthError("The sign-in was made with a registration that has been replaced.");
  }
}

/** True when the grant's access token expires within `REFRESH_AHEAD_MS` and it can be refreshed. */
export function needsRefresh(grant: Grant, now: Date): boolean {
  if (grant.refreshToken === undefined || grant.expiresAt === undefined) return false;
  const expires = Date.parse(grant.expiresAt);
  return Number.isNaN(expires) || expires - now.getTime() <= REFRESH_AHEAD_MS;
}

/**
 * Whether the grant's access token has expired and it has no refresh token to get another (NIC-1879).
 * The source refuses such a grant, so its person counts as not connected until they connect again.
 * An expiry that can't be read counts as passed.
 */
export function hasLapsed(grant: Grant, now: Date): boolean {
  if (grant.refreshToken !== undefined || grant.expiresAt === undefined) return false;
  const expires = Date.parse(grant.expiresAt);
  return Number.isNaN(expires) || expires <= now.getTime();
}

/**
 * Trades the grant's refresh token for a new access token. Keeps the old refresh token when the
 * server sends no new one. Throws `SourceAuthError` when the server refuses, or when the grant was
 * made with another registration (`assertMadeWith`): the person must sign in again. Any other error means the server couldn't answer now (NIC-2069): the request failed or
 * timed out, or it answered 408, 429, a 5xx or that it is busy, without calling the grant invalid. The grant may still be good.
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
  assertMadeWith(source, grant);
  const { fetchFn, status } = watched(doFetch);
  let tokens: OAuthTokens;
  try {
    tokens = await refreshAuthorization(source.authorizationServerUrl, {
      metadata: source.metadata,
      clientInformation: source.client,
      refreshToken: grant.refreshToken,
      ...(source.resource === undefined ? {} : { resource: new URL(source.resource) }),
      fetchFn,
    });
  } catch (error) {
    if (couldNotAnswer(status(), error)) {
      throw new Error("The source's sign-in server couldn't refresh the sign-in now.");
    }
    if (error instanceof InvalidClientError) throw new SourceClientError();
    throw new SourceAuthError("The source refused to refresh the sign-in.");
  }
  const refreshed = { ...tokens, refresh_token: tokens.refresh_token ?? grant.refreshToken };
  return grantFrom(source, refreshed, now);
}

/**
 * Asks the source's authorization server to revoke the grant (OAuth 2.0 Token Revocation, RFC
 * 7009): its refresh token, which on most servers also ends the access tokens issued from it, and
 * its access token, at once and within `timeoutMs`. True when the server confirmed both; false
 * when it publishes no https revocation endpoint, so there is nothing to ask. Throws
 * `SourceAuthError` when a request fails, times out, is redirected or is refused, and, sending nothing, when the
 * grant was made with another registration: a server may answer 200 without revoking it.
 *
 * The client authenticates as it does at the token endpoint: the method it registered with, or
 * else the best one the server lists.
 */
export async function revokeGrant(
  source: SourceClient,
  grant: Grant,
  doFetch: Fetch = fetch,
  timeoutMs: number = REVOKE_TIMEOUT_MS,
): Promise<boolean> {
  // OpenID Connect metadata, which the SDK also accepts, has no revocation fields in its type.
  const metadata: Readonly<Record<string, unknown>> = source.metadata;
  const endpoint = metadata.revocation_endpoint;
  if (typeof endpoint !== "string" || !isHttps(endpoint)) return false;
  assertMadeWith(source, grant);
  const listed = metadata.revocation_endpoint_auth_methods_supported;
  const method = selectClientAuthMethod(
    source.client,
    Array.isArray(listed) && listed.every((item) => typeof item === "string")
      ? listed
      : (source.metadata.token_endpoint_auth_methods_supported ?? []),
  );
  const signal = AbortSignal.timeout(timeoutMs);
  const tokens: [string, string][] = [[grant.accessToken, "access_token"]];
  if (grant.refreshToken !== undefined) tokens.unshift([grant.refreshToken, "refresh_token"]);
  const results = await Promise.allSettled(
    tokens.map(async ([token, hint]) => {
      const headers = new Headers({ "content-type": "application/x-www-form-urlencoded" });
      const params = new URLSearchParams({ token, token_type_hint: hint });
      authenticate(method, source.client, headers, params);
      // A redirect isn't followed: it would send the token elsewhere, or drop it and still answer 200.
      const response = await doFetch(endpoint, {
        method: "POST",
        headers,
        body: params,
        signal,
        redirect: "manual",
      });
      await response.body?.cancel();
      return response.ok;
    }),
  );
  if (results.some((result) => result.status === "rejected" || !result.value)) {
    throw new SourceAuthError("The source didn't confirm it revoked the sign-in.");
  }
  return true;
}

/** Adds the client's credentials to a request, as the SDK does at the token endpoint. */
function authenticate(
  method: ReturnType<typeof selectClientAuthMethod>,
  client: OAuthClientInformationFull,
  headers: Headers,
  params: URLSearchParams,
): void {
  const secret = client.client_secret;
  if (method === "client_secret_basic" && secret !== undefined) {
    headers.set(
      "authorization",
      `Basic ${Buffer.from(`${client.client_id}:${secret}`).toString("base64")}`,
    );
    return;
  }
  params.set("client_id", client.client_id);
  if (method === "client_secret_post" && secret !== undefined) params.set("client_secret", secret);
}

/**
 * How long an access token is taken to last when the source sent a refresh token and no usable
 * `expires_in`, which OAuth only recommends (NIC-2184). Without a guess it would never be refreshed.
 * Not covered: a token that lasts longer is refreshed too, and isn't used if that refresh fails.
 */
export const ASSUMED_EXPIRES_IN_SECONDS = 3600;

function grantFrom(source: SourceClient, tokens: OAuthTokens, now: Date): Grant {
  if (tokens.access_token === "") throw new SourceAuthError("The source sent no access token.");
  const refreshable = tokens.refresh_token !== undefined && tokens.refresh_token !== "";
  const sent = tokens.expires_in;
  const usable = sent !== undefined && Number.isFinite(sent) && sent > 0;
  const assumed = refreshable ? ASSUMED_EXPIRES_IN_SECONDS : undefined;
  const expiresIn = usable ? sent : assumed;
  return {
    accessToken: tokens.access_token,
    client: { id: source.client.client_id, server: source.authorizationServerUrl },
    ...(refreshable ? { refreshToken: tokens.refresh_token } : {}),
    ...(expiresIn === undefined
      ? {}
      : { expiresAt: new Date(now.getTime() + expiresIn * 1000).toISOString() }),
  };
}
