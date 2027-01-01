import { describe, expect, it, vi } from "vitest";

import type { AdminRequest, AdminResponse } from "../admin/handler.js";
import { sign } from "../admin/http.js";
import { SignInError, type SignedInPerson } from "../admin/slack-sign-in.js";
import {
  GRANT_KEY_BYTES,
  SourceAuthError,
  SourceClientError,
  SourceUnansweredError,
  type Grant,
  type SourceClient,
} from "../grants/index.js";
import {
  CONNECT_ROUTES,
  connectCookieName,
  connectKey,
  connectLink,
  handleConnect,
  type ConnectDeps,
  type ConnectTarget,
} from "./handler.js";

const ORIGIN = "https://chat.example.com";
const NOW = new Date("2026-12-16T12:00:00Z");
const KEY = connectKey("client-secret");
const GRANT_KEY = Buffer.alloc(GRANT_KEY_BYTES, 7);
const SERVER = new URL("https://mcp.acme.example/mcp");
const PERSON = "6f1f8f5e-3a52-4d0e-9b8e-6f0a8b7c1d2e";
const TARGET: ConnectTarget = { personId: PERSON, slackUserId: "U0ANA", source: "acme" };
const CALLBACK = `${ORIGIN}${CONNECT_ROUTES.callback}`;

function client(clientId: string, redirectUri = CALLBACK): SourceClient {
  return {
    authorizationServerUrl: "https://auth.acme.example",
    metadata: {
      issuer: "https://auth.acme.example",
      authorization_endpoint: "https://auth.acme.example/authorize",
      token_endpoint: "https://auth.acme.example/token",
      registration_endpoint: "https://auth.acme.example/register",
      response_types_supported: ["code"],
      code_challenge_methods_supported: ["S256"],
    },
    client: { client_id: clientId, redirect_uris: [redirectUri] },
    resource: SERVER.href,
    scope: "read",
  };
}

const GRANT: Grant = { accessToken: "access", refreshToken: "refresh" };

/** A source client store in memory. */
function clientStore(initial?: SourceClient) {
  const rows = new Map<string, { serverUrl: string; client: SourceClient }>();
  if (initial !== undefined) rows.set("acme", { serverUrl: SERVER.href, client: initial });
  return {
    rows,
    get: vi.fn(async (source: string, serverUrl: string) => {
      const row = rows.get(source);
      return row?.serverUrl === serverUrl ? row.client : undefined;
    }),
    put: vi.fn(async (source: string, serverUrl: string, value: SourceClient) => {
      rows.set(source, { serverUrl, client: value });
    }),
  };
}

function deps(overrides: Partial<ConnectDeps> = {}) {
  const clients = clientStore(client("client-1"));
  const stored: [string, string, string, Grant][] = [];
  const base: ConnectDeps = {
    client: { clientId: "slack-client", clientSecret: "client-secret" },
    key: KEY,
    grantKey: GRANT_KEY,
    now: () => NOW,
    exchange: vi.fn(async (): Promise<SignedInPerson> => ({ userId: "U0ANA" })),
    sources: new Map([["acme", SERVER]]),
    clients,
    grants: {
      put: vi.fn(async (personId: string, source: string, slackUserId: string, grant: Grant) => {
        stored.push([personId, source, slackUserId, grant]);
      }),
    },
    register: vi.fn(async () => client("client-2")),
    corrected: vi.fn(async (source: SourceClient) => source),
    finish: vi.fn(async () => GRANT),
    endIfDeactivated: vi.fn(async () => false),
    revoke: vi.fn(async () => true),
  };
  return { deps: { ...base, ...overrides }, clients, stored };
}

function request(path: string, query: string, cookies: Record<string, string> = {}): AdminRequest {
  return { method: "GET", path, query: new URLSearchParams(query), cookies, origin: ORIGIN };
}

function cookieValue(response: AdminResponse, name: string): string | undefined {
  const set = response.cookies.find((cookie) => cookie.startsWith(`${name}=`));
  return set?.slice(name.length + 1).split(";")[0];
}

