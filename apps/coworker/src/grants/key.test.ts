import { describe, expect, it } from "vitest";

import { grantKeyFrom, MIN_GRANT_SECRET_CHARS } from "./key.js";
import { GRANT_KEY_BYTES, openGrant, sealGrant } from "./seal.js";

const SECRET = "a".repeat(64);
const SERVER = "https://mcp.example.test/mcp";

describe("grantKeyFrom", () => {
  it("gives the same key for the same secret, and another for another", () => {
    expect(grantKeyFrom(SECRET)).toHaveLength(GRANT_KEY_BYTES);
    expect(grantKeyFrom(SECRET).equals(grantKeyFrom(SECRET))).toBe(true);
    expect(grantKeyFrom(SECRET).equals(grantKeyFrom("b".repeat(64)))).toBe(false);
  });

  it("makes grants sealed under another secret fail to open", () => {
    const person = "6f1f8f5e-3a52-4d0e-9b8e-6f0a8b7c1d2e";
    const sealed = sealGrant(grantKeyFrom(SECRET), person, "acme", SERVER, { accessToken: "t" });
    expect(openGrant(grantKeyFrom(SECRET), person, "acme", SERVER, sealed)).toEqual({
      accessToken: "t",
    });
    expect(openGrant(grantKeyFrom("b".repeat(64)), person, "acme", SERVER, sealed)).toBeUndefined();
  });

  it("refuses a secret too short to be the generated one, without quoting it", () => {
    const short = "s".repeat(MIN_GRANT_SECRET_CHARS - 1);
    expect(() => grantKeyFrom(short)).toThrow("too short");
    expect(() => grantKeyFrom(short)).not.toThrow(short);
  });
});
