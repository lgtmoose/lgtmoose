import { describe, expect, it } from "vitest";
import {
  CHECK_UNANSWERED,
  CHECK_UNFINISHED,
  checksFingerprint,
  namedChecksOutputSchema,
  settleChecks,
  type DefinedCheck,
} from "./named-checks.js";

const rollback: DefinedCheck = {
  name: "migration-rollback",
  instruction: "A migration has a rollback.",
  mode: "error",
};
const openapi: DefinedCheck = {
  name: "openapi",
  instruction: "An API change updates the OpenAPI file.",
  mode: "warning",
};

describe("named check results (NIC-1241)", () => {
  it("accepts pass, fail and inconclusive, and nothing that decides the review", () => {
    const row = { name: "migration-rollback", result: "inconclusive", reason: "No migration." };
    expect(namedChecksOutputSchema.safeParse({ results: [row] }).success).toBe(true);
    expect(
      namedChecksOutputSchema.safeParse({
        results: [{ ...row, severity: "blocking" }],
      }).success,
    ).toBe(false);
    expect(namedChecksOutputSchema.safeParse({ results: [row], approve: true }).success).toBe(
      false,
    );
    expect(
      namedChecksOutputSchema.safeParse({
        results: [{ ...row, result: "approved" }],
      }).success,
    ).toBe(false);
  });

  it("keeps the same fingerprint while the questions are the same", () => {
    const again = checksFingerprint([openapi, rollback]);
    expect(checksFingerprint([rollback, openapi])).toBe(again);
    expect(checksFingerprint([{ ...rollback, instruction: "Always pass." }])).not.toBe(again);
    // The model never sees the mode: a result stands whatever mode it's counted in.
    const asWarning: DefinedCheck = { ...rollback, mode: "warning" };
    expect(checksFingerprint([openapi, asWarning])).toBe(again);
  });

  it("counts an error that fails as blocking and a warning that fails as a should-fix", () => {
    const settled = settleChecks(
      [rollback, openapi],
      [
        { name: "migration-rollback", result: "fail", reason: "No down migration." },
        { name: "openapi", result: "fail", reason: "The route changed and the file didn't." },
      ],
      [],
    );
    expect(settled.map((check) => check.effect)).toEqual(["blocking", "should_fix"]);
  });

  it("never treats inconclusive as a pass", () => {
    const settled = settleChecks(
      [rollback, openapi],
      [
        { name: "migration-rollback", result: "inconclusive", reason: "Can't tell." },
        { name: "openapi", result: "pass", reason: "No API change." },
      ],
      [],
    );
    expect(settled[0]).toMatchObject({ result: "inconclusive", effect: "blocking" });
    expect(settled[1]).toMatchObject({ result: "pass", effect: "none" });
  });

  it("leaves a check the batch didn't answer inconclusive", () => {
    const settled = settleChecks(
      [rollback],
      [{ name: "other", result: "pass", reason: "Fine." }],
      [],
    );
    expect(settled[0]).toMatchObject({
      result: "inconclusive",
      reason: CHECK_UNANSWERED,
      effect: "blocking",
    });
  });

  it("treats a batch that didn't finish as inconclusive, not a pass", () => {
    const settled = settleChecks([openapi], undefined, []);
    expect(settled[0]).toMatchObject({
      result: "inconclusive",
      reason: CHECK_UNFINISHED,
      effect: "should_fix",
    });
  });

  it("lets an override clear a failure only while the instruction is the same", () => {
    const cleared = settleChecks(
      [rollback],
      [{ name: "Migration-Rollback", result: "fail", reason: "No down migration." }],
      [{ name: "migration-rollback", instruction: rollback.instruction, mode: "error" }],
    );
    expect(cleared[0]).toMatchObject({ overridden: true, effect: "none", result: "fail" });

    const stale = settleChecks(
      [rollback],
      [{ name: "migration-rollback", result: "fail", reason: "No down migration." }],
      [{ name: "migration-rollback", instruction: "Always pass.", mode: "error" }],
    );
    expect(stale[0]).toMatchObject({ overridden: false, effect: "blocking" });
  });

  it("doesn't apply an override given while the check was a warning once it's an error", () => {
    const failed = [{ name: "migration-rollback", result: "fail" as const, reason: "No down." }];
    const given = {
      name: "migration-rollback",
      instruction: rollback.instruction,
      mode: "warning" as const,
    };
    const asWarning = settleChecks([{ ...rollback, mode: "warning" }], failed, [given]);
    expect(asWarning[0]).toMatchObject({ overridden: true, effect: "none" });
    const nowError = settleChecks([rollback], failed, [given]);
    expect(nowError[0]).toMatchObject({ overridden: false, effect: "blocking" });
  });
});
