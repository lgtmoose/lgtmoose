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

/** How often, in ms of work, `runStepsAsync` calls its `check`. */
const SLICE_MS = 20;

/**
 * Work done in steps: a generator that yields every STEP characters of work or so, and between
 * passes, so a caller can check the time, or let other events in, without the work holding the
 * thread for long.
 */
export type Steps<T> = Generator<undefined, T, undefined>;

/** Runs `steps` to the end. Past `until` (epoch ms) it throws `OutOfTime`, at the next step. */
export function runSteps<T>(steps: Steps<T>, until = Infinity): T {
  for (;;) {
    const next = steps.next();
    if (next.done) return next.value;
    if (Date.now() > until) throw new OutOfTime();
  }
}

/**
 * Runs `steps` to the end, calling `check` (which can yield, and throw) once SLICE_MS of work
 * has passed since the last call. The time counts across every pass, never from a pass's start.
 */
export async function runStepsAsync<T>(steps: Steps<T>, check: () => Promise<void>): Promise<T> {
  let last = Date.now();
  for (;;) {
    const next = steps.next();
    if (next.done) return next.value;
    if (Date.now() - last >= SLICE_MS) {
      await check();
      last = Date.now();
    }
  }
}
