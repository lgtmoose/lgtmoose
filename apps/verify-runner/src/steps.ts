/** Thrown when cleaning runs past its time; what was being cleaned mustn't be shown. */
export class OutOfTime extends Error {
  override name = "OutOfTime";
}

/**
 * About how many characters of work go between two steps (see `Steps`). Each pass counts its own
 * work as it goes, over the whole text, so a text of many short pieces yields as often as one
 * long piece.
 */
export const STEP = 1 << 15;

/** How often, in ms of work, a `paced` check runs. */
export const SLICE_MS = 20;

/**
 * Work done in steps: a generator that yields every STEP characters of work or so, so a caller
 * can check the time, or let other events in, without the work holding the thread for long. Each
 * step yields how much work it did since the last one, in characters read (or ranges, for a
 * render), so a test can see the largest step without reading a clock.
 */
export type Steps<T> = Generator<number, T, undefined>;

/** Checks a run of steps makes: called after each step with the work that step did. */
export type Check = (work: number) => Promise<void>;

/**
 * Runs `steps` to the end. Past `until` (epoch ms) it throws `OutOfTime`: before it starts, and
 * at the next step. `onStep`, for tests, sees each step's work first.
 */
export function runSteps<T>(steps: Steps<T>, until = Infinity, onStep?: (work: number) => void): T {
  if (Date.now() > until) throw new OutOfTime();
  for (;;) {
    const next = steps.next();
    if (next.done) return next.value;
    onStep?.(next.value);
    if (Date.now() > until) throw new OutOfTime();
  }
}

/**
 * Runs `steps` to the end, calling `check` (which can yield, and throw) after every step, with
 * the work the step did.
 */
export async function runStepsAsync<T>(steps: Steps<T>, check: Check): Promise<T> {
  for (;;) {
    const next = steps.next();
    if (next.done) return next.value;
    await check(next.value);
  }
}

/**
 * `check`, run only once SLICE_MS has passed since it last ran. Every part of a long piece of
 * work (decoding, each pass, each render) can call it as often as it likes: the time counts
 * across all of them, never from the start of one.
 */
export function paced(check: () => Promise<void>): Check {
  let last = Date.now();
  return async () => {
    if (Date.now() - last < SLICE_MS) return;
    await check();
    last = Date.now();
  };
}
