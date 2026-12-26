import {
  DEFAULT_COOLDOWN_MS,
  MAX_PLAN_LIMIT_COOLDOWN_MS,
  PLAN_RESET_MARGIN_MS,
} from "@lgtmoose/config";
import { describe, expect, it } from "vitest";
import {
  MAX_ATTEMPT_POSITION,
  attemptOutcome,
  claudePlanLimitCooldownMs,
  outputAttempt,
  outputOnOwnKey,
  paidByPerson,
  parseAttempt,
  readAttempts,
  recordAttempt,
  replacedAttempts,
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

  it("says an output ran on the tenant's own key only when nothing else can have written it (NIC-2447)", () => {
    const at = (credential: object, outcome: BatchAttempt["outcome"], reason: string) =>
      ({ position: 1, credential, outcome, reason, at: AT }) as BatchAttempt;
    const own = { kind: "provider", providerId: "claude", isByo: true, billingSource: "byo" };
    const pool = { ...own, isByo: false, billingSource: "pool" };
    const shared = { kind: "provider", providerId: "bedrock" };
    const person = { kind: "person", userId: 42 };
    const limited = at(own, "fell_back", "plan_limit");
    const reviewed = (credential: object) => at(credential, "reviewed", "reviewed");
    expect(outputOnOwnKey([reviewed(own)])).toBe(true);
    // One that failed on it, with an output or without.
    expect(outputOnOwnKey([at(own, "failed", "shallow")])).toBe(true);
    expect(outputOnOwnKey([at(own, "failed", "no output")])).toBe(true);
    // Whatever came before the output, a shared provider's answer included.
    expect(outputOnOwnKey([at(shared, "fell_back", "shallow"), reviewed(own)])).toBe(true);
    expect(outputOnOwnKey([at(person, "fell_back", "plan_limit"), reviewed(own)])).toBe(true);

    expect(outputOnOwnKey([])).toBe(false);
    expect(outputOnOwnKey([reviewed(pool)])).toBe(false);
    expect(outputOnOwnKey([reviewed(shared)])).toBe(false);
    expect(outputOnOwnKey([reviewed({ ...shared, billingSource: "byo" })])).toBe(false);
    expect(outputOnOwnKey([reviewed(person)])).toBe(false);
    expect(outputOnOwnKey([limited, reviewed(shared)])).toBe(false);
    // The next provider may have run unrecorded, or failed outright after writing one.
    expect(outputOnOwnKey([limited])).toBe(false);
    expect(outputOnOwnKey([limited, at(shared, "failed", "attempt failed")])).toBe(false);
    // Neither left an output, so its estimate is either's.
    const none = [at(shared, "fell_back", "no output"), at(own, "failed", "no output")];
    expect(outputOnOwnKey(none)).toBe(false);
  });

  it("looks past the author's own attempts to what ran after them on the tenant's key (NIC-2605)", () => {
    const at = (credential: object, outcome: BatchAttempt["outcome"], reason: string) =>
      ({ position: 1, credential, outcome, reason, at: AT }) as BatchAttempt;
    const own = { kind: "provider", providerId: "claude", isByo: true };
    const shared = { kind: "provider", providerId: "bedrock" };
    const person = { kind: "person", userId: 42 };
    const died = (credential: object) => at(credential, "failed", "attempt failed");
    const limited = at(person, "fell_back", "plan_limit");
    const busy = at(person, "fell_back", "busy");
    // The author's output still stands, or they wrote none: the own key ran either way.
    expect(outputOnOwnKey([limited, died(own)])).toBe(true);
    expect(outputOnOwnKey([busy, died(own)])).toBe(true);
    expect(outputOnOwnKey([limited, busy, died(own)])).toBe(true);
    // A shared provider after the author's attempt, before or after the own key.
    for (const first of [limited, busy]) {
      expect(outputOnOwnKey([first, died(shared)])).toBe(false);
      expect(outputOnOwnKey([first, at(shared, "fell_back", "no output"), died(own)])).toBe(false);
      expect(outputOnOwnKey([first, at(own, "fell_back", "no output"), died(shared)])).toBe(false);
      // What ran after the own key may not be recorded.
      expect(outputOnOwnKey([first, at(own, "fell_back", "no output")])).toBe(false);
      expect(outputOnOwnKey([first])).toBe(false);
    }
    expect(outputOnOwnKey([died(person)])).toBe(false);
    expect(outputOnOwnKey([busy, died(person)])).toBe(false);
  });

  it("keeps records under the batch, by position", () => {
    expect(runKeys(RUN).batchAttempt(1, 0)).toBe(`runs/${RUN}/batches/1/attempts/0.json`);
    expect(() => runKeys(RUN).batchAttempt(1, -1)).toThrow();
    expect(() => runKeys(RUN).batchAttempt(1, 65)).toThrow();
  });
});

