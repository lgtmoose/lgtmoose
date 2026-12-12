import { z } from "zod";

import { errorText } from "../deployed.js";
import type { DaySpend, SpendReport } from "../model/index.js";
import {
  clearCookie,
  escapeHtml,
  randomToken,
  safeEqual,
  setCookie,
  sign,
  SESSION_COOKIE,
  signInCookieName,
  verify,
} from "./http.js";
import {
  authorizeUrl,
  SignInError,
  type SignedInPerson,
  type SlackClient,
} from "./slack-sign-in.js";
import { USAGE_STYLES, usageHtml } from "./usage-page.js";

/** The admin page's paths, as the stack routes them (`coworker-stack.ts`). */
export const ADMIN_ROUTES = {
  page: "/admin",
  signIn: "/admin/sign-in",
  callback: "/admin/callback",
  signOut: "/admin/sign-out",
  exportCsv: "/admin/export",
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
  /** `coworker.monthlyCapUsd`. */
  readonly capUsd: number;
  /** The month so far and each day's spend (`SpendBudget.report`, `SpendBudget.daily`). */
  readonly spendReport: (top: number) => Promise<SpendReport>;
  readonly dailySpend: () => Promise<readonly DaySpend[]>;
  /** Queues the month's CSV for this admin, sent by DM (NIC-1635). */
  readonly requestSpendExport: (userId: string) => Promise<void>;
}

const SessionSchema = z.object({ userId: z.string(), exp: z.number() });
const SignInSchema = z.object({ state: z.string(), nonce: z.string(), exp: z.number() });

/**
 * The admin page (NIC-1636), behind "Sign in with Slack". Only `coworker.admins` get a session,
 * and the page checks the list again on every request: taking someone off it locks them out once
 * the change is deployed. The session is a signed cookie holding the Slack user id and its
 * expiry; signing out clears it in that browser only, and the cookie stops working after
 * `SESSION_HOURS` either way.
 *
 * The page shows the month's spend (`usageHtml`). Its one form that changes something, the CSV
 * export, is a POST that only the session cookie authorizes; SameSite=Lax keeps other sites'
 * forms from sending that cookie.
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
    case `POST ${ADMIN_ROUTES.exportCsv}`:
      return exportCsv(request, deps);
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

async function showPage(request: AdminRequest, deps: AdminDeps): Promise<AdminResponse> {
  const userId = sessionUser(request, deps);
  if (userId === undefined) return redirect(ADMIN_ROUTES.signIn);
  if (!deps.admins.has(userId)) return refused(userId, [clearCookie(SESSION_COOKIE)]);
  let report: SpendReport;
  let days: readonly DaySpend[];
  try {
    [report, days] = await Promise.all([deps.spendReport(10), deps.dailySpend()]);
  } catch (error) {
    console.error("coworker: the admin page couldn't read the spend", errorText(error));
    return page(500, "Coworker usage", "<p>The spend couldn't be read. Try again shortly.</p>");
  }
  const notice =
    request.query.get("export") === "queued"
      ? "<p><strong>This month's CSV is on its way to you in Slack.</strong></p>"
      : "";
  return page(
    200,
    "Coworker usage",
    `<p>Signed in as <code>${escapeHtml(userId)}</code>.</p>${notice}${usageHtml({ report, days, capUsd: deps.capUsd }, exportForm())}${signOutForm()}`,
  );
}

async function exportCsv(request: AdminRequest, deps: AdminDeps): Promise<AdminResponse> {
  const userId = sessionUser(request, deps);
  if (userId === undefined) return redirect(ADMIN_ROUTES.signIn, [], 303);
  if (!deps.admins.has(userId)) return refused(userId, [clearCookie(SESSION_COOKIE)]);
  try {
    await deps.requestSpendExport(userId);
  } catch (error) {
    console.error("coworker: the admin page couldn't queue a spend export", errorText(error));
    return page(500, "Coworker usage", "<p>The CSV couldn't be requested. Try again shortly.</p>");
  }
  return redirect(`${ADMIN_ROUTES.page}?export=queued`, [], 303);
}

function startSignIn(request: AdminRequest, deps: AdminDeps): AdminResponse {
  const state = randomToken();
  const nonce = randomToken();
  const exp = deps.now().getTime() + SIGN_IN_MINUTES * 60_000;
  const cookie = setCookie(
    signInCookieName(state),
    sign(deps.key, { state, nonce, exp }),
    SIGN_IN_MINUTES * 60,
  );
  return redirect(authorizeUrl(deps.client, redirectUri(request), state, nonce), [cookie]);
}

async function finishSignIn(request: AdminRequest, deps: AdminDeps): Promise<AdminResponse> {
  const state = request.query.get("state");
  if (state === null || state === "") {
    return failed("The sign-in expired or was started in another browser.", []);
  }
  const name = signInCookieName(state);
  const clear = [clearCookie(name)];
  const started = SignInSchema.safeParse(verify(deps.key, request.cookies[name]));
  const code = request.query.get("code");
  if (
    !started.success ||
    started.data.exp <= deps.now().getTime() ||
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
  const session = sign(deps.key, { userId: person.userId, exp });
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

function exportForm(): string {
  return `<form method="post" action="${ADMIN_ROUTES.exportCsv}"><button type="submit">Send me this month's CSV</button></form>`;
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
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeHtml(title)}</title><style>body{font:16px/1.5 system-ui,sans-serif;max-width:48rem;margin:2rem auto;padding:0 1rem}${USAGE_STYLES}</style></head><body><h1>${escapeHtml(title)}</h1>${body}</body></html>`;
  return {
    status,
    headers: { ...PAGE_HEADERS, "content-type": "text/html; charset=utf-8" },
    cookies,
    body: html,
  };
}

/** A redirect: 302, or 303 after a POST so the browser follows it with a GET. */
function redirect(location: string, cookies: string[] = [], status = 302): AdminResponse {
  return { status, headers: { ...PAGE_HEADERS, location }, cookies, body: "" };
}
