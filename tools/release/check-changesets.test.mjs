// Run with `node --test tools/release/check-changesets.test.mjs` (the release workflow does).
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { bumpedPackages, changesetBody, check, isChangeset } from "./check-changesets.mjs";

const files = (map) => (path) => {
  if (!(path in map)) throw new Error(`no file ${path}`);
  return map[path];
};

describe("isChangeset", () => {
  it("takes markdown files in .changeset, apart from its README", () => {
    assert.equal(isChangeset(".changeset/brave-owls-sing.md"), true);
    assert.equal(isChangeset(".changeset/README.md"), false);
    assert.equal(isChangeset(".changeset/config.json"), false);
    assert.equal(isChangeset("docs/releasing.md"), false);
  });
});

describe("bumpedPackages", () => {
  it("reads the packages a changeset bumps", () => {
    assert.deepEqual(bumpedPackages('---\n"lgtmoose": minor\n---\n\nAdds a thing.\n'), [
      "lgtmoose",
    ]);
    assert.deepEqual(bumpedPackages("---\nlgtmoose: patch\n'@lgtmoose/core': major\n---\n"), [
      "lgtmoose",
      "@lgtmoose/core",
    ]);
  });

  it("reads an empty changeset as bumping nothing", () => {
    assert.deepEqual(bumpedPackages("---\n---\n"), []);
  });

  it("reads the empty changeset `pnpm changeset --empty` writes as bumping nothing", () => {
    assert.deepEqual(bumpedPackages("---\n{}\n---\n"), []);
    assert.deepEqual(bumpedPackages("---\r\n{}\r\n---\r\n"), []);
  });

  it("refuses a file without front matter, or with an odd line", () => {
    assert.throws(() => bumpedPackages("Adds a thing.\n"), /no front matter/);
    assert.throws(() => bumpedPackages("---\nlgtmoose: huge\n---\n"), /isn't/);
    assert.throws(() => bumpedPackages("---\n{}\nlgtmoose: patch\n---\n"), /isn't/);
    assert.throws(() => bumpedPackages('---\n{ "lgtmoose": patch }\n---\n'), /isn't/);
  });
});

describe("changesetBody", () => {
  it("is what follows the front matter", () => {
    assert.equal(
      changesetBody('---\n"lgtmoose": minor\n---\n\nAdds a thing.\n'),
      "\n\nAdds a thing.\n",
    );
    assert.equal(changesetBody("---\n---\n"), "\n");
  });
});

describe("check", () => {
  it("passes a code change with a changeset for lgtmoose", () => {
    const problems = check(
      ["apps/cli/src/cli.ts", ".changeset/brave-owls-sing.md"],
      files({ ".changeset/brave-owls-sing.md": '---\n"lgtmoose": patch\n---\n\nFixes it.\n' }),
    );
    assert.deepEqual(problems, []);
  });

  it("passes a code change with an empty changeset", () => {
    const problems = check(
      ["packages/core/src/index.ts", ".changeset/quiet-cats.md"],
      files({ ".changeset/quiet-cats.md": "---\n---\n" }),
    );
    assert.deepEqual(problems, []);
  });

  it("passes a code change with the empty changeset `pnpm changeset --empty` writes", () => {
    const problems = check(
      ["packages/core/src/index.ts", ".changeset/fresh-rockets-throw.md"],
      files({ ".changeset/fresh-rockets-throw.md": "---\n{}\n---\n" }),
    );
    assert.deepEqual(problems, []);
  });

  it("fails a code change without a changeset", () => {
    const problems = check(["infra/cdk/lib/app.ts"], files({}));
    assert.equal(problems.length, 1);
    assert.match(problems[0], /adds no changeset/);
  });

  it("passes a change outside the code without one", () => {
    assert.deepEqual(
      check(["docs/costs.md", ".github/workflows/ci.yml", "README.md"], files({})),
      [],
    );
  });

  it("fails a changeset that bumps another package", () => {
    const problems = check(
      ["packages/core/src/index.ts", ".changeset/odd.md"],
      files({ ".changeset/odd.md": '---\n"@lgtmoose/core": minor\n---\n\nChanges core.\n' }),
    );
    assert.equal(problems.length, 1);
    assert.match(problems[0], /bumps @lgtmoose\/core/);
  });

  it("fails a changeset without front matter", () => {
    const problems = check(
      ["apps/cli/src/cli.ts", ".changeset/broken.md"],
      files({ ".changeset/broken.md": "Just text.\n" }),
    );
    assert.match(problems[0], /no front matter/);
  });

  it("passes a changeset with manual steps", () => {
    const problems = check(
      ["apps/cli/src/cli.ts", ".changeset/steps.md"],
      files({
        ".changeset/steps.md":
          '---\n"lgtmoose": minor\n---\n\nThe App reads issues.\n\n#### Manual steps\n\nGive the App Issues: Read.\n',
      }),
    );
    assert.deepEqual(problems, []);
  });

  it("fails a changeset with an empty or misspelt manual steps section", () => {
    const problems = check(
      ["apps/cli/src/cli.ts", ".changeset/empty.md", ".changeset/odd.md"],
      files({
        ".changeset/empty.md": '---\n"lgtmoose": patch\n---\n\nFixes it.\n\n#### Manual steps\n',
        ".changeset/odd.md":
          '---\n"lgtmoose": patch\n---\n\nFixes it.\n\n## Manual steps\n\nDo it.\n',
      }),
    );
    assert.equal(problems.length, 2);
    assert.match(
      problems[0],
      /^\.changeset\/empty\.md has an empty "#### Manual steps" section\.$/,
    );
    assert.match(
      problems[1],
      /^\.changeset\/odd\.md has "## Manual steps": write the heading as "#### Manual steps", with no indent\.$/,
    );
  });

  it("fails manual steps in an empty changeset", () => {
    const problems = check(
      ["apps/cli/src/cli.ts", ".changeset/quiet.md"],
      files({ ".changeset/quiet.md": "---\n---\n\nNothing.\n\n#### Manual steps\n\nDo it.\n" }),
    );
    assert.match(problems[0], /bumps nothing/);
  });

  it("fails manual steps in a `pnpm changeset --empty` changeset", () => {
    const problems = check(
      ["apps/cli/src/cli.ts", ".changeset/quiet.md"],
      files({ ".changeset/quiet.md": "---\n{}\n---\n\nNothing.\n\n#### Manual steps\n\nDo it.\n" }),
    );
    assert.match(problems[0], /bumps nothing/);
  });
});
