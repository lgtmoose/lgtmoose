import http from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it, vi } from "vitest";

import {
  beginSignIn,
  finishSignIn,
  freshGrants,
  needsRefresh,
  refreshGrant,
  registerSource,
  withPublishedResource,
  revokeGrant,
  SourceAuthError,
  SourceClientError,
  SourceUnansweredError,
  type SourceClient,
  unconnectedSources,
} from "./index.js";

const serverUrl = new URL("https://crm.example.test/mcp");
const redirectUri = "https://coworker.example.test/connect/callback";
const now = new Date("2026-12-16T12:00:00.000Z");
/** The registration the fakes' grants are made with. */
const madeWith = { id: "cid-1", server: "https://auth.example.test" };
/** What a grant made or refreshed now keeps: also the resource it was asked for with. */
const keeps = { ...madeWith, resource: serverUrl.href };

interface FakeOptions {
  /** The resource its protected resource metadata names; null serves a 404. */
  readonly resource?: string | null;
  /** The scopes its protected resource metadata lists. */
  readonly resourceScopes?: readonly string[];
  /** Its authorization server metadata; null serves a 404. */
  readonly metadata?: Record<string, unknown> | null;
  readonly registration?: Record<string, unknown>;
  readonly tokens?: Record<string, unknown>;
  readonly tokenStatus?: number;
}

const authMetadata = {
  issuer: "https://auth.example.test",
  authorization_endpoint: "https://auth.example.test/authorize",
  token_endpoint: "https://auth.example.test/token",
  registration_endpoint: "https://auth.example.test/register",
  response_types_supported: ["code"],
  code_challenge_methods_supported: ["S256"],
  token_endpoint_auth_methods_supported: ["none", "client_secret_post"],
};

/** A request body as text: the SDK sends JSON as a string and forms as URLSearchParams. */
function bodyText(body: RequestInit["body"]): string {
  if (typeof body === "string") return body;
  if (body instanceof URLSearchParams) return body.toString();
  return "";
}

/** A fake MCP server and authorization server. Records each request it is sent. */
function fakeServers(options: FakeOptions = {}) {
  const requests: { url: string; body: string }[] = [];
  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });
  const doFetch: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const body = bodyText(init?.body);
    requests.push({ url: url.href, body });
    if (url.pathname.startsWith("/.well-known/oauth-protected-resource")) {
      if (options.resource === null) return json(404, {});
      return json(200, {
        resource: options.resource ?? serverUrl.href,
        authorization_servers: ["https://auth.example.test"],
        ...(options.resourceScopes === undefined
          ? {}
          : { scopes_supported: options.resourceScopes }),
      });
    }
    if (url.pathname.startsWith("/.well-known/")) {
      return options.metadata === null
        ? json(404, {})
        : json(200, options.metadata ?? authMetadata);
    }
    if (url.pathname === "/register") {
      return json(
        201,
        options.registration ?? { client_id: "cid-1", redirect_uris: [redirectUri] },
      );
    }
    if (url.pathname === "/token") {
      return json(
        options.tokenStatus ?? 200,
        options.tokens ?? {
          access_token: "at-1",
          token_type: "Bearer",
          expires_in: 3600,
          refresh_token: "rt-1",
        },
      );
    }
    return json(404, {});
  };
  return { requests, doFetch };
}

