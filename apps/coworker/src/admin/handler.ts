import { z } from "zod";

import { errorText } from "../deployed.js";
import type { DaySpend, SpendReport } from "../model/index.js";
import type { PauseState, PauseSwitch, WritesOff } from "../pause/index.js";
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
import { headingHtml, idHtml, pageHtml, type Names } from "./layout.js";
import { liveHtml } from "./live-page.js";
import type { LiveView } from "./live.js";
import { usageHtml } from "./usage-page.js";
import { WRITES_TAB, writesCsv, writesHtml } from "./writes-page.js";
import { WRITES_TAB_DAYS, writesFilter, type WriteRow, type WritesFilter } from "./writes.js";

/** The admin page's paths, as the stack routes them (`coworker-stack.ts`). */
export const ADMIN_ROUTES = {
  page: "/admin",
  signIn: "/admin/sign-in",
  callback: "/admin/callback",
  signOut: "/admin/sign-out",
  exportCsv: "/admin/export",
  pause: "/admin/pause",
  resume: "/admin/resume",
} as const;

/** The admin page's Live tab: `/admin?tab=live`, on the page's own route (NIC-1867). */
export const LIVE_TAB = `${ADMIN_ROUTES.page}?tab=live`;
/** How often the Live tab reloads itself, in seconds. */
export const LIVE_REFRESH_SECONDS = 5;

/** How long a session lasts before signing in again. */
export const SESSION_HOURS = 12;
/** How long the browser has to come back from Slack. */
export const SIGN_IN_MINUTES = 10;
/** What a POST from another site, or with no `Origin` header, gets instead of a change. */
export const CROSS_SITE_TEXT = "That form didn't come from this page, so nothing changed.";

export interface AdminRequest {
  readonly method: string;
  readonly path: string;
  readonly query: URLSearchParams;
  readonly cookies: Readonly<Record<string, string>>;
  /** The origin the browser used, `https://` and the API's domain, for Slack's redirect. */
  readonly origin: string;
  /** The request's `Origin` header, if it had one. A POST is refused unless it equals `origin`. */
  readonly sentOrigin?: string | undefined;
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
  /**
   * Whether Slack says the account is deactivated (NIC-2562). Without it, or when it rejects, the
   * account counts as active: an admin must be able to pause the coworker while Slack is down.
   */
  readonly deactivated?: ((userId: string) => Promise<boolean>) | undefined;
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
  /** The kill switch, the same one `/coworker pause` turns on (NIC-1662). */
  readonly pauseSwitch: PauseSwitch;
  /** What the coworker is doing now, for the Live tab (`readLiveRows`, `assembleLive`, NIC-1867). */
  readonly live: (now: Date) => Promise<LiveView>;
  /** The Writes tab's reads (NIC-1901). */
  readonly writes: {
    /** The configured sources' names, to filter by. */
    readonly sources: readonly string[];
    /** The writes held since `since` (`readWriteRows`). */
    readonly read: (
      since: Date,
      now: Date,
      filter: WritesFilter,
    ) => Promise<{ readonly rows: readonly WriteRow[]; readonly truncated: boolean }>;
    /** What is off (`WritesSwitch.state`). */
    readonly off: () => Promise<WritesOff>;
  };
  /** People's and public channels' names (`createSlackNames`). Without it the tabs show ids only. */
  readonly names?: ((ids: Iterable<string>) => Promise<Names>) | undefined;
}

const SessionSchema = z.object({ userId: z.string(), exp: z.number() });
/**
 * The tabs besides Usage. Signing in opens the one that was asked for (NIC-2461). `live-reloading`
 * is the Live tab with reloading on (NIC-2585): a name for the sign-in's state, not a page's `tab`.
 */
const TabSchema = z.enum(["live", "live-reloading", "writes"]).optional().catch(undefined);
type Tab = z.infer<typeof TabSchema>;
const SignInSchema = z.object({ state: z.string(), nonce: z.string(), exp: z.number() });

