import type { Context, SQSRecord } from "aws-lambda";
import type pg from "pg";
import { describe, expect, it, vi } from "vitest";
import type { StartedTurn } from "./queue/index.js";
import type { TurnLeases } from "./turn/index.js";
import { readWorkerSettings, TURN_QUEUE_OPTIONS } from "./worker/index.js";
import {
  createDeployedHandler,
  createWorkerHandler,
  deployedWakeDeps,
  retryDueSeconds,
  type WorkerDeployedDeps,
} from "./worker-lambda.js";

function record(messageId: string, receives = 1): SQSRecord {
  return {
    messageId,
    receiptHandle: `handle-${messageId}`,
    attributes: { ApproximateReceiveCount: `${receives}` },
    body: "{}",
  } as SQSRecord;
}

describe("createWorkerHandler", () => {
  const context = { getRemainingTimeInMillis: () => 60_000 } as Context;

  function depsFor(schedule: TurnLeases["schedule"]) {
    const leases: TurnLeases = {
      schedule,
      heartbeat: async () => ({ kind: "continue" }),
      finish: async () => true,
      fail: async () => true,
    };
    return (given: Pick<Context, "getRemainingTimeInMillis">) => ({
      leases,
      run: async () => {
        throw new Error("no turns are queued in these tests");
      },
      drive: { heartbeatMs: 100, leaseMs: 1000 },
      remainingMs: () => given.getRemainingTimeInMillis(),
      minRemainingMs: 1000,
    });
  }

  it("deletes a message once its wake-up is done", async () => {
    const run = createWorkerHandler(depsFor(async () => ({ started: [] })));
    await expect(run({ Records: [record("a")] }, context)).resolves.toEqual({
      batchItemFailures: [],
    });
  });

  it("reports a message failed when its wake-up throws, so SQS delivers it again", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const run = createWorkerHandler(
      depsFor(async () => {
        throw new Error("database down");
      }),
    );
    await expect(run({ Records: [record("a")] }, context)).resolves.toEqual({
      batchItemFailures: [{ itemIdentifier: "a" }],
    });
    expect(error).toHaveBeenCalledOnce();
    error.mockRestore();
  });

  it.each([
    ["brings the message back soon after a first try that failed", 1, true, false, 1],
    ["and only reports it failed when that request fails", 1, true, true, 1],
    [
      "waits as usual after a later try, so the last one outlasts a short outage",
      2,
      true,
      false,
      0,
    ],
    ["waits as usual when the turn's lease was lost", 1, false, false, 0],
  ])("%s (NIC-2183)", async (_, receives, held, refused, asked) => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const started = [[{ id: "t1", attempt: 1, job: {} } as StartedTurn]];
    const base = depsFor(async () => ({ started: started.shift() ?? [] }));
    const comeBackSoon = vi.fn(async () => {
      if (refused) throw new Error("SQS is down");
    });
    // The run throws, so the queue is asked to retry the turn.
    const run = createWorkerHandler((given) => {
      const deps = base(given);
      return { ...deps, leases: { ...deps.leases, fail: async () => held } };
    }, comeBackSoon);
    await expect(run({ Records: [record("a", receives)] }, context)).resolves.toEqual({
      batchItemFailures: [{ itemIdentifier: "a" }],
    });
    expect(comeBackSoon.mock.calls).toEqual(Array.from({ length: asked }, () => ["handle-a"]));
    error.mockRestore();
  });

  it("waits past the longest backoff, so a message back soon finds its retry due (NIC-2183)", () => {
    // A turn waits 5 seconds after its first try and 10 after its second; the third is its last.
    expect(retryDueSeconds(TURN_QUEUE_OPTIONS)).toBe(11);
  });

  it("reports a message failed when there is too little time to drain", async () => {
    const run = createWorkerHandler(depsFor(async () => ({ started: [] })));
    const short = { getRemainingTimeInMillis: () => 500 } as Context;
    await expect(run({ Records: [record("a")] }, short)).resolves.toEqual({
      batchItemFailures: [{ itemIdentifier: "a" }],
    });
  });
});

