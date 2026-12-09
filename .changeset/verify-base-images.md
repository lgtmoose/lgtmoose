---
"lgtmoose": minor
---

Verify runs start the app in a base image the deployment approves. `verify.images` in `lgtmoose.config.ts` lists them by name, each an ECR Public reference pinned by digest, pulled through an ECR pull-through cache; a repository's `verify.image` names one, and `verify.start` is required. Deploy makes one runner task definition per image, with three containers, run as the repository's own runner role: one reads the environment and fetches the checkout and the input, the app runs in the base image as uid 10001 without the presigned URLs, and the executor drives the scenarios and uploads the result. The Workflow stack's `VerifyRunnerTaskDefinitionArn` output becomes `VerifyRunTaskDefinitionArns`. A release now publishes the `lgtmoose-verify-runner` image, so verify runs work with `images.source: "release"` when `images.digests.verifyRunner` is given.
