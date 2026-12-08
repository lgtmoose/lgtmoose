import { spawn, type ChildProcess } from "node:child_process";
import type { Command } from "./input.js";
import { cutBefore, cutOutside, markerRanges, type Redactor } from "./redact.js";

/**
 * The only PATH the app gets unless its environment sets one. Nothing else from the runner's own
 * environment reaches the app.
 */
export const MINIMAL_PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";

/** How long a process group gets between SIGTERM and SIGKILL. */
export const KILL_GRACE_MS = 3000;

/**
 * At most this much of each end's margin is kept raw, past half the cap. A margin can be larger
 * only for env values tens of kilobytes long; the cut still keeps clear of it, so less is shown.
 */
const MAX_MARGIN_BYTES = 4 * 1024 * 1024;

/**
 * Raw bytes each end keeps past half the cap and its margin, for output that redaction or
 * stripping shortens (lines full of invisible characters, or of values).
 */
const SLACK_BYTES = 1024 * 1024;

/** The app's environment: exactly the given variables, plus PATH if they don't set one. */
export function appEnvironment(env: Record<string, string>): Record<string, string> {
  return { PATH: MINIMAL_PATH, ...env };
}

/**
 * How many raw bytes each end of an `OutputBuffer` keeps: half the cap, the redactor's edge margin
 * (up to 4 MiB), and 1 MiB of slack. With the cap at most 1 MiB, an end never holds more than
 * 5.5 MiB, whatever the app writes.
 */
export function outputEndBytes(cap: number, redactor: Redactor): number {
  return Math.floor(cap / 2) + Math.min(redactor.edgeBytes, MAX_MARGIN_BYTES) + SLACK_BYTES;
}

/**
 * The app's stdout and stderr, capped: about the first and last halves of the cap are kept, with
 * a marker for what was dropped between them. It is untrusted data, never read as a verdict.
 *
 * Each end keeps a fixed number of raw bytes (`outputEndBytes`), so memory is bounded and a write
 * only copies bytes. All the work is done once, when the text is read: each end is cleaned (see
 * `Redactor.clean`) in a window that grows (doubling) until it holds half the cap plus the
 * redactor's edge margin, or the whole end. Each cut is then made in that text, never through a
 * `[REDACTED]` marker, and a margin away from where the window stopped or bytes were dropped, so
 * a value cut there, which no form matches any more, is never shown in part. The text shown is
 * at most the cap, markers included, plus the line that counts what was dropped.
 */
export class OutputBuffer {
  private head: Buffer[] = [];
  private headBytes = 0;
  private tail: Buffer[] = [];
  private tailBytes = 0;
  private readonly half: number;
  private readonly keep: number;
  /** Bytes of cleaned text that part of a value cut off at an edge can take up. */
  private readonly margin: number;
  /** The cleaned bytes each end's window reads to: half the cap plus the margin. */
  private readonly need: number;
  /** Every byte the app wrote, kept or not. */
  bytes = 0;

  constructor(
    private readonly cap: number,
    private readonly redactor: Redactor,
  ) {
    this.half = Math.floor(cap / 2);
    this.keep = outputEndBytes(cap, redactor);
    this.margin = redactor.edgeBytes;
    this.need = this.half + this.margin;
  }

  write(chunk: Buffer): void {
    this.bytes += chunk.length;
    if (this.headBytes < this.keep) {
      const take = chunk.subarray(0, this.keep - this.headBytes);
      this.head.push(take);
      this.headBytes += take.length;
      chunk = chunk.subarray(take.length);
    }
    if (chunk.length === 0) return;
    this.tail.push(chunk);
    this.tailBytes += chunk.length;
    while (this.tailBytes > this.keep) {
      const first = this.tail[0]!;
      const excess = this.tailBytes - this.keep;
      if (first.length <= excess) {
        this.tail.shift();
        this.tailBytes -= first.length;
      } else {
        this.tail[0] = first.subarray(excess);
        this.tailBytes -= excess;
      }
    }
  }

  get truncated(): boolean {
    return this.bytes > this.cap;
  }

  /** The kept text, cleaned (see `Redactor.clean`) and cut. */
  text(): string {
    const nothingDropped = this.bytes === this.headBytes + this.tailBytes;
    if (nothingDropped) {
      // One buffer, so a character split between head and tail decodes whole.
      const whole = Buffer.concat([...this.head, ...this.tail]);
      if (this.bytes <= this.cap) {
        // Redaction can lengthen text (a short value becomes the marker), so it's cut if it has
        // to be, like longer output.
        const cleaned = this.redactor.clean(whole.toString("utf8"));
        return Buffer.byteLength(cleaned) <= this.cap ? cleaned : this.cutText(cleaned, undefined);
      }
      const head = this.window(whole, true);
      const tail = this.window(whole, false);
      // The windows meet: the whole output is no more than they read, so it's read as one.
      if (head.read + tail.read >= whole.length) {
        return this.cutText(this.redactor.clean(whole.toString("utf8")), undefined);
      }
      return this.cutText(head.text, tail.text);
    }
    const head = this.window(Buffer.concat(this.head), true);
    const tail = this.window(Buffer.concat(this.tail), false);
    return this.cutText(head.text, tail.text);
  }

