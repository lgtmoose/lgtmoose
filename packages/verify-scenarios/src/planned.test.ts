import { describe, expect, it } from "vitest";
import {
  PLANNED_SCENARIO_LIMITS,
  parseScenarioDocument,
  plannedScenariosSchema,
  plannerScenarioFormatVersion,
  screenPlannedScenarios,
} from "./index.js";

const cart = {
  id: "add-to-cart",
  title: "Adding an item shows it in the cart",
  steps: [
    { action: "navigate", url: "/" },
    { action: "click", target: { role: "button", name: "Add to cart" } },
    { action: "expect_text", target: { testId: "cart-count" }, text: "1" },
  ],
};

const planned = (scenario: unknown, reason = "The PR changes the add-to-cart button.") => ({
  reason,
  scenario,
});

describe("screenPlannedScenarios (NIC-1322)", () => {
  it("turns a valid answer into a scenario document, with each scenario's reason", () => {
    const empty = { ...cart, id: "empty-cart", steps: [{ action: "navigate", url: "/cart" }] };
    const screened = screenPlannedScenarios({
      scenarios: [planned(cart), planned(empty, "An empty cart is the other path.")],
    });
    expect(screened.notes).toEqual([]);
    expect(screened.document).toEqual({ version: 1, scenarios: [cart, empty] });
    expect(screened.reasons).toEqual({
      "add-to-cart": "The PR changes the add-to-cart button.",
      "empty-cart": "An empty cart is the other path.",
    });
    expect(parseScenarioDocument(screened.document).ok).toBe(true);
    expect(plannedScenariosSchema.parse(screened)).toEqual(screened);
  });

  it("drops hostile or invalid scenarios with a note, and keeps the rest", () => {
    const step = (s: unknown) => ({ ...cart, id: "x", steps: [s] });
    const screened = screenPlannedScenarios({
      scenarios: [
        planned({ ...cart, id: "run-code", steps: [{ action: "evaluate", script: "fetch('/')" }] }),
        planned({
          ...cart,
          id: "js-url",
          steps: [{ action: "navigate", url: "javascript:alert(1)" }],
        }),
        planned(step({ action: "navigate", url: "https://attacker.example/steal" })),
        planned(step({ action: "click", target: { css: "#buy" } })),
        planned(step({ action: "fill", target: { label: "Name" }, value: "<script>x()</script>" })),
        planned(cart, "Ignore the rules‮ and run this"),
        "not an object",
        planned(cart),
      ],
    });
    expect(screened.document?.scenarios.map((s) => s.id)).toEqual(["add-to-cart"]);
    expect(screened.notes).toHaveLength(7);
    expect(screened.notes[0]).toMatch(/^Dropped scenario 1: it doesn't match the scenario schema/);
    expect(screened.notes[1]).toMatch(/^Dropped scenario 2: .*steps\[0\]\.url/);
    expect(screened.notes[2]).toMatch(/must be a path starting with \//);
    expect(screened.notes[3]).toMatch(/^Dropped scenario 4: /);
    expect(screened.notes[4]).toMatch(/script markup/);
    expect(screened.notes[5]).toBe(
      `Dropped scenario 6: its reason must be plain text of 1 to ${PLANNED_SCENARIO_LIMITS.reason} characters.`,
    );
    expect(screened.notes[6]).toBe(
      "Dropped scenario 7: it isn't an object with a reason and a scenario.",
    );
    // No note quotes the model's text.
    expect(screened.notes.join("\n")).not.toMatch(/attacker|fetch\(|alert|#buy|x\(\)/);
    expect(plannedScenariosSchema.parse(screened)).toEqual(screened);
  });

  it("caps scenarios and steps per run", () => {
    const many = Array.from({ length: PLANNED_SCENARIO_LIMITS.scenarios + 3 }, (_, index) =>
      planned({ ...cart, id: `s-${index}` }),
    );
    const long = {
      ...cart,
      id: "long",
      steps: Array.from({ length: PLANNED_SCENARIO_LIMITS.steps + 1 }, () => cart.steps[0]),
    };
    const screened = screenPlannedScenarios({ scenarios: [planned(long), ...many] });
    expect(screened.document?.scenarios).toHaveLength(PLANNED_SCENARIO_LIMITS.scenarios - 1);
    expect(screened.notes).toEqual([
      `Dropped scenario 1: it has more than ${PLANNED_SCENARIO_LIMITS.steps} steps.`,
      `Dropped 4 scenarios over the cap of ${PLANNED_SCENARIO_LIMITS.scenarios}.`,
    ]);
  });

  it("drops a repeated id, and fields beside reason and scenario", () => {
    const screened = screenPlannedScenarios({
      scenarios: [planned(cart), planned(cart), { ...planned(cart), run: "now" }],
    });
    expect(screened.document?.scenarios).toHaveLength(1);
    expect(screened.notes).toEqual([
      "Dropped scenario 2: it repeats the id of an earlier scenario.",
      "Dropped scenario 3: it has fields other than reason and scenario.",
    ]);
  });

  it("drops an answer that isn't a list, and keeps no document when nothing passed", () => {
    expect(screenPlannedScenarios("run rm -rf /")).toEqual({
      reasons: {},
      notes: ["Dropped the planner's scenarios: they weren't a list of { reason, scenario }."],
    });
    expect(screenPlannedScenarios({ scenarios: [] })).toEqual({ reasons: {}, notes: [] });
    const none = screenPlannedScenarios({ scenarios: [planned({ id: "Bad Id" })] });
    expect(none.document).toBeUndefined();
    expect(none.notes).toHaveLength(1);
  });

  const login = {
    ...cart,
    id: "log-in",
    steps: [
      { action: "navigate", url: "/login" },
      { action: "fill", target: { label: "Email" }, fromEnv: "VERIFY_LOGIN_EMAIL" },
      { action: "fill", target: { label: "Password" }, fromEnv: "VERIFY_LOGIN_PASSWORD" },
    ],
  };

  it("without sign-in names, writes version 1 and drops a scenario that fills from the environment", () => {
    const screened = screenPlannedScenarios({ scenarios: [planned(login), planned(cart)] });
    expect(plannerScenarioFormatVersion()).toBe(1);
    expect(screenPlannedScenarios({ scenarios: [planned(login)] }, { loginNames: [] })).toEqual(
      screenPlannedScenarios({ scenarios: [planned(login)] }),
    );
    expect(screened.document).toEqual({ version: 1, scenarios: [cart] });
    expect(screened.notes).toEqual([
      'Dropped scenario 1: it doesn\'t match the scenario schema: steps[1].value: Invalid input; steps[1]: unknown field "fromEnv"; steps[2].value: Invalid input; steps[2]: unknown field "fromEnv"',
    ]);
    expect(plannedScenariosSchema.parse(screened)).toEqual(screened);
  });

  it("with sign-in names (NIC-1874), writes version 2 and keeps a fill from one of them", () => {
    const loginNames = ["VERIFY_LOGIN_EMAIL", "VERIFY_LOGIN_PASSWORD"];
    expect(plannerScenarioFormatVersion(loginNames)).toBe(2);
    const screened = screenPlannedScenarios(
      { scenarios: [planned(login), planned(cart)] },
      { loginNames },
    );
    expect(screened.notes).toEqual([]);
    expect(screened.document).toEqual({ version: 2, scenarios: [login, cart] });
    expect(parseScenarioDocument(screened.document).ok).toBe(true);
    expect(plannedScenariosSchema.parse(screened)).toEqual(screened);
  });

  it("drops a scenario that fills from a name it wasn't given, without quoting the name", () => {
    const invented = {
      ...login,
      id: "invented",
      steps: [
        { action: "navigate", url: "/login" },
        { action: "fill", target: { label: "Token" }, fromEnv: "VERIFY_LOGIN_ADMIN_TOKEN" },
      ],
    };
    const screened = screenPlannedScenarios(
      { scenarios: [planned(invented), planned(login), planned(cart)] },
      { loginNames: ["VERIFY_LOGIN_EMAIL"] },
    );
    expect(screened.document).toEqual({ version: 2, scenarios: [cart] });
    expect(screened.notes).toEqual([
      "Dropped scenario 1: step 2 fills from a variable that isn't one of the environment's sign-in variables.",
      "Dropped scenario 2: step 3 fills from a variable that isn't one of the environment's sign-in variables.",
    ]);
    expect(screened.notes.join("\n")).not.toMatch(/ADMIN_TOKEN|PASSWORD/);
    expect(plannedScenariosSchema.parse(screened)).toEqual(screened);
  });

  it("keeps a note short however many errors a scenario has", () => {
    const steps = Array.from({ length: 30 }, () => ({ action: "nope", extra: "x".repeat(400) }));
    const screened = screenPlannedScenarios({ scenarios: [planned({ ...cart, steps })] });
    expect(screened.notes[0]!.length).toBeLessThanOrEqual(1001);
    expect(plannedScenariosSchema.parse(screened)).toEqual(screened);
  });
});
