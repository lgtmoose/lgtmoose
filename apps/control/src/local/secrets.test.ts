import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LEGACY_PERSONAL_PROVIDER_ID, SECRET_NAMES } from "@lgtmoose/config";
import { secretsDirPersonStore } from "@lgtmoose/person-credentials";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { fileCredentialSecrets } from "./secrets.js";

const TOKEN = `sk-ant-oat01-${"a".repeat(80)}`;
let root = "";

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "lgtmoose-secrets-"));
  await mkdir(join(root, "person"));
  await writeFile(join(root, "lgtmoose__provider__claude"), "provider-value\n");
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("the compose secrets directory with a person subdirectory (NIC-1230)", () => {
  it("reads people's tokens from the subdirectory `auth claude --mine --secrets-dir` writes, everything else from the root", async () => {
    // What `lgtmoose auth claude --mine --secrets-dir deploy/compose/secrets/person` writes.
    await secretsDirPersonStore(join(root, "person")).store(
      42,
      "octocat",
      { providerId: LEGACY_PERSONAL_PROVIDER_ID, harness: "claude-code", auth: "oauth-token" },
      TOKEN,
    );
    const secrets = fileCredentialSecrets(root, { personDir: join(root, "person") });
    const name = SECRET_NAMES.personProvider(42, LEGACY_PERSONAL_PROVIDER_ID);
    expect(await secrets.read(name)).toBe(TOKEN);
    expect((await secrets.describe(name)).exists).toBe(true);
    expect(await secrets.read(SECRET_NAMES.provider("claude"))).toBe("provider-value");
  });

  it("looks in the root for everything without one, as before", async () => {
    const secrets = fileCredentialSecrets(root);
    expect((await secrets.describe(SECRET_NAMES.person(42))).exists).toBe(false);
    expect(await secrets.read(SECRET_NAMES.provider("claude"))).toBe("provider-value");
  });
});
