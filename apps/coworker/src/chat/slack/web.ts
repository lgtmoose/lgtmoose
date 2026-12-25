/** A Slack Web API failure: Slack answered `ok: false`, or the request itself failed. */
export class SlackApiError extends Error {
  constructor(
    readonly method: string,
    /** Slack's error code (`channel_not_found`), or `http_<status>` for a failed request. */
    readonly code: string,
    /** Seconds Slack asked to wait, on a 429. */
    readonly retryAfter?: number,
  ) {
    super(`Slack ${method} failed: ${code}`);
    this.name = "SlackApiError";
  }
}

/** How long to wait after a rate limit that didn't say. */
const DEFAULT_RETRY_AFTER_S = 30;

/** How long Slack asked to wait, in milliseconds, or undefined when `error` isn't its rate limit. */
export function rateLimitMs(error: unknown): number | undefined {
  if (!(error instanceof SlackApiError) || error.code !== "ratelimited") return undefined;
  return Math.max(error.retryAfter ?? DEFAULT_RETRY_AFTER_S, 1) * 1000;
}

export interface SlackWebOptions {
  /** The bot token (`xoxb-…`). */
  readonly token: string;
  /** Each request gives up after this long, from when it is sent. */
  readonly timeoutMs: number;
  readonly fetch?: typeof fetch;
  readonly baseUrl?: string;
}

/** Calls one Slack Web API method with a form body. */
export type SlackCall = <T extends Record<string, unknown>>(
  method: string,
  body: Readonly<Record<string, unknown>>,
) => Promise<T & { readonly ok: true }>;

/**
 * A minimal Slack Web API client (NIC-1423): one POST per call, with the bot token, a form body
 * and a time limit. The body is form-encoded because Slack's read methods, such as
 * `conversations.replies`, don't read JSON; nested values such as `blocks` are sent as JSON text.
 * It doesn't retry: a 429 throws with Slack's `Retry-After`, and the caller decides. Slack
 * answers most errors with HTTP 200 and `ok: false`, which also throws.
 */
export function createSlackCall(options: SlackWebOptions): SlackCall {
  const doFetch = options.fetch ?? fetch;
  const base = options.baseUrl ?? "https://slack.com/api";
  return async <T extends Record<string, unknown>>(
    method: string,
    body: Readonly<Record<string, unknown>>,
  ) => {
    let response: Response;
    try {
      response = await doFetch(`${base}/${method}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${options.token}`,
          "content-type": "application/x-www-form-urlencoded; charset=utf-8",
        },
        body: formBody(body),
        signal: AbortSignal.timeout(Math.max(Math.ceil(options.timeoutMs), 1)),
      });
    } catch (error) {
      const timedOut = error instanceof Error && error.name === "TimeoutError";
      throw new SlackApiError(method, timedOut ? "timeout" : "network");
    }
    if (!response.ok) void response.body?.cancel().catch(() => undefined);
    if (response.status === 429) {
      const header = response.headers.get("retry-after");
      const seconds = header === null || header.trim() === "" ? Number.NaN : Number(header);
      throw new SlackApiError(
        method,
        "ratelimited",
        Number.isFinite(seconds) ? seconds : undefined,
      );
    }
    if (!response.ok) {
      throw new SlackApiError(method, `http_${response.status}`);
    }
    let json: { ok?: unknown; error?: unknown };
    try {
      json = (await response.json()) as { ok?: unknown; error?: unknown };
    } catch (error) {
      const timedOut = error instanceof Error && error.name === "TimeoutError";
      throw new SlackApiError(method, timedOut ? "timeout" : "invalid_response");
    }
    if (json.ok !== true) {
      throw new SlackApiError(method, typeof json.error === "string" ? json.error : "unknown");
    }
    return json as T & { readonly ok: true };
  };
}

function formBody(body: Readonly<Record<string, unknown>>): URLSearchParams {
  const form = new URLSearchParams();
  for (const [key, value] of Object.entries(body)) {
    if (value === undefined) continue;
    form.set(key, formValue(value));
  }
  return form;
}

function formValue(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return JSON.stringify(value);
}