function linkQuery(target = TARGET, now = NOW): string {
  return new URL(connectLink(ORIGIN, KEY, target, now)).search;
}

/** Opens the link and comes back from Slack: the response that sends the browser to the source. */
async function throughSlack(connect: ConnectDeps, target = TARGET) {
  const opened = await handleConnect(request(CONNECT_ROUTES.start, linkQuery(target)), connect);
  const toSlack = new URL(opened.headers.location!);
  const slackState = toSlack.searchParams.get("state")!;
  const slackCookie = connectCookieName(slackState);
  const back = await handleConnect(
    request(CONNECT_ROUTES.slack, `state=${slackState}&code=slack-code`, {
      [slackCookie]: cookieValue(opened, slackCookie)!,
    }),
    connect,
  );
  return { opened, toSlack, slackState, slackCookie, back };
}

/** Goes all the way to the source and returns what its callback needs. */
async function toSource(connect: ConnectDeps) {
  const { back } = await throughSlack(connect);
  const location = new URL(back.headers.location!);
  const state = location.searchParams.get("state")!;
  const name = connectCookieName(state);
  return { back, location, state, cookies: { [name]: cookieValue(back, name)! } };
}

describe("connectLink", () => {
  it("is a link to the connect page, signed and naming its person, account and source", async () => {
    const link = new URL(connectLink(ORIGIN, KEY, TARGET, NOW));
    expect(link.origin + link.pathname).toBe(`${ORIGIN}${CONNECT_ROUTES.start}`);
    const { deps: connect } = deps();
    const opened = await handleConnect(request(CONNECT_ROUTES.start, link.search), connect);
    expect(opened.status).toBe(302);
  });
});