/**
 * The admin page (NIC-1636), behind "Sign in with Slack". Only `coworker.admins` get a session,
 * and the page checks the list again on every request: taking someone off it locks them out once
 * the change is deployed. It also asks Slack whether the account is deactivated (NIC-2562). The session is a signed cookie holding the Slack user id and its
 * expiry; signing out clears it in that browser only, and the cookie stops working after
 * `SESSION_HOURS` either way.
 *
 * The page shows whether the coworker is paused, with a button to pause or resume it (NIC-1662),
 * and the month's spend (`usageHtml`). Its forms that change something (pause, resume and the CSV
 * export) and signing out are POSTs that only the session cookie authorizes. Two checks keep
 * other sites from sending one (NIC-1668):
 *
 * - The cookie is SameSite=Lax, so a browser leaves it off another site's POST. "Site" is the
 *   registrable domain: `execute-api.<region>.amazonaws.com` is on the Public Suffix List for
 *   the regions listed there (34 when checked, December 2026), so another API Gateway API counts as
 *   another site. A region missing from the list, or a custom domain that shares a site with other
 *   pages, wouldn't be protected by SameSite alone.
 * - A POST must carry an `Origin` header equal to the page's own origin, or it changes nothing and
 *   gets 403. Browsers send the real origin on the page's own form POSTs as long as the page's
 *   Referrer-Policy isn't `no-referrer`, under which they send `null`; it is `same-origin`
 *   (`PAGE_HEADERS`).
 */
