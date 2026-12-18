// Your deployment's config. Replace it with the one `pnpm lgtmoose setup` wrote, and keep the
// `images` key below: it deploys the release pinned in lgtmoose-release.json, which the update
// workflow moves. The deploy workflow checks this repository out inside a checkout of LGTMoose,
// where `@lgtmoose/config` is installed (docs/deployment-repo.md).
import { defineConfig } from "@lgtmoose/config";
import release from "./lgtmoose-release.json" with { type: "json" };

export default defineConfig({
  region: "us-east-1",
  profile: "lean",
  // GitHub orgs or users whose repos may be reviewed.
  allowedOrgs: ["your-org"],
  providers: [{ id: "claude", harness: "claude-code", auth: "bedrock" }],
  images: {
    source: "release",
    registry: release.registry,
    version: release.version,
    digests: release.images,
  },
});
