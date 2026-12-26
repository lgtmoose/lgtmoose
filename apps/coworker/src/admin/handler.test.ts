import { describe, expect, it, vi } from "vitest";

import {
  ADMIN_ROUTES,
  CROSS_SITE_TEXT,
  handleAdmin,
  LIVE_REFRESH_SECONDS,
  LIVE_TAB,
  SESSION_HOURS,
  type AdminDeps,
  type AdminRequest,
  type AdminResponse,
} from "./handler.js";
import {
  cookieKey,
  escapeHtml,
  parseCookies,
  sign,
  SESSION_COOKIE,
  SIGN_IN_COOKIE,
  signInCookieName,
} from "./http.js";
import type { DaySpend, SpendReport } from "../model/index.js";
import type { PauseState, PauseSwitch } from "../pause/index.js";
import { SignInError, type SignedInPerson } from "./slack-sign-in.js";
import type { LiveView } from "./live.js";
import { WRITES_CSV_HEADER, WRITES_TAB } from "./writes-page.js";
import type { WriteOutcome, WriteRow } from "./writes.js";

const ORIGIN = "https://chat.example.com";
const NOW = new Date("2026-12-01T12:00:00Z");
const KEY = cookieKey("client-secret");

const REPORT: SpendReport = {
  period: "2026-12",
  asOf: new Date("2026-12-11T00:00:00Z"),
  settledUsd: 40,
  openUsd: 2.5,
  turns: 17,
  topChannels: [
    { workspaceId: "T1", channelId: "C0GENERAL", costUsd: 30 },
    { workspaceId: "T1", channelId: "C<script>", costUsd: 12.5 },
  ],
  dmUsd: 3.25,
  topPeople: [{ workspaceId: "T1", userId: "U0ANA", costUsd: 42.5 }],
};
/** A Live tab with one running turn and one tool call. */
const LIVE: LiveView = {
  asOf: NOW,
  caps: { maxToolCalls: 20, maxTokens: 400_000, maxSeconds: 120, maxCostUsd: 1 },
  maxAttempts: 3,
  open: [
    {
      id: "42",
      state: "running",
      reason: undefined,
      channelId: "C0GENERAL",
      userId: "U0ANA",
      attempts: 1,
      enqueuedAt: new Date("2026-12-01T11:59:00Z"),
      startedAt: new Date("2026-12-01T11:59:01Z"),
      endedAt: undefined,
      waitedSeconds: 1,
      ranSeconds: 59,
      calls: [
        {
          tool: "linear__get_issue",
          outcome: "ok",
          at: new Date("2026-12-01T11:59:30Z"),
          resultBytes: 12,
        },
      ],
      latestCalls: 1,
      costUsd: 0,
      heldUsd: 1,
      spentNothing: false,
    },
  ],
  finished: [],
  finishedCount: 0,
  today: {
    turns: 1,
    done: 0,
    spentNothing: 0,
    failed: 0,
    dropped: 0,
    open: 1,
    costUsd: 0,
    heldUsd: 1,
  },
  pausedChannels: [],
  enabledChannels: [],
  truncated: false,
};

/** One held write in each outcome, newest first, as `readWriteRows` returns them. */
const WRITE_OUTCOMES: readonly WriteOutcome[] = [
  "pending",
  "expired",
  "denied",
  "approved",
  "running",
  "done",
  "failed",
];
const WRITES: readonly WriteRow[] = WRITE_OUTCOMES.map((outcome, index) => ({
  id: `00000000-0000-4000-8000-00000000000${index}`,
  heldAt: new Date(NOW.getTime() - (index + 1) * 60_000),
  platform: "slack",
  askerId: "U0ANA",
  tool: "linear__save_issue",
  source: "linear",
  title: `Run linear__save_issue ${outcome}`,
  outcome,
  failure: outcome === "failed" ? "writes-off" : null,
  decidedBy: ["denied", "approved", "running", "done", "failed"].includes(outcome) ? "asker" : null,
  decidedAt: ["denied", "approved", "running", "done", "failed"].includes(outcome) ? NOW : null,
  finishedAt: ["done", "failed"].includes(outcome) ? NOW : null,
}));

const DAYS: DaySpend[] = [
  { day: "2026-12-01", costUsd: 10, turns: 4 },
  { day: "2026-12-03", costUsd: 32.5, turns: 13 },
];

function deps(overrides: Partial<AdminDeps> = {}): AdminDeps {
  return {
    client: { clientId: "client-id", clientSecret: "client-secret" },
    key: KEY,
    admins: new Set(["U0ADMIN"]),
    now: () => NOW,
    exchange: vi.fn(async (): Promise<SignedInPerson> => ({ userId: "U0ADMIN" })),
    capUsd: 100,
    spendReport: async () => REPORT,
    dailySpend: async () => DAYS,
    requestSpendExport: async () => undefined,
    pauseSwitch: switchFake().pauseSwitch,
    live: async () => LIVE,
    writes: {
      sources: ["github", "linear"],
      read: async () => ({ rows: WRITES, truncated: false }),
      off: async () => ({ sources: new Map() }),
    },
    ...overrides,
  };
}

/** A kill switch in memory, recording each change. */
function switchFake(initial?: PauseState) {
  let state = initial;
  const changes: string[] = [];
  const pauseSwitch: PauseSwitch = {
    state: async () => state,
    pause: async (userId) => {
      changes.push(`pause ${userId}`);
      if (state !== undefined) return false;
      state = { pausedBy: userId, pausedAt: NOW };
      return true;
    },
    resume: async () => {
      changes.push("resume");
      const was = state !== undefined;
      state = undefined;
      return was;
    },
  };
  return { pauseSwitch, changes, state: () => state };
}

function request(
  method: string,
  path: string,
  cookies: Record<string, string> = {},
  query = "",
): AdminRequest {
  const params = new URLSearchParams(query);
  return { method, path, query: params, cookies, origin: ORIGIN, sentOrigin: ORIGIN };
}

/** The cookies a response sets, by name, with their attributes. */
function setCookies(response: AdminResponse): Record<string, string> {
  return Object.fromEntries(
    response.cookies.map((cookie) => {
      const at = cookie.indexOf("=");
      return [cookie.slice(0, at), cookie.slice(at + 1)];
    }),
  );
}

function cookieValue(response: AdminResponse, name: string): string {
  return setCookies(response)[name]!.split(";")[0]!;
}

function session(userId: string, exp = NOW.getTime() + 60_000): Record<string, string> {
  return { [SESSION_COOKIE]: sign(KEY, { userId, exp }) };
}

