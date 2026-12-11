import type { SQSEvent, SQSRecord } from "aws-lambda";
import { describe, expect, it, vi } from "vitest";
import { handler } from "./worker-lambda.js";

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