describe("attempt usage (NIC-1467)", () => {
  const usage = { inputTokens: 900, outputTokens: 80, costUsd: 0.004 };
  const withUsage = (error: string | undefined, reported = usage) =>
    JSON.stringify({ ...(JSON.parse(output(error)) as object), usage: reported });
  const attempt = (
    position: number,
    outcome: BatchAttempt["outcome"],
    reason: string,
    reported?: BatchAttempt["usage"],
  ): BatchAttempt => ({
    position,
    credential: { kind: "provider", providerId: `p${position}` },
    outcome,
    reason,
    ...(reported === undefined ? {} : { usage: reported }),
    at: AT,
  });

  it("gives the usage the judged output reported, for its record", () => {
    expect(attemptOutcome(withUsage("shallow: no read"), true)).toEqual({
      fallback: true,
      outcome: "fell_back",
      reason: "shallow",
      usage,
    });
    expect(attemptOutcome(withUsage("shallow: no read"), false)).toMatchObject({
      outcome: "failed",
      usage,
    });
    expect(attemptOutcome(withUsage(undefined), false)).toMatchObject({
      outcome: "reviewed",
      usage,
    });
  });

  it("records a limit's usage when the next provider takes over, and never falls back for having some (NIC-2596)", () => {
    const { outcome, reason, usage: reported } = attemptOutcome(withUsage("plan_limit: hit"), true);
    const limited = attempt(1, outcome, reason, reported);
    expect(limited).toMatchObject({ outcome: "fell_back", reason: "plan_limit", usage });
    // The next provider's output replaces its own, so its record is where it's counted.
    expect(replacedAttempts([limited, attempt(2, "reviewed", "reviewed")])).toEqual([limited]);

    for (const error of ["invalid_output: no JSON", "timeout: Timed out."]) {
      expect(attemptOutcome(withUsage(error), true)).toMatchObject({
        fallback: false,
        outcome: "failed",
        usage,
      });
    }
  });

  it("reads a record without usage, as written before it, and one with it", () => {
    const old = attempt(1, "fell_back", "shallow");
    expect(parseAttempt(JSON.stringify(old))).toEqual(old);
    const recorded = attempt(1, "fell_back", "shallow", usage);
    expect(parseAttempt(JSON.stringify(recorded))).toEqual(recorded);
    expect(parseAttempt(JSON.stringify({ ...recorded, usage: { tokens: 1 } }))).toBeUndefined();
  });

  it("names the shallow attempt a later review replaced, never the one whose output stands", () => {
    const shallow = attempt(1, "fell_back", "shallow", usage);
    const reviewed = attempt(2, "reviewed", "reviewed", { inputTokens: 5 });
    expect(outputAttempt([shallow, reviewed])).toBe(1);
    expect(replacedAttempts([shallow, reviewed])).toEqual([shallow]);
    // Shallow with no fallback left: its output stands, so its usage is read from there only.
    const last = attempt(1, "failed", "shallow", usage);
    expect(outputAttempt([last])).toBe(0);
    expect(replacedAttempts([last])).toEqual([]);
  });

  it("doesn't count an output twice when the attempt after it left none of its own", () => {
    const shallow = attempt(1, "fell_back", "shallow", usage);
    // A busy skip and a task that failed outright wrote no output: the shallow one still stands.
    const busy = attempt(2, "fell_back", "busy");
    const failed = attempt(3, "failed", "attempt failed");
    expect(outputAttempt([shallow, busy, failed])).toBe(0);
    expect(replacedAttempts([shallow, busy, failed])).toEqual([]);
    // Records from before NIC-1467 have no usage: nothing is replaced.
    expect(
      replacedAttempts([attempt(1, "fell_back", "shallow"), attempt(2, "reviewed", "reviewed")]),
    ).toEqual([]);
  });
});

