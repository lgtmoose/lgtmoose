// Run with `node --test scripts/update-lgtmoose.test.mjs`. In the LGTMoose repository, CI runs it
// as examples/deployment-repo/scripts/update-lgtmoose.test.mjs.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import {
  checkManifest,
  checkPin,
  MAX_BODY,
  pinFor,
  pullRequest,
  releasesToApply,
  update,
  verifyCommands,
} from "./update-lgtmoose.mjs";

const REPO = "lgtmoose/lgtmoose";
const COMMIT = "0123456789abcdef0123456789abcdef01234567";

/** A release.json fixture, as the release workflow attaches it. */
const manifest = (version) =>
  JSON.parse(readFileSync(new URL(`fixtures/release-${version}.json`, import.meta.url), "utf8"));

/** GitHub's release object for a version. */
const release = (version, extra = {}) => ({
  tag_name: `v${version}`,
  draft: false,
  prerelease: false,
  body: `### Patch Changes\n\n- Changes in ${version}.`,
  html_url: `https://github.com/${REPO}/releases/tag/v${version}`,
  assets: [{ name: "release.json" }],
  ...extra,
});

/** The pin for a fixture version. */
const pinned = (version) => pinFor(manifest(version), COMMIT);

/** A fake GitHub: the given releases, newest first as the API lists them, and their manifests. */
function fakeApi(versions, { manifests = {}, fail } = {}) {
  const verified = [];
  return {
    verified,
    releases: async () => versions.map((version) => release(version)).toReversed(),
    manifest: async ({ tag_name }) => manifests[tag_name] ?? manifest(tag_name.slice(1)),
    commit: async () => COMMIT,
    verify: async (args) => {
      if (fail !== undefined && args[2].includes(fail)) throw new Error("no attestation");
      verified.push(args);
    },
  };
}

describe("releasesToApply", () => {
  it("takes every release newer than the pin, oldest first", () => {
    const releases = ["0.5.0", "0.2.0", "0.10.0", "0.3.0"].map((version) => release(version));
    assert.deepEqual(
      releasesToApply("0.2.0", releases).map(({ tag_name }) => tag_name),
      ["v0.3.0", "v0.5.0", "v0.10.0"],
    );
  });

  it("leaves out drafts, pre-releases and other tags", () => {
    const releases = [
      release("0.3.0"),
      release("0.4.0", { draft: true }),
      release("0.5.0", { prerelease: true }),
      release("0.6.0-rc.1"),
      { ...release("0.7.0"), tag_name: "0.7.0" },
    ];
    assert.deepEqual(
      releasesToApply("0.2.0", releases).map(({ tag_name }) => tag_name),
      ["v0.3.0"],
    );
  });

  it("takes only the newest when nothing is pinned", () => {
    const releases = ["0.2.0", "0.4.0", "0.3.0"].map((version) => release(version));
    assert.deepEqual(
      releasesToApply(null, releases).map(({ tag_name }) => tag_name),
      ["v0.4.0"],
    );
  });

  it("is empty when the pin is the newest", () => {
    assert.deepEqual(releasesToApply("0.3.0", [release("0.2.0"), release("0.3.0")]), []);
  });
});

