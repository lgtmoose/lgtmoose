import { describe, expect, it } from "vitest";
import { copyHarnessError, HarnessError } from "./harness.js";

describe("copyHarnessError", () => {
  const fields = {
    transcriptKeys: ["transcripts/r/1.jsonl"],
    cause: new Error("why"),
    retryAfterSeconds: 30,
    resetsAt: "3pm (UTC)",
    authHandBackError: new Error("broker unavailable"),
    usage: { inputTokens: 1 },
  };
  const error = new HarnessError("rate_limit", "Slow down.", fields);
  const read = (from: HarnessError) => ({
    kind: from.kind,
    message: from.message,
    transcriptKeys: from.transcriptKeys,
    cause: from.cause,
    retryAfterSeconds: from.retryAfterSeconds,
    resetsAt: from.resetsAt,
    authHandBackError: from.authHandBackError,
    usage: from.usage,
  });

  it("keeps every field but the changed one", () => {
    const same = { kind: "rate_limit", message: "Slow down.", ...fields };
    expect(read(copyHarnessError(error, {}))).toEqual(same);
    const usage = { inputTokens: 5, outputTokens: 2 };
    expect(read(copyHarnessError(error, { usage }))).toEqual({ ...same, usage });
    const authHandBackError = new Error("again");
    expect(read(copyHarnessError(error, { authHandBackError }))).toEqual({
      ...same,
      authHandBackError,
    });
  });
});
