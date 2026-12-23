import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";

import { GRANT_KEY_BYTES, openGrant, sealGrant, type Grant } from "./index.js";

const key = randomBytes(GRANT_KEY_BYTES);
const SERVER = "https://mcp.example.test/mcp";
const ana = "11111111-1111-4111-8111-111111111111";
const ben = "22222222-2222-4222-8222-222222222222";
const grant: Grant = {
  accessToken: "at-ana",
  refreshToken: "rt-ana",
  expiresAt: "2026-12-16T16:00:00.000Z",
  client: { id: "cid-1", server: "https://auth.example.test" },
};

describe("sealed grants", () => {
  it("open for their own person and source, with the same key", () => {
    const sealed = sealGrant(key, ana, "crm", SERVER, grant);
    expect(openGrant(key, ana, "crm", SERVER, sealed)).toEqual(grant);
  });

  it("don't show the token in the stored bytes", () => {
    expect(sealGrant(key, ana, "crm", SERVER, grant).toString("latin1")).not.toContain("at-ana");
  });

  it("don't open for another person or another source", () => {
    const sealed = sealGrant(key, ana, "crm", SERVER, grant);
    expect(openGrant(key, ben, "crm", SERVER, sealed)).toBeUndefined();
    expect(openGrant(key, ana, "billing", SERVER, sealed)).toBeUndefined();
    // A source pointed at another server doesn't get the old server's tokens.
    expect(openGrant(key, ana, "crm", "https://other.example.test/mcp", sealed)).toBeUndefined();
  });

  it("don't open with another key, or once a byte changes", () => {
    const sealed = sealGrant(key, ana, "crm", SERVER, grant);
    expect(openGrant(randomBytes(GRANT_KEY_BYTES), ana, "crm", SERVER, sealed)).toBeUndefined();
    const changed = Buffer.from(sealed);
    changed[changed.length - 1] = (changed[changed.length - 1] ?? 0) ^ 1;
    expect(openGrant(key, ana, "crm", SERVER, changed)).toBeUndefined();
  });

  it("don't open when cut short or of an unknown version", () => {
    const sealed = sealGrant(key, ana, "crm", SERVER, grant);
    expect(openGrant(key, ana, "crm", SERVER, sealed.subarray(0, 20))).toBeUndefined();
    const future = Buffer.from(sealed);
    future[0] = 2;
    expect(openGrant(key, ana, "crm", SERVER, future)).toBeUndefined();
  });

  it("keep only an access token and the optional fields", () => {
    const sealed = sealGrant(key, ana, "crm", SERVER, { accessToken: "at" });
    expect(openGrant(key, ana, "crm", SERVER, sealed)).toEqual({ accessToken: "at" });
  });

  it("refuse a key of the wrong length", () => {
    expect(() => sealGrant(randomBytes(16), ana, "crm", SERVER, grant)).toThrow(RangeError);
    expect(() => openGrant(randomBytes(16), ana, "crm", SERVER, Buffer.alloc(40))).toThrow(
      RangeError,
    );
  });
});
