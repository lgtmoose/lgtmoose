import { spawn, type ChildProcess } from "node:child_process";
import type { Command } from "./input.js";
import { applyRanges, cutOutside, type Range, type Redactor } from "./redact.js";
import { sanitize } from "./text.js";

/**
 * The only PATH the app gets unless its environment sets one. Nothing else from the runner's own
 * environment reaches the app.
 */
export const MINIMAL_PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";

/** How long a process group gets between SIGTERM and SIGKILL. */
export const KILL_GRACE_MS = 3000;

/**
 * The most bytes the buffer grows each end to while stripping leaves too little text (output
 * full of invisible characters). Each end always keeps at least what one cut needs.
 */
const MAX_GROWTH_BYTES = 64 * 1024 * 1024;

/**
 * How many bytes of redacted, stripped text one character of output can become: a one-character
 * value is replaced by the 10-byte marker, and any other character takes at most 3 bytes.
 */
const MAX_BYTES_PER_CHARACTER = 10;

/** The app's environment: exactly the given variables, plus PATH if they don't set one. */
export function appEnvironment(env: Record<string, string>): Record<string, string> {
  return { PATH: MINIMAL_PATH, ...env };
}

/**
 * The app's stdout and stderr, capped: about the first and last halves of the cap are kept, with
 * a marker for what was dropped between them. It is untrusted data, never read as a verdict.
 *
 * The text is redacted and stripped before it's cut, and each end keeps a margin past its cut, so
 * an env value running across a cut is still found and replaced whole. The margin is counted in
 * that redacted, stripped text: each end's raw bytes grow (doubling, as `Redactor.cleanCut`'s
 * window does) while stripping leaves less than half the cap plus the margin. Where bytes were
 * dropped, the cut also stays a margin inside each end, so a value cut off by the dropped bytes,
 * which no form matches any more, is never shown in part.
 */
export class OutputBuffer {
  private head: Buffer[] = [];
  private headBytes = 0;
  private headKeep: number;
  /** Set once the head has stopped growing; everything after it goes to the tail. */
  private headDone = false;
  private tail: Buffer[] = [];
  private tailBytes = 0;
  private tailKeep: number;
  private readonly half: number;
  /** Bytes of redacted, stripped text that a value cut off at a raw edge can take up. */
  private readonly margin: number;
  /** The redacted, stripped bytes each end needs: half the cap plus the margin. */
  private readonly need: number;
  private readonly limit: number;
  /** Every byte the app wrote, kept or not. */
  bytes = 0;

  constructor(
    private readonly cap: number,
    private readonly redactor: Redactor,
  ) {
    this.half = Math.floor(cap / 2);
    this.margin = redactor.maxMatchLength * MAX_BYTES_PER_CHARACTER;
    this.need = this.half + this.margin;
    this.headKeep = this.need;
    this.tailKeep = this.need;
    this.limit = Math.max(this.need, Math.min(this.need * 64, MAX_GROWTH_BYTES));
  }

  write(chunk: Buffer): void {
    this.bytes += chunk.length;
    while (chunk.length > 0 && !this.headDone) {
      if (this.headBytes >= this.headKeep) {
        // The head is full: it grows while its text, stripped, is shorter than a cut needs.
        if (this.headKeep >= this.limit || !this.short(this.head)) {
          this.headDone = true;
          break;
        }
        this.headKeep = Math.min(this.limit, this.headKeep * 2);
      }
      const take = chunk.subarray(0, this.headKeep - this.headBytes);
      this.head.push(take);
      this.headBytes += take.length;
      chunk = chunk.subarray(take.length);
    }
    if (chunk.length === 0) return;
    this.tail.push(chunk);
    this.tailBytes += chunk.length;
    // Trimmed only once it holds twice what it keeps, so the check below runs once per `tailKeep`
    // bytes written, not on every write.
    while (this.tailBytes > this.tailKeep * 2) {
      const kept = lastBytes(this.tail, this.tailKeep);
      if (this.tailKeep < this.limit && this.short(kept)) {
        this.tailKeep = Math.min(this.limit, this.tailKeep * 2);
        continue;
      }
      this.tail = kept;
      this.tailBytes = this.tailKeep;
    }
  }

