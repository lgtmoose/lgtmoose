import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Harness, HarnessRunOptions } from "@lgtmoose/harness";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runVerifyPlan, screenScenariosByApp } from "./pipeline.js";
import { plannedScenariosByAppSchema } from "./workflow.js";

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

/**
 * A planner that names these tests, one scenario each, and writes `written` for verify runs, and
 * `byApp` for each app of `verify.apps`.
 */
function planner(tests: (string | undefined)[], written?: unknown, byApp?: unknown): Harness {
  return {
    id: "stub",
    run: async <T>(options: HarnessRunOptions<T>) => ({
      output: options.schema.parse({
        scenarios: tests.map(scenario),
        ...(written === undefined ? {} : { run_scenarios: written }),
        ...(byApp === undefined ? {} : { run_scenarios_by_app: byApp }),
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

describe("runVerifyPlan with verify.apps (NIC-1873)", () => {
  const written = (id: string) => ({
    reason: "The PR changes this page.",
    scenario: { id, title: "The page opens", steps: [{ action: "navigate", url: "/" }] },
  });

  it("screens each app's scenarios on its own, with the caps per app", async () => {
    const outcome = await runVerifyPlan(
      planner([undefined], undefined, {
        web: { scenarios: Array.from({ length: 9 }, (_, i) => written(`web-${i}`)) },
        api: {
          scenarios: [
            written("api-home"),
            { ...written("x"), scenario: { id: "x", title: "x", steps: [{ action: "run" }] } },
          ],
        },
      }),
      { index: 3, prompt: "plan" },
      { cwd: dir, model: "", timeoutMs: 1_000, runId: "r" },
    );
    expect(outcome.scenarios).toBeUndefined();
    const byApp = outcome.scenariosByApp ?? {};
    expect(Object.keys(byApp)).toEqual(["web", "api"]);
    expect(byApp.web?.document?.scenarios.map((s) => s.id)).toEqual(
      Array.from({ length: 8 }, (_, i) => `web-${i}`),
    );
    expect(byApp.web?.notes).toEqual(["Dropped 1 scenarios over the cap of 8."]);
    expect(byApp.api?.document?.scenarios.map((s) => s.id)).toEqual(["api-home"]);
    expect(byApp.api?.notes).toEqual([expect.stringMatching(/^Dropped scenario 2: /)]);
    // The sandbox's output takes it as it is.
    expect(plannedScenariosByAppSchema.parse(byApp)).toEqual(byApp);
  });

  it("screens each app's fills against that app's own sign-in names only (NIC-1885)", async () => {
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
      planner([undefined], undefined, {
        web: {
          scenarios: [
            login("own", "VERIFY_LOGIN_WEB_EMAIL"),
            login("other-app", "VERIFY_LOGIN_API_TOKEN"),
            written("web-home"),
          ],
        },
        api: { scenarios: [login("own", "VERIFY_LOGIN_API_TOKEN")] },
        docs: { scenarios: [written("docs-home"), login("none", "VERIFY_LOGIN_WEB_EMAIL")] },
      }),
      {
        index: 3,
        prompt: "plan",
        appLoginNames: {
          web: ["VERIFY_LOGIN_WEB_EMAIL"],
          api: ["VERIFY_LOGIN_API_TOKEN"],
        },
      },
      { cwd: dir, model: "", timeoutMs: 1_000, runId: "r" },
    );
    const byApp = outcome.scenariosByApp ?? {};
    // Format 2 for an app with names: its own name is kept, another app's is dropped.
    expect(byApp.web?.document).toEqual({
      version: 2,
      scenarios: [login("own", "VERIFY_LOGIN_WEB_EMAIL").scenario, written("web-home").scenario],
    });
    expect(byApp.web?.notes).toEqual([
      "Dropped scenario 2: step 2 fills from a variable that isn't one of the environment's sign-in variables.",
    ]);
    expect(byApp.api?.document).toEqual({
      version: 2,
      scenarios: [login("own", "VERIFY_LOGIN_API_TOKEN").scenario],
    });
    // Format 1 for an app without names, so no fill from the environment passes.
    expect(byApp.docs?.document).toEqual({
      version: 1,
      scenarios: [written("docs-home").scenario],
    });
    expect(byApp.docs?.notes).toEqual([expect.stringMatching(/^Dropped scenario 2: /)]);
    // The sandbox's output, and control's read-back, take format 2 documents per app.
    expect(plannedScenariosByAppSchema.parse(byApp)).toEqual(byApp);
  });

  it("reads an app's names as its own only: an inherited key gives none (NIC-1885)", () => {
    const one = {
      scenarios: [
        {
          reason: "r",
          scenario: {
            id: "x",
            title: "x",
            steps: [{ action: "fill", target: { label: "Email" }, fromEnv: "VERIFY_LOGIN_EMAIL" }],
          },
        },
      ],
    };
    const inherited = Object.create({ constructor: ["VERIFY_LOGIN_EMAIL"] }) as Record<
      string,
      string[]
    >;
    const screened = screenScenariosByApp({ constructor: one }, inherited);
    const own = new Map(Object.entries(screened ?? {}));
    expect(own.has("constructor")).toBe(true);
    expect(own.get("constructor")?.document).toBeUndefined();
    expect(screenScenariosByApp({ web: one })?.web?.document).toBeUndefined();
  });

  it("drops names that aren't app names, apps past the cap, and an answer that isn't an object", () => {
    const one = { scenarios: [written("home")] };
    // Parsed, as the model's answer is, so __proto__ is a key of its own.
    const screened = screenScenariosByApp(
      JSON.parse(
        JSON.stringify({ web: one, Web: one, "": one, "../x": one }).replace(
          /^\{/,
          `{"__proto__":${JSON.stringify(one)},`,
        ),
      ),
    );
    expect(Object.keys(screened ?? {})).toEqual(["web"]);
    const many = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`app-${i}`, one]));
    expect(Object.keys(screenScenariosByApp(many) ?? {})).toHaveLength(10);
    for (const raw of [null, [], "web", 1]) expect(screenScenariosByApp(raw)).toBeUndefined();
    // A name past the cap fails the sandbox's output schema.
    const eleven = Object.fromEntries(
      Array.from({ length: 11 }, (_, i) => [`app-${i}`, screenScenariosByApp({ web: one })?.web]),
    );
    expect(plannedScenariosByAppSchema.safeParse(eleven).success).toBe(false);
    expect(plannedScenariosByAppSchema.safeParse({ Web: eleven["app-0"] }).success).toBe(false);
  });
});
