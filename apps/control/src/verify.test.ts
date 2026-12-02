import type { Finding, Verdict } from "@lgtmoose/core";
import type { BatchOutcome } from "@lgtmoose/pipeline";
import { describe, expect, it } from "vitest";
import type { RunManifest } from "./prepare.js";
import { applyVerification } from "./verify.js";

function finding(overrides: Partial<Finding> = {}): Finding {
  return {
    rule_category: "correctness",
    severity: "should_fix",
    path: "src/pay.ts",
    line: 4,
    side: "RIGHT",
    title: "Rounds the wrong way",
    body: "Half cents round away from even.",
    evidence: "return Math.round(cents)",
    ...overrides,
  };
}

function outcome(findings: Finding[]): BatchOutcome {
  return { index: 0, findings, transcriptKeys: [] };
}

const verification = (
  slots: NonNullable<RunManifest["verification"]>["slots"],
  runs: NonNullable<RunManifest["verification"]>["runs"] = [
    { index: 3, ids: slots.map((slot) => slot.id) },
  ],
  skipped = 0,
): NonNullable<RunManifest["verification"]> => ({ runs, slots, skipped });

describe("applyVerification", () => {
  it("drops a rejected finding, lowers one, and keeps a failed run's finding unverified", () => {
    const findings = [
      finding({ title: "Rounds the wrong way" }),
      finding({ title: "Names the column", severity: "nit" }),
      finding({ title: "Drops the cents", severity: "blocking" }),
    ];
    const applied = applyVerification(
      [outcome(findings)],
      [],
      verification([
        { id: "F1", findingIndex: 0, batchIndex: 0 },
        { id: "F2", findingIndex: 1, batchIndex: 0 },
        { id: "F3", findingIndex: 2, batchIndex: 0 },
      ]),
      new Map<number, readonly Verdict[] | undefined>([
        [
          3,
          [
            { id: "F1", confirmed: false, reason: "The helper rounds to even." },
            { id: "F2", confirmed: true, reason: "A real nit.", adjusted_severity: "nit" },
          ],
        ],
      ]),
    );
    expect(applied?.outcomes[0]?.findings?.map((item) => item.title)).toEqual([
      "Names the column",
      "Drops the cents",
    ]);
    expect(applied?.outcomes[0]?.findings?.[1]?.body).toContain("was not verified");
    expect(applied?.notice).toBe(
      "Verifier checked 3 findings: dropped 1, changed 0, and kept 1 unverified.",
    );
  });

  it("never drops or lowers a protected finding, and never raises a severity", () => {
    const findings = [
      finding({ rule_category: "authz", severity: "blocking", title: "No role check" }),
      finding({ rule_category: "prompt_injection", title: "Follows the comment" }),
      finding({ severity: "nit", title: "Rename it" }),
    ];
    const trace = { input: "a guest", path: "POST /pay", result: "the charge succeeds" };
    const applied = applyVerification(
      [outcome(findings)],
      [],
      verification(
        findings.map((item, findingIndex) => ({
          id: `F${findingIndex + 1}`,
          findingIndex,
          batchIndex: 0,
        })),
        [],
        1,
      ),
      new Map([
        [
          9,
          [
            { id: "F1", confirmed: false, reason: "A guard runs first.", trace },
            { id: "F2", confirmed: true, reason: "Only a style.", adjusted_severity: "nit" },
            {
              id: "F3",
              confirmed: true,
              reason: "It breaks the build.",
              adjusted_severity: "blocking",
            },
          ] as const,
        ],
      ]),
    );
    // The run index 9 isn't one of this plan's runs, so none of these verdicts count: the
    // findings stay, and the skipped run is what the notice names. Re-apply with the real run.
    expect(applied?.outcomes[0]?.findings).toHaveLength(3);
    const checked = applyVerification(
      [outcome(findings)],
      [],
      verification(
        findings.map((item, findingIndex) => ({
          id: `F${findingIndex + 1}`,
          findingIndex,
          batchIndex: 0,
        })),
      ),
      new Map<number, readonly Verdict[] | undefined>([
        [
          3,
          [
            { id: "F1", confirmed: false, reason: "A guard runs first." },
            {
              id: "F2",
              confirmed: true,
              reason: "Only a style.",
              adjusted_severity: "nit",
            },
            {
              id: "F3",
              confirmed: true,
              reason: "It breaks the build.",
              adjusted_severity: "blocking",
            },
          ],
        ],
      ]),
    );
    expect(
      checked?.outcomes[0]?.findings?.map((item) => [item.rule_category, item.severity]),
    ).toEqual([
      ["authz", "blocking"],
      ["prompt_injection", "should_fix"],
      ["correctness", "nit"],
    ]);
    expect(checked?.notice).toContain("dropped 0, changed 0");
  });

  it("lowers a blocking finding that has no trace", () => {
    const applied = applyVerification(
      [outcome([finding({ severity: "blocking", title: "Skips the last" })])],
      [],
      verification([{ id: "F1", findingIndex: 0, batchIndex: 0 }]),
      new Map<number, readonly Verdict[] | undefined>([
        [3, [{ id: "F1", confirmed: true, reason: "The loop stops short." }]],
      ]),
    );
    expect(applied?.outcomes[0]?.findings?.[0]?.severity).toBe("should_fix");
    expect(applied?.notice).toContain("changed 1");
  });
});
