import { VERIFY_ENVIRONMENT_LIMITS } from "@lgtmoose/config";
import { describe, expect, it } from "vitest";
import { checkVerifyVariables } from "./variables.js";

describe("checkVerifyVariables", () => {
  const many = (count: number, value = "1") =>
    Object.fromEntries(Array.from({ length: count }, (_, i) => [`V_${i}`, value]));

  it("takes variables within the limits", () => {
    expect(checkVerifyVariables({ A: "1", _b2: "" })).toBeUndefined();
    expect(checkVerifyVariables(many(VERIFY_ENVIRONMENT_LIMITS.variables))).toBeUndefined();
  });

  it("names the first problem as the CLI does, never a name or a value", () => {
    expect(checkVerifyVariables({})).toBe("No variables given.");
    expect(checkVerifyVariables({ "2FA": "hunter2" })).toBe(
      "A variable's name is letters, digits and underscores, not starting with a digit.",
    );
    expect(checkVerifyVariables(many(VERIFY_ENVIRONMENT_LIMITS.variables + 1))).toBe(
      "An environment holds at most 100 variables.",
    );
    expect(checkVerifyVariables(many(10, "x".repeat(4 * 1024)))).toBe(
      "The values take more than 32 KB.",
    );
  });
});