describe("registering the coworker at a source", () => {
  it("finds the authorization server and registers as a public PKCE client", async () => {
    const servers = fakeServers();
    const source = await registerSource(serverUrl, redirectUri, servers.doFetch);
    expect(source.authorizationServerUrl).toBe("https://auth.example.test");
    expect(source.client.client_id).toBe("cid-1");
    expect(source.resource).toBe(serverUrl.href);
    const registration = servers.requests.find((r) => r.url.endsWith("/register"));
    expect(JSON.parse(registration?.body ?? "{}")).toMatchObject({
      redirect_uris: [redirectUri],
      grant_types: ["authorization_code", "refresh_token"],
      token_endpoint_auth_method: "none",
    });
  });

  it("gives up on a slow source before the connect page's time is up (NIC-2551)", async () => {
    // Each answer takes 7 seconds, on a clock of the test's own.
    let now = 0;
    const timers: { at: number; stop: AbortController }[] = [];
    vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
      const stop = new AbortController();
      timers.push({ at: now + ms, stop });
      return stop.signal;
    });
    const servers = fakeServers();
    const slow: typeof fetch = async (input, init) => {
      now += 7000;
      for (const { at, stop } of timers) {
        if (at <= now) stop.abort(new DOMException("timed out", "TimeoutError"));
      }
      init?.signal?.throwIfAborted();
      return servers.doFetch(input, init);
    };
    try {
      await expect(registerSource(serverUrl, redirectUri, slow)).rejects.toBeInstanceOf(
        SourceAuthError,
      );
    } finally {
      vi.restoreAllMocks();
    }
    // It reads the source's settings in time, and has none left to register.
    expect(servers.requests.map(({ url }) => new URL(url).pathname)).not.toContain("/register");
    expect(servers.requests).toHaveLength(2);
  });

  it("asks for a resource with no path exactly as published, at each step (NIC-2282)", async () => {
    const resource = serverUrl.origin;
    const servers = fakeServers({ resource });
    const source = await registerSource(serverUrl, redirectUri, servers.doFetch);
    const started = await beginSignIn(source, redirectUri, "s");
    expect(new URL(started.url).searchParams.get("resource")).toBe(resource);
    const grant = await finishSignIn(source, "c", "v", redirectUri, now, servers.doFetch);
    await refreshGrant(source, grant, now, servers.doFetch);
    const sent = servers.requests.filter((r) => r.url.endsWith("/token"));
    expect(sent.map((r) => new URLSearchParams(r.body).get("resource"))).toEqual([
      resource,
      resource,
    ]);
  });

  it("corrects a stored resource to the published spelling (NIC-2282)", async () => {
    const { origin } = serverUrl;
    const correct = async (stored: string, published: string | null) => {
      const servers = fakeServers({ resource: published });
      const source = await registerSource(serverUrl, redirectUri, fakeServers().doFetch);
      const before = { ...source, resource: stored };
      const after = await withPublishedResource(before, serverUrl, servers.doFetch);
      return { same: after === before, after };
    };
    for (const [stored, published] of [
      [`${origin}/`, origin],
      [`${origin}/`, origin.toUpperCase()],
      [`${origin}/`, `${origin}:443`],
      [origin, `${origin}/`],
    ] as const) {
      const { after } = await correct(stored, published);
      expect(after.resource).toBe(published);
      expect(after.client.client_id).toBe("cid-1");
    }
    expect((await correct(`${origin}/`, null)).same).toBe(true);
    expect((await correct(`${origin}/`, `${origin}/other`)).same).toBe(true);
    expect((await correct(origin, origin)).same).toBe(true);
  });

  it("refreshes a grant with the resource it was made with (NIC-2282)", async () => {
    const resource = serverUrl.origin;
    const servers = fakeServers({ resource });
    const source = await registerSource(serverUrl, redirectUri, servers.doFetch);
    const sent = async (client: object) => {
      const grant = { accessToken: "a", refreshToken: "r", client: { ...madeWith, ...client } };
      await refreshGrant(source, grant, now, servers.doFetch);
      return new URLSearchParams(servers.requests.at(-1)?.body).get("resource");
    };
    expect(await sent({ resource })).toBe(resource);
    // Stored before the resource was kept: asked for with the slash.
    expect(await sent({})).toBe(`${resource}/`);
  });

  it("asks for no resource when the server publishes no resource metadata", async () => {
    const servers = fakeServers({ resource: null });
    const source = await registerSource(serverUrl, redirectUri, servers.doFetch);
    expect(source.resource).toBeUndefined();
    const started = await beginSignIn(source, redirectUri, "s");
    expect(new URL(started.url).searchParams.has("resource")).toBe(false);
  });

  it("asks for the resource's scopes, at registration and at sign-in", async () => {
    const servers = fakeServers({
      resourceScopes: ["read", "offline_access"],
      metadata: { ...authMetadata, scopes_supported: ["admin", "read"] },
    });
    const source = await registerSource(serverUrl, redirectUri, servers.doFetch);
    expect(source.scope).toBe("read offline_access");
    const registration = servers.requests.find((r) => r.url.endsWith("/register"));
    expect(JSON.parse(registration?.body ?? "{}")).toMatchObject({ scope: "read offline_access" });
    const started = await beginSignIn(source, redirectUri, "s");
    expect(new URL(started.url).searchParams.get("scope")).toBe("read offline_access");
  });

  it("registers at a url with a query added, how an operator renews the settings (NIC-2241)", async () => {
    const servers = fakeServers({ resourceScopes: ["read", "invoices"] });
    const renewed = new URL(`${serverUrl.href}?v=2`);
    const source = await registerSource(renewed, redirectUri, servers.doFetch);
    expect(source).toMatchObject({ resource: serverUrl.href, scope: "read invoices" });
  });

  it("never asks for the authorization server's scopes, only the resource's", async () => {
    const servers = fakeServers({
      metadata: { ...authMetadata, scopes_supported: ["crm.read", "crm.write", "billing.admin"] },
    });
    const source = await registerSource(serverUrl, redirectUri, servers.doFetch);
    expect(source.scope).toBeUndefined();
    const registration = servers.requests.find((r) => r.url.endsWith("/register"));
    expect(JSON.parse(registration?.body ?? "{}")).not.toHaveProperty("scope");
    const started = await beginSignIn(source, redirectUri, "s");
    expect(new URL(started.url).searchParams.has("scope")).toBe(false);
  });

  it("asks for no auth method when the server doesn't offer public clients", async () => {
    const servers = fakeServers({
      metadata: { ...authMetadata, token_endpoint_auth_methods_supported: ["client_secret_post"] },
    });
    await registerSource(serverUrl, redirectUri, servers.doFetch);
    const registration = servers.requests.find((r) => r.url.endsWith("/register"));
    expect(JSON.parse(registration?.body ?? "{}")).not.toHaveProperty("token_endpoint_auth_method");
  });

  it("refuses a source with no OAuth metadata", async () => {
    const servers = fakeServers({ metadata: null });
    await expect(registerSource(serverUrl, redirectUri, servers.doFetch)).rejects.toThrow(
      SourceAuthError,
    );
  });

  it("tells a source it can't reach or that refuses it from one with no OAuth (NIC-2643)", async () => {
    const register = (doFetch: typeof fetch) => registerSource(serverUrl, redirectUri, doFetch);
    const answers = (status: number) => async () => new Response("Go away, s3cret", { status });
    const unreached = async () => {
      throw new TypeError("fetch failed", { cause: { code: "ENOTFOUND" } });
    };
    const unread = "Couldn't read the source's sign-in settings";
    await expect(register(unreached)).rejects.toThrow(`${unread} (ENOTFOUND).`);
    await expect(register(answers(403))).rejects.toThrow(`${unread} (HTTP 403).`);
    await expect(register(answers(503))).rejects.toThrow(`${unread} (HTTP 503).`);
    await expect(register(answers(404))).rejects.toThrow("doesn't support OAuth sign-in");
    // A redirect that was followed, or a failure that was tried again, isn't the cause.
    const slashed: typeof fetch = async (input) => {
      const { href } = new URL(input instanceof Request ? input.url : input);
      return href.endsWith("/")
        ? new Response(null, { status: 404 })
        : new Response(null, { status: 301, headers: { location: `${href}/` } });
    };
    await expect(register(slashed)).rejects.toThrow("doesn't support OAuth sign-in");
    // The sign-in server is named only in the settings, which can't be read.
    const page: typeof fetch = async (input) =>
      String(input instanceof Request ? input.url : input).includes("protected-resource")
        ? new Response("<html>")
        : new Response(null, { status: 404 });
    await expect(register(page)).rejects.toThrow(`${unread} (an answer it can't use).`);
    // Nor does the sign-in page of a guessed address hide why the settings can't be read.
    const guessed: typeof fetch = async (input) =>
      String(input instanceof Request ? input.url : input).includes("protected-resource")
        ? new Response(null, { status: 503 })
        : new Response("<html>");
    await expect(register(guessed)).rejects.toThrow(`${unread} (HTTP 503).`);
    const cutOff = async () =>
      new Response(
        new ReadableStream({
          start: (body) =>
            body.error(new TypeError("terminated", { cause: { code: "UND_ERR_SOCKET" } })),
        }),
      );
    await expect(register(cutOff)).rejects.toThrow(`${unread} (UND_ERR_SOCKET).`);
    let failed = false;
    const resetOnce = async () => {
      if (failed) return new Response(null, { status: 404 });
      failed = true;
      throw new TypeError("fetch failed", { cause: { code: "ECONNRESET" } });
    };
    await expect(register(resetOnce)).rejects.toThrow("doesn't support OAuth sign-in");
  });

  it("uses no other settings when the first are cut off part-way (NIC-2643)", async () => {
    const servers = fakeServers();
    const cutOff: typeof fetch = async (input, init) =>
      new URL(input instanceof Request ? input.url : input).pathname ===
      "/.well-known/oauth-authorization-server"
        ? new Response(new ReadableStream({ start: (b) => b.error(new TypeError("terminated")) }))
        : servers.doFetch(input, init);
    await expect(registerSource(serverUrl, redirectUri, cutOff)).rejects.toThrow("Couldn't read");
    expect(servers.requests).toHaveLength(1);
  });

  it("doesn't wait for the rest of a refusal while it looks for the settings (NIC-2643)", async () => {
    const servers = fakeServers({
      metadata: {
        ...authMetadata,
        jwks_uri: "https://auth.example.test/keys",
        subject_types_supported: ["public"],
        id_token_signing_alg_values_supported: ["RS256"],
      },
    });
    const open: typeof fetch = async (input, init) =>
      new URL(input instanceof Request ? input.url : input).pathname ===
      "/.well-known/oauth-authorization-server"
        ? new Response(new ReadableStream(), { status: 404 })
        : servers.doFetch(input, init);
    const source = await registerSource(serverUrl, redirectUri, open);
    expect(source.client.client_id).toBe("cid-1");
  });

  it("names the code of a refusal that came as a 200, as some servers send (NIC-2643)", async () => {
    const servers = fakeServers({ tokens: { error: "bad_verification_code" } });
    const source = await registerSource(serverUrl, redirectUri, servers.doFetch);
    await expect(
      finishSignIn(source, "code", "verifier", redirectUri, now, servers.doFetch),
    ).rejects.toThrow("The source refused the sign-in (HTTP 200, bad_verification_code).");
  });

  it("names the code of a refused registration, never its description (NIC-2643)", async () => {
    const servers = fakeServers();
    const refusing: typeof fetch = async (input, init) =>
      new URL(input instanceof Request ? input.url : input).pathname === "/register"
        ? new Response(
            JSON.stringify({ error: "invalid_redirect_uri", error_description: "s3cret" }),
            { status: 400 },
          )
        : servers.doFetch(input, init);
    await expect(registerSource(serverUrl, redirectUri, refusing)).rejects.toThrow(
      /^The source didn't register the coworker as a client \(HTTP 400, invalid_redirect_uri\)\.$/,
    );
  });

  it("refuses endpoints that aren't https, or no registration endpoint", async () => {
    for (const metadata of [
      { ...authMetadata, token_endpoint: "http://auth.example.test/token" },
      { ...authMetadata, authorization_endpoint: "http://auth.example.test/authorize" },
      { ...authMetadata, registration_endpoint: undefined },
    ]) {
      const servers = fakeServers({ metadata });
      await expect(registerSource(serverUrl, redirectUri, servers.doFetch)).rejects.toThrow(
        SourceAuthError,
      );
      expect(servers.requests.some((r) => r.url.endsWith("/register"))).toBe(false);
    }
  });

  it("refuses resource metadata that names another server", async () => {
    const servers = fakeServers({ resource: "https://elsewhere.example.test/mcp" });
    await expect(registerSource(serverUrl, redirectUri, servers.doFetch)).rejects.toThrow(
      "another server",
    );
  });

  it("reports a refused registration as a SourceAuthError", async () => {
    const servers = fakeServers();
    const refusing: typeof fetch = async (input, init) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.endsWith("/register")) return new Response("{}", { status: 400 });
      return servers.doFetch(input, init);
    };
    await expect(registerSource(serverUrl, redirectUri, refusing)).rejects.toThrow(SourceAuthError);
  });
});

