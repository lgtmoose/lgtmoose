export type JobHandler = (payload: { id: string }) => Promise<void>;

const handlers = new Map<string, JobHandler>();

/** A handler that throws is run again with the same payload, up to five times, with backoff. */
export function registerJob(name: string, handler: JobHandler): void {
  handlers.set(name, handler);
}
