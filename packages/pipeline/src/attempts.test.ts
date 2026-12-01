import { describe, expect, it } from "vitest";
import {
  attemptOutcome,
  paidByPerson,
  readAttempts,
  runKeys,
  type BatchAttempt,
} from "./workflow.js";

const RUN = "0f0e8c2a-4b1d-4c3e-9a7f-1234567890ab";
const AT = "2026-12-01T10:00:00.000Z";

const output = (error?: string) =>
  JSON.stringify({
    version: 1,
    index: 0,
    ...(error === undefined ? { findings: [] } : { error }),
    transcriptKeys: [],
  });

describe("batch attempts (NIC-1230)", () => {
  it("reads a plan limit, a rate limit and an auth refusal as falling back", () => {
    for (const kind of ["plan_limit", "rate_limit", "auth"]) {
      expect(attemptOutcome(output(`${kind}: no`), true)).toEqual({
        fallback: true,
        outcome: "fell_back",
        reason: kind,
      });
      // Nothing after the last: it failed there.
      expect(attemptOutcome(output(`${kind}: no`), false)).toMatchObject({
        fallback: false,
        outcome: "failed",
      });
    }
    expect(attemptOutcome(output(), true)).toEqual({
      fallback: false,
      outcome: "reviewed",
      reason: "reviewed",
    });
    expect(attemptOutcome(undefined, true)).toMatchObject({ fallback: true, reason: "no output" });
    expect(attemptOutcome(output("timeout: slow"), true)).toMatchObject({
      fallback: false,
      outcome: "failed",
    });
  });

  it("reads a batch's attempts in order, from the author's token on", async () => {
    const records = new Map<string, string>();
    const put = (attempt: BatchAttempt) =>
      records.set(runKeys(RUN).batchAttempt(3, attempt.position), JSON.stringify(attempt));
    const get = async (key: string) => records.get(key);
    expect(await readAttempts(get, RUN, 3)).toEqual([]);

    put({
      position: 0,
      credential: { kind: "person", userId: 42, versionId: "v1" },
      outcome: "fell_back",
      reason: "plan_limit",
      at: AT,
    });
    put({
      position: 1,
      credential: { kind: "provider", providerId: "bedrock" },
      outcome: "reviewed",
      reason: "reviewed",
      at: AT,
    });
    // A stray later record isn't read past a batch that stopped.
    put({
      position: 2,
      credential: { kind: "provider", providerId: "claude" },
      outcome: "reviewed",
      reason: "reviewed",
      at: AT,
    });
    expect((await readAttempts(get, RUN, 3)).map((a) => a.position)).toEqual([0, 1]);

    // Without the author's token, the providers alone.
    records.delete(runKeys(RUN).batchAttempt(3, 0));
    expect((await readAttempts(get, RUN, 3)).map((a) => a.position)).toEqual([1]);
    // Unreadable records are skipped, not trusted.
    records.set(runKeys(RUN).batchAttempt(3, 1), "{ not json");
    expect(await readAttempts(get, RUN, 3)).toEqual([]);
  });

  it("says a batch was paid by its author's plan when it ended on their token, reviewed or failed", () => {
    const person = (outcome: BatchAttempt["outcome"]): BatchAttempt => ({
      position: 0,
      credential: { kind: "person", userId: 42 },
      outcome,
      reason: outcome,
      at: AT,
    });
    const provider: BatchAttempt = {
      position: 1,
      credential: { kind: "provider", providerId: "bedrock" },
      outcome: "reviewed",
      reason: "reviewed",
      at: AT,
    };
    expect(paidByPerson([person("reviewed")])).toBe(true);
    // A timeout on the author's token, with nothing after, was still their plan's run.
    expect(paidByPerson([person("failed")])).toBe(true);
    expect(paidByPerson([person("fell_back"), provider])).toBe(false);
    expect(paidByPerson([provider])).toBe(false);
    expect(paidByPerson([])).toBe(false);
  });

  it("keeps records under the batch, by position", () => {
    expect(runKeys(RUN).batchAttempt(1, 0)).toBe(`runs/${RUN}/batches/1/attempts/0.json`);
    expect(() => runKeys(RUN).batchAttempt(1, -1)).toThrow();
    expect(() => runKeys(RUN).batchAttempt(1, 65)).toThrow();
  });
});
