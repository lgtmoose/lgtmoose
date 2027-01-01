import { createHash, hkdfSync } from "node:crypto";

import { z } from "zod";

import type { AdminRequest, AdminResponse } from "../admin/handler.js";
import {
  clearCookie,
  escapeHtml,
  randomToken,
  safeEqual,
  setCookie,
  sign,
  verify,
} from "../admin/http.js";
import { pageHtml } from "../admin/layout.js";
import {
  authorizeUrl,
  SignInError,
  type SignedInPerson,
  type SlackClient,
} from "../admin/slack-sign-in.js";
import { errorText } from "../deployed.js";
import {
  beginSignIn,
  clientSecretExpired,
  openValue,
  sealValue,
  SourceAuthError,
  SourceClientError,
  SourceUnansweredError,
  type Grant,
  type GrantStore,
  type SourceClient,
  type SourceClientStore,
} from "../grants/index.js";

/** The connect pages' paths. */
export const CONNECT_ROUTES = {
  /** Where a link from `/coworker connect` opens. */
  start: "/connect",
  /** Where Slack sends the browser back after Sign in with Slack. */
  slack: "/connect/slack",
  /** Where the source sends the browser back after its own sign-in. */
  callback: "/connect/callback",
} as const;

/** How long a link from `/coworker connect` works. */
export const LINK_MINUTES = 10;
/** How long the browser has for each sign-in, Slack's and then the source's. */
export const SIGN_IN_MINUTES = 10;

/** The start of each connect cookie's name; one cookie per sign-in, named by its state. */
export const CONNECT_COOKIE = "__Host-coworker_connect";

/** A connect link's own key, derived from the Slack app's client secret like the admin cookies'. */
export function connectKey(clientSecret: string): Buffer {
  return Buffer.from(hkdfSync("sha256", clientSecret, "", "lgtmoose coworker connect", 32));
}

/** The cookie for the sign-in with this state. */
export function connectCookieName(state: string): string {
  return `${CONNECT_COOKIE}_${createHash("sha256").update(state).digest("hex").slice(0, 16)}`;
}

/** Who a connect link is for: the person `/coworker connect` resolved, and their Slack account. */
export interface ConnectTarget {
  readonly personId: string;
  readonly slackUserId: string;
  readonly source: string;
}

/**
 * The link `/coworker connect` gives a person: signed, so nobody can change whom or which source
 * it is for, and good for `LINK_MINUTES`.
 */
export function connectLink(origin: string, key: Buffer, target: ConnectTarget, now: Date): string {
  const token = sign(key, {
    kind: "link",
    personId: target.personId,
    slackUserId: target.slackUserId,
    source: target.source,
    exp: now.getTime() + LINK_MINUTES * 60_000,
  });
  return `${origin}${CONNECT_ROUTES.start}?${new URLSearchParams({ link: token }).toString()}`;
}

export interface ConnectDeps {
  readonly client: SlackClient;
  /** Signs the links and the connect cookies (`connectKey`). */
  readonly key: Buffer;
  /** The grant key, which seals the PKCE verifier in the browser's cookie. */
  readonly grantKey: Buffer;
  now(): Date;
  /** Trades Slack's code for who signed in (`exchangeCode`). */
  readonly exchange: (code: string, redirectUri: string, nonce: string) => Promise<SignedInPerson>;
  /** The custom sources people sign in to, by name: each one's MCP server URL. */
  readonly sources: ReadonlyMap<string, URL>;
  /** The coworker's registration at each source. */
  readonly clients: Pick<SourceClientStore, "get" | "put">;
  /** Where a person's grant is kept. */
  readonly grants: Pick<GrantStore, "put">;
  /** Registers the coworker at a source (`registerSource`). */
  readonly register: (serverUrl: URL, redirectUri: string) => Promise<SourceClient>;
  /** Corrects the resource of a stored registration (`withPublishedResource`). */
  readonly corrected: (source: SourceClient, serverUrl: URL) => Promise<SourceClient>;
  /** Trades the source's code for the person's grant (`finishSignIn`). */
  readonly finish: (
    source: SourceClient,
    code: string,
    codeVerifier: string,
    redirectUri: string,
    now: Date,
  ) => Promise<Grant>;
  /**
   * Asks the source to revoke a sign-in that couldn't be stored (NIC-2569), with the registration
   * that made it: the database may be what failed. Never rejects.
   */
  readonly revoke: (source: string, grant: Grant, madeWith: SourceClient) => Promise<boolean>;
  /**
   * Deletes and revokes this Slack account's sign-ins if Slack says it is deactivated, and says
   * whether it is (NIC-2566). False when Slack can't be asked.
   */
  readonly endIfDeactivated: (slackUserId: string) => Promise<boolean>;
}

