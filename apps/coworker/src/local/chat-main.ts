import { createServer, type Server, type ServerResponse } from "node:http";
import pg from "pg";

import { createChatHandler, type ChatEndpointDeps } from "../chat-lambda.js";
import { createSlackCall, createSlackUpload } from "../chat/slack/index.js";
import { errorText, openDatabase, readRequiredSecret, type DeployedDeps } from "../deployed.js";
import { createExportHandler } from "../export-lambda.js";
import { chatListener, KEEP_ALIVE_TIMEOUT_MS, publicHost, REQUEST_TIMEOUT_MS } from "./http.js";
import { fileSecretReader } from "./secrets.js";
import { notifyWake } from "./wake.js";

/**
 * How long the chat service waits before each retry of an export run that throws (NIC-1926):
 * about 13 minutes in all, then it gives up and logs that it did.
 */
export const EXPORT_RETRY_MS: readonly number[] = [5_000, 30_000, 120_000, 600_000];

export interface Retrier {
  /** Runs `run` now, and again after each delay while it throws. */
  run: (run: (again: boolean) => Promise<unknown>) => void;
  /** Drops the retries still waiting, and starts no others. */
  close: () => void;
}

/** Retries a run that throws after each of `delays` (NIC-1926). Each failure is logged. */
export function createRetrier(label: string, delays: readonly number[]): Retrier {
  const waiting = new Set<NodeJS.Timeout>();
  let closed = false;
  const attempt = (run: (again: boolean) => Promise<unknown>, index: number) => {
    // Through a promise, so a run that throws before it awaits is caught here too.
    void Promise.resolve()
      .then(() => run(index > 0))
      .catch((error: unknown) => {
        const delay = delays[index];
        if (closed || delay === undefined) {
          console.error(`coworker: ${label} failed, and won't be tried again`, errorText(error));
          return;
        }
        console.error(`coworker: ${label} failed; trying again`, {
          inMs: delay,
          error: errorText(error),
        });
        const timer = setTimeout(() => {
          waiting.delete(timer);
          attempt(run, index + 1);
        }, delay);
        waiting.add(timer);
      });
  };
  return {
    run: (run) => {
      if (!closed) attempt(run, 0);
    },
    close: () => {
      closed = true;
      if (waiting.size > 0) {
        console.error(`coworker: dropped ${waiting.size} ${label} retries on stop`);
      }
      for (const timer of waiting) clearTimeout(timer);
      waiting.clear();
    },
  };
}

/** Where Docker puts the service's secrets. */
export const DEFAULT_SECRETS_DIR = "/run/secrets";
/** The port the chat service listens on inside its container. */
export const DEFAULT_CHAT_PORT = 8080;

/**
 * The chat service's deps under Docker Compose (NIC-1922): the chat Lambda's, with secrets read
 * from files (`fileSecretReader`), each `*_SECRET_ARN` variable naming a file. A wake-up is a
 * Postgres notification the worker service listens for (`notifyWake`); the turn queue URL the
 * handler passes is ignored. An export or forget request starts here, through the export Lambda's
 * own handler, and runs on while the command is answered. A run that throws (its settings or a
 * secret couldn't be read) is tried again after each of `EXPORT_RETRY_MS`, as the queue would retry
 * it on AWS (NIC-1926), and so is a forget that failed when its admin couldn't be told (NIC-2620);
 * the handler itself tells the admin when any other request fails. A retry still
 * waiting when the service stops is dropped, and logged. The admin isn't told of a retry, so a
 * command they run again meanwhile runs beside it.
 */
