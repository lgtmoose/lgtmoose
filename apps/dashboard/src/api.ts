/**
 * The dashboard API's client: every call goes to /api on this same origin; the session is an
 * HttpOnly cookie this script never sees.
 */

/** The API answered 401: the page shows the sign-in instead. */
export class SignedOut extends Error {}

export async function api<T>(path: string): Promise<T> {
  const response = await fetch(path, {
    credentials: "same-origin",
    headers: { accept: "application/json" },
  });
  if (response.status === 401) throw new SignedOut();
  if (!response.ok) throw new Error(`The dashboard API answered ${response.status}.`);
  return (await response.json()) as T;
}

/** A change the API makes: same origin, JSON, and the session cookie. */
export async function post(
  path: string,
  payload: Record<string, unknown> = {},
): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await fetch(path, {
    method: "POST",
    credentials: "same-origin",
    headers: { accept: "application/json", "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  if (response.status === 401) throw new SignedOut();
  const body = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  return { status: response.status, body };
}

/** An error's message for the page. */
export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : "Something went wrong.";
}
