import { GROK_BUILD_SHA256, GROK_BUILD_VERSION } from "@lgtmoose/harness";
import type { DeployConfig } from "@lgtmoose/config";

/**
 * The architecture every task image is built for (`Platform.LINUX_ARM64` in the Workflow stack),
 * as a key of `GROK_BUILD_SHA256`.
 */
export const IMAGE_ARCH = "arm64" as const;

/** Env var that lets a deploy build the sandbox image with an unverified Grok Build CLI. */
export const ALLOW_UNVERIFIED_GROK_BUILD_ENV = "LGTMOOSE_ALLOW_UNVERIFIED_GROK_BUILD";

/**
 * Build args for infra/sandbox/Dockerfile. The Grok Build CLI is installed only when a provider uses
 * grok-build, at the pinned version and with that architecture's checksum from
 * @lgtmoose/harness. Without a checksum this throws, failing synth with what to do, unless the
 * deploy explicitly allows an unverified CLI (`allowUnverifiedGrokBuild`).
 */
export function sandboxBuildArgs(
  providers: DeployConfig["providers"],
  allowUnverifiedGrokBuild: boolean,
): Record<string, string> {
  const cursor = providers.filter((provider) => provider.harness === "grok-build");
  if (cursor.length === 0) return {};
  const sha = GROK_BUILD_SHA256[IMAGE_ARCH];
  if (sha === "" && !allowUnverifiedGrokBuild) {
    const ids = cursor.map((provider) => provider.id).join(", ");
    throw new Error(
      `The grok-build provider ${ids} needs the Grok Build CLI in the sandbox image, but ` +
        `GROK_BUILD_SHA256.${IMAGE_ARCH} in packages/harness/src/version.ts is empty, so the ` +
        `build can't verify the download. Record the checksum of Grok Build CLI ` +
        `${GROK_BUILD_VERSION} for linux/${IMAGE_ARCH} there, or set ` +
        `${ALLOW_UNVERIFIED_GROK_BUILD_ENV}=1 to install it unverified.`,
    );
  }
  return {
    INSTALL_GROK_BUILD: "1",
    GROK_BUILD_VERSION,
    ...(sha === "" ? { ALLOW_UNVERIFIED_GROK_BUILD: "1" } : { GROK_BUILD_SHA256: sha }),
  };
}
