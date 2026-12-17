/**
 * Waiting out a source's rate limit (NIC-1906). A source's MCP endpoint that answers HTTP 429 asks
 * the coworker to slow down: `retryOn429` waits and sends the same request again, a bounded number
 * of times, so a short burst of rate limiting doesn't fail a read or an approved write.
 *
 * A 429 means the server didn't act on the request, so sending it again doesn't repeat a write; an
 * approved write also carries its idempotency key (NIC-1898).
 */

/** At most this many more sends of a request the source answered 429. */
export const RATE_LIMIT_RETRIES = 2;
/** The longest the coworker waits before sending again. A longer `Retry-After` isn't waited out. */
export const RATE_LIMIT_MAX_WAIT_MS = 5_000;
/** The wait before the first retry when the source names none; it doubles for the next. */
export const RATE_LIMIT_BASE_WAIT_MS = 500;

export interface RetryOn429Options {
  /** Waits this long. Rejects when `signal` aborts first. */
  readonly sleep?: (ms: number, signal: AbortSignal | undefined) => Promise<void>;
  /** The time now, in milliseconds, to read a `Retry-After` date and the budget against. */
  readonly now?: () => number;
  /**
   * How long one request may take, waits included: a wait that would end past it isn't made, and the
   * 429 is returned. The caller gives up on the request then, so a send after it would be one nobody
   * waits for; for an approved write, one already reported failed.
   */
  readonly budgetMs?: number;
  /** Logs each retry with the host and the wait, never the request. */
  readonly log?: (message: string, detail: Readonly<Record<string, unknown>>) => void;
}

/**
 * The wait a `Retry-After` header asks for, in milliseconds: a whole number of seconds, or an HTTP
 * date, which reads as 0 once past. Undefined when the header is missing or neither.
 */
export function retryAfterMs(header: string | null, now: number): number | undefined {
  if (header === null) return undefined;
  const value = header.trim();
  if (/^\d+$/.test(value)) return Number(value) * 1000;
  // A date has a letter in it (`Wed, 21 Oct 2026 07:28:00 GMT`); a bare or signed number isn't one.
  if (!/[A-Za-z]/.test(value)) return undefined;
  const at = Date.parse(value);
  return Number.isNaN(at) ? undefined : Math.max(0, at - now);
}

/**
 * Wraps `fetch` so a 429 is sent again after the source's `Retry-After`, or a short backoff when it
 * names none, at most `RATE_LIMIT_RETRIES` times. When the source asks for longer than
 * `RATE_LIMIT_MAX_WAIT_MS` or than is left of `budgetMs`, or the retries run out, the 429 is
 * returned, and the call fails as any refusal does. A request whose body is a stream can't be sent
 * twice, so its 429 is returned too.
 */
export function retryOn429(fetchFn: typeof fetch, options: RetryOn429Options = {}): typeof fetch {
  const sleep = options.sleep ?? abortableSleep;
  const now = options.now ?? Date.now;
  const log = options.log ?? ((message, detail) => console.warn(message, detail));
  const budgetMs = options.budgetMs ?? Number.POSITIVE_INFINITY;
  return async (input, init) => {
    const started = now();
    for (let attempt = 0; ; attempt++) {
      const response = await fetchFn(input, init);
      if (response.status !== 429 || attempt >= RATE_LIMIT_RETRIES || !resendable(init)) {
        return response;
      }
      const asked = retryAfterMs(response.headers.get("retry-after"), now());
      const wait = asked ?? RATE_LIMIT_BASE_WAIT_MS * 2 ** attempt;
      if (wait > RATE_LIMIT_MAX_WAIT_MS || now() - started + wait >= budgetMs) return response;
      // The 429's body isn't read; release its connection before sending again.
      await response.body?.cancel().catch(() => undefined);
      log("coworker: a source asked the coworker to wait (429)", {
        host: hostOf(input),
        waitMs: wait,
        retry: attempt + 1,
      });
      await sleep(wait, init?.signal ?? undefined);
    }
  };
}

/** A request is sent again only when its body, if any, can be read again. */
function resendable(init: RequestInit | undefined): boolean {
  const body = init?.body;
  return body === undefined || body === null || typeof body === "string";
}

function hostOf(input: Parameters<typeof fetch>[0]): string {
  if (typeof input === "string") return URL.canParse(input) ? new URL(input).host : "";
  if (input instanceof URL) return input.host;
  return URL.canParse(input.url) ? new URL(input.url).host : "";
}

function abortableSleep(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
