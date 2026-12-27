import { describe, expect, it } from "vitest";
import { fullBeforeApprovalOf, largeLinesOf } from "./large-pr.js";

describe("when a large PR needs a full review (NIC-2610)", () => {
  it("goes by the repository, then the deployment, then always", () => {
    const own = { full_before_approval: "never", full_before_approval_lines: 400 } as const;
    const unset = { full_before_approval_lines: 400 };
    expect(fullBeforeApprovalOf(own, "always")).toBe("never");
    expect(fullBeforeApprovalOf(unset, "after_large_changes")).toBe("after_large_changes");
    expect(fullBeforeApprovalOf(unset, undefined)).toBe("always");
  });

  it("is never with never, or with a limit of 0 whatever the setting", () => {
    expect(largeLinesOf({ full_before_approval_lines: 400 }, "never")).toBe(0);
    for (const policy of ["always", "after_large_changes"] as const) {
      const review = { full_before_approval: policy };
      expect(largeLinesOf({ ...review, full_before_approval_lines: 400 }, "never")).toBe(400);
      expect(largeLinesOf({ ...review, full_before_approval_lines: 0 }, undefined)).toBe(0);
    }
  });
});
