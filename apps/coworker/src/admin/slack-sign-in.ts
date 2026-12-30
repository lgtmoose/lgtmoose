import { z } from "zod";

import { networkCode } from "../grants/index.js";

/** The Slack app's OAuth client, from the chat secret (`slack.clientId`, `slack.clientSecret`). */
export interface SlackClient {
  readonly clientId: string;
  readonly clientSecret: string;
}

/** Who signed in, as Slack's ID token names them. */
export interface SignedInPerson {
  readonly userId: string;
}

const SLACK_ISSUER = "https://slack.com";
const AUTHORIZE_URL = "https://slack.com/openid/connect/authorize";
const TOKEN_URL = "https://slack.com/api/openid.connect.token";

/** How long the token exchange may take before the sign-in fails. */
export const TOKEN_TIMEOUT_MS = 5000;

/** Where to send the browser to sign in with Slack ("Sign in with Slack", OpenID Connect). */
export function authorizeUrl(
  client: SlackClient,
  redirectUri: string,
  state: string,
  nonce: string,
): string {
  const params = new URLSearchParams({
    response_type: "code",
    scope: "openid",
    client_id: client.clientId,
    state,
    nonce,
    redirect_uri: redirectUri,
  });
  return `${AUTHORIZE_URL}?${params.toString()}`;
}

const TokenResponseSchema = z.object({ ok: z.literal(true), id_token: z.string().min(1) });

/** A refusal's code, such as `bad_client_secret`: never any other text (NIC-2643). */
const RefusalSchema = z.object({ error: z.string().regex(/^[a-z_]{1,64}$/) });

const ClaimsSchema = z.object({
  iss: z.string(),
  aud: z.union([z.string(), z.array(z.string())]),
  exp: z.number(),
  nonce: z.string(),
  "https://slack.com/user_id": z.string().min(1),
});

/** Why a sign-in failed. The page shows a fixed message for each; the detail is only logged. */
export class SignInError extends Error {}

/**
 * Trades the code Slack sent back for an ID token and reads who signed in. The token comes from
 * Slack's token endpoint over TLS, in answer to the client secret, so its signature isn't checked
 * (OpenID Connect Core 3.1.3.7). Its issuer, audience, expiry and nonce are.
 */
export async function exchangeCode(
  client: SlackClient,
  code: string,
  redirectUri: string,
  nonce: string,
  now: Date,
  doFetch: typeof fetch = fetch,
): Promise<SignedInPerson> {
  let response: Response;
  try {
    response = await doFetch(TOKEN_URL, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        client_id: client.clientId,
        client_secret: client.clientSecret,
        code,
        redirect_uri: redirectUri,
      }).toString(),
      signal: AbortSignal.timeout(TOKEN_TIMEOUT_MS),
    });
  } catch (error) {
    throw unreached(error);
  }
  let body: unknown;
  try {
    body = await response.json();
  } catch (error) {
    // Cut off part-way, or not JSON.
    if (!(error instanceof SyntaxError)) throw unreached(error);
    throw new SignInError(`Slack's token endpoint answered ${response.status} without JSON`);
  }
  const token = TokenResponseSchema.safeParse(body);
  if (!token.success) {
    const refusal = RefusalSchema.safeParse(body);
    throw new SignInError(
      `Slack refused the sign-in${refusal.success ? ` (${refusal.data.error})` : ""}`,
    );
  }
  const claims = ClaimsSchema.safeParse(tokenClaims(token.data.id_token));
  if (!claims.success) throw new SignInError("Slack's ID token is missing a claim");
  const audience = Array.isArray(claims.data.aud) ? claims.data.aud : [claims.data.aud];
  if (claims.data.iss !== SLACK_ISSUER) throw new SignInError("the ID token's issuer isn't Slack");
  if (!audience.includes(client.clientId)) {
    throw new SignInError("the ID token is for another app");
  }
  if (claims.data.exp * 1000 <= now.getTime()) throw new SignInError("the ID token has expired");
  if (claims.data.nonce !== nonce) throw new SignInError("the ID token's nonce doesn't match");
  return { userId: claims.data["https://slack.com/user_id"] };
}

function unreached(error: unknown): SignInError {
  const code = networkCode(error);
  return new SignInError(
    `couldn't reach Slack's token endpoint${code === undefined ? "" : ` (${code})`}`,
  );
}

/** The JSON payload of a JWT, unchecked, or undefined if it isn't one. */
function tokenClaims(jwt: string): unknown {
  const parts = jwt.split(".");
  if (parts.length !== 3) return undefined;
  try {
    return JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8")) as unknown;
  } catch {
    return undefined;
  }
}
