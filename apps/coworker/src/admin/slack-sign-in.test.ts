import { describe, expect, it, vi } from "vitest";

import { exchangeCode, SignInError } from "./slack-sign-in.js";

const CLIENT = { clientId: "client-id", clientSecret: "client-secret" };
const NOW = new Date("2026-12-01T12:00:00Z");
const REDIRECT = "https://chat.example.com/admin/callback";

function jwt(claims: Record<string, unknown>): string {
  const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${part({ alg: "RS256" })}.${part(claims)}.signature`;
}

const CLAIMS = {
  iss: "https://slack.com",
  aud: "client-id",
  exp: NOW.getTime() / 1000 + 300,
  nonce: "the-nonce",
  "https://slack.com/user_id": "U0ADMIN",
};

function slack(body: unknown) {
  return vi.fn(async () => new Response(JSON.stringify(body)));
}

describe("exchangeCode", () => {
  it("trades the code for who signed in", async () => {
    const doFetch = slack({ ok: true, id_token: jwt(CLAIMS) });
    const person = await exchangeCode(CLIENT, "the-code", REDIRECT, "the-nonce", NOW, doFetch);
    expect(person).toEqual({ userId: "U0ADMIN" });
    const [url, init] = doFetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://slack.com/api/openid.connect.token");
    const form = new URLSearchParams(init.body as string);
    expect(Object.fromEntries(form)).toEqual({
      grant_type: "authorization_code",
      client_id: "client-id",
      client_secret: "client-secret",
      code: "the-code",
      redirect_uri: REDIRECT,
    });
  });

  it("takes an audience given as a list", async () => {
    const doFetch = slack({ ok: true, id_token: jwt({ ...CLAIMS, aud: ["other", "client-id"] }) });
    await expect(
      exchangeCode(CLIENT, "c", REDIRECT, "the-nonce", NOW, doFetch),
    ).resolves.toMatchObject({ userId: "U0ADMIN" });
  });

  it.each([
    ["another issuer", { iss: "https://evil.example" }],
    ["another app", { aud: "other-client" }],
    ["an expired token", { exp: NOW.getTime() / 1000 }],
    ["another nonce", { nonce: "replayed" }],
    ["no user id", { "https://slack.com/user_id": undefined }],
  ])("refuses %s", async (_name, change) => {
    const doFetch = slack({ ok: true, id_token: jwt({ ...CLAIMS, ...change }) });
    await expect(exchangeCode(CLIENT, "c", REDIRECT, "the-nonce", NOW, doFetch)).rejects.toThrow(
      SignInError,
    );
  });

  it("refuses when Slack refuses the code or sends no token", async () => {
    for (const body of [
      { ok: false, error: "invalid_code" },
      { ok: true },
      { ok: true, id_token: "not-a-jwt" },
    ]) {
      await expect(
        exchangeCode(CLIENT, "c", REDIRECT, "the-nonce", NOW, slack(body)),
      ).rejects.toThrow(SignInError);
    }
  });

  it("names Slack's error code, and no other text (NIC-2643)", async () => {
    const refused = (error: string) =>
      exchangeCode(CLIENT, "c", REDIRECT, "n", NOW, slack({ ok: false, error }));
    await expect(refused("bad_client_secret")).rejects.toThrow(
      "Slack refused the sign-in (bad_client_secret)",
    );
    await expect(refused("The secret s3cret")).rejects.toThrow(/^Slack refused the sign-in$/);
  });

  it("says Slack answered without JSON, apart from not reaching it", async () => {
    const doFetch = vi.fn(async () => new Response("<html>bad gateway</html>", { status: 502 }));
    await expect(exchangeCode(CLIENT, "c", REDIRECT, "n", NOW, doFetch)).rejects.toThrow(
      "Slack's token endpoint answered 502 without JSON",
    );
  });

  it("fails as a sign-in error when Slack can't be reached", async () => {
    const doFetch = vi.fn(async () => {
      throw new TypeError("fetch failed", { cause: { code: "ENOTFOUND" } });
    });
    const failure = exchangeCode(CLIENT, "c", REDIRECT, "n", NOW, doFetch);
    await expect(failure).rejects.toThrow(SignInError);
    await expect(failure).rejects.toThrow("couldn't reach Slack's token endpoint (ENOTFOUND)");
  });
});