export function localChatDeps(
  env: Readonly<Record<string, string | undefined>>,
): ChatEndpointDeps & { close(): Promise<void> } {
  // Every pool made, so `close` can end them all on shutdown.
  const pools: pg.Pool[] = [];
  const base: DeployedDeps = {
    env,
    readSecret: fileSecretReader(env.COWORKER_SECRETS_DIR ?? DEFAULT_SECRETS_DIR),
    makePool: (config) => {
      const pool = new pg.Pool(config);
      // The export handler ends its own pool after each run: forget those, so the list stays short.
      const open = pools.filter((made) => !made.ended);
      pools.splice(0, pools.length, ...open, pool);
      return pool;
    },
  };
  // One small pool for wake-ups, opened on the first one.
  let wakePool: Promise<pg.Pool> | undefined;
  const openWakePool = async (): Promise<pg.Pool> => {
    const arn = env.COWORKER_DATABASE_SECRET_ARN;
    const database = env.COWORKER_DATABASE_NAME;
    if (!arn || !database) {
      throw new Error("COWORKER_DATABASE_SECRET_ARN and COWORKER_DATABASE_NAME must be set");
    }
    return openDatabase(base, await readRequiredSecret(base, arn, "database secret"), database);
  };
  const exports = createExportHandler({
    ...base,
    slackCall: (token) => createSlackCall({ token, timeoutMs: 10_000 }),
    upload: createSlackUpload(20_000),
  });
  const retries = createRetrier("an export request", EXPORT_RETRY_MS);
  return {
    ...base,
    sendWake: async () => {
      wakePool ??= openWakePool().catch((error: unknown) => {
        wakePool = undefined;
        throw error;
      });
      await notifyWake(await wakePool);
    },
    sendExport: async (_queueUrl, body) => {
      const SentTimestamp = String(Date.now());
      retries.run((again) => {
        // As SQS gives them.
        const attributes = { ApproximateReceiveCount: again ? "2" : "1", SentTimestamp };
        return exports({ Records: [{ body, attributes }] } as Parameters<typeof exports>[0]);
      });
    },
    now: () => new Date(),
    async close() {
      retries.close();
      await Promise.allSettled(pools.splice(0).map((pool) => pool.end()));
    },
  };
}

/** How long a stop waits for requests under way before cutting them, inside Docker's 10 s. */
export const STOP_GRACE_MS = 8_000;

/**
 * Starts the chat service: settings are read on the first request, as in a Lambda container. On
 * SIGTERM or SIGINT, as `docker compose stop` sends, it stops taking requests, lets those under
 * way finish for up to `STOP_GRACE_MS`, closes every connection, and closes its database pools.
 */
export function startChatService(env: Readonly<Record<string, string | undefined>>): {
  server: Server;
  stop: () => void;
} {
  const host = publicHost(env.COWORKER_PUBLIC_HOST);
  const port = Number(env.COWORKER_PORT ?? DEFAULT_CHAT_PORT);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error("COWORKER_PORT must be a port number");
  }
  const deps = localChatDeps(env);
  const listener = chatListener(createChatHandler(deps), host);
  let stopping = false;
  const underWay = new Set<ServerResponse>();
  const server = createServer((request, response) => {
    // Once stopping, a request on a kept connection is the last one on it.
    if (stopping) response.setHeader("connection", "close");
    underWay.add(response);
    response.on("close", () => underWay.delete(response));
    void listener(request, response);
  });
  server.requestTimeout = REQUEST_TIMEOUT_MS;
  server.keepAliveTimeout = KEEP_ALIVE_TIMEOUT_MS;
  server.listen(port, () => {
    console.log("coworker: the chat service is listening", { port, host });
  });
  const stop = () => {
    // A second call does nothing more: the server is already closing.
    if (stopping) return;
    stopping = true;
    // A request under way answers with `connection: close`, so its connection ends with it.
    for (const response of underWay) {
      if (!response.headersSent) response.setHeader("connection", "close");
    }
    server.close(() => void deps.close());
    // Within Docker's 10 s grace before it kills the process, whatever is left is cut.
    setTimeout(() => server.closeAllConnections(), STOP_GRACE_MS).unref();
  };
  return { server, stop };
}