const TargetSchema = z.object({
  personId: z.string().min(1),
  slackUserId: z.string().min(1),
  source: z.string().min(1),
});
const LinkSchema = TargetSchema.extend({ kind: z.literal("link"), exp: z.number() });
const SlackStepSchema = z.object({
  kind: z.literal("slack"),
  state: z.string(),
  nonce: z.string(),
  exp: z.number(),
  target: TargetSchema,
});
const SourceStepSchema = TargetSchema.extend({
  kind: z.literal("source"),
  state: z.string(),
  clientId: z.string(),
  verifier: z.string(),
  /** The resource asked for, which the code is traded with. */
  resource: z.string().optional(),
  exp: z.number(),
});

const START_AGAIN = "Run <code>/coworker connect</code> in Slack again for a new link.";
/** A new link gets past a used or expired code, but not past a wrong setting (NIC-2707). */
const ONCE_MORE = `${START_AGAIN} If that fails too, ask an admin to check the coworker's log.`;
/** What to do about a failure that isn't the person's and a new link may not get past. */
const LATER = "Try again later, or ask an admin to check the source.";
/** The errors a source may send the browser back with (OAuth 2.0 and RFC 8707). No other is logged. */
const CALLBACK_ERRORS: readonly string[] = [
  "access_denied",
  "invalid_request",
  "invalid_scope",
  "invalid_target",
  "server_error",
  "temporarily_unavailable",
  "unauthorized_client",
  "unsupported_response_type",
];
const EXPIRED = "This sign-in expired or was started in another browser.";

/**
 * Connects a person to a custom MCP source (NIC-1871), so the coworker reads that source as them.
 *
 * 1. `/coworker connect <source>` gives the person a signed link naming them, their Slack account
 *    and the source (`connectLink`).
 * 2. The link sends the browser to Sign in with Slack. The grant is stored only if the Slack
 *    account that signs in is the one the link was made for. Without this check, someone could
 *    send a colleague their own link, and the colleague's sign-in to the source would be stored
 *    as the sender's, letting the sender read the source as the colleague.
 * 3. The browser then signs in at the source, with PKCE. Its verifier waits in a cookie, sealed
 *    with the grant key and bound to the sign-in's state. When the source sends the browser back,
 *    the coworker trades the code for the person's grant and stores it.
 *
 * Each step's state is in its own HttpOnly, SameSite=Lax, `__Host-` cookie, signed and good for
 * `SIGN_IN_MINUTES`, so a sign-in finishes only in the browser that started it. The pages show
 * fixed messages; what a source or Slack answered is only logged.
 */
export async function handleConnect(
  request: AdminRequest,
  deps: ConnectDeps,
): Promise<AdminResponse> {
  if (request.method !== "GET") return page(404, "Not found", "<p>There's no page here.</p>");
  switch (request.path) {
    case CONNECT_ROUTES.start:
      return start(request, deps);
    case CONNECT_ROUTES.slack:
      return afterSlack(request, deps);
    case CONNECT_ROUTES.callback:
      return afterSource(request, deps);
    default:
      return page(404, "Not found", "<p>There's no page here.</p>");
  }
}

function start(request: AdminRequest, deps: ConnectDeps): AdminResponse {
  const link = LinkSchema.safeParse(verify(deps.key, request.query.get("link") ?? undefined));
  if (!link.success || link.data.exp <= deps.now().getTime()) {
    return failed(`This link has expired or isn't one the coworker made. ${START_AGAIN}`);
  }
  const target = link.data;
  if (!deps.sources.has(target.source)) {
    return failed("That source isn't set up for the coworker any more.");
  }
  const state = randomToken();
  const nonce = randomToken();
  const value = sign(deps.key, {
    kind: "slack",
    state,
    nonce,
    exp: deps.now().getTime() + SIGN_IN_MINUTES * 60_000,
    target: {
      personId: target.personId,
      slackUserId: target.slackUserId,
      source: target.source,
    },
  });
  return redirect(authorizeUrl(deps.client, url(request, CONNECT_ROUTES.slack), state, nonce), [
    setCookie(connectCookieName(state), value, SIGN_IN_MINUTES * 60),
  ]);
}

