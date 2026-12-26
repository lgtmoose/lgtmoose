/**
 * What may be printed or stored of a database error (NIC-2504). A failed query's message ends with
 * its parameters, and under docker compose those can be an artifact: a person's sign-in, say.
 * No imports here: the gateway and Lambdas that use no database load this file too.
 */

const QUERY = "Failed query:";
const PARAMS = "params:";

/**
 * An error's text without a failed query's parameters: everything from the first `params:` after
 * the query goes, since a parameter can hold newlines and that word too.
 */
export function withoutQueryParams(text: string): string {
  const query = text.indexOf(QUERY);
  const params = query === -1 ? -1 : text.indexOf(PARAMS, query);
  if (params === -1) return text;
  const kept = text.slice(0, params).trimEnd();
  // A newline inside text that is JSON already.
  return kept.endsWith("\\n") ? kept.slice(0, -2) : kept;
}

/** One JSON log line. No string in it holds a failed query's parameters; an error is its message. */
export function logLineOf(message: string, fields: Record<string, unknown> = {}): string {
  const line = JSON.stringify({ message, ...fields }, (_key, value: unknown) => {
    const text = value instanceof Error ? value.message : value;
    return typeof text === "string" ? withoutQueryParams(text) : text;
  });
  return `${line}\n`;
}

/** How deep a chain of causes is followed. */
const MAX_CAUSES = 8;

/** Whether an error, or one that caused it, carries a query's values. */
function holdsValues(error: unknown): boolean {
  let at = error;
  for (let depth = 0; at instanceof Error && depth < MAX_CAUSES; depth += 1) {
    // `detail` is Postgres's own: "Key (x)=(value) already exists."
    if ("params" in at || "detail" in at || withoutQueryParams(at.message) !== at.message)
      return true;
    at = at.cause;
  }
  return false;
}

/**
 * An error to throw to a runtime, or to print whole with its stack and causes. One that carries a
 * query's values is copied with its name, message, code, stack and causes, but no parameters and
 * none of Postgres's other fields. Any other error is returned as it is.
 */
export function printableError(error: unknown): unknown {
  return holdsValues(error) ? copyOf(error, MAX_CAUSES) : error;
}

function copyOf(error: unknown, depth: number): unknown {
  if (!(error instanceof Error) || depth === 0) return undefined;
  const message = withoutQueryParams(error.message);
  const cause = copyOf(error.cause, depth - 1);
  const copy = new Error(message, cause === undefined ? undefined : { cause });
  copy.name = error.name;
  // The stack starts with the message, parameters included: only the frames after it are kept.
  const start = error.stack?.indexOf(error.message) ?? -1;
  const frames = start === -1 ? "" : (error.stack ?? "").slice(start + error.message.length);
  copy.stack = `${error.name}: ${message}${withoutQueryParams(frames)}`;
  const { code } = error as { code?: unknown };
  return typeof code === "string" ? Object.assign(copy, { code }) : copy;
}

/** A Lambda handler whose errors the runtime may print whole (`printableError`). */
export function withPrintableErrors<A extends unknown[], R>(
  handler: (...args: A) => Promise<R>,
): (...args: A) => Promise<R> {
  return async (...args) => {
    try {
      return await handler(...args);
    } catch (error) {
      throw printableError(error);
    }
  };
}

/**
 * For a long-running process: an uncaught error, or a rejection nobody handles, is printed as
 * `printableError` has it, and ends the process with exit code 1, as Node does by default.
 */
export function printUncaughtErrors(): void {
  process.on("uncaughtException", (error: unknown) => {
    console.error(printableError(error));
    process.exit(1);
  });
}

interface PooledClient {
  on(event: "error", listener: (error: Error) => void): unknown;
}

/** A `pg.Pool`, as `onDroppedConnection` listens to it. */
interface ConnectionPool {
  on(event: "error", listener: (error: Error, client: PooledClient) => void): unknown;
  on(event: "connect", listener: (client: PooledClient) => void): unknown;
}

/**
 * Keeps a dropped database connection from ending the process, and reports each one once. The pool
 * emits `error` only for its idle connections: one in use, such as in a transaction or held for a
 * scheduled job's lock, emits it itself, and Node ends a process whose error nobody listens to
 * (NIC-2548). Whoever uses that connection still gets an error from the query it was running, or
 * from its next one. Call it before the pool's first query.
 */
export function onDroppedConnection(pool: ConnectionPool, report: (error: Error) => void): void {
  const reported = new WeakSet<PooledClient>();
  const once = (error: Error, client: PooledClient) => {
    if (reported.has(client)) return;
    reported.add(client);
    report(error);
  };
  pool.on("error", once);
  pool.on("connect", (client) => client.on("error", (error) => once(error, client)));
}
