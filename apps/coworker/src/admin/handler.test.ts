import { describe, expect, it, vi } from "vitest";

import {
  ADMIN_ROUTES,
  handleAdmin,
  SESSION_HOURS,
  type AdminDeps,
  type AdminRequest,
  type AdminResponse,
} from "./handler.js";
import { cookieKey, parseCookies, sign, SESSION_COOKIE, SIGN_IN_COOKIE } from "./http.js";
import { SignInError, type SignedInPerson } from "./slack-sign-in.js";

const ORIGIN = "https://chat.example.com";
const NOW = new Date("2026-12-01T12:00:00Z");
const KEY = cookieKey("client-secret");

function deps(overrides: Partial<AdminDeps> = {}): AdminDeps {
  return {
    client: { clientId: "client-id", clientSecret: "client-secret" },
    key: KEY,
    admins: new Set(["U0ADMIN"]),
    now: () => NOW,
    exchange: vi.fn(async (): Promise<SignedInPerson> => ({ userId: "U0ADMIN", teamId: "T0TEAM" })),
    ...overrides,
  };
}

function request(
  method: string,
  path: string,
  cookies: Record<string, string> = {},
  query = "",
): AdminRequest {
  return { method, path, query: new URLSearchParams(query), cookies, origin: ORIGIN };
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
  return { [SESSION_COOKIE]: sign(KEY, { userId, teamId: "T0TEAM", exp }) };
}

/** Starts a sign-in and returns its cookie and the state sent to Slack. */
async function startSignIn(admin: AdminDeps) {
  const started = await handleAdmin(request("GET", ADMIN_ROUTES.signIn), admin);
  const location = new URL(started.headers.location!);
  return {
    location,
    cookies: { [SIGN_IN_COOKIE]: cookieValue(started, SIGN_IN_COOKIE) },
    state: location.searchParams.get("state")!,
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
    const { location, cookies, state, nonce } = await startSignIn(deps());
    expect(`${location.origin}${location.pathname}`).toBe(
      "https://slack.com/openid/connect/authorize",
    );
    expect(location.searchParams.get("client_id")).toBe("client-id");
    expect(location.searchParams.get("scope")).toBe("openid");
    expect(location.searchParams.get("redirect_uri")).toBe(`${ORIGIN}${ADMIN_ROUTES.callback}`);
    expect(state).not.toBe("");
    expect(nonce).not.toBe(state);
    expect(cookies[SIGN_IN_COOKIE]).toContain(".");
  });

  it("signs an admin in and shows them the page", async () => {
    const admin = deps();
    const { cookies, state, nonce } = await startSignIn(admin);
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
    expect(set[SIGN_IN_COOKIE]).toContain("Max-Age=0");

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
    const admin = deps({ exchange: vi.fn(async () => ({ userId: "U0BEN", teamId: "T0TEAM" })) });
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
        teamId: "T",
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

  it("refuses a callback whose state doesn't match or whose sign-in expired", async () => {
    const admin = deps();
    const { cookies, state } = await startSignIn(admin);
    const cases = [
      request("GET", ADMIN_ROUTES.callback, cookies, "code=c&state=other"),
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

  it("escapes the user id it shows", async () => {
    const response = await handleAdmin(
      request("GET", ADMIN_ROUTES.page, session("<b>")),
      deps({ admins: new Set(["<b>"]) }),
    );
    expect(response.body).toContain("&lt;b&gt;");
    expect(response.body).not.toContain("<b>");
  });
});
