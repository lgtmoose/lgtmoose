import type { CloudFormationCustomResourceEvent } from "aws-lambda";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createMigrateHandler, type MigrateDeps } from "./migrate-lambda.js";

const run = (e: CloudFormationCustomResourceEvent, d: MigrateDeps) => createMigrateHandler(d)(e);

const secret = JSON.stringify({
  host: "db.local",
  port: 5432,
  username: "coworker",
  password: "pw",
});

function event(type: "Create" | "Update" | "Delete"): CloudFormationCustomResourceEvent {
  return {
    RequestType: type,
    ResourceProperties: { ServiceToken: "token", migrationsHash: "abc" },
  } as unknown as CloudFormationCustomResourceEvent;
}

function deps(value: string | undefined = secret) {
  const migrate = vi.fn<MigrateDeps["migrate"]>(async () => undefined);
  return { readSecret: async () => value, migrate, migrationsFolder: "/m" } satisfies MigrateDeps;
}

describe("the coworker's migration handler", () => {
  beforeEach(() => {
    vi.stubEnv("COWORKER_DATABASE_SECRET_ARN", "arn:secret");
    vi.stubEnv("COWORKER_DATABASE_NAME", "coworker");
  });
  afterEach(() => vi.unstubAllEnvs());

  it.each(["Create", "Update"] as const)("migrates over TLS on %s", async (type) => {
    const d = deps();
    const result = await run(event(type), d);
    expect(d.migrate).toHaveBeenCalledWith(
      {
        host: "db.local",
        port: 5432,
        user: "coworker",
        password: "pw",
        database: "coworker",
        ssl: { rejectUnauthorized: true },
      },
      "/m",
    );
    expect(result).toEqual({
      PhysicalResourceId: "lgtmoose-coworker-migrations",
      Data: { MigrationsHash: "abc" },
    });
  });

  it("leaves the database alone on Delete", async () => {
    const d = deps();
    await run(event("Delete"), d);
    expect(d.migrate).not.toHaveBeenCalled();
  });

  it("fails without its settings or a secret value, so the deploy fails", async () => {
    await expect(run(event("Create"), deps(""))).rejects.toThrow("no value");
    vi.stubEnv("COWORKER_DATABASE_NAME", "");
    await expect(run(event("Create"), deps())).rejects.toThrow("must be set");
  });

  it("fails the deploy when a migration fails", async () => {
    const d = deps();
    d.migrate.mockRejectedValueOnce(new Error("bad migration"));
    await expect(run(event("Update"), d)).rejects.toThrow("bad migration");
  });
});
