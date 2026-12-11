import type { Context, SQSEvent, SQSRecord } from "aws-lambda";
import { describe, expect, it, vi } from "vitest";
import type { TurnLeases } from "./turn/index.js";
import { createWorkerHandler, handler } from "./worker-lambda.js";

function record(messageId: string): SQSRecord {
  return { messageId, body: "{}" } as SQSRecord;
}

describe("coworker worker", () => {
  it("fails every job, so none is lost before turns exist", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const event = { Records: [record("a"), record("b")] } as SQSEvent;
    await expect(handler(event)).resolves.toEqual({
      batchItemFailures: [{ itemIdentifier: "a" }, { itemIdentifier: "b" }],
    });
    expect(warn).toHaveBeenCalledOnce();
    warn.mockRestore();
  });

  it("does nothing for an empty batch", async () => {
    await expect(handler({ Records: [] })).resolves.toEqual({ batchItemFailures: [] });
  });
});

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

  it("reports a message failed when there is too little time to drain", async () => {
    const run = createWorkerHandler(depsFor(async () => ({ started: [] })));
    const short = { getRemainingTimeInMillis: () => 500 } as Context;
    await expect(run({ Records: [record("a")] }, short)).resolves.toEqual({
      batchItemFailures: [{ itemIdentifier: "a" }],
    });
  });
});