describe("createDeployedHandler", () => {
  const context = { getRemainingTimeInMillis: () => 900_000 } as Context;
  const config = {
    enabled: true,
    model: {
      id: "test-model",
      pricing: { inputPerMTok: 4, outputPerMTok: 20, cacheWritePerMTok: 5, cacheReadPerMTok: 0.2 },
    },
  };
  const env = {
    COWORKER_DATABASE_SECRET_ARN: "arn:db",
    COWORKER_DATABASE_NAME: "coworker",
    COWORKER_CHAT_SECRET_ARN: "arn:chat",
    COWORKER_CONFIG: JSON.stringify(config),
    COWORKER_TURN_QUEUE_URL: "https://sqs.test/turns",
    AWS_REGION: "eu-west-1",
  };
  const secrets: Record<string, string> = {
    "arn:db": JSON.stringify({ host: "db", port: 5432, username: "u", password: "p" }),
    "arn:chat": JSON.stringify({
      slack: { botToken: "xoxb-secret-value", botUserId: "UBOT" },
      anthropicApiKey: "sk-secret-value",
    }),
  };

  /** A pool whose queries fail, so a wake-up that reaches the queue throws. */
  function deps(overrides: Partial<WorkerDeployedDeps> = {}) {
    const reads: string[] = [];
    const pools: pg.PoolConfig[] = [];
    const connects: pg.PoolConfig[] = [];
    const listeners: { event: string; listener: (error: Error) => void }[] = [];
    const wakes: string[] = [];
    const all: WorkerDeployedDeps = {
      env,
      sendWake: async (queueUrl) => {
        wakes.push(queueUrl);
      },
      showAgain: async () => undefined,
      readSecret: async (arn) => {
        reads.push(arn);
        return secrets[arn];
      },
      makePool: (poolConfig) => {
        pools.push(poolConfig);
        return {
          connect: async () => {
            connects.push(poolConfig);
            throw new Error("no database in this test");
          },
          on: (event: string, listener: (error: Error) => void) => {
            listeners.push({ event, listener });
          },
        } as unknown as pg.Pool;
      },
      ...overrides,
    };
    return { all, reads, pools, connects, listeners, wakes };
  }

  it("starts no turn without time for the longest turn and its finish", async () => {
    const { all, connects, wakes } = deps();
    const run = createDeployedHandler(all);
    // The default cap is 120 seconds, and the worker keeps 30 more to finish.
    const short = { getRemainingTimeInMillis: () => 149_000 } as Context;
    await expect(run({ Records: [record("a")] }, short)).resolves.toEqual({
      batchItemFailures: [{ itemIdentifier: "a" }],
    });
    expect(connects).toEqual([]);
    // It drained nothing, so it sends no fresh wake-up: its message comes back instead.
    expect(wakes).toEqual([]);
  });

  it("logs a dropped database connection instead of crashing", () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const { all, listeners } = deps();
    void createDeployedHandler(all)({ Records: [] }, context);
    return vi.waitFor(() => {
      const onError = listeners.find((l) => l.event === "error");
      expect(onError).toBeDefined();
      onError!.listener(new Error("Connection terminated unexpectedly"));
      expect(error).toHaveBeenCalledWith(
        "coworker: a database connection dropped",
        "Connection terminated unexpectedly",
      );
      error.mockRestore();
    });
  });

  it("loads its settings and pool once, then runs each message's wake-up", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const { all, reads, pools } = deps();
    const run = createDeployedHandler(all);
    // The wake-up reaches the queue, which fails here, so the message comes back.
    await expect(run({ Records: [record("a")] }, context)).resolves.toEqual({
      batchItemFailures: [{ itemIdentifier: "a" }],
    });
    await run({ Records: [record("b")] }, context);
    expect(reads.sort()).toEqual(["arn:chat", "arn:db"]);
    expect(pools).toEqual([
      expect.objectContaining({
        host: "db",
        database: "coworker",
        ssl: { rejectUnauthorized: true },
      }),
    ]);
    expect(error).toHaveBeenCalledWith("coworker: a wake-up failed", expect.any(Error));
    error.mockRestore();
  });

  it("fails every message when it can't load, never quoting a secret, and tries again next time", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const bad: Record<string, string> = {
      ...secrets,
      "arn:chat": JSON.stringify({ slack: { botToken: "xoxb-secret-value" } }),
    };
    const { all, reads } = deps({ readSecret: async (arn) => (reads.push(arn), bad[arn]) });
    const run = createDeployedHandler(all);
    await expect(run({ Records: [record("a"), record("b")] }, context)).resolves.toEqual({
      batchItemFailures: [{ itemIdentifier: "a" }, { itemIdentifier: "b" }],
    });
    expect(JSON.stringify(error.mock.calls)).toContain("slack.botUserId");
    expect(JSON.stringify(error.mock.calls)).not.toContain("secret-value");
    await run({ Records: [record("c")] }, context);
    expect(reads).toHaveLength(4);
    error.mockRestore();
  });

  it("reads the grant key secret for custom sources, and fails to load without it (NIC-1871)", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const custom = {
      ...config,
      sources: [{ name: "acme", url: "https://mcp.acme.example/mcp", auth: "per-person" }],
    };
    const withKey = deps({
      env: {
        ...env,
        COWORKER_CONFIG: JSON.stringify(custom),
        COWORKER_GRANT_KEY_SECRET_ARN: "arn:grant",
      },
      readSecret: async (arn) => (arn === "arn:grant" ? "g".repeat(64) : secrets[arn]),
    });
    await createDeployedHandler(withKey.all)({ Records: [record("a")] }, context);
    expect(withKey.pools).toHaveLength(1);
    expect(JSON.stringify(error.mock.calls)).not.toContain("couldn't load its settings");

    const withoutKey = deps({ env: { ...env, COWORKER_CONFIG: JSON.stringify(custom) } });
    await expect(
      createDeployedHandler(withoutKey.all)({ Records: [record("b")] }, context),
    ).resolves.toEqual({ batchItemFailures: [{ itemIdentifier: "b" }] });
    expect(withoutKey.pools).toEqual([]);
    expect(JSON.stringify(error.mock.calls)).toContain("no grant key secret");
    expect(JSON.stringify(error.mock.calls)).not.toContain("g".repeat(64));
    error.mockRestore();
  });

  it("fails every message when its environment is missing", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const { all } = deps({ env: {} });
    await expect(createDeployedHandler(all)({ Records: [record("a")] }, context)).resolves.toEqual({
      batchItemFailures: [{ itemIdentifier: "a" }],
    });
    error.mockRestore();
  });

  it("sends its fresh wake-up to the turn queue's URL (NIC-1676)", async () => {
    const wakes: string[] = [];
    const wake = deployedWakeDeps(
      {
        pool: { on: () => {} } as unknown as pg.Pool,
        settings: readWorkerSettings(JSON.stringify(config), secrets["arn:chat"]!, "eu-west-1"),
        functionName: "TurnWorker",
        queueUrl: "https://sqs.test/turns",
      },
      {
        sendWake: async (queueUrl) => {
          wakes.push(queueUrl);
        },
      },
      context,
    );
    expect(wake.minRemainingMs).toBe(165_000);
    expect(wake.remainingMs()).toBe(900_000);
    await wake.wakeAgain?.();
    expect(wakes).toEqual(["https://sqs.test/turns"]);
    // It counts the startable turns before it sends one (NIC-1680).
    expect(wake.startableWork).toBeTypeOf("function");
    // It runs the approved writes on each wake-up (NIC-1899).
    expect(wake.actions).toBeTypeOf("function");
  });

  it("needs the turn queue's URL, where it sends a fresh wake-up", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const { all, reads } = deps({ env: { ...env, COWORKER_TURN_QUEUE_URL: undefined } });
    await expect(createDeployedHandler(all)({ Records: [record("a")] }, context)).resolves.toEqual({
      batchItemFailures: [{ itemIdentifier: "a" }],
    });
    expect(JSON.stringify(error.mock.calls)).toContain("COWORKER_TURN_QUEUE_URL");
    expect(reads).toEqual([]);
    error.mockRestore();
  });
});
