import { spawn, type ChildProcess } from "node:child_process";
import type { Command } from "./input.js";
import { StringDecoder } from "node:string_decoder";
import { OutOfTime, cutBefore, cutOutside, markerRanges, type Redactor } from "./redact.js";
import { STEP, paced, type Check } from "./steps.js";
import { Parts } from "./text.js";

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
 * How many raw bytes each end of an `OutputBuffer` keeps: half the cap, the redactor's margin in
 * bytes (up to 4 MiB), and 1 MiB of slack. With the cap at most 1 MiB, an end never holds more
 * than 5.5 MiB, whatever the app writes.
 */
export function outputEndBytes(cap: number, redactor: Redactor): number {
  return Math.floor(cap / 2) + Math.min(marginBytes(redactor), MAX_MARGIN_BYTES) + SLACK_BYTES;
}

/** The redactor's margin in UTF-8 bytes: a UTF-16 code unit takes at most 3. */
const marginBytes = (redactor: Redactor) => 3 * redactor.maxMatchLength;

/** Thrown inside a read the run's abort stopped. */
class Stopped extends Error {}

/** Lets signals and other events in between steps of a long read. */
const yieldToEvents = () => new Promise<void>((resolve) => setImmediate(resolve));

/**
 * The app's stdout and stderr, capped: about the first and last halves of the cap are kept, with
 * a marker for what was left out between them. It is untrusted data, never read as a verdict.
 *
 * Each end keeps a fixed number of raw bytes (`outputEndBytes`), so memory is bounded and a write
 * only copies bytes. The work is done once, when the text is read: each end is decoded in a
 * window that grows (doubling) until its cleaned text, less the redactor's margin where the
 * window stopped or bytes were dropped, holds half the cap, or until it holds the whole end. The
 * window is made plain and searched whole (see `Redactor.prepare`), so a value cut off at its
 * edge, which no form matches any more, is never shown in part. Each end is then cut to half the cap, never
 * through a `[REDACTED]` marker. The text shown is at most the cap, plus the line that counts what
 * was left out.
 */
export class OutputBuffer {
  private head: Buffer[] = [];
  private headBytes = 0;
  private tail: Buffer[] = [];
  private tailBytes = 0;
  private readonly half: number;
  private readonly keep: number;
  /** Every byte the app wrote, kept or not. */
  bytes = 0;

