import { describe, expect, it } from "vitest";

import { normalEmail } from "./people.js";

describe("normalEmail", () => {
  it("trims and lowers an email", () => {
    expect(normalEmail("  Ana@Partake.Test ")).toBe("ana@partake.test");
  });

  it("refuses what isn't one address", () => {
    for (const bad of ["", "   ", "ana", "@partake.test", "ana@", "a@b@c", "ana smith@x.test"]) {
      expect(normalEmail(bad)).toBeUndefined();
    }
  });
});
