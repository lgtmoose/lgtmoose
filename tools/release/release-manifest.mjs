#!/usr/bin/env node
// The release's manifest, `release.json` (.github/workflows/release.yml, docs/releasing.md): what
// a tool that updates a deployment reads instead of the release notes. Its version, tag, each
// image's digest, and whether any change in it needs manual steps, with those steps' text, read
// from the version's changelog section (manual-steps.mjs).
//
//   node tools/release/release-manifest.mjs <tag> <owner> <control-digest> <sandbox-digest> <egress-proxy-digest> <verify-runner-digest>
import { fileURLToPath } from "node:url";
import { changelogManualSteps } from "./manual-steps.mjs";
import { changelogSection, checkDigests, IMAGES, readChangelog } from "./release-notes.mjs";

/** The manifest's format. A change that a reader of an older one would misread bumps it. */
export const SCHEMA = 1;

/**
 * The manifest. Throws when the changelog has no section for the tag's version: without one it
 * can't say whether the release needs manual steps.
 */
export function releaseManifest({ tag, owner, digests, changelog }) {
  checkDigests(digests);
  const version = tag.replace(/^v/, "");
  const section = changelogSection(changelog, version);
  if (section === undefined) {
    throw new Error(
      `apps/cli/CHANGELOG.md has no "## ${version}" section, so the manifest can't say whether ${tag} needs manual steps.`,
    );
  }
  const steps = changelogManualSteps(section);
  return {
    schema: SCHEMA,
    version,
    tag,
    registry: `ghcr.io/${owner}`,
    images: Object.fromEntries(IMAGES.map(([key]) => [key, digests[key]])),
    manualSteps: steps.length > 0,
    steps,
  };
}

function main(argv) {
  const [tag, owner, control, sandbox, egressProxy, verifyRunner] = argv;
  if (verifyRunner === undefined) {
    throw new Error(
      "Usage: release-manifest.mjs <tag> <owner> <control-digest> <sandbox-digest> <egress-proxy-digest> <verify-runner-digest>",
    );
  }
  const manifest = releaseManifest({
    tag,
    owner,
    digests: { control, sandbox, egressProxy, verifyRunner },
    changelog: readChangelog(),
  });
  process.stdout.write(`${JSON.stringify(manifest, null, 2)}\n`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main(process.argv.slice(2));
