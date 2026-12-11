#!/usr/bin/env node
// The coworker scope gate for pull requests (.github/workflows/ci.yml, NIC-1490). The coworker is
// built beside the reviewer, so a pull request that changes apps/coworker must not also change a
// reviewer app or package: a reviewer change goes in its own pull request, reviewed as one.
//
// Shared paths are allowed: packages/config (the deploy settings, the coworker's included) and
// infra/, whose CDK test checks that the reviewer's stacks synthesize the same with the coworker
// on. Root files, docs and changesets are allowed too.
//
//   node tools/coworker/check-scope.mjs <base-ref>   check the changes since <base-ref>
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

/** The coworker's own code. */
const COWORKER = /^apps\/coworker\//;

/** Workspace packages the reviewer and the coworker both change. */
const SHARED_PACKAGES = new Set(["config"]);

/**
 * Whether a path is in a reviewer app or package: any app but the coworker, and any package but
 * the shared ones.
 */
export function isReviewerPath(path) {
  const app = /^apps\/([^/]+)\//.exec(path);
  if (app !== null) return app[1] !== "coworker";
  const pkg = /^packages\/([^/]+)\//.exec(path);
  return pkg !== null && !SHARED_PACKAGES.has(pkg[1]);
}

/** The gate's problems for a pull request, given the paths it changes. None means it passes. */
export function check(changed) {
  if (!changed.some((path) => COWORKER.test(path))) return [];
  const reviewer = changed.filter(isReviewerPath);
  if (reviewer.length === 0) return [];
  return [
    `This pull request changes apps/coworker and also the reviewer: ${reviewer.join(", ")}. ` +
      "Move the reviewer change to its own pull request, so it's reviewed as a reviewer change.",
  ];
}

/**
 * The paths changed since `base`, in the repository at `cwd`. A move lists both its paths
 * (`--no-renames`), so a file moved out of a reviewer app counts as a change to that app. Paths
 * come NUL-separated and unquoted (`-z`), so a name with unusual characters still matches.
 */
export function changedPaths(base, cwd = process.cwd()) {
  return execFileSync("git", ["diff", "--name-only", "--no-renames", "-z", `${base}...HEAD`], {
    cwd,
    encoding: "utf8",
  })
    .split("\0")
    .filter((line) => line !== "");
}

function main(base) {
  if (base === undefined) throw new Error("Usage: check-scope.mjs <base-ref>");
  const problems = check(changedPaths(base));
  if (problems.length > 0) {
    for (const problem of problems) console.error(`::error::${problem}`);
    process.exitCode = 1;
    return;
  }
  console.log("The coworker's changes leave the reviewer alone.");
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main(process.argv[2]);