async function afterSlack(request: AdminRequest, deps: ConnectDeps): Promise<AdminResponse> {
  const state = request.query.get("state");
  if (state === null || state === "") return failed(`${EXPIRED} ${START_AGAIN}`);
  const name = connectCookieName(state);
  const clear = [clearCookie(name)];
  const step = SlackStepSchema.safeParse(verify(deps.key, request.cookies[name]));
  if (
    !step.success ||
    step.data.exp <= deps.now().getTime() ||
    !safeEqual(state, step.data.state)
  ) {
    return failed(`${EXPIRED} ${START_AGAIN}`, clear);
  }
  const code = request.query.get("code");
  if (code === null || code === "")
    return failed(`Slack didn't sign you in. ${START_AGAIN}`, clear);
  let person: SignedInPerson;
  try {
    person = await deps.exchange(code, url(request, CONNECT_ROUTES.slack), step.data.nonce);
  } catch (error) {
    if (!(error instanceof SignInError)) throw error;
    console.error("coworker: a connect sign-in with Slack failed:", error.message);
    return failed(`Slack didn't confirm who you are. ${ONCE_MORE}`, clear);
  }
  const target = step.data.target;
  if (!safeEqual(person.userId, target.slackUserId)) {
    return page(
      403,
      "Not your link",
      `<p>This link was made for another Slack account, so nothing was connected. ${START_AGAIN}</p>`,
      clear,
    );
  }
  const serverUrl = deps.sources.get(target.source);
  if (serverUrl === undefined) {
    return failed("That source isn't set up for the coworker any more.", clear);
  }

  const redirectUri = url(request, CONNECT_ROUTES.callback);
  let source: SourceClient;
  let signIn: { readonly url: string; readonly codeVerifier: string };
  const sourceState = randomToken();
  try {
    source = await sourceClient(deps, target.source, serverUrl, redirectUri);
    signIn = await beginSignIn(source, redirectUri, sourceState);
  } catch (error) {
    if (!(error instanceof SourceAuthError)) throw error;
    console.error(`coworker: couldn't start a sign-in to ${target.source}:`, error.message);
    // Not a 5xx, which would raise the chat endpoint's alarm: the source is at fault (NIC-2515).
    return failed(
      `The coworker couldn't start a sign-in to ${escapeHtml(target.source)}. ${LATER}`,
      clear,
    );
  }
  const verifier = sealValue(deps.grantKey, verifierBinding(sourceState), signIn.codeVerifier);
  const value = sign(deps.key, {
    kind: "source",
    state: sourceState,
    personId: target.personId,
    slackUserId: target.slackUserId,
    source: target.source,
    clientId: source.client.client_id,
    verifier: verifier.toString("base64url"),
    resource: source.resource,
    exp: deps.now().getTime() + SIGN_IN_MINUTES * 60_000,
  });
  return redirect(signIn.url, [
    ...clear,
    setCookie(connectCookieName(sourceState), value, SIGN_IN_MINUTES * 60),
  ]);
}

async function afterSource(request: AdminRequest, deps: ConnectDeps): Promise<AdminResponse> {
  const state = request.query.get("state");
  if (state === null || state === "") return failed(`${EXPIRED} ${START_AGAIN}`);
  const name = connectCookieName(state);
  const clear = [clearCookie(name)];
  const step = SourceStepSchema.safeParse(verify(deps.key, request.cookies[name]));
  if (
    !step.success ||
    step.data.exp <= deps.now().getTime() ||
    !safeEqual(state, step.data.state)
  ) {
    // Also the page after a finished sign-in, loaded again: its cookie is cleared (NIC-2460).
    return page(
      400,
      "Sign-in ended",
      `<p>If this page said before that you're connected, that sign-in worked, and loading the page again changed nothing. Otherwise the sign-in expired or was started in another browser. ${START_AGAIN}</p>`,
      clear,
    );
  }
  const target = step.data;
  const label = escapeHtml(target.source);
  const refusal = request.query.get("error");
  if (refusal === "access_denied") {
    return failed(
      `${label} didn't give the coworker access, so nothing was connected. ${START_AGAIN}`,
      clear,
    );
  }
  if (refusal !== null) {
    const known = CALLBACK_ERRORS.includes(refusal) ? refusal : "an error it doesn't know";
    console.error(`coworker: ${target.source} ended a sign-in with:`, known);
    return failed(
      `${label} couldn't finish the sign-in, so nothing was connected. ${LATER}`,
      clear,
    );
  }
  const code = request.query.get("code");
  if (code === null || code === "")
    return failed(`${label} didn't sign you in. ${START_AGAIN}`, clear);
  const serverUrl = deps.sources.get(target.source);
  if (serverUrl === undefined) {
    return failed("That source isn't set up for the coworker any more.", clear);
  }
  const source = await deps.clients.get(target.source, serverUrl.href);
  if (source === undefined || source.client.client_id !== target.clientId) {
    return failed(`${label}'s sign-in settings changed while you signed in. ${START_AGAIN}`, clear);
  }
  const verifier = openValue(
    deps.grantKey,
    verifierBinding(state),
    Buffer.from(target.verifier, "base64url"),
  );
  if (typeof verifier !== "string") return failed(`${EXPIRED} ${START_AGAIN}`, clear);

  let grant: Grant;
  try {
    grant = await deps.finish(
      target.resource === undefined ? source : { ...source, resource: target.resource },
      code,
      verifier,
      url(request, CONNECT_ROUTES.callback),
      deps.now(),
    );
  } catch (error) {
    if (!(error instanceof SourceAuthError)) throw error;
    console.error(`coworker: a sign-in to ${target.source} failed:`, error.message);
    if (error instanceof SourceClientError) {
      // Registering here could outlast the page's time limit, so the next connect does it.
      const stored = await deps.clients.get(target.source, serverUrl.href);
      if (stored?.client.client_id === target.clientId) {
        await deps.clients.put(target.source, serverUrl.href, { ...stored, refused: true });
      }
      return failed(`${label} didn't recognise the coworker any more. ${START_AGAIN}`, clear);
    }
    if (error instanceof SourceUnansweredError) {
      return failed(`${label} didn't answer, so nothing was connected. ${LATER}`, clear);
    }
    return failed(`${label} refused the sign-in, so nothing was connected. ${ONCE_MORE}`, clear);
  }
  try {
    await deps.grants.put(target.personId, target.source, target.slackUserId, grant);
  } catch (error) {
    console.error(`coworker: couldn't store a grant for ${target.source}`, errorText(error));
    // Nothing keeps its tokens, so nothing could end them later.
    await deps.revoke(target.source, grant, source);
    return page(
      500,
      "Couldn't connect",
      `<p>The coworker couldn't save the sign-in. ${START_AGAIN}</p>`,
      clear,
    );
  }
  // Asked once the grant is stored: a deactivation from now on finds the grant and deletes it, and
  // an earlier one, whose clean-up came too soon to, shows here (NIC-2566).
  if (await deps.endIfDeactivated(target.slackUserId)) {
    return failed(`Your Slack account is deactivated, so ${label} isn't connected.`, clear);
  }
  return page(
    200,
    "Connected",
    `<p>You're connected to ${label}. The coworker reads it as you from now on. You can close this tab.</p>`,
    clear,
  );
}