describe("signing a person in", () => {
  async function registered(options: FakeOptions = {}) {
    const servers = fakeServers(options);
    const source = await registerSource(serverUrl, redirectUri, servers.doFetch);
    return { servers, source };
  }

  it("sends the browser to the authorization endpoint with PKCE, state and resource", async () => {
    const { source } = await registered();
    const started = await beginSignIn(source, redirectUri, "state-1");
    const url = new URL(started.url);
    expect(url.origin + url.pathname).toBe("https://auth.example.test/authorize");
    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      response_type: "code",
      client_id: "cid-1",
      redirect_uri: redirectUri,
      state: "state-1",
      code_challenge_method: "S256",
      resource: serverUrl.href,
    });
    expect(started.codeVerifier.length).toBeGreaterThanOrEqual(43);
    expect(url.searchParams.get("code_challenge")).not.toBe(started.codeVerifier);
  });

  it("trades the code and verifier for a grant with its expiry", async () => {
    const { servers, source } = await registered();
    const grant = await finishSignIn(
      source,
      "code-1",
      "verifier-1",
      redirectUri,
      now,
      servers.doFetch,
    );
    expect(grant).toEqual({
      accessToken: "at-1",
      refreshToken: "rt-1",
      expiresAt: "2026-12-16T13:00:00.000Z",
      client: keeps,
    });
    const token = servers.requests.find((r) => r.url.endsWith("/token"));
    expect(Object.fromEntries(new URLSearchParams(token?.body))).toMatchObject({
      grant_type: "authorization_code",
      code: "code-1",
      code_verifier: "verifier-1",
      redirect_uri: redirectUri,
      resource: serverUrl.href,
    });
  });

  it("keeps no expiry when the server sends none", async () => {
    const { servers, source } = await registered({
      tokens: { access_token: "at-2", token_type: "Bearer" },
    });
    expect(await finishSignIn(source, "c", "v", redirectUri, now, servers.doFetch)).toEqual({
      accessToken: "at-2",
      client: keeps,
    });
  });

  it("reports a refused code as a SourceAuthError", async () => {
    const { servers, source } = await registered({
      tokenStatus: 400,
      tokens: { error: "invalid_grant" },
    });
    await expect(finishSignIn(source, "c", "v", redirectUri, now, servers.doFetch)).rejects.toThrow(
      SourceAuthError,
    );
  });

  it("tells a server that couldn't answer from one that refused the code (NIC-2244)", async () => {
    const finish = async (options: FakeOptions, doFetch?: typeof fetch) => {
      const { servers, source } = await registered(options);
      return finishSignIn(source, "c", "v", redirectUri, now, doFetch ?? servers.doFetch).catch(
        (error: unknown) => error,
      );
    };
    for (const tokenStatus of [429, 503]) {
      expect(await finish({ tokenStatus, tokens: {} })).toBeInstanceOf(SourceUnansweredError);
    }
    // A registration the server forgot must be replaced, whatever the status it says so with.
    const forgotten = await finish({ tokenStatus: 500, tokens: { error: "invalid_client" } });
    expect(forgotten).toBeInstanceOf(SourceClientError);
    const down = async () => Promise.reject(new TypeError("fetch failed"));
    expect(await finish({}, down)).toBeInstanceOf(SourceUnansweredError);
    const refused = await finish({ tokenStatus: 400, tokens: { error: "invalid_grant" } });
    expect(refused).not.toBeInstanceOf(SourceUnansweredError);
  });
});

