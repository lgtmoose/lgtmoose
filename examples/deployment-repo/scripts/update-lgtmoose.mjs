#!/usr/bin/env node
// Moves lgtmoose-release.json, the pin the deploy workflow deploys, to the newest LGTMoose release,
// and writes the title and body of the pull request that proposes it
// (.github/workflows/update-lgtmoose.yml). It reads the release.json manifest of every release
// between the pinned one and the newest, since each covers only its own version's manual steps,
// resolves the newest tag's commit, and verifies the newest release's images with
// `gh attestation verify` before it writes anything. It has no dependencies, so it runs on the
// runner's own Node.
//
//   node scripts/update-lgtmoose.mjs <pin-file> <out-dir>
//
// It writes <out-dir>/title.txt and <out-dir>/body.md, and `update`, `version` and `manual-steps`
// to $GITHUB_OUTPUT. It reads GitHub with the `gh` CLI, signed in with GH_TOKEN.
// LGTMOOSE_REPO is the repository releases come from, lgtmoose/lgtmoose by default.
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/** The release manifest's format this script reads (docs/releasing.md, "The release manifest"). */
export const MANIFEST_SCHEMA = 1;

/** Each image's key in the manifest and in `images.digests`, and its package name. */
export const IMAGES = [
  ["control", "lgtmoose-control"],
  ["sandbox", "lgtmoose-sandbox"],
  ["egressProxy", "lgtmoose-egress-proxy"],
  ["verifyRunner", "lgtmoose-verify-runner"],
];

/** GitHub's limit on a pull request body is 65,536 characters; this leaves room. */
export const MAX_BODY = 60_000;

const VERSION = /^(\d+)\.(\d+)\.(\d+)$/;
const DIGEST = /^sha256:[0-9a-f]{64}$/;
const COMMIT = /^[0-9a-f]{40}$/;

/** A release version's numbers, or undefined for anything else, a pre-release included. */
export function parseVersion(version) {
  const match = VERSION.exec(version);
  return match === null ? undefined : match.slice(1).map(Number);
}

/** Negative when a is older than b, positive when newer, 0 when the same. */
export function compareVersions(a, b) {
  const [x, y] = [parseVersion(a), parseVersion(b)];
  for (let i = 0; i < 3; i += 1) {
    if (x[i] !== y[i]) return x[i] - y[i];
  }
  return 0;
}

/**
 * The pin, checked. `version: null` means nothing is pinned yet, as in the template. Throws on
 * anything else that isn't a whole pin.
 */
export function checkPin(pin) {
  if (pin === null || typeof pin !== "object") throw new Error("The pin isn't a JSON object.");
  if (pin.version === null) return pin;
  if (typeof pin.version !== "string" || parseVersion(pin.version) === undefined) {
    throw new Error(`The pin's version isn't a release version such as 0.2.0: ${pin.version}`);
  }
  if (pin.tag !== `v${pin.version}`) throw new Error(`The pin's tag isn't v${pin.version}.`);
  if (typeof pin.commit !== "string" || !COMMIT.test(pin.commit)) {
    throw new Error("The pin's commit isn't a 40-character commit SHA.");
  }
  checkImages(pin.images, "The pin");
  return pin;
}

/** Throws unless `manifest` is release.json for `tag`, in the format this script reads. */
export function checkManifest(manifest, tag) {
  if (manifest === null || typeof manifest !== "object") {
    throw new Error(`${tag}'s release.json isn't a JSON object.`);
  }
  if (manifest.schema !== MANIFEST_SCHEMA) {
    throw new Error(
      `${tag}'s release.json has schema ${manifest.schema}, and this script reads ${MANIFEST_SCHEMA}. Update scripts/update-lgtmoose.mjs from examples/deployment-repo.`,
    );
  }
  if (manifest.tag !== tag || manifest.version !== tag.replace(/^v/, "")) {
    throw new Error(`${tag}'s release.json is for ${manifest.tag}.`);
  }
  if (typeof manifest.registry !== "string" || manifest.registry === "") {
    throw new Error(`${tag}'s release.json has no registry.`);
  }
  checkImages(manifest.images, `${tag}'s release.json`);
  if (typeof manifest.manualSteps !== "boolean" || !Array.isArray(manifest.steps)) {
    throw new Error(`${tag}'s release.json doesn't say whether it needs manual steps.`);
  }
  if (manifest.manualSteps !== manifest.steps.length > 0) {
    throw new Error(
      `${tag}'s release.json says manualSteps is ${manifest.manualSteps}, but lists ${manifest.steps.length} steps.`,
    );
  }
  return manifest;
}

