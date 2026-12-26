import { describe, expect, it } from "vitest";
import { z } from "zod";
import { bootstrapCandidateSchema } from "./bootstrap.js";

const candidate = {
  kind: "convention",
  text: "Every query filters by org.",
  sources: ["c1", "c2"],
};

describe("bootstrapCandidateSchema", () => {
  it("reads a category written another way as its id (NIC-2565)", () => {
    const read = (category?: string) =>
      bootstrapCandidateSchema.safeParse({ ...candidate, ...(category && { category }) }).data;
    expect(read("Tenant-Scoping")?.category).toBe("tenant_scoping");
    expect(read("tests")?.category).toBe("tests");
    expect(read()).toEqual(candidate);
    expect(read("--")).toBeUndefined();
    expect(read("a".repeat(41))).toBeUndefined();
  });

  // A change here changes what the model sees, which needs an eval.
  it("doesn't change the JSON Schema the model sees", () => {
    for (const options of [{}, { io: "input", target: "draft-7" }] as const) {
      const json = z.toJSONSchema(bootstrapCandidateSchema, options);
      expect(JSON.stringify(json.properties?.category)).toBe(
        '{"description":"The finding category it\'s about, such as style, tests or error_handling.","type":"string","pattern":"^[a-z][a-z0-9_]{0,39}$"}',
      );
      expect(json.required).toEqual(["kind", "text", "sources"]);
    }
  });
});
