import { withoutQueryParams } from "@lgtmoose/db/errors";

/** The wait before the first retry: 10 s, then doubling, as on AWS. */
const RETRY_BASE_MS = 10_000;

/** An error's text, without a query's parameters, kept short for a log line or a stored cause. */
export function message(error: unknown): string {
  const text = withoutQueryParams(error instanceof Error ? error.message : String(error));
  return text.length > 1000 ? `${text.slice(0, 999)}…` : text;
}

/**
 * Tries `step` up to `attempts` times, waiting longer each time; it's told which try it is. Logs
 * each failure with `fields`, and throws the last one.
 */
export async function retried<T>(
  name: string,
  step: (attempt: number) => Promise<T>,
  options: {
    attempts?: number;
    sleep(ms: number): Promise<void>;
    log(message: string, fields?: Record<string, unknown>): void;
    fields: Record<string, unknown>;
  },
): Promise<T> {
  const { attempts = 3, fields } = options;
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await step(attempt);
    } catch (error) {
      options.log(`${name} failed`, { ...fields, attempt, error: message(error) });
      if (attempt >= attempts) throw error;
      await options.sleep(RETRY_BASE_MS * 2 ** (attempt - 1));
    }
  }
}
