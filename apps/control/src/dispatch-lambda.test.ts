import type * as Db from "@lgtmoose/db";
import { afterEach, describe, expect, it, vi } from "vitest";

const databasePool = vi.fn();
vi.mock("./database.js", () => ({ databasePool }));
const readSettingOverrides = vi.fn();
vi.mock("@lgtmoose/db", async (actual) => ({
  ...(await actual<typeof Db>()),
  readSettingOverrides,
}));
const dispatchBatch = vi.fn();
vi.mock("./dispatch.js", () => ({ dispatchBatch }));

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("dispatcher handler", () => {
  it("checks its whole environment before it connects to anything", async () => {
    vi.stubEnv("DATABASE_SECRET_ARN", "arn:secret");
    vi.stubEnv("DATABASE_NAME", "lgtmoose");
    vi.stubEnv("STATE_MACHINE_ARN", "");
    vi.stubEnv("DEAD_LETTER_QUEUE_URL", "https://sqs/dlq");
    const { handler } = await import("./dispatch-lambda.js");
    await expect(handler({ Records: [] })).rejects.toThrow(
      "Missing environment variables: STATE_MACHINE_ARN",
    );
    expect(databasePool).not.toHaveBeenCalled();
  });

  it("waits the overridden reviewDebounceSeconds, read as each invocation starts (NIC-1408)", async () => {
    vi.stubEnv("DATABASE_SECRET_ARN", "arn:secret");
    vi.stubEnv("DATABASE_NAME", "lgtmoose");
    vi.stubEnv("STATE_MACHINE_ARN", "arn:sfn");
    vi.stubEnv("DEAD_LETTER_QUEUE_URL", "https://sqs/dlq");
    vi.stubEnv("LGTMOOSE_REVIEW_DEBOUNCE_SECONDS", "60");
    databasePool.mockResolvedValue({ on: vi.fn() });
    dispatchBatch.mockResolvedValue({ batchItemFailures: [] });
    const { handler } = await import("./dispatch-lambda.js");

    readSettingOverrides.mockResolvedValueOnce({ reviewDebounceSeconds: 5 });
    await handler({ Records: [] });
    readSettingOverrides.mockResolvedValueOnce({});
    await handler({ Records: [] });

    expect(dispatchBatch.mock.calls.map(([deps]) => deps.pushDebounceSeconds)).toEqual([5, 60]);
  });

  it("dispatches with the default wait when the override is invalid (NIC-2491)", async () => {
    vi.stubEnv("DATABASE_SECRET_ARN", "arn:secret");
    vi.stubEnv("DATABASE_NAME", "lgtmoose");
    vi.stubEnv("STATE_MACHINE_ARN", "arn:sfn");
    vi.stubEnv("DEAD_LETTER_QUEUE_URL", "https://sqs/dlq");
    vi.stubEnv("LGTMOOSE_REVIEW_DEBOUNCE_SECONDS", "5");
    databasePool.mockResolvedValue({ on: vi.fn() });
    dispatchBatch.mockClear().mockResolvedValue({ batchItemFailures: [] });
    const { handler } = await import("./dispatch-lambda.js");
    const stdout = vi.spyOn(process.stdout, "write").mockReturnValue(true);

    readSettingOverrides.mockResolvedValueOnce({ reviewDebounceSeconds: "not-valid" });
    await handler({ Records: [] });
    const lines = stdout.mock.calls.map(([line]) => String(line));
    stdout.mockRestore();

    expect(dispatchBatch.mock.calls.map(([deps]) => deps.pushDebounceSeconds)).toEqual([60]);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('"sections":["reviewDebounceSeconds"]');
    expect(lines[0]).not.toContain("not-valid");
  });

  it("waits the deploy file's seconds in Cloud mode, whatever is stored (NIC-2493)", async () => {
    vi.stubEnv("DATABASE_SECRET_ARN", "arn:secret");
    vi.stubEnv("DATABASE_NAME", "lgtmoose");
    vi.stubEnv("STATE_MACHINE_ARN", "arn:sfn");
    vi.stubEnv("DEAD_LETTER_QUEUE_URL", "https://sqs/dlq");
    vi.stubEnv("MULTI_TENANT", "true");
    vi.stubEnv("LGTMOOSE_REVIEW_DEBOUNCE_SECONDS", "90");
    databasePool.mockResolvedValue({ on: vi.fn() });
    dispatchBatch.mockClear().mockResolvedValue({ batchItemFailures: [] });
    const { handler } = await import("./dispatch-lambda.js");
    const stdout = vi.spyOn(process.stdout, "write").mockReturnValue(true);

    for (const stored of [5, "not-valid"]) {
      readSettingOverrides.mockResolvedValueOnce({ reviewDebounceSeconds: stored });
      await handler({ Records: [] });
    }
    const lines = stdout.mock.calls.length;
    stdout.mockRestore();

    expect(dispatchBatch.mock.calls.map(([deps]) => deps.pushDebounceSeconds)).toEqual([90, 90]);
    expect(lines).toBe(0);
  });
});
