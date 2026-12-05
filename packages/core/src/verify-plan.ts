import { z } from "zod";

/**
 * What the verification planner returns for a pull request (NIC-1242): a few scenarios a person
 * or a coding agent can run to confirm the change works, each a goal, steps and the expected
 * result, marked as covered by an existing test or as manual. It's model output over the PR's
 * code and untrusted text, so it's advice only: the summary shows it as a plan, never as a
 * result, and it never feeds into the decision.
 *
 * Field names are snake_case like the finding's, and each has a description the model sees.
 */
export const VERIFY_PLAN_LIMITS = {
  /** The planner is asked for three to eight; fewer only when the change has fewer behaviours. */
  scenarios: 8,
  steps: 8,
  goal: 200,
  step: 300,
  expected: 300,
  test: 200,
} as const;

export const verifyScenarioSchema = z
  .object({
    goal: z
      .string()
      .min(1)
      .max(VERIFY_PLAN_LIMITS.goal)
      .describe("What this scenario confirms, in one short plain sentence."),
    steps: z
      .array(z.string().min(1).max(VERIFY_PLAN_LIMITS.step))
      .min(1)
      .max(VERIFY_PLAN_LIMITS.steps)
      .describe(
        `What to do, in order, at most ${VERIFY_PLAN_LIMITS.steps} steps. Each one exercises behaviour the pull request changed. Plain text: no @-mentions, no links.`,
      ),
    expected: z
      .string()
      .min(1)
      .max(VERIFY_PLAN_LIMITS.expected)
      .describe("What the person should see when the change works."),
    test: z
      .string()
      .min(1)
      .max(VERIFY_PLAN_LIMITS.test)
      .optional()
      .describe(
        "The existing test that already checks this scenario, as path > test name (for example src/cart.test.ts > rounds totals to cents). Only a test you read in the checkout. Leave out when no existing test does: the scenario is then manual.",
      ),
  })
  .strict();

export type VerifyScenario = z.infer<typeof verifyScenarioSchema>;

export const verifyPlanSchema = z
  .object({
    scenarios: z
      .array(verifyScenarioSchema)
      .min(1)
      .max(VERIFY_PLAN_LIMITS.scenarios)
      .describe(
        `Three to ${VERIFY_PLAN_LIMITS.scenarios} scenarios, most important first. Fewer only when the pull request changes fewer behaviours than that: never pad.`,
      ),
  })
  .strict();

export type VerifyPlan = z.infer<typeof verifyPlanSchema>;
