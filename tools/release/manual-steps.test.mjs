// Run with `node --test tools/release/manual-steps.test.mjs` (the release workflow does).
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { changelogManualSteps, changesetManualSteps } from "./manual-steps.mjs";

describe("changesetManualSteps", () => {
  it("is undefined for a changeset without manual steps", () => {
    assert.equal(changesetManualSteps("\nAdds a thing.\n", true), undefined);
    assert.equal(changesetManualSteps("", false), undefined);
  });

  it("takes everything after the heading", () => {
    assert.equal(
      changesetManualSteps(
        "\nThe App reads issues.\n\n#### Manual steps\n\nGive the App **Issues: Read**.\n\n```sql\nSELECT 1;\n```\n",
        true,
      ),
      "Give the App **Issues: Read**.\n\n```sql\nSELECT 1;\n```",
    );
  });

  it("refuses an empty section", () => {
    assert.throws(
      () => changesetManualSteps("\nAdds a thing.\n\n#### Manual steps\n\n  \n", true),
      /empty "#### Manual steps" section/,
    );
  });

  it("refuses a heading written another way", () => {
    for (const heading of [
      "### Manual steps",
      "## manual steps",
      "#### Manual Steps:",
      "# Manual-step",
      "  #### Manual steps",
      "Manual steps:",
      "Manual Steps:",
      "**Manual steps**",
      "**Manual steps:**",
      "#### Manual upgrade steps",
      "#### Manual steps required",
    ]) {
      assert.throws(
        () => changesetManualSteps(`\nAdds a thing.\n\n${heading}\n\nDo it.\n`, true),
        /write the heading as "#### Manual steps"/,
        heading,
      );
    }
  });

  it("refuses two sections", () => {
    assert.throws(
      () =>
        changesetManualSteps(
          "\nAdds a thing.\n\n#### Manual steps\n\nOne.\n\n#### Manual steps\n\nTwo.\n",
          true,
        ),
      /more than one/,
    );
  });

  it("refuses steps before the summary, or in a changeset that bumps nothing", () => {
    assert.throws(
      () => changesetManualSteps("\n#### Manual steps\n\nDo it.\n", true),
      /summary first/,
    );
    assert.throws(
      () => changesetManualSteps("\nAdds a thing.\n\n#### Manual steps\n\nDo it.\n", false),
      /bumps nothing/,
    );
  });
});

// As `changeset version` writes entries (@changesets/changelog-git): the first line after
// `- <commit>: `, the rest indented by two spaces, blank lines as two spaces or, once prettier
// has run, empty.
const SECTION = [
  "### Minor Changes",
  "",
  "- abcdef1: The App reads issues.",
  "  ",
  "  #### Manual steps",
  "  ",
  "  Give the App **Issues: Read**:",
  "",
  "  - Open its settings.",
  "  - Save.",
  "- 1234567: Adds a thing.",
  "",
  "  More about it.",
  "",
  "### Patch Changes",
  "",
  "- Runs the migration.",
  "",
  "  #### Manual steps",
  "",
  "  ```sql",
  "  SELECT 1;",
  "  ```",
].join("\n");

describe("changelogManualSteps", () => {
  it("reads each entry's steps, in changelog order", () => {
    assert.deepEqual(changelogManualSteps(SECTION), [
      {
        summary: "The App reads issues.",
        text: "Give the App **Issues: Read**:\n\n- Open its settings.\n- Save.",
      },
      { summary: "Runs the migration.", text: "```sql\nSELECT 1;\n```" },
    ]);
  });

  it("is empty for a section without manual steps", () => {
    assert.deepEqual(
      changelogManualSteps("### Patch Changes\n\n- abcdef1: Fixes it.\n\n  More.\n"),
      [],
    );
  });

  it("reads a changelog with CRLF line endings", () => {
    assert.deepEqual(changelogManualSteps(SECTION.replaceAll("\n", "\r\n")), [
      {
        summary: "The App reads issues.",
        text: "Give the App **Issues: Read**:\n\n- Open its settings.\n- Save.",
      },
      { summary: "Runs the migration.", text: "```sql\nSELECT 1;\n```" },
    ]);
  });

  it("refuses a heading it can't read as an entry's steps", () => {
    for (const section of [
      "#### Manual steps\n\n  Do it.\n",
      "- abcdef1: Fixes it.\n\n    #### Manual steps\n\n    Do it.\n",
      "* abcdef1: Fixes it.\n\n  #### Manual steps\n\n  Do it.\n",
      "1. abcdef1: Fixes it.\n\n   #### Manual steps\n\n   Do it.\n",
      "- abcdef1: Fixes it.\n\n  #### Manual Steps\n\n  Do it.\n",
      "- abcdef1: Fixes it.\n\n  **Manual steps:**\n\n  Do it.\n",
      "- abcdef1: Fixes it.\n\n  #### Manual steps\n\n  One.\n\n  #### Manual steps\n\n  Two.\n",
    ]) {
      assert.throws(
        () => changelogManualSteps(section),
        /look like a manual steps heading/,
        section,
      );
    }
  });

  it("refuses an entry with empty manual steps", () => {
    assert.throws(
      () =>
        changelogManualSteps("- abcdef1: Fixes it.\n\n  #### Manual steps\n\n- 1234567: Next.\n"),
      /"Fixes it\." has empty manual steps/,
    );
  });

  it("leaves prose that mentions manual steps alone", () => {
    assert.deepEqual(changelogManualSteps("- abcdef1: No manual steps are needed for this.\n"), []);
  });
});
