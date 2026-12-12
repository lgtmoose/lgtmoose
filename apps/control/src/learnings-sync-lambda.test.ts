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
});
