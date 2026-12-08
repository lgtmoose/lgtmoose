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
  const probe =
    "url" in options.check
      ? probeUrl.bind(undefined, new URL(options.check.url, base))
      : probePort.bind(undefined, base.hostname.replace(/^\[|\]$/g, ""), options.check.port);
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

function probeUrl(url: URL): Promise<boolean> {
  return new Promise((resolve) => {
    const send = url.protocol === "https:" ? httpsRequest : request;
    // The runner's own proxy settings never apply: the app is on loopback.
    const req = send(url, { method: "GET", timeout: PROBE_TIMEOUT_MS, agent: false }, (res) => {
      res.resume();
      const status = res.statusCode ?? 0;
      resolve(status >= 200 && status < 400);
    });
    req.on("timeout", () => req.destroy());
    req.on("error", () => resolve(false));
    req.end();
  });
}

function probePort(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host, port, timeout: PROBE_TIMEOUT_MS });
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("timeout", () => {
      socket.destroy();
      resolve(false);
    });
    socket.once("error", () => resolve(false));
  });
}
