import { spawn } from "node:child_process";
import type { Command } from "./input.js";

/**
 * The only PATH the app gets unless its environment sets one. Nothing else from the runner's own
 * environment reaches the app.
 */
export const MINIMAL_PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";

/** The app's environment: exactly the given variables, plus PATH if they don't set one. */
export function appEnvironment(env: Record<string, string>): Record<string, string> {
  return { PATH: MINIMAL_PATH, ...env };
}

/**
 * The app's stdout and stderr, capped: the first and last halves of the cap are kept, with a
 * marker for what was dropped between them. It is untrusted data, never read as a verdict.
 */
export class OutputBuffer {
  private head: Buffer[] = [];
  private headBytes = 0;
  private tail: Buffer[] = [];
  private tailBytes = 0;
  /** Every byte the app wrote, kept or not. */
  bytes = 0;

  constructor(private readonly cap: number) {}

  write(chunk: Buffer): void {
    this.bytes += chunk.length;
    const half = Math.floor(this.cap / 2);
    if (this.headBytes < half) {
      const take = chunk.subarray(0, half - this.headBytes);
      this.head.push(take);
      this.headBytes += take.length;
      chunk = chunk.subarray(take.length);
    }
    if (chunk.length === 0) return;
    this.tail.push(chunk);
    this.tailBytes += chunk.length;
    while (this.tailBytes > this.cap - half) {
      const first = this.tail[0]!;
      const excess = this.tailBytes - (this.cap - half);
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
    return this.bytes > this.headBytes + this.tailBytes;
  }

  /** The kept text, without terminal escapes or control characters other than tab and newline. */
  text(): string {
    const head = Buffer.concat(this.head).toString("utf8");
    const tail = Buffer.concat(this.tail).toString("utf8");
    const dropped = this.bytes - this.headBytes - this.tailBytes;
    const joined =
      dropped > 0 ? `${head}\n[... ${dropped} bytes dropped ...]\n${tail}` : head + tail;
    return sanitize(joined);
  }
}

/** Strips terminal escapes and control characters other than tab and newline. */
export function sanitize(text: string): string {
  /* oxlint-disable no-control-regex */
  return text
    .replace(/\u001B\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\r\n?/g, "\n")
    .replace(/[\u0000-\u0008\u000B-\u001F\u007F]/g, "");
  /* oxlint-enable no-control-regex */
}

export interface ExitInfo {
  code: number | null;
  signal: NodeJS.Signals | null;
  /** Set when the command couldn't be started at all (for example, not found). */
  error?: string;
}

/** A command running in its own process group. */
export interface RunningProcess {
  readonly pid: number | undefined;
  /** Resolves when the command's own process exits. */
  readonly exited: Promise<ExitInfo>;
  /** The exit, once it has happened. */
  exitInfo(): ExitInfo | undefined;
  /** Stops the whole process group: SIGTERM, then SIGKILL after the grace period. */
  stop(graceMs?: number): Promise<void>;
}

/**
 * Starts a command in a new process group (`detached`), with exactly `env` as its environment, so
 * the runner can kill everything it started, grandchildren included. Output goes to `output`.
 */
export function startProcess(
  command: Command,
  options: { cwd: string; env: Record<string, string>; output: OutputBuffer },
): RunningProcess {
  const [file, args] =
    typeof command === "string" ? ["/bin/sh", ["-c", command]] : [command[0]!, command.slice(1)];
  const child = spawn(file, args, {
    cwd: options.cwd,
    env: options.env,
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.on("data", (chunk: Buffer) => options.output.write(chunk));
  child.stderr.on("data", (chunk: Buffer) => options.output.write(chunk));

  let info: ExitInfo | undefined;
  const exited = new Promise<ExitInfo>((resolve) => {
    child.once("error", (error) => {
      info ??= { code: null, signal: null, error: error.message };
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
    async stop(graceMs = 3000) {
      killGroup("SIGTERM");
      await withTimeout(exited, graceMs);
      // The group can outlive its leader (a server the start script forked), so it's always
      // killed, whether or not the leader went quietly.
      killGroup("SIGKILL");
      live.delete(killGroup);
    },
  };
}

/** Runs a command to completion, or stops it when the time runs out. */
export async function runToCompletion(
  command: Command,
  options: { cwd: string; env: Record<string, string>; output: OutputBuffer; timeoutMs: number },
): Promise<ExitInfo & { timedOut: boolean }> {
  const child = startProcess(command, options);
  const result = await withTimeout(child.exited, options.timeoutMs);
  await child.stop(1000);
  return result ? { ...result, timedOut: false } : { code: null, signal: null, timedOut: true };
}

// Every process group still running, so a runner that's exiting can kill them synchronously.
const live = new Set<(signal: NodeJS.Signals) => void>();

/** Kills every process group the runner started that hasn't been stopped. */
export function killAllProcessGroups(): void {
  for (const kill of live) kill("SIGKILL");
  live.clear();
}

export function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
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