describe("refreshing a grant", () => {
  const source: SourceClient = {
    authorizationServerUrl: "https://auth.example.test",
    metadata: authMetadata as SourceClient["metadata"],
    client: {
      client_id: "cid-1",
      redirect_uris: [redirectUri],
      token_endpoint_auth_method: "none",
    },
  };

  it("is due within a minute of expiry, and never without a refresh token", () => {
    const soon = { accessToken: "a", refreshToken: "r", expiresAt: "2026-12-16T12:00:30.000Z" };
    const later = { accessToken: "a", refreshToken: "r", expiresAt: "2026-12-16T12:05:00.000Z" };
    expect(needsRefresh(soon, now)).toBe(true);
    expect(needsRefresh(later, now)).toBe(false);
    expect(needsRefresh({ accessToken: "a", expiresAt: soon.expiresAt }, now)).toBe(false);
    expect(needsRefresh({ accessToken: "a", refreshToken: "r" }, now)).toBe(false);
  });

  it.each([
    ["an hour when the source sends no expiry", { refresh_token: "r" }, "2026-12-16T13:00:00.000Z"],
    ["an hour when it sends 0", { refresh_token: "r", expires_in: 0 }, "2026-12-16T13:00:00.000Z"],
    ["no known time without a refresh token", {}, undefined],
  ])("takes an access token to last %s (NIC-2184)", async (_, extra, expiresAt) => {
    const servers = fakeServers({
      tokens: { access_token: "at-1", token_type: "Bearer", ...extra },
    });
    const grant = await finishSignIn(
      source,
      "code-1",
      "verifier-1",
      redirectUri,
      now,
      servers.doFetch,
    );
    expect(grant.expiresAt).toBe(expiresAt);
    const later = new Date("2026-12-16T12:59:30.000Z");
    expect(needsRefresh(grant, later)).toBe(expiresAt !== undefined);
  });

  it("keeps the old refresh token when the server sends no new one", async () => {
    const servers = fakeServers({
      tokens: { access_token: "at-new", token_type: "Bearer", expires_in: 60 },
    });
    const grant = await refreshGrant(
      source,
      { accessToken: "at-old", refreshToken: "rt-old" },
      now,
      servers.doFetch,
    );
    expect(grant).toEqual({
      accessToken: "at-new",
      refreshToken: "rt-old",
      expiresAt: "2026-12-16T12:01:00.000Z",
      client: madeWith,
    });
    const token = servers.requests.find((r) => r.url.endsWith("/token"));
    expect(new URLSearchParams(token?.body).get("refresh_token")).toBe("rt-old");
  });

  it("sends no token of a grant made with another registration (NIC-2088)", async () => {
    const servers = fakeServers();
    const revocable = {
      ...source,
      metadata: { ...authMetadata, revocation_endpoint: "https://auth.example.test/revoke" },
    } as SourceClient;
    const doFetch = vi.fn(servers.doFetch);
    for (const client of [
      { ...madeWith, id: "cid-0" },
      { ...madeWith, server: "https://old.example.test" },
    ]) {
      const grant = { accessToken: "a", refreshToken: "r", client };
      await expect(refreshGrant(source, grant, now, doFetch)).rejects.toThrow(SourceAuthError);
      await expect(revokeGrant(revocable, grant, doFetch)).rejects.toThrow(SourceAuthError);
    }
    expect(doFetch).not.toHaveBeenCalled();
    const grant = { accessToken: "a", refreshToken: "r", client: madeWith };
    await expect(refreshGrant(source, grant, now, doFetch)).resolves.toBeDefined();
  });

  it("tells a source that forgot the coworker's registration from a refused sign-in (NIC-2068)", async () => {
    const finish = (status: number, error: string) =>
      finishSignIn(
        source,
        "code",
        "verifier",
        redirectUri,
        now,
        fakeServers({ tokenStatus: status, tokens: { error } }).doFetch,
      );
    await expect(finish(401, "invalid_client")).rejects.toThrow(SourceClientError);
    await expect(finish(400, "invalid_grant")).rejects.not.toThrow(SourceClientError);
  });

  it("reports a refused refresh, and a grant without a refresh token, as SourceAuthError", async () => {
    const servers = fakeServers({ tokenStatus: 400, tokens: { error: "invalid_grant" } });
    await expect(
      refreshGrant(source, { accessToken: "a", refreshToken: "r" }, now, servers.doFetch),
    ).rejects.toThrow(SourceAuthError);
    await expect(refreshGrant(source, { accessToken: "a" }, now, servers.doFetch)).rejects.toThrow(
      SourceAuthError,
    );
  });

  it("tells a source that forgot the registration from a refused refresh (NIC-2148)", async () => {
    const grant = { accessToken: "a", refreshToken: "r" };
    const refresh = (status: number, error: string) =>
      refreshGrant(
        source,
        grant,
        now,
        fakeServers({ tokenStatus: status, tokens: { error } }).doFetch,
      );
    await expect(refresh(401, "invalid_client")).rejects.toThrow(SourceClientError);
    await expect(refresh(400, "invalid_grant")).rejects.not.toThrow(SourceClientError);
  });

  it("takes a timeout, a busy server and an outage for no refusal, so the person stays connected (NIC-2069)", async () => {
    const answer = (status: number, body: string) => async () => new Response(body, { status });
    const cutOff = (status: number) => async () =>
      new Response(
        new ReadableStream({
          start: (body) => body.error(new DOMException("timed out", "TimeoutError")),
        }),
        { status },
      );
    const refusals = [
      answer(400, '{"error":"invalid_grant"}'),
      answer(401, '{"error":"invalid_client"}'),
      answer(400, "<html>Bad request</html>"),
      answer(500, '{"error":"invalid_grant"}'),
    ];
    const outages = [
      async () => Promise.reject(new DOMException("timed out", "TimeoutError")),
      cutOff(200),
      cutOff(400),
      answer(408, ""),
      answer(429, "slow down"),
      answer(429, '{"error":"invalid_request"}'),
      answer(503, "<html>Unavailable</html>"),
      answer(400, '{"error":"temporarily_unavailable"}'),
    ];
    const old = {
      accessToken: "at-old",
      refreshToken: "rt-old",
      expiresAt: "2026-12-16T12:00:30.000Z",
    };
    const unconnected = (doFetch: typeof fetch) =>
      unconnectedSources(
        freshGrants({
          grants: {
            get: async () => old,
            replace: async () => true,
            claimRefresh: async () => "claim-1",
            releaseRefresh: async () => undefined,
          },
          clients: { get: async () => source, put: async () => undefined },
          servers: new Map([["crm", serverUrl]]),
          refresh: (client, grant, at) => refreshGrant(client, grant, at, doFetch),
          now: () => now,
        }),
        { personId: "p-ana", chat: { platform: "slack", workspaceId: "T1", userId: "U-ana" } },
        ["crm"],
      );
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    for (const refusal of refusals) expect(await unconnected(refusal)).toEqual(["crm"]);
    for (const outage of outages) expect(await unconnected(outage)).toEqual([]);
    // The log says why (NIC-2643).
    const logged = warn.mock.calls.map(([, detail]) => detail as object);
    expect(logged).toContainEqual(expect.objectContaining({ code: "ETIMEDOUT" }));
    expect(logged).toContainEqual(expect.objectContaining({ status: 503 }));
    const reason = "The source refused to refresh the sign-in (HTTP 400, invalid_grant).";
    expect(logged).toContainEqual({ source: "crm", reason });
    warn.mockRestore();
  });
});

