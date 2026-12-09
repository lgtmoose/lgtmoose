import { readFileSync } from "node:fs";
import { Ajv2020 } from "ajv/dist/2020.js";
import { describe, expect, it } from "vitest";
import { withoutSchemaKey } from "./deploy.js";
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

  it("accepts a good config and refuses a personal provider called person, as editors check it", () => {
    // Editors check lgtmoose.config.json against the committed schema with a JSON Schema
    // validator, not zod: check real documents the same way, without `$schema` as the runner
    // reads them.
    const committed = JSON.parse(
      readFileSync(new URL("../schema/lgtmoose.config.schema.json", import.meta.url), "utf8"),
    ) as object;
    const check = new Ajv2020({ strict: false, allErrors: true }).compile(committed);
    const valid = (document: unknown) => check(withoutSchemaKey(document));
    const config = (providers: Record<string, unknown>[]) => ({
      $schema: "../../packages/config/schema/lgtmoose.config.schema.json",
      region: "us-east-1",
      allowedOrgs: ["acme"],
      providers,
    });
    const shared = { id: "claude", harness: "claude-code", auth: "api-key" };
    const personal = (id: string) => ({
      id,
      harness: "claude-code",
      auth: "oauth-token",
      credentials: "personal",
    });
    const good = config([shared, personal("claude-mine")]);
    expect(valid(good), JSON.stringify(check.errors)).toBe(true);
    // A shared provider may keep the name.
    expect(valid(config([{ ...shared, id: "person" }])), JSON.stringify(check.errors)).toBe(true);
    expect(valid(config([shared, personal("person")]))).toBe(false);
    expect(check.errors?.map((error) => error.instancePath)).toContain("/providers/1");
  });
});
