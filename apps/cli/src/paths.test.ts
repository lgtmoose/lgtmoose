import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { configImportHint, loadDeployConfig, nodeFiles } from "./paths.js";

/** Node's error for a bare import it can't resolve from the importing file's folder. */
function notFound(message: string, code = "ERR_MODULE_NOT_FOUND"): Error {
  return Object.assign(new Error(message), { code });
}

describe("loadDeployConfig with a config outside the checkout", () => {
  it("says where the config must be when it can't import @lgtmoose/config", async () => {
    const error = notFound(
      "Cannot find package '@lgtmoose/config' imported from /deploy/lgtmoose.config.ts",
    );
    const files = { exists: async () => true, loadConfig: () => Promise.reject(error) };
    await expect(loadDeployConfig(files, "/deploy/lgtmoose.config.ts")).rejects.toThrow(
      /Couldn't load \/deploy\/lgtmoose\.config\.ts: Cannot find package '@lgtmoose\/config' imported from \/deploy\/lgtmoose\.config\.ts\. A config that imports @lgtmoose\/config must be in a folder inside the LGTMoose checkout/,
    );
  });

  it("loads one from another folder that imports a file next to it", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lgtmoose-deployment-"));
    writeFileSync(join(dir, "orgs.mjs"), `export const orgs = ["acme"];`);
    const file = join(dir, "lgtmoose.config.mjs");
    writeFileSync(
      file,
      `import { orgs } from "./orgs.mjs";
export default { allowedOrgs: orgs, providers: [{ id: "c", harness: "claude-code", auth: "bedrock" }] };`,
    );
    const config = await loadDeployConfig(nodeFiles, file);
    expect(config?.allowedOrgs).toEqual(["acme"]);
  });
});

describe("configImportHint", () => {
  it("covers the CommonJS loader's message too, as tsx reports it", () => {
    expect(
      configImportHint(notFound("Cannot find module '@lgtmoose/config'", "MODULE_NOT_FOUND")),
    ).not.toBe("");
  });

  it("is empty for any other missing module or error", () => {
    expect(configImportHint(notFound("Cannot find package 'zod' imported from /x.ts"))).toBe("");
    expect(configImportHint(new Error("'@lgtmoose/config' is broken"))).toBe("");
    expect(configImportHint(undefined)).toBe("");
  });
});