export async function handleAdmin(request: AdminRequest, deps: AdminDeps): Promise<AdminResponse> {
  const route = `${request.method} ${request.path}`;
  if (request.method === "POST" && request.sentOrigin !== request.origin) {
    return page(403, "Not changed", `<p>${escapeHtml(CROSS_SITE_TEXT)}</p>`);
  }
  switch (route) {
    case `GET ${ADMIN_ROUTES.page}`:
      return showPage(request, deps);
    case `GET ${ADMIN_ROUTES.signIn}`:
      return startSignIn(request, deps);
    case `GET ${ADMIN_ROUTES.callback}`:
      return finishSignIn(request, deps);
    case `POST ${ADMIN_ROUTES.exportCsv}`:
      return exportCsv(request, deps);
    case `POST ${ADMIN_ROUTES.pause}`:
      return setPaused(request, deps, true);
    case `POST ${ADMIN_ROUTES.resume}`:
      return setPaused(request, deps, false);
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

/** The refusal for a session whose person may no longer use the page, or undefined for an admin. */
async function refusal(userId: string, deps: AdminDeps): Promise<AdminResponse | undefined> {
  const clear = [clearCookie(SESSION_COOKIE)];
  if (!deps.admins.has(userId)) return refused(userId, clear);
  try {
    if ((await deps.deactivated?.(userId)) !== true) return undefined;
  } catch (error) {
    console.warn(
      "coworker: the admin page couldn't ask Slack whether an admin's account is active",
      errorText(error),
    );
    return undefined;
  }
  return page(
    403,
    "Account deactivated",
    `<p>The Slack account <code>${escapeHtml(userId)}</code> is deactivated, so it can't use this page.</p>`,
    clear,
  );
}

async function showPage(request: AdminRequest, deps: AdminDeps): Promise<AdminResponse> {
  const userId = sessionUser(request, deps);
  if (userId === undefined) {
    if (isWritesFilter(request)) return filterNeedsSignIn();
    return redirect(withTab(ADMIN_ROUTES.signIn, askedTab(request)));
  }
  const no = await refusal(userId, deps);
  if (no !== undefined) return no;
  if (request.query.get("tab") === "live") return showLive(request, deps, userId);
  if (request.query.get("tab") === "writes") return showWrites(request, deps, userId);
  // The switch is read on its own, so a failed spend read can't hide it when it is needed most.
  const [spend, state] = await Promise.allSettled([
    Promise.all([deps.spendReport(10), deps.dailySpend()]),
    deps.pauseSwitch.state(),
  ]);
  if (state.status === "rejected") {
    console.error("coworker: the admin page couldn't read the switch", errorText(state.reason));
    return page(
      500,
      "Usage",
      "<p>The switch couldn't be read. Try again shortly, or use <code>/coworker pause</code> in Slack.</p>",
    );
  }
  const paused: PauseState | undefined = state.value;
  const ids = [userId, ...(paused === undefined ? [] : [paused.pausedBy])];
  if (spend.status === "fulfilled") {
    const [{ topChannels, topPeople }] = spend.value;
    ids.push(...topChannels.map((c) => c.channelId), ...topPeople.map((p) => p.userId));
  }
  const names = await namesOf(deps, ids);
  let usage: string;
  if (spend.status === "fulfilled") {
    const [report, days]: [SpendReport, readonly DaySpend[]] = spend.value;
    usage = usageHtml({ report, days, capUsd: deps.capUsd, names }, exportForm());
  } else {
    console.error("coworker: the admin page couldn't read the spend", errorText(spend.reason));
    usage = "<p>The spend couldn't be read. Try again shortly.</p>";
  }
  const notice = noticeHtml(request.query.get("done"), paused !== undefined);
  return page(
    200,
    "Usage",
    `${headingHtml("Usage")}${notice}${switchHtml(paused, names)}${usage}`,
    [],
    headerHtml("usage", userId, names),
  );
}

/**
 * The Live tab (NIC-1867): the turns queued and running, today's finished turns with their tool
 * calls and spend, the pauses and today's totals. Read-only, for admins only like the rest of the
 * page, and a GET: it changes nothing. Opened with `refresh=on`, it reloads itself every
 * `LIVE_REFRESH_SECONDS` with a meta refresh, since the page runs no script. Each reload puts
 * keyboard focus back at the top, so it stays still until asked (NIC-2579).
 */
async function showLive(
  request: AdminRequest,
  deps: AdminDeps,
  userId: string,
): Promise<AdminResponse> {
  const now = deps.now();
  const [view, state] = await Promise.allSettled([deps.live(now), deps.pauseSwitch.state()]);
  const refresh = request.query.get("refresh") === "on";
  const controls = refresh
    ? `<p class="quiet">Reloads every ${LIVE_REFRESH_SECONDS} seconds. <a href="${LIVE_TAB}">Stop reloading</a></p>`
    : `<p class="quiet"><a href="${LIVE_TAB}">Reload now</a> · <a href="${LIVE_TAB}&amp;refresh=on">Reload every ${LIVE_REFRESH_SECONDS} seconds</a></p>`;
  const ids = [userId];
  if (view.status === "fulfilled") ids.push(...liveIds(view.value));
  if (state.status === "fulfilled" && state.value !== undefined) ids.push(state.value.pausedBy);
  const names = await namesOf(deps, ids);
  let body: string;
  if (view.status === "fulfilled" && state.status === "fulfilled") {
    body = liveHtml(view.value, state.value, names);
  } else {
    for (const result of [view, state]) {
      if (result.status === "rejected") {
        console.error(
          "coworker: the admin page couldn't read the live view",
          errorText(result.reason),
        );
      }
    }
    body = "<p>What the coworker is doing couldn't be read. Try again shortly.</p>";
  }
  return page(
    200,
    "Live",
    `${headingHtml("Live", controls)}${body}`,
    [],
    headerHtml("live", userId, names),
    refresh
      ? `<meta http-equiv="refresh" content="${LIVE_REFRESH_SECONDS}; url=${LIVE_TAB}&amp;refresh=on">`
      : "",
  );
}

/**
 * The Writes tab (NIC-1901): each write held in the last `WRITES_TAB_DAYS` days, who asked, who
 * decided and how it ended, and whether writes are off. Read-only, for admins only like the rest
 * of the page, and a GET. With `format=csv` it answers the same rows as a CSV download.
 */
async function showWrites(
  request: AdminRequest,
  deps: AdminDeps,
  userId: string,
): Promise<AdminResponse> {
  const now = deps.now();
  const since = new Date(now.getTime() - WRITES_TAB_DAYS * 86_400_000);
  const { filter, refused } = writesFilter(request.query);
  const csv = request.query.get("format") === "csv";
  // The page says which filter it left out. A file can't, and would hold everyone's writes.
  if (csv && refused.length > 0) {
    return page(
      400,
      "Writes",
      `<p>The ${refused.join(" and ")} filter isn't one this tab knows.</p>`,
    );
  }
  const [read, off] = await Promise.allSettled([
    deps.writes.read(since, now, filter),
    csv ? Promise.resolve(undefined) : deps.writes.off(),
  ]);
  for (const result of [read, off]) {
    if (result.status === "rejected") {
      console.error("coworker: the admin page couldn't read the writes", errorText(result.reason));
    }
  }
  if (read.status === "rejected" || off.status === "rejected") {
    return page(500, "Writes", "<p>The writes couldn't be read. Try again shortly.</p>");
  }
  if (csv) {
    // The file outlives the page that warns of it, so its name says that it isn't all (NIC-2507).
    const cut = read.value.truncated ? `-newest-${String(read.value.rows.length)}-only` : "";
    return {
      status: 200,
      headers: {
        ...PAGE_HEADERS,
        "content-type": "text/csv; charset=utf-8",
        "content-disposition": `attachment; filename="coworker-writes-${now.toISOString().slice(0, 10)}${cut}.csv"`,
      },
      cookies: [],
      body: writesCsv(read.value.rows),
    };
  }
  const switched: WritesOff = off.value ?? { sources: new Map() };
  const names = await namesOf(deps, [
    userId,
    ...[switched.all, ...switched.sources.values()].flatMap((o) => (o === undefined ? [] : [o.by])),
    ...read.value.rows.flatMap((row) => (row.askerId === null ? [] : [row.askerId])),
  ]);
  const body = writesHtml(
    {
      asOf: now,
      since,
      rows: read.value.rows,
      truncated: read.value.truncated,
      off: switched,
      sources: deps.writes.sources,
      filter,
      refused,
    },
    names,
  );
  return page(
    200,
    "Writes",
    `${headingHtml("Writes")}${body}`,
    [],
    headerHtml("writes", userId, names),
  );
}

/** The names to show, read only once the ids are known to be on the page. */
async function namesOf(deps: AdminDeps, ids: Iterable<string>): Promise<Names> {
  return deps.names === undefined ? new Map() : deps.names(ids);
}

/** The Slack ids the Live tab shows. */
function liveIds(view: LiveView): string[] {
  return [
    ...[...view.open, ...view.finished].flatMap((turn) => [turn.channelId, turn.userId]),
    ...view.pausedChannels.map((c) => c.channelId),
    ...view.enabledChannels.flatMap((c) =>
      c.enabledBy === null ? [c.channelId] : [c.channelId, c.enabledBy],
    ),
  ];
}

/** The top of every tab: the links between them, who is signed in, and signing out. */
function headerHtml(current: "usage" | "live" | "writes", userId: string, names: Names): string {
  const usage =
    current === "usage" ? "<strong>Usage</strong>" : `<a href="${ADMIN_ROUTES.page}">Usage</a>`;
  const live = current === "live" ? "<strong>Live</strong>" : `<a href="${LIVE_TAB}">Live</a>`;
  const writes =
    current === "writes" ? "<strong>Writes</strong>" : `<a href="${WRITES_TAB}">Writes</a>`;
  return `<nav>${usage}${live}${writes}</nav><div class="who"><p>Signed in as ${idHtml(userId, names)}</p>${signOutForm()}</div>`;
}

/**
 * What the page says after a form, by the `done` it redirects with. A switch notice shows only
 * while the switch is still as it says: a reload after another admin flipped it shows none.
 */
const NOTICES: ReadonlyMap<string, { readonly text: string; readonly whilePaused?: boolean }> =
  new Map([
    ["export", { text: "This month's CSV is on its way to you in Slack." }],
    [
      "paused",
      {
        text: "Paused. The coworker starts no new turn anywhere until an admin resumes it. Turns already running finish.",
        whilePaused: true,
      },
    ],
    ["already-paused", { text: "The coworker was already paused.", whilePaused: true }],
    ["resumed", { text: "Resumed. The coworker is answering again.", whilePaused: false }],
    ["not-paused", { text: "The coworker wasn't paused, so nothing changed.", whilePaused: false }],
  ]);

function noticeHtml(done: string | null, paused: boolean): string {
  const notice = done === null ? undefined : NOTICES.get(done);
  if (notice === undefined) return "";
  if (notice.whilePaused !== undefined && notice.whilePaused !== paused) return "";
  return `<p class="note" role="status">${escapeHtml(notice.text)}</p>`;
}

/** The kill switch's state and the one button that flips it. */
function switchHtml(paused: PauseState | undefined, names: Names): string {
  if (paused === undefined) {
    return `<section class="panel"><div><h2>Answering</h2><p class="quiet">Pausing the coworker stops every new turn, everywhere, until an admin resumes it. A write approved meanwhile fails and has to be asked for again, and a routine's run due then is skipped.</p></div><form method="post" action="${ADMIN_ROUTES.pause}"><button type="submit">Pause the coworker</button></form></section>`;
  }
  return `<section class="panel is-warn"><div><h2>Paused</h2><p class="quiet">Paused by ${idHtml(paused.pausedBy, names)} at ${escapeHtml(paused.pausedAt.toISOString())}. Anyone who asks is told it is paused. A write approved meanwhile fails and has to be asked for again, and a routine's run due then is skipped.</p></div><form method="post" action="${ADMIN_ROUTES.resume}"><button class="main" type="submit">Resume the coworker</button></form></section>`;
}

async function setPaused(
  request: AdminRequest,
  deps: AdminDeps,
  pause: boolean,
): Promise<AdminResponse> {
  const userId = sessionUser(request, deps);
  if (userId === undefined) return sessionEnded();
  const no = await refusal(userId, deps);
  if (no !== undefined) return no;
  let done: string;
  try {
    if (pause) {
      done = (await deps.pauseSwitch.pause(userId)) ? "paused" : "already-paused";
    } else {
      done = (await deps.pauseSwitch.resume(userId)) ? "resumed" : "not-paused";
    }
  } catch (error) {
    console.error("coworker: the admin page couldn't change the kill switch", errorText(error));
    return page(500, "Usage", "<p>The switch couldn't be changed. Try again shortly.</p>");
  }
  return redirect(`${ADMIN_ROUTES.page}?done=${done}`, [], 303);
}

async function exportCsv(request: AdminRequest, deps: AdminDeps): Promise<AdminResponse> {
  const userId = sessionUser(request, deps);
  if (userId === undefined) return sessionEnded();
  const no = await refusal(userId, deps);
  if (no !== undefined) return no;
  try {
    await deps.requestSpendExport(userId);
  } catch (error) {
    console.error("coworker: the admin page couldn't queue a spend export", errorText(error));
    return page(500, "Usage", "<p>The CSV couldn't be requested. Try again shortly.</p>");
  }
  return redirect(`${ADMIN_ROUTES.page}?done=export`, [], 303);
}

function startSignIn(request: AdminRequest, deps: AdminDeps): AdminResponse {
  // The tab goes in the state, not the cookie: Slack sends it back however long the sign-in takes,
  // so the page for one that expired can still link to the tab.
  const tab = askedTab(request);
  const state = tab === undefined ? randomToken() : `${tab}.${randomToken()}`;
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
  const tab = TabSchema.parse(state.split(".")[0]);
  const name = signInCookieName(state);
  const clear = [clearCookie(name)];
  const started = SignInSchema.safeParse(verify(deps.key, request.cookies[name]));
  const code = request.query.get("code");
  if (
    !started.success ||
    started.data.exp <= deps.now().getTime() ||
    !safeEqual(state, started.data.state)
  ) {
    return failed("The sign-in expired or was started in another browser.", clear, tab);
  }
  if (code === null || code === "") return failed("Slack didn't sign you in.", clear, tab);
  let person: SignedInPerson;
  try {
    person = await deps.exchange(code, redirectUri(request), started.data.nonce);
  } catch (error) {
    if (!(error instanceof SignInError)) throw error;
    console.error("coworker: an admin sign-in failed:", error.message);
    return failed("Slack didn't confirm who you are.", clear, tab);
  }
  if (!deps.admins.has(person.userId)) return refused(person.userId, clear);
  const exp = deps.now().getTime() + SESSION_HOURS * 3_600_000;
  const session = sign(deps.key, { userId: person.userId, exp });
  return redirect(withTab(ADMIN_ROUTES.page, tab), [
    ...clear,
    setCookie(SESSION_COOKIE, session, SESSION_HOURS * 3600),
  ]);
}

/** The tab the request names, or undefined for Usage and for any other name. */
function askedTab(request: AdminRequest): Tab {
  const tab = TabSchema.parse(request.query.get("tab") ?? undefined);
  return tab === "live" && request.query.get("refresh") === "on" ? "live-reloading" : tab;
}

function withTab(path: string, tab: Tab): string {
  if (tab === "live-reloading") return `${path}?tab=live&refresh=on`;
  return tab === undefined ? path : `${path}?tab=${tab}`;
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

/**
 * The answer to a form sent with no valid session (NIC-2071). A page, not a redirect to sign in:
 * the page's `form-action 'self'` stops a form's redirect to Slack, and nothing would say that the
 * change wasn't made.
 */
function sessionEnded(): AdminResponse {
  return page(
    401,
    "Not changed",
    `<p>Your session has ended, so nothing was changed. Sign in, then try again.</p>${signInLink()}`,
  );
}

/** Whether the request is the Writes tab's filter form, which always sends `source`. */
function isWritesFilter({ query }: AdminRequest): boolean {
  return query.get("tab") === "writes" && query.has("source");
}

/** The filter form's answer with no valid session: a page, for the reason above (NIC-2200). */
function filterNeedsSignIn(): AdminResponse {
  return page(
    401,
    "Session ended",
    `<p>Your session has ended. Sign in, then filter the writes again.</p>${signInLink("writes")}`,
  );
}

function failed(message: string, cookies: string[], tab?: Tab): AdminResponse {
  return page(400, "Sign-in failed", `<p>${escapeHtml(message)}</p>${signInLink(tab)}`, cookies);
}

function signInLink(tab?: Tab): string {
  return `<p><a class="button main" href="${escapeHtml(withTab(ADMIN_ROUTES.signIn, tab))}">Sign in with Slack</a></p>`;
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
  // Not no-referrer: under it a browser sends `Origin: null` on the page's own form POSTs, which
  // the Origin check refuses (NIC-1668). same-origin still sends no referrer to other sites.
  "referrer-policy": "same-origin",
  "x-content-type-options": "nosniff",
} as const;

function page(
  status: number,
  title: string,
  body: string,
  cookies: string[] = [],
  header?: string,
  head?: string,
): AdminResponse {
  return {
    status,
    headers: { ...PAGE_HEADERS, "content-type": "text/html; charset=utf-8" },
    cookies,
    body: pageHtml({ title, body, header, head }),
  };
}

/**
 * The page a browser gets when the admin page isn't set up (404), or failed to load
 * (500), in place of a blank one (NIC-2557). `text` never says why it failed: that is logged.
 */
export function brokenPage(status: 404 | 500, text: string): AdminResponse {
  const title = status === 404 ? "Not set up" : "Something went wrong";
  return page(status, title, `<p>${escapeHtml(text)}</p>`);
}

/** A redirect: 302, or 303 after a POST so the browser follows it with a GET. */
function redirect(location: string, cookies: string[] = [], status = 302): AdminResponse {
  return { status, headers: { ...PAGE_HEADERS, location }, cookies, body: "" };
}