  /**
   * The start (or end) of `raw`, cleaned, read until it holds `need` bytes or all of `raw`; and
   * how many raw bytes were read. A window that stops short stops at a character boundary, so it
   * never decodes half a character.
   */
  private window(raw: Buffer, atStart: boolean): { text: string; read: number } {
    let size = Math.min(raw.length, Math.max(this.need, 4096));
    for (;;) {
      let from = atStart ? 0 : raw.length - size;
      let to = atStart ? size : raw.length;
      // A UTF-8 continuation byte (10xxxxxx) is inside a character: move past it.
      if (atStart) while (to < raw.length && to > 0 && (raw[to]! & 0xc0) === 0x80) to--;
      else while (from > 0 && from < raw.length && (raw[from]! & 0xc0) === 0x80) from++;
      const text = this.redactor.clean(raw.subarray(from, to).toString("utf8"));
      if (size >= raw.length || Buffer.byteLength(text) >= this.need) return { text, read: size };
      size = Math.min(raw.length, size * 2);
    }
  }

  /**
   * Cuts cleaned text by bytes, at a character boundary, never through a marker: the head's cut
   * moves back before one, the tail's forward past one, so neither end passes half the cap. No
   * tail: both ends of `head`, which is the whole output. With a tail, bytes were dropped or not
   * read between them, so each cut also stays a margin away from where its text stops.
   */
  private cutText(head: string, tail: string | undefined): string {
    const tailSource = tail ?? head;
    const inside = (text: string) =>
      tail === undefined
        ? this.half
        : Math.min(this.half, Math.max(0, Buffer.byteLength(text) - this.margin));
    const headMarkers = markerRanges(head);
    const headCut = cutBefore(headMarkers, head, prefixLength(head, inside(head)));
    const tailMarkers = tail === undefined ? headMarkers : markerRanges(tailSource);
    let tailCut = cutOutside(tailMarkers, suffixStart(tailSource, inside(tailSource)));
    if (tail === undefined) tailCut = Math.max(tailCut, headCut);

    const keptHead = head.slice(0, headCut);
    const keptTail = tailSource.slice(tailCut);
    // Counts what isn't shown: the bytes between the cuts, and any stripped characters.
    const dropped = Math.max(
      0,
      this.bytes - Buffer.byteLength(keptHead) - Buffer.byteLength(keptTail),
    );
    return `${keptHead}\n[... ${dropped} bytes dropped ...]\n${keptTail}`;
  }
}

/** How many bytes a UTF-16 code unit's character takes in UTF-8 (a pair counts as 4 at its start). */
function utf8Size(code: number): number {
  if (code < 0x80) return 1;
  if (code < 0x800) return 2;
  return 3;
}

const isHigh = (code: number) => code >= 0xd800 && code <= 0xdbff;
const isLow = (code: number) => code >= 0xdc00 && code <= 0xdfff;

/** The length of the longest start of `text` that fits in `bytes` of UTF-8, pairs kept whole. */
export function prefixLength(text: string, bytes: number): number {
  let used = 0;
  let i = 0;
  while (i < text.length) {
    const code = text.charCodeAt(i);
    const pair = isHigh(code) && isLow(text.charCodeAt(i + 1));
    const size = pair ? 4 : utf8Size(code);
    if (used + size > bytes) break;
    used += size;
    i += pair ? 2 : 1;
  }
  return i;
}

/** Where the longest end of `text` that fits in `bytes` of UTF-8 starts, pairs kept whole. */
export function suffixStart(text: string, bytes: number): number {
  let used = 0;
  let i = text.length;
  while (i > 0) {
    const code = text.charCodeAt(i - 1);
    const pair = isLow(code) && i > 1 && isHigh(text.charCodeAt(i - 2));
    const size = pair ? 4 : utf8Size(code);
    if (used + size > bytes) break;
    used += size;
    i -= pair ? 2 : 1;
  }
  return i;
}

export interface ExitInfo {
  code: number | null;
  signal: NodeJS.Signals | null;
  /** Set when the command couldn't be started at all, in the runner's own words. */
  error?: string;
}

/** A command running in its own process group. */
export interface RunningProcess {
  readonly pid: number | undefined;
  /** Resolves when the command's own process exits, or when it couldn't start. */
  readonly exited: Promise<ExitInfo>;
  /** The exit, once it has happened. */
  exitInfo(): ExitInfo | undefined;
  /**
   * Stops the whole process group: SIGTERM, then SIGKILL to whatever of the group is still there
   * after the grace period. It waits for the group, not only its leader, so a server the start
   * script forked, or a setup command's leftover background process, gets the grace period too.
   */
  stop(graceMs?: number): Promise<void>;
}

/**
 * Why a command couldn't start, in the runner's words. Node's own message can quote the command
 * or its environment, so it's never used.
 */
