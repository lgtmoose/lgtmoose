import {
  discoverOAuthProtectedResourceMetadata,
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
export interface SourceClient {
  readonly authorizationServerUrl: string;
  readonly metadata: AuthorizationServerMetadata;
  readonly client: OAuthClientInformationFull;
  /**
   * The RFC 8707 resource to ask for, exactly as the server's protected resource metadata has it,
   * since a sign-in server may compare it so (NIC-2282). Undefined when it publishes none.
   */
  readonly resource?: string | undefined;
  /**
   * The scopes to ask for, space-separated: the resource's `scopes_supported`. Undefined when it
   * lists none; the authorization server's own list is never used.
   */
  readonly scope?: string | undefined;
  /** Set once the source no longer knew this registration (NIC-2068): the next connect replaces it. */
  readonly refused?: true | undefined;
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
  constructor(why = "") {
    super(`The source's sign-in server couldn't finish the sign-in now${why}.`);
    this.name = "SourceUnansweredError";
  }
}

/** The source's sign-in server couldn't refresh a grant now, which may still be good (NIC-2643). */
export class RefreshUnansweredError extends Error {
  override readonly name = "RefreshUnansweredError";

  constructor(
    /** The HTTP status it answered with, if it answered. */
    readonly status: number | undefined,
    /** The network failure's code, such as `ENOTFOUND`, if it didn't. */
    readonly code: string | undefined,
  ) {
    super("The source's sign-in server couldn't refresh the sign-in now.");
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
 * How long registering at a source may take in all (NIC-2551). The connect page asks Slack who signed
 * in first, and must still answer before the chat function's 29 seconds are up.
 */
export const REGISTER_TIMEOUT_MS = 18_000;
/** How long a connect waits in all for a source's metadata when it could go on without it. */
export const CORRECT_TIMEOUT_MS = 2_000;

/**
 * How long revoking a sign-in may take in all, so `/coworker disconnect` still answers within
 * Slack's three seconds.
 */
export const REVOKE_TIMEOUT_MS = 1500;

/** An access token this close to its expiry is refreshed before it is used. */
export const REFRESH_AHEAD_MS = 60_000;

type Fetch = typeof fetch;

/** A fetch that gives up after `OAUTH_TIMEOUT_MS`, or sooner when `limit` ends, if it's given. */
function timed(doFetch: Fetch, limit?: AbortSignal): Fetch {
  return (input, init) => {
    const each = AbortSignal.timeout(OAUTH_TIMEOUT_MS);
    const signal = limit === undefined ? each : AbortSignal.any([each, limit]);
    return doFetch(input, { ...init, signal: init?.signal ?? signal });
  };
}

const RESOURCE_PATH = "/.well-known/oauth-protected-resource";

/** What came back for one request. Only codes: a source's own words are never kept (NIC-1678). */
interface Answer {
  /** The status of a whole answer. */
  readonly status?: number;
  /** Why there was no whole answer, such as `ENOTFOUND`. */
  readonly code?: string;
  /** The `error` of a refusal (OAuth 2.0), such as `invalid_grant`. */
  readonly refusal?: string;
  /** Whether the MCP server's own settings were asked for. */
  readonly ofResource?: boolean;
}

/**
 * `timed`, which also keeps the last thing that came back for each URL asked for, in order. The SDK
 * may ask again after a failure, or follow a redirect: only what that led to counts.
 */
function watched(
  doFetch: Fetch,
  limit?: AbortSignal,
): { readonly fetchFn: Fetch; readonly answers: () => readonly Answer[] } {
  const send = timed(doFetch, limit);
  const answers = new Map<string, Answer>();
  /** The URL first asked for, by the one it redirects to. */
  const redirected = new Map<string, string>();
  return {
    answers: () => [...answers.values()],
    fetchFn: async (input, init) => {
      const { href } = new URL(input instanceof Request ? input.url : input);
      const asked = redirected.get(href) ?? href;
      const ofResource = asked.includes(RESOURCE_PATH);
      let response: Response | undefined;
      try {
        response = await send(input, init);
        const { status } = response;
        const target = response.headers.get("location");
        if (status >= 300 && status < 400 && target !== null && URL.canParse(target, href)) {
          redirected.set(new URL(target, href).href, asked);
        }
        // An answer cut off part-way is no answer. But the search for the settings, which only GETs,
        // goes on from a refusal without reading it.
        const read = response.ok || init?.method === "POST";
        const refusal = read ? refusalCode(await response.clone().text()) : undefined;
        answers.set(asked, { status, ofResource, ...(refusal === undefined ? {} : { refusal }) });
        return response;
      } catch (error) {
        const code = networkCode(error);
        answers.set(asked, { ofResource, ...(code === undefined ? {} : { code }) });
        // The SDK would take a body cut off here for a failed connection, and use other settings.
        if (response !== undefined) return response;
        throw error;
      }
    },
  };
}

/** The `error` of an OAuth error answer, when it reads as a code. */
function refusalCode(text: string): string | undefined {
  try {
    const { error } = JSON.parse(text) as { error?: unknown };
    return typeof error === "string" && /^[a-z_]{1,64}$/.test(error) ? error : undefined;
  } catch {
    return undefined;
  }
}

/** A failed fetch's code, which Node puts on its cause. */
export function networkCode(error: unknown): string | undefined {
  if (!(error instanceof Error)) return undefined;
  if (error.name === "TimeoutError") return "ETIMEDOUT";
  const { code } = (error.cause ?? {}) as { code?: unknown };
  return typeof code === "string" && /^[A-Z][A-Z0-9_]{0,63}$/.test(code) ? code : undefined;
}

/** What an error message adds about a failed request, such as ` (HTTP 400, invalid_grant)`. */
function because(answer: Answer | undefined): string {
  const { status, code, refusal } = answer ?? {};
  // The request was answered, but not as OAuth has it.
  if (status !== undefined && status < 300 && refusal === undefined) {
    return " (an answer it can't use)";
  }
  const parts = [status === undefined ? code : `HTTP ${String(status)}`, refusal];
  const known = parts.filter((part) => part !== undefined);
  return known.length === 0 ? "" : ` (${known.join(", ")})`;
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
 * client secret; otherwise it takes the credentials the server issues. All its requests together
 * take at most `REGISTER_TIMEOUT_MS`.
 */
export async function registerSource(
  serverUrl: URL,
  redirectUri: string,
  doFetch: Fetch = fetch,
): Promise<SourceClient> {
  const { fetchFn, answers } = watched(doFetch, AbortSignal.timeout(REGISTER_TIMEOUT_MS));
  // Without the MCP server's own settings the SDK only guesses where to sign in, so why they
  // couldn't be read comes before what the guess led to.
  const unreadResource = () =>
    answers()
      .filter(({ ofResource }) => ofResource)
      .slice(-1)
      .find(({ status }) => status !== 200 && status !== 404);
  let info;
  try {
    info = await discoverOAuthServerInfo(serverUrl, { fetchFn });
  } catch {
    throw new SourceAuthError(
      `Couldn't read the source's sign-in settings${because(unreadResource() ?? answers().at(-1))}.`,
    );
  }
  const metadata = info.authorizationServerMetadata;
  if (metadata === undefined) {
    // The SDK also finds none when it can't connect or is refused (NIC-2643). Only a 404 says so.
    const failed =
      unreadResource() ??
      answers().findLast(
        ({ status }) => status !== 404 && (status !== 200 || info.resourceMetadata === undefined),
      );
    if (failed !== undefined) {
      throw new SourceAuthError(`Couldn't read the source's sign-in settings${because(failed)}.`);
    }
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
    // Not `URL.href`, which adds a slash to one with no path.
    resource = info.resourceMetadata.resource;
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
    throw new SourceAuthError(
      `The source didn't register the coworker as a client${because(answers().at(-1))}.`,
    );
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
 * The registration with the resource as the source publishes it now (NIC-2282): one stored before
 * that has the `URL.href` of it, and a source may come to write it another way. Its metadata is read
 * for at most `CORRECT_TIMEOUT_MS`. The same registration when the metadata can't be read, or names
 * no other spelling of the same URL.
 */
export async function withPublishedResource(
  source: SourceClient,
  serverUrl: URL,
  doFetch: Fetch = fetch,
): Promise<SourceClient> {
  const { resource } = source;
  if (resource === undefined) return source;
  const signal = AbortSignal.timeout(CORRECT_TIMEOUT_MS);
  try {
    const published = await discoverOAuthProtectedResourceMetadata(
      serverUrl,
      undefined,
      (input, init) => doFetch(input, { ...init, signal }),
    );
    if (published.resource === resource) return source;
    if (new URL(published.resource).href !== new URL(resource).href) return source;
    return { ...source, resource: published.resource };
  } catch {
    return source;
  }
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
      ...(source.resource === undefined ? {} : { resource: source.resource }),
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
  const { fetchFn, answers } = watched(doFetch);
  let tokens: OAuthTokens;
  try {
    tokens = await exchangeAuthorization(source.authorizationServerUrl, {
      metadata: source.metadata,
      clientInformation: source.client,
      authorizationCode: code,
      codeVerifier,
      redirectUri,
      ...(source.resource === undefined ? {} : { resource: source.resource }),
      fetchFn,
    });
  } catch (error) {
    // First, whatever the status: only a new registration gets past it.
    if (error instanceof InvalidClientError) throw new SourceClientError();
    const answer = answers().at(-1);
    if (couldNotAnswer(answer?.status, error)) throw new SourceUnansweredError(because(answer));
    throw new SourceAuthError(`The source refused the sign-in${because(answer)}.`);
  }
  return grantFrom(source, source.resource, tokens, now);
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
 * passed `OAUTH_TIMEOUT_MS`, which counts any redirect too, or it answered 408, 429, a 5xx or that it is busy, without calling the grant invalid. The grant may still be good.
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
  // The resource it was asked for with, which a server may hold it to. One stored before that was
  // kept was asked for with the `URL.href`.
  const resource =
    grant.client?.resource ??
    (source.resource === undefined ? undefined : new URL(source.resource).href);
  const { fetchFn, answers } = watched(doFetch, AbortSignal.timeout(OAUTH_TIMEOUT_MS));
  let tokens: OAuthTokens;
  try {
    tokens = await refreshAuthorization(source.authorizationServerUrl, {
      metadata: source.metadata,
      clientInformation: source.client,
      refreshToken: grant.refreshToken,
      ...(resource === undefined ? {} : { resource }),
      fetchFn,
    });
  } catch (error) {
    const answer = answers().at(-1);
    if (couldNotAnswer(answer?.status, error)) {
      throw new RefreshUnansweredError(answer?.status, answer?.code);
    }
    if (error instanceof InvalidClientError) throw new SourceClientError();
    throw new SourceAuthError(`The source refused to refresh the sign-in${because(answer)}.`);
  }
  const refreshed = { ...tokens, refresh_token: tokens.refresh_token ?? grant.refreshToken };
  return grantFrom(source, resource, refreshed, now);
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

function grantFrom(
  source: SourceClient,
  resource: string | undefined,
  tokens: OAuthTokens,
  now: Date,
): Grant {
  if (tokens.access_token === "") throw new SourceAuthError("The source sent no access token.");
  const refreshable = tokens.refresh_token !== undefined && tokens.refresh_token !== "";
  const sent = tokens.expires_in;
  const usable = sent !== undefined && Number.isFinite(sent) && sent > 0;
  const assumed = refreshable ? ASSUMED_EXPIRES_IN_SECONDS : undefined;
  const expiresIn = usable ? sent : assumed;
  return {
    accessToken: tokens.access_token,
    client: {
      id: source.client.client_id,
      server: source.authorizationServerUrl,
      ...(resource === undefined ? {} : { resource }),
    },
    ...(refreshable ? { refreshToken: tokens.refresh_token } : {}),
    ...(expiresIn === undefined
      ? {}
      : { expiresAt: new Date(now.getTime() + expiresIn * 1000).toISOString() }),
  };
}
