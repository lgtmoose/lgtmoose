import { afterEach, describe, expect, it, vi } from "vitest";
import { readLearningsSyncEnv } from "./env.js";

const databasePool = vi.fn();
const readSecret = vi.fn();
const parseSecret = vi.fn();
vi.mock("./database.js", () => ({ databasePool, readSecret, parseSecret }));

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("learnings sync handler", () => {
  it("checks its environment before it reads a secret or connects", async () => {
    vi.stubEnv("DATABASE_SECRET_ARN", "arn:db");
    vi.stubEnv("DATABASE_NAME", "lgtmoose");
    vi.stubEnv("GITHUB_APP_SECRET_ARN", "arn:app");
    vi.stubEnv("ALLOWED_ORGS", " , ");
    const { handler } = await import("./learnings-sync-lambda.js");
    await expect(handler()).rejects.toThrow("Missing environment variables: ALLOWED_ORGS");
    expect(readSecret).not.toHaveBeenCalled();
    expect(databasePool).not.toHaveBeenCalled();
  });

  it("reads the allowed orgs", () => {
    const base = {
      DATABASE_SECRET_ARN: "arn:db",
      DATABASE_NAME: "lgtmoose",
      GITHUB_APP_SECRET_ARN: "arn:app",
      ALLOWED_ORGS: "acme, other",
    };
    expect(readLearningsSyncEnv(base)).toMatchObject({ allowedOrgs: ["acme", "other"] });
    const withoutOrgs = { ...base, ALLOWED_ORGS: undefined };
    expect(readLearningsSyncEnv({ ...withoutOrgs, MULTI_TENANT: "true" })).toMatchObject({
      allowedOrgs: [],
      multiTenant: true,
    });
    expect(readLearningsSyncEnv({ ...base, ALLOWED_ORGS: "", MULTI_TENANT: "true" })).toMatchObject(
      {
        allowedOrgs: [],
        multiTenant: true,
      },
    );
  });

  it("isolates per-tenant failures in syncLearningsMultiTenant so remaining active tenants still sync", async () => {
    const { syncLearningsMultiTenant } = await import("./learnings-sync-lambda.js");
    const TENANT_A = "11111111-1111-4111-8111-111111111111";
    const TENANT_B = "22222222-2222-4222-8222-222222222222";
    const logs: { message: string; fields?: Record<string, unknown> }[] = [];
    const seen: string[] = [];

    const total = await syncLearningsMultiTenant({
      installations: async () => [
        { id: 10, account: "tenant-a" },
        { id: 20, account: "tenant-b" },
        { id: 99, account: "unknown-org" },
      ],
      activeTenants: async () => [
        { tenantId: TENANT_A, githubInstallationId: 10, login: "tenant-a" },
        { tenantId: TENANT_B, githubInstallationId: 20, login: "tenant-b" },
      ],
      resolveTenant: async () => ({ allowed: false, reason: "unknown_installation" }),
      enabledRepos: async () => [],
      runTenant: async (tenant) => {
        seen.push(tenant.tenantId);
        if (tenant.tenantId === TENANT_A) throw new Error("tenant-a sync failure");
        return {
          reposChecked: 2,
          disabled: 0,
          skippedPermission: 0,
          unchanged: 1,
          pullsUpdated: 1,
          pullsClosed: 0,
          learningsRetired: 0,
          deferred: 0,
          expired: 0,
          suspended: 0,
          errors: 0,
        };
      },
      log: (message, fields) => {
        logs.push({ message, ...(fields === undefined ? {} : { fields }) });
      },
    });

    expect(seen).toEqual([TENANT_A, TENANT_B]);
    expect(total).toMatchObject({ reposChecked: 2, pullsUpdated: 1, errors: 1 });
    expect(logs).toContainEqual(
      expect.objectContaining({
        message: "learnings sync: tenant pass failed",
        fields: expect.objectContaining({ tenantId: TENANT_A, installationId: 10 }),
      }),
    );
    expect(logs).toContainEqual(
      expect.objectContaining({
        message: "tenant gate dropped delivery",
        fields: expect.objectContaining({
          Component: "learnings-sync",
          Reason: "unknown_installation",
          installationId: 99,
        }),
      }),
    );
  });
});
