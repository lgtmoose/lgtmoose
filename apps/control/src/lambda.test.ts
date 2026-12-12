import { S3Client } from "@aws-sdk/client-s3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { presignS3Url, presignerCredentials, resetPresignerCredentials } from "./lambda.js";

const ROLE = "arn:aws:iam::123456789012:role/presigner";
const TENANT_A = "11111111-1111-4111-8111-111111111111";
const TENANT_B = "22222222-2222-4222-8222-222222222222";
const KMS_KEY_ID = "arn:aws:kms:us-east-1:123456789012:key/artifact-key";

function credentials(expiresAtMs: number) {
  return {
    accessKeyId: "AKIA",
    secretAccessKey: "secret",
    sessionToken: "token",
    expiration: new Date(expiresAtMs),
  };
}

afterEach(() => resetPresignerCredentials());

describe("presignerCredentials", () => {
  it("assumes the role and reuses the session while it outlives a new URL", async () => {
    const assume = vi.fn(async () => credentials(3_600_000));
    await presignerCredentials(ROLE, 3600, 2700, assume, () => 0);
    await presignerCredentials(ROLE, 3600, 2700, assume, () => 600_000);
    expect(assume).toHaveBeenCalledTimes(1);
    expect(assume).toHaveBeenCalledWith({ roleArn: ROLE, sessionSeconds: 3600 });
  });

  it("assumes it again when too little of the session is left for a URL's TTL", async () => {
    const assume = vi.fn(async () => credentials(3_600_000));
    await presignerCredentials(ROLE, 3600, 2700, assume, () => 0);
    // 15 minutes left: a 45-minute URL signed now would stop working early.
    await presignerCredentials(ROLE, 3600, 2700, assume, () => 2_700_000);
    expect(assume).toHaveBeenCalledTimes(2);
  });

  it("refuses a TTL the session can't cover", async () => {
    const assume = vi.fn(async () => credentials(3_600_000));
    await expect(presignerCredentials(ROLE, 3600, 3600, assume, () => 0)).rejects.toThrow(
      "can't be signed",
    );
    expect(assume).not.toHaveBeenCalled();
  });

  it("isolates cached presigner sessions per tenant ID", async () => {
    const assume = vi.fn(async ({ tenantId }: { tenantId?: string }) => ({
      ...credentials(3_600_000),
      sessionToken: `token-${tenantId ?? "default"}`,
    }));

    const a1 = await presignerCredentials(
      ROLE,
      3600,
      2700,
      assume,
      () => 0,
      TENANT_A.toUpperCase(),
    );
    const a2 = await presignerCredentials(ROLE, 3600, 2700, assume, () => 600_000, TENANT_A);
    const b1 = await presignerCredentials(ROLE, 3600, 2700, assume, () => 600_000, TENANT_B);
    const d1 = await presignerCredentials(ROLE, 3600, 2700, assume, () => 600_000);

    expect(a1.sessionToken).toBe(`token-${TENANT_A}`);
    expect(a2.sessionToken).toBe(`token-${TENANT_A}`);
    expect(b1.sessionToken).toBe(`token-${TENANT_B}`);
    expect(d1.sessionToken).toBe("token-default");
    expect(assume).toHaveBeenCalledTimes(3);
    expect(assume).toHaveBeenNthCalledWith(1, {
      roleArn: ROLE,
      sessionSeconds: 3600,
      tenantId: TENANT_A,
    });
    expect(assume).toHaveBeenNthCalledWith(2, {
      roleArn: ROLE,
      sessionSeconds: 3600,
      tenantId: TENANT_B,
    });
    expect(assume).toHaveBeenNthCalledWith(3, { roleArn: ROLE, sessionSeconds: 3600 });
  });
});

describe("presignS3Url with tenant KMS encryption context", () => {
  it("hoists SSE-KMS and tenant_id encryption context into query params while keeping SignedHeaders=host", async () => {
    const client = new S3Client({
      region: "us-east-1",
      credentials: { accessKeyId: "AKIAIOSFODNN7EXAMPLE", secretAccessKey: "secret-key" },
    });
    try {
      const putUrl = new URL(
        await presignS3Url(client, {
          bucket: "artifacts",
          key: "runs/r1/batches/0/output.json",
          method: "PUT",
          expiresIn: 900,
          tenantId: TENANT_A,
          kmsKeyId: KMS_KEY_ID,
        }),
      );
      expect(putUrl.pathname).toBe(`/tenants/${TENANT_A}/runs/r1/batches/0/output.json`);
      expect(putUrl.searchParams.get("X-Amz-SignedHeaders")).toBe("host");
      expect(putUrl.searchParams.get("x-amz-server-side-encryption")).toBe("aws:kms");
      expect(putUrl.searchParams.get("x-amz-server-side-encryption-aws-kms-key-id")).toBe(
        KMS_KEY_ID,
      );
      const rawCtx = putUrl.searchParams.get("x-amz-server-side-encryption-context") ?? "";
      expect(JSON.parse(Buffer.from(rawCtx, "base64").toString("utf8"))).toEqual({
        tenant_id: TENANT_A,
      });

      expect(() =>
        presignS3Url(client, {
          bucket: "artifacts",
          key: `tenants/${TENANT_B}/runs/r1/batches/0/output.json`,
          method: "GET",
          expiresIn: 900,
          tenantId: TENANT_A,
          kmsKeyId: KMS_KEY_ID,
        }),
      ).toThrow(/another tenant/);
    } finally {
      client.destroy();
    }
  });
});
