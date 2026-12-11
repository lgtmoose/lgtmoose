// Run with `node --test tools/coworker/check-scope.test.mjs` (the CI workflow does).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { changedPaths, check, isReviewerPath } from "./check-scope.mjs";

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
});

describe("changedPaths", () => {
  it("lists both paths of a move, so moving a reviewer file into the coworker fails", () => {
    const repo = mkdtempSync(join(tmpdir(), "coworker-scope-"));
    try {
      // Signing off: a contributor's global config may sign every commit.
      const git = (...args) =>
        execFileSync("git", ["-c", "commit.gpgsign=false", ...args], {
          cwd: repo,
          encoding: "utf8",
        });
      git("init", "-q", "-b", "main");
      git("config", "user.email", "test@example.com");
      git("config", "user.name", "test");
      mkdirSync(join(repo, "apps/control/src"), { recursive: true });
      writeFileSync(join(repo, "apps/control/src/util.ts"), "export const util = 1;\n");
      writeFileSync(join(repo, "apps/control/src/café.ts"), "export const cafe = 1;\n");
      git("add", ".");
      git("commit", "-q", "-m", "base");
      git("checkout", "-q", "-b", "move");
      mkdirSync(join(repo, "apps/coworker/src"), { recursive: true });
      git("mv", "apps/control/src/util.ts", "apps/coworker/src/util.ts");
      git("rm", "-q", "apps/control/src/café.ts");
      git("commit", "-q", "-m", "move");
      const changed = changedPaths("main", repo);
      assert.deepEqual(changed.sort(), [
        "apps/control/src/café.ts",
        "apps/control/src/util.ts",
        "apps/coworker/src/util.ts",
      ]);
      assert.equal(check(changed).length, 1);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});
