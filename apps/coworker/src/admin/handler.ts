import { z } from "zod";

import {
  clearCookie,
  escapeHtml,
  randomToken,
  safeEqual,
  setCookie,
  sign,
  SESSION_COOKIE,
  SIGN_IN_COOKIE,
  verify,
} from "./http.js";
import {
  authorizeUrl,
  SignInError,
  type SignedInPerson,
  type SlackClient,
} from "./slack-sign-in.js";

/** The admin page's paths, as the stack routes them (`coworker-stack.ts`). */
export const ADMIN_ROUTES = {
  page: "/admin",
  signIn: "/admin/sign-in",
  callback: "/admin/callback",
  signOut: "/admin/sign-out",
} as const;

/** How long a session lasts before signing in again. */
export const SESSION_HOURS = 12;
/** How long the browser has to come back from Slack. */
export const SIGN_IN_MINUTES = 10;

export interface AdminRequest {
  readonly method: string;
  readonly path: string;
  readonly query: URLSearchParams;
  readonly cookies: Readonly<Record<string, string>>;
  /** The origin the browser used, `https://` and the API's domain, for Slack's redirect. */
  readonly origin: string;
}

export interface AdminResponse {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  /** Set-Cookie values. */
  readonly cookies: readonly string[];
  readonly body: string;
}

export interface AdminDeps {
  readonly client: SlackClient;
  /** Signs the session and sign-in cookies (`cookieKey`). */
  readonly key: Buffer;
  /** `coworker.admins`: the Slack user ids that may open the page. */
  readonly admins: ReadonlySet<string>;
  now(): Date;
  /** Trades Slack's code for who signed in (`exchangeCode`). */
  readonly exchange: (code: string, redirectUri: string, nonce: string) => Promise<SignedInPerson>;
}

const SessionSchema = z.object({ userId: z.string(), teamId: z.string(), exp: z.number() });
const SignInSchema = z.object({ state: z.string(), nonce: z.string(), exp: z.number() });

/**
 * The admin page (NIC-1636), behind "Sign in with Slack". Only `coworker.admins` get a session,
 * and the page checks the list again on every request, so taking someone off it locks them out at
 * once. The session is a signed cookie holding the Slack user id and its expiry; signing out
 * clears it in that browser only, and the cookie stops working after `SESSION_HOURS` either way.
 */
export async function handleAdmin(request: AdminRequest, deps: AdminDeps): Promise<AdminResponse> {
  const route = `${request.method} ${request.path}`;
  switch (route) {
    case `GET ${ADMIN_ROUTES.page}`:
      return showPage(request, deps);
    case `GET ${ADMIN_ROUTES.signIn}`:
      return startSignIn(request, deps);
    case `GET ${ADMIN_ROUTES.callback}`:
      return finishSignIn(request, deps);
    case `POST ${ADMIN_ROUTES.signOut}`:
      return page(200, "Signed out", "<p>You're signed out.</p>" + signInLink(), [
        clearCookie(SESSION_COOKIE),
      ]);
    default:
      return page(404, "Not found", "<p>There's no page here.</p>");
  }
}

/** The signed-in admin's Slack user id, or undefined without a valid, unexpired session. */
export function sessionUser(request: AdminRequest, deps: AdminDeps): string | undefined {
  const session = SessionSchema.safeParse(verify(deps.key, request.cookies[SESSION_COOKIE]));
  if (!session.success || session.data.exp <= deps.now().getTime()) return undefined;
  return session.data.userId;
}

function showPage(request: AdminRequest, deps: AdminDeps): AdminResponse {
  const userId = sessionUser(request, deps);
  if (userId === undefined) return redirect(ADMIN_ROUTES.signIn);
  if (!deps.admins.has(userId)) return refused(userId, [clearCookie(SESSION_COOKIE)]);
  return page(
    200,
    "Coworker admin",
    `<p>Signed in as <code>${escapeHtml(userId)}</code>.</p>${signOutForm()}`,
  );
}

function startSignIn(request: AdminRequest, deps: AdminDeps): AdminResponse {
  const state = randomToken();
  const nonce = randomToken();
  const exp = deps.now().getTime() + SIGN_IN_MINUTES * 60_000;
  const cookie = setCookie(
    SIGN_IN_COOKIE,
    sign(deps.key, { state, nonce, exp }),
    SIGN_IN_MINUTES * 60,
  );
  return redirect(authorizeUrl(deps.client, redirectUri(request), state, nonce), [cookie]);
}

async function finishSignIn(request: AdminRequest, deps: AdminDeps): Promise<AdminResponse> {
  const clear = [clearCookie(SIGN_IN_COOKIE)];
  const started = SignInSchema.safeParse(verify(deps.key, request.cookies[SIGN_IN_COOKIE]));
  const state = request.query.get("state");
  const code = request.query.get("code");
  if (
    !started.success ||
    started.data.exp <= deps.now().getTime() ||
    state === null ||
    !safeEqual(state, started.data.state)
  ) {
    return failed("The sign-in expired or was started in another browser.", clear);
  }
  if (code === null || code === "") return failed("Slack didn't sign you in.", clear);
  let person: SignedInPerson;
  try {
    person = await deps.exchange(code, redirectUri(request), started.data.nonce);
  } catch (error) {
    if (!(error instanceof SignInError)) throw error;
    console.error("coworker: an admin sign-in failed:", error.message);
    return failed("Slack didn't confirm who you are.", clear);
  }
  if (!deps.admins.has(person.userId)) return refused(person.userId, clear);
  const exp = deps.now().getTime() + SESSION_HOURS * 3_600_000;
  const session = sign(deps.key, { userId: person.userId, teamId: person.teamId, exp });
  return redirect(ADMIN_ROUTES.page, [
    ...clear,
    setCookie(SESSION_COOKIE, session, SESSION_HOURS * 3600),
  ]);
}

function redirectUri(request: AdminRequest): string {
  return `${request.origin}${ADMIN_ROUTES.callback}`;
}

function refused(userId: string, cookies: string[]): AdminResponse {
  return page(
    403,
    "Not an admin",
    `<p>The Slack account <code>${escapeHtml(userId)}</code> isn't one of the coworker's admins. An admin is listed in <code>coworker.admins</code> in the deployment's settings.</p>`,
    cookies,
  );
}

function failed(message: string, cookies: string[]): AdminResponse {
  return page(400, "Sign-in failed", `<p>${escapeHtml(message)}</p>${signInLink()}`, cookies);
}

function signInLink(): string {
  return `<p><a href="${ADMIN_ROUTES.signIn}">Sign in with Slack</a></p>`;
}

function signOutForm(): string {
  return `<form method="post" action="${ADMIN_ROUTES.signOut}"><button type="submit">Sign out</button></form>`;
}

/** Pages are never cached, never framed, and run no script. */
const PAGE_HEADERS = {
  "cache-control": "no-store",
  "content-security-policy":
    "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
} as const;

function page(status: number, title: string, body: string, cookies: string[] = []): AdminResponse {
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeHtml(title)}</title><style>body{font:16px/1.5 system-ui,sans-serif;max-width:48rem;margin:2rem auto;padding:0 1rem}</style></head><body><h1>${escapeHtml(title)}</h1>${body}</body></html>`;
  return {
    status,
    headers: { ...PAGE_HEADERS, "content-type": "text/html; charset=utf-8" },
    cookies,
    body: html,
  };
}

function redirect(location: string, cookies: string[] = []): AdminResponse {
  return { status: 302, headers: { ...PAGE_HEADERS, location }, cookies, body: "" };
}
