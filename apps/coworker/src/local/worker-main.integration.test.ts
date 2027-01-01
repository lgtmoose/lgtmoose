import { randomBytes } from "node:crypto";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { dropTestDatabase } from "../testing/database.js";
import { createPauseSwitch } from "../pause/index.js";
import { createRoutineStore } from "../routines/index.js";
import type * as Turn from "../turn/index.js";
import { wakeWorker } from "../turn/index.js";
import { listenForWakes, notifyWake } from "./wake.js";
import { ASK_AGAIN_MS, MINUTE_MS, REACHABLE_MS } from "./worker-loop.js";
import { startWorkerService, type WorkerService } from "./worker-main.js";

// The service's real wake-ups, counted.
vi.mock("../turn/index.js", async (importOriginal) => {
  const actual = await importOriginal<typeof Turn>();
  return { ...actual, wakeWorker: vi.fn(actual.wakeWorker) };
});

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

  it("applies the migrations at start, wakes once Slack answers, runs due routines, and stops cleanly", async () => {
    // The network isn't up yet, as after a power cut (NIC-2698).
    const request = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async () => Promise.reject(new TypeError("fetch failed")));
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
    const intervals = vi.spyOn(globalThis, "setInterval");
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

    const passes = () => intervals.mock.calls.find(([, ms]) => ms === MINUTE_MS)?.[0];
    passes()?.();
    await vi.waitFor(() => {
      expect(log).toHaveBeenCalledWith("coworker: Slack can't be reached; work waits");
    });
    await notifyWake(pool);
    await vi.waitFor(() => {
      expect(request.mock.calls.length).toBeGreaterThan(1);
    });
    expect(wakeWorker).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalledWith("coworker: ran the routine scheduler", expect.anything());

    // Any answer will do. It looks for turns queued while it was down, and at each notification.
    request.mockImplementation(async () => new Response("", { status: 500 }));
    await vi.waitFor(async () => {
      await notifyWake(pool);
      expect(vi.mocked(wakeWorker).mock.calls.length).toBeGreaterThan(1);
    });

    // The routine scheduler's pass, a minute in. The kill switch keeps the due run from Slack.
    await createPauseSwitch(pool).pause("U-admin");
    const routine = await createRoutineStore(pool).add({
      platform: "slack",
      workspaceId: "T1",
      channelId: "C1",
      createdBy: "U-admin",
      schedule: "daily at 08:00",
      timeZone: "UTC",
      prompt: "What changed?",
      nextRunAt: new Date("2020-01-01T08:00:00.000Z"),
    });
    expect(routine.ok).toBe(true);
    passes()?.();
    await vi.waitFor(() => {
      expect(log).toHaveBeenCalledWith(
        "coworker: ran the routine scheduler",
        expect.objectContaining({ skipped: 1 }),
      );
    });

    // A minute after Slack's last answer, a wake-up under way starts nothing more.
    const [deps] = vi.mocked(wakeWorker).mock.lastCall ?? [];
    expect(deps?.remainingMs()).toBeGreaterThan(0);
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + REACHABLE_MS);
    expect(deps?.remainingMs()).toBe(0);
    clock.mockRestore();
    // Nor does one claim approved writes while Slack can't be reached.
    request.mockImplementation(async () => Promise.reject(new TypeError("fetch failed")));
    const later = vi.spyOn(Date, "now").mockReturnValue(Date.now() + ASK_AGAIN_MS);
    const queries = vi.spyOn(pg.Pool.prototype, "query");
    await deps?.actions?.();
    expect(queries).not.toHaveBeenCalled();
    queries.mockRestore();
    later.mockRestore();

    await service.stop();
    service = undefined;
    intervals.mockRestore();
    request.mockRestore();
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
