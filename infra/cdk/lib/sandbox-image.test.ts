import { readFile } from "node:fs/promises";
import { STACK_NAMES, parseDeployConfig, type DeployConfig } from "@lgtmoose/config";
import { GROK_BUILD_SHA256, GROK_BUILD_VERSION } from "@lgtmoose/harness";
import { AssetManifestArtifact } from "aws-cdk-lib/cx-api";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "./app.js";
import { ALLOW_UNVERIFIED_GROK_BUILD_ENV, IMAGE_ARCH, sandboxBuildArgs } from "./sandbox-image.js";
import { appWithoutBundling } from "./test-utils.js";

const CLAUDE = { id: "claude", harness: "claude-code", auth: "oauth-token" } as const;
const CURSOR = { id: "cursor", harness: "grok-build", auth: "api-key" } as const;

function config(providers: unknown[]): DeployConfig {
  return parseDeployConfig({ allowedOrgs: ["lgtmoose"], providers });
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.doUnmock("@lgtmoose/harness");
  vi.resetModules();
});

/** Mocks @lgtmoose/harness's checksums with `sha` and re-imports `module` against the mock. */
async function withChecksums<T>(sha: Record<"amd64" | "arm64", string>, module: () => Promise<T>) {
  vi.doMock("@lgtmoose/harness", async (importOriginal) => ({
    ...(await importOriginal<Record<string, unknown>>()),
    GROK_BUILD_VERSION,
    GROK_BUILD_SHA256: sha,
  }));
  vi.resetModules();
  return module();
}

const NO_CHECKSUM = { amd64: "", arm64: "" };

describe("sandboxBuildArgs", () => {
  it("installs no Grok Build CLI when no provider uses grok-build", () => {
    expect(sandboxBuildArgs(config([CLAUDE]).providers, false)).toEqual({});
  });

  it("passes the pinned build's recorded checksum for the image architecture", () => {
    expect(GROK_BUILD_SHA256[IMAGE_ARCH]).toMatch(/^[0-9a-f]{64}$/);
    for (const allowUnverified of [false, true]) {
      expect(sandboxBuildArgs(config([CURSOR]).providers, allowUnverified)).toEqual({
        INSTALL_GROK_BUILD: "1",
        GROK_BUILD_VERSION,
        GROK_BUILD_SHA256: GROK_BUILD_SHA256[IMAGE_ARCH],
      });
    }
  });

  it("refuses a grok-build provider while the checksum is missing, saying what to do", async () => {
    const { sandboxBuildArgs: noSha } = await withChecksums(
      NO_CHECKSUM,
      () => import("./sandbox-image.js"),
    );
    expect(() => noSha(config([CLAUDE, CURSOR]).providers, false)).toThrow(
      new RegExp(`cursor.*GROK_BUILD_SHA256\\.${IMAGE_ARCH}.*${ALLOW_UNVERIFIED_GROK_BUILD_ENV}=1`),
    );
  });

  it("installs it unverified without a checksum only when the deploy allows that", async () => {
    const { sandboxBuildArgs: noSha } = await withChecksums(
      NO_CHECKSUM,
      () => import("./sandbox-image.js"),
    );
    expect(noSha(config([CURSOR]).providers, true)).toEqual({
      INSTALL_GROK_BUILD: "1",
      GROK_BUILD_VERSION,
      ALLOW_UNVERIFIED_GROK_BUILD: "1",
    });
  });

  it("passes the image architecture's checksum, not the other one", async () => {
    const { sandboxBuildArgs: withSha } = await withChecksums(
      { amd64: "a".repeat(64), arm64: "b".repeat(64) },
      () => import("./sandbox-image.js"),
    );
    expect(withSha(config([CURSOR]).providers, false)).toEqual({
      INSTALL_GROK_BUILD: "1",
      GROK_BUILD_VERSION,
      GROK_BUILD_SHA256: "b".repeat(64),
    });
  });
});

/** The sandbox image's Docker build args, from the Workflow stack's asset manifest. */
function sandboxImageBuildArgs(app: ReturnType<typeof appWithoutBundling>) {
  const stack = app.synth().getStackByName(STACK_NAMES.workflow);
  const images = stack.dependencies
    .filter((dep): dep is AssetManifestArtifact => dep instanceof AssetManifestArtifact)
    .flatMap((manifest) => Object.values(manifest.contents.dockerImages ?? {}))
    .filter((image) => image.source.dockerFile === "infra/sandbox/Dockerfile");
  expect(images).toHaveLength(1);
  return images[0]?.source.dockerBuildArgs ?? {};
}

describe("the Workflow stack's sandbox image", () => {
  it("builds without Grok Build for a deploy with no grok-build provider", () => {
    const app = appWithoutBundling();
    buildApp(config([CLAUDE]), app);
    expect(sandboxImageBuildArgs(app)).not.toHaveProperty("INSTALL_GROK_BUILD");
  }, 120_000);

  it("installs the pinned Grok Build CLI, verified, for a grok-build provider", () => {
    const app = appWithoutBundling();
    buildApp(config([CLAUDE, CURSOR]), app);
    const args = sandboxImageBuildArgs(app);
    expect(args).toMatchObject({
      INSTALL_GROK_BUILD: "1",
      GROK_BUILD_VERSION,
      GROK_BUILD_SHA256: GROK_BUILD_SHA256[IMAGE_ARCH],
    });
    expect(args).not.toHaveProperty("ALLOW_UNVERIFIED_GROK_BUILD");
  }, 120_000);

  it("fails synth for a grok-build provider without the checksum or the opt-out", async () => {
    const { buildApp: noSha } = await withChecksums(NO_CHECKSUM, () => import("./app.js"));
    expect(() => noSha(config([CLAUDE, CURSOR]), appWithoutBundling())).toThrow(
      ALLOW_UNVERIFIED_GROK_BUILD_ENV,
    );
  }, 120_000);

  it(`installs Grok Build unverified with ${ALLOW_UNVERIFIED_GROK_BUILD_ENV}=1 and no checksum`, async () => {
    vi.stubEnv(ALLOW_UNVERIFIED_GROK_BUILD_ENV, "1");
    const { buildApp: noSha } = await withChecksums(NO_CHECKSUM, () => import("./app.js"));
    const app = appWithoutBundling();
    noSha(config([CLAUDE, CURSOR]), app);
    expect(sandboxImageBuildArgs(app)).toMatchObject({
      INSTALL_GROK_BUILD: "1",
      GROK_BUILD_VERSION,
      ALLOW_UNVERIFIED_GROK_BUILD: "1",
    });
  }, 120_000);
});

describe("turbo's synth task", () => {
  it(`passes ${ALLOW_UNVERIFIED_GROK_BUILD_ENV} through to synth`, async () => {
    const turbo = JSON.parse(
      await readFile(new URL("../../../turbo.json", import.meta.url), "utf8"),
    ) as { tasks: Record<string, { env?: string[] }> };
    expect(turbo.tasks.synth?.env).toContain(ALLOW_UNVERIFIED_GROK_BUILD_ENV);
  });
});