function checkImages(images, what) {
  for (const [key] of IMAGES) {
    if (typeof images?.[key] !== "string" || !DIGEST.test(images[key])) {
      throw new Error(`${what} has no sha256 digest for the ${key} image.`);
    }
  }
}

/**
 * The releases to move the pin across, oldest first: every published release newer than the
 * pinned version. With nothing pinned, only the newest. Drafts, pre-releases and tags that aren't
 * `v<major>.<minor>.<patch>` are left out. `releases` are GitHub's release objects.
 */
export function releasesToApply(pinnedVersion, releases) {
  const published = releases
    .filter((release) => !release.draft && !release.prerelease)
    .filter(
      (release) => release.tag_name.startsWith("v") && parseVersion(release.tag_name.slice(1)),
    )
    .toSorted((a, b) => compareVersions(a.tag_name.slice(1), b.tag_name.slice(1)));
  if (pinnedVersion === null) return published.slice(-1);
  return published.filter(
    (release) => compareVersions(release.tag_name.slice(1), pinnedVersion) > 0,
  );
}

/** The new pin: the release's version, tag, commit, registry and image digests. */
export function pinFor(manifest, commit) {
  if (!COMMIT.test(commit))
    throw new Error(`${manifest.tag}'s commit isn't a commit SHA: ${commit}`);
  return {
    version: manifest.version,
    tag: manifest.tag,
    commit,
    registry: manifest.registry,
    images: Object.fromEntries(IMAGES.map(([key]) => [key, manifest.images[key]])),
  };
}

/**
 * The `gh` arguments that verify each of the pin's images: built by `repo`'s release workflow,
 * from the pin's tag, at the pin's commit.
 */
export function verifyCommands(pin, repo) {
  return IMAGES.map(([key, name]) => [
    "attestation",
    "verify",
    `oci://${pin.registry}/${name}@${pin.images[key]}`,
    "--repo",
    repo,
    "--signer-workflow",
    `${repo}/.github/workflows/release.yml`,
    "--source-ref",
    `refs/tags/${pin.tag}`,
    "--source-digest",
    pin.commit,
  ]);
}

/**
 * The pull request's title, body and whether it needs manual steps. `releases` are the releases
 * it moves across, oldest first, each `{ manifest, notes, url }`.
 */
export function pullRequest({ from, releases, pin, repo }) {
  const withSteps = releases.filter(({ manifest }) => manifest.manualSteps);
  const manualSteps = withSteps.length > 0;
  const title = `Update LGTMoose to ${pin.version}${manualSteps ? " (manual steps)" : ""}`;
  const body = (full) =>
    [
      summary({ from, releases, pin, repo }),
      manualSteps ? stepsSection(withSteps) : "",
      imagesSection(pin, repo),
      ...releases.map((release) => changesSection(release, full)),
    ]
      .filter((part) => part !== "")
      .join("\n\n") + "\n";
  const full = body(true);
  return { title, body: full.length <= MAX_BODY ? full : body(false), manualSteps };
}

function summary({ from, releases, pin, repo }) {
  const across =
    releases.length > 1
      ? ` It covers ${releases.length} releases: ${releases.map(({ manifest }) => manifest.version).join(", ")}.`
      : "";
  return `Moves the pinned LGTMoose release from ${from ?? "nothing (not pinned yet)"} to **${pin.version}**, at commit [\`${pin.commit}\`](https://github.com/${repo}/commit/${pin.commit}), which \`${pin.tag}\` pointed to when this pull request was updated.${across}

Merging deploys it. This pull request is updated in place when a newer release comes out.`;
}

function stepsSection(withSteps) {
  const each = withSteps.map(
    ({ manifest }) =>
      `### ${manifest.version}\n\n${manifest.steps.map(({ summary, text }) => `**${summary}**\n\n${text}`).join("\n\n")}`,
  );
  return `## Manual steps\n\nThese releases need steps by hand. Merging deploys, so do any step that comes before the deploy first.\n\n${each.join("\n\n")}`;
}

