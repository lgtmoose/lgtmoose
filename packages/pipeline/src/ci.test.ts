import type { Finding } from "@lgtmoose/core";
import { describe, expect, it } from "vitest";
import {
  CI_LIMITS,
  ciRunsToRead,
  failedCheckNames,
  linkExplainsCheck,
  presentCiEvidence,
  type RawCheckRun,
} from "./ci.js";

const finding = {
  rule_category: "correctness",
  severity: "blocking",
  path: "src/pay.ts",
  line: 4,
  side: "RIGHT",
  title: "The total is wrong",
  body: "This explains the failure in test.",
  evidence: "return sum;",
} as Finding;

function run(name: string, conclusion: string, id = 1): RawCheckRun {
  return { id, name, status: "completed", conclusion };
}

describe("failedCheckNames (NIC-1716)", () => {
  it("names checks and statuses that failed, not a required check still pending or cancelled", () => {
    const signal = (name: string, kind: "check" | "status", state: string) => ({
      name,
      kind,
      state,
      annotations: [],
    });
    expect(
      failedCheckNames([
        signal("test", "check", "failure"),
        signal("slow", "check", "timed_out"),
        signal("e2e", "check", "in_progress"),
        signal("old", "check", "cancelled"),
        signal("ci/legacy", "status", "error"),
        signal("ci/wait", "status", "pending"),
      ]),
    ).toEqual(["test", "slow", "ci/legacy"]);
  });
});

describe("CI evidence (NIC-1240)", () => {
  it("keeps failed checks and a required check that has not passed, and skips the rest", () => {
    const runs = [
      run("test", "failure", 1),
      run("build", "success", 2),
      run("LGTMoose", "failure", 3),
      { id: 4, name: "e2e", status: "in_progress" },
      run("lint", "success", 5),
    ];
    const chosen = ciRunsToRead(
      runs,
      [
        { context: "ci/legacy", state: "failure", description: "exited 1" },
        { context: "ci/ok", state: "success" },
      ],
      ["e2e", "lint"],
    );
    expect(chosen.runs.map((item) => item.name)).toEqual(["test", "e2e"]);
    expect(chosen.statuses.map((item) => item.context)).toEqual(["ci/legacy"]);
  });

  it("caps how many signals are read", () => {
    const runs = Array.from({ length: CI_LIMITS.signals + 5 }, (_, i) =>
      run(`job-${i}`, "failure", i + 1),
    );
    expect(ciRunsToRead(runs, [], []).runs).toHaveLength(CI_LIMITS.signals);
  });

  it("redacts a token in a failing annotation and links a finding that names the check", () => {
    const token = `ghp_${"a".repeat(20)}`;
    const signals = presentCiEvidence(
      [
        {
          id: 11,
          name: "test",
          status: "completed",
          conclusion: "failure",
          title: "test failed",
          summary: `leaked ${token}`,
          annotations: [{ path: "src/pay.ts", line: 4, message: "expected 3, got 4" }],
        },
      ],
      [],
    );
    expect(signals).toEqual([
      {
        name: "test",
        kind: "check",
        state: "failure",
        title: "test failed",
        summary: "leaked [redacted token]",
        annotations: [{ path: "src/pay.ts", line: 4, message: "expected 3, got 4" }],
      },
    ]);
    expect(JSON.stringify(signals)).not.toContain(token);
    expect(linkExplainsCheck(signals, { ...finding, explains_check: "Test" }).explains_check).toBe(
      "test",
    );
    expect(
      linkExplainsCheck(signals, { ...finding, explains_check: " test " }).explains_check,
    ).toBe("test");
    expect(linkExplainsCheck(signals, { ...finding, explains_check: "lint" }).explains_check).toBe(
      undefined,
    );
  });

  it("stays within the total text budget", () => {
    const signals = presentCiEvidence(
      Array.from({ length: 4 }, (_, i) => ({
        id: i + 1,
        name: `job-${i}`,
        status: "completed",
        conclusion: "failure",
        summary: "s".repeat(CI_LIMITS.summary),
        annotations: Array.from({ length: CI_LIMITS.annotations }, (__, n) => ({
          path: `src/f${n}.ts`,
          line: n + 1,
          message: "m".repeat(CI_LIMITS.message),
        })),
      })),
      [],
    );
    const size = JSON.stringify(signals).length;
    expect(size).toBeLessThan(CI_LIMITS.total + 2000);
    const text = signals.reduce((n, signal) => {
      return (
        n +
        signal.name.length +
        signal.state.length +
        (signal.summary?.length ?? 0) +
        signal.annotations.reduce((m, note) => m + note.path.length + note.message.length, 0)
      );
    }, 0);
    expect(text).toBeLessThanOrEqual(CI_LIMITS.total);
  });
});
