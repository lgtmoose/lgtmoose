import { afterEach, describe, expect, it, vi } from "vitest";

const databasePool = vi.fn();
const readSecret = vi.fn();
const parseSecret = vi.fn();
vi.mock("./database.js", () => ({ databasePool, readSecret, parseSecret }));

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("reconciler handler", () => {
  it("checks its whole environment before it reads a secret or connects", async () => {
    vi.stubEnv("JOB_QUEUE_URL", "https://sqs/jobs.fifo");
    vi.stubEnv("DATABASE_SECRET_ARN", "arn:db");
    vi.stubEnv("DATABASE_NAME", "lgtmoose");
    vi.stubEnv("GITHUB_APP_SECRET_ARN", "");
    vi.stubEnv("ALLOWED_ORGS", "acme");
    const { handler } = await import("./reconcile-lambda.js");
    await expect(handler()).rejects.toThrow("Missing environment variables: GITHUB_APP_SECRET_ARN");
    expect(readSecret).not.toHaveBeenCalled();
    expect(databasePool).not.toHaveBeenCalled();
  });

  it("permits empty ALLOWED_ORGS when MULTI_TENANT is true", async () => {
    const { readReconcileEnv } = await import("./env.js");
    expect(
      readReconcileEnv({
        JOB_QUEUE_URL: "https://sqs/jobs.fifo",
        DATABASE_SECRET_ARN: "arn:db",
        DATABASE_NAME: "lgtmoose",
        GITHUB_APP_SECRET_ARN: "arn:app",
        ALLOWED_ORGS: "",
        MULTI_TENANT: "true",
      }),
    ).toMatchObject({ allowedOrgs: [], multiTenant: true });
  });

  it("lists and deletes bootstrap requests under tenants/<id>/ for non-default tenants", async () => {
    const TENANT_A = "11111111-1111-4111-8111-111111111111";
    const TENANT_B = "22222222-2222-4222-8222-222222222222";
    const commands: { name: string; input: Record<string, unknown> }[] = [];
    const s3 = {
      async send(cmd: { constructor: { name: string }; input: Record<string, unknown> }) {
        commands.push({ name: cmd.constructor.name, input: cmd.input });
        if (cmd.constructor.name === "ListObjectsV2Command") {
          return {
            Contents: [{ Key: `tenants/${TENANT_A}/requests/learnings-bootstrap/req-1.json` }],
          };
        }
        if (cmd.constructor.name === "GetObjectCommand") {
          return {
            Body: {
              transformToString: async () => JSON.stringify({ version: 1, repo: "acme/shop" }),
            },
          };
        }
        return {};
      },
    };
    const { takeBootstrapRequests } = await import("./reconcile-lambda.js");
    const items = await takeBootstrapRequests(s3, "bucket", () => undefined, TENANT_A);
    expect(items).toEqual([{ version: 1, repo: "acme/shop" }]);
    expect(commands[0]?.input.Prefix).toBe(`tenants/${TENANT_A}/requests/learnings-bootstrap/`);
    expect(commands[1]?.input.Key).toBe(
      `tenants/${TENANT_A}/requests/learnings-bootstrap/req-1.json`,
    );
    expect(commands[2]?.input.Key).toBe(
      `tenants/${TENANT_A}/requests/learnings-bootstrap/req-1.json`,
    );

    const poisonedS3 = {
      async send(cmd: { constructor: { name: string } }) {
        if (cmd.constructor.name === "ListObjectsV2Command") {
          return {
            Contents: [{ Key: `tenants/${TENANT_B}/requests/learnings-bootstrap/req-2.json` }],
          };
        }
        return {};
      },
    };
    await expect(
      takeBootstrapRequests(poisonedS3, "bucket", () => undefined, TENANT_A),
    ).rejects.toThrow(/another tenant/);
  });
});
