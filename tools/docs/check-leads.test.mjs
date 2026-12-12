import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { checkLeads, extractLead, MAX_LEAD_CHARS, MIN_LEAD_CHARS } from "./check-leads.mjs";

test("extracts plain-text opening paragraph and rejects missing leads before subheadings", () => {
  assert.equal(extractLead("# Title\n\n## Section\n\nBody.\n"), "");
  assert.equal(
    extractLead("# Title\n\nSee [`foo`](bar.md) and **bold** text.\n\nMore.\n"),
    "See foo and bold text.",
  );
  assert.equal(
    extractLead("---\ntitle: X\n---\n\n<!-- note -->\n\n# Title\n\nLead paragraph here.\n"),
    "Lead paragraph here.",
  );
});

test("reports leads shorter than 140 or longer than 160 characters", () => {
  const dir = mkdtempSync(join(tmpdir(), "docs-leads-"));
  writeFileSync(join(dir, "good.md"), `# Good\n\n${"a".repeat(MIN_LEAD_CHARS)}\n`);
  writeFileSync(join(dir, "short.md"), `# Short\n\n${"a".repeat(MIN_LEAD_CHARS - 1)}\n`);
  writeFileSync(join(dir, "long.md"), `# Long\n\n${"a".repeat(MAX_LEAD_CHARS + 1)}\n`);
  const problems = checkLeads(dir);
  assert.equal(problems.length, 2);
  assert.match(problems[0] ?? "", /^long\.md: lead is 161 chars/);
  assert.match(problems[1] ?? "", /^short\.md: lead is 139 chars/);
});
