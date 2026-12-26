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

  it("isolates per-tenant failures in reconcileMultiTenant so remaining active tenants still run", async () => {
    const { reconcileMultiTenant } = await import("./reconcile-lambda.js");
    const TENANT_A = "11111111-1111-4111-8111-111111111111";
    const TENANT_B = "22222222-2222-4222-8222-222222222222";
    const logs: { message: string; fields?: Record<string, unknown> }[] = [];
    const seen: { tenantId: string; stored?: boolean[]; turnedOff: string[] }[] = [];

    const total = await reconcileMultiTenant({
      installations: async () => [
        { id: 10, account: "tenant-a" },
        { id: 20, account: "tenant-b" },
        { id: 30, account: "suspended-org" },
      ],
      activeTenants: async () => [
        { tenantId: TENANT_A, githubInstallationId: 10, login: "tenant-a" },
        { tenantId: TENANT_B, githubInstallationId: 20, login: "tenant-b" },
      ],
      resolveTenant: async () => ({
        allowed: false,
        reason: "inactive_tenant",
        status: "suspended",
      }),
      repositories: async (tenantId) =>
        tenantId === TENANT_A
          ? []
          : [
              { repo: "Tenant-B/Allowed", githubRepoId: null, enabled: true },
              { repo: "Tenant-B/Off", githubRepoId: null, enabled: false },
            ],
      runTenant: async (tenant, { stored, turnedOff }) => {
        seen.push({
          tenantId: tenant.tenantId,
          ...(stored === undefined
            ? {}
            : {
                stored: ["tenant-b/allowed", "tenant-b/off", "tenant-b/new"].map((repo) =>
                  stored({ repo }),
                ),
              }),
          turnedOff: [...turnedOff],
        });
        if (tenant.tenantId === TENANT_A) throw new Error("tenant-a transient failure");
        return {
          openPullRequests: 3,
          missedHeads: 1,
          missedLabels: 0,
          missedComments: 0,
          checksRechecked: 0,
          pendingReplies: 0,
          credentialsAdded: 0,
          credentialsRepliesQueued: 0,
          fullReviewsQueued: 0,
          missedBases: 0,
          labelsResynced: 0,
          statesResynced: 0,
          unreviewed: 0,
          skippedStale: 0,
          learningsRetired: 0,
          feedbackCommentsRead: 0,
          categoriesFlagged: 0,
          bootstrapsStarted: 0,
          errors: 0,
        };
      },
      log: (message, fields) => {
        logs.push({ message, ...(fields === undefined ? {} : { fields }) });
      },
    });

    expect(seen).toEqual([
      { tenantId: TENANT_A, turnedOff: [] },
      {
        tenantId: TENANT_B,
        stored: [true, true, false],
        turnedOff: ["tenant-b/off"],
      },
    ]);
    expect(total).toMatchObject({ openPullRequests: 3, missedHeads: 1, errors: 1 });
    expect(logs).toContainEqual(
      expect.objectContaining({
        message: "reconcile: tenant pass failed",
        fields: expect.objectContaining({ tenantId: TENANT_A, installationId: 10 }),
      }),
    );
    expect(logs).toContainEqual(
      expect.objectContaining({
        message: "tenant gate dropped delivery",
        fields: expect.objectContaining({
          Component: "reconcile",
          Reason: "inactive_tenant",
          installationId: 30,
        }),
      }),
    );
  });
});
