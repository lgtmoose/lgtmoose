import { describe, expect, it } from "vitest";

import { refusableGrants } from "./refused.js";
import type { Grant } from "./seal.js";

function lookupOf(held: Map<string, Grant>) {
  return { get: async (personId: string, source: string) => held.get(`${personId}/${source}`) };
}

describe("refusableGrants (NIC-1881)", () => {
  it("counts a grant as missing once its source refused its access token", async () => {
    const held = new Map([
      ["p-ana/crm", { accessToken: "at-1" }],
      ["p-ana/wiki", { accessToken: "at-1" }],
    ]);
    const grants = refusableGrants(lookupOf(held));
    grants.refused("p-ana", "crm", "at-1");
    await expect(grants.get("p-ana", "crm", "U-ana")).resolves.toBeUndefined();
    // Another source's grant is untouched, even with the same token.
    await expect(grants.get("p-ana", "wiki", "U-ana")).resolves.toEqual({ accessToken: "at-1" });
  });

  it("uses a new access token, and forgets the refusal", async () => {
    const held = new Map([["p-ana/crm", { accessToken: "at-1" }]]);
    const grants = refusableGrants(lookupOf(held));
    grants.refused("p-ana", "crm", "at-1");
    held.set("p-ana/crm", { accessToken: "at-2" });
    await expect(grants.get("p-ana", "crm", "U-ana")).resolves.toEqual({ accessToken: "at-2" });
    // The old token stored again, as by another worker's stale write, is used again too.
    held.set("p-ana/crm", { accessToken: "at-1" });
    await expect(grants.get("p-ana", "crm", "U-ana")).resolves.toEqual({ accessToken: "at-1" });
  });

  it("remembers at most `max` refusals, forgetting the oldest first", async () => {
    const held = new Map([
      ["p-ana/crm", { accessToken: "at-a" }],
      ["p-ben/crm", { accessToken: "at-b" }],
      ["p-cy/crm", { accessToken: "at-c" }],
    ]);
    const grants = refusableGrants(lookupOf(held), 2);
    grants.refused("p-ana", "crm", "at-a");
    grants.refused("p-ben", "crm", "at-b");
    grants.refused("p-cy", "crm", "at-c");
    await expect(grants.get("p-ana", "crm", "U-ana")).resolves.toEqual({ accessToken: "at-a" });
    await expect(grants.get("p-ben", "crm", "U-ben")).resolves.toBeUndefined();
    await expect(grants.get("p-cy", "crm", "U-cy")).resolves.toBeUndefined();
  });
});