/**
 * The source's registration, made once and reused. A registration for another redirect URI, from
 * before the coworker moved, is replaced, or the source would refuse every sign-in. So is one the
 * source refused (`refused`), or whose client secret has expired (NIC-2068). People who signed in
 * with the replaced registration connect again once their access runs out.
 *
 * Registering takes a while, so another connect may have stored a usable registration meanwhile.
 * That one is used: replacing it would break the other person's sign-in (NIC-2246).
 */
async function sourceClient(
  deps: ConnectDeps,
  name: string,
  serverUrl: URL,
  redirectUri: string,
): Promise<SourceClient> {
  const usable = async (): Promise<SourceClient | undefined> => {
    const stored = await deps.clients.get(name, serverUrl.href);
    return stored?.client.redirect_uris.includes(redirectUri) === true &&
      stored.refused !== true &&
      !clientSecretExpired(stored, deps.now())
      ? stored
      : undefined;
  };
  const stored = await usable();
  if (stored !== undefined) {
    const corrected = await deps.corrected(stored, serverUrl);
    // Not stored: this sign-in keeps the resource it asks for, and earlier ones keep theirs.
    // Another connect or a refusal may have changed the registration meanwhile.
    const now = await usable();
    if (now?.client.client_id === stored.client.client_id) return corrected;
    if (now !== undefined) return now;
  }
  const registered = await deps.register(serverUrl, redirectUri);
  const meanwhile = await usable();
  if (meanwhile !== undefined) return meanwhile;
  await deps.clients.put(name, serverUrl.href, registered);
  return registered;
}

/** What the sealed verifier is bound to: its own sign-in's state. */
function verifierBinding(state: string): string {
  return `connect\n${state}`;
}

function url(request: AdminRequest, path: string): string {
  return `${request.origin}${path}`;
}

/** Pages are never cached, never framed, run no script and send no referrer to the source. */
const PAGE_HEADERS = {
  "cache-control": "no-store",
  "content-security-policy":
    "default-src 'none'; style-src 'unsafe-inline'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
} as const;

function failed(message: string, cookies: string[] = []): AdminResponse {
  return page(400, "Couldn't connect", `<p>${message}</p>`, cookies);
}

/** `brokenPage` for the connect pages, with their own headers (NIC-2557). */
export function brokenConnectPage(status: 404 | 500, text: string): AdminResponse {
  const title = status === 404 ? "Not set up" : "Something went wrong";
  return page(status, title, `<p>${escapeHtml(text)}</p>`);
}

/** A page. `body` is HTML: callers escape what they put in it. */
function page(status: number, title: string, body: string, cookies: string[] = []): AdminResponse {
  return {
    status,
    headers: { ...PAGE_HEADERS, "content-type": "text/html; charset=utf-8" },
    cookies,
    body: pageHtml({ title, body }),
  };
}

function redirect(location: string, cookies: string[]): AdminResponse {
  return { status: 302, headers: { ...PAGE_HEADERS, location }, cookies, body: "" };
}
