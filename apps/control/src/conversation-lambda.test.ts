import { Readable } from "node:stream";
import { S3Client } from "@aws-sdk/client-s3";
import { DEFAULT_TENANT_ID, headKeys } from "@lgtmoose/pipeline";
import type * as Db from "@lgtmoose/db";
import { afterEach, describe, expect, it, vi } from "vitest";
import type * as Conversation from "./conversation.js";
import { handler, storedPlan } from "./conversation-lambda.js";

const fakes = vi.hoisted(() => ({ overrides: vi.fn(), handleConversation: vi.fn() }));
vi.mock("./database.js", () => ({
  databasePool: async () => ({ on: () => undefined }),
  readSecret: async () => "{}",
  parseSecret: () => ({ appId: 1, privateKey: "k" }),
}));
vi.mock("@lgtmoose/db", async (actual) => ({
  ...(await actual<typeof Db>()),
  readSettingOverrides: fakes.overrides,
}));
vi.mock("./conversation.js", async (actual) => ({
  ...(await actual<typeof Conversation>()),
  handleConversation: fakes.handleConversation,
}));

/** A head's stored plan, read through the real S3 client from canned HTTP answers. */

const TENANT = "11111111-1111-4111-8111-111111111111";
const KEY = headKeys("acme/shop", 7, "a".repeat(40)).verifyPlan;

const failure = (status: number, code: string) => ({
  status,
  body: `<?xml version="1.0"?><Error><Code>${code}</Code><Message>no</Message></Error>`,
});
const DENIED = failure(403, "AccessDenied");
const listing = (...keys: string[]) => ({
  status: 200,
  body: `<?xml version="1.0"?><ListBucketResult>${keys
    .map((key) => `<Contents><Key>${key}</Key></Contents>`)
    .join("")}</ListBucketResult>`,
});

/** Reads `KEY` with S3 giving `answers` in turn; `calls` are the prefixes listed, or "get". */
function read(answers: { status: number; body: string }[], tenantId = DEFAULT_TENANT_ID) {
  const calls: string[] = [];
  const s3 = new S3Client({
    region: "us-east-1",
    credentials: { accessKeyId: "test", secretAccessKey: "test" },
    maxAttempts: 1,
    requestHandler: {
      handle: async (request: { query?: Record<string, string> }) => {
        calls.push(request.query?.prefix ?? "get");
        const answer = answers.shift();
        if (answer === undefined) throw new Error("an extra call");
        const body = Readable.from([Buffer.from(answer.body)]);
        return { response: { statusCode: answer.status, headers: {}, body } };
      },
    },
  });
  return { calls, plan: storedPlan("bucket", tenantId, s3).storedPlan!(KEY) };
}

describe("storedPlan (NIC-2477)", () => {
  it("reads a plan, and takes NoSuchKey as none, with one call", async () => {
    const there = read([{ status: 200, body: "{}" }]);
    expect(await there.plan).toBe("{}");
    expect(there.calls).toEqual(["get"]);
    const missing = read([failure(404, "NoSuchKey")]);
    expect(await missing.plan).toBeUndefined();
    expect(missing.calls).toEqual(["get"]);
  });

  it.each([
    ["one tenant", DEFAULT_TENANT_ID, KEY],
    ["several", TENANT, `tenants/${TENANT}/${KEY}`],
  ])("takes a refused read as none when the key isn't listed, with %s", async (_, tenant, key) => {
    // AccessDenied by name, and a 403 with no body, which the client names "Unknown".
    for (const refused of [DENIED, { status: 403, body: "" }]) {
      const { calls, plan } = read([refused, listing()], tenant);
      expect(await plan).toBeUndefined();
      expect(calls).toEqual(["get", key]);
    }
    // A longer key isn't this one.
    expect(await read([DENIED, listing(`${key}.bak`)], tenant).plan).toBeUndefined();
  });

  it("throws the read's own error when the key is listed or the listing fails", async () => {
    await expect(read([DENIED, listing(KEY)]).plan).rejects.toMatchObject({ name: "AccessDenied" });
    await expect(read([DENIED, failure(500, "InternalError")]).plan).rejects.toMatchObject({
      name: "AccessDenied",
    });
  });

  it("throws any other error without listing", async () => {
    const { calls, plan } = read([failure(400, "KMS.DisabledException")]);
    await expect(plan).rejects.toMatchObject({ name: "KMS.DisabledException" });
    expect(calls).toEqual(["get"]);
  });
});

describe("handler", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("goes on without an invalid commandHint, and fails on an invalid shadow (NIC-2491)", async () => {
    for (const [name, value] of Object.entries({
      GITHUB_APP_SECRET_ARN: "arn:app",
      DATABASE_SECRET_ARN: "arn:secret",
      DATABASE_NAME: "lgtmoose",
      JOB_QUEUE_URL: "https://sqs/jobs",
      AWS_REGION: "us-east-1",
    })) {
      vi.stubEnv(name, value);
    }
    const lines: string[] = [];
    vi.spyOn(process.stdout, "write").mockImplementation((line) => {
      lines.push(String(line));
      return true;
    });
    fakes.handleConversation.mockResolvedValue({ action: "ignored" });
    const at = "2026-01-01T00:00:00Z";
    const job = {
      kind: "comment",
      deliveryId: "d1",
      installationId: 1,
      repo: "acme/shop",
      prNumber: 7,
      commentId: 9,
      actor: "dev",
      receivedAt: at,
      eventAt: at,
    };
    const event = { Records: [{ messageId: "m1", body: JSON.stringify(job) }] };

    fakes.overrides.mockResolvedValueOnce({ commandHint: "not-valid", maxExplanations: 4 });
    expect(await handler(event)).toEqual({ batchItemFailures: [] });
    expect(fakes.handleConversation.mock.calls[0]?.[0]).toMatchObject({
      commandHint: false,
      maxExplanations: 4,
    });
    expect(lines.filter((line) => line.includes('"sections":["commandHint"]'))).toHaveLength(1);
    expect(lines.join("")).not.toContain("not-valid");

    fakes.overrides.mockResolvedValueOnce({ commandHint: "not-valid", shadow: "not-valid" });
    await expect(handler(event)).rejects.toThrow("The runtime settings are invalid");
    expect(fakes.handleConversation).toHaveBeenCalledTimes(1);
  });
});
