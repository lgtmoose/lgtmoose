import { describe, expect, it, vi } from "vitest";
import { runMigrate, type MigrateDeps } from "./migrate.js";

function deps(): MigrateDeps & { migrate: ReturnType<typeof vi.fn> } {
  return {
    configPath: "/repo/lgtmoose.config.ts",
    files: {
      exists: async () => true,
      loadConfig: async () => ({
        region: "eu-west-2",
        allowedOrgs: ["acme"],
        providers: [{ id: "bedrock", harness: "claude-code", auth: "bedrock" }],
        personalCredentials: { claude: true },
      }),
    },
    migrate: vi.fn(async () => ({
      migrated: [42],
      superseded: [7],
      skipped: [{ userId: 9, reason: "its secret has no login tag" }],
      warnings: [{ userId: 42, reason: "copied, but its deletion isn't scheduled" }],
    })),
  };
}

describe("migrate person-secrets", () => {
  it("moves the secrets in the config's region, and says per person what it did", async () => {
    const d = deps();
    const result = await runMigrate(["person-secrets"], async () => d);
    expect(result.exitCode).toBe(0);
    expect(d.migrate).toHaveBeenCalledWith({ region: "eu-west-2" });
    expect(result.stdout).toContain("Moved 1: 42.");
    expect(result.stdout).toContain("old token removed): 7.");
    expect(result.stdout).toContain("Skipped user 9: its secret has no login tag.");
    // A warning is on a moved person, never a skipped one.
    expect(result.stdout).toContain(
      "Moved user 42, with a warning: copied, but its deletion isn't scheduled.",
    );
    expect(result.stdout).not.toContain("Skipped user 42");
  });

  it("moves compose files with --secrets-dir, and refuses anything else", async () => {
    const d = deps();
    await runMigrate(["person-secrets", "--secrets-dir", "s"], async () => d);
    expect(d.migrate).toHaveBeenCalledWith({ secretsDir: "s" });
    const getDeps = vi.fn();
    expect((await runMigrate(["other"], getDeps)).exitCode).toBe(1);
    expect((await runMigrate(["--help"], getDeps)).stdout).toContain("person-secrets");
    expect(getDeps).not.toHaveBeenCalled();
  });
});
