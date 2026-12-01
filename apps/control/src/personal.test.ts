import { runKeys, type BatchAttempt } from "@lgtmoose/pipeline";
import { describe, expect, it } from "vitest";
import type { ControlDeps } from "./ports.js";
import { PERSON_COOLDOWN_MS, recordCredentialUse } from "./post.js";
import { personalCredentialFor } from "./prepare.js";

const RUN = "0f0e8c2a-4b1d-4c3e-9a7f-1234567890ab";

describe("recordCredentialUse (NIC-1230)", () => {
  it("records each batch's attempts with its role, and puts a person who hit a limit in a cooldown", async () => {
    const at = new Date().toISOString();
    const records = new Map<string, string>();
    const put = (index: number, attempt: BatchAttempt) =>
      records.set(runKeys(RUN).batchAttempt(index, attempt.position), JSON.stringify(attempt));
    put(0, {
      position: 0,
      credential: { kind: "person", userId: 42 },
      outcome: "fell_back",
      reason: "plan_limit",
      at,
    });
    put(0, {
      position: 1,
      credential: { kind: "provider", providerId: "bedrock" },
      outcome: "reviewed",
      reason: "reviewed",
      at,
    });
    put(3, {
      position: 0,
      credential: { kind: "person", userId: 42 },
      outcome: "reviewed",
      reason: "reviewed",
      at,
    });
    const recorded: unknown[] = [];
    const cooled: { key: string; until: Date; reason: string }[] = [];
    const logs: [string, Record<string, unknown>][] = [];
    const deps = {
      store: { getText: async (key: string) => records.get(key) },
      runs: {
        recordBatchCredentials: async (_runId: string, batches: unknown) => {
          recorded.push(batches);
        },
        personCooldowns: {
          cooledUntil: async () => new Map(),
          coolDown: async (key: string, until: Date, reason: string) => {
            cooled.push({ key, until, reason });
          },
        },
      },
      log: (message: string, fields: Record<string, unknown> = {}) => logs.push([message, fields]),
    } as unknown as ControlDeps;
    const manifest = {
      review: { jobs: [{ index: 0, prompt: "p" }, { index: 1 }] },
      judgements: [{ index: 3 }],
    };
    await recordCredentialUse(deps, RUN, manifest as never);
    expect(recorded).toEqual([
      [
        {
          index: 0,
          role: "reviewer",
          attempts: [
            expect.objectContaining({ position: 0 }),
            expect.objectContaining({ position: 1 }),
          ],
        },
        {
          index: 3,
          role: "replyJudge",
          attempts: [expect.objectContaining({ outcome: "reviewed" })],
        },
      ],
    ]);
    expect(cooled).toEqual([{ key: "person:42", until: expect.any(Date), reason: "plan_limit" }]);
    expect(cooled[0]!.until.getTime() - Date.parse(at)).toBe(PERSON_COOLDOWN_MS.plan_limit);
    // The run's record shows the batch reviewed on the person's token.
    expect(logs.find(([message]) => message === "batch credentials recorded")?.[1]).toMatchObject({
      reviewedOnPersonalToken: [42],
    });
  });
});

describe("personalCredentialFor (NIC-1230)", () => {
  const person = { authorId: 583231, authorType: "human" as const, fromFork: false };

  it("names a person's PR from the base repository, by numeric user ID", () => {
    expect(personalCredentialFor(person, true)).toEqual({ userId: 583231 });
  });

  it("names nobody when personal tokens are off", () => {
    expect(personalCredentialFor(person, false)).toBeUndefined();
  });

  it("names nobody for a bot, a fork, or anything GitHub didn't say", () => {
    for (const pr of [
      { ...person, authorType: "bot" as const },
      { ...person, fromFork: true },
      { authorId: 583231, authorType: "human" as const },
      { authorType: "human" as const, fromFork: false },
      { authorId: 583231, fromFork: false },
      { ...person, authorId: 0 },
      { ...person, authorId: 1.5 },
    ]) {
      expect(personalCredentialFor(pr, true)).toBeUndefined();
    }
  });
});
