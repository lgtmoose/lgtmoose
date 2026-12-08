import { request } from "node:http";
import { request as httpsRequest } from "node:https";
import { connect } from "node:net";
import { delay, type RunningProcess } from "./process.js";

const POLL_MS = 250;
const PROBE_TIMEOUT_MS = 2000;

export type ReadyCheck = { url: string } | { port: number };

export type ReadyOutcome =
  | { ready: true; ms: number }
  | { ready: false; reason: "app_exited" | "app_not_ready" | "aborted"; message: string };

/**
 * Waits until the ready check passes, the app exits, or the time runs out. A URL check passes on
 * a 2xx or 3xx answer; a port check passes once the port accepts a connection.
 */
export async function waitForReady(options: {
  baseUrl: string;
  check: ReadyCheck;
  app: RunningProcess;
  timeoutMs: number;
  signal?: AbortSignal;
}): Promise<ReadyOutcome> {
  const started = Date.now();
  const deadline = started + options.timeoutMs;
  const base = new URL(options.baseUrl);
  const check = options.check;
  // Each probe gets at most PROBE_TIMEOUT_MS, never past the deadline, and ends at once on abort:
  // an app that answers a byte at a time can't hold the run.
  const probe = (): Promise<boolean> => {
    const limitMs = Math.max(1, Math.min(PROBE_TIMEOUT_MS, deadline - Date.now()));
    return "url" in check
      ? probeUrl(new URL(check.url, base), limitMs, options.signal)
      : probePort(base.hostname.replace(/^\[|\]$/g, ""), check.port, limitMs, options.signal);
  };
  for (;;) {
    if (options.signal?.aborted) {
      return {
        ready: false,
        reason: "aborted",
        message: "The run was stopped before the app was ready.",
      };
    }
    const exit = options.app.exitInfo();
    if (exit) {
      const how = exit.error ?? (exit.signal ? `signal ${exit.signal}` : `exit code ${exit.code}`);
      return {
        ready: false,
        reason: "app_exited",
        message: `The app exited before it was ready (${how}).`,
      };
    }
    if (await probe()) return { ready: true, ms: Date.now() - started };
    if (Date.now() >= deadline) {
      return {
        ready: false,
        reason: "app_not_ready",
        message: `The app wasn't ready within ${options.timeoutMs} ms.`,
      };
    }
    await delay(Math.min(POLL_MS, deadline - Date.now()), options.signal);
  }
}

/**
 * Settles a probe once: with its own answer, or with false when the time is up or the run is
 * aborted, after `end` has torn the probe down.
 */
function bounded(
  limitMs: number,
  signal: AbortSignal | undefined,
  start: (settle: (ok: boolean) => void) => () => void,
): Promise<boolean> {
  return new Promise((resolve) => {
    let done = false;
    let end = () => {};
    const settle = (ok: boolean) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      end();
      resolve(ok);
    };
    const onAbort = () => settle(false);
    const timer = setTimeout(() => settle(false), limitMs);
    signal?.addEventListener("abort", onAbort, { once: true });
    end = start(settle);
    if (signal?.aborted) settle(false);
  });
}

function probeUrl(url: URL, limitMs: number, signal?: AbortSignal): Promise<boolean> {
  return bounded(limitMs, signal, (settle) => {
    const send = url.protocol === "https:" ? httpsRequest : request;
    // The runner's own proxy settings never apply: the app is on loopback.
    const req = send(url, { method: "GET", agent: false }, (res) => {
      res.resume();
      const status = res.statusCode ?? 0;
      settle(status >= 200 && status < 400);
    });
    req.on("error", () => settle(false));
    req.end();
    return () => req.destroy();
  });
}

function probePort(
  host: string,
  port: number,
  limitMs: number,
  signal?: AbortSignal,
): Promise<boolean> {
  return bounded(limitMs, signal, (settle) => {
    const socket = connect({ host, port });
    socket.once("connect", () => settle(true));
    socket.once("error", () => settle(false));
    return () => socket.destroy();
  });
}
