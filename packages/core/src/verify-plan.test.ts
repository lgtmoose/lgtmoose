import { describe, expect, it } from "vitest";
import { VERIFY_PLAN_LIMITS, verifyPlanSchema } from "./verify-plan.js";

const scenario = {
  goal: "Totals round to cents",
  steps: ["Add an item at $1.005", "Open the cart"],
  expected: "The total reads $1.01",
};

describe("the verification plan", () => {
  it("takes scenarios with or without an existing test", () => {
    const plan = { scenarios: [scenario, { ...scenario, test: "src/cart.test.ts > rounds" }] };
    expect(verifyPlanSchema.parse(plan)).toEqual(plan);
  });

  it("caps how many scenarios and steps a plan has, and how long each is", () => {
    const many = Array.from({ length: VERIFY_PLAN_LIMITS.scenarios + 1 }, () => scenario);
    expect(verifyPlanSchema.safeParse({ scenarios: many }).success).toBe(false);
    expect(verifyPlanSchema.safeParse({ scenarios: [] }).success).toBe(false);
    const steps = Array.from({ length: VERIFY_PLAN_LIMITS.steps + 1 }, () => "Click");
    expect(verifyPlanSchema.safeParse({ scenarios: [{ ...scenario, steps }] }).success).toBe(false);
    const long = "x".repeat(VERIFY_PLAN_LIMITS.step + 1);
    expect(
      verifyPlanSchema.safeParse({ scenarios: [{ ...scenario, steps: [long] }] }).success,
    ).toBe(false);
  });

  it("refuses fields the planner can't set", () => {
    expect(verifyPlanSchema.safeParse({ scenarios: [scenario], approve: true }).success).toBe(
      false,
    );
    expect(verifyPlanSchema.safeParse({ scenarios: [{ ...scenario, passed: true }] }).success).toBe(
      false,
    );
  });
});
