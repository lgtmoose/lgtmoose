// Run with `node --test tools/coworker/check-scope.test.mjs` (the CI workflow does).
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { check, isReviewerPath } from "./check-scope.mjs";

describe("isReviewerPath", () => {
  it("counts reviewer apps and packages", () => {
    assert.equal(isReviewerPath("apps/control/src/run.ts"), true);
    assert.equal(isReviewerPath("apps/gateway/package.json"), true);
    assert.equal(isReviewerPath("packages/harness/src/index.ts"), true);
  });

  it("leaves out the coworker, the shared config, infra and root files", () => {
    assert.equal(isReviewerPath("apps/coworker/src/worker-lambda.ts"), false);
    assert.equal(isReviewerPath("packages/config/src/deploy.ts"), false);
    assert.equal(isReviewerPath("infra/cdk/lib/app.ts"), false);
    assert.equal(isReviewerPath("pnpm-lock.yaml"), false);
    assert.equal(isReviewerPath("docs/configuration.md"), false);
  });
});

describe("check", () => {
  it("passes a pull request that doesn't touch the coworker", () => {
    assert.deepEqual(check(["packages/harness/src/index.ts", "apps/control/src/run.ts"]), []);
  });

  it("passes a coworker pull request that changes only shared paths", () => {
    assert.deepEqual(
      check([
        "apps/coworker/src/worker-lambda.ts",
        "packages/config/src/deploy.ts",
        "infra/cdk/lib/coworker-stack.ts",
        "pnpm-lock.yaml",
      ]),
      [],
    );
  });

  it("fails a coworker pull request that also changes the reviewer, and names the files", () => {
    const problems = check([
      "apps/coworker/src/worker-lambda.ts",
      "packages/harness/src/index.ts",
      "apps/control/src/run.ts",
    ]);
    assert.equal(problems.length, 1);
    assert.match(problems[0], /packages\/harness\/src\/index\.ts, apps\/control\/src\/run\.ts/);
  });

  it("counts a deleted coworker file as a coworker change", () => {
    assert.equal(check(["apps/coworker/src/old.ts", "packages/core/src/x.ts"]).length, 1);
  });
});
