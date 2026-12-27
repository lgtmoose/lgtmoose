import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { PersonAccountStore } from "@lgtmoose/person-credentials";
import { afterEach, describe, expect, it, vi } from "vitest";
import { COMPOSE_CONFIG, REPO_ROOT, readJsonConfig } from "../paths.js";
import { runAuth } from "./auth.js";
import { defaultAuthDeps } from "./deps.js";

const NO_ACCOUNTS = {
  list: async () => [],
  overview: async () => ({ accounts: [], removed: [] }),
  add: async () => ({ outcome: "created" as const, account: 1 }),
  rename: async () => ({}),
  reorder: async () => ({ accounts: [] }),
};

/** The real wiring of `auth --mine --secrets-dir`'s config (NIC-1335). */
describe("defaultAuthDeps: the docker compose config", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("reads deploy/compose/lgtmoose.config.json, whatever LGTMOOSE_CONFIG says", async () => {
    vi.stubEnv("LGTMOOSE_CONFIG", undefined);
    const unset = await defaultAuthDeps();
    expect(unset.compose.path).toBe(resolve(REPO_ROOT, COMPOSE_CONFIG));
    // lgtmoose.config.ts stays the config for everything else.
    expect(unset.configPath).toBe(resolve(REPO_ROOT, "lgtmoose.config.ts"));
    // On the host, LGTMOOSE_CONFIG overrides the AWS deployment's config, not compose's.
    vi.stubEnv("LGTMOOSE_CONFIG", "/x/lgtmoose.config.ts");
    const set = await defaultAuthDeps();
    expect(set.compose.path).toBe(resolve(REPO_ROOT, COMPOSE_CONFIG));
    expect(set.configPath).toBe("/x/lgtmoose.config.ts");
  });

  it("never imports LGTMOOSE_CONFIG's .ts with --secrets-dir: it reads the compose JSON", async () => {
    vi.stubEnv("LGTMOOSE_CONFIG", "/x/lgtmoose.config.ts");
    const real = await defaultAuthDeps();
    const imported: string[] = [];
    const read: string[] = [];
    const removed: string[] = [];
    const result = await runAuth(
      ["remove", "--mine", "--yes", "--secrets-dir", "dir"],
      async () => ({
        ...real,
        files: {
          exists: async () => true,
          loadConfig: async (path) => {
            imported.push(path);
            throw new Error("imported");
          },
        },
        compose: {
          path: real.compose.path,
          readJson: async (path) => {
            read.push(path);
            return {
              $schema: "x",
              region: "us-east-1",
              allowedOrgs: ["acme"],
              providers: [
                { id: "claude", harness: "claude-code", auth: "api-key" },
                {
                  id: "mine",
                  harness: "claude-code",
                  auth: "oauth-token",
                  credentials: "personal",
                },
              ],
            };
          },
        },
        out: () => {},
        personCredentials: () => ({
          store: async () => ({ outcome: "created" }),
          describe: async () => undefined,
          ...NO_ACCOUNTS,
          remove: async (_userId, providerId) => {
            removed.push(providerId);
            return { status: "removed" };
          },
        }),
        whoAmI: async () => ({ id: 583231, login: "dev" }),
      }),
    );
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    expect(imported).toEqual([]);
    expect(read).toEqual([resolve(REPO_ROOT, COMPOSE_CONFIG)]);
    expect(removed).toEqual(["mine"]);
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
      const removed: string[] = [];
      const store: PersonAccountStore = {
        store: async () => ({ outcome: "created" }),
        describe: async () => undefined,
        ...NO_ACCOUNTS,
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
          compose: { path: config, readJson: readJsonConfig },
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
