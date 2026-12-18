#!/usr/bin/env node
// The GitHub release's notes (.github/workflows/release.yml): the manual steps upgrading needs, if
// any, the changelog section for the version, each image's digest, the config that deploys
// exactly those images, and how to verify them first.
//
//   node tools/release/release-notes.mjs <tag> <owner> <control-digest> <sandbox-digest> <egress-proxy-digest> <verify-runner-digest>
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { changelogManualSteps } from "./manual-steps.mjs";

const DIGEST = /^sha256:[0-9a-f]{64}$/;

/** Each image's key in the `images.digests` config, and its package name on GHCR. */
export const IMAGES = [
  ["control", "lgtmoose-control"],
  ["sandbox", "lgtmoose-sandbox"],
  ["egressProxy", "lgtmoose-egress-proxy"],
  ["verifyRunner", "lgtmoose-verify-runner"],
];

/** Throws unless every digest is `sha256:<64 hex>`. */
export function checkDigests(digests) {
  for (const [name, digest] of Object.entries(digests)) {
    if (!DIGEST.test(digest)) throw new Error(`${name}'s digest isn't sha256:<64 hex>: ${digest}`);
  }
}

/** apps/cli/CHANGELOG.md, or "" when there is none yet. */
export function readChangelog() {
  try {
    return readFileSync(new URL("../../apps/cli/CHANGELOG.md", import.meta.url), "utf8");
  } catch {
    return "";
  }
}

/** The section of a changesets CHANGELOG.md for `version` (its `## <version>` heading to the next). */
export function changelogSection(changelog, version) {
  const lines = changelog.split("\n");
  const start = lines.findIndex((line) => line.trim() === `## ${version}`);
  if (start === -1) return undefined;
  const end = lines.findIndex((line, i) => i > start && line.startsWith("## "));
  return lines
    .slice(start + 1, end === -1 ? undefined : end)
    .join("\n")
    .trim();
}

/** The release notes, as Markdown. */
export function releaseNotes({ tag, owner, digests, changelog }) {
  checkDigests(digests);
  const version = tag.replace(/^v/, "");
  const registry = `ghcr.io/${owner}`;
  const section = changelogSection(changelog, version);
  const changes = section ?? "See CHANGELOG.md.";
  return `${manualStepsNotes(section === undefined ? [] : changelogManualSteps(section))}${changes}

## Images

Built for linux/arm64 from this tag, scanned with Trivy (no fixable high or critical vulnerabilities), and pushed with an SBOM and a build provenance attestation. The sandbox image has no Grok Build CLI: deploy from a build to use grok-build. The verify runner's digest is needed only with verify runs enabled.

| Image | Digest |
| --- | --- |
${IMAGES.map(([key, name]) => `| \`${registry}/${name}\` | \`${digests[key]}\` |`).join("\n")}

Verify each before deploying (it checks the image was built by this repository's release workflow):

\`\`\`bash
${IMAGES.map(([key, name]) => `gh attestation verify oci://${registry}/${name}@${digests[key]} --repo ${owner}/lgtmoose`).join("\n")}
\`\`\`

## Deploy these images

Check out this tag, then set \`images\` in \`lgtmoose.config.ts\`:

\`\`\`ts
images: {
  source: "release",
  registry: "${registry}",
  version: "${version}",
  digests: {
${IMAGES.map(([key]) => `    ${key}: "${digests[key]}",`).join("\n")}
  },
},
\`\`\`

and run \`pnpm lgtmoose deploy\`. The images are copied into your account's ECR; tasks never pull from GHCR. See docs/releasing.md.
`;
}

/** The notes' first section when the release has manual steps; "" when it has none. */
function manualStepsNotes(steps) {
  if (steps.length === 0) return "";
  return `## Manual steps when upgrading

Upgrading to this release needs ${steps.length === 1 ? "a step" : "steps"} by hand. Each comes with a change listed below.

${steps.map(({ summary, text }) => `**${summary}**\n\n${text}`).join("\n\n")}

## Changes

`;
}

function main(argv) {
  const [tag, owner, control, sandbox, egressProxy, verifyRunner] = argv;
  if (verifyRunner === undefined) {
    throw new Error(
      "Usage: release-notes.mjs <tag> <owner> <control-digest> <sandbox-digest> <egress-proxy-digest> <verify-runner-digest>",
    );
  }
  process.stdout.write(
    releaseNotes({
      tag,
      owner,
      digests: { control, sandbox, egressProxy, verifyRunner },
      // No changelog yet: the notes say where to look.
      changelog: readChangelog(),
    }),
  );
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main(process.argv.slice(2));
