import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { PersonCredentialStore } from "@lgtmoose/person-credentials";
import { afterEach, describe, expect, it, vi } from "vitest";
import { COMPOSE_CONFIG, REPO_ROOT } from "../paths.js";
import { runAuth } from "./auth.js";
import { defaultAuthDeps } from "./deps.js";

/** The real wiring of `auth --mine --secrets-dir`'s config (NIC-1335). */
describe("defaultAuthDeps: the docker compose config", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("reads deploy/compose/lgtmoose.config.json, or LGTMOOSE_CONFIG when set and not empty", async () => {
    vi.stubEnv("LGTMOOSE_CONFIG", undefined);
    const unset = await defaultAuthDeps();
    expect(unset.composeConfigPath).toBe(resolve(REPO_ROOT, COMPOSE_CONFIG));
    // lgtmoose.config.ts stays the config for everything else.
    expect(unset.configPath).toBe(resolve(REPO_ROOT, "lgtmoose.config.ts"));
    // Empty is unset, as the runner reads it.
    vi.stubEnv("LGTMOOSE_CONFIG", "");
    expect((await defaultAuthDeps()).composeConfigPath).toBe(resolve(REPO_ROOT, COMPOSE_CONFIG));
    vi.stubEnv("LGTMOOSE_CONFIG", "elsewhere/config.json");
    const set = await defaultAuthDeps();
    expect(set.composeConfigPath).toBe(resolve(REPO_ROOT, "elsewhere/config.json"));
  });

  it("removes a person's own token with a JSON config that has $schema, end to end", async () => {
    const root = await mkdtemp(join(tmpdir(), "lgtmoose-deps-"));
    try {
      const config = join(root, "lgtmoose.config.json");
      await writeFile(
        config,
        JSON.stringify({
          $schema: "../../packages/config/schema/lgtmoose.config.schema.json",
          region: "us-east-1",
          allowedOrgs: ["acme"],
          providers: [
            { id: "claude", harness: "claude-code", auth: "api-key" },
            { id: "mine", harness: "claude-code", auth: "oauth-token", credentials: "personal" },
          ],
        }),
      );
      vi.stubEnv("LGTMOOSE_CONFIG", config);
      const removed: string[] = [];
      const store: PersonCredentialStore = {
        store: async () => ({ outcome: "created" }),
        describe: async () => undefined,
        remove: async (_userId, providerId) => {
          removed.push(providerId);
          return { status: "removed" };
        },
      };
      const real = await defaultAuthDeps();
      const result = await runAuth(
        ["remove", "--mine", "--yes", "--secrets-dir", root],
        async () => ({
          ...real,
          out: () => {},
          personCredentials: () => store,
          whoAmI: async () => ({ id: 583231, login: "dev" }),
        }),
      );
      expect(result.stderr).toBe("");
      expect(result.exitCode).toBe(0);
      expect(removed).toEqual(["mine"]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
