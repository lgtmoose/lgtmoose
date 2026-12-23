import type { FileDiff } from "@lgtmoose/git";
import { checkChangedConfig } from "@lgtmoose/pipeline";
import { formatComment } from "@lgtmoose/poster";
import { expect, it } from "vitest";

/** The config check's finding on a new `.lgtmoose.yaml` with this text, as its comment. */
function commentOn(text: string): string {
  const lines = text.split("\n").map((line, i) => ({ kind: "add", text: line, newLine: i + 1 }));
  const file = { path: ".lgtmoose.yaml", status: "added", hunks: [{ lines }] };
  const [checked] = checkChangedConfig(file as unknown as FileDiff, text);
  if (checked === undefined) throw new Error("expected a finding");
  return formatComment(checked.finding);
}

it("escapes a rule in the review comment once, and not in its prompt for agents (NIC-2112)", () => {
  const comment = commentOn("review:\n  trigger: sometimes\n");
  expect(comment).toMatch(/- `review\.trigger`: Invalid option: expected one of .*[^\\]\\\|/);
  expect(comment).not.toContain("\\\\");
  const prompt = comment.slice(comment.indexOf("Prompt for AI agents"));
  expect(prompt).toMatch(/expected one of "\w+"\|"/);
  expect(comment).not.toContain("sometimes");
});

it("keeps a key from writing Markdown in the comment, and leaves a credential out", () => {
  const token = `ghp_${"aB3dE6gH9k".repeat(4)}`;
  const comment = commentOn(`"x\`\\n\\n@team <b>": 1\n${token}: 1\n`);
  expect(comment).toContain("- `x @team <b>`: unknown key");
  expect(comment).not.toContain(token.slice(0, 12));
});
