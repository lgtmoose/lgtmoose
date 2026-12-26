import type { CommandResult } from "./findings.js";

/** `findings --gate --wait`'s exit code when the time is up; no other outcome gives it. */
export const TIMEOUT_EXIT_CODE = 3;
/**
 * In minutes. A deployed review batch may run for 20 minutes; the rest is for preparing the
 * review and posting it.
 */
export const DEFAULT_WAIT_MINUTES = 30;
export const MAX_WAIT_MINUTES = 1440;

/** Between two asks, at least: each one reads the PR's head from GitHub. */
const POLL_MS = 30_000;
/** The longest a failing dashboard is left alone, unless its Retry-After asks for more. */
const MAX_BACKOFF_MS = 5 * 60_000;
/** Between two "still waiting" lines. */
const NOTE_MS = 5 * 60_000;

/** The clock, signals and stderr a wait uses. Tests pass fakes. */
export interface WaitIO {
  now(): number;
  /** Rejects when `signal` aborts. */
  sleep(ms: number, signal: AbortSignal): Promise<void>;
  /** Calls `onSignal` on Ctrl-C or a termination signal; returns how to stop watching. */
  trapSignals(onSignal: () => void): () => void;
  /** Writes to stderr at once. */
  progress(text: string): void;
}

/** What one ask came to. */
export type Answer =
  /** What `--gate` prints and exits with now, and why more waiting could change it, if it could. */
  | { result: CommandResult; head: string | undefined; waitingFor: string | undefined }
  /** The dashboard couldn't answer for now; `retryAfter` is its header's value. */
  | { unavailable: string; retryAfter: string | undefined };

/** A Retry-After header (seconds, or a date) in ms from `now`; 0 when there's none to go by. */
function retryAfterMs(header: string | undefined, now: number): number {
  if (header === undefined) return 0;
  const ms = /^\d+$/.test(header.trim()) ? Number(header) * 1000 : Date.parse(header) - now;
  return Number.isFinite(ms) ? Math.max(0, ms) : 0;
}

/**
 * Asks until an answer has nothing to wait for, and returns its result as it is. An error `ask`
 * throws ends the wait.
 */
export async function waitForDecision(
  ask: (signal: AbortSignal) => Promise<Answer>,
  pr: string,
  minutes: number,
  io: WaitIO,
): Promise<CommandResult> {
  const controller = new AbortController();
  const { signal } = controller;
  const untrap = io.trapSignals(() => controller.abort());
  const limit = `${minutes} ${minutes === 1 ? "minute" : "minutes"}`;
  const started = io.now();
  const deadline = started + minutes * 60_000;
  let nextNote = started + NOTE_MS;
  let head: string | undefined;
  let stdout = "";
  let why = "";
  let announced = false;
  /** Asks in a row that the dashboard, or GitHub behind it, couldn't answer. */
  let failures = 0;
  try {
    for (;;) {
      const answer = await ask(signal);
      signal.throwIfAborted();
      let retryAfter = 0;
      if ("unavailable" in answer) {
        failures += 1;
        why = answer.unavailable.replace(/\.$/, "");
        retryAfter = retryAfterMs(answer.retryAfter, io.now());
        if (failures === 1) io.progress(`No answer for now, asking again: ${why}.\n`);
      } else {
        if (head !== undefined && answer.head !== undefined && answer.head !== head) {
          io.progress(
            `The PR's head moved from ${head.slice(0, 7)} to ${answer.head.slice(0, 7)}: going by the new one.\n`,
          );
        }
        head = answer.head ?? head;
        if (answer.waitingFor === undefined) return answer.result;
        // No head: GitHub couldn't give it, which may be its rate limit, so back off too.
        failures = answer.head === undefined ? failures + 1 : 0;
        stdout = answer.result.stdout;
        why = answer.waitingFor;
        if (!announced) {
          io.progress(`Waiting up to ${limit} for a decision on ${pr}: ${why}.\n`);
          announced = true;
        }
      }
      const now = io.now();
      if (now >= nextNote && now < deadline) {
        io.progress(
          `Still waiting after ${Math.floor((now - started) / 60_000)} minutes: ${why}.\n`,
        );
        nextNote = now + NOTE_MS;
      }
      const backoff = Math.min(POLL_MS * 2 ** Math.min(failures, 10), MAX_BACKOFF_MS);
      const left = Math.max(0, deadline - now);
      await io.sleep(Math.min(Math.max(backoff, retryAfter), left), signal);
      if (io.now() >= deadline) {
        return {
          exitCode: TIMEOUT_EXIT_CODE,
          stdout,
          stderr: `Gate ${TIMEOUT_EXIT_CODE}: timed out after ${limit}: ${why}.\n`,
        };
      }
    }
  } catch (error) {
    if (signal.aborted) return { exitCode: 130, stdout: "", stderr: "findings cancelled.\n" };
    throw error;
  } finally {
    untrap();
  }
}