describe("revoking a grant at the source (NIC-1871)", () => {
  const revocation = "https://auth.example.test/revoke";
  function sourceWith(
    metadata: Record<string, unknown>,
    client: Record<string, unknown> = {},
  ): SourceClient {
    return {
      authorizationServerUrl: "https://auth.example.test",
      metadata: { ...authMetadata, ...metadata } as SourceClient["metadata"],
      client: { client_id: "cid-1", redirect_uris: [redirectUri], ...client },
    };
  }

  /** A revocation endpoint that answers `status` and records each request. */
  function endpoint(status = 200) {
    const seen: { url: string; auth: string | null; body: URLSearchParams }[] = [];
    const doFetch: typeof fetch = async (input, init) => {
      seen.push({
        url: input instanceof Request ? input.url : input.toString(),
        auth: new Headers(init?.headers).get("authorization"),
        body: new URLSearchParams(bodyText(init?.body)),
      });
      return new Response(null, { status });
    };
    return { seen, doFetch };
  }

  it("revokes the refresh and access tokens as a public client", async () => {
    const { seen, doFetch } = endpoint();
    const source = sourceWith(
      { revocation_endpoint: revocation },
      {
        token_endpoint_auth_method: "none",
      },
    );
    await expect(
      revokeGrant(source, { accessToken: "at", refreshToken: "rt" }, doFetch),
    ).resolves.toBe(true);
    expect(seen.map((r) => [r.url, r.auth, r.body.toString()])).toEqual([
      [revocation, null, "token=rt&token_type_hint=refresh_token&client_id=cid-1"],
      [revocation, null, "token=at&token_type_hint=access_token&client_id=cid-1"],
    ]);
  });

  it("sends only the access token when there is no refresh token", async () => {
    const { seen, doFetch } = endpoint();
    const source = sourceWith({ revocation_endpoint: revocation });
    await expect(revokeGrant(source, { accessToken: "at" }, doFetch)).resolves.toBe(true);
    expect(seen.map((r) => r.body.get("token"))).toEqual(["at"]);
  });

  it("authenticates with the client secret as the server asks", async () => {
    const basic = endpoint();
    const withSecret = { client_secret: "sec", token_endpoint_auth_method: "client_secret_basic" };
    await revokeGrant(
      sourceWith(
        {
          revocation_endpoint: revocation,
          token_endpoint_auth_methods_supported: ["client_secret_basic"],
        },
        withSecret,
      ),
      { accessToken: "at" },
      basic.doFetch,
    );
    expect(basic.seen[0]?.auth).toBe(`Basic ${Buffer.from("cid-1:sec").toString("base64")}`);
    expect(basic.seen[0]?.body.has("client_secret")).toBe(false);

    // The revocation endpoint's own list wins over the token endpoint's.
    const post = endpoint();
    await revokeGrant(
      sourceWith(
        {
          revocation_endpoint: revocation,
          revocation_endpoint_auth_methods_supported: ["client_secret_post"],
        },
        { client_secret: "sec" },
      ),
      { accessToken: "at" },
      post.doFetch,
    );
    expect(post.seen[0]?.auth).toBeNull();
    expect(post.seen[0]?.body.get("client_id")).toBe("cid-1");
    expect(post.seen[0]?.body.get("client_secret")).toBe("sec");
  });

  it("asks nothing when the server has no https revocation endpoint", async () => {
    for (const metadata of [
      {},
      { revocation_endpoint: "http://auth.example.test/revoke" },
      {
        revocation_endpoint: 7,
      },
    ]) {
      const { seen, doFetch } = endpoint();
      await expect(
        revokeGrant(sourceWith(metadata), { accessToken: "at", refreshToken: "rt" }, doFetch),
      ).resolves.toBe(false);
      expect(seen).toEqual([]);
    }
  });

  it("follows no redirect, so it counts as not confirmed (NIC-2131)", async () => {
    const paths: string[] = [];
    const server = http.createServer((request, response) => {
      paths.push(request.url ?? "");
      if (request.url === "/login") return response.end("Sign in");
      const status = Number(request.url?.slice(1));
      return response.writeHead(status, { location: "/login" }).end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    try {
      for (const status of [302, 307]) {
        const local: typeof fetch = (_input, init) =>
          fetch(`http://127.0.0.1:${String(port)}/${String(status)}`, init);
        await expect(
          revokeGrant(
            sourceWith({ revocation_endpoint: revocation }),
            { accessToken: "at" },
            local,
          ),
        ).rejects.toThrow(SourceAuthError);
      }
      expect(paths).toEqual(["/302", "/307"]);
    } finally {
      server.close();
    }
  });

  it("throws when the server refuses either token, fails or doesn't answer in time", async () => {
    const source = sourceWith({ revocation_endpoint: revocation });
    const grant = { accessToken: "at", refreshToken: "rt" };
    await expect(revokeGrant(source, grant, endpoint(400).doFetch)).rejects.toThrow(
      SourceAuthError,
    );
    const oneRefused: typeof fetch = async (_input, init) =>
      new Response(null, {
        status: new URLSearchParams(bodyText(init?.body)).get("token") === "rt" ? 503 : 200,
      });
    await expect(revokeGrant(source, grant, oneRefused)).rejects.toThrow(SourceAuthError);
    const down: typeof fetch = async () => {
      throw new TypeError("fetch failed");
    };
    await expect(revokeGrant(source, grant, down)).rejects.toThrow(SourceAuthError);
    const hangs: typeof fetch = (_input, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
      });
    const started = Date.now();
    await expect(revokeGrant(source, grant, hangs, 20)).rejects.toThrow(SourceAuthError);
    expect(Date.now() - started).toBeLessThan(1000);
  });
});
