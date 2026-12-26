import { GetObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { STSClient } from "@aws-sdk/client-sts";
import { readAttempts, runKeys } from "@lgtmoose/pipeline";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { handler, resetPresignerCredentials } from "./lambda.js";
import { attemptSpend } from "./spend.js";

/**
 * Whose usage a failed attempt's own output counts as (NIC-2473): a batch's attempts all write one
 * object, so a task that wrote it and then failed leaves its cost there. Through the outcome
 * Lambda, over a bucket whose write times are whole seconds, as S3's are.
 */

const RUN = "0b6f6d8e-3c1a-4c3e-9a51-6f1f0e0c2a11";
const keys = runKeys(RUN);
const OUTPUT = keys.batchOutput(0);
const START = Date.parse("2026-12-26T10:00:00Z");

let objects: Map<string, { text: string; at?: number }>;
let denied: string | undefined;
/** Seconds since `START`. */
let clock: number;

beforeEach(() => {
  objects = new Map();
  denied = undefined;
  clock = 0;
  vi.stubEnv("ARTIFACT_BUCKET", "artifacts");
  vi.stubEnv("AWS_REGION", "us-east-1");
  vi.stubEnv("LGTMOOSE_PRESIGNER_ROLE_ARN", "arn:aws:iam::123456789012:role/presigner");
  vi.stubEnv("LGTMOOSE_URL_TTL_SECONDS", "60");
  vi.stubEnv("LGTMOOSE_PRESIGNER_SESSION_SECONDS", "3600");
  vi.spyOn(process.stdout, "write").mockReturnValue(true);
  vi.spyOn(STSClient.prototype, "send").mockImplementation((async () => ({
    Credentials: {
      AccessKeyId: "AKIA",
      SecretAccessKey: "secret",
      SessionToken: "token",
      Expiration: new Date(Date.now() + 3_600_000),
    },
  })) as never);
  vi.spyOn(S3Client.prototype, "send").mockImplementation((async (command: unknown) => {
    if (command instanceof PutObjectCommand) {
      write(String(command.input.Key), command.input.Body as string);
      return {};
    }
    if (!(command instanceof GetObjectCommand)) throw new Error("unexpected call");
    const key = String(command.input.Key);
    if (key === denied) throw Object.assign(new Error("denied"), { name: "AccessDenied" });
    const object = objects.get(key);
    if (object === undefined) throw Object.assign(new Error("none"), { name: "NoSuchKey" });
    return {
      ETag: "e",
      Body: { transformToString: async () => object.text },
      ...(object.at === undefined ? {} : { LastModified: new Date(object.at) }),
    };
  }) as never);
});

afterEach(() => {
  resetPresignerCredentials();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

const write = (key: string, text: string) =>
  objects.set(key, { text, at: START + Math.floor(clock) * 1000 });

/** A task writes the batch's output. No error is a review. */
const output = (costUsd: number, error?: string) =>
  write(
    OUTPUT,
    JSON.stringify({
      version: 1,
      index: 0,
      transcriptKeys: [],
      usage: { costUsd },
      ...(error === undefined ? { findings: [] } : { error }),
    }),
  );

const ended = (position: number, extra: { failed?: true; last?: true; isByo?: true } = {}) =>
  handler({
    action: "outcome",
    runId: RUN,
    index: 0,
    providerId: `p${position}`,
    position,
    ...extra,
  });

/** What the records say: the output's provider, and what was replaced on top of it. */
const counted = async (firstShared = 1) => {
  const attempts = await readAttempts(async (key) => objects.get(key)?.text, RUN, 0, firstShared);
  return { reasons: attempts.map(({ reason }) => reason), ...attemptSpend(attempts) };
};

const LIMIT = "rate_limit: 429";

describe("a failed attempt's own output (NIC-2473)", () => {
  it.each([
    ["a limit", LIMIT],
    ["a review", undefined],
  ])("counts as its own, and the one before as replaced: %s", async (_, error) => {
    output(2, LIMIT);
    clock = 5;
    await ended(1, { isByo: true });
    clock = 60;
    output(5, error);
    clock = 65;
    await expect(ended(2, { failed: true })).resolves.toEqual({ fallback: true });
    expect(await counted()).toEqual({
      reasons: ["rate_limit", "attempt failed"],
      providerId: "p2",
      replaced: [{ providerId: "p1", usage: { costUsd: 2 }, ownKey: true }],
    });
    // Another provider then reviews: both are replaced, each on its own key or not.
    clock = 120;
    output(1);
    await ended(3, { last: true, isByo: true });
    expect(await counted()).toEqual({
      reasons: ["rate_limit", "attempt failed", "reviewed"],
      providerId: "p3",
      ownKey: true,
      replaced: [
        { providerId: "p1", usage: { costUsd: 2 }, ownKey: true },
        { providerId: "p2", usage: { costUsd: 5 } },
      ],
    });
  });

  it("leaves the earlier one's when the failed task wrote none, or in the same second", async () => {
    const earlier = { reasons: ["rate_limit", "attempt failed"], providerId: "p1" };
    output(2, LIMIT);
    clock = 5;
    await ended(1);
    clock = 65;
    await ended(2, { failed: true });
    expect(await counted()).toEqual(earlier);
    // Nor does one after a failed attempt take that attempt's output.
    clock = 100;
    output(5, LIMIT);
    clock = 105;
    await ended(2, { failed: true });
    await ended(3, { failed: true, last: true });
    expect(await counted()).toMatchObject({ providerId: "p2" });

    objects.clear();
    clock = 5.1;
    output(2, LIMIT);
    clock = 5.4;
    await ended(1);
    clock = 5.9;
    output(5, LIMIT);
    await ended(2, { failed: true });
    expect(await counted()).toEqual(earlier);
  });

  it.each([
    ["the record before is missing", () => objects.delete(keys.batchAttempt(0, 1))],
    ["the record before is damaged", () => write(keys.batchAttempt(0, 1), "{")],
    ["the attempt before failed too", () => ended(1, { failed: true })],
    ["the record can't be read", () => (denied = keys.batchAttempt(0, 1))],
    ["the output can't be read", () => (denied = OUTPUT)],
    ["the output has no write time", () => delete objects.get(OUTPUT)?.at],
    ["the output is damaged", () => write(OUTPUT, "{")],
  ])("counts as before when it can't be told: %s", async (_, spoil) => {
    output(2, LIMIT);
    clock = 5;
    await ended(1);
    clock = 60;
    output(5, LIMIT);
    await spoil();
    clock = 65;
    await expect(ended(2, { failed: true })).resolves.toEqual({ fallback: true });
    const record = JSON.parse(objects.get(keys.batchAttempt(0, 2))?.text ?? "");
    expect(record).toMatchObject({ outcome: "fell_back", reason: "attempt failed" });
    expect(record).not.toHaveProperty("usage");
  });

  it("isn't the author's plan's when their attempt came right before", async () => {
    output(2, "plan_limit: done");
    clock = 5;
    write(
      keys.batchAttempt(0, 1),
      JSON.stringify({
        position: 1,
        credential: { kind: "person", userId: 42, providerId: "mine" },
        outcome: "fell_back",
        reason: "plan_limit",
        usage: { costUsd: 2 },
        at: new Date(START).toISOString(),
      }),
    );
    clock = 60;
    output(5, LIMIT);
    clock = 65;
    await ended(2, { failed: true, last: true });
    // Theirs is replaced, and left out: their plan paid for it.
    expect(await counted(2)).toEqual({
      reasons: ["plan_limit", "attempt failed"],
      providerId: "p2",
    });
  });
});
