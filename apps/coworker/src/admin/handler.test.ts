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
async function startSignIn(admin: AdminDeps) {
  const started = await handleAdmin(request("GET", ADMIN_ROUTES.signIn), admin);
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

    it("shows an admin the running turn, its tool calls and spend, and reloads itself", async () => {
      const read = vi.fn(async () => LIVE);
      const response = await handleAdmin(live(session("U0ADMIN")), deps({ live: read }));
      expect(response.status).toBe(200);
      expect(read).toHaveBeenCalledWith(NOW);
      expect(response.body).toContain("<code>running</code>");
      expect(response.body).toContain("<code>linear__get_issue</code>");
      expect(response.body).toContain("59s / 120s");
      expect(response.body).toContain("$0.00 + $1.00 held");
      expect(response.body).toContain(
        `<meta http-equiv="refresh" content="${LIVE_REFRESH_SECONDS}; url=${LIVE_TAB}">`,
      );
      // The same headers as the rest of the page: no script, no framing, no caching.
      expect(response.headers["content-security-policy"]).toContain("default-src 'none'");
      expect(response.headers["content-security-policy"]).not.toContain("script-src");
      expect(response.headers["cache-control"]).toBe("no-store");
    });

    it("stops reloading when asked, and still offers a reload link", async () => {
      const response = await handleAdmin(live(session("U0ADMIN"), "tab=live&refresh=off"), deps());
      expect(response.body).not.toContain("http-equiv");
      expect(response.body).toContain(`<a href="${LIVE_TAB}&amp;refresh=off">Reload now</a>`);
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
      expect(response.headers.location).toBe(ADMIN_ROUTES.signIn);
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

  it("escapes the user id it shows", async () => {
    const response = await handleAdmin(
      request("GET", ADMIN_ROUTES.page, session("<b>")),
      deps({ admins: new Set(["<b>"]) }),
    );
    expect(response.body).toContain("&lt;b&gt;");
    expect(response.body).not.toContain("<b>");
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
      expect(body).toContain("<strong>$42.50</strong> of the $100.00 monthly limit (43%)");
      expect(body).toContain("$40.00 from finished turns, $2.50 held by turns still running.");
      // Ten days in: $4.25 a day, $131.75 over 31 days.
      expect(body).toContain("17 turns, about $4.25 a day");
      expect(body).toContain("near $131.75, past the limit.");
      expect(body).toContain('<td>2026-12-03</td><td class="n">13</td><td class="n">$32.50</td>');
      expect(body).toContain('<span style="width:100%">');
      expect(body).toContain('<span style="width:31%">');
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
        topPeople: [],
      };
      const response = await handleAdmin(
        request("GET", ADMIN_ROUTES.page, session("U0ADMIN")),
        deps({ spendReport: async () => empty, dailySpend: async () => [] }),
      );
      expect(response.status).toBe(200);
      expect(response.body).toContain("$0.00</strong> of the $100.00 monthly limit (0%)");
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
      expect(unsigned.status).toBe(303);
      expect(unsigned.headers.location).toBe(ADMIN_ROUTES.signIn);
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
        expect(await show(done)).toContain("<code>U0ADMIN</code>.</p><h2>Paused</h2>");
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
        expect(unsigned.status).toBe(303);
        expect(unsigned.headers.location).toBe(ADMIN_ROUTES.signIn);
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
