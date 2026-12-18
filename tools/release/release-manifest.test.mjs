// Run with `node --test tools/release/release-manifest.test.mjs` (the release workflow does).
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { releaseManifest } from "./release-manifest.mjs";

const digest = (c) => `sha256:${c.repeat(64)}`;
const digests = {
  control: digest("a"),
  sandbox: digest("b"),
  egressProxy: digest("c"),
  verifyRunner: digest("d"),
};

const CHANGELOG = `# lgtmoose

## 0.3.0

### Minor Changes

- abc1234: The App reads issues.

  #### Manual steps

  Give the App **Issues: Read**.

### Patch Changes

- def5678: Fixes a thing.

## 0.2.0

### Patch Changes

- 0123456: Fixes another thing.
`;

describe("releaseManifest", () => {
  it("writes the version, tag, digests and manual steps", () => {
    assert.deepEqual(
      releaseManifest({ tag: "v0.3.0", owner: "lgtmoose", digests, changelog: CHANGELOG }),
      {
        schema: 1,
        version: "0.3.0",
        tag: "v0.3.0",
        registry: "ghcr.io/lgtmoose",
        images: digests,
        manualSteps: true,
        steps: [{ summary: "The App reads issues.", text: "Give the App **Issues: Read**." }],
      },
    );
  });

  it("says a release without manual steps has none", () => {
    const manifest = releaseManifest({
      tag: "v0.2.0",
      owner: "lgtmoose",
      digests,
      changelog: CHANGELOG,
    });
    assert.equal(manifest.manualSteps, false);
    assert.deepEqual(manifest.steps, []);
  });

  it("is plain JSON", () => {
    const manifest = releaseManifest({
      tag: "v0.3.0",
      owner: "lgtmoose",
      digests,
      changelog: CHANGELOG,
    });
    assert.deepEqual(JSON.parse(JSON.stringify(manifest)), manifest);
  });

  it("refuses a version the changelog has no section for", () => {
    assert.throws(
      () => releaseManifest({ tag: "v0.4.0", owner: "lgtmoose", digests, changelog: CHANGELOG }),
      /no "## 0\.4\.0" section/,
    );
  });

  it("refuses something that isn't a digest", () => {
    assert.throws(
      () =>
        releaseManifest({
          tag: "v0.3.0",
          owner: "lgtmoose",
          digests: { ...digests, control: "latest" },
          changelog: CHANGELOG,
        }),
      /control's digest/,
    );
  });
});