describe("claudePlanLimitCooldownMs (NIC-1471)", () => {
  const limited = (detail: string) => output(`plan_limit: Claude Code stopped: ${detail}`);
  const at = (iso: string) => Date.parse(iso);

  it("lasts until a reset later today, plus the margin", () => {
    const now = at("2026-12-01T23:04:00.000Z");
    expect(
      claudePlanLimitCooldownMs(
        limited("You've hit your 5-hour limit · resets 11:50pm (UTC)"),
        now,
      ),
    ).toBe(46 * 60_000 + PLAN_RESET_MARGIN_MS);
  });

  it("rolls a reset whose time has passed today over to tomorrow", () => {
    const now = at("2026-12-01T23:04:00.000Z");
    expect(
      claudePlanLimitCooldownMs(limited("You've hit your 5-hour limit · resets 1:30am (UTC)"), now),
    ).toBe((2 * 60 + 26) * 60_000 + PLAN_RESET_MARGIN_MS);
    // In the zone the message names: 9am in New York is 14:00 UTC the next day.
    expect(
      claudePlanLimitCooldownMs(
        limited("You've hit your limit · resets 9am (America/New_York)"),
        now,
      ),
    ).toBe((14 * 60 + 56) * 60_000 + PLAN_RESET_MARGIN_MS);
  });

  it("reads a reset that passed during the batch as past, not tomorrow", () => {
    // Written at 23:49:50, released at 23:50:20: the default hour, never about a day.
    const now = at("2026-12-01T23:50:20.000Z");
    expect(
      claudePlanLimitCooldownMs(
        limited("You've hit your 5-hour limit · resets 11:50pm (UTC)"),
        now,
      ),
    ).toBe(DEFAULT_COOLDOWN_MS.plan_limit);
    // A reset a minute away is still read as today's.
    expect(
      claudePlanLimitCooldownMs(
        limited("You've hit your 5-hour limit · resets 11:51pm (UTC)"),
        now,
      ),
    ).toBe(40_000 + PLAN_RESET_MARGIN_MS);
    // And one just under 23 hours away, past the hour it reads back from, as tomorrow's.
    expect(
      claudePlanLimitCooldownMs(
        limited("You've hit your 5-hour limit · resets 10:50pm (UTC)"),
        now,
      ),
    ).toBe(23 * 60 * 60_000 - 20_000 + PLAN_RESET_MARGIN_MS);
  });

  it("uses the default hour without a reset it can read", () => {
    const now = at("2026-12-01T23:04:00.000Z");
    for (const text of [
      limited("Claude AI usage limit reached"),
      limited("Weekly limit reached ∙ resets Nov 18, 10am"),
      limited("You've hit your limit · resets 3pm (Not/AZone)"),
      output("rate_limit: resets 11:50pm (UTC)"),
      output(),
      "not json",
      undefined,
    ]) {
      expect(claudePlanLimitCooldownMs(text, now), text).toBe(DEFAULT_COOLDOWN_MS.plan_limit);
    }
  });

  it("lasts until a reset with a date, never past a week (NIC-2564)", () => {
    const now = at("2026-12-26T14:00:00.000Z");
    const lasts = (resets: string) =>
      claudePlanLimitCooldownMs(limited(`Weekly limit reached ∙ resets ${resets}`), now);
    const hours = (n: number) => n * 60 * 60_000 + PLAN_RESET_MARGIN_MS;
    expect(lasts("Dec 29, 9am (UTC)")).toBe(hours(67));
    expect(lasts("Jan 2 at 9am (UTC)")).toBe(hours(163));
    // More than a week ahead: a week.
    expect(lasts("Jan 20, 9am (UTC)")).toBe(MAX_PLAN_LIMIT_COOLDOWN_MS);
    // Passed during the batch, passed days ago, or no such day: the default hour.
    for (const text of ["Dec 26, 1:30pm (UTC)", "Dec 20, 9am (UTC)", "Feb 30, 9am (UTC)"]) {
      expect(lasts(text), text).toBe(DEFAULT_COOLDOWN_MS.plan_limit);
    }
  });

  it("caps a reset days away at a week", () => {
    const now = at("2026-12-01T23:04:00.000Z");
    expect(
      claudePlanLimitCooldownMs(limited("You've hit your limit · resets in 10 days"), now),
    ).toBe(MAX_PLAN_LIMIT_COOLDOWN_MS);
    expect(
      claudePlanLimitCooldownMs(limited("You've hit your limit · resets in 3h 20m"), now),
    ).toBe(200 * 60_000 + PLAN_RESET_MARGIN_MS);
  });
});
