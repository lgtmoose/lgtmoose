import { randomBytes } from "node:crypto";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { dropTestDatabase } from "../testing/database.js";
import { listenForWakes, notifyWake } from "./wake.js";
import { startWorkerService, type WorkerService } from "./worker-main.js";

/**
 * The Compose worker service on a real Postgres (NIC-1927): it applies the migrations at start,
 * listens on its own connection, and a notification from the chat service reaches it.
 */
const adminUrl = process.env.LGTMOOSE_TEST_DATABASE_URL;
if (adminUrl === undefined && process.env.CI === "true") {
  throw new Error("LGTMOOSE_TEST_DATABASE_URL must be set in CI");
}

describe.skipIf(adminUrl === undefined)("the Compose worker service on Postgres", () => {
  const database = `coworker_test_${randomBytes(4).toString("hex")}`;
  let url: URL;
  let service: WorkerService | undefined;
  let pool: pg.Pool;

  beforeAll(async () => {
    const admin = new pg.Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(`create database ${database}`);
    await admin.end();
    url = new URL(adminUrl ?? "");
    url.pathname = `/${database}`;
    pool = new pg.Pool({ connectionString: url.toString() });
  });

  afterAll(async () => {
    await service?.stop();
    await pool?.end();
    if (adminUrl !== undefined) await dropTestDatabase(adminUrl, database);
  });

  it("applies the migrations at start, and stops cleanly", async () => {
    // The secrets as Docker would mount them, one file each.
    const secrets = await mkdtemp(join(tmpdir(), "coworker-worker-secrets-"));
    await writeFile(
      join(secrets, "coworker-db"),
      JSON.stringify({
        host: url.hostname,
        port: Number(url.port || 5432),
        username: decodeURIComponent(url.username),
        password: decodeURIComponent(url.password),
      }),
    );
    await writeFile(
      join(secrets, "coworker-chat"),
      JSON.stringify({
        slack: { botToken: "xoxb-test", botUserId: "UBOT", signingSecret: "secret" },
        anthropicApiKey: "sk-test",
      }),
    );
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    service = await startWorkerService({
      COWORKER_SECRETS_DIR: secrets,
      COWORKER_DATABASE_SECRET_ARN: "coworker-db",
      COWORKER_DATABASE_NAME: database,
      COWORKER_DATABASE_TLS: "off",
      COWORKER_CHAT_SECRET_ARN: "coworker-chat",
      COWORKER_CONFIG: JSON.stringify({
        enabled: true,
        monthlyCapUsd: 50,
        model: {
          id: "test-model",
          pricing: {
            inputPerMTok: 4,
            outputPerMTok: 20,
            cacheWritePerMTok: 5,
            cacheReadPerMTok: 0,
          },
        },
      }),
    });
    const table = await pool.query<{ name: string | null }>(
      "select to_regclass('coworker_turn_jobs')::text as name",
    );
    expect(table.rows[0]?.name).toBe("coworker_turn_jobs");
    // The startup prune ran on the migrated database.
    await vi.waitFor(() => {
      expect(log).toHaveBeenCalledWith("coworker: pruned old records", expect.anything());
    });

    await service.stop();
    service = undefined;
    log.mockRestore();
  });

  it("hears a notification the chat service sends", async () => {
    const woken = vi.fn();
    const listening = listenForWakes(async () => {
      const client = new pg.Client({ connectionString: url.toString() });
      await client.connect();
      return client;
    }, woken);
    try {
      // The listener is up once its connection has run LISTEN; notify until it hears one.
      await vi.waitFor(async () => {
        await notifyWake(pool);
        expect(woken).toHaveBeenCalled();
      });
    } finally {
      await listening.stop();
    }
  });
});
