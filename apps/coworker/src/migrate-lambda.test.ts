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

function event(
  type: "Create" | "Update" | "Delete",
  props: Record<string, string> = {},
  oldProps: Record<string, string> = {},
): CloudFormationCustomResourceEvent {
  return {
    RequestType: type,
    ResourceProperties: { ServiceToken: "token", migrationsHash: "abc", ...props },
    // CloudFormation sends old properties only on an update.
    ...(type === "Update"
      ? { OldResourceProperties: { ServiceToken: "token", migrationsHash: "abc", ...oldProps } }
      : {}),
  } as unknown as CloudFormationCustomResourceEvent;
}

function deps(value: string | undefined = secret) {
  const migrate = vi.fn<MigrateDeps["migrate"]>(async () => undefined);
  const pause = vi.fn<MigrateDeps["pause"]>(async () => true);
  return {
    readSecret: async () => value,
    migrate,
    migrationsFolder: "/m",
    pause,
  } satisfies MigrateDeps;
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

  it("pauses a database restored from a snapshot once migrated, before functions move (NIC-1739)", async () => {
    const d = deps();
    const restored = {
      restoredFromSnapshot: "coworker-restore-2026-12-12-0930",
      databaseEndpoint: "new",
    };
    await run(event("Update", restored, { databaseEndpoint: "old" }), d);
    expect(d.pause).toHaveBeenCalledWith(
      expect.objectContaining({ host: "db.local", database: "coworker" }),
      "restore:coworker-restore-2026-12-12-0930",
    );
    expect(d.migrate.mock.invocationCallOrder[0]).toBeLessThan(
      d.pause.mock.invocationCallOrder[0]!,
    );
    const created = deps();
    await run(event("Create", restored), created);
    expect(created.pause).toHaveBeenCalledOnce();
  });

  it("logs a pause the restored database already held, and keeps it (NIC-1739)", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      const d = deps();
      d.pause.mockResolvedValueOnce(false);
      await run(event("Create", { restoredFromSnapshot: "s", databaseEndpoint: "new" }), d);
      expect(log).toHaveBeenCalledWith(
        "coworker: the database restored from a snapshot was already paused, by the snapshot or an earlier run; kept that pause (the admin page says whose)",
        { snapshot: "s" },
      );
    } finally {
      log.mockRestore();
    }
  });

  it.each([
    ["a deploy without a restore", { databaseEndpoint: "new" }, { databaseEndpoint: "old" }],
    [
      "the first deploy after this change on a database restored before it",
      { restoredFromSnapshot: "coworker-restore-2026-12-12-0930", databaseEndpoint: "same" },
      { databaseEndpoint: "same" },
    ],
    [
      "the rollback of a failed first restore",
      { databaseEndpoint: "old" },
      { restoredFromSnapshot: "coworker-restore-2026-12-12-0930", databaseEndpoint: "new" },
    ],
    [
      "a later deploy on the same restored database",
      { restoredFromSnapshot: "coworker-restore-2026-12-12-0930", databaseEndpoint: "same" },
      { restoredFromSnapshot: "coworker-restore-2026-12-12-0930", databaseEndpoint: "same" },
    ],
  ])("doesn't pause on %s (NIC-1739)", async (_name, props, oldProps) => {
    const d = deps();
    await run(event("Update", props, oldProps), d);
    expect(d.migrate).toHaveBeenCalledOnce();
    expect(d.pause).not.toHaveBeenCalled();
  });

  it("fails the deploy when the pause fails, so no function moves to an unpaused database (NIC-1739)", async () => {
    const d = deps();
    d.pause.mockRejectedValueOnce(new Error("no table"));
    const restored = { restoredFromSnapshot: "s", databaseEndpoint: "new" };
    await expect(run(event("Create", restored), d)).rejects.toThrow("no table");
  });

  it("fails the deploy when a migration fails", async () => {
    const d = deps();
    d.migrate.mockRejectedValueOnce(new Error("bad migration"));
    await expect(run(event("Update"), d)).rejects.toThrow("bad migration");
  });
});
