import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { jsonSchemas, serializeSchema } from "./json-schema.js";

describe("JSON schemas", () => {
  it.each(Object.entries(jsonSchemas()))("schema/%s is up to date", (name, schema) => {
    const committed = readFileSync(new URL(`../schema/${name}`, import.meta.url), "utf8");
    // If this fails, run `pnpm --filter @lgtmoose/config schema` and commit the result.
    expect(committed).toBe(serializeSchema(schema));
  });

  it("describes the provider auth options for editors", () => {
    const schema = JSON.stringify(jsonSchemas()["lgtmoose.config.schema.json"]);
    expect(schema).toContain("chatgpt-login");
    expect(schema).toContain("service-account");
  });

  it("tells editors the reserved provider id is refused for a personal provider (NIC-1335)", () => {
    const schema = jsonSchemas()["lgtmoose.config.schema.json"] as {
      properties: {
        providers: {
          items: Record<string, unknown> & {
            properties: { id: Record<string, unknown> };
          };
        };
      };
    };
    const provider = schema.properties.providers.items;
    expect(provider.not).toEqual({
      properties: { credentials: { const: "personal" }, id: { const: "person" } },
      required: ["credentials", "id"],
    });
    expect(provider.properties.id.description).toContain(
      'A personal provider can\'t be called "person"',
    );
  });
});
