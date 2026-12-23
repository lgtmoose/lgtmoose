import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AUTO_SETUPS, autoSetup, autoSetupHint, setupInput } from "./verify-setup-auto.js";

let checkout: string;
beforeEach(async () => {
  checkout = await mkdtemp(join(tmpdir(), "verify-setup-auto-"));
});
afterEach(async () => {
  await rm(checkout, { recursive: true, force: true });
});

const touch = (...names: string[]) =>
  Promise.all(names.map((name) => writeFile(join(checkout, name), "$(id); `id`\n")));
const blocked = async () => {
  const auto = await autoSetup(checkout);
  return "blocked" in auto ? auto.blocked : undefined;
};

describe("autoSetup: one fixed command from the names at the checkout's root (NIC-1384)", () => {
  it.each([
    ["pnpm-lock.yaml", "pnpm install --frozen-lockfile"],
    ["package-lock.json", "npm ci"],
    ["uv.lock", "uv sync --locked"],
    ["requirements.txt", "pip install -r requirements.txt"],
    ["go.sum", "go mod download"],
  ])("%s runs %s", async (file, command) => {
    await touch(file, "README.md", "yarn.lock");
    expect(await autoSetup(checkout)).toMatchObject({ command });
  });

  it("blocks on more than one, naming them, with a setup line for each", async () => {
    await touch("package-lock.json", "requirements.txt");
    const reason = await blocked();
    expect(reason).toContain("(`package-lock.json` and `requirements.txt`)");
    expect(reason).toContain("`setup: [npm ci]` or `setup: [pip install -r requirements.txt]`");
  });

  it("blocks on none, with a setup line, and never names a file of the checkout's", async () => {
    await touch("yarn.lock", "`evil`.lock");
    const reason = await blocked();
    for (const { file } of AUTO_SETUPS) expect(reason).toContain(`\`${file}\``);
    expect(reason).toContain("`setup: [npm ci --prefix web]`");
    expect(reason).not.toMatch(/evil|yarn/);
  });

  it("takes only a regular file at the root with the exact name", async () => {
    await mkdir(join(checkout, "go.sum"));
    await mkdir(join(checkout, "web"));
    await touch("real", "PNPM-LOCK.YAML", "Package-Lock.json", "uv.lock ", "web/package-lock.json");
    await symlink("real", join(checkout, "uv.lock"));
    await symlink("/etc/passwd", join(checkout, "requirements.txt"));
    expect(await blocked()).toContain("found no lockfile");
    // Nor does one of them count as a second lockfile.
    await touch("package-lock.json");
    expect(await autoSetup(checkout)).toMatchObject({ command: "npm ci" });
  });
});

describe("autoSetupHint: what to do when the command failed", () => {
  it("names the command, its tool and, where there is one, the list to write instead", () => {
    const pnpm = autoSetupHint(setupInput(["pnpm install --frozen-lockfile"]));
    expect(pnpm).toContain("ran `pnpm install --frozen-lockfile`");
    expect(pnpm).toContain("if `pnpm` wasn't found, use a base image that has it, or write");
    expect(pnpm).toContain("`setup: [npx --yes pnpm@10 install --frozen-lockfile]`");
    const go = autoSetupHint(setupInput(["go mod download"]));
    expect(go).toMatch(/if `go` wasn't found, use a base image that has it$/);
  });

  it("says nothing for any other input", () => {
    for (const input of [undefined, "", "{}", setupInput(["evil"]), setupInput(["npm ci", "x"])]) {
      expect(autoSetupHint(input)).toBeUndefined();
    }
  });
});