  constructor(
    private readonly cap: number,
    private readonly redactor: Redactor,
  ) {
    this.half = Math.floor(cap / 2);
    this.keep = outputEndBytes(cap, redactor);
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

  /**
   * The kept text, cleaned (see `Redactor.clean`) and cut. The work is done in small steps, and
   * every 20 ms or so it yields to other events. It stops at an abort that arrives while it
   * reads (one that came before still lets it read), or once `until` (epoch ms) has passed; then
   * it shows none of the output, only a line that says why, since what it hadn't cleaned can't
   * be shown.
   *
   * With `onStep`, for tests: it's called after every step with the work that step did (see
   * `Steps`), and the read then yields after every step instead of every 20 ms, so how much work
   * one turn of the event loop holds can be seen without a clock.
   */
  async text(
    options: { until?: number; signal?: AbortSignal; onStep?: (work: number) => void } = {},
  ): Promise<string> {
    const until = options.until ?? Infinity;
    const { signal } = options;
    const abortedBefore = signal?.aborted === true;
    const check = async () => {
      await yieldToEvents();
      if (!abortedBefore && signal?.aborted) throw new Stopped();
      if (Date.now() > until) throw new OutOfTime();
    };
    try {
      const { onStep } = options;
      const step: Check = onStep
        ? (work) => {
            onStep(work);
            return check();
          }
        : paced(check);
      return await this.read(check, step);
    } catch (error) {
      if (error instanceof Stopped)
        return `[... ${this.bytes} bytes not read: the run was stopped ...]`;
      if (error instanceof OutOfTime) {
        return `[... ${this.bytes} bytes not read: they couldn't be cleaned in time ...]`;
      }
      throw error;
    }
  }

  /**
   * `check` lets other events in and stops the read; `step`, the same paced (see `paced`), is
   * called inside the work, as often as it likes.
   */
  private async read(check: () => Promise<void>, step: Check): Promise<string> {
    const nothingDropped = this.bytes === this.headBytes + this.tailBytes;
    if (nothingDropped) {
      // One buffer, so a character split between head and tail decodes whole.
      const whole = Buffer.concat([...this.head, ...this.tail]);
      if (this.bytes > this.cap) {
        const head = await this.window(whole, true, true, check, step);
        const tail = await this.window(whole, false, true, check, step);
        if (head.read + tail.read < whole.length) return this.join(head.text, tail.text);
      }
      // All of it is read as one (it's under the cap, or the windows meet): searched once, and
      // rendered once, or twice more for the two ends when it's over the cap once cleaned.
      await check();
      const text = await decode(whole, step);
      const part = await this.redactor.prepare(text, step);
      const all = await part.render(0, part.length, { most: this.cap + 1 });
      if (all.length <= this.cap) return this.cutWhole(all);
      const most = this.half + 1;
      return this.join(
        await part.render(0, part.length, { most }),
        await part.render(0, part.length, { most, fromEnd: true }),
      );
    }
    const head = await this.window(Buffer.concat(this.head), true, false, check, step);
    const tail = await this.window(Buffer.concat(this.tail), false, false, check, step);
    return this.join(head.text, tail.text);
  }

  /**
   * The start (or end) of `raw`, cleaned, less the margin where the window stopped: read until
   * that holds half the cap or the window holds all of `raw`. Only about half the cap is
   * rendered. Returns how many raw bytes were read. A window that stops short stops at a
   * character boundary, so it never decodes half a character. Unless `complete`, `raw` ends (or
   * starts) where bytes were dropped, so the margin is kept there too.
   *
   * The window is made plain before it's searched or cut, so a cut is made in plain text and
   * can't fall inside an escape. Where the window was cut at its end, an escape or control
   * string cut short there is taken out to the end; where it was cut at its start, what's left of
   * one is taken out too (see `SanitizeOptions.startEdge`).
   */
  private async window(
    raw: Buffer,
    atStart: boolean,
    complete: boolean,
    check: () => Promise<void>,
    step: Check,
  ): Promise<{ text: string; read: number }> {
    const margin = this.redactor.maxMatchLength;
    const most = this.half + 1;
    let size = Math.min(raw.length, Math.max(this.half + marginBytes(this.redactor), 4096));
    for (;;) {
      await check();
      let from = atStart ? 0 : raw.length - size;
      let to = atStart ? size : raw.length;
      // A UTF-8 continuation byte (10xxxxxx) is inside a character: move past it.
      if (atStart) while (to < raw.length && to > 0 && (raw[to]! & 0xc0) === 0x80) to--;
      else while (from > 0 && from < raw.length && (raw[from]! & 0xc0) === 0x80) from++;
      const read = await decode(raw.subarray(from, to), step);
      const cutAtStart = !atStart && (from > 0 || !complete);
      const part = await this.redactor.prepare(read, step, { startEdge: cutAtStart });
      const text = atStart
        ? await part.render(0, Math.max(0, part.length - margin), { most })
        : await part.render(Math.min(part.length, margin), part.length, { most, fromEnd: true });
      if (size >= raw.length || Buffer.byteLength(text) >= this.half) return { text, read: size };
      size = Math.min(raw.length, size * 2);
    }
  }

  /** Cleaned text of the whole output, cut to the cap if redaction made it longer. */
  private cutWhole(cleaned: string): string {
    const bytes = Buffer.byteLength(cleaned);
    if (bytes <= this.cap) return cleaned;
    const markers = markerRanges(cleaned);
    const headCut = cutBefore(markers, cleaned, prefixLength(cleaned, this.half));
    const tailCut = Math.max(headCut, cutOutside(markers, suffixStart(cleaned, this.half)));
    const head = cleaned.slice(0, headCut);
    const tail = cleaned.slice(tailCut);
    // What isn't shown, in bytes of the cleaned text.
    const left = bytes - Buffer.byteLength(head) - Buffer.byteLength(tail);
    return `${head}\n[... ${left} bytes dropped ...]\n${tail}`;
  }

  /**
   * Joins the two ends, each cut to half the cap, at a character boundary and never through a
   * marker: the head's cut moves back before one, the tail's forward past one. Bytes were dropped
   * or not read between them.
   */
  private join(head: string, tail: string): string {
    const headCut = cutBefore(markerRanges(head), head, prefixLength(head, this.half));
    const tailCut = cutOutside(markerRanges(tail), suffixStart(tail, this.half));
    const keptHead = head.slice(0, headCut);
    const keptTail = tail.slice(tailCut);
    // Raw bytes not shown: at least those between the ends, which the app wrote and the runner
    // never read.
    const left = Math.max(
      this.bytes - this.headBytes - this.tailBytes,
      this.bytes - Buffer.byteLength(keptHead) - Buffer.byteLength(keptTail),
      1,
    );
    return `${keptHead}\n[... ${left} bytes dropped ...]\n${keptTail}`;
  }
}

/** Bytes decoded in one step: as much work as a step of the redactor's. */
const DECODE_CHUNK = 2 * STEP;

/** `raw` decoded as UTF-8, as `toString` does, a chunk at a time, calling `step` after each. */
async function decode(raw: Buffer, step: Check): Promise<string> {
  const decoder = new StringDecoder("utf8");
  const parts = new Parts();
  for (let at = 0; at < raw.length; at += DECODE_CHUNK) {
    const chunk = raw.subarray(at, at + DECODE_CHUNK);
    parts.push(decoder.write(chunk));
    await step(chunk.length);
  }
  parts.push(decoder.end());
  return parts.join();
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
  options: {
    cwd: string;
    env: Record<string, string>;
    output: OutputBuffer;
    /** Who is told about the group; the runner's own reaper unless a test gives one. */
    reaper?: Reaper;
  },
): RunningProcess {
  const tell = () => options.reaper ?? reaper();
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
  // Every SIGKILL checks the group is still there: once it's gone, its id can be reused.
  const entry = {
    kill: (signal: NodeJS.Signals) => {
      if (groupAlive()) killGroup(signal);
    },
    forget: () => {
      if (child.pid !== undefined) tell().forget(child.pid);
    },
  };
  live.add(entry);
  if (child.pid !== undefined) {
    const pid = child.pid;
    tell().watch(pid);
    // The reaper forgets the group once its leader exits: from then on the group can empty and
    // its id be reused, and the reaper must never signal another group. What's left of the group
    // is still stopped in-process (`stop`, `killAllProcessGroups`).
    void exited.then(() => tell().forget(pid));
  }

  return {
    pid: child.pid,
    exited,
    exitInfo: () => info,
    async stop(graceMs = KILL_GRACE_MS) {
      // Only while the group is there: once it's gone, its id can be reused by another group.
      if (groupAlive()) killGroup("SIGTERM");
      const until = Date.now() + graceMs;
      await withTimeout(exited, graceMs);
      // The group can outlive its leader (a server the start script forked): wait for the rest of
      // it within the same grace period, then kill whatever is left.
      while (groupAlive() && Date.now() < until) await delay(Math.min(50, until - Date.now()));
      if (groupAlive()) killGroup("SIGKILL");
      live.delete(entry);
      entry.forget();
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
const live = new Set<{ kill: (signal: NodeJS.Signals) => void; forget: () => void }>();

/** Kills every process group the runner started that hasn't been stopped. */
export function killAllProcessGroups(): void {
  for (const { kill, forget } of live) {
    kill("SIGKILL");
    forget();
  }
  live.clear();
}

/**
 * The reaper: a small process of its own, in its own group, that the runner tells which process
 * groups are running over a pipe. When the pipe closes, because the runner exited in any way (out
 * of memory, SIGKILL, a crash, where no exit handler runs), it kills every group still running.
 */
export const REAPER_SOURCE = `
const groups = new Set();
let pending = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  pending += chunk;
  for (let end = pending.indexOf("\\n"); end !== -1; end = pending.indexOf("\\n")) {
    const line = pending.slice(0, end);
    pending = pending.slice(end + 1);
    const pid = Number(line.slice(1));
    if (line[0] === "+") groups.add(pid);
    else groups.delete(pid);
  }
});
const reap = () => {
  for (const pid of groups) {
    try { process.kill(-pid, 0); process.kill(-pid, "SIGKILL"); } catch {}
  }
  process.exit(0);
};
process.stdin.on("end", reap);
process.stdin.on("error", reap);
`;

export interface Reaper {
  watch(pid: number): void;
  forget(pid: number): void;
}

let started: Reaper | undefined;

/** Where the runner says the reaper couldn't start. */
const reaperLog = (line: string) => process.stderr.write(`verify-runner: ${line}\n`);

/**
 * Starts a reaper with `command` (Node) and returns how to tell it about groups. If it can't
 * start, `log` says so, once, and groups are still stopped in-process; only a fatal exit of the
 * runner can then leave them running.
 */
export function spawnReaper(command: string, log: (line: string) => void): Reaper {
  let send = (_line: string) => {};
  let failed = false;
  const fail = (error: unknown) => {
    if (failed) return;
    failed = true;
    send = () => {};
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    log(
      `the reaper couldn't start (${typeof code === "string" ? code : "unknown error"}): if the runner dies without its exit handlers, the app can keep running`,
    );
  };
  try {
    const child = spawn(command, ["-e", REAPER_SOURCE], {
      detached: true,
      env: {},
      stdio: ["pipe", "ignore", "ignore"],
    });
    child.on("error", fail);
    child.stdin?.on("error", () => undefined);
    // Neither the reaper nor its pipe keeps the runner alive.
    child.unref();
    (child.stdin as unknown as { unref?: () => void } | null)?.unref?.();
    send = (line) => {
      child.stdin?.write(line);
    };
  } catch (error) {
    fail(error);
  }
  return {
    watch: (pid) => send(`+${pid}\n`),
    forget: (pid) => send(`-${pid}\n`),
  };
}

/** The reaper, started on first use. */
function reaper(): Reaper {
  started ??= spawnReaper(process.execPath, reaperLog);
  return started;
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