  get truncated(): boolean {
    return this.bytes > this.cap;
  }

  /**
   * The kept text: redacted and stripped of controls first (see `Redactor.clean`), so a value
   * split by an invisible character or a terminal escape is found whole, then cut outside any
   * value, then redacted again.
   */
  text(): string {
    const nothingDropped = this.bytes === this.headBytes + this.tailBytes;
    if (nothingDropped) {
      // One buffer, so a character split between head and tail decodes whole.
      const whole = Buffer.concat([...this.head, ...this.tail]).toString("utf8");
      if (this.bytes <= this.cap) return this.redactor.clean(whole);
      return this.cutText(this.strip(whole), undefined);
    }
    const head = Buffer.concat(this.head).toString("utf8");
    const tail = Buffer.concat(this.tail).toString("utf8");
    return this.cutText(this.strip(head), this.strip(tail));
  }

  private strip(text: string): string {
    return sanitize(this.redactor.text(text));
  }

  /** Whether these bytes, redacted and stripped, are fewer than a cut needs. */
  private short(buffers: Buffer[]): boolean {
    return Buffer.byteLength(this.strip(Buffer.concat(buffers).toString("utf8"))) < this.need;
  }

  /**
   * Cuts by bytes, at a character boundary, outside any value. No tail: both ends of `head`, which
   * is the whole output. With a tail, bytes were dropped between them, so each cut also stays a
   * margin away from the dropped bytes.
   */
  private cutText(head: string, tail: string | undefined): string {
    const tailSource = tail ?? head;
    const inside = (text: string) =>
      tail === undefined
        ? this.half
        : Math.min(this.half, Math.max(0, Buffer.byteLength(text) - this.margin));
    const headRanges = this.redactor.cutRanges(head);
    const headCut = cutOutside(headRanges, prefixLength(head, inside(head)));
    const tailRanges = tail === undefined ? headRanges : this.redactor.cutRanges(tail);
    let tailCut = suffixStart(tailSource, inside(tailSource));
    for (const [start, end] of tailRanges) if (start < tailCut && tailCut < end) tailCut = start;
    if (tail === undefined) tailCut = Math.max(tailCut, headCut);

    const kept =
      Buffer.byteLength(head.slice(0, headCut)) + Buffer.byteLength(tailSource.slice(tailCut));
    const keptHead = applyRanges(head.slice(0, headCut), clip(headRanges, 0, headCut));
    const keptTail = applyRanges(
      tailSource.slice(tailCut),
      clip(tailRanges, tailCut, tailSource.length),
    );
    // Counts what isn't shown: the bytes between the cuts, and any stripped characters.
    const dropped = Math.max(0, this.bytes - kept);
    return `${keptHead}\n[... ${dropped} bytes dropped ...]\n${keptTail}`;
  }
}

/** The last `bytes` bytes of these buffers. */
function lastBytes(buffers: Buffer[], bytes: number): Buffer[] {
  const out: Buffer[] = [];
  let left = bytes;
  for (let i = buffers.length - 1; i >= 0 && left > 0; i--) {
    const buffer = buffers[i]!;
    const part = buffer.length <= left ? buffer : buffer.subarray(buffer.length - left);
    out.unshift(part);
    left -= part.length;
  }
  return out;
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

/** The ranges inside [from, to), shifted to start at `from`. */
function clip(ranges: readonly Range[], from: number, to: number): Range[] {
  return ranges
    .filter(([start, end]) => end > from && start < to)
    .map(([start, end]) => [Math.max(start, from) - from, Math.min(end, to) - from]);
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
  /** Stops the whole process group: SIGTERM, then SIGKILL after the grace period. */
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
  live.add(killGroup);

  return {
    pid: child.pid,
    exited,
    exitInfo: () => info,
    async stop(graceMs = KILL_GRACE_MS) {
      killGroup("SIGTERM");
      await withTimeout(exited, graceMs);
      // The group can outlive its leader (a server the start script forked), so it's always
      // killed, whether or not the leader went quietly.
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
