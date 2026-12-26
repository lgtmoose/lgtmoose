import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { S3Client } from "@aws-sdk/client-s3";
import type { STSClient } from "@aws-sdk/client-sts";
import { DEFAULT_TENANT_ID } from "@lgtmoose/pipeline";
import { describe, expect, it, vi } from "vitest";
import { assumeTenantRole, kmsPutEncryption, s3ArtifactStore } from "./s3-store.js";

const TENANT_A = "11111111-1111-4111-8111-111111111111";
const TENANT_B = "22222222-2222-4222-8222-222222222222";
const KMS_KEY_ID = "arn:aws:kms:us-east-1:123456789012:key/test-key";

function fakeS3(reply?: (command: { constructor: { name: string }; input: unknown }) => unknown) {
  const send = vi.fn(async (command: { constructor: { name: string }; input: unknown }) =>
    reply === undefined ? { ETag: '"etag-1"' } : reply(command),
  );
  return {
    send,
    client: { send } as unknown as Pick<S3Client, "send">,
  };
}

describe("s3ArtifactStore (NIC-1549)", () => {
  it("preserves root keys for default tenant and rejects traversal or tenants/ keys", async () => {
    const s3 = fakeS3();
    const store = s3ArtifactStore(s3.client, "artifact-bucket", { tenantId: DEFAULT_TENANT_ID });

    await store.putText("runs/r1/prepared.json", "{}");
    expect(s3.send.mock.calls[0]?.[0].input).toEqual({
      Bucket: "artifact-bucket",
      Key: "runs/r1/prepared.json",
      Body: "{}",
      ContentType: "application/json",
    });

    await expect(store.getText(`tenants/${TENANT_A}/runs/r1/prepared.json`)).rejects.toThrow(
      /default tenant/,
    );
    await expect(store.putText("../escape.json", "{}")).rejects.toThrow(/Invalid artifact key/);
    expect(s3.send).toHaveBeenCalledTimes(1);
  });

  it("namespaces all operations under tenants/<id>/ and rejects cross-tenant keys", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lgtmoose-s3-test-"));
    const archivePath = join(dir, "checkout.tar.gz");
    await writeFile(archivePath, "tar-bytes");
    try {
      const s3 = fakeS3((command) => {
        if (command.constructor.name === "GetObjectCommand") {
          return {
            ETag: '"etag-read"',
            LastModified: new Date("2026-12-26T10:00:00Z"),
            Body: { transformToString: async () => "ok" },
          };
        }
        return { ETag: '"etag-write"' };
      });
      const store = s3ArtifactStore(s3.client, "artifact-bucket", {
        tenantId: TENANT_A.toUpperCase(),
        kmsKeyId: KMS_KEY_ID,
      });

      const expectedContext = Buffer.from(JSON.stringify({ tenant_id: TENANT_A }), "utf8").toString(
        "base64",
      );
      const expectedKms = {
        ServerSideEncryption: "aws:kms",
        SSEKMSKeyId: KMS_KEY_ID,
        SSEKMSEncryptionContext: expectedContext,
      };

      await store.putText("runs/r1/prepared.json", "{}");
      await store.createText(`tenants/${TENANT_A}/runs/r1/claim.json`, '{"id":1}');
      await store.replaceText("runs/r1/claim.json", '{"id":2}', '"etag-1"');
      expect(await store.getTagged("runs/r1/claim.json")).toEqual({
        text: "ok",
        etag: '"etag-read"',
        modifiedAt: Date.parse("2026-12-26T10:00:00Z"),
      });
      await store.getText("runs/r1/output.json");
      await store.putFile("runs/r1/checkout.tar.gz", archivePath, "application/gzip");
      await store.deleteIfMatch("runs/r1/claim.json", '"etag-1"');
      await store.delete("runs/r1/claim.json");

      const inputs = s3.send.mock.calls.map((call) => call[0].input as Record<string, unknown>);
      expect(inputs.map((i) => i.Key)).toEqual([
        `tenants/${TENANT_A}/runs/r1/prepared.json`,
        `tenants/${TENANT_A}/runs/r1/claim.json`,
        `tenants/${TENANT_A}/runs/r1/claim.json`,
        `tenants/${TENANT_A}/runs/r1/claim.json`,
        `tenants/${TENANT_A}/runs/r1/output.json`,
        `tenants/${TENANT_A}/runs/r1/checkout.tar.gz`,
        `tenants/${TENANT_A}/runs/r1/claim.json`,
        `tenants/${TENANT_A}/runs/r1/claim.json`,
      ]);
      // Every PutObject attaches SSE-KMS and base64 {"tenant_id":"<id>"} encryption context.
      for (const putInput of [inputs[0], inputs[1], inputs[2], inputs[5]]) {
        expect(putInput).toMatchObject(expectedKms);
      }

      // Cross-tenant attempts across every method throw before issuing any S3 call.
      const before = s3.send.mock.calls.length;
      const crossKey = `tenants/${TENANT_B}/runs/r1/prepared.json`;
      await expect(store.getText(crossKey)).rejects.toThrow(/another tenant/);
      await expect(store.getTagged(crossKey)).rejects.toThrow(/another tenant/);
      await expect(store.putText(crossKey, "{}")).rejects.toThrow(/another tenant/);
      await expect(store.createText(crossKey, "{}")).rejects.toThrow(/another tenant/);
      await expect(store.replaceText(crossKey, "{}", '"e"')).rejects.toThrow(/another tenant/);
      await expect(store.deleteIfMatch(crossKey, '"e"')).rejects.toThrow(/another tenant/);
      await expect(store.delete(crossKey)).rejects.toThrow(/another tenant/);
      await expect(store.putFile(crossKey, archivePath, "application/gzip")).rejects.toThrow(
        /another tenant/,
      );
      expect(s3.send).toHaveBeenCalledTimes(before);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("kmsPutEncryption", () => {
  it("omits KMS headers when kmsKeyId is unset and encodes normalized tenant_id otherwise", () => {
    expect(kmsPutEncryption(TENANT_A, undefined)).toEqual({});
    expect(kmsPutEncryption(TENANT_A, "   ")).toEqual({});
    const fields = kmsPutEncryption(TENANT_A.toUpperCase(), KMS_KEY_ID);
    expect(fields.ServerSideEncryption).toBe("aws:kms");
    expect(fields.SSEKMSKeyId).toBe(KMS_KEY_ID);
    expect(
      JSON.parse(Buffer.from(fields.SSEKMSEncryptionContext ?? "", "base64").toString("utf8")),
    ).toEqual({ tenant_id: TENANT_A });
  });
});

describe("assumeTenantRole", () => {
  it("passes tenant_id STS session tag and rejects invalid or default tenant IDs", async () => {
    const expiration = new Date("2026-12-12T01:00:00Z");
    const send = vi.fn(async (_command: { input: unknown }) => ({
      Credentials: {
        AccessKeyId: "AKIA",
        SecretAccessKey: "SECRET",
        SessionToken: "TOKEN",
        Expiration: expiration,
      },
    }));
    const sts = { send } as unknown as Pick<STSClient, "send">;

    const creds = await assumeTenantRole(sts, {
      roleArn: "arn:aws:iam::123456789012:role/tenant-control",
      tenantId: TENANT_A.toUpperCase(),
      durationSeconds: 900,
    });
    expect(creds).toEqual({
      accessKeyId: "AKIA",
      secretAccessKey: "SECRET",
      sessionToken: "TOKEN",
      expiration,
    });
    expect(send.mock.calls[0]?.[0].input).toEqual({
      RoleArn: "arn:aws:iam::123456789012:role/tenant-control",
      RoleSessionName: `lgtmoose-tenant-${TENANT_A.slice(0, 8)}`,
      Tags: [{ Key: "tenant_id", Value: TENANT_A }],
      DurationSeconds: 900,
    });

    await expect(
      assumeTenantRole(sts, {
        roleArn: "arn:aws:iam::123456789012:role/tenant-control",
        tenantId: DEFAULT_TENANT_ID,
      }),
    ).rejects.toThrow(/DEFAULT_TENANT_ID/);
    await expect(
      assumeTenantRole(sts, {
        roleArn: "arn:aws:iam::123456789012:role/tenant-control",
        tenantId: "../evil",
      }),
    ).rejects.toThrow(/Invalid tenant ID/);
  });
});
