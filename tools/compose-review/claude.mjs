#!/usr/local/bin/node
// A stand-in for the Claude Code CLI, for the compose review job (run.sh). It calls no model. As
// the reviewer it reports each line marked BUG; for anything else it answers with the smallest
// value the asked-for schema allows, which confirms every finding it's asked to verify.
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const flag = (name) => process.argv[process.argv.indexOf(name) + 1];
if (process.argv.includes("--version")) {
  console.log("0.0.0 (stand-in)");
  process.exit(0);
}

const prompt = readFileSync(0, "utf8");
const schema = JSON.parse(flag("--json-schema"));
const session_id = flag(process.argv.includes("--resume") ? "--resume" : "--session-id");
const emit = (event) => console.log(JSON.stringify({ session_id, ...event }));

function smallest(type) {
  if (type.const !== undefined) return type.const;
  if (type.enum !== undefined) return type.enum[0];
  if (type.anyOf !== undefined) return smallest(type.anyOf[0]);
  if (type.type === "object") {
    const required = type.required ?? [];
    return Object.fromEntries(required.map((key) => [key, smallest(type.properties[key])]));
  }
  if (type.type === "array") {
    return Array.from({ length: type.minItems ?? 0 }, () => smallest(type.items));
  }
  if (type.type === "string") return "stand-in";
  if (type.type === "boolean") return true;
  return type.minimum ?? 1;
}

emit({ type: "system", subtype: "init", model: "stand-in", tools: [] });
const files = readdirSync("src").map((name) => `src/${name}`);
// The harness asks again when a reviewer has read nothing.
for (const file of files) {
  const input = { file_path: resolve(file) };
  emit({
    type: "assistant",
    message: { content: [{ type: "tool_use", id: "read", name: "Read", input }] },
  });
}
const answer = smallest(schema);
// A review's first turn only fills the prompt cache (SHARED_TURN_NOTE in packages/harness).
if (schema.properties.findings !== undefined && !prompt.includes("Do not review yet.")) {
  // Longer than the minute between the runner's clean-up passes, so that at least one runs while
  // this sandbox does: one that removes a live review's sandbox fails the job.
  await sleep(65_000);
  answer.findings = files.flatMap((path) =>
    readFileSync(path, "utf8")
      .split("\n")
      .flatMap((evidence, index) => (evidence.includes("BUG") ? [{ path, evidence, index }] : []))
      .map(({ index, ...found }) => ({
        ...found,
        line: index + 1,
        side: "RIGHT",
        rule_category: "correctness",
        severity: "should_fix",
        title: "Division by zero",
        body: "The divisor can be zero.",
      })),
  );
}
if (schema.properties.verdicts !== undefined) {
  // The review has one finding, and the verifier's prompt numbers them from F1.
  answer.verdicts = [{ ...smallest(schema.properties.verdicts.items), id: "F1" }];
}
emit({
  type: "result",
  subtype: "success",
  is_error: false,
  total_cost_usd: 0,
  usage: { input_tokens: 1000, output_tokens: 100 },
  structured_output: answer,
  result: JSON.stringify(answer),
});
