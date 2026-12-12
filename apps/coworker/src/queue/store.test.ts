import type pg from "pg";
import { describe, expect, it, vi } from "vitest";

import { createTurnQueue } from "./store.js";

/** A pool with one client whose lock query fails, and whose rollback fails when `rollbackFails`. */
function fakePool(
  rollbackFails: boolean,
  lockError = "canceling statement due to statement timeout",
) {
  const release = vi.fn();
  const query = vi.fn((sql: string) => {
    if (sql === "rollback") {
      return rollbackFails
        ? Promise.reject(new Error("Connection terminated"))
        : Promise.resolve({});
    }
    if (sql.includes("pg_advisory_xact_lock")) return Promise.reject(new Error(lockError));
    return Promise.resolve({ rows: [] });
  });
  const pool = { connect: () => Promise.resolve({ query, release }) } as unknown as pg.Pool;
  return { pool, query, release };
}

const OPTIONS = {
  maxRunningPerWorkspace: 2,
  leaseSeconds: 60,
  maxAttempts: 3,
  retryAfterSeconds: 30,
};

describe("createTurnQueue's transactions (NIC-1651)", () => {
  it("destroys a client whose rollback failed, rather than returning it to the pool", async () => {
    const { pool, release } = fakePool(true);
    const queue = createTurnQueue(pool, OPTIONS);
    await expect(queue.schedule()).rejects.toThrow("statement timeout");
    expect(release).toHaveBeenCalledOnce();
    expect(release.mock.calls[0]?.[0]).toBeInstanceOf(Error);
  });

  it("returns a client to the pool when its rollback worked", async () => {
    const { pool, release } = fakePool(false);
    const queue = createTurnQueue(pool, OPTIONS);
    await expect(queue.schedule()).rejects.toThrow("statement timeout");
    expect(release).toHaveBeenCalledWith(undefined);
  });
});

describe("createTurnQueue after a client-side read timeout (NIC-1651)", () => {
  it("destroys the client without waiting on a rollback", async () => {
    const { pool, query, release } = fakePool(false, "Query read timeout");
    await expect(createTurnQueue(pool, OPTIONS).schedule()).rejects.toThrow("Query read timeout");
    expect(query).not.toHaveBeenCalledWith("rollback");
    expect(release.mock.calls[0]?.[0]).toBeInstanceOf(Error);
  });
});