export function spawnErrorMessage(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  if (code === "ENOENT") return "the command wasn't found";
  if (code === "EACCES") return "the command isn't executable";
  if (code === "E2BIG") return "the command and its environment are too large";
  return `the command couldn't be started (${typeof code === "string" ? code : "unknown error"})`;
}

/**
 * Starts a command in a new process group (`detached`), with exactly `env` as its environment, so
 * the runner can kill everything it started, grandchildren included (unless one leaves the group
 * with `setsid`; see the README). Output goes to `output`.
 */
export function startProcess(
  command: Command,
  options: { cwd: string; env: Record<string, string>; output: OutputBuffer },
): RunningProcess {
  const [file, args] =
    typeof command === "string" ? ["/bin/sh", ["-c", command]] : [command[0]!, command.slice(1)];
  let child: ChildProcess;
  try {
    child = spawn(file, args, {
      cwd: options.cwd,
      env: options.env,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (error) {
    const info: ExitInfo = { code: null, signal: null, error: spawnErrorMessage(error) };
    return {
      pid: undefined,
      exited: Promise.resolve(info),
      exitInfo: () => info,
      stop: () => Promise.resolve(),
    };
  }
  child.stdout?.on("data", (chunk: Buffer) => options.output.write(chunk));
  child.stderr?.on("data", (chunk: Buffer) => options.output.write(chunk));

  let info: ExitInfo | undefined;
  const exited = new Promise<ExitInfo>((resolve) => {
    child.once("error", (error) => {
      info ??= { code: null, signal: null, error: spawnErrorMessage(error) };
      resolve(info);
    });
    child.once("exit", (code, signal) => {
      info ??= { code, signal };
      resolve(info);
    });
  });

  const killGroup = (signal: NodeJS.Signals) => {
    if (child.pid === undefined) return;
    try {
      process.kill(-child.pid, signal);
    } catch {
      // ESRCH: the group is already gone.
    }
  };
  const groupAlive = () => {
    if (child.pid === undefined) return false;
    try {
      process.kill(-child.pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  live.add(killGroup);

  return {
    pid: child.pid,
    exited,
    exitInfo: () => info,
    async stop(graceMs = KILL_GRACE_MS) {
      killGroup("SIGTERM");
      const until = Date.now() + graceMs;
      await withTimeout(exited, graceMs);
      // The group can outlive its leader (a server the start script forked): wait for the rest of
      // it within the same grace period, then kill whatever is left.
      while (groupAlive() && Date.now() < until) await delay(Math.min(50, until - Date.now()));
      killGroup("SIGKILL");
      live.delete(killGroup);
    },
  };
}

/** How a setup command ended. */
export type CompletionOutcome =
  (ExitInfo & { ended: "exited" }) | { ended: "timed_out" } | { ended: "aborted" };

/** Runs a command to completion, or stops it when the time runs out or the run is aborted. */
export async function runToCompletion(
  command: Command,
  options: {
    cwd: string;
    env: Record<string, string>;
    output: OutputBuffer;
    timeoutMs: number;
    signal?: AbortSignal;
  },
): Promise<CompletionOutcome> {
  const child = startProcess(command, options);
  const aborted = abortPromise(options.signal);
  const result = await withTimeout(
    Promise.race([child.exited, aborted.promise]),
    options.timeoutMs,
  );
  aborted.dispose();
  await child.stop();
  if (result === "aborted") return { ended: "aborted" };
  return result ? { ...result, ended: "exited" } : { ended: "timed_out" };
}

/** A promise that resolves to "aborted" when the signal fires; dispose it when done. */
export function abortPromise(signal: AbortSignal | undefined): {
  promise: Promise<"aborted">;
  dispose: () => void;
} {
  if (!signal) return { promise: new Promise(() => undefined), dispose: () => undefined };
  if (signal.aborted) return { promise: Promise.resolve("aborted"), dispose: () => undefined };
  let listener: (() => void) | undefined;
  const promise = new Promise<"aborted">((resolve) => {
    listener = () => resolve("aborted");
    signal.addEventListener("abort", listener, { once: true });
  });
  return { promise, dispose: () => listener && signal.removeEventListener("abort", listener) };
}

// Every process group still running, so a runner that's exiting can kill them synchronously.
const live = new Set<(signal: NodeJS.Signals) => void>();

/** Kills every process group the runner started that hasn't been stopped. */
export function killAllProcessGroups(): void {
  for (const kill of live) kill("SIGKILL");
  live.clear();
}

/** Waits `ms`, or less if the signal fires first. */
export async function delay(ms: number, signal?: AbortSignal): Promise<void> {
  const aborted = abortPromise(signal);
  await withTimeout(aborted.promise, ms);
  aborted.dispose();
}

/** The promise's value, or undefined if it hasn't settled within `ms`. The timer is cleared. */
export async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), Math.max(0, ms));
  });
  try {
    return await Promise.race([promise, expired]);
  } finally {
    clearTimeout(timer);
  }
}