describe("checkPin", () => {
  it("takes the template's empty pin and a whole one", () => {
    const template = JSON.parse(
      readFileSync(new URL("../lgtmoose-release.json", import.meta.url), "utf8"),
    );
    assert.equal(checkPin(template).version, null);
    assert.equal(checkPin(pinned("0.3.0")).commit, COMMIT);
  });

  it("refuses a pin with a tag for another version, a short commit or a missing digest", () => {
    assert.throws(() => checkPin({ ...pinned("0.3.0"), tag: "v0.2.0" }), /tag isn't v0\.3\.0/);
    assert.throws(() => checkPin({ ...pinned("0.3.0"), commit: "0123456" }), /commit SHA/);
    const { images } = pinned("0.3.0");
    assert.throws(
      () => checkPin({ ...pinned("0.3.0"), images: { ...images, sandbox: "latest" } }),
      /sandbox image/,
    );
  });
});

describe("checkManifest", () => {
  it("takes a release's manifest", () => {
    assert.equal(checkManifest(manifest("0.3.0"), "v0.3.0").manualSteps, true);
  });

  it("refuses another schema, another tag, or steps that disagree with manualSteps", () => {
    assert.throws(() => checkManifest({ ...manifest("0.3.0"), schema: 2 }, "v0.3.0"), /schema 2/);
    assert.throws(() => checkManifest(manifest("0.3.0"), "v0.4.0"), /is for v0\.3\.0/);
    assert.throws(
      () => checkManifest({ ...manifest("0.3.0"), steps: [] }, "v0.3.0"),
      /lists 0 steps/,
    );
    assert.throws(
      () => checkManifest({ ...manifest("0.3.0"), manualSteps: undefined }, "v0.3.0"),
      /whether it needs manual steps/,
    );
  });
});

describe("verifyCommands", () => {
  it("verifies each image against the repository's release workflow, the tag and the commit", () => {
    const commands = verifyCommands(pinned("0.2.0"), REPO);
    assert.equal(commands.length, 4);
    assert.deepEqual(commands[0], [
      "attestation",
      "verify",
      `oci://ghcr.io/lgtmoose/lgtmoose-control@${manifest("0.2.0").images.control}`,
      "--repo",
      REPO,
      "--signer-workflow",
      `${REPO}/.github/workflows/release.yml`,
      "--source-ref",
      "refs/tags/v0.2.0",
      "--source-digest",
      COMMIT,
    ]);
  });
});

describe("update", () => {
  it("does nothing when the pin is the newest release", async () => {
    assert.equal(
      await update({ pin: pinned("0.4.0"), repo: REPO, api: fakeApi(["0.2.0", "0.4.0"]) }),
      undefined,
    );
  });

  it("pins the newest release's commit and digests, after verifying its images", async () => {
    const api = fakeApi(["0.2.0", "0.3.0", "0.4.0"]);
    const result = await update({ pin: pinned("0.3.0"), repo: REPO, api });
    assert.deepEqual(result.pin, {
      version: "0.4.0",
      tag: "v0.4.0",
      commit: COMMIT,
      registry: "ghcr.io/lgtmoose",
      images: manifest("0.4.0").images,
    });
    assert.equal(result.title, "Update LGTMoose to 0.4.0");
    assert.equal(result.manualSteps, false);
    assert.equal(api.verified.length, 4);
    assert.ok(api.verified.every((args) => args.includes("refs/tags/v0.4.0")));
    assert.match(result.body, new RegExp(COMMIT));
    assert.match(result.body, /Changes in 0\.4\.0/);
    assert.doesNotMatch(result.body, /Manual steps/);
  });

  it("flags the pull request when any release in between has manual steps", async () => {
    const result = await update({
      pin: pinned("0.2.0"),
      repo: REPO,
      api: fakeApi(["0.2.0", "0.3.0", "0.4.0", "0.5.0"]),
    });
    assert.equal(result.title, "Update LGTMoose to 0.5.0 (manual steps)");
    assert.equal(result.manualSteps, true);
    assert.match(result.body, /### 0\.3\.0\n\n\*\*Reviews read linked issues\.\*\*/);
    assert.match(result.body, /### 0\.5\.0\n\n\*\*A new table for review runs\.\*\*/);
    assert.doesNotMatch(result.body, /### 0\.4\.0/);
    assert.match(result.body, /covers 3 releases: 0\.3\.0, 0\.4\.0, 0\.5\.0/);
    for (const version of ["0.3.0", "0.4.0", "0.5.0"]) {
      assert.match(result.body, new RegExp(`Changes in ${version.replaceAll(".", "\\.")}`));
    }
  });

  it("flags the pull request when only a release before the newest has manual steps", async () => {
    const result = await update({
      pin: pinned("0.2.0"),
      repo: REPO,
      api: fakeApi(["0.2.0", "0.3.0", "0.4.0"]),
    });
    assert.equal(result.title, "Update LGTMoose to 0.4.0 (manual steps)");
    assert.equal(result.pin.version, "0.4.0");
  });

  it("pins the newest release when nothing is pinned", async () => {
    const result = await update({
      pin: { version: null },
      repo: REPO,
      api: fakeApi(["0.2.0", "0.4.0"]),
    });
    assert.equal(result.pin.version, "0.4.0");
    assert.match(result.body, /from nothing \(not pinned yet\)/);
  });

  it("stops when the pinned release isn't listed", async () => {
    await assert.rejects(
      update({ pin: pinned("0.2.0"), repo: REPO, api: fakeApi(["0.3.0", "0.4.0"]) }),
      /v0\.2\.0 isn't among the newest releases/,
    );
  });

  it("stops when an image doesn't verify", async () => {
    await assert.rejects(
      update({
        pin: pinned("0.2.0"),
        repo: REPO,
        api: fakeApi(["0.2.0", "0.4.0"], { fail: "lgtmoose-sandbox" }),
      }),
      /no attestation/,
    );
  });

  it("stops when a release in between has a manifest it can't read", async () => {
    await assert.rejects(
      update({
        pin: pinned("0.2.0"),
        repo: REPO,
        api: fakeApi(["0.2.0", "0.3.0", "0.4.0"], {
          manifests: { "v0.3.0": { ...manifest("0.3.0"), schema: 2 } },
        }),
      }),
      /v0\.3\.0's release\.json has schema 2/,
    );
  });
});

describe("pullRequest", () => {
  it("links the release notes instead of copying them when the body would be too long", () => {
    const releases = ["0.3.0", "0.4.0"].map((version) => ({
      manifest: manifest(version),
      notes: "x".repeat(MAX_BODY),
      url: `https://github.com/${REPO}/releases/tag/v${version}`,
    }));
    const { body } = pullRequest({ from: "0.2.0", releases, pin: pinned("0.4.0"), repo: REPO });
    assert.ok(body.length <= MAX_BODY);
    assert.match(
      body,
      /See the \[release notes\]\(https:\/\/github\.com\/lgtmoose\/lgtmoose\/releases\/tag\/v0\.4\.0\)/,
    );
    assert.match(body, /Reviews read linked issues/);
  });
});
