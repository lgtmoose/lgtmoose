import { createServer, type Server, type ServerResponse } from "node:http";
import { pathToFileURL } from "node:url";
import pg from "pg";

import { createChatHandler, type ChatEndpointDeps } from "../chat-lambda.js";
import { createSlackCall, createSlackUpload } from "../chat/slack/index.js";
import { errorText, openDatabase, readRequiredSecret, type DeployedDeps } from "../deployed.js";
import { createExportHandler } from "../export-lambda.js";
import { chatListener, KEEP_ALIVE_TIMEOUT_MS, publicHost, REQUEST_TIMEOUT_MS } from "./http.js";
import { fileSecretReader } from "./secrets.js";
import { notifyWake } from "./wake.js";

/** Where Docker puts the service's secrets. */
export const DEFAULT_SECRETS_DIR = "/run/secrets";
/** The port the chat service listens on inside its container. */
export const DEFAULT_CHAT_PORT = 8080;

/**
 * The chat service's deps under Docker Compose (NIC-1922): the chat Lambda's, with secrets read
 * from files (`fileSecretReader`), each `*_SECRET_ARN` variable naming a file. A wake-up is a
 * Postgres notification the worker service listens for (`notifyWake`); the turn queue URL the
 * handler passes is ignored. An export or forget request starts here, through the export Lambda's
 * own handler, and runs on while the command is answered. Nothing retries it as the queue does on
 * AWS: one that fails is only logged, and the admin is not told.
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
      void exports({ Records: [{ body }] } as Parameters<typeof exports>[0]).catch(
        (error: unknown) => {
          console.error("coworker: an export request failed", errorText(error));
        },
      );
    },
    now: () => new Date(),
    async close() {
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
    stopping = true;
    // A request under way answers with `connection: close`, so its connection ends with it.
    for (const response of underWay) {
      if (!response.headersSent) response.setHeader("connection", "close");
    }
    server.close(() => void deps.close());
    // Within Docker's 10 s grace before it kills the process, whatever is left is cut.
    setTimeout(() => server.closeAllConnections(), STOP_GRACE_MS).unref();
  };
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  return { server, stop };
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  startChatService(process.env);
}