/** Starts a sign-in and returns its cookie and the state sent to Slack. */
async function startSignIn(admin: AdminDeps, query = "") {
  const started = await handleAdmin(request("GET", ADMIN_ROUTES.signIn, {}, query), admin);
  const location = new URL(started.headers.location!);
  const state = location.searchParams.get("state")!;
  const name = signInCookieName(state);
  return {
    location,
    name,
    cookies: { [name]: cookieValue(started, name) },
    state,
    nonce: location.searchParams.get("nonce")!,
  };
}

describe("handleAdmin", () => {
  it("sends a visitor without a session to sign in", async () => {
    const response = await handleAdmin(request("GET", ADMIN_ROUTES.page), deps());
    expect(response.status).toBe(302);
    expect(response.headers.location).toBe(ADMIN_ROUTES.signIn);
  });

  it.each([
    ["tab=live", "?tab=live"],
    ["tab=live&refresh=off", "?tab=live"],
    ["tab=live&refresh=on", "?tab=live&refresh=on"],
    ["tab=writes&refresh=on", "?tab=writes"],
    ["tab=writes&format=csv", "?tab=writes"],
    ["done=paused", ""],
    ["tab=https://evil.example", ""],
  ])("opens the tab that was asked for after signing in: %s (NIC-2461)", async (query, tab) => {
    const admin = deps();
    const asked = await handleAdmin(request("GET", ADMIN_ROUTES.page, {}, query), admin);
    expect(asked.headers.location).toBe(`${ADMIN_ROUTES.signIn}${tab}`);
    const { cookies, state } = await startSignIn(admin, tab.slice(1));
    const back = await handleAdmin(
      request("GET", ADMIN_ROUTES.callback, cookies, `code=c&state=${state}`),
      admin,
    );
    expect(back.headers.location).toBe(`${ADMIN_ROUTES.page}${tab}`);
  });

  it("keeps the tab in the link to sign in again after a sign-in that expired or failed (NIC-2461)", async () => {
    const admin = deps();
    const { cookies, state } = await startSignIn(admin, "tab=live");
    const late = { ...admin, now: () => new Date(NOW.getTime() + 11 * 60_000) };
    const refusing = {
      ...admin,
      exchange: vi.fn(async () => {
        throw new SignInError("timed out");
      }),
    };
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    for (const [use, jar, code] of [
      [late, cookies, "&code=c"],
      // A browser drops the expired cookie.
      [late, {}, "&code=c"],
      [admin, cookies, ""],
      [refusing, cookies, "&code=c"],
    ] as const) {
      const back = await handleAdmin(
        request("GET", ADMIN_ROUTES.callback, jar, `state=${state}${code}`),
        use,
      );
      expect(back.status).toBe(400);
      expect(back.body).toContain(`href="${ADMIN_ROUTES.signIn}?tab=live"`);
    }
  });

  it("sends sign-in to Slack with a state and nonce kept in a signed cookie", async () => {
    const { location, name, cookies, state, nonce } = await startSignIn(deps());
    expect(`${location.origin}${location.pathname}`).toBe(
      "https://slack.com/openid/connect/authorize",
    );
    expect(location.searchParams.get("client_id")).toBe("client-id");
    expect(location.searchParams.get("scope")).toBe("openid");
    expect(location.searchParams.get("redirect_uri")).toBe(`${ORIGIN}${ADMIN_ROUTES.callback}`);
    expect(state).not.toBe("");
    expect(nonce).not.toBe(state);
    expect(name.startsWith(`${SIGN_IN_COOKIE}_`)).toBe(true);
    expect(cookies[name]).toContain(".");
  });

  it("gives a sign-in ten minutes, and the session it starts twelve hours (NIC-2553)", async () => {
    const minutes = (count: number) => new Date(NOW.getTime() + count * 60_000);
    const started = await handleAdmin(request("GET", ADMIN_ROUTES.signIn), deps());
    const state = new URL(started.headers.location!).searchParams.get("state")!;
    const name = signInCookieName(state);
    expect(setCookies(started)[name]).toContain("Max-Age=600;");
    const back = (at: Date) =>
      handleAdmin(
        request(
          "GET",
          ADMIN_ROUTES.callback,
          { [name]: cookieValue(started, name) },
          `code=the-code&state=${state}`,
        ),
        deps({ now: () => at }),
      );
    expect(setCookies(await back(minutes(10)))[SESSION_COOKIE]).toBeUndefined();
    const signedIn = await back(minutes(9));
    const cookies = { [SESSION_COOKIE]: cookieValue(signedIn, SESSION_COOKIE) };
    const page = (at: Date) =>
      handleAdmin(request("GET", ADMIN_ROUTES.page, cookies), deps({ now: () => at }));
    expect((await page(minutes(9 + 12 * 60 - 1))).status).toBe(200);
    expect((await page(minutes(9 + 12 * 60))).status).toBe(302);
  });

  it("signs an admin in and shows them the page", async () => {
    const admin = deps();
    const { name, cookies, state, nonce } = await startSignIn(admin);
    const back = await handleAdmin(
      request("GET", ADMIN_ROUTES.callback, cookies, `code=the-code&state=${state}`),
      admin,
    );
    expect(admin.exchange).toHaveBeenCalledWith(
      "the-code",
      `${ORIGIN}${ADMIN_ROUTES.callback}`,
      nonce,
    );
    expect(back.status).toBe(302);
    expect(back.headers.location).toBe(ADMIN_ROUTES.page);
    const set = setCookies(back);
    expect(set[SESSION_COOKIE]).toContain(`Max-Age=${SESSION_HOURS * 3600}`);
    expect(set[SESSION_COOKIE]).toContain("HttpOnly; Secure; SameSite=Lax");
    expect(set[name]).toContain("Max-Age=0");

    const shown = await handleAdmin(
      request(
        "GET",
        ADMIN_ROUTES.page,
        parseCookies([`${SESSION_COOKIE}=${cookieValue(back, SESSION_COOKIE)}`]),
      ),
      admin,
    );
    expect(shown.status).toBe(200);
    expect(shown.body).toContain("Signed in as <code>U0ADMIN</code>");
    expect(shown.headers["content-security-policy"]).toContain("default-src 'none'");
  });

  it("refuses someone who isn't an admin, without a session", async () => {
    const admin = deps({ exchange: vi.fn(async () => ({ userId: "U0BEN" })) });
    const { cookies, state } = await startSignIn(admin);
    const back = await handleAdmin(
      request("GET", ADMIN_ROUTES.callback, cookies, `code=the-code&state=${state}`),
      admin,
    );
    expect(back.status).toBe(403);
    expect(back.body).toContain("isn't one of the coworker's admins");
    expect(setCookies(back)[SESSION_COOKIE]).toBeUndefined();
  });

  it("refuses a session whose person is no longer an admin, and clears it", async () => {
    const response = await handleAdmin(request("GET", ADMIN_ROUTES.page, session("U0BEN")), deps());
    expect(response.status).toBe(403);
    expect(setCookies(response)[SESSION_COOKIE]).toContain("Max-Age=0");
  });

  it("refuses an admin whose Slack account is deactivated, and changes nothing (NIC-2562)", async () => {
    const { pauseSwitch, changes } = switchFake();
    const requestSpendExport = vi.fn(async () => undefined);
    const spendReport = vi.fn(async () => REPORT);
    const live = vi.fn(async () => LIVE);
    const admin = deps({
      deactivated: async (userId) => userId === "U0ADMIN",
      pauseSwitch,
      requestSpendExport,
      spendReport,
      live,
    });
    for (const [method, path, query] of [
      ["GET", ADMIN_ROUTES.page, ""],
      ["GET", ADMIN_ROUTES.page, "tab=live"],
      ["GET", ADMIN_ROUTES.page, "tab=writes"],
      ["POST", ADMIN_ROUTES.pause, ""],
      ["POST", ADMIN_ROUTES.resume, ""],
      ["POST", ADMIN_ROUTES.exportCsv, ""],
    ] as const) {
      const response = await handleAdmin(request(method, path, session("U0ADMIN"), query), admin);
      expect(response.status).toBe(403);
      expect(response.body).toContain("is deactivated");
      expect(setCookies(response)[SESSION_COOKIE]).toContain("Max-Age=0");
    }
    expect(changes).toEqual([]);
    expect(requestSpendExport).not.toHaveBeenCalled();
    expect(spendReport).not.toHaveBeenCalled();
    expect(live).not.toHaveBeenCalled();
  });

  it("lets an admin pause the coworker when Slack can't say whether they are active (NIC-2562)", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { pauseSwitch, changes } = switchFake();
    const deactivated = async () => Promise.reject(new Error("timeout"));
    const response = await handleAdmin(
      request("POST", ADMIN_ROUTES.pause, session("U0ADMIN")),
      deps({ deactivated, pauseSwitch }),
    );
    expect(response.status).toBe(303);
    expect(changes).toEqual(["pause U0ADMIN"]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("couldn't ask Slack"), "timeout");
    warn.mockRestore();
  });

  it("doesn't take an expired, forged or tampered session", async () => {
    const forged = {
      [SESSION_COOKIE]: sign(cookieKey("another"), {
        userId: "U0ADMIN",
        exp: NOW.getTime() + 60_000,
      }),
    };
    const tampered = session("U0ADMIN")[SESSION_COOKIE]!.replace(/^./, "x");
    for (const cookies of [
      session("U0ADMIN", NOW.getTime()),
      forged,
      { [SESSION_COOKIE]: tampered },
      { [SESSION_COOKIE]: "garbage" },
    ]) {
      const response = await handleAdmin(request("GET", ADMIN_ROUTES.page, cookies), deps());
      expect(response.status).toBe(302);
      expect(response.headers.location).toBe(ADMIN_ROUTES.signIn);
    }
  });

  it("signs in from two tabs started one after the other, each with its own cookie (NIC-1652)", async () => {
    const admin = deps();
    const first = await startSignIn(admin);
    const second = await startSignIn(admin);
    expect(first.name).not.toBe(second.name);
    const browser = { ...first.cookies, ...second.cookies };
    for (const [tab, other] of [
      [first, second],
      [second, first],
    ] as const) {
      const back = await handleAdmin(
        request("GET", ADMIN_ROUTES.callback, browser, `code=the-code&state=${tab.state}`),
        admin,
      );
      expect(back.status).toBe(302);
      expect(back.headers.location).toBe(ADMIN_ROUTES.page);
      expect(setCookies(back)[tab.name]).toContain("Max-Age=0");
      expect(setCookies(back)[other.name]).toBeUndefined();
    }
    expect(admin.exchange).toHaveBeenNthCalledWith(1, "the-code", expect.any(String), first.nonce);
    expect(admin.exchange).toHaveBeenNthCalledWith(2, "the-code", expect.any(String), second.nonce);
  });

  it("refuses a callback whose state doesn't match or whose sign-in expired", async () => {
    const admin = deps();
    const { name, cookies, state } = await startSignIn(admin);
    const other = await startSignIn(admin);
    const cases = [
      request("GET", ADMIN_ROUTES.callback, cookies, "code=c&state=other"),
      request(
        "GET",
        ADMIN_ROUTES.callback,
        { [name]: other.cookies[other.name]! },
        `code=c&state=${state}`,
      ),
      request("GET", ADMIN_ROUTES.callback, {}, `code=c&state=${state}`),
      request("GET", ADMIN_ROUTES.callback, cookies, "code=c"),
    ];
    for (const callback of cases) {
      const response = await handleAdmin(callback, admin);
      expect(response.status).toBe(400);
      expect(setCookies(response)[SESSION_COOKIE]).toBeUndefined();
    }
    const later = deps({ now: () => new Date(NOW.getTime() + 11 * 60_000) });
    const expired = await handleAdmin(
      request("GET", ADMIN_ROUTES.callback, cookies, `code=c&state=${state}`),
      later,
    );
    expect(expired.status).toBe(400);
    expect(admin.exchange).not.toHaveBeenCalled();
    expect(later.exchange).not.toHaveBeenCalled();
  });

  it("refuses a callback without a code, as when the person cancels at Slack", async () => {
    const admin = deps();
    const { cookies, state } = await startSignIn(admin);
    const response = await handleAdmin(
      request("GET", ADMIN_ROUTES.callback, cookies, `error=access_denied&state=${state}`),
      admin,
    );
    expect(response.status).toBe(400);
    expect(admin.exchange).not.toHaveBeenCalled();
  });

  it("shows a failed sign-in when Slack doesn't confirm who signed in", async () => {
    const admin = deps({
      exchange: vi.fn(async () => {
        throw new SignInError("the ID token's nonce doesn't match");
      }),
    });
    const { cookies, state } = await startSignIn(admin);
    const response = await handleAdmin(
      request("GET", ADMIN_ROUTES.callback, cookies, `code=c&state=${state}`),
      admin,
    );
    expect(response.status).toBe(400);
    expect(response.body).toContain("Slack didn&#39;t confirm who you are.");
    expect(response.body).not.toContain("nonce");
  });

  it("signs out by clearing the session", async () => {
    const response = await handleAdmin(
      request("POST", ADMIN_ROUTES.signOut, session("U0ADMIN")),
      deps(),
    );
    expect(response.status).toBe(200);
    expect(setCookies(response)[SESSION_COOKIE]).toContain("Max-Age=0");
  });

  it("answers 404 for another method or path", async () => {
    expect((await handleAdmin(request("POST", ADMIN_ROUTES.page), deps())).status).toBe(404);
    expect((await handleAdmin(request("GET", ADMIN_ROUTES.signOut), deps())).status).toBe(404);
  });

  describe("the Live tab (NIC-1867)", () => {
    const live = (cookies: Record<string, string>, query = "tab=live") =>
      request("GET", ADMIN_ROUTES.page, cookies, query);

    it("shows an admin the running turn, its tool calls and spend", async () => {
      const read = vi.fn(async () => LIVE);
      const response = await handleAdmin(live(session("U0ADMIN")), deps({ live: read }));
      expect(response.status).toBe(200);
      expect(read).toHaveBeenCalledWith(NOW);
      expect(response.body).toContain('<span class="pill info">running</span>');
      expect(response.body).toContain("<code>linear__get_issue</code>");
      expect(response.body).toContain("59s / 120s");
      expect(response.body).toContain("$0.00 + $1.00 held");
      // The same headers as the rest of the page: no script, no framing, no caching.
      expect(response.headers["content-security-policy"]).toContain("default-src 'none'");
      expect(response.headers["content-security-policy"]).not.toContain("script-src");
      expect(response.headers["cache-control"]).toBe("no-store");
    });

    it("stays still until asked to reload itself, so a keyboard can reach it all (NIC-2579)", async () => {
      const still = await handleAdmin(live(session("U0ADMIN")), deps());
      expect(still.body).not.toContain("http-equiv");
      expect(still.body).toContain(`<a href="${LIVE_TAB}&amp;refresh=on">Reload every`);
      const response = await handleAdmin(live(session("U0ADMIN"), "tab=live&refresh=on"), deps());
      expect(response.body).toContain(
        `<meta http-equiv="refresh" content="${LIVE_REFRESH_SECONDS}; url=${LIVE_TAB}&amp;refresh=on">`,
      );
      expect(response.body).toContain(`<a href="${LIVE_TAB}">Stop reloading</a>`);
    });

    it("links the two tabs", async () => {
      const usage = await handleAdmin(
        request("GET", ADMIN_ROUTES.page, session("U0ADMIN")),
        deps(),
      );
      expect(usage.body).toContain(`<a href="${LIVE_TAB}">Live</a>`);
      expect(usage.body).not.toContain("http-equiv");
    });

    it("sends a visitor without a session to sign in, and reads nothing", async () => {
      const read = vi.fn(async () => LIVE);
      const response = await handleAdmin(live({}), deps({ live: read }));
      expect(response.status).toBe(302);
      expect(response.headers.location).toBe(`${ADMIN_ROUTES.signIn}?tab=live`);
      expect(read).not.toHaveBeenCalled();
    });

    it("refuses someone who isn't an admin, clears their session and reads nothing", async () => {
      const read = vi.fn(async () => LIVE);
      const response = await handleAdmin(live(session("U0BEN")), deps({ live: read }));
      expect(response.status).toBe(403);
      expect(setCookies(response)[SESSION_COOKIE]).toContain("Max-Age=0");
      expect(response.body).not.toContain("linear__get_issue");
      expect(read).not.toHaveBeenCalled();
    });

    it("says so when the view can't be read", async () => {
      const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
      const response = await handleAdmin(
        live(session("U0ADMIN")),
        deps({ live: async () => Promise.reject(new Error("db down")) }),
      );
      expect(response.status).toBe(200);
      expect(response.body).toContain("What the coworker is doing couldn't be read");
      expect(response.body).not.toContain("db down");
      error.mockRestore();
    });
  });

  describe("names beside the Slack ids (NIC-2221)", () => {
    const names = async () =>
      new Map([
        ["U0ADMIN", "Zoe"],
        ["U0ANA", "Ana <b>"],
        ["C0GENERAL", "#general"],
      ]);

    it("shows them on every tab, escaped, with the id still there", async () => {
      const { pauseSwitch } = switchFake({ pausedBy: "U0ANA", pausedAt: NOW });
      const ana = "<bdi>Ana &lt;b&gt;</bdi> <code>U0ANA</code>";
      const off = async () => ({ all: { by: "U0ANA", at: NOW }, sources: new Map() });
      const admin = deps({ names, pauseSwitch, writes: { ...deps().writes, off } });
      const shown = async (query: string) =>
        (await handleAdmin(request("GET", ADMIN_ROUTES.page, session("U0ADMIN"), query), admin))
          .body;
      for (const query of ["", "tab=live", "tab=writes"]) {
        const body = await shown(query);
        expect(body).toContain("Signed in as <bdi>Zoe</bdi> <code>U0ADMIN</code>");
        expect(body).toContain(`y ${ana} at`);
        expect(body).toContain(`>${ana}</td>`);
        expect(body).not.toContain("Ana <b>");
      }
      expect(await shown("")).toContain("<td><bdi>#general</bdi> <code>C0GENERAL</code></td>");
      expect(await shown("tab=live")).toContain("<bdi>#general</bdi> <code>C0GENERAL</code>");
    });

    it("are looked up only for an admin", async () => {
      const read = vi.fn(names);
      await handleAdmin(request("GET", ADMIN_ROUTES.page, session("U0BEN")), deps({ names: read }));
      expect(read).not.toHaveBeenCalled();
    });
  });

  describe("the Writes tab (NIC-1901)", () => {
    const tab = (cookies: Record<string, string>, query = "tab=writes") =>
      request("GET", ADMIN_ROUTES.page, cookies, query);
    const writes = (overrides: Partial<AdminDeps["writes"]> = {}): AdminDeps["writes"] => ({
      sources: ["github", "linear"],
      read: vi.fn(async () => ({ rows: WRITES, truncated: false })),
      off: async () => ({ sources: new Map() }),
      ...overrides,
    });

    it("shows an admin each write of the last week, with every outcome, and changes nothing", async () => {
      const w = writes();
      const response = await handleAdmin(tab(session("U0ADMIN")), deps({ writes: w }));
      expect(response.status).toBe(200);
      expect(w.read).toHaveBeenCalledWith(new Date(NOW.getTime() - 7 * 86_400_000), NOW, {
        person: undefined,
        source: undefined,
      });
      for (const outcome of WRITE_OUTCOMES) {
        expect(response.body).toContain(`">${outcome}</span>`);
        expect(response.body).toContain(`Run linear__save_issue ${outcome}`);
      }
      expect(response.body).toContain(
        '<span class="pill bad">failed</span> (<code>writes-off</code>)',
      );
      expect(response.body).toContain(
        '<code>asker</code> at <span class="t">2026-12-01 12:00:00</span>',
      );
      expect(response.body).toContain("Writes are on everywhere");
      expect(response.body).not.toContain("http-equiv");
      expect(response.headers["content-security-policy"]).toContain("default-src 'none'");
      expect(response.headers["cache-control"]).toBe("no-store");
    });

    it("answers the filter form with a page when the session has ended, not a redirect the browser blocks (NIC-2200)", async () => {
      const shown = await handleAdmin(tab(session("U0ADMIN")), deps({ writes: writes() }));
      // The form always sends both fields, empty for no filter.
      expect(shown.body).toContain('<input name="person"');
      // The browser adds the title to its refusal, and lets the spaces the server trims through.
      expect(shown.body).toContain(
        String.raw`pattern="\s*[UW][A-Z0-9]{2,}\s*" title="A Slack user id, such as U0123ABCD"`,
      );
      expect(shown.body).toContain('<select name="source">');
      const w = writes();
      for (const query of ["tab=writes&person=&source=", "tab=writes&person=U0ANA&source=crm"]) {
        const response = await handleAdmin(
          tab(session("U0ADMIN", NOW.getTime()), query),
          deps({ writes: w }),
        );
        expect(response.status).toBe(401);
        expect(response.headers.location).toBeUndefined();
        expect(response.body).toContain("Your session has ended.");
        expect(response.body).toContain(`href="${ADMIN_ROUTES.signIn}?tab=writes"`);
      }
      expect(w.read).not.toHaveBeenCalled();
      // A link to the tab isn't a form, so it still goes straight to sign-in.
      const link = await handleAdmin(tab({}), deps({ writes: w }));
      expect(link.headers.location).toBe(`${ADMIN_ROUTES.signIn}?tab=writes`);
    });

    it("shows which writes are off, everywhere and for each source", async () => {
      const at = new Date("2026-12-01T11:00:00Z");
      const response = await handleAdmin(
        tab(session("U0ADMIN")),
        deps({
          writes: writes({
            off: async () => ({
              all: { by: "U0ADMIN", at },
              sources: new Map([["github", { by: "U0OTHER", at }]]),
            }),
          }),
        }),
      );
      expect(response.body).toContain(
        "<h2>Writes are off everywhere</h2><p>By <code>U0ADMIN</code> at 2026-12-01 11:00:00 UTC.",
      );
      expect(response.body).toContain(
        "<h2>Writes to <code>github</code> are off</h2><p>By <code>U0OTHER</code>",
      );
      expect(response.body).not.toContain("Writes are on everywhere");
    });

    it("filters by the person who asked and by source, and keeps the filter in the CSV link", async () => {
      const w = writes();
      const response = await handleAdmin(
        tab(session("U0ADMIN"), "tab=writes&person=U0ANA&source=linear"),
        deps({ writes: w }),
      );
      expect(w.read).toHaveBeenCalledWith(expect.any(Date), NOW, {
        person: "U0ANA",
        source: "linear",
      });
      expect(response.body).toContain(
        `<a href="${WRITES_TAB}&amp;format=csv&amp;person=U0ANA&amp;source=linear">`,
      );
      expect(response.body).toContain('<option value="linear" selected>linear</option>');
      expect(response.body).toContain('name="person" value="U0ANA"');
    });

    it("leaves out a filter that isn't a Slack user id or a source's name, and says so", async () => {
      const w = writes();
      const response = await handleAdmin(
        tab(session("U0ADMIN"), "tab=writes&person=%3Cb%3E&source=%3Cb%3E"),
        deps({ writes: w }),
      );
      expect(w.read).toHaveBeenCalledWith(expect.any(Date), NOW, {
        person: undefined,
        source: undefined,
      });
      expect(response.body).toContain("The person and source filter isn't one this tab knows");
      expect(response.body).not.toContain("Ana <b>");
    });

    it("filters by a source that was removed, and offers it while its writes are listed (NIC-2531)", async () => {
      const row = { ...WRITES[0]!, tool: "crm__save_note", source: "crm" };
      const w = writes({ read: vi.fn(async () => ({ rows: [row], truncated: false })) });
      const all = await handleAdmin(tab(session("U0ADMIN")), deps({ writes: w }));
      expect(all.body).toContain('<option value="crm">crm</option>');
      for (const format of ["", "&format=csv"]) {
        const one = await handleAdmin(
          tab(session("U0ADMIN"), `tab=writes&source=crm${format}`),
          deps({ writes: w }),
        );
        expect(one.status).toBe(200);
        expect(w.read).toHaveBeenLastCalledWith(expect.any(Date), NOW, {
          person: undefined,
          source: "crm",
        });
      }
    });

    it("sends no CSV when it can't take a filter (NIC-2531)", async () => {
      const w = writes();
      const response = await handleAdmin(
        tab(session("U0ADMIN"), "tab=writes&format=csv&person=ana"),
        deps({ writes: w }),
      );
      expect(response.status).toBe(400);
      expect(response.body).toContain("The person filter isn't one this tab knows");
      expect(w.read).not.toHaveBeenCalled();
    });

    it("escapes a card's title, which is the model's text", async () => {
      const row = { ...WRITES[0]!, title: '<script>alert("x")</script>', askerId: "U<1>" };
      const response = await handleAdmin(
        tab(session("U0ADMIN")),
        deps({ writes: writes({ read: async () => ({ rows: [row], truncated: false }) }) }),
      );
      expect(response.body).not.toContain("<script>");
      expect(response.body).toContain("&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;");
      expect(response.body).toContain("U&lt;1&gt;");
    });

    it("says when there are more writes than it reads", async () => {
      const response = await handleAdmin(
        tab(session("U0ADMIN")),
        deps({ writes: writes({ read: async () => ({ rows: WRITES, truncated: true }) }) }),
      );
      expect(response.body).toContain("There are more writes than the tab reads");
      expect(response.body).toContain("A write is listed for 7 days,");
    });

    it("says in the CSV's name when it isn't every write (NIC-2507)", async () => {
      const response = await handleAdmin(
        tab(session("U0ADMIN"), "tab=writes&format=csv"),
        deps({ writes: writes({ read: async () => ({ rows: WRITES, truncated: true }) }) }),
      );
      expect(response.headers["content-disposition"]).toBe(
        `attachment; filename="coworker-writes-2026-12-01-newest-${String(WRITES.length)}-only.csv"`,
      );
    });

    it("downloads the same rows as CSV, with formulas kept from running", async () => {
      const rows = [{ ...WRITES[6]!, title: '=HYPERLINK("https://evil")' }];
      const w = writes({ read: vi.fn(async () => ({ rows, truncated: false })) });
      const off = vi.fn(w.off);
      const response = await handleAdmin(
        tab(session("U0ADMIN"), "tab=writes&format=csv&source=linear"),
        deps({ writes: { ...w, off } }),
      );
      expect(response.status).toBe(200);
      expect(response.headers["content-type"]).toBe("text/csv; charset=utf-8");
      expect(response.headers["content-disposition"]).toBe(
        'attachment; filename="coworker-writes-2026-12-01.csv"',
      );
      expect(response.headers["cache-control"]).toBe("no-store");
      expect(w.read).toHaveBeenCalledWith(expect.any(Date), NOW, {
        person: undefined,
        source: "linear",
      });
      expect(off).not.toHaveBeenCalled();
      const lines = response.body.split("\r\n");
      expect(lines[0]).toBe(WRITES_CSV_HEADER.join(","));
      expect(lines[1]).toBe(
        `${rows[0]!.heldAt.toISOString()},${rows[0]!.id},slack,U0ANA,linear__save_issue,linear,"'=HYPERLINK(""https://evil"")",failed,writes-off,asker,${NOW.toISOString()},${NOW.toISOString()}`,
      );
      expect(lines[2]).toBe("");
      expect(lines).toHaveLength(3);
    });

    it("shows a forgotten person's write as theirs, on the page and in the CSV (NIC-1902)", async () => {
      const row: WriteRow = {
        id: "00000000-0000-4000-8000-0000000000aa",
        heldAt: NOW,
        platform: "slack",
        askerId: null,
        tool: "linear__save_issue",
        source: "linear",
        title: "",
        outcome: "forgotten",
        failure: null,
        decidedBy: null,
        decidedAt: null,
        finishedAt: null,
      };
      const w = writes({ read: vi.fn(async () => ({ rows: [row], truncated: false })) });
      const page = await handleAdmin(tab(session("U0ADMIN")), deps({ writes: w }));
      expect(page.body).toContain('<td data-l="Asked by"><em>a forgotten person</em></td>');
      expect(page.body).toContain("forgotten</span> the asker was forgotten before it ended");
      const csv = await handleAdmin(
        tab(session("U0ADMIN"), "tab=writes&format=csv"),
        deps({ writes: w }),
      );
      expect(csv.body.split("\r\n")[1]).toBe(
        `${NOW.toISOString()},${row.id},slack,a forgotten person,linear__save_issue,linear,,forgotten,,,,`,
      );
    });

    it("links the tabs to it", async () => {
      const usage = await handleAdmin(
        request("GET", ADMIN_ROUTES.page, session("U0ADMIN")),
        deps(),
      );
      expect(usage.body).toContain(`<a href="${WRITES_TAB}">Writes</a>`);
      const writesTab = await handleAdmin(tab(session("U0ADMIN")), deps());
      expect(writesTab.body).toContain("<strong>Writes</strong>");
      expect(writesTab.body).toContain(`<a href="${LIVE_TAB}">Live</a>`);
    });

    it("refuses someone who isn't an admin, clears their session and reads nothing", async () => {
      for (const query of ["tab=writes", "tab=writes&format=csv"]) {
        const w = writes();
        const off = vi.fn(w.off);
        const response = await handleAdmin(
          tab(session("U0BEN"), query),
          deps({ writes: { ...w, off } }),
        );
        expect(response.status).toBe(403);
        expect(setCookies(response)[SESSION_COOKIE]).toContain("Max-Age=0");
        expect(response.body).not.toContain("linear__save_issue");
        expect(w.read).not.toHaveBeenCalled();
        expect(off).not.toHaveBeenCalled();
      }
    });

    it("sends a visitor without a session to sign in, and reads nothing", async () => {
      const w = writes();
      const response = await handleAdmin(tab({}, "tab=writes&format=csv"), deps({ writes: w }));
      expect(response.status).toBe(302);
      expect(response.headers.location).toBe(`${ADMIN_ROUTES.signIn}?tab=writes`);
      expect(w.read).not.toHaveBeenCalled();
    });

    it("says so when the writes or the switch can't be read, and sends no CSV", async () => {
      const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
      const failing = [
        writes({ read: async () => Promise.reject(new Error("db down")) }),
        writes({ off: async () => Promise.reject(new Error("db down")) }),
      ];
      for (const w of failing) {
        const response = await handleAdmin(tab(session("U0ADMIN")), deps({ writes: w }));
        expect(response.status).toBe(500);
        expect(response.body).toContain("The writes couldn't be read");
        expect(response.body).not.toContain("db down");
      }
      const csv = await handleAdmin(
        tab(session("U0ADMIN"), "tab=writes&format=csv"),
        deps({ writes: failing[0]! }),
      );
      expect(csv.status).toBe(500);
      expect(csv.headers["content-type"]).toBe("text/html; charset=utf-8");
      error.mockRestore();
    });
  });

  it("escapes the user id it shows", async () => {
    const response = await handleAdmin(
      request("GET", ADMIN_ROUTES.page, session("<b>")),
      deps({ admins: new Set(["<b>"]) }),
    );
    expect(response.body).toContain("<code>&lt;b&gt;</code>");
    expect(response.body).not.toContain("<code><b>");
  });

  describe("the usage figures", () => {
    it("shows the month against the cap, each day, and the top channels and people", async () => {
      const spendReport = vi.fn(async () => REPORT);
      const response = await handleAdmin(
        request("GET", ADMIN_ROUTES.page, session("U0ADMIN")),
        deps({ spendReport }),
      );
      expect(response.status).toBe(200);
      expect(spendReport).toHaveBeenCalledWith(10);
      const body = response.body;
      expect(body).toContain("<h2>December 2026</h2>");
      expect(body).toContain('<p class="big">$42.50</p><p>of the $100.00 monthly limit (43%)</p>');
      expect(body).toContain(
        "<dt>Held by unfinished turns</dt><dd>$2.50</dd><dd>running or crashed; finished turns spent $40.00</dd>",
      );
      // Ten days in: $4.25 a day, $131.75 over 31 days.
      expect(body).toContain("<dt>A day, on average</dt><dd>$4.25</dd>");
      expect(body).toContain("<dd>$131.75</dd><dd>past the limit, at this rate</dd>");
      expect(body).toContain('<td>2026-12-03</td><td class="n">13</td><td class="n">$32.50</td>');
      expect(body).toContain("<dt>Turns</dt><dd>17</dd><dd>each try counts</dd>");
      expect(body).toContain("<p>DMs, all together: $3.25</p>");
      // A column for each of the 31 days, the third the highest.
      const columns = /<div class="cols">(.*?)<\/div>/
        .exec(body)![1]!
        .split("</span>")
        .slice(0, -1);
      expect(columns).toHaveLength(31);
      expect(columns[0]).toContain("height:31%");
      expect(columns[1]).toBe("<span>");
      expect(columns[2]).toContain("2026-12-03: $32.50, 13 turns");
      expect(columns[2]).toContain("height:100%");
      expect(body).toContain('<code>C0GENERAL</code></td><td class="n">$30.00');
      expect(body).toContain('<code>U0ANA</code></td><td class="n">$42.50');
      expect(body).toContain("<code>C&lt;script&gt;</code>");
      expect(body).not.toContain("<script>");
      expect(body).toContain(`action="${ADMIN_ROUTES.exportCsv}"`);
    });

    it("shows an empty month", async () => {
      const empty = {
        ...REPORT,
        settledUsd: 0,
        openUsd: 0,
        turns: 0,
        topChannels: [],
        dmUsd: 0,
        topPeople: [],
      };
      const response = await handleAdmin(
        request("GET", ADMIN_ROUTES.page, session("U0ADMIN")),
        deps({ spendReport: async () => empty, dailySpend: async () => [] }),
      );
      expect(response.status).toBe(200);
      expect(response.body).toContain(
        '<p class="big">$0.00</p><p>of the $100.00 monthly limit (0%)</p>',
      );
      expect(response.body).toContain("No turns yet this month.");
      expect(response.body).toContain("None yet this month.");
    });

    it("says the spend couldn't be read, and still shows the switch, when the spend fails", async () => {
      const response = await handleAdmin(
        request("GET", ADMIN_ROUTES.page, session("U0ADMIN")),
        deps({
          dailySpend: async () => {
            throw new Error("connection refused");
          },
        }),
      );
      expect(response.status).toBe(200);
      expect(response.body).toContain("The spend couldn't be read.");
      expect(response.body).toContain(`action="${ADMIN_ROUTES.pause}"`);
      expect(response.body).not.toContain(`action="${ADMIN_ROUTES.exportCsv}"`);
      expect(response.body).not.toContain("connection refused");
    });

    it("reads no spend for someone who isn't signed in or isn't an admin", async () => {
      const spendReport = vi.fn(async () => REPORT);
      await handleAdmin(request("GET", ADMIN_ROUTES.page), deps({ spendReport }));
      await handleAdmin(request("GET", ADMIN_ROUTES.page, session("U0BEN")), deps({ spendReport }));
      expect(spendReport).not.toHaveBeenCalled();
    });
  });

  describe("the CSV export", () => {
    it("queues the CSV for the signed-in admin and says so", async () => {
      const requestSpendExport = vi.fn(async () => undefined);
      const response = await handleAdmin(
        request("POST", ADMIN_ROUTES.exportCsv, session("U0ADMIN")),
        deps({ requestSpendExport }),
      );
      expect(requestSpendExport).toHaveBeenCalledWith("U0ADMIN");
      expect(response.status).toBe(303);
      expect(response.headers.location).toBe(`${ADMIN_ROUTES.page}?done=export`);
      const shown = await handleAdmin(
        request("GET", ADMIN_ROUTES.page, session("U0ADMIN"), "done=export"),
        deps(),
      );
      expect(shown.body).toContain("on its way to you in Slack");
    });

    it("queues nothing without a session or for someone who isn't an admin", async () => {
      const requestSpendExport = vi.fn(async () => undefined);
      const unsigned = await handleAdmin(
        request("POST", ADMIN_ROUTES.exportCsv),
        deps({ requestSpendExport }),
      );
      expect(unsigned.status).toBe(401);
      expect(unsigned.headers.location).toBeUndefined();
      expect(unsigned.body).toContain("Your session has ended, so nothing was changed.");
      expect(unsigned.body).toContain(`href="${ADMIN_ROUTES.signIn}"`);
      const other = await handleAdmin(
        request("POST", ADMIN_ROUTES.exportCsv, session("U0BEN")),
        deps({ requestSpendExport }),
      );
      expect(other.status).toBe(403);
      expect(requestSpendExport).not.toHaveBeenCalled();
    });

    it("says the CSV couldn't be requested when the queue fails", async () => {
      const response = await handleAdmin(
        request("POST", ADMIN_ROUTES.exportCsv, session("U0ADMIN")),
        deps({
          requestSpendExport: async () => {
            throw new Error("sqs down");
          },
        }),
      );
      expect(response.status).toBe(500);
      expect(response.body).toContain("couldn't be requested");
    });

    it("isn't reached with a GET", async () => {
      const response = await handleAdmin(
        request("GET", ADMIN_ROUTES.exportCsv, session("U0ADMIN")),
        deps(),
      );
      expect(response.status).toBe(404);
    });
  });

  describe("the kill switch (NIC-1662)", () => {
    it("shows the coworker answering, with a button to pause it", async () => {
      const response = await handleAdmin(
        request("GET", ADMIN_ROUTES.page, session("U0ADMIN")),
        deps(),
      );
      expect(response.body).toContain("<h2>Answering</h2>");
      expect(response.body).toContain(`action="${ADMIN_ROUTES.pause}"`);
      expect(response.body).not.toContain(`action="${ADMIN_ROUTES.resume}"`);
    });

    it("pauses and resumes for the signed-in admin, and shows who paused it", async () => {
      const fake = switchFake();
      const d = deps({ pauseSwitch: fake.pauseSwitch });
      const post = async (path: string) =>
        handleAdmin(request("POST", path, session("U0ADMIN")), d);

      const paused = await post(ADMIN_ROUTES.pause);
      expect(paused.status).toBe(303);
      expect(paused.headers.location).toBe(`${ADMIN_ROUTES.page}?done=paused`);
      const shown = await handleAdmin(
        request("GET", ADMIN_ROUTES.page, session("U0ADMIN"), "done=paused"),
        d,
      );
      expect(shown.body).toContain("<h2>Paused</h2>");
      expect(shown.body).toContain("Paused by <code>U0ADMIN</code> at 2026-12-01T12:00:00.000Z");
      expect(shown.body).toContain("starts no new turn anywhere");
      expect(shown.body).toContain("A write approved meanwhile fails"); // NIC-2429
      expect(shown.body).toContain(`action="${ADMIN_ROUTES.resume}"`);
      expect(shown.body).not.toContain(`action="${ADMIN_ROUTES.pause}"`);

      expect((await post(ADMIN_ROUTES.pause)).headers.location).toBe(
        `${ADMIN_ROUTES.page}?done=already-paused`,
      );
      expect((await post(ADMIN_ROUTES.resume)).headers.location).toBe(
        `${ADMIN_ROUTES.page}?done=resumed`,
      );
      expect((await post(ADMIN_ROUTES.resume)).headers.location).toBe(
        `${ADMIN_ROUTES.page}?done=not-paused`,
      );
      expect(fake.changes).toEqual(["pause U0ADMIN", "pause U0ADMIN", "resume", "resume"]);
      expect(fake.state()).toBeUndefined();
    });

    it("shows a switch notice only while the switch is still as it says", async () => {
      const fake = switchFake();
      const d = deps({ pauseSwitch: fake.pauseSwitch });
      const show = async (done: string) =>
        (
          await handleAdmin(
            request("GET", ADMIN_ROUTES.page, session("U0ADMIN"), `done=${done}`),
            d,
          )
        ).body;
      // Another admin resumed in Slack after this admin paused: the reload says nothing stale.
      expect(await show("paused")).not.toContain("starts no new turn anywhere");
      expect(await show("not-paused")).toContain("so nothing changed");
      await fake.pauseSwitch.pause("U0OTHER");
      expect(await show("resumed")).not.toContain("answering again");
      expect(await show("already-paused")).toContain("already paused");
      // Not a notice, whatever an object's prototype has.
      for (const done of ["constructor", "toString", "__proto__"]) {
        expect(await show(done)).toContain(
          '<div class="head"><h1>Usage</h1></div><section class="panel is-warn">',
        );
      }
    });

    it("escapes who paused it", async () => {
      const fake = switchFake({ pausedBy: "U<b>", pausedAt: NOW });
      const response = await handleAdmin(
        request("GET", ADMIN_ROUTES.page, session("U0ADMIN")),
        deps({ pauseSwitch: fake.pauseSwitch }),
      );
      expect(response.body).toContain("<code>U&lt;b&gt;</code>");
    });

    it("changes nothing without a session, for someone who isn't an admin, or with a GET", async () => {
      const fake = switchFake();
      const d = deps({ pauseSwitch: fake.pauseSwitch });
      for (const path of [ADMIN_ROUTES.pause, ADMIN_ROUTES.resume]) {
        const unsigned = await handleAdmin(request("POST", path), d);
        expect(unsigned.status).toBe(401);
        expect(unsigned.headers.location).toBeUndefined();
        expect(unsigned.body).toContain("Your session has ended, so nothing was changed.");
        expect(unsigned.body).toContain(`href="${ADMIN_ROUTES.signIn}"`);
        expect((await handleAdmin(request("POST", path, session("U0BEN")), d)).status).toBe(403);
        expect((await handleAdmin(request("GET", path, session("U0ADMIN")), d)).status).toBe(404);
      }
      expect(fake.changes).toEqual([]);
    });

    it("changes nothing for a POST from another origin or with no Origin (NIC-1668)", async () => {
      const fake = switchFake();
      const requestSpendExport = vi.fn(async () => undefined);
      const d = deps({ pauseSwitch: fake.pauseSwitch, requestSpendExport });
      const routes = [
        ADMIN_ROUTES.pause,
        ADMIN_ROUTES.resume,
        ADMIN_ROUTES.exportCsv,
        ADMIN_ROUTES.signOut,
      ];
      const origins = [
        "https://other.execute-api.us-east-1.amazonaws.com",
        "http://chat.example.com",
        "null",
        undefined,
      ];
      for (const path of routes) {
        for (const origin of origins) {
          const response = await handleAdmin(
            { ...request("POST", path, session("U0ADMIN")), sentOrigin: origin },
            d,
          );
          expect(response.status).toBe(403);
          expect(response.body).toContain(escapeHtml(CROSS_SITE_TEXT));
          expect(response.cookies).toEqual([]);
        }
      }
      expect(fake.changes).toEqual([]);
      expect(requestSpendExport).not.toHaveBeenCalled();
      // The page must let the browser send its real origin on its own forms: under no-referrer it
      // sends `Origin: null`, and every button on the page would be refused.
      const shown = await handleAdmin(request("GET", ADMIN_ROUTES.page, session("U0ADMIN")), d);
      expect(shown.headers["referrer-policy"]).toBe("same-origin");
      const own = await handleAdmin(request("POST", ADMIN_ROUTES.pause, session("U0ADMIN")), d);
      expect(own.status).toBe(303);
    });

    it("says the switch couldn't be changed or read when the database fails", async () => {
      const broken: PauseSwitch = {
        state: async () => {
          throw new Error("connection refused");
        },
        pause: async () => {
          throw new Error("connection refused");
        },
        resume: async () => {
          throw new Error("connection refused");
        },
      };
      const changed = await handleAdmin(
        request("POST", ADMIN_ROUTES.pause, session("U0ADMIN")),
        deps({ pauseSwitch: broken }),
      );
      expect(changed.status).toBe(500);
      expect(changed.body).toContain("couldn't be changed");
      expect(changed.body).not.toContain("connection refused");
      const shown = await handleAdmin(
        request("GET", ADMIN_ROUTES.page, session("U0ADMIN")),
        deps({ pauseSwitch: broken }),
      );
      expect(shown.status).toBe(500);
      expect(shown.body).toContain("The switch couldn't be read.");
      expect(shown.body).toContain("/coworker pause");
      expect(shown.body).not.toContain("connection refused");
    });
  });
});
