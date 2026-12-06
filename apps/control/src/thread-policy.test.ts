import { describe, expect, it, vi } from "vitest";
import {
  authorDeclineDetail,
  needsTrustedResolver,
  resolutionHeld,
  toPermission,
} from "./thread-policy.js";

// NIC-1202: which rule a held decline by the PR's author ran into, for its reason.
describe("authorDeclineDetail", () => {
  it("names the rule that held the PR's author, and nothing for anyone else", () => {
    expect(authorDeclineDetail("correctness", "author")).toBe("blocking");
    expect(authorDeclineDetail("money", "author")).toBe("protected");
    expect(authorDeclineDetail("prompt_injection", "author")).toBe("protected");
    expect(authorDeclineDetail("correctness", "author_without_write_access")).toBe(
      "no_write_access",
    );
    expect(authorDeclineDetail("secrets", "author_without_write_access")).toBe("protected");
    expect(authorDeclineDetail("correctness", "no_write_access")).toBeUndefined();
    expect(authorDeclineDetail("correctness", "unknown_resolver")).toBeUndefined();
  });
});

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
  it("holds the PR's author resolving a blocking finding", async () => {
    expect(await resolutionHeld(blocking, "Dev", "dev", async () => "admin")).toBe("author");
  });

  it("checks write access before the author list, and asks for the list only then (NIC-1203)", async () => {
    // Without write access: both reasons, and the list isn't read at all.
    const list = vi.fn(async () => true);
    expect(await resolutionHeld(blocking, "dev", "dev", async () => "read", list)).toBe(
      "author_without_write_access",
    );
    expect(list).not.toHaveBeenCalled();
    // With it, a listed author clears a blocking finding.
    expect(await resolutionHeld(blocking, "dev", "dev", async () => "write", list)).toBeUndefined();
    expect(list).toHaveBeenCalledTimes(1);
    // Someone else isn't asked about.
    list.mockClear();
    expect(
      await resolutionHeld(blocking, "lead", "dev", async () => "write", list),
    ).toBeUndefined();
    expect(list).not.toHaveBeenCalled();
    // Not listed: held.
    expect(
      await resolutionHeld(
        blocking,
        "dev",
        "dev",
        async () => "write",
        async () => false,
      ),
    ).toBe("author");
  });

  it("never lets the author clear a protected or prompt_injection finding, listed or not", async () => {
    const list = vi.fn(async () => true);
    const write = vi.fn(async () => "write" as const);
    const money = { severity: "blocking" as const, ruleCategory: "money" };
    const injected = { severity: "blocking" as const, ruleCategory: "prompt_injection" };
    for (const finding of [protectedNit, money, injected]) {
      expect(await resolutionHeld(finding, "dev", "dev", write, list)).toBe("author");
    }
    // Held before GitHub is asked anything: neither collaborators nor the list.
    expect(write).not.toHaveBeenCalled();
    expect(list).not.toHaveBeenCalled();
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
