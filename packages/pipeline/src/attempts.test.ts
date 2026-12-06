import { describe, expect, it } from "vitest";
import {
  MAX_ATTEMPT_POSITION,
  attemptOutcome,
  paidByPerson,
  parseAttempt,
  readAttempts,
  recordAttempt,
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

describe("recordAttempt (NIC-1230)", () => {
  it("writes the broker's and the outcome check's attempts the same way, and reads them back", async () => {
    const records = new Map<string, string>();
    const put = async (key: string, body: string) => void records.set(key, body);
    const now = new Date(AT);
    const log = () => undefined;
    await recordAttempt(
      put,
      RUN,
      3,
      {
        position: 0,
        credential: { kind: "person", userId: 42 },
        outcome: "fell_back",
        reason: "plan_limit",
      },
      now,
      log,
    );
    await recordAttempt(
      put,
      RUN,
      3,
      {
        position: MAX_ATTEMPT_POSITION,
        credential: { kind: "provider", providerId: "bedrock" },
        outcome: "reviewed",
        reason: "reviewed",
      },
      now,
      log,
    );
    expect(parseAttempt(records.get(runKeys(RUN).batchAttempt(3, 0)))).toEqual({
      position: 0,
      credential: { kind: "person", userId: 42 },
      outcome: "fell_back",
      reason: "plan_limit",
      at: AT,
    });
    expect(records.has(runKeys(RUN).batchAttempt(3, MAX_ATTEMPT_POSITION))).toBe(true);
  });

  it("logs, never throws, a record it can't write or that's out of range", async () => {
    const logs: Record<string, unknown>[] = [];
    const log = (_event: string, fields: Record<string, unknown>) => void logs.push(fields);
    const attempt = {
      position: 1,
      credential: { kind: "provider" as const, providerId: "claude" },
      outcome: "fell_back" as const,
      reason: "rate_limit",
    };
    await expect(
      recordAttempt(
        async () => {
          throw Object.assign(new Error("denied"), { name: "AccessDenied" });
        },
        RUN,
        3,
        attempt,
        new Date(AT),
        log,
      ),
    ).resolves.toBeUndefined();
    expect(logs.at(-1)).toMatchObject({ providerId: "claude", error: "AccessDenied" });
    const written: string[] = [];
    await recordAttempt(
      async (key) => void written.push(key),
      RUN,
      3,
      { ...attempt, position: MAX_ATTEMPT_POSITION + 1 },
      new Date(AT),
      log,
    );
    expect(written).toEqual([]);
    expect(logs).toHaveLength(2);
  });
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

  it("reads the round that ended a batch after a wait for its author's credentials", async () => {
    // Round 1: A (position 0) hit a limit, B (1) fell back. Round 2, after the wait: A reviews,
    // and its record replaces round 1's. B's older record is past the attempt that stopped.
    const records = new Map<string, string>();
    const put = (attempt: BatchAttempt) =>
      records.set(runKeys(RUN).batchAttempt(3, attempt.position), JSON.stringify(attempt));
    const get = async (key: string) => records.get(key);
    const person = (providerId: string) => ({ kind: "person" as const, userId: 42, providerId });
    put({
      position: 1,
      credential: person("b"),
      outcome: "fell_back",
      reason: "no output",
      at: AT,
    });
    put({
      position: 0,
      credential: person("a"),
      outcome: "reviewed",
      reason: "reviewed",
      at: "2026-12-01T10:06:00.000Z",
    });
    const attempts = await readAttempts(get, RUN, 3, 2);
    expect(attempts.map((a) => a.position)).toEqual([0]);
    expect(paidByPerson(attempts)).toBe(true);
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
    // A trailing personal fell_back: a shared attempt may have run unrecorded, so it's the
    // deployment's. Kept off the shared providers (the access gate, `authorOnly`), nothing
    // shared ran after it, so it's the person's.
    expect(paidByPerson([person("fell_back")])).toBe(false);
    expect(paidByPerson([person("fell_back"), person("fell_back")])).toBe(false);
    expect(paidByPerson([person("fell_back")], true)).toBe(true);
    expect(paidByPerson([person("fell_back"), person("fell_back")], true)).toBe(true);
    expect(paidByPerson([person("fell_back"), provider], true)).toBe(false);
    expect(paidByPerson([provider], true)).toBe(false);
    // Author-only with no attempt (past the plan, nothing stored, every slot busy): the person's.
    expect(paidByPerson([], true)).toBe(true);
    expect(paidByPerson([provider])).toBe(false);
    expect(paidByPerson([])).toBe(false);
  });

  it("keeps records under the batch, by position", () => {
    expect(runKeys(RUN).batchAttempt(1, 0)).toBe(`runs/${RUN}/batches/1/attempts/0.json`);
    expect(() => runKeys(RUN).batchAttempt(1, -1)).toThrow();
    expect(() => runKeys(RUN).batchAttempt(1, 65)).toThrow();
  });
});
