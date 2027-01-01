/**
 * The dashboard API's client: every call goes to /api on this same origin; the session is an
 * HttpOnly cookie this script never sees.
 */

/** The API answered 401: the page shows the sign-in instead. */
export class SignedOut extends Error {}

/** The API answered another error: its status, and its JSON body (`{}` if it sent none). */
export class ApiError extends Error {
  readonly status: number;
  readonly body: Record<string, unknown>;

  constructor(status: number, body: Record<string, unknown>) {
    super(`The dashboard API answered ${status}.`);
    this.status = status;
    this.body = body;
  }
}

export async function api<T>(path: string): Promise<T> {
  const response = await fetch(path, {
    credentials: "same-origin",
    headers: { accept: "application/json" },
  });
  if (response.status === 401) throw new SignedOut();
  if (!response.ok) {
    const body = (await response.json().catch(() => undefined)) as Record<string, unknown> | null;
    throw new ApiError(response.status, body ?? {});
  }
  return (await response.json()) as T;
}

/** A change the API makes: same origin, JSON, and the session cookie. */
export function post(
  path: string,
  payload: Record<string, unknown> = {},
): Promise<{ status: number; body: Record<string, unknown> }> {
  return send("POST", path, payload);
}

/**
 * A change with another method (`PUT`, `DELETE`), as `post` sends one; `DELETE` has no body.
 */
export async function send(
  method: "POST" | "PUT" | "DELETE",
  path: string,
  payload?: Record<string, unknown>,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await fetch(path, {
    method,
    credentials: "same-origin",
    headers: {
      accept: "application/json",
      ...(payload === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
  });
  if (response.status === 401) throw new SignedOut();
  const body = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  return { status: response.status, body };
}

/** An error's message for the page. */
export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : "Something went wrong.";
}

/** Why the API refused, or `fallback` with the status when it gave no reason. */
export function responseError(
  status: number,
  body: Record<string, unknown>,
  fallback: string,
): string {
  return typeof body.error === "string" ? body.error : `${fallback} (HTTP ${status}).`;
}
