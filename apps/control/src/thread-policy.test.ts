import { describe, expect, it, vi } from "vitest";
import {
  authorMayClear,
  declineHint,
  declineStanding,
  needsTrustedResolver,
  resolutionHeld,
  toPermission,
} from "./thread-policy.js";

const blocking = { severity: "blocking" as const, ruleCategory: "correctness" };
const shouldFix = { severity: "should_fix" as const, ruleCategory: "correctness" };
const protectedNit = { severity: "nit" as const, ruleCategory: "tenant_scoping" };

describe("needsTrustedResolver", () => {
  it("covers blocking findings and protected categories only", () => {
    expect(needsTrustedResolver(blocking)).toBe(true);
    expect(needsTrustedResolver(protectedNit)).toBe(true);
    expect(needsTrustedResolver(shouldFix)).toBe(false);
  });
});

describe("resolutionHeld", () => {
  it("holds the PR's author resolving a blocking finding, without asking GitHub", async () => {
    const permission = vi.fn(async () => "admin" as const);
    expect(await resolutionHeld(blocking, "Dev", "dev", permission)).toBe("author");
    expect(permission).not.toHaveBeenCalled();
  });

  it("counts someone else with write access or higher", async () => {
    for (const level of ["write", "maintain", "admin"] as const) {
      expect(await resolutionHeld(blocking, "lead", "dev", async () => level)).toBeUndefined();
    }
  });

  it("holds someone without write access, or an unknown resolver", async () => {
    expect(await resolutionHeld(blocking, "fan", "dev", async () => "triage")).toBe(
      "no_write_access",
    );
    expect(await resolutionHeld(protectedNit, undefined, "dev", async () => "admin")).toBe(
      "unknown_resolver",
    );
  });

  it("lets a listed author clear a blocking finding, never a protected one (NIC-1203)", async () => {
    const write = async () => "write" as const;
    // Listed (lowercased, as the repo config stores it), whatever case GitHub reports.
    expect(await resolutionHeld(blocking, "Dev", "Dev", write, ["dev"])).toBeUndefined();
    // Still needs write access.
    expect(await resolutionHeld(blocking, "dev", "dev", async () => "read", ["dev"])).toBe(
      "no_write_access",
    );
    // A protected category needs someone else, whatever the list says.
    expect(await resolutionHeld(protectedNit, "dev", "dev", write, ["dev"])).toBe("author");
    const protectedBlocking = { severity: "blocking" as const, ruleCategory: "money" };
    expect(await resolutionHeld(protectedBlocking, "dev", "dev", write, ["dev"])).toBe("author");
    // Someone else on the list changes nothing for the author.
    expect(await resolutionHeld(blocking, "dev", "dev", write, ["lead"])).toBe("author");
    expect(authorMayClear(blocking, "DEV", ["dev"])).toBe(true);
    expect(authorMayClear(protectedNit, "dev", ["dev"])).toBe(false);
    // Nor a prompt_injection finding: the detector's, grouped with the protected ones.
    const injected = { severity: "blocking" as const, ruleCategory: "prompt_injection" };
    expect(authorMayClear(injected, "dev", ["dev"])).toBe(false);
    expect(await resolutionHeld(injected, "dev", "dev", write, ["dev"])).toBe("author");
  });

  it("says where the author stands with decline.blocking_by, and hints only where it helps", () => {
    expect(declineStanding("Dev", true, ["dev"])).toBe("listed");
    expect(declineStanding("dev", true, ["lead"])).toBe("unlisted");
    expect(declineStanding("dev", false, ["dev"])).toBe("other_base");
    expect(declineStanding("dev", null, ["dev"])).toBe("unknown_base");
    expect(declineStanding("dev", true, undefined)).toBe("unread");
    expect(declineHint("listed")).toBeUndefined();
    expect(declineHint("unread")).toBeUndefined();
    expect(declineHint("other_base")).toContain("based on the default branch");
    expect(declineHint("unknown_base")).toContain("isn't known yet");
  });

  it("lets anyone resolve a should_fix finding, the author included", async () => {
    const permission = vi.fn(async () => "none" as const);
    expect(await resolutionHeld(shouldFix, "dev", "dev", permission)).toBeUndefined();
    expect(permission).not.toHaveBeenCalled();
  });
});

describe("toPermission", () => {
  it("reads GitHub's names and treats anything else as none", () => {
    expect(toPermission("maintain")).toBe("maintain");
    expect(toPermission("constructor")).toBe("none");
    expect(toPermission(undefined)).toBe("none");
  });
});
