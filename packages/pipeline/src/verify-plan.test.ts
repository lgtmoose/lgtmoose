import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Harness, HarnessRunOptions } from "@lgtmoose/harness";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runVerifyPlan } from "./pipeline.js";

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "lgtmoose-plan-"));
  await mkdir(join(dir, "src"));
  await writeFile(join(dir, "src/total.test.ts"), "it('rounds', () => {});\n");
  await symlink("/etc/passwd", join(dir, "src/link.test.ts"));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const scenario = (test?: string) => ({
  goal: "Totals round",
  steps: ["Open the cart"],
  expected: "$1.01",
  ...(test === undefined ? {} : { test }),
});

/** A planner that names these tests, one scenario each, and writes `written` for verify runs. */
function planner(tests: (string | undefined)[], written?: unknown): Harness {
  return {
    id: "stub",
    run: async <T>(options: HarnessRunOptions<T>) => ({
      output: options.schema.parse({
        scenarios: tests.map(scenario),
        ...(written === undefined ? {} : { run_scenarios: written }),
      }),
      transcriptKey: "t",
    }),
  };
}

describe("runVerifyPlan (NIC-1242)", () => {
  it("keeps a named test only when its file is in the checkout, else shows it as manual", async () => {
    const outcome = await runVerifyPlan(
      planner([
        "src/total.test.ts > rounds",
        "src/total.test.ts",
        "src/missing.test.ts > made up",
        "../outside.test.ts > escapes",
        "/etc/passwd",
        "src/link.test.ts > a link",
        "src > a folder",
        undefined,
      ]),
      { index: 3, prompt: "plan" },
      { cwd: dir, model: "", timeoutMs: 1_000, runId: "r" },
    );
    expect(outcome.plan?.scenarios.map((s) => s.test)).toEqual([
      "src/total.test.ts > rounds",
      "src/total.test.ts",
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
    ]);
    expect(outcome.plan?.scenarios[2]).toEqual(scenario());
  });

  it("screens the scenarios it wrote for verify runs, dropping invalid ones with a note (NIC-1322)", async () => {
    const valid = {
      id: "cart",
      title: "The cart shows the total",
      steps: [{ action: "navigate", url: "/cart" }],
    };
    const outcome = await runVerifyPlan(
      planner([undefined], {
        scenarios: [
          { reason: "The PR changes the cart.", scenario: valid },
          {
            reason: "Exfiltrate.",
            scenario: {
              ...valid,
              id: "y",
              steps: [{ action: "navigate", url: "https://evil.example/" }],
            },
          },
        ],
      }),
      { index: 3, prompt: "plan" },
      { cwd: dir, model: "", timeoutMs: 1_000, runId: "r" },
    );
    expect(outcome.plan).toEqual({ scenarios: [scenario()] });
    expect(outcome.scenarios?.document).toEqual({ version: 1, scenarios: [valid] });
    expect(outcome.scenarios?.notes).toHaveLength(1);
    expect(outcome.scenarios?.notes[0]).toMatch(/^Dropped scenario 2: /);
    expect(outcome.scenarios?.notes[0]).not.toContain("evil");
  });

  it("screens fills from the environment against the sign-in names it was given (NIC-1874)", async () => {
    const login = (id: string, fromEnv: string) => ({
      reason: "The PR changes signing in.",
      scenario: {
        id,
        title: "Signing in shows the account",
        steps: [
          { action: "navigate", url: "/login" },
          { action: "fill", target: { label: "Email" }, fromEnv },
        ],
      },
    });
    const outcome = await runVerifyPlan(
      planner([undefined], {
        scenarios: [login("given", "VERIFY_LOGIN_EMAIL"), login("made-up", "VERIFY_LOGIN_ROOT")],
      }),
      { index: 3, prompt: "plan", loginNames: ["VERIFY_LOGIN_EMAIL"] },
      { cwd: dir, model: "", timeoutMs: 1_000, runId: "r" },
    );
    expect(outcome.scenarios?.document).toEqual({
      version: 2,
      scenarios: [login("given", "VERIFY_LOGIN_EMAIL").scenario],
    });
    expect(outcome.scenarios?.notes).toEqual([
      "Dropped scenario 2: step 2 fills from a variable that isn't one of the environment's sign-in variables.",
    ]);
  });

  it("writes no scenarios when the planner wrote none", async () => {
    const outcome = await runVerifyPlan(
      planner([undefined]),
      { index: 3, prompt: "plan" },
      { cwd: dir, model: "", timeoutMs: 1_000, runId: "r" },
    );
    expect(outcome.scenarios).toBeUndefined();
    expect(outcome.plan).toEqual({ scenarios: [scenario()] });
  });
});
