import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Harness, HarnessRunOptions } from "@lgtmoose/harness";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  loadVerifyPlanScenarios,
  renderVerifyPlanMarkdown,
  runVerifyPlanScenarios,
  scorePlan,
  verifyPlanTotals,
  type VerifyPlanScenario,
} from "./verify-plan.js";

const SCENARIOS = fileURLToPath(new URL("../verify-plan", import.meta.url));

/**
 * A planner with no model that plans from the changed files its prompt lists: one scenario per
 * changed source file, its step naming the file, covered by an added test file when there is
 * one. `extra` adds steps of its own. It stands in for the model so CI checks the plumbing: the
 * prompt lists the change, the plan goes through the schema, and the scoring counts what's off.
 */
function stubPlanner(extra: { step?: string; test?: string } = {}): Harness & {
  prompts: string[];
} {
  const prompts: string[] = [];
  return {
    id: "stub-planner",
    prompts,
    run: async <T>(options: HarnessRunOptions<T>) => {
      prompts.push(options.prompt);
      const changed = [...options.prompt.matchAll(/^- (?:added|modified) "([^"]+)"$/gm)].map(
        (match) => match[1] ?? "",
      );
      const tests = changed.filter((path) => path.includes(".test."));
      const test =
        extra.test ?? (tests[0] === undefined ? undefined : `${tests[0]} > its first test`);
      const scenarios = changed
        .filter((path) => !path.includes(".test."))
        .map((path) => ({
          goal: `The change to ${path} works`,
          steps: [
            `Call the changed code in ${path}`,
            ...(extra.step === undefined ? [] : [extra.step]),
          ],
          expected: "It behaves as the pull request describes",
          ...(test === undefined ? {} : { test }),
        }));
      return {
        output: options.schema.parse({ scenarios }),
        transcriptKey: "stub",
        usage: { costUsd: 0 },
      };
    },
  };
}

describe("the verification plan scenarios", () => {
  let workRoot: string;
  let scenarios: VerifyPlanScenario[];

  beforeAll(async () => {
    workRoot = await mkdtemp(join(tmpdir(), "lgtmoose-verify-plan-evals-"));
    scenarios = await loadVerifyPlanScenarios(SCENARIOS);
  });

  afterAll(async () => {
    await rm(workRoot, { recursive: true, force: true });
  });

  it("has scenarios, each with behaviour to leave alone", () => {
    expect(scenarios.length).toBeGreaterThanOrEqual(3);
    expect(scenarios.every((scenario) => scenario.unrelated.length > 0)).toBe(true);
  });

  it("sends each change to the planner and scores an on-topic plan as on topic", async () => {
    const harness = stubPlanner();
    const scores = await runVerifyPlanScenarios(scenarios, {
      harness,
      model: "stub",
      timeoutMs: 5_000,
      workRoot,
    });
    expect(scores.map((score) => score.error)).toEqual(scenarios.map(() => undefined));
    expect(verifyPlanTotals(scores)).toMatchObject({
      scenarios: scenarios.length,
      onTopic: scenarios.length,
      offTopicSteps: 0,
    });
    // The prompt has the change, the conventions from the base, and only the changed files.
    const totals = harness.prompts.find((prompt) => prompt.includes("Round cart totals"));
    expect(totals).toContain('- modified "src/cart/total.ts"');
    expect(totals).toContain('- added "src/cart/total.test.ts"');
    expect(totals).toContain('<untrusted source="convention_file" path="AGENTS.md">');
    expect(totals).not.toContain("src/profile/name.ts");
    // The added test is named, and exists.
    expect(scores.find((score) => score.name === "totals-round-to-cents")?.covered).toBe(1);
    expect(renderVerifyPlanMarkdown(scores, "stub")).toContain("Off-topic steps: 0.");
  }, 120_000);

  it("counts a step about behaviour the PR didn't change, and drops a test that doesn't exist", async () => {
    const harness = stubPlanner({
      step: "Open the profile page and check the display name",
      test: "src/nowhere.test.ts > made up",
    });
    const scores = await runVerifyPlanScenarios(
      scenarios.filter((scenario) => scenario.name === "totals-round-to-cents"),
      { harness, model: "stub", timeoutMs: 5_000, workRoot },
    );
    expect(scores[0]).toMatchObject({
      offTopic: ["Open the profile page and check the display name"],
      covered: 0,
    });
    expect(verifyPlanTotals(scores)).toMatchObject({ onTopic: 0, offTopicSteps: 1 });
    expect(renderVerifyPlanMarkdown(scores, "stub")).toContain("**off topic: Open the profile");
  }, 60_000);

  it("scores a step that matches nothing changed as off topic", () => {
    const score = scorePlan(
      { name: "x", changed: ["total"], unrelated: [] },
      {
        scenarios: [{ goal: "g", steps: ["Check the total", "Restart the server"], expected: "e" }],
      },
    );
    expect(score.offTopic).toEqual(["Restart the server"]);
  });

  it("reads a generic step under its scenario's goal", () => {
    const score = scorePlan(
      { name: "x", changed: ["total"], unrelated: ["profile"] },
      {
        scenarios: [
          {
            goal: "The cart total rounds to cents",
            steps: ["Confirm the return value.", "Open the profile page."],
            expected: "e",
          },
          { goal: "The server restarts", steps: ["Confirm the return value."], expected: "e" },
        ],
      },
    );
    // On topic under the totals goal; off topic when the goal is off topic too, or the step
    // names behaviour the PR left alone.
    expect(score.offTopic).toEqual(["Open the profile page.", "Confirm the return value."]);
  });
});
