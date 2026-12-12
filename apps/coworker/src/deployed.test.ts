import type pg from "pg";
import { describe, expect, it } from "vitest";

import {
  DATABASE_CONNECT_TIMEOUT_MS,
  DATABASE_IDLE_IN_TRANSACTION_TIMEOUT_MS,
  DATABASE_QUERY_TIMEOUT_MS,
  openDatabase,
  secretReader,
  type DeployedDeps,
  type SecretsClient,
} from "./deployed.js";

const SECRET = JSON.stringify({ host: "db", port: 5432, username: "u", password: "p" });

/** The config `openDatabase` gives the pool. */
function poolConfig(limits?: { queryMs?: number; idleInTransactionMs?: number }): pg.PoolConfig {
  let seen: pg.PoolConfig | undefined;
  const deps = {
    env: {},
    readSecret: async () => undefined,
    makePool: (config: pg.PoolConfig) => {
      seen = config;
      return { on: () => undefined } as unknown as pg.Pool;
    },
  } as unknown as DeployedDeps;
  openDatabase(deps, SECRET, "coworker", limits);
  return seen!;
}

describe("openDatabase (NIC-1651)", () => {
  it("limits connecting and each statement, the client a second past the server", () => {
    expect(poolConfig()).toMatchObject({
      connectionTimeoutMillis: DATABASE_CONNECT_TIMEOUT_MS,
      statement_timeout: DATABASE_QUERY_TIMEOUT_MS,
      query_timeout: DATABASE_QUERY_TIMEOUT_MS + 1000,
      ssl: { rejectUnauthorized: true },
    });
  });

  it("takes a function's own statement limit", () => {
    expect(poolConfig({ queryMs: 60_000 })).toMatchObject({
      connectionTimeoutMillis: DATABASE_CONNECT_TIMEOUT_MS,
      statement_timeout: 60_000,
      query_timeout: 61_000,
    });
  });

  it("ends a connection left idle inside a transaction (NIC-1656)", () => {
    expect(poolConfig()).toMatchObject({
      idle_in_transaction_session_timeout: DATABASE_IDLE_IN_TRANSACTION_TIMEOUT_MS,
    });
    expect(poolConfig({ idleInTransactionMs: 300 })).toMatchObject({
      idle_in_transaction_session_timeout: 300,
    });
  });
});

describe("secretReader", () => {
  it("reads the secret's value by its ARN", async () => {
    const asked: unknown[] = [];
    const client: SecretsClient = {
      send: async (command) => {
        asked.push(command.input.SecretId);
        return { SecretString: "value" };
      },
    };
    expect(await secretReader(client)("arn:chat")).toBe("value");
    expect(asked).toEqual(["arn:chat"]);
  });

  it("gives up on a read that hangs once its time is up (NIC-1631)", async () => {
    const client: SecretsClient = {
      send: (_command, { abortSignal }) =>
        new Promise((_resolve, reject) => {
          abortSignal.addEventListener("abort", () => reject(new Error("Request aborted")));
        }),
    };
    await expect(secretReader(client, 20)("arn:chat")).rejects.toThrow("Request aborted");
  });
});
