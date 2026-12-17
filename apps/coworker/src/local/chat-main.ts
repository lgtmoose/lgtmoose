import { createServer, type Server } from "node:http";
import { pathToFileURL } from "node:url";
import pg from "pg";

import { createChatHandler, type ChatEndpointDeps } from "../chat-lambda.js";
import { createSlackCall, createSlackUpload } from "../chat/slack/index.js";
import { errorText, openDatabase, readRequiredSecret, type DeployedDeps } from "../deployed.js";
import { createExportHandler } from "../export-lambda.js";
import { chatListener, publicHost, REQUEST_TIMEOUT_MS } from "./http.js";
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
 * handler passes is ignored. An export or forget request runs here, through the export Lambda's
 * own handler, after the command is answered; one that fails is logged, and the admin can ask
 * again.
 */
export function localChatDeps(
  env: Readonly<Record<string, string | undefined>>,
  options: { readonly makePool?: (config: pg.PoolConfig) => pg.Pool } = {},
): ChatEndpointDeps {
  const base: DeployedDeps = {
    env,
    readSecret: fileSecretReader(env.COWORKER_SECRETS_DIR ?? DEFAULT_SECRETS_DIR),
    makePool: options.makePool ?? ((config) => new pg.Pool(config)),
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
  };
}

/** Starts the chat service: settings are read on the first request, as in a Lambda container. */
export function startChatService(env: Readonly<Record<string, string | undefined>>): Server {
  const host = publicHost(env.COWORKER_PUBLIC_HOST);
  const port = Number(env.COWORKER_PORT ?? DEFAULT_CHAT_PORT);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error("COWORKER_PORT must be a port number");
  }
  const listener = chatListener(createChatHandler(localChatDeps(env)), host);
  const server = createServer((request, response) => {
    void listener(request, response);
  });
  server.requestTimeout = REQUEST_TIMEOUT_MS;
  server.listen(port, () => {
    console.log("coworker: the chat service is listening", { port, host });
  });
  return server;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  startChatService(process.env);
}