function imagesSection(pin, repo) {
  return `## Images

Each image was verified with \`gh attestation verify\`: built by \`${repo}\`'s release workflow from \`${pin.tag}\` at that commit.

| Image | Digest |
| --- | --- |
${IMAGES.map(([key, name]) => `| \`${pin.registry}/${name}\` | \`${pin.images[key]}\` |`).join("\n")}`;
}

function changesSection({ manifest, notes, url }, full) {
  const text = full && notes.trim() !== "" ? notes.trim() : `See the [release notes](${url}).`;
  return `## Changes in ${manifest.version}\n\n${text}`;
}

/**
 * The update, or undefined when the pin is already the newest release. `api` reads GitHub:
 * `releases()`, `manifest(release)`, `commit(tag)` and `verify(args)`, which throws when an image
 * doesn't verify.
 */
export async function update({ pin, repo, api }) {
  checkPin(pin);
  const listed = await api.releases();
  // Without the pinned release, the releases in between can't be told apart from older ones, so
  // their manual steps could be missed.
  if (pin.version !== null && !listed.some(({ tag_name }) => tag_name === pin.tag)) {
    throw new Error(
      `${pin.tag} isn't among the newest releases, so the update can't tell which releases come after it.`,
    );
  }
  const releases = releasesToApply(pin.version, listed);
  if (releases.length === 0) return undefined;
  const read = [];
  for (const release of releases) {
    const manifest = checkManifest(await api.manifest(release), release.tag_name);
    read.push({ manifest, notes: release.body ?? "", url: release.html_url });
  }
  const newest = read.at(-1).manifest;
  const next = pinFor(newest, await api.commit(newest.tag));
  for (const args of verifyCommands(next, repo)) await api.verify(args);
  return { pin: next, ...pullRequest({ from: pin.version, releases: read, pin: next, repo }) };
}

/** Reads GitHub with the `gh` CLI, which signs in with GH_TOKEN, and runs its attestation checks. */
function githubApi(repo) {
  const gh = (args) => execFileSync("gh", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  return {
    // The newest 100 releases. `update` stops when the pinned one isn't among them.
    releases: async () => JSON.parse(gh(["api", `repos/${repo}/releases?per_page=100`])),
    manifest: async (release) => {
      if (!release.assets?.some(({ name }) => name === "release.json")) {
        throw new Error(
          `${release.tag_name} has no release.json, so it can't say whether it needs manual steps.`,
        );
      }
      const args = ["release", "download", release.tag_name, "--repo", repo];
      return JSON.parse(gh([...args, "--pattern", "release.json", "--output", "-"]));
    },
    commit: async (tag) =>
      gh(["api", `repos/${repo}/commits/${encodeURIComponent(tag)}`, "--jq", ".sha"]).trim(),
    verify: async (args) => {
      execFileSync("gh", args, { stdio: "inherit" });
    },
  };
}

async function main([pinFile, outDir]) {
  if (outDir === undefined) throw new Error("Usage: update-lgtmoose.mjs <pin-file> <out-dir>");
  const repo = process.env.LGTMOOSE_REPO || "lgtmoose/lgtmoose";
  const pin = JSON.parse(readFileSync(pinFile, "utf8"));
  const result = await update({ pin, repo, api: githubApi(repo) });
  const output = (lines) => {
    if (process.env.GITHUB_OUTPUT)
      appendFileSync(process.env.GITHUB_OUTPUT, `${lines.join("\n")}\n`);
  };
  if (result === undefined) {
    const message =
      pin.version === null
        ? "Nothing is pinned, and there's no release yet."
        : `${pin.version} is the newest release.`;
    process.stdout.write(`${message}\n`);
    output(["update=false"]);
    return;
  }
  writeFileSync(pinFile, `${JSON.stringify(result.pin, null, 2)}\n`);
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, "title.txt"), result.title);
  writeFileSync(join(outDir, "body.md"), result.body);
  process.stdout.write(`${result.title}\n`);
  output(["update=true", `version=${result.pin.version}`, `manual-steps=${result.manualSteps}`]);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((error) => {
    process.stderr.write(`${error.message}\n`);
    process.exit(1);
  });
}