describe("handleConnect", () => {
  it("sends a valid link to Sign in with Slack, back to the connect page", async () => {
    const { deps: connect } = deps();
    const { opened, toSlack, slackCookie } = await throughSlack(connect);
    expect(toSlack.origin + toSlack.pathname).toBe("https://slack.com/openid/connect/authorize");
    expect(toSlack.searchParams.get("redirect_uri")).toBe(`${ORIGIN}${CONNECT_ROUTES.slack}`);
    expect(toSlack.searchParams.get("client_id")).toBe("slack-client");
    const set = opened.cookies.find((cookie) => cookie.startsWith(`${slackCookie}=`))!;
    expect(set).toContain("HttpOnly");
    expect(set).toContain("Secure");
    expect(set).toContain("SameSite=Lax");
    expect(slackCookie.startsWith("__Host-")).toBe(true);
    expect(opened.headers["referrer-policy"]).toBe("no-referrer");
  });

  it("gives the link, Slack's step and the source's step ten minutes each (NIC-2553)", async () => {
    const { deps: base, stored } = deps();
    let minute = 0;
    const connect = { ...base, now: () => new Date(NOW.getTime() + minute * 60_000) };
    const link = linkQuery();
    const cookieOf = (response: AdminResponse) => {
      const state = new URL(response.headers.location!).searchParams.get("state")!;
      const name = connectCookieName(state);
      const set = response.cookies.find((cookie) => cookie.startsWith(`${name}=`))!;
      expect(set).toContain("Max-Age=600;");
      return { state, cookies: { [name]: cookieValue(response, name)! } };
    };

    minute = 10;
    expect((await handleConnect(request(CONNECT_ROUTES.start, link), connect)).status).not.toBe(
      302,
    );
    minute = 9;
    const slack = cookieOf(await handleConnect(request(CONNECT_ROUTES.start, link), connect));
    const fromSlack = request(
      CONNECT_ROUTES.slack,
      `state=${slack.state}&code=slack-code`,
      slack.cookies,
    );
    minute = 19;
    expect((await handleConnect(fromSlack, connect)).status).not.toBe(302);
    minute = 18;
    const source = cookieOf(await handleConnect(fromSlack, connect));
    const fromSource = request(
      CONNECT_ROUTES.callback,
      `state=${source.state}&code=source-code`,
      source.cookies,
    );
    minute = 28;
    await handleConnect(fromSource, connect);
    expect(stored).toEqual([]);
    minute = 27;
    await handleConnect(fromSource, connect);
    expect(stored).toHaveLength(1);
  });

  it("refuses a link that was changed, expired, or signed with another key", async () => {
    const { deps: connect } = deps();
    const good = new URLSearchParams(linkQuery()).get("link")!;
    const [payload, signature] = good.split(".");
    const other = { ...TARGET, personId: "00000000-0000-4000-8000-000000000000" };
    const forged = `${Buffer.from(JSON.stringify({ kind: "link", ...other, exp: NOW.getTime() + 60_000 })).toString("base64url")}.${signature}`;
    const expired = linkQuery(TARGET, new Date(NOW.getTime() - 11 * 60_000));
    const otherKey = new URL(connectLink(ORIGIN, connectKey("another"), TARGET, NOW)).search;
    for (const query of [`link=${forged}`, expired, otherKey, `link=${payload}`, ""]) {
      const response = await handleConnect(request(CONNECT_ROUTES.start, query), connect);
      expect(response.status).toBe(400);
      expect(response.headers.location).toBeUndefined();
    }
  });

  it("refuses a signed value that isn't a link", async () => {
    const { deps: connect } = deps();
    const notLink = sign(KEY, { ...TARGET, exp: NOW.getTime() + 60_000 });
    const response = await handleConnect(request(CONNECT_ROUTES.start, `link=${notLink}`), connect);
    expect(response.status).toBe(400);
  });

  it("refuses a link to a source that isn't set up", async () => {
    const { deps: connect } = deps({ sources: new Map() });
    const response = await handleConnect(request(CONNECT_ROUTES.start, linkQuery()), connect);
    expect(response.status).toBe(400);
  });

  it("connects nothing when another Slack account signs in than the link was made for", async () => {
    const { deps: connect, stored } = deps({
      exchange: vi.fn(async () => ({ userId: "U0MALLORY" })),
    });
    const { back } = await throughSlack(connect);
    expect(back.status).toBe(403);
    expect(back.headers.location).toBeUndefined();
    expect(connect.register).not.toHaveBeenCalled();
    expect(stored).toEqual([]);
  });

  it("trades Slack's code with the connect page as the redirect and the cookie's nonce", async () => {
    const { deps: connect } = deps();
    const { toSlack } = await throughSlack(connect);
    expect(connect.exchange).toHaveBeenCalledWith(
      "slack-code",
      `${ORIGIN}${CONNECT_ROUTES.slack}`,
      toSlack.searchParams.get("nonce"),
    );
  });

  it("refuses Slack's answer without the sign-in's cookie, or with another state", async () => {
    const { deps: connect } = deps();
    const { slackState, slackCookie, opened } = await throughSlack(connect);
    const value = cookieValue(opened, slackCookie)!;
    const noCookie = await handleConnect(
      request(CONNECT_ROUTES.slack, `state=${slackState}&code=c`),
      connect,
    );
    expect(noCookie.status).toBe(400);
    const otherState = await handleConnect(
      request(CONNECT_ROUTES.slack, "state=other&code=c", { [connectCookieName("other")]: value }),
      connect,
    );
    expect(otherState.status).toBe(400);
    const late = await handleConnect(
      request(CONNECT_ROUTES.slack, `state=${slackState}&code=c`, { [slackCookie]: value }),
      { ...connect, now: () => new Date(NOW.getTime() + 11 * 60_000) },
    );
    expect(late.status).toBe(400);
    expect(connect.exchange).toHaveBeenCalledTimes(1);
  });

  it("shows a fixed message when Slack doesn't confirm who signed in", async () => {
    const { deps: connect } = deps({
      exchange: vi.fn(async () => {
        throw new SignInError("the ID token's nonce doesn't match <b>");
      }),
    });
    const { back } = await throughSlack(connect);
    expect(back.status).toBe(400);
    expect(back.body).not.toContain("nonce");
    expect(back.body).toContain("If that fails too, ask an admin");
  });

  it("sends the right person to the source's sign-in with PKCE, its own state and the callback", async () => {
    const { deps: connect } = deps();
    const { location, state } = await toSource(connect);
    expect(location.origin + location.pathname).toBe("https://auth.acme.example/authorize");
    expect(location.searchParams.get("client_id")).toBe("client-1");
    expect(location.searchParams.get("redirect_uri")).toBe(CALLBACK);
    expect(location.searchParams.get("code_challenge_method")).toBe("S256");
    expect(location.searchParams.get("scope")).toBe("read");
    expect(location.searchParams.get("resource")).toBe(SERVER.href);
    expect(state.length).toBeGreaterThan(20);
    expect(connect.register).not.toHaveBeenCalled();
  });

  it("registers the coworker at a source the first time, and keeps the registration", async () => {
    const clients = clientStore();
    const { deps: connect } = deps({ clients });
    const { location } = await toSource(connect);
    expect(connect.register).toHaveBeenCalledWith(SERVER, CALLBACK);
    expect(clients.rows.get("acme")?.client.client.client_id).toBe("client-2");
    expect(location.searchParams.get("client_id")).toBe("client-2");
  });

  it("registers again when the stored registration is for another redirect URI", async () => {
    const clients = clientStore(client("client-1", "https://old.example.com/connect/callback"));
    const { deps: connect } = deps({ clients });
    const { location } = await toSource(connect);
    expect(connect.register).toHaveBeenCalledTimes(1);
    expect(location.searchParams.get("client_id")).toBe("client-2");
  });

  it("registers again once the stored registration's client secret has expired (NIC-2068)", async () => {
    const seconds = Math.floor(NOW.getTime() / 1000);
    const secret = (expires: number, methods: string[]): SourceClient => {
      const known = client("client-1");
      return {
        ...known,
        client: { ...known.client, client_secret: "s", client_secret_expires_at: expires },
        metadata: { ...known.metadata, token_endpoint_auth_methods_supported: methods },
      };
    };
    const posted = ["client_secret_post"];
    for (const [expires, registrations, methods] of [
      [0, 0, posted],
      [seconds + 60, 0, posted],
      [seconds - 1, 1, posted],
    ] as const) {
      const { deps: connect } = deps({ clients: clientStore(secret(expires, methods)) });
      await toSource(connect);
      expect(connect.register).toHaveBeenCalledTimes(registrations);
    }
  });

  it("registers again after the source refuses the registration, so the next connect works (NIC-2068)", async () => {
    const finish = vi.fn(async (source: SourceClient) => {
      if (source.client.client_id === "client-1") throw new SourceClientError();
      return GRANT;
    });
    // The first try to register fails, and the refusal is still remembered.
    const register = vi.fn(async () => client("client-2"));
    register.mockRejectedValueOnce(new SourceAuthError("timed out"));
    const { deps: connect, stored } = deps({ finish, register });
    const connectOnce = async () => {
      const { state, cookies } = await toSource(connect);
      return handleConnect(
        request(CONNECT_ROUTES.callback, `state=${state}&code=c`, cookies),
        connect,
      );
    };
    const refused = await connectOnce();
    expect(refused.status).toBe(400);
    expect(refused.body).toContain("/coworker connect");
    expect(connect.register).not.toHaveBeenCalled();
    expect((await throughSlack(connect)).back.status).toBe(400);
    expect((await connectOnce()).status).toBe(200);
    expect(connect.register).toHaveBeenCalledTimes(2);
    expect(stored).toHaveLength(1);
  });

  it("uses the registration another connect stored while this one registered (NIC-2246)", async () => {
    // None yet, or a refused one to replace.
    for (const before of [undefined, { ...client("client-1"), refused: true as const }]) {
      const clients = clientStore(before);
      let registrations = 0;
      const register = vi.fn(async () => {
        registrations += 1;
        const mine = client(`new-${registrations}`);
        // The first to register is the last to hear back.
        if (registrations === 1) await second;
        return mine;
      });
      const { deps: connect, stored } = deps({ clients, register });
      let start: (value: unknown) => void = () => undefined;
      const second = new Promise((resolve) => (start = resolve)).then(() => toSource(connect));
      const first = toSource(connect);
      await vi.waitFor(() => expect(register).toHaveBeenCalledTimes(1));
      start(undefined);
      for (const { location, state, cookies } of await Promise.all([first, second])) {
        expect(location.searchParams.get("client_id")).toBe("new-2");
        const query = `state=${state}&code=c`;
        const done = await handleConnect(request(CONNECT_ROUTES.callback, query, cookies), connect);
        expect(done.status).toBe(200);
      }
      expect(clients.put).toHaveBeenCalledTimes(1);
      expect(stored).toHaveLength(2);
    }
  });

  it("asks for and trades the code with a corrected resource, storing nothing (NIC-2282)", async () => {
    const corrected = async (source: SourceClient) => ({ ...source, resource: "https://a.test" });
    const { deps: connect, clients } = deps({ corrected });
    const { location, state, cookies } = await toSource(connect);
    expect(location.searchParams.get("resource")).toBe("https://a.test");
    expect(location.searchParams.get("client_id")).toBe("client-1");
    expect(connect.register).not.toHaveBeenCalled();
    expect(clients.put).not.toHaveBeenCalled();
    const query = `state=${state}&code=c`;
    await handleConnect(request(CONNECT_ROUTES.callback, query, cookies), connect);
    expect(vi.mocked(connect.finish).mock.calls[0]![0].resource).toBe("https://a.test");
  });

  it("uses the registration stored while the resource was read, or registers when refused", async () => {
    for (const [meanwhile, used, change] of [
      [client("client-3"), "client-3", { resource: "https://a.test" }],
      [{ ...client("client-1"), refused: true as const }, "client-2", {}],
    ] as const) {
      const clients = clientStore(client("client-1"));
      const corrected = async (source: SourceClient) => {
        await clients.put("acme", SERVER.href, meanwhile);
        return Object.assign(source, change);
      };
      const { location } = await toSource(deps({ clients, corrected }).deps);
      expect(location.searchParams.get("client_id")).toBe(used);
    }
  });

  it("shows a fixed message when the source can't be registered", async () => {
    const { deps: connect } = deps({
      clients: clientStore(),
      register: vi.fn(async () => {
        throw new SourceAuthError("The source refused to register the coworker as a client.");
      }),
    });
    const { back } = await throughSlack(connect);
    expect(back.status).toBe(400);
    expect(back.headers.location).toBeUndefined();
    expect(back.body).toContain("couldn't start a sign-in to");
  });

  it("stores the grant for the link's person and source when the source sends the browser back", async () => {
    const { deps: connect, stored } = deps();
    const { location, state, cookies } = await toSource(connect);
    const done = await handleConnect(
      request(CONNECT_ROUTES.callback, `state=${state}&code=source-code`, cookies),
      connect,
    );
    expect(done.status).toBe(200);
    expect(done.body).toContain("connected to acme");
    expect(stored).toEqual([[PERSON, "acme", "U0ANA", GRANT]]);
    expect(connect.revoke).not.toHaveBeenCalled();
    const [source, code, verifier, redirectUri] = vi.mocked(connect.finish).mock.calls[0]!;
    expect(source.client.client_id).toBe("client-1");
    expect(code).toBe("source-code");
    expect(redirectUri).toBe(CALLBACK);
    // The verifier is the one whose challenge went to the source.
    const { createHash } = await import("node:crypto");
    expect(createHash("sha256").update(verifier).digest("base64url")).toBe(
      location.searchParams.get("code_challenge"),
    );
    expect(done.cookies.some((cookie) => cookie.includes("Max-Age=0"))).toBe(true);
  });

  it("says nothing is connected when the account was deactivated meanwhile, asking once the grant is stored (NIC-2566)", async () => {
    const order: string[] = [];
    const { deps: connect } = deps({
      grants: { put: async () => void order.push("stored") },
      endIfDeactivated: async (slackUserId) => {
        order.push(`asked about ${slackUserId}`);
        return true;
      },
    });
    const { state, cookies } = await toSource(connect);
    const done = await handleConnect(
      request(CONNECT_ROUTES.callback, `state=${state}&code=source-code`, cookies),
      connect,
    );
    expect(order).toEqual(["stored", "asked about U0ANA"]);
    expect(done.status).toBe(400);
    expect(done.body).toContain("Your Slack account is deactivated, so acme isn't connected.");
    expect(done.body).not.toContain("You're connected");
  });

  it("doesn't say that connecting failed when the last page is loaded again (NIC-2460)", async () => {
    const { deps: connect, stored } = deps();
    const { state, cookies } = await toSource(connect);
    const query = `state=${state}&code=source-code`;
    await handleConnect(request(CONNECT_ROUTES.callback, query, cookies), connect);
    // The browser has dropped the cookie by now.
    const again = await handleConnect(request(CONNECT_ROUTES.callback, query), connect);
    expect(again.status).toBe(400);
    expect(again.body).toContain(
      "If this page said before that you're connected, that sign-in worked",
    );
    expect(again.body).not.toContain("Couldn't connect");
    expect(stored).toHaveLength(1);
  });

  it("keeps the verifier out of the cookie's readable payload", async () => {
    const { deps: connect } = deps();
    const { back, state, cookies } = await toSource(connect);
    const finish = vi.mocked(connect.finish);
    await handleConnect(
      request(CONNECT_ROUTES.callback, `state=${state}&code=c`, cookies),
      connect,
    );
    const verifier = finish.mock.calls[0]![2];
    const value = cookieValue(back, connectCookieName(state))!;
    const payload = Buffer.from(value.split(".")[0]!, "base64url").toString("utf8");
    expect(payload).not.toContain(verifier);
  });

  it("refuses the source's answer without the sign-in's cookie, with another state, or late", async () => {
    const { deps: connect, stored } = deps();
    const { state, cookies } = await toSource(connect);
    const value = Object.values(cookies)[0]!;
    const cases: [string, Record<string, string>, ConnectDeps][] = [
      [`state=${state}&code=c`, {}, connect],
      ["state=other&code=c", { [connectCookieName("other")]: value }, connect],
      [
        `state=${state}&code=c`,
        cookies,
        { ...connect, now: () => new Date(NOW.getTime() + 11 * 60_000) },
      ],
    ];
    for (const [query, jar, use] of cases) {
      const response = await handleConnect(request(CONNECT_ROUTES.callback, query, jar), use);
      expect(response.status).toBe(400);
    }
    expect(connect.finish).not.toHaveBeenCalled();
    expect(stored).toEqual([]);
  });

  it("refuses a Slack step's cookie at the source's callback", async () => {
    const { deps: connect, stored } = deps();
    const { opened, slackState, slackCookie } = await throughSlack(connect);
    const response = await handleConnect(
      request(CONNECT_ROUTES.callback, `state=${slackState}&code=c`, {
        [slackCookie]: cookieValue(opened, slackCookie)!,
      }),
      connect,
    );
    expect(response.status).toBe(400);
    expect(stored).toEqual([]);
  });

  it("connects nothing when the person refuses access at the source", async () => {
    const { deps: connect, stored } = deps();
    const { state, cookies } = await toSource(connect);
    const response = await handleConnect(
      request(CONNECT_ROUTES.callback, `state=${state}&error=access_denied&code=c`, cookies),
      connect,
    );
    expect(response.status).toBe(400);
    expect(connect.finish).not.toHaveBeenCalled();
    expect(stored).toEqual([]);
  });

  it("logs a source's other known errors, and doesn't call them a refusal (NIC-2244)", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    for (const [error, name] of [
      ["invalid_scope", "invalid_scope"],
      ["made%0Aup", "an error it doesn't know"],
    ]) {
      const { deps: connect, stored } = deps();
      const { state, cookies } = await toSource(connect);
      const response = await handleConnect(
        request(CONNECT_ROUTES.callback, `state=${state}&error=${error}`, cookies),
        connect,
      );
      expect(response.body).toContain("couldn't finish the sign-in, so nothing was connected.");
      expect(response.body).toContain("Try again later");
      expect(logged).toHaveBeenLastCalledWith("coworker: acme ended a sign-in with:", name);
      expect(stored).toEqual([]);
    }
    logged.mockRestore();
  });

  it("says the source didn't answer when it couldn't finish the sign-in (NIC-2244)", async () => {
    const { deps: connect, stored } = deps({
      finish: vi.fn(async () => {
        throw new SourceUnansweredError();
      }),
    });
    const { state, cookies } = await toSource(connect);
    const response = await handleConnect(
      request(CONNECT_ROUTES.callback, `state=${state}&code=c`, cookies),
      connect,
    );
    expect(response.body).toContain(
      "acme didn't answer, so nothing was connected. Try again later",
    );
    expect(stored).toEqual([]);
  });

  it("connects nothing when the source's registration changed during the sign-in", async () => {
    const clients = clientStore(client("client-1"));
    const { deps: connect, stored } = deps({ clients });
    const { state, cookies } = await toSource(connect);
    clients.rows.set("acme", { serverUrl: SERVER.href, client: client("client-9") });
    const response = await handleConnect(
      request(CONNECT_ROUTES.callback, `state=${state}&code=c`, cookies),
      connect,
    );
    expect(response.status).toBe(400);
    expect(connect.finish).not.toHaveBeenCalled();
    expect(stored).toEqual([]);
  });

  it("shows a fixed message when the source refuses the code", async () => {
    const { deps: connect, stored } = deps({
      finish: vi.fn(async () => {
        throw new SourceAuthError("The source refused the sign-in.");
      }),
    });
    const { state, cookies } = await toSource(connect);
    const response = await handleConnect(
      request(CONNECT_ROUTES.callback, `state=${state}&code=c`, cookies),
      connect,
    );
    expect(response.status).toBe(400);
    expect(response.body).toContain("If that fails too, ask an admin");
    expect(stored).toEqual([]);
  });

  it("says the sign-in wasn't saved when the grant can't be stored, and revokes it (NIC-2569)", async () => {
    let revoked = false;
    const { deps: connect } = deps({
      revoke: vi.fn(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
        revoked = true;
        return true;
      }),
      grants: {
        put: vi.fn(async () => {
          throw new Error("violates foreign key constraint");
        }),
      },
    });
    const { state, cookies } = await toSource(connect);
    const response = await handleConnect(
      request(CONNECT_ROUTES.callback, `state=${state}&code=c`, cookies),
      connect,
    );
    expect(response.status).toBe(500);
    expect(response.body).not.toContain("foreign key");
    expect(connect.revoke).toHaveBeenCalledExactlyOnceWith("acme", GRANT, client("client-1"));
    // Lambda may stop the process once the page is returned (NIC-2591).
    expect(revoked).toBe(true);
    expect(connect.endIfDeactivated).not.toHaveBeenCalled();
  });

  it("escapes the source's name on its pages", async () => {
    const name = "<b>acme</b>";
    const { deps: connect } = deps({ sources: new Map([[name, SERVER]]) });
    const clients = connect.clients as ReturnType<typeof clientStore>;
    clients.rows.set(name, { serverUrl: SERVER.href, client: client("client-1") });
    const { back } = await throughSlack(connect, { ...TARGET, source: name });
    const location = new URL(back.headers.location!);
    const state = location.searchParams.get("state")!;
    const cookieName = connectCookieName(state);
    const response = await handleConnect(
      request(CONNECT_ROUTES.callback, `state=${state}&code=c`, {
        [cookieName]: cookieValue(back, cookieName)!,
      }),
      connect,
    );
    expect(response.body).toContain("&lt;b&gt;acme&lt;/b&gt;");
    expect(response.body).not.toContain("<b>acme");
  });

  it("answers only GETs on its own paths", async () => {
    const { deps: connect } = deps();
    const post = await handleConnect(
      { ...request(CONNECT_ROUTES.start, linkQuery()), method: "POST" },
      connect,
    );
    expect(post.status).toBe(404);
    const other = await handleConnect(request("/connect/elsewhere", ""), connect);
    expect(other.status).toBe(404);
  });
});
