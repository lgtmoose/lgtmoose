import type pg from "pg";
import { describe, expect, it } from "vitest";

import { createRunStore } from "./runs.js";

describe("createRunStore", () => {
  const ana = {
    personId: "p-ana",
    chat: { platform: "slack", workspaceId: "T1", userId: "U1" },
  } as const;

  it("names no run for an id that isn't a lower-case uuid, without asking the database", async () => {
    const store = createRunStore({} as pg.Pool, { allowedTools: [] });
    for (const id of ["", "run-1", "ABCDEF00-0000-4000-8000-000000000000", "' or 1=1 --"]) {
      expect(await store.get(id)).toBeUndefined();
    }
  });

  it("refuses an expiry that isn't a date", async () => {
    const store = createRunStore({} as pg.Pool, { allowedTools: [] });
    await expect(store.issue(ana, new Date(Number.NaN))).rejects.toThrow(RangeError);
  });
});
